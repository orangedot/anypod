/**
 * Cloudflare Pages Middleware
 * 
 * 1. Canonical Domain Redirection:
 *    Leitet 'www.anypod.org' -> 'anypod.org' weiter (HTTP 301).
 * 
 * 2. Subdomain Routing:
 *    dj.anypod.org liefert an der Root '/' direkt /dj.html aus.
 */

async function logRequestToD1(db, entry) {
  try {
    await db.prepare(`
      INSERT INTO api_request_logs (created_at, endpoint, target_param, status_code, duration_ms, cache_status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      entry.createdAt,
      entry.endpoint,
      entry.targetParam || null,
      entry.statusCode,
      entry.durationMs,
      entry.cacheStatus || 'NONE'
    ).run();

    if (Math.random() < 0.02) {
      const cutoff = Math.floor(Date.now() / 1000) - 48 * 3600;
      await db.prepare('DELETE FROM api_request_logs WHERE created_at < ?').bind(cutoff).run();
    }
  } catch (_) {}
}

const STAGED_HSTS_HEADER = 'max-age=86400; includeSubDomains';

function redirectWithHsts(destinationUrl, status = 301) {
  return new Response(null, {
    status,
    headers: {
      Location: destinationUrl,
      'Strict-Transport-Security': STAGED_HSTS_HEADER
    }
  });
}

function buildSafePrimaryRedirect(url, rootPath) {
  const dest = new URL('https://anypod.org');
  const rawPath = (url.pathname === '/' || url.pathname === '') ? rootPath : url.pathname;
  dest.pathname = rawPath.replace(/\\/g, '/').replace(/^\/+/, '/');
  dest.search = url.search;
  if (dest.origin !== 'https://anypod.org') {
    return `https://anypod.org${rootPath}`;
  }
  return dest.toString();
}

function withHsts(response) {
  if (!response || response.status === 101 || response.headers.has('Strict-Transport-Security')) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Strict-Transport-Security', STAGED_HSTS_HEADER);
  const body = (response.status === 204 || response.status === 304) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const hostname = url.hostname.toLowerCase();

  // 1. Canonical Redirect www.anypod.org -> anypod.org
  if (hostname === 'www.anypod.org') {
    url.hostname = 'anypod.org';
    return redirectWithHsts(url.toString(), 301);
  }

  if (hostname === 'dj.anypod.org') {
    return redirectWithHsts(buildSafePrimaryRedirect(url, '/dj'), 301);
  }

  if (hostname === 'sets.anypod.org' || hostname === 'pulse.anypod.org') {
    return redirectWithHsts(buildSafePrimaryRedirect(url, '/sets'), 301);
  }

  if (hostname === 'studio.anypod.org') {
    return redirectWithHsts(buildSafePrimaryRedirect(url, '/studio'), 301);
  }

  if (url.pathname === '/dj' || url.pathname === '/dj/' || url.pathname === '/dj.html') {
    const assetUrl = new URL('/dj.html', url.origin);
    return withHsts(await context.env.ASSETS.fetch(new Request(assetUrl, context.request)));
  }

  if (url.pathname === '/sets' || url.pathname === '/sets/' || url.pathname === '/sets.html') {
    const assetUrl = new URL('/sets.html', url.origin);
    return withHsts(await context.env.ASSETS.fetch(new Request(assetUrl, context.request)));
  }

  if (url.pathname === '/audio' || url.pathname === '/audio/') {
    const assetUrl = new URL('/audio.html', url.origin);
    return withHsts(await context.env.ASSETS.fetch(new Request(assetUrl, context.request)));
  }

  if (url.pathname === '/studio' || url.pathname === '/studio/' || url.pathname === '/studio.html') {
    const assetUrl = new URL('/studio.html', url.origin);
    return withHsts(await context.env.ASSETS.fetch(new Request(assetUrl, context.request)));
  }

  const isApi = url.pathname.startsWith('/api/');
  const t0 = isApi ? Date.now() : 0;

  const response = withHsts(await context.next());

  if (isApi && context.env && context.env.DB) {
    const durationMs = Date.now() - t0;
    const shouldLog = response.status >= 400 || durationMs > 1500 || Math.random() < 0.02;
    if (shouldLog) {
      let targetParam = '';
      const rawTarget = url.searchParams.get('url');
      if (rawTarget) {
        try {
          targetParam = new URL(rawTarget).hostname;
        } catch (_) {
          targetParam = '';
        }
      }

      const cacheStatus = response.headers.get('cf-cache-status') || response.headers.get('x-cache') || 'NONE';

      const logEntry = {
        createdAt: Math.floor(Date.now() / 1000),
        endpoint: url.pathname,
        targetParam,
        statusCode: response.status,
        durationMs,
        cacheStatus
      };

      if (context.waitUntil) {
        context.waitUntil(logRequestToD1(context.env.DB, logEntry));
      } else {
        logRequestToD1(context.env.DB, logEntry).catch(() => {});
      }
    }
  }

  return response;
}