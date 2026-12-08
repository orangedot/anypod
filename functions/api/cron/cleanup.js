import { hashToken, timingSafeEqual, normalizeEmail } from '../utils.js';

const MAX_BATCH_PER_RUN = 20;

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPaidAccount(u, now) {
  if (!u) return false;
  if (u.listener_plan === 'pro' && (!u.listener_plan_until || Number(u.listener_plan_until) > now)) {
    return true;
  }
  if (u.studio_plan && u.studio_plan !== 'free' && (!u.studio_plan_until || Number(u.studio_plan_until) > now)) {
    return true;
  }
  return false;
}

async function createMagicActionToken(db, userId) {
  const tokenBuffer = new Uint8Array(32);
  crypto.getRandomValues(tokenBuffer);
  const rawToken = Array.from(tokenBuffer).map(b => b.toString(16).padStart(2, '0')).join('');
  const tokenHash = await hashToken(rawToken);
  const expiresAt = Math.floor(Date.now() / 1000) + 14 * 86400;

  await db.prepare(
    'INSERT INTO auth_tokens (token_hash, user_id, expires_at, used) VALUES (?, ?, ?, 0)'
  ).bind(tokenHash, userId, expiresAt).run();

  return rawToken;
}

function buildCleanerEmailHtml({ verifyUrl, isFinalNotice = false }) {
  const title = isFinalNotice ? 'Final Notice: Account Deletion in 10 Days' : 'Anypod Cleaner Monday: Inactive Account Check';
  const subtitle = isFinalNotice
    ? 'Your Anypod account and cloud sync data are scheduled for permanent deletion in <strong>10 days</strong> due to 80 days of inactivity.'
    : 'You haven\'t used your Anypod cloud sync in the last <strong>60 days</strong>. To protect your privacy and keep our servers lean, we automatically wipe inactive accounts after 90 days.';
  const safeVerifyUrl = escapeHtml(verifyUrl);

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0c0a09; color: #f5f5f4; padding: 40px 20px;">
  <div style="max-width: 500px; margin: 0 auto; background: #1c1917; border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 14px; padding: 36px 28px; text-align: center;">
    <h1 style="color: #ffffff; font-size: 20px; margin-bottom: 12px; font-weight: 700; letter-spacing: -0.01em;">${escapeHtml(title)}</h1>
    <p style="color: #a8a29e; font-size: 14px; line-height: 1.6; margin-bottom: 24px;">
      ${subtitle}
    </p>

    <div style="background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.06); border-radius: 10px; padding: 18px; margin-bottom: 26px; text-align: left;">
      <p style="color: #e7e5e4; font-size: 13px; font-weight: 600; margin: 0 0 8px 0;">What would you like to do?</p>
      <ul style="color: #a8a29e; font-size: 13px; line-height: 1.5; margin: 0; padding-left: 20px;">
        <li style="margin-bottom: 6px;"><strong>Keep Account:</strong> Tap the button below to confirm you still use Anypod.</li>
        <li style="margin-bottom: 6px;"><strong>Export Feeds:</strong> Sign in to download your podcast library as a standard OPML file.</li>
        <li><strong>Let it expire:</strong> Do nothing, and your data will be permanently wiped with zero traces left.</li>
      </ul>
    </div>

    <div style="display: flex; flex-direction: column; gap: 10px; margin-bottom: 24px;">
      <a href="${safeVerifyUrl}" style="display: block; background: #d8cdbe; color: #141414; font-weight: 600; font-size: 14px; padding: 12px 24px; border-radius: 8px; text-decoration: none; text-align: center;">
        Keep My Account Active
      </a>
    </div>

    <p style="color: #78716c; font-size: 11px; line-height: 1.4; margin: 0; border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 20px;">
      Anypod believes in Privacy by Default &amp; Storage Limitation (GDPR Art. 5). We do not keep inactive data indefinitely.
    </p>
  </div>
</body>
</html>`;
}

export async function onRequest(context) {
  const { request, env } = context;
  const responseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  };

  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: responseHeaders,
      status: 405
    });
  }

  if (!env.CRON_SECRET) {
    return new Response(JSON.stringify({ error: 'Cron secret not configured' }), {
      headers: responseHeaders,
      status: 503
    });
  }

  const authHeader = request.headers.get('Authorization') || '';
  const cronHeader = request.headers.get('X-Cron-Secret') || '';
  const providedSecret = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : cronHeader.trim();

  if (!providedSecret || !timingSafeEqual(providedSecret, String(env.CRON_SECRET))) {
    return new Response(JSON.stringify({ error: 'Unauthorized: Invalid cron secret' }), {
      headers: responseHeaders,
      status: 401
    });
  }

  const url = new URL(request.url);
  const runParam = url.searchParams.get('run') === 'true';
  const testEmail = url.searchParams.get('testEmail');
  const isDryRun = url.searchParams.get('dryRun') === 'true' || (!runParam && !testEmail);

  if ((runParam || testEmail) && request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST required for mutating cleanup operations' }), {
      headers: responseHeaders,
      status: 405
    });
  }

  const db = env.DB;
  if (!db) {
    return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), {
      headers: responseHeaders,
      status: 500
    });
  }

  const resendKey = env.RESEND_API_KEY;
  const fromEmail = env.FROM_EMAIL || 'Anypod Cleaner <login@anypod.org>';
  const appUrl = (env.APP_URL || 'https://anypod.org').replace(/\/$/, '');

  if (testEmail) {
    const trimmedTestEmail = String(testEmail).trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!trimmedTestEmail || trimmedTestEmail.length > 120 || !emailRegex.test(trimmedTestEmail)) {
      return new Response(JSON.stringify({ error: 'Valid testEmail required' }), {
        headers: responseHeaders,
        status: 400
      });
    }

    const isFinal = url.searchParams.get('type') === 'final' || url.searchParams.get('type') === '50d';
    const sampleToken = 'test_' + Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('');
    const verifyUrl = `${appUrl}/auth/verify/?token=${sampleToken}`;
    const subject = isFinal ? '[Test] Final Notice: Anypod Account Deletion in 10 Days' : '[Test] Anypod Cleaner Monday: Inactive Account Check';

    const emailHtml = buildCleanerEmailHtml({
      verifyUrl,
      isFinalNotice: isFinal
    });

    if (!resendKey) {
      return new Response(JSON.stringify({
        success: true,
        devNotice: 'RESEND_API_KEY is not configured on this environment.',
        testEmail: trimmedTestEmail,
        subject
      }), {
        headers: responseHeaders,
        status: 200
      });
    }

    try {
      const resendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [trimmedTestEmail],
          subject,
          html: emailHtml
        }),
        signal: AbortSignal.timeout(10000)
      });

      if (!resendRes.ok) {
        const resText = await resendRes.text().catch(() => '');
        console.error('[cron/cleanup] Resend test delivery failed:', resendRes.status, resText);
        return new Response(JSON.stringify({
          success: false,
          error: 'Email delivery failed'
        }), {
          headers: responseHeaders,
          status: 502
        });
      }

      return new Response(JSON.stringify({
        success: true,
        message: `Test Cleaner email (${isFinal ? '80-day final notice' : '60-day notice'}) sent successfully.`
      }), {
        headers: responseHeaders,
        status: 200
      });
    } catch (e) {
      console.error('[cron/cleanup] Resend test error:', e);
      return new Response(JSON.stringify({ success: false, error: 'Email delivery failed' }), {
        headers: responseHeaders,
        status: 502
      });
    }
  }

  try {
    const now = Math.floor(Date.now() / 1000);
    const SIXTY_DAYS_SEC = 60 * 86400;
    const EIGHTY_DAYS_SEC = 80 * 86400;
    const NINETY_DAYS_SEC = 90 * 86400;

    const query = `
      SELECT
        u.id,
        u.email,
        u.created_at,
        u.last_active_at,
        u.warned_30d_at,
        u.warned_50d_at,
        u.listener_plan,
        u.listener_plan_until,
        u.studio_plan,
        u.studio_plan_until,
        MAX(
          COALESCE(u.last_active_at, 0),
          COALESCE(s_max.last_sub, 0),
          COALESCE(p_max.last_listen, 0),
          COALESCE(f_max.last_fav, 0),
          COALESCE(sess_max.last_session, 0),
          COALESCE(u.created_at, 0)
        ) AS effective_last_active
      FROM users u
      LEFT JOIN (SELECT user_id, MAX(created_at) as last_sub FROM subscriptions GROUP BY user_id) s_max ON s_max.user_id = u.id
      LEFT JOIN (SELECT user_id, MAX(last_listened_at) as last_listen FROM playback_state GROUP BY user_id) p_max ON p_max.user_id = u.id
      LEFT JOIN (SELECT user_id, MAX(created_at) as last_fav FROM favorites GROUP BY user_id) f_max ON f_max.user_id = u.id
      LEFT JOIN (SELECT user_id, MAX(created_at) as last_session FROM user_sessions GROUP BY user_id) sess_max ON sess_max.user_id = u.id
      GROUP BY u.id
    `;

    const rows = await db.prepare(query).all();
    const users = rows.results || [];

    const toDelete90d = [];
    const toWarn80d = [];
    const toWarn60d = [];
    const activeUsers = [];
    let exemptPaidCount = 0;

    for (const u of users) {
      const lastActive = u.effective_last_active || u.created_at || now;
      const inactiveSeconds = now - lastActive;
      const inactiveDays = Math.floor(inactiveSeconds / 86400);

      const info = {
        id: u.id,
        email: u.email,
        inactiveDays,
        lastActive: new Date(lastActive * 1000).toISOString()
      };

      if (isPaidAccount(u, now)) {
        exemptPaidCount++;
        activeUsers.push(info);
        continue;
      }

      const TEN_DAYS_SEC = 10 * 86400;
      if (inactiveSeconds >= NINETY_DAYS_SEC) {
        if (!u.warned_30d_at) {
          toWarn60d.push(info);
        } else if (!u.warned_50d_at) {
          if (now - Number(u.warned_30d_at) >= TEN_DAYS_SEC) {
            toWarn80d.push(info);
          }
        } else if (now - Number(u.warned_50d_at) >= TEN_DAYS_SEC) {
          toDelete90d.push(info);
        }
      } else if (inactiveSeconds >= EIGHTY_DAYS_SEC) {
        if (!u.warned_30d_at) {
          toWarn60d.push(info);
        } else if (!u.warned_50d_at && (now - Number(u.warned_30d_at) >= TEN_DAYS_SEC)) {
          toWarn80d.push(info);
        }
      } else if (inactiveSeconds >= SIXTY_DAYS_SEC) {
        if (!u.warned_30d_at) {
          toWarn60d.push(info);
        }
      } else {
        activeUsers.push(info);
      }
    }

    if (isDryRun) {
      let pendingTokensToPurgeCount = 0;
      try {
        pendingTokensToPurgeCount = Number(
          await db.prepare(
            'SELECT COUNT(*) as count FROM pending_auth_tokens WHERE (used = 1 OR expires_at < ?) AND created_at < ?'
          ).bind(now, now - 86400).first('count')
        ) || 0;
      } catch (_) {}

      return new Response(JSON.stringify({
        mode: 'dryRun',
        examinedCount: users.length,
        activeCount: activeUsers.length,
        exemptPaidCount,
        pendingTokensToPurgeCount,
        toWarn60dCount: toWarn60d.length,
        toWarn80dCount: toWarn80d.length,
        toDelete90dCount: toDelete90d.length
      }, null, 2), {
        headers: responseHeaders,
        status: 200
      });
    }

    const results = {
      deletedCount: 0,
      purgedPendingTokens: 0,
      warned80dCount: 0,
      warned60dCount: 0,
      exemptPaidCount,
      errorsCount: 0
    };

    try {
      const purgeRes = await db.prepare(
        'DELETE FROM pending_auth_tokens WHERE (used = 1 OR expires_at < ?) AND created_at < ?'
      ).bind(now, now - 86400).run();
      results.purgedPendingTokens = purgeRes?.meta?.changes || 0;
    } catch (e) {
      console.error('[cron/cleanup] purgePendingTokens error:', e);
      results.errorsCount++;
    }

    for (const target of toDelete90d.slice(0, MAX_BATCH_PER_RUN)) {
      try {
        const rawEmail = (target.email || '').trim().toLowerCase();
        const normEmail = normalizeEmail(rawEmail);
        await db.batch([
          db.prepare('DELETE FROM show_feed_tokens WHERE show_id IN (SELECT id FROM shows WHERE owner_id = ?)').bind(target.id),
          db.prepare('DELETE FROM episodes WHERE show_id IN (SELECT id FROM shows WHERE owner_id = ?)').bind(target.id),
          db.prepare('DELETE FROM shows WHERE owner_id = ?').bind(target.id),
          db.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(target.id),
          db.prepare('DELETE FROM playback_state WHERE user_id = ?').bind(target.id),
          db.prepare('DELETE FROM favorites WHERE user_id = ?').bind(target.id),
          db.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(target.id),
          db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').bind(target.id),
          db.prepare('DELETE FROM pending_auth_tokens WHERE email = ? OR email = ?').bind(normEmail, rawEmail),
          db.prepare('DELETE FROM users WHERE id = ?').bind(target.id)
        ]);
        results.deletedCount++;
      } catch (e) {
        console.error('[cron/cleanup] delete error:', target.id, e);
        results.errorsCount++;
      }
    }

    if (resendKey) {
      let rateLimited = false;

      for (const target of toWarn80d.slice(0, MAX_BATCH_PER_RUN)) {
        if (rateLimited) break;
        try {
          const rawToken = await createMagicActionToken(db, target.id);
          const verifyUrl = `${appUrl}/auth/verify/?token=${rawToken}`;
          const html = buildCleanerEmailHtml({
            verifyUrl,
            isFinalNotice: true
          });

          const resendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${resendKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: fromEmail,
              to: [target.email],
              subject: 'Final Notice: 10 Days Until Anypod Account Deletion',
              html
            }),
            signal: AbortSignal.timeout(10000)
          });

          if (resendRes.status === 429) {
            rateLimited = true;
            results.errorsCount++;
            continue;
          }
          if (!resendRes.ok) {
            const errBody = await resendRes.text().catch(() => '');
            console.error('[cron/cleanup] warn80d Resend error:', resendRes.status, errBody);
            results.errorsCount++;
            continue;
          }

          await db.prepare('UPDATE users SET warned_50d_at = unixepoch() WHERE id = ?').bind(target.id).run();
          results.warned80dCount++;
        } catch (e) {
          console.error('[cron/cleanup] warn80d error:', target.id, e);
          results.errorsCount++;
        }
      }

      for (const target of toWarn60d.slice(0, MAX_BATCH_PER_RUN)) {
        if (rateLimited) break;
        try {
          const rawToken = await createMagicActionToken(db, target.id);
          const verifyUrl = `${appUrl}/auth/verify/?token=${rawToken}`;
          const html = buildCleanerEmailHtml({
            verifyUrl,
            isFinalNotice: false
          });

          const resendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${resendKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              from: fromEmail,
              to: [target.email],
              subject: 'Anypod Cleaner Monday: Inactive Account Check',
              html
            }),
            signal: AbortSignal.timeout(10000)
          });

          if (resendRes.status === 429) {
            rateLimited = true;
            results.errorsCount++;
            continue;
          }
          if (!resendRes.ok) {
            const errBody = await resendRes.text().catch(() => '');
            console.error('[cron/cleanup] warn60d Resend error:', resendRes.status, errBody);
            results.errorsCount++;
            continue;
          }

          await db.prepare('UPDATE users SET warned_30d_at = unixepoch() WHERE id = ?').bind(target.id).run();
          results.warned60dCount++;
        } catch (e) {
          console.error('[cron/cleanup] warn60d error:', target.id, e);
          results.errorsCount++;
        }
      }
    }

    return new Response(JSON.stringify({
      success: true,
      mode: 'executed',
      results
    }, null, 2), {
      headers: responseHeaders,
      status: 200
    });
  } catch (err) {
    console.error('[cron/cleanup] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: responseHeaders,
      status: 500
    });
  }
}
