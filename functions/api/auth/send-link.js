import { hashToken, getCorsHeaders, normalizeEmail } from '../utils.js';

function isLocalDevRequest(request) {
  try {
    const host = new URL(request.url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1';
  } catch (_) {
    return false;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const corsHeaders = getCorsHeaders(request, 'POST, OPTIONS');

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: corsHeaders,
      status: 405
    });
  }

  try {
    const body = await request.json();
    const rawEmail = body.email ? String(body.email).trim() : '';

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!rawEmail || rawEmail.length > 120 || !emailRegex.test(rawEmail)) {
      return new Response(JSON.stringify({ error: 'Valid email address required.' }), {
        headers: corsHeaders,
        status: 400
      });
    }

    const email = rawEmail.toLowerCase();
    const normalizedEmail = normalizeEmail(rawEmail);

    const db = env.DB;
    if (!db) {
      return new Response(JSON.stringify({ error: 'Database binding unconfigured' }), {
        headers: corsHeaders,
        status: 500
      });
    }

    const existingUser = await db.prepare('SELECT id, email FROM users WHERE email = ? OR email = ?').bind(normalizedEmail, email).first();
    const recentPendingAttempts = await db.prepare(
      'SELECT COUNT(*) as count FROM pending_auth_tokens WHERE email = ? AND created_at > (unixepoch() - 600)'
    ).bind(normalizedEmail).first('count');
    if (Number(recentPendingAttempts) >= 5) {
      return new Response(JSON.stringify({ error: 'Too many login attempts. Please wait a few minutes before trying again.' }), {
        headers: corsHeaders,
        status: 429
      });
    }
    if (existingUser) {
      const recentAuthAttempts = await db.prepare(
        'SELECT COUNT(*) as count FROM auth_tokens WHERE user_id = ? AND created_at > (unixepoch() - 600)'
      ).bind(existingUser.id).first('count');
      if (Number(recentAuthAttempts) >= 5) {
        return new Response(JSON.stringify({ error: 'Too many login attempts. Please wait a few minutes before trying again.' }), {
          headers: corsHeaders,
          status: 429
        });
      }
    } else {
      const recentPendingSignups = await db.prepare(
        'SELECT COUNT(DISTINCT email) as count FROM pending_auth_tokens WHERE created_at > (unixepoch() - 600)'
      ).first('count');
      if (Number(recentPendingSignups) >= 30) {
        return new Response(JSON.stringify({ error: 'Registration rate limit reached. Please wait a few minutes before trying again.' }), {
          headers: corsHeaders,
          status: 429
        });
      }
    }

    const tokenBuffer = new Uint8Array(32);
    crypto.getRandomValues(tokenBuffer);
    const rawToken = Array.from(tokenBuffer).map(b => b.toString(16).padStart(2, '0')).join('');
    const tokenHash = await hashToken(rawToken);

    const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;

    function isAllowedOrigin(originStr) {
      if (!originStr || typeof originStr !== 'string') return false;
      try {
        const u = new URL(originStr);
        const host = u.hostname.toLowerCase();
        if (host === 'anypod.org' || host.endsWith('.anypod.org')) {
          return u.protocol === 'https:' || u.protocol === 'http:';
        }
        if (host === 'localhost' || host === '127.0.0.1') {
          return true;
        }
        return false;
      } catch (_) {
        return false;
      }
    }

    let appUrl = '';
    if (body && body.origin && isAllowedOrigin(body.origin)) {
      appUrl = new URL(body.origin).origin;
    }
    if (!appUrl) {
      const originHeader = request.headers.get('Origin');
      if (originHeader && isAllowedOrigin(originHeader)) {
        appUrl = originHeader;
      }
    }
    if (!appUrl) {
      const referer = request.headers.get('Referer');
      if (referer && isAllowedOrigin(referer)) {
        appUrl = new URL(referer).origin;
      }
    }
    if (!appUrl) {
      try {
        const reqOrigin = new URL(request.url).origin;
        if (isAllowedOrigin(reqOrigin)) {
          appUrl = reqOrigin;
        }
      } catch (e) {}
    }
    if (!appUrl || appUrl === 'null') {
      appUrl = env.APP_URL || 'https://anypod.org';
    }
    appUrl = appUrl.replace(/\/$/, '');

    const fromEmail = env.FROM_EMAIL || 'onboarding@resend.dev';
    const verifyUrl = `${appUrl}/auth/verify/?token=${rawToken}`;

    const resendKey = env.RESEND_API_KEY;
    const isLocalDev = isLocalDevRequest(request);
    if (!resendKey) {
      if (isLocalDev) {
        await db.prepare(
          'INSERT INTO pending_auth_tokens (token_hash, email, expires_at, used) VALUES (?, ?, ?, 0)'
        ).bind(tokenHash, normalizedEmail, expiresAt).run();
        return new Response(JSON.stringify({
          success: true,
          devNotice: 'No RESEND_API_KEY configured. Click link below to sign in locally:',
          verifyUrl
        }), {
          headers: corsHeaders,
          status: 200
        });
      }
      return new Response(JSON.stringify({ error: 'Email login service temporarily unavailable.' }), {
        headers: corsHeaders,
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
      const errText = await resendRes.text();
      if (isLocalDev) {
        await db.prepare(
          'INSERT INTO pending_auth_tokens (token_hash, email, expires_at, used) VALUES (?, ?, ?, 0)'
        ).bind(tokenHash, normalizedEmail, expiresAt).run();
        return new Response(JSON.stringify({
          success: true,
          sandboxNotice: 'Local Dev Sandbox Mode:',
          verifyUrl
        }), {
          headers: corsHeaders,
          status: 200
        });
      }
      throw new Error(`Resend email delivery failed (${resendRes.status}): ${errText}`);
    }

    await db.prepare(
      'INSERT INTO pending_auth_tokens (token_hash, email, expires_at, used) VALUES (?, ?, ?, 0)'
    ).bind(tokenHash, normalizedEmail, expiresAt).run();

    return new Response(JSON.stringify({ success: true }), {
      headers: corsHeaders,
      status: 200
    });

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      headers: corsHeaders,
      status: 500
    });
  }
}
