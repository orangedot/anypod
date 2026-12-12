import { isValidExternalUrl, safeExternalFetch, readBodyWithByteLimit, withSafeProxyHeaders } from './utils.js';

const MAX_SLICE_BYTES = 262144;
const MAX_TOTAL_RANGE_BYTES = 2097152;
const ALLOWED_MEDIA_MIME = new Set([
  'application/ogg',
  'application/octet-stream',
  'binary/octet-stream',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif'
]);

export function decodeProxyTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  let decoded = rawUrl.trim();
  if (!decoded) return '';
  if (decoded.includes('&')) {
    decoded = decoded
      .replace(/&amp;/gi, '&')
      .replace(/&#0*38;/gi, '&')
      .replace(/&#x0*26;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'");
  }
  return decoded;
}

export function isAllowedMediaContentType(rawContentType) {
  if (!rawContentType) return true;
  const mime = rawContentType.split(';')[0].trim().toLowerCase();
  if (!mime) return true;
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return true;
  return ALLOWED_MEDIA_MIME.has(mime);
}

export async function onRequest(context) {
  const { request } = context;
  const urlParams = new URL(request.url).searchParams;
  const targetUrl = decodeProxyTargetUrl(urlParams.get('url'));

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type, X-Session-Token',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Type, X-Batch-Lengths, X-Total-Bytes'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
    });
  }

  if (!targetUrl || !isValidExternalUrl(targetUrl)) {
    return new Response('Invalid or disallowed url parameter', {
      status: 400,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
    });
  }

  const rangesParam = urlParams.get('ranges');
  if (request.method === 'GET' && rangesParam) {
    const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const cacheKey = new Request(new URL(request.url).toString(), { method: 'GET' });
    if (cache) {
      try {
        const cachedBatch = await cache.match(cacheKey);
        if (cachedBatch) return cachedBatch;
      } catch (_) {}
    }

    const rawPairs = rangesParam
      .split(',')
      .map(s => s.trim())
      .filter(s => /^\d+-\d+$/.test(s))
      .slice(0, 16);

    if (rawPairs.length === 0) {
      return new Response('Invalid ranges parameter', {
        status: 400,
        headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
      });
    }

    const parsedRanges = [];
    let totalRequestedBytes = 0;
    for (const pair of rawPairs) {
      const [startStr, endStr] = pair.split('-');
      const start = Number(startStr);
      const end = Number(endStr);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
        return new Response('Invalid byte range bounds', {
          status: 400,
          headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
        });
      }
      const span = end - start + 1;
      if (span > MAX_SLICE_BYTES) {
        return new Response('Requested range slice exceeds 256 KB limit', {
          status: 400,
          headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
        });
      }
      totalRequestedBytes += span;
      if (totalRequestedBytes > MAX_TOTAL_RANGE_BYTES) {
        return new Response('Total requested range bytes exceed 2 MB limit', {
          status: 400,
          headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
        });
      }
      parsedRanges.push({ pair, span });
    }

    try {
      let detectedTotalBytes = 0;
      const sliceBuffers = await Promise.all(
        parsedRanges.map(async ({ pair, span }) => {
          try {
            const res = await safeExternalFetch(targetUrl, {
              method: 'GET',
              headers: {
                'Range': `bytes=${pair}`,
                'User-Agent': 'Anypod/1.0 (+CloudflarePages)'
              },
              signal: AbortSignal.timeout(8000)
            });
            if (!detectedTotalBytes) {
              const cr = res.headers.get('content-range') || '';
              const m = cr.match(/\/(\d+)$/);
              if (m && parseInt(m[1], 10) > 100000) {
                detectedTotalBytes = parseInt(m[1], 10);
              }
            }
            if (res.status === 206 || res.status === 200) {
              if (res.status === 200) {
                const cl = Number(res.headers.get('content-length') || '0');
                if (!cl || cl > span) {
                  try { await res.body?.cancel(); } catch (_) {}
                  return new Uint8Array(0);
                }
              }
              const bytes = await readBodyWithByteLimit(res, Math.min(span, MAX_SLICE_BYTES));
              return bytes;
            }
            try { await res.body?.cancel(); } catch (_) {}
          } catch (_) {}
          return new Uint8Array(0);
        })
      );

      const lengths = sliceBuffers.map(b => b.byteLength);
      const totalLength = lengths.reduce((acc, n) => acc + n, 0);
      const packed = new Uint8Array(totalLength);
      let offset = 0;
      for (const buf of sliceBuffers) {
        if (buf.byteLength > 0) {
          packed.set(buf, offset);
          offset += buf.byteLength;
        }
      }

      const batchHeaders = withSafeProxyHeaders(new Headers(corsHeaders), 'application/octet-stream');
      batchHeaders.set('X-Batch-Lengths', lengths.join(','));
      if (detectedTotalBytes > 0) {
        batchHeaders.set('X-Total-Bytes', String(detectedTotalBytes));
      }
      batchHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');

      const batchRes = new Response(packed.buffer, { status: 200, headers: batchHeaders });
      if (cache && totalLength > 0) {
        try { context.waitUntil(cache.put(cacheKey, batchRes.clone())); } catch (_) {}
      }
      return batchRes;
    } catch (err) {
      return new Response('Batch probe error: ' + err.message, {
        status: 502,
        headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
      });
    }
  }

  try {
    const upstreamHeaders = new Headers();
    const range = request.headers.get('range');
    if (range) {
      upstreamHeaders.set('Range', range);
    }
    upstreamHeaders.set('User-Agent', 'Anypod/1.0 (+CloudflarePages)');

    const upstreamResponse = await safeExternalFetch(targetUrl, {
      method: request.method,
      headers: upstreamHeaders
    });

    if (!upstreamResponse.ok) {
      const failedStatus = upstreamResponse.status;
      try { await upstreamResponse.body?.cancel(); } catch (_) {}
      return new Response(`Upstream HTTP ${failedStatus}`, {
        status: failedStatus,
        headers: {
          ...corsHeaders,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox"
        }
      });
    }

    const upstreamContentType = upstreamResponse.headers.get('content-type') || '';
    if (!isAllowedMediaContentType(upstreamContentType)) {
      try { await upstreamResponse.body?.cancel(); } catch (_) {}
      return new Response('Unsupported upstream media type', {
        status: 415,
        headers: {
          ...corsHeaders,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox"
        }
      });
    }

    const safeMime = upstreamContentType
      ? upstreamContentType.split(';')[0].trim().toLowerCase()
      : 'application/octet-stream';
    const responseHeaders = withSafeProxyHeaders(new Headers(corsHeaders), safeMime);
    const forwardHeaderNames = [
      'content-length',
      'content-range',
      'accept-ranges',
      'last-modified',
      'etag'
    ];

    forwardHeaderNames.forEach((name) => {
      const val = upstreamResponse.headers.get(name);
      if (val) {
        responseHeaders.set(name, val);
      }
    });

    if (!responseHeaders.has('accept-ranges')) {
      responseHeaders.set('accept-ranges', 'bytes');
    }

    if (upstreamResponse.status === 200 || upstreamResponse.status === 206) {
      if (!responseHeaders.has('cache-control')) {
        responseHeaders.set('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
      }
    } else {
      responseHeaders.set('Cache-Control', 'no-store');
    }

    const responseBody = request.method === 'HEAD' ? null : upstreamResponse.body;

    return new Response(responseBody, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders
    });
  } catch (err) {
    return new Response('Proxy fetch error: ' + err.message, {
      status: 502,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
    });
  }
}
