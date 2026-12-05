import { hashToken, getCookieDomainAttr, getCorsHeaders, normalizeEmail } from '../utils.js';
import { verifyToken } from '../verifyToken.js';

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
    const token = body.token ? String(body.token).trim() : '';

    if (!token) {
      return new Response(JSON.stringify({ error: 'Token is required' }), {
        headers: corsHeaders,
        status: 400
      });
    }

    const db = env.DB;
    if (!db) {
      return new Response(JSON.stringify({ error: 'Database binding unconfigured' }), {
        headers: corsHeaders,
        status: 500
      });
    }

    const tokenHash = await hashToken(token);

    let userId = null;
    let pendingEmail = null;

    const pendingUpdateResult = await db.prepare(
      'UPDATE pending_auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0 AND expires_at > unixepoch() RETURNING email'
    ).bind(tokenHash).all();

    if (pendingUpdateResult.results && pendingUpdateResult.results.length > 0) {
      pendingEmail = pendingUpdateResult.results[0].email;
    } else {
      const existingPending = await db.prepare(
        'SELECT email, token_hash, used, expires_at FROM pending_auth_tokens WHERE token_hash = ? AND used = 0'
      ).bind(tokenHash).first();

      if (existingPending && Number(existingPending.used) === 0 && existingPending.token_hash && (await verifyToken(token, existingPending.token_hash))) {
        if (existingPending.expires_at > Math.floor(Date.now() / 1000)) {
          const markPendingUsed = await db.prepare(
            'UPDATE pending_auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0'
          ).bind(tokenHash).run();
          if (markPendingUsed?.meta?.changes === undefined || markPendingUsed.meta.changes > 0) {
            pendingEmail = existingPending.email;
          }
        }
      }
    }

    if (pendingEmail) {
      const normalizedPendingEmail = normalizeEmail(pendingEmail);
      let existingUser = await db.prepare(
        'SELECT id FROM users WHERE email = ? OR email = ?'
      ).bind(normalizedPendingEmail, pendingEmail).first();
      if (!existingUser) {
        const newUserId = `usr_${crypto.randomUUID()}`;
        await db.prepare(
          'INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT(email) DO NOTHING'
        ).bind(newUserId, normalizedPendingEmail).run();
        existingUser = await db.prepare('SELECT id FROM users WHERE email = ?').bind(normalizedPendingEmail).first();
      }
      if (existingUser) {
        userId = existingUser.id;
      }
    }

    if (!userId) {
      const updateResult = await db.prepare(
        'UPDATE auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0 AND expires_at > unixepoch() RETURNING user_id'
      ).bind(tokenHash).all();

      if (updateResult.results && updateResult.results.length > 0) {
        userId = updateResult.results[0].user_id;
      } else {
        const existingToken = await db.prepare(
          'SELECT user_id, token_hash, used, expires_at FROM auth_tokens WHERE token_hash = ? AND used = 0'
        ).bind(tokenHash).first();

        if (existingToken && Number(existingToken.used) === 0 && existingToken.token_hash && (await verifyToken(token, existingToken.token_hash))) {
          if (existingToken.expires_at > Math.floor(Date.now() / 1000)) {
            const markUsed = await db.prepare(
              'UPDATE auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0'
            ).bind(tokenHash).run();
            if (markUsed?.meta?.changes === undefined || markUsed.meta.changes > 0) {
              userId = existingToken.user_id;
            }
          }
        }
      }
    }

    if (!userId) {
      return new Response(JSON.stringify({ error: 'Invalid or expired token' }), {
        headers: corsHeaders,
        status: 401
      });
    }

    db.prepare('UPDATE users SET last_active_at = unixepoch(), warned_30d_at = NULL, warned_50d_at = NULL WHERE id = ?').bind(userId).run().catch(() => {});

    const sessionBuffer = new Uint8Array(32);
    crypto.getRandomValues(sessionBuffer);
    const rawSessionToken = Array.from(sessionBuffer).map(b => b.toString(16).padStart(2, '0')).join('');
    const sessionHash = await hashToken(rawSessionToken);

    const sessionExpiresAt = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

    await db.prepare(
      'INSERT INTO user_sessions (session_hash, user_id, expires_at) VALUES (?, ?, ?)'
    ).bind(sessionHash, userId, sessionExpiresAt).run();

    const domainAttr = getCookieDomainAttr(request);
    const headers = new Headers(corsHeaders);
    headers.set('Set-Cookie', `podcast_session=${rawSessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax${domainAttr}; Max-Age=2592000`);

    return new Response(JSON.stringify({ success: true, sessionToken: rawSessionToken }), {
      headers,
      status: 200
    });

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      headers: corsHeaders,
      status: 500
    });
  }
}
