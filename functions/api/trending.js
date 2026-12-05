import { getCorsHeaders, isValidExternalUrl } from './utils.js';

export async function onRequest(context) {
  const { request, env } = context;
  const corsHeaders = getCorsHeaders(request, 'GET, HEAD, OPTIONS');

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' }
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
      if (cached) return cached;
    } catch (_) {}
  }

  const db = env && env.DB;
  if (!db) {
    return new Response(JSON.stringify({ shows: [] }), {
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
      GROUP BY feed_url
      ORDER BY COUNT(DISTINCT user_id) DESC, MAX(created_at) DESC
      LIMIT 20
    `).all();

    const shows = (results || [])
      .filter(row => row && row.feedUrl && isValidExternalUrl(row.feedUrl))
      .map(row => ({
        feedUrl: row.feedUrl,
        title: row.title || '',
        artworkUrl: row.artworkUrl || ''
      }));

    const response = new Response(JSON.stringify({ shows }), {
      status: 200,
      headers: {
        ...jsonHeaders,
        'Cache-Control': 'public, max-age=86400, s-maxage=86400'
      }
    });

    if (cache) {
      try {
        context.waitUntil(cache.put(cacheKey, response.clone()));
      } catch (_) {}
    }

    return response;
  } catch (_) {
    return new Response(JSON.stringify({ shows: [] }), {
      status: 200,
      headers: { ...jsonHeaders, 'Cache-Control': 'no-store' }
    });
  }
}
