import { hashToken, timingSafeEqual } from '../utils.js';

const ALERT_COOLDOWN_SECONDS = 6 * 3600;
const AUTH_5XX_WINDOW_SECONDS = 30 * 60;
const API_5XX_THRESHOLD = 5;
const ALERT_STATE_KEY = 'primary_healthcheck';

const REQUIRED_SCHEMA = {
  users: ['id', 'email', 'last_active_at', 'warned_30d_at', 'warned_50d_at', 'listener_plan', 'studio_plan'],
  auth_rate_limits: ['ip_hash', 'created_at'],
  pending_auth_tokens: ['token_hash', 'email', 'expires_at', 'used', 'created_at'],
  auth_tokens: ['token_hash', 'user_id', 'expires_at', 'used', 'created_at'],
  user_sessions: ['session_hash', 'user_id', 'expires_at', 'created_at'],
  api_request_logs: ['created_at', 'endpoint', 'status_code'],
  cron_alert_state: ['alert_key', 'status', 'last_alert_at']
};

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendAlertEmail({ resendKey, fromEmail, alertEmail, subject, heading, details, isRecovery }) {
  if (!resendKey || !alertEmail) {
    return { sent: false, reason: 'missing_resend_or_recipient' };
  }
  const badgeColor = isRecovery ? '#16a34a' : '#dc2626';
  const badgeLabel = isRecovery ? 'RECOVERED' : 'OUTAGE DETECTED';
  const linesHtml = details.map(d => `<li style="margin-bottom: 6px;">${escapeHtml(d)}</li>`).join('');
  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0c0a09; color: #f5f5f4; padding: 32px 20px;">
  <div style="max-width: 540px; margin: 0 auto; background: #1c1917; border: 1px solid rgba(255,255,255,0.1); border-radius: 12px; padding: 28px;">
    <span style="display: inline-block; background: ${badgeColor}; color: #ffffff; font-size: 11px; font-weight: 700; letter-spacing: 0.06em; padding: 4px 10px; border-radius: 999px; margin-bottom: 14px;">${badgeLabel}</span>
    <h1 style="margin: 0 0 12px 0; font-size: 19px; color: #ffffff;">${escapeHtml(heading)}</h1>
    <ul style="color: #d6d3d1; font-size: 13px; line-height: 1.5; padding-left: 18px; margin: 0 0 18px 0;">${linesHtml}</ul>
    <p style="margin: 0; color: #a8a29e; font-size: 12px;">Timestamp (UTC): ${new Date().toISOString()}</p>
  </div>
</body>
</html>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${resendKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [alertEmail],
      subject,
      html,
      text: `${heading}\n\n${details.map(d => `- ${d}`).join('\n')}\n\nTimestamp: ${new Date().toISOString()}\n`
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { sent: false, status: res.status, reason: errText || `HTTP ${res.status}` };
  }
  return { sent: true };
}

export async function onRequest(context) {
  const { request, env } = context;
  const responseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff'
  };

  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: responseHeaders,
      status: 405
    });
  }

  if (!env || !env.CRON_SECRET) {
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

  const nowSec = Math.floor(Date.now() / 1000);
  const failures = [];
  const checks = {
    secrets: { ok: false },
    schema: { ok: false, missing: [] },
    authCanary: { ok: false },
    recentErrors: { ok: false, auth5xxLast30m: 0, api5xxLast30m: 0 }
  };

  const resendKey = env.RESEND_API_KEY || '';
  const fromEmail = env.FROM_EMAIL || 'Anypod <login@anypod.org>';
  const alertEmail = env.ALERT_EMAIL || 'steffen.klaue@gmail.com';

  if (!resendKey) {
    failures.push('Missing RESEND_API_KEY binding');
  } else {
    checks.secrets.ok = true;
  }

  const db = env.DB;
  let hasAlertStateTable = false;

  if (!db) {
    failures.push('Missing DB D1 binding');
  } else {
    const missingSchema = [];
    for (const [tableName, requiredCols] of Object.entries(REQUIRED_SCHEMA)) {
      try {
        const res = await db.prepare(`PRAGMA table_info(${tableName})`).all();
        const cols = new Set((res?.results || []).map(r => r.name));
        if (cols.size === 0) {
          missingSchema.push(`table:${tableName}`);
          continue;
        }
        if (tableName === 'cron_alert_state') {
          hasAlertStateTable = true;
        }
        for (const col of requiredCols) {
          if (!cols.has(col)) {
            missingSchema.push(`column:${tableName}.${col}`);
          }
        }
      } catch (err) {
        missingSchema.push(`error:${tableName}:${err.message}`);
      }
    }

    checks.schema.missing = missingSchema;
    if (missingSchema.length === 0) {
      checks.schema.ok = true;
    } else {
      failures.push(`D1 schema drift: ${missingSchema.join(', ')}`);
    }

    const canaryIpHash = await hashToken(`canary-ip:${nowSec}:${crypto.randomUUID()}`);
    const canaryToken = `canary_${crypto.randomUUID().replace(/-/g, '')}`;
    const canaryTokenHash = await hashToken(canaryToken);
    const canaryEmail = `healthcheck-${nowSec}@anypod.invalid`;

    try {
      await db.prepare('SELECT id, last_active_at, warned_30d_at, warned_50d_at FROM users LIMIT 1').first();
      await db.batch([
        db.prepare('INSERT INTO auth_rate_limits (ip_hash, created_at) VALUES (?, unixepoch())').bind(canaryIpHash),
        db.prepare('INSERT INTO pending_auth_tokens (token_hash, email, expires_at, used) VALUES (?, ?, ?, 0)').bind(canaryTokenHash, canaryEmail, nowSec + 120)
      ]);
      const redeemRes = await db.prepare(
        'UPDATE pending_auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0 AND expires_at > unixepoch() RETURNING email'
      ).bind(canaryTokenHash).all();
      const redeemedEmail = redeemRes?.results?.[0]?.email || '';
      if (redeemedEmail !== canaryEmail) {
        failures.push('Auth canary token redeem mismatch');
      } else {
        checks.authCanary.ok = true;
      }
    } catch (err) {
      failures.push(`Auth canary failed: ${err.message}`);
    } finally {
      try {
        await db.batch([
          db.prepare('DELETE FROM pending_auth_tokens WHERE token_hash = ?').bind(canaryTokenHash),
          db.prepare('DELETE FROM auth_rate_limits WHERE ip_hash = ?').bind(canaryIpHash)
        ]);
      } catch (_) {}
    }

    try {
      const since = nowSec - AUTH_5XX_WINDOW_SECONDS;
      const auth5xx = await db.prepare(
        "SELECT COUNT(*) as c FROM api_request_logs WHERE created_at >= ? AND status_code >= 500 AND endpoint LIKE '/api/auth/%'"
      ).bind(since).first('c');
      const api5xx = await db.prepare(
        'SELECT COUNT(*) as c FROM api_request_logs WHERE created_at >= ? AND status_code >= 500'
      ).bind(since).first('c');

      checks.recentErrors.auth5xxLast30m = Number(auth5xx) || 0;
      checks.recentErrors.api5xxLast30m = Number(api5xx) || 0;

      if (checks.recentErrors.auth5xxLast30m > 0) {
        failures.push(`Detected ${checks.recentErrors.auth5xxLast30m} auth 5xx error(s) in last 30m`);
      } else if (checks.recentErrors.api5xxLast30m >= API_5XX_THRESHOLD) {
        failures.push(`Detected ${checks.recentErrors.api5xxLast30m} API 5xx errors in last 30m`);
      } else {
        checks.recentErrors.ok = true;
      }
    } catch (err) {
      failures.push(`Error log check failed: ${err.message}`);
    }
  }

  const isHealthy = failures.length === 0;
  const errorSignature = failures.join(' | ');
  let alertAction = 'none';

  let prevState = null;
  if (db && hasAlertStateTable) {
    try {
      prevState = await db.prepare(
        'SELECT alert_key, status, last_error, last_alert_at FROM cron_alert_state WHERE alert_key = ?'
      ).bind(ALERT_STATE_KEY).first();
    } catch (_) {}
  }

  if (!isHealthy) {
    const lastAlertAt = Number(prevState?.last_alert_at) || 0;
    const prevStatus = prevState?.status || 'ok';
    const cooldownElapsed = (nowSec - lastAlertAt) >= ALERT_COOLDOWN_SECONDS;
    const isNewOutage = prevStatus !== 'fail';

    if (isNewOutage || cooldownElapsed) {
      const sendRes = await sendAlertEmail({
        resendKey,
        fromEmail,
        alertEmail,
        subject: `[Anypod Alert] Production Healthcheck Failed (${failures.length})`,
        heading: 'Anypod Production Healthcheck Failed',
        details: failures,
        isRecovery: false
      });
      alertAction = sendRes.sent
        ? (isNewOutage ? 'sent_outage' : 'sent_reminder')
        : `send_failed:${sendRes.reason || 'unknown'}`;
      if (db && hasAlertStateTable) {
        const recordedAlertAt = sendRes.sent ? nowSec : lastAlertAt;
        await db.prepare(
          `INSERT INTO cron_alert_state (alert_key, status, last_error, last_alert_at, updated_at)
           VALUES (?, 'fail', ?, ?, unixepoch())
           ON CONFLICT(alert_key) DO UPDATE SET
             status = 'fail',
             last_error = excluded.last_error,
             last_alert_at = excluded.last_alert_at,
             updated_at = unixepoch()`
        ).bind(ALERT_STATE_KEY, errorSignature, recordedAlertAt).run().catch(() => {});
      }
    } else {
      alertAction = 'suppressed_cooldown';
      if (db && hasAlertStateTable) {
        await db.prepare(
          `UPDATE cron_alert_state SET last_error = ?, updated_at = unixepoch() WHERE alert_key = ?`
        ).bind(errorSignature, ALERT_STATE_KEY).run().catch(() => {});
      }
    }
  } else {
    if (prevState && prevState.status === 'fail') {
      const recRes = await sendAlertEmail({
        resendKey,
        fromEmail,
        alertEmail,
        subject: '[Anypod Resolved] Production Healthcheck Recovered',
        heading: 'Anypod Production Healthcheck Recovered',
        details: [
          `Previous failure cleared: ${prevState.last_error || 'unknown'}`,
          'All auth canary, schema, and error-rate checks passed.'
        ],
        isRecovery: true
      });
      alertAction = recRes.sent ? 'sent_recovery' : `recovery_send_failed:${recRes.reason || 'unknown'}`;
    }
    if (db && hasAlertStateTable) {
      await db.prepare(
        `INSERT INTO cron_alert_state (alert_key, status, last_error, last_alert_at, updated_at)
         VALUES (?, 'ok', NULL, ?, unixepoch())
         ON CONFLICT(alert_key) DO UPDATE SET
           status = 'ok',
           last_error = NULL,
           updated_at = unixepoch()`
      ).bind(ALERT_STATE_KEY, Number(prevState?.last_alert_at) || 0).run().catch(() => {});
    }
  }

  return new Response(JSON.stringify({
    status: isHealthy ? 'ok' : 'fail',
    failures,
    checks,
    alertAction,
    timestamp: new Date(nowSec * 1000).toISOString()
  }), {
    status: isHealthy ? 200 : 503,
    headers: responseHeaders
  });
}
