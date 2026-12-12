export const FEED_EDGE_FRESH_SEC = 300;
export const FEED_EDGE_SWR_SEC = 900;
export const FEED_EDGE_MAX_STALE_AGE_SEC = FEED_EDGE_FRESH_SEC + FEED_EDGE_SWR_SEC;
export const FEED_EDGE_CACHE_CONTROL = 'public, max-age=300, s-maxage=300, stale-while-revalidate=900';
export const FEED_EDGE_STORE_CACHE_CONTROL = 'public, max-age=3600, s-maxage=3600';
export const FEED_CACHE_VERSION = 'v2';

const STRIPPED_FEED_QUERY_PARAMS = new Set([
  '_',
  'cb',
  'cachebust',
  'cache_bust',
  'ts',
  'timestamp',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid'
]);

const _inFlightFeedOperations = new Map();

export function normalizeFeedTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if ((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80')) {
      parsed.port = '';
    }
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lowerKey = k.toLowerCase();
      if (STRIPPED_FEED_QUERY_PARAMS.has(lowerKey)) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0)) : (a[0] < b[0] ? -1 : 1)));
    parsed.search = '';
    for (const [k, v] of kept) {
      parsed.searchParams.append(k, v);
    }
    return parsed.toString();
  } catch (_) {
    return trimmed;
  }
}

export function buildCanonicalFeedCacheRequest(requestUrl, normalizedTargetUrl, urlParams) {
  const base = new URL(requestUrl);
  const canonicalUrl = new URL(`https://${base.host}${base.pathname}`);
  const canonicalParams = [];
  canonicalParams.push(['url', normalizedTargetUrl]);
  canonicalParams.push(['v', FEED_CACHE_VERSION]);
  const forwardKeys = ['raw', 'fullContent', 'guid', 'offset', 'limit'];
  for (const key of forwardKeys) {
    const val = urlParams && typeof urlParams.get === 'function' ? urlParams.get(key) : null;
    if (val !== null && val !== '') {
      canonicalParams.push([key, val]);
    }
  }
  canonicalParams.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
  for (const [k, v] of canonicalParams) {
    canonicalUrl.searchParams.set(k, v);
  }
  return new Request(canonicalUrl.toString(), { method: 'GET' });
}

export function classifyEdgeCacheAge(cachedRes, nowMs = Date.now()) {
  if (!cachedRes || !cachedRes.headers) return 'MISS';
  const rawCachedAt = cachedRes.headers.get('X-Anypod-Cached-At');
  if (!rawCachedAt) return 'HIT';
  const cachedAtMs = Number(rawCachedAt);
  if (!Number.isFinite(cachedAtMs) || cachedAtMs <= 0) return 'MISS';
  const ageSec = Math.max(0, (nowMs - cachedAtMs) / 1000);
  if (ageSec <= FEED_EDGE_FRESH_SEC) return 'HIT';
  if (ageSec <= FEED_EDGE_MAX_STALE_AGE_SEC) return 'STALE';
  return 'EXPIRED';
}

export function buildResponseFromBufferedResult(buffered, extraHeaders = {}) {
  const headers = new Headers(buffered.headers || {});
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v === null || v === undefined) headers.delete(k);
    else headers.set(k, String(v));
  }
  return new Response(buffered.body, {
    status: buffered.status,
    headers
  });
}

export async function runCoalescedFeedFetch(coalesceKey, fetchBufferedFn, inFlightMap = _inFlightFeedOperations) {
  let sharedPromise = inFlightMap.get(coalesceKey);
  if (!sharedPromise) {
    sharedPromise = Promise.resolve()
      .then(() => fetchBufferedFn())
      .finally(() => {
        if (inFlightMap.get(coalesceKey) === sharedPromise) {
          inFlightMap.delete(coalesceKey);
        }
      });
    inFlightMap.set(coalesceKey, sharedPromise);
  }
  return sharedPromise;
}

export async function handleCachedFeedRequest({
  cache,
  cacheKey,
  coalesceKey,
  hasConditionalHeaders = false,
  waitUntil = null,
  nowFn = () => Date.now(),
  fetchUpstreamBuffered,
  inFlightMap = _inFlightFeedOperations
}) {
  let cachedRes = null;
  let cacheState = 'MISS';

  if (cache && !hasConditionalHeaders) {
    try {
      cachedRes = await cache.match(cacheKey);
      if (cachedRes) {
        cacheState = classifyEdgeCacheAge(cachedRes, nowFn());
      }
    } catch (_) {
      cachedRes = null;
    }
  }

  const cloneWithCacheHeader = (res, xCache, cacheControlOverride = null) => {
    const headers = new Headers(res.headers);
    headers.set('X-Cache', xCache);
    if (cacheControlOverride) {
      headers.set('Cache-Control', cacheControlOverride);
    } else if (headers.get('Cache-Control') === FEED_EDGE_STORE_CACHE_CONTROL) {
      headers.set('Cache-Control', FEED_EDGE_CACHE_CONTROL);
    }
    return new Response(res.body, { status: res.status, headers });
  };

  const storeBufferedInCache = async (buffered) => {
    if (!cache || !buffered || !buffered.cacheable || hasConditionalHeaders) return;
    const storeHeaders = new Headers(buffered.headers || {});
    storeHeaders.set('Cache-Control', FEED_EDGE_STORE_CACHE_CONTROL);
    storeHeaders.set('X-Anypod-Cached-At', String(nowFn()));
    const resToStore = new Response(buffered.body, {
      status: buffered.status,
      headers: storeHeaders
    });
    await cache.put(cacheKey, resToStore);
  };

  const revalidateAndStore = () => runCoalescedFeedFetch(coalesceKey, async () => {
    const result = await fetchUpstreamBuffered();
    if (result && result.cacheable) {
      const putPromise = storeBufferedInCache(result).catch(() => {});
      if (waitUntil) waitUntil(putPromise);
      else await putPromise;
    }
    return result;
  }, inFlightMap);

  if (cachedRes && cacheState === 'HIT') {
    return cloneWithCacheHeader(cachedRes, 'HIT');
  }

  if (cachedRes && cacheState === 'STALE') {
    const bgPromise = revalidateAndStore().catch(() => {});
    if (waitUntil) waitUntil(bgPromise);
    return cloneWithCacheHeader(cachedRes, 'STALE');
  }

  try {
    const buffered = await revalidateAndStore();
    if (buffered && buffered.staleErrorEligible && cachedRes) {
      return cloneWithCacheHeader(cachedRes, 'STALE-ERROR', 'public, max-age=60');
    }
    const headers = new Headers(buffered.headers || {});
    if (buffered.cacheable) {
      headers.set('Cache-Control', FEED_EDGE_CACHE_CONTROL);
    }
    headers.set('X-Cache', 'MISS');
    return new Response(buffered.body, {
      status: buffered.status,
      headers
    });
  } catch (err) {
    if (cachedRes) {
      return cloneWithCacheHeader(cachedRes, 'STALE-ERROR', 'public, max-age=60');
    }
    throw err;
  }
}
