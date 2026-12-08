import {
  hashToken,
  getCorsHeaders,
  normalizeEmail,
  isLocalDevRequest,
  isAllowedAuthOrigin,
  withNoStoreHeaders
} from '../utils.js';

const IP_RATE_LIMIT_MAX = 30;
const RATE_WINDOW_SECONDS = 600;

export async function onRequest(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  const baseHeaders = withNoStoreHeaders(getCorsHeaders(request, 'POST, OPTIONS'));

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: baseHeaders, status: 204 });
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: baseHeaders,
      status: 405
    });
  }

  try {
    const body = await request.json();
    const rawEmail = body.email ? String(body.email).trim() : '';

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!rawEmail || rawEmail.length > 120 || !emailRegex.test(rawEmail)) {
      return new Response(JSON.stringify({ error: 'Valid email address required.' }), {
        headers: baseHeaders,
        status: 400
      });
    }

    const email = rawEmail.toLowerCase();
    const normalizedEmail = normalizeEmail(rawEmail);

    const db = env.DB;
    if (!db) {
      return new Response(JSON.stringify({ error: 'Service temporarily unavailable.' }), {
        headers: baseHeaders,
        status: 500
      });
    }

    const clientIp = (request.headers.get('CF-Connecting-IP') || 'unknown').trim();
    const rateSalt = env.RATE_LIMIT_SALT || env.RESEND_API_KEY || 'anypod-auth-rate-limit';
    const ipHash = await hashToken(`${rateSalt}:${clientIp}`);

    const ipAttempts = await db.prepare(
      'SELECT COUNT(*) as count FROM auth_rate_limits WHERE ip_hash = ? AND created_at > (unixepoch() - ?)'
    ).bind(ipHash, RATE_WINDOW_SECONDS).first('count');

    if (Number(ipAttempts) >= IP_RATE_LIMIT_MAX) {
      return new Response(JSON.stringify({ error: 'Too many login attempts. Please wait a few minutes before trying again.' }), {
        headers: baseHeaders,
        status: 429
      });
    }

    const existingUser = await db.prepare('SELECT id, email FROM users WHERE email = ? OR email = ?').bind(normalizedEmail, email).first();
    const recentPendingAttempts = await db.prepare(
      'SELECT COUNT(*) as count FROM pending_auth_tokens WHERE email = ? AND created_at > (unixepoch() - ?)'
    ).bind(normalizedEmail, RATE_WINDOW_SECONDS).first('count');

    let recentAuthAttempts = 0;
    if (existingUser) {
      recentAuthAttempts = await db.prepare(
        'SELECT COUNT(*) as count FROM auth_tokens WHERE user_id = ? AND created_at > (unixepoch() - ?)'
      ).bind(existingUser.id, RATE_WINDOW_SECONDS).first('count');
    }

    if (Number(recentPendingAttempts) >= 5 || Number(recentAuthAttempts) >= 5) {
      return new Response(JSON.stringify({ error: 'Too many login attempts. Please wait a few minutes before trying again.' }), {
        headers: baseHeaders,
        status: 429
      });
    }

    const tokenBuffer = new Uint8Array(32);
    crypto.getRandomValues(tokenBuffer);
    const rawToken = Array.from(tokenBuffer).map(b => b.toString(16).padStart(2, '0')).join('');
    const tokenHash = await hashToken(rawToken);
    const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;

    const isLocalDev = isLocalDevRequest(request);
    let appUrl = '';
    const originHeader = request.headers.get('Origin');
    if (originHeader && isAllowedAuthOrigin(originHeader, isLocalDev)) {
      appUrl = new URL(originHeader).origin;
    }
    if (!appUrl) {
      const referer = request.headers.get('Referer');
      if (referer && isAllowedAuthOrigin(referer, isLocalDev)) {
        appUrl = new URL(referer).origin;
      }
    }
    if (!appUrl) {
      try {
        const reqOrigin = new URL(request.url).origin;
        if (isAllowedAuthOrigin(reqOrigin, isLocalDev)) {
          appUrl = reqOrigin;
        }
      } catch (_) {}
    }
    if (!appUrl && body && body.origin && isAllowedAuthOrigin(body.origin, isLocalDev)) {
      appUrl = new URL(body.origin).origin;
    }
    if (!appUrl && env.APP_URL && isAllowedAuthOrigin(env.APP_URL, isLocalDev)) {
      appUrl = new URL(env.APP_URL).origin;
    }
    if (!appUrl) {
      appUrl = 'https://anypod.org';
    }
    appUrl = appUrl.replace(/\/$/, '');

    const fromEmail = env.FROM_EMAIL || 'onboarding@resend.dev';
    const verifyUrl = `${appUrl}/auth/verify/?token=${rawToken}`;

    await db.batch([
      db.prepare('INSERT INTO auth_rate_limits (ip_hash, created_at) VALUES (?, unixepoch())').bind(ipHash),
      db.prepare('INSERT INTO pending_auth_tokens (token_hash, email, expires_at, used) VALUES (?, ?, ?, 0)').bind(tokenHash, normalizedEmail, expiresAt)
    ]);

    if (waitUntil) {
      waitUntil(
        db.prepare('DELETE FROM auth_rate_limits WHERE created_at <= (unixepoch() - ?)').bind(RATE_WINDOW_SECONDS).run().catch(() => {})
      );
    }

    const resendKey = env.RESEND_API_KEY;
    if (!resendKey) {
      if (isLocalDev) {
        return new Response(JSON.stringify({
          success: true,
          devNotice: 'No RESEND_API_KEY configured. Click link below to sign in locally:',
          verifyUrl
        }), {
          headers: baseHeaders,
          status: 200
        });
      }
      await db.prepare('DELETE FROM pending_auth_tokens WHERE token_hash = ?').bind(tokenHash).run().catch(() => {});
      return new Response(JSON.stringify({ error: 'Email login service temporarily unavailable.' }), {
        headers: baseHeaders,
        status: 503
      });
    }

    const emailHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0c0a09; color: #f5f5f4; padding: 40px 20px;">
  <div style="max-width: 480px; margin: 0 auto; background: #1c1917; border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 12px; padding: 32px; text-align: center;">
    <h1 style="color: #ffffff; font-size: 22px; margin-bottom: 12px; font-weight: 700;">Sign in to Anypod</h1>
    <p style="color: #a8a29e; font-size: 15px; line-height: 1.5; margin-bottom: 28px;">Click the button below to complete your sign in. This magic link is valid for 15 minutes.</p>
    <a href="${verifyUrl}" style="display: inline-block; background: #d8cdbe; color: #141414; font-weight: 600; font-size: 15px; padding: 13px 28px; border-radius: 8px; text-decoration: none;">Sign In to Anypod</a>
    <p style="color: #78716c; font-size: 12px; margin-top: 32px; word-break: break-all;">Link not working? Paste this URL into your browser:<br><a href="${verifyUrl}" style="color: #d8cdbe;">${verifyUrl}</a></p>
  </div>
</body>
</html>`;

    const emailText = `Sign in to Anypod\n\nOpen this link to complete your sign in (valid for 15 minutes):\n${verifyUrl}\n`;

    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [email],
        reply_to: 'login@anypod.org',
        subject: 'Anypod Magic Login Link',
        html: emailHtml,
        text: emailText
      })
    });

    if (!resendRes.ok) {
      const errText = await resendRes.text().catch(() => '');
      console.error('[auth/send-link] Resend failure:', resendRes.status, errText);
      if (isLocalDev) {
        return new Response(JSON.stringify({
          success: true,
          sandboxNotice: 'Local Dev Sandbox Mode:',
          verifyUrl
        }), {
          headers: baseHeaders,
          status: 200
        });
      }
      await db.prepare('DELETE FROM pending_auth_tokens WHERE token_hash = ?').bind(tokenHash).run().catch(() => {});
      return new Response(JSON.stringify({ error: 'Email delivery failed' }), {
        headers: baseHeaders,
        status: 502
      });
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: baseHeaders,
      status: 200
    });
  } catch (err) {
    console.error('[auth/send-link] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: baseHeaders,
      status: 500
    });
  }
}
