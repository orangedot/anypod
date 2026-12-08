import {
  hashToken,
  getCookieDomainAttr,
  getCorsHeaders,
  isCrossSiteCookieRequest,
  withNoStoreHeaders
} from '../utils.js';

export async function onRequest(context) {
  const { request, env } = context;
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
    let cookieSessionToken = null;
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookiePairs = cookieHeader.split(';');
    for (const pair of cookiePairs) {
      const [k, ...v] = pair.trim().split('=');
      if (k === 'anypod_session' || k === 'podcast_session') {
        cookieSessionToken = v.join('=').trim();
        break;
      }
    }

    if (cookieSessionToken && isCrossSiteCookieRequest(request)) {
      return new Response(JSON.stringify({ error: 'Forbidden cross-site request' }), {
        headers: baseHeaders,
        status: 403
      });
    }

    let rawSessionToken = cookieSessionToken || request.headers.get('X-Session-Token');

    if (!rawSessionToken) {
      try {
        const body = await request.json();
        if (body && body.sessionToken) {
          rawSessionToken = String(body.sessionToken).trim();
        }
      } catch (_) {}
    }

    if (rawSessionToken && env.DB) {
      const sessionHash = await hashToken(rawSessionToken);
      await env.DB.prepare('DELETE FROM user_sessions WHERE session_hash = ?').bind(sessionHash).run();
    }

    const domainAttr = getCookieDomainAttr(request);
    const headers = new Headers(baseHeaders);
    headers.append('Set-Cookie', `anypod_session=; Path=/; HttpOnly; Secure; SameSite=Lax${domainAttr}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
    headers.append('Set-Cookie', `podcast_session=; Path=/; HttpOnly; Secure; SameSite=Lax${domainAttr}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);

    return new Response(JSON.stringify({ success: true }), {
      headers,
      status: 200
    });
  } catch (err) {
    console.error('[auth/logout] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: baseHeaders,
      status: 500
    });
  }
}
