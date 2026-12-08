import {
  getUserFromRequest,
  getCookieDomainAttr,
  getCorsHeaders,
  normalizeEmail,
  isCrossSiteCookieRequest,
  withNoStoreHeaders
} from '../utils.js';

export async function onRequest(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  const baseHeaders = withNoStoreHeaders(getCorsHeaders(request, 'POST, DELETE, OPTIONS'));

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: baseHeaders, status: 204 });
  }

  if (request.method !== 'POST' && request.method !== 'DELETE') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: baseHeaders,
      status: 405
    });
  }

  if (isCrossSiteCookieRequest(request)) {
    return new Response(JSON.stringify({ error: 'Forbidden cross-site request' }), {
      headers: baseHeaders,
      status: 403
    });
  }

  const db = env.DB;
  if (!db) {
    return new Response(JSON.stringify({ error: 'Service temporarily unavailable.' }), {
      headers: baseHeaders,
      status: 500
    });
  }

  try {
    const user = await getUserFromRequest(request, env, waitUntil);
    if (!user) {
      return new Response(JSON.stringify({ error: 'Unauthorized: Valid session required to delete account' }), {
        headers: baseHeaders,
        status: 401
      });
    }

    const userId = user.id;
    const rawEmail = (user.email || '').trim().toLowerCase();
    const normEmail = normalizeEmail(rawEmail);

    await db.batch([
      db.prepare('DELETE FROM show_feed_tokens WHERE show_id IN (SELECT id FROM shows WHERE owner_id = ?)').bind(userId),
      db.prepare('DELETE FROM episodes WHERE show_id IN (SELECT id FROM shows WHERE owner_id = ?)').bind(userId),
      db.prepare('DELETE FROM shows WHERE owner_id = ?').bind(userId),
      db.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM playback_state WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM favorites WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM user_sessions WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM auth_tokens WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM pending_auth_tokens WHERE email = ? OR email = ?').bind(normEmail, rawEmail),
      db.prepare('DELETE FROM users WHERE id = ?').bind(userId)
    ]);

    const domainAttr = getCookieDomainAttr(request);
    const headers = new Headers(baseHeaders);
    headers.append('Set-Cookie', `anypod_session=; Path=/; HttpOnly; Secure; SameSite=Lax${domainAttr}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
    headers.append('Set-Cookie', `podcast_session=; Path=/; HttpOnly; Secure; SameSite=Lax${domainAttr}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);

    return new Response(JSON.stringify({
      success: true,
      message: 'Account and all synced cloud data permanently wiped.'
    }), {
      headers,
      status: 200
    });
  } catch (err) {
    console.error('[auth/delete-account] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: baseHeaders,
      status: 500
    });
  }
}
