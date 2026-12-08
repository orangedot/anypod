import { getCorsHeaders, isValidExternalUrl, safeExternalFetch, readTextWithByteLimit, readRssPrefixWithItemCap } from './utils.js';

const MAX_BATCH_FEEDS = 8;
const PER_FEED_TIMEOUT_MS = 8000;
const MAX_FEED_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024;

export async function onRequest(context) {
  const { request } = context;
  const corsHeaders = {
    ...getCorsHeaders(request, 'POST, OPTIONS'),
    'X-Content-Type-Options': 'nosniff'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
      status: 405
    });
  }

  try {
    const rawBody = await readTextWithByteLimit(request, MAX_REQUEST_BYTES);
    const payload = JSON.parse(rawBody);
    const rawUrls = Array.isArray(payload?.urls) ? payload.urls : [];
    const trimmedUrls = rawUrls
      .filter((u) => typeof u === 'string' && u.trim().length > 0)
      .map((u) => u.trim())
      .slice(0, MAX_BATCH_FEEDS);

    const uniqueUrls = Array.from(new Set(trimmedUrls));

    if (uniqueUrls.length === 0) {
      return new Response(JSON.stringify({ error: 'urls array required' }), {
        headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
        status: 400
      });
    }

    const resultMap = new Map();
    await Promise.all(
      uniqueUrls.map(async (targetUrl) => {
        if (!isValidExternalUrl(targetUrl)) {
          resultMap.set(targetUrl, { url: targetUrl, ok: false, status: 400, error: 'Invalid external feed URL' });
          return;
        }
        try {
          const res = await safeExternalFetch(targetUrl, {
            headers: {
              'User-Agent': 'Anypod/1.0 (+https://anypod.org)',
              'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
            },
            signal: AbortSignal.timeout(PER_FEED_TIMEOUT_MS)
          });

          if (!res.ok) {
            try { await res.body?.cancel(); } catch (_) {}
            resultMap.set(targetUrl, { url: targetUrl, ok: false, status: res.status, error: `Upstream HTTP ${res.status}` });
            return;
          }

          const text = await readRssPrefixWithItemCap(res, MAX_FEED_BYTES, 80);
          resultMap.set(targetUrl, {
            url: targetUrl,
            ok: true,
            status: res.status,
            etag: res.headers.get('etag') || null,
            lastModified: res.headers.get('last-modified') || null,
            body: text
          });
        } catch (err) {
          resultMap.set(targetUrl, {
            url: targetUrl,
            ok: false,
            status: err?.status === 413 ? 413 : 502,
            error: err?.message || 'Fetch failed'
          });
        }
      })
    );

    const results = trimmedUrls.map((u) => resultMap.get(u));

    return new Response(JSON.stringify({ results }), {
      headers: {
        ...corsHeaders,
        'Cache-Control': 'no-store'
      },
      status: 200
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err?.message || 'Invalid JSON body' }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' },
      status: err?.status === 413 ? 413 : 400
    });
  }
}
