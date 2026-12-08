import { readTextWithByteLimit } from './utils.js';

const MAX_DIRECTORY_BYTES = 1024 * 1024;

function getDirectoryCorsHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Session-Token'
  };
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: getDirectoryCorsHeaders() });
}

export async function onRequestGet(context) {
  const { request } = context;
  const url = new URL(request.url);
  const term = url.searchParams.get('term') || url.searchParams.get('q') || '';
  const rawCountry = (url.searchParams.get('country') || '').trim();
  const country = /^[a-z]{2}$/i.test(rawCountry) ? rawCountry.toLowerCase() : '';
  const parsedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 50) : 50;

  const corsHeaders = getDirectoryCorsHeaders();

  if (!term.trim()) {
    return new Response(JSON.stringify({ resultCount: 0, results: [] }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const normUrl = new URL(url.origin + url.pathname);
  normUrl.searchParams.set('term', term.trim().toLowerCase());
  if (country) normUrl.searchParams.set('country', country);
  normUrl.searchParams.set('limit', String(limit));
  const cacheKey = new Request(normUrl.toString(), { method: 'GET' });
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    } catch (_) {}
  }

  const countryParam = country ? `&country=${encodeURIComponent(country)}` : '';
  const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(term.trim())}&entity=podcast${countryParam}&limit=${encodeURIComponent(String(limit))}`;

  try {
    const res = await fetch(itunesUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(8000)
    });

    if (!res.ok) {
      try { await res.body?.cancel(); } catch (_) {}
      return new Response(JSON.stringify({ resultCount: 0, results: [], rateLimited: true, upstreamStatus: res.status }), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Cache-Control': 'no-store'
        }
      });
    }

    const data = await readTextWithByteLimit(res, MAX_DIRECTORY_BYTES);
    const parsed = JSON.parse(data);
    const hasResults = parsed.results && parsed.results.length > 0;

    const response = new Response(data, {
      headers: {
        ...corsHeaders,
        'Cache-Control': hasResults ? 'public, max-age=3600, s-maxage=3600' : 'no-store'
      }
    });

    if (cache && hasResults) {
      try {
        context.waitUntil(cache.put(cacheKey, response.clone()));
      } catch (_) {}
    }

    return response;
  } catch (err) {
    return new Response(JSON.stringify({ resultCount: 0, results: [], error: err.message }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'no-store'
      }
    });
  }
}
