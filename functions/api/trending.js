import { getCorsHeaders, isValidExternalUrl } from './utils.js';

const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'key', 'auth', 'secret', 'password', 'pass', 'sig',
  'signature', 'code', 'api_key', 'apikey', 'access_token', 'uid', 'u', 'p'
]);

function isPublicTrendingFeedUrl(feedUrl) {
  if (!isValidExternalUrl(feedUrl)) return false;
  try {
    const parsed = new URL(feedUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const lowerPath = parsed.pathname.toLowerCase();
    if (/\/(?:private|secret|token|patreon|member|subscriber)\//i.test(lowerPath)) {
      return false;
    }
    for (const [k, v] of parsed.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(kl)) return false;
      if (/^[a-f0-9]{16,}$/i.test(v) || /^[a-zA-Z0-9_-]{24,}$/.test(v)) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const corsHeaders = {
    ...getCorsHeaders(request, 'GET, HEAD, OPTIONS'),
    'X-Content-Type-Options': 'nosniff'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  const jsonHeaders = {
    ...corsHeaders,
    'Content-Type': 'application/json; charset=utf-8'
  };

  const url = new URL(request.url);
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const normUrl = new URL(url.origin + url.pathname);
  const cacheKey = new Request(normUrl.toString(), { method: 'GET' });

  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(jsonHeaders);
        const cc = cached.headers.get('Cache-Control');
        if (cc) hitHeaders.set('Cache-Control', cc);
        const body = request.method === 'HEAD' ? null : cached.body;
        return new Response(body, { status: cached.status, headers: hitHeaders });
      }
    } catch (_) {}
  }

  const db = env && env.DB;
  if (!db) {
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ shows: [] }), {
      status: 200,
      headers: { ...jsonHeaders, 'Cache-Control': 'no-store' }
    });
  }

  try {
    const { results } = await db.prepare(`
      SELECT
        feed_url AS feedUrl,
        MAX(title) AS title,
        MAX(artwork) AS artworkUrl
      FROM subscriptions
      WHERE feed_url LIKE 'https://%'
        AND LOWER(feed_url) NOT LIKE 'https://localhost%'
        AND LOWER(feed_url) NOT LIKE 'https://127.0.0.1%'
        AND LOWER(feed_url) NOT LIKE 'https://0.0.0.0%'
        AND LOWER(feed_url) NOT LIKE '%.local%'
        AND LOWER(feed_url) NOT LIKE '%.test%'
        AND LOWER(feed_url) NOT LIKE '%example.com%'
        AND LOWER(feed_url) NOT LIKE '%token=%'
        AND LOWER(feed_url) NOT LIKE '%secret=%'
        AND LOWER(feed_url) NOT LIKE '%auth=%'
        AND LOWER(feed_url) NOT LIKE '%/private/%'
      GROUP BY feed_url
      HAVING COUNT(DISTINCT user_id) >= 2
      ORDER BY COUNT(DISTINCT user_id) DESC, MAX(created_at) DESC
      LIMIT 20
    `).all();

    const shows = (results || [])
      .filter(row => row && row.feedUrl && isPublicTrendingFeedUrl(row.feedUrl))
      .map(row => ({
        feedUrl: row.feedUrl,
        title: row.title || '',
        artworkUrl: row.artworkUrl || ''
      }));

    const payload = JSON.stringify({ shows });
    const neutralHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=86400, s-maxage=86400'
    };

    if (cache) {
      try {
        context.waitUntil(cache.put(cacheKey, new Response(payload, { status: 200, headers: neutralHeaders })));
      } catch (_) {}
    }

    return new Response(request.method === 'HEAD' ? null : payload, {
      status: 200,
      headers: {
        ...jsonHeaders,
        'Cache-Control': 'public, max-age=86400, s-maxage=86400'
      }
    });
  } catch (_) {
    return new Response(request.method === 'HEAD' ? null : JSON.stringify({ shows: [] }), {
      status: 200,
      headers: { ...jsonHeaders, 'Cache-Control': 'no-store' }
    });
  }
}
