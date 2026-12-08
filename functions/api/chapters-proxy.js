import { isValidExternalUrl, safeExternalFetch, readTextWithByteLimit } from './utils.js';

const MAX_CHAPTERS_BYTES = 1024 * 1024;

export async function onRequest(context) {
  const { request } = context;
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
      status: 405
    });
  }

  const url = new URL(request.url);
  const targetUrl = url.searchParams.get('url');

  if (!targetUrl || !isValidExternalUrl(targetUrl)) {
    return new Response(JSON.stringify({ error: 'Invalid or missing chapter url' }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
      status: 400
    });
  }

  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKey = new Request(url.toString(), { method: 'GET' });
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    } catch (_) {}
  }

  try {
    const upstreamRes = await safeExternalFetch(targetUrl, {
      headers: {
        'User-Agent': 'Anypod/1.0 (+https://anypod.org)',
        'Accept': 'application/json, application/json+chapters, text/plain, */*'
      },
      cf: {
        cacheEverything: true,
        cacheTtl: 604800
      },
      signal: AbortSignal.timeout(8000)
    });

    if (!upstreamRes.ok) {
      try { await upstreamRes.body?.cancel(); } catch (_) {}
      return new Response(JSON.stringify({ error: `Upstream chapters error: ${upstreamRes.status}` }), {
        headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
        status: upstreamRes.status
      });
    }

    const text = await readTextWithByteLimit(upstreamRes, MAX_CHAPTERS_BYTES);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (parseErr) {
      return new Response(JSON.stringify({ error: `Invalid JSON returned by upstream: ${parseErr.message}` }), {
        headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
        status: 502
      });
    }

    const response = new Response(JSON.stringify(parsed), {
      headers: {
        ...corsHeaders,
        'Cache-Control': 'public, max-age=86400, s-maxage=604800'
      },
      status: 200
    });
    if (cache) {
      try {
        context.waitUntil(cache.put(cacheKey, response.clone()));
      } catch (_) {}
    }
    return response;
  } catch (err) {
    return new Response(JSON.stringify({ error: `Failed to fetch chapters: ${err.message}` }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
      status: err?.status === 413 ? 413 : 502
    });
  }
}
