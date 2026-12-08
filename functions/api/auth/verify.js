import { hashToken, getCookieDomainAttr, getCorsHeaders, normalizeEmail, withNoStoreHeaders } from '../utils.js';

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
    const token = body.token ? String(body.token).trim() : '';

    if (!token) {
      return new Response(JSON.stringify({ error: 'Token is required' }), {
        headers: baseHeaders,
        status: 400
      });
    }

    const db = env.DB;
    if (!db) {
      return new Response(JSON.stringify({ error: 'Service temporarily unavailable.' }), {
        headers: baseHeaders,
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
      }
    }

    if (!userId) {
      return new Response(JSON.stringify({ error: 'Invalid or expired token' }), {
        headers: baseHeaders,
        status: 401
      });
    }

    const sessionBuffer = new Uint8Array(32);
    crypto.getRandomValues(sessionBuffer);
    const rawSessionToken = Array.from(sessionBuffer).map(b => b.toString(16).padStart(2, '0')).join('');
    const sessionHash = await hashToken(rawSessionToken);
    const sessionExpiresAt = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

    await db.batch([
      db.prepare('UPDATE users SET last_active_at = unixepoch(), warned_30d_at = NULL, warned_50d_at = NULL WHERE id = ?').bind(userId),
      db.prepare('INSERT INTO user_sessions (session_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(sessionHash, userId, sessionExpiresAt)
    ]);

    if (waitUntil) {
      const cleanupStmts = [
        db.prepare('DELETE FROM auth_tokens WHERE user_id = ? AND (expires_at <= unixepoch() OR used = 1)').bind(userId)
      ];
      if (pendingEmail) {
        const normEmail = normalizeEmail(pendingEmail);
        cleanupStmts.push(
          db.prepare('DELETE FROM pending_auth_tokens WHERE (email = ? OR email = ?) AND (expires_at <= unixepoch() OR used = 1)').bind(normEmail, pendingEmail)
        );
      }
      waitUntil(db.batch(cleanupStmts).catch(() => {}));
    }

    const domainAttr = getCookieDomainAttr(request);
    const headers = new Headers(baseHeaders);
    headers.set('Set-Cookie', `anypod_session=${rawSessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax${domainAttr}; Max-Age=2592000`);

    return new Response(JSON.stringify({ success: true, sessionToken: rawSessionToken }), {
      headers,
      status: 200
    });
  } catch (err) {
    console.error('[auth/verify] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: baseHeaders,
      status: 500
    });
  }
}
