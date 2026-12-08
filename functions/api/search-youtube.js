import {
  getUserFromRequest,
  isListenerPro,
  getCorsHeaders,
  safeExternalFetch,
  readTextWithByteLimit,
  extractYtInitialData
} from './utils.js';

const ALLOWED_TYPES = new Set(['all', 'video', 'music']);
const MAX_YT_SEARCH_BYTES = 3 * 1024 * 1024;

export async function onRequestOptions(context) {
  return new Response(null, {
    status: 204,
    headers: {
      ...getCorsHeaders(context.request, 'GET, HEAD, OPTIONS'),
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  const url = new URL(request.url);
  const q = url.searchParams.get('q') || url.searchParams.get('query') || url.searchParams.get('term') || '';
  const rawType = (url.searchParams.get('type') || 'all').toLowerCase().trim();
  const type = ALLOWED_TYPES.has(rawType) ? rawType : 'all';
  const parsedLimit = parseInt(url.searchParams.get('limit') || '30', 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 50) : 30;

  const corsHeaders = {
    ...getCorsHeaders(request, 'GET, HEAD, OPTIONS'),
    'X-Content-Type-Options': 'nosniff'
  };

  const user = await getUserFromRequest(request, env, waitUntil);
  if (!isListenerPro(user)) {
    return new Response(JSON.stringify({
      error: 'pro_required',
      feature: 'youtube_search',
      message: 'YouTube and Music search are currently reserved for Listener Pro accounts.',
      query: q,
      results: []
    }), {
      status: 403,
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  if (!q.trim()) {
    return new Response(JSON.stringify({ query: '', results: [] }), {
      headers: { ...corsHeaders, 'Cache-Control': 'no-store' }
    });
  }

  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const normUrl = new URL(url.origin + url.pathname);
  normUrl.searchParams.set('q', q.trim().toLowerCase());
  normUrl.searchParams.set('type', type);
  normUrl.searchParams.set('limit', String(limit));
  const cacheKey = new Request(normUrl.toString(), { method: 'GET' });
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(corsHeaders);
        hitHeaders.set('Cache-Control', 'private, max-age=1800');
        return new Response(cached.body, { status: cached.status, headers: hitHeaders });
      }
    } catch (_) {}
  }

  try {
    const results = [];
    const searchTasks = [];

    if (type === 'all' || type === 'video') {
      searchTasks.push(fetchYtSearchResults(q, 'youtube', Math.ceil(limit / (type === 'all' ? 2 : 1))));
    }
    if (type === 'all' || type === 'music') {
      searchTasks.push(fetchYtSearchResults(q, 'youtube_music', Math.ceil(limit / (type === 'all' ? 2 : 1))));
    }

    const settled = await Promise.allSettled(searchTasks);
    for (const res of settled) {
      if (res.status === 'fulfilled' && Array.isArray(res.value)) {
        results.push(...res.value);
      }
    }

    const seen = new Set();
    const unique = [];
    for (const item of results) {
      if (item && item.id && !seen.has(item.id)) {
        seen.add(item.id);
        unique.push(item);
      }
    }

    const responseData = {
      query: q,
      count: unique.length,
      results: unique.slice(0, limit)
    };

    const payload = JSON.stringify(responseData);
    const hasResults = unique.length > 0;
    if (cache && hasResults) {
      try {
        context.waitUntil(cache.put(cacheKey, new Response(payload, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, s-maxage=1800'
          }
        })));
      } catch (_) {}
    }

    return new Response(payload, {
      headers: {
        ...corsHeaders,
        'Cache-Control': hasResults ? 'private, max-age=1800' : 'no-store'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({ query: q, results: [], error: err.message }), {
      status: 200,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'no-store'
      }
    });
  }
}

async function fetchYtSearchResults(query, type = 'youtube', maxCount = 20) {
  const isMusic = type === 'youtube_music';
  const searchQuery = isMusic ? `${query} audio official` : query;
  const ytUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}&hl=en`;

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  const res = await safeExternalFetch(ytUrl, {
    headers,
    signal: AbortSignal.timeout(7500)
  });

  if (!res.ok) {
    try { await res.body?.cancel(); } catch (_) {}
    return [];
  }

  const html = await readTextWithByteLimit(res, MAX_YT_SEARCH_BYTES);
  const data = extractYtInitialData(html);
  if (!data) return [];

  const items = [];
  try {
    const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    for (const section of contents) {
      const sectionContents = section?.itemSectionRenderer?.contents || [];
      for (const item of sectionContents) {
        const vr = item?.videoRenderer || item?.compactVideoRenderer;
        if (!vr || !vr.videoId) continue;

        const videoId = vr.videoId;
        const title = vr.title?.runs?.map(r => r.text).join('') || vr.title?.simpleText || 'Untitled';
        const author = vr.ownerText?.runs?.map(r => r.text).join('') || vr.longBylineText?.runs?.map(r => r.text).join('') || vr.shortBylineText?.runs?.map(r => r.text).join('') || (isMusic ? 'YouTube Music' : 'YouTube');
        const durationStr = vr.lengthText?.simpleText || vr.lengthText?.runs?.map(r => r.text).join('') || '';
        const thumbnails = vr.thumbnail?.thumbnails || [];
        const thumbnail = thumbnails[thumbnails.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        const viewCount = vr.viewCountText?.simpleText || vr.shortViewCountText?.simpleText || '';

        let durationSec = 0;
        if (durationStr) {
          const parts = durationStr.split(':').map(p => parseInt(p, 10));
          if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            durationSec = parts[0] * 60 + parts[1];
          } else if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
            durationSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
          }
        }

        items.push({
          id: videoId,
          guid: `yt:${videoId}`,
          title,
          author,
          podcastTitle: author,
          duration: durationStr,
          durationSec,
          artwork: thumbnail,
          audioUrl: `https://www.youtube.com/watch?v=${videoId}`,
          type,
          isYouTube: true,
          viewCount,
          pubDate: vr.publishedTimeText?.simpleText || ''
        });

        if (items.length >= maxCount) break;
      }
      if (items.length >= maxCount) break;
    }
  } catch (_) {}

  return items;
}
