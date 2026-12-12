'use strict';

// ─────────────────────────────────────────────────────────────────────────
// SECTION 14 · Feed Fetching
// refreshAllFeeds — fetches all subscribed feeds in parallel via
//   Promise.allSettled, merges results into state.allEpisodes.
// fetchSingleFeed — fetches /api/feed?url=… and updates metadata map.
// renderSkeletonTimeline — placeholder cards shown during first load.
// ─────────────────────────────────────────────────────────────────────────

function renderSkeletonTimeline() {
  const container = elements.timelineList;
  if (!container) return;
  let html = '';
  for (let i = 0; i < 4; i++) {
    html += `
      <div class="skeleton-card">
        <div class="skeleton-art"></div>
        <div class="skeleton-lines">
          <div class="skeleton-line" style="width: 35%;"></div>
          <div class="skeleton-line" style="width: 80%;"></div>
          <div class="skeleton-line" style="width: 60%;"></div>
        </div>
      </div>
    `;
  }
  container.innerHTML = html;
}

const CLOUDFLARE_FEED_TTL_MS = 2 * 60 * 60 * 1000;
const MIN_PER_FEED_TTL_MS = 30 * 60 * 1000;
const FEED_FETCH_CONCURRENCY = 2;
const FEED_FETCH_JITTER_MS = 150;
const FEED_RETRY_DELAYS_MS = [1000, 3000];

const _inFlightFeedFetchPromises = new Map();

function normalizeFeedUrlForDedup(rawUrl) {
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
    const stripParams = new Set([
      '_', 'cb', 'cachebust', 'cache_bust', 'ts', 'timestamp',
      'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid'
    ]);
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (stripParams.has(k.toLowerCase())) continue;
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

function getEffectiveFeedTtlMs(existingMeta) {
  const raw = existingMeta && existingMeta.syncStats && existingMeta.syncStats.adaptiveTtlMs
    ? Number(existingMeta.syncStats.adaptiveTtlMs)
    : CLOUDFLARE_FEED_TTL_MS;
  return Math.max(MIN_PER_FEED_TTL_MS, Number.isFinite(raw) ? raw : CLOUDFLARE_FEED_TTL_MS);
}

function shouldSkipFeedByTtl(existingMeta, cachedEpisodeCount, forceRefresh = false, nowMs = Date.now()) {
  if (forceRefresh) return false;
  const lastFetched = existingMeta && existingMeta.lastFetchedAt ? Number(existingMeta.lastFetchedAt) : 0;
  if (!Number.isFinite(lastFetched) || lastFetched <= 0) return false;
  const hasCached = cachedEpisodeCount > 0 || ((existingMeta && Number(existingMeta.episodesCount)) || 0) > 0;
  if (!hasCached) return false;
  return (nowMs - lastFetched) < getEffectiveFeedTtlMs(existingMeta);
}

function parseRetryAfterHeaderMs(retryAfterVal, nowMs = Date.now()) {
  if (!retryAfterVal) return null;
  const trimmed = String(retryAfterVal).trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) ? Math.max(0, Math.round(sec * 1000)) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

function createFeedFetchScheduler(options = {}) {
  const concurrency = Math.max(1, Number(options.concurrency) || FEED_FETCH_CONCURRENCY);
  const jitterMs = Math.max(0, Number(options.jitterMs ?? FEED_FETCH_JITTER_MS) || 0);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : (ms) => new Promise(r => setTimeout(r, ms));
  let active = 0;
  const waiters = [];
  let lastDispatchAt = -Infinity;

  const schedule = async (taskFn) => {
    if (active >= concurrency) {
      await new Promise((resolve) => waiters.push(resolve));
    } else {
      active++;
    }
    try {
      if (jitterMs > 0) {
        const now = nowFn();
        const nextAllowed = lastDispatchAt + jitterMs;
        const waitMs = nextAllowed > now ? nextAllowed - now : 0;
        lastDispatchAt = waitMs > 0 ? nextAllowed : now;
        if (waitMs > 0) {
          await sleepFn(waitMs);
        }
      }
      return await taskFn();
    } finally {
      if (waiters.length > 0) {
        const next = waiters.shift();
        if (next) next();
      } else {
        active--;
      }
    }
  };

  return { schedule };
}

const _sharedFeedFetchScheduler = createFeedFetchScheduler();

function isTransientFetchError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || '');
  return name === 'AbortError' || name === 'TimeoutError' || err instanceof TypeError || /timeout|network|fetch/i.test(msg);
}

async function executeFetchWithRetry(fetchFn, options = {}) {
  const retryDelays = Array.isArray(options.retryDelays) ? options.retryDelays : FEED_RETRY_DELAYS_MS;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : (ms) => new Promise(r => setTimeout(r, ms));
  const scheduleFn = typeof options.scheduleFn === 'function'
    ? options.scheduleFn
    : _sharedFeedFetchScheduler.schedule;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const res = await scheduleFn(() => fetchFn(attempt));
      if (res && (res.status === 404 || res.status === 410)) {
        return res;
      }
      const isRetryableStatus = res && (
        res.status === 503 || res.status === 429 || res.status === 502 || res.status === 504 || res.status === 524
      );
      if (isRetryableStatus && attempt < retryDelays.length) {
        const hdr = res.headers && typeof res.headers.get === 'function' ? res.headers.get('Retry-After') : null;
        const retryAfterMs = parseRetryAfterHeaderMs(hdr, nowFn());
        const waitMs = retryAfterMs !== null ? retryAfterMs : retryDelays[attempt];
        try { await res.body?.cancel?.(); } catch (_) {}
        await sleepFn(waitMs);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < retryDelays.length && isTransientFetchError(err)) {
        await sleepFn(retryDelays[attempt]);
        continue;
      }
      throw err;
    }
  }
  return null;
}

function deduplicateFeedFetch(normalizedUrl, workFn, inFlightMap = _inFlightFeedFetchPromises) {
  const key = normalizeFeedUrlForDedup(normalizedUrl) || String(normalizedUrl || '');
  if (inFlightMap.has(key)) {
    return inFlightMap.get(key);
  }
  const p = Promise.resolve()
    .then(() => workFn())
    .finally(() => {
      if (inFlightMap.get(key) === p) {
        inFlightMap.delete(key);
      }
    });
  inFlightMap.set(key, p);
  return p;
}

function getEpisodeMergeKey(ep) {
  if (!ep || typeof ep !== 'object') return '';
  if (ep.guid && String(ep.guid).trim()) {
    return `g:${String(ep.guid).trim()}`;
  }
  const rawEnc = ep.audioUrl || ep.enclosureUrl || '';
  let normEnc = String(rawEnc).trim();
  if (normEnc) {
    try {
      const parsed = new URL(normEnc);
      normEnc = `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${parsed.pathname}`;
    } catch (_) {}
  }
  const pubKey = String(ep.pubDate || ep.timestamp || '');
  return `e:${normEnc}::${pubKey}`;
}

function mergeEpisodesNonDestructive(existingEpisodes, incomingEpisodes) {
  const epMap = new Map();
  const preservedLocalFields = [
    'position',
    'isPlayed',
    'completed',
    'isFavorite',
    'isDownloaded',
    'favoritedAt',
    'downloadedAt',
    'sizeBytes',
    'lastListenedAt'
  ];

  const existingList = Array.isArray(existingEpisodes) ? existingEpisodes : [];
  for (const ep of existingList) {
    const key = getEpisodeMergeKey(ep);
    if (!key) continue;
    epMap.set(key, { ...ep });
  }

  const incomingList = Array.isArray(incomingEpisodes) ? incomingEpisodes : [];
  for (const ep of incomingList) {
    const key = getEpisodeMergeKey(ep);
    if (!key) continue;
    const prev = epMap.get(key);
    if (!prev) {
      epMap.set(key, { ...ep });
      continue;
    }
    const merged = { ...prev, ...ep };
    if (!ep.artwork && prev.artwork) merged.artwork = prev.artwork;
    if (!ep.description && prev.description) merged.description = prev.description;
    if (!ep.content && prev.content) merged.content = prev.content;
    if (!ep.duration && prev.duration) merged.duration = prev.duration;
    if (!ep.transcriptUrl && prev.transcriptUrl) merged.transcriptUrl = prev.transcriptUrl;
    if (!ep.chaptersUrl && prev.chaptersUrl) merged.chaptersUrl = prev.chaptersUrl;
    for (const field of preservedLocalFields) {
      if (prev[field] !== undefined) {
        merged[field] = prev[field];
      }
    }
    epMap.set(key, merged);
  }

  const getSortTimestamp = (ep) => {
    if (typeof ep.timestamp === 'number' && Number.isFinite(ep.timestamp) && ep.timestamp > 0) {
      return ep.timestamp;
    }
    if (ep.pubDate) {
      const parsed = Date.parse(ep.pubDate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
  };

  return Array.from(epMap.values()).sort((a, b) => {
    const tsDiff = getSortTimestamp(b) - getSortTimestamp(a);
    if (tsDiff !== 0) return tsDiff;
    const titleA = String(a.title || '');
    const titleB = String(b.title || '');
    if (titleA !== titleB) return titleA < titleB ? -1 : 1;
    const guidA = String(a.guid || '');
    const guidB = String(b.guid || '');
    return guidA < guidB ? -1 : (guidA > guidB ? 1 : 0);
  });
}

/**
 * Calculates publishing cadence and dynamic adaptive TTL for a feed based on publication timestamps.
 * Prevents redundant battery/network syncs for shows while ensuring daily/multi-daily shows stay fresh.
 * Returns { cadenceHours, adaptiveTtlMs, classification }
 */
function computeFeedCadenceAndTtl(episodes, currentSyncStats) {
  const MIN_TTL_MS = 30 * 60 * 1000; // 30 min floor
  const MAX_TTL_MS = 36 * 60 * 60 * 1000; // 36 hours ceiling
  const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours default fallback

  if (!Array.isArray(episodes) || episodes.length < 2) {
    return {
      cadenceHours: 24,
      adaptiveTtlMs: DEFAULT_TTL_MS,
      classification: 'default'
    };
  }

  // Extract valid timestamps and sort descending
  const timestamps = episodes
    .map(e => e.timestamp || (e.pubDate ? Date.parse(e.pubDate) : 0))
    .filter(t => t > 0 && !isNaN(t))
    .sort((a, b) => b - a)
    .slice(0, 15); // Inspect last 15 episodes

  if (timestamps.length < 2) {
    return {
      cadenceHours: 24,
      adaptiveTtlMs: DEFAULT_TTL_MS,
      classification: 'default'
    };
  }

  // Calculate inter-arrival intervals in hours
  const intervals = [];
  for (let i = 0; i < timestamps.length - 1; i++) {
    const diffHours = (timestamps[i] - timestamps[i + 1]) / (1000 * 60 * 60);
    if (diffHours >= 0.5 && diffHours <= 720) { // filter out batch re-uploads (<30m) or multi-year gaps (>30d)
      intervals.push(diffHours);
    }
  }

  if (intervals.length === 0) {
    return {
      cadenceHours: 24,
      adaptiveTtlMs: DEFAULT_TTL_MS,
      classification: 'default'
    };
  }

  // Median inter-arrival interval
  intervals.sort((a, b) => a - b);
  const mid = Math.floor(intervals.length / 2);
  const medianHours = intervals.length % 2 !== 0
    ? intervals[mid]
    : (intervals[mid - 1] + intervals[mid]) / 2;

  let adaptiveTtlMs;
  let classification;

  if (medianHours <= 16) {
    classification = 'multi-daily';
    adaptiveTtlMs = 15 * 60 * 1000;
  } else if (medianHours <= 36) {
    // Daily (publishes once a day)
    classification = 'daily';
    adaptiveTtlMs = 6 * 60 * 60 * 1000; // 6 hours
  } else if (medianHours <= 84) {
    // Semi-weekly (2-3 times a week)
    classification = 'semi-weekly';
    adaptiveTtlMs = 12 * 60 * 60 * 1000; // 12 hours
  } else if (medianHours <= 200) {
    // Weekly
    classification = 'weekly';
    adaptiveTtlMs = 24 * 60 * 60 * 1000; // 24 hours
  } else {
    // Bi-weekly or monthly
    classification = 'monthly';
    adaptiveTtlMs = 36 * 60 * 60 * 1000; // 36 hours
  }

  // Bound TTL
  adaptiveTtlMs = Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, adaptiveTtlMs));

  return {
    cadenceHours: Math.round(medianHours * 10) / 10,
    adaptiveTtlMs,
    classification
  };
}

/**
 * Native browser DOMParser RSS/Atom XML parser (0ms Cloudflare Worker CPU).
 * Ingests 100% of available episodes on-device with memory tiering for deep archives.
 */
function parsePodcastXmlClient(xmlText, originalUrl, responseHeaders = null) {
  if (!xmlText) return null;

  const stripHtmlToSummary = (raw, maxLen = 240) => {
    if (!raw) return '';
    const slice = raw.length > maxLen * 5 ? raw.slice(0, maxLen * 5) : raw;
    const clean = slice.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return clean.length > maxLen ? clean.slice(0, maxLen) + '...' : clean;
  };

  const getChildText = (parent, localNames) => {
    if (!parent) return '';
    for (const name of localNames) {
      const el = parent.getElementsByTagName(name)[0];
      if (el && el.textContent) return el.textContent.trim();
    }
    return '';
  };

  const getChildAttr = (parent, tagNames, attrName) => {
    if (!parent) return '';
    for (const name of tagNames) {
      const el = parent.getElementsByTagName(name)[0];
      if (el) {
        const v = el.getAttribute(attrName);
        if (v) return v.trim();
      }
    }
    return '';
  };

  let doc = null;
  if (typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      doc = parser.parseFromString(xmlText, 'text/xml');
    } catch (_) {}
  }

  const isAtom = doc && doc.documentElement && doc.documentElement.nodeName.toLowerCase() === 'feed';
  const channel = doc ? (isAtom ? doc.documentElement : (doc.querySelector('channel') || doc.documentElement)) : null;

  let entries = [];
  if (doc) {
    entries = isAtom
      ? Array.from(doc.getElementsByTagName('entry'))
      : Array.from(doc.getElementsByTagName('item'));
  }

  // If DOMParser parsed entries successfully, extract them from the DOM
  if (channel && entries.length > 0) {
    const title = getChildText(channel, ['title']) || 'Untitled Podcast';
    const rawChDesc = getChildText(channel, ['description', 'itunes:summary', 'subtitle']);
    const description = stripHtmlToSummary(rawChDesc, 500);
    const author = getChildText(channel, ['itunes:author', 'author', 'name']) || '';
    let artwork = getChildAttr(channel, ['itunes:image', 'image'], 'href');
    if (!artwork) {
      const imgEl = channel.querySelector('image > url');
      if (imgEl && imgEl.textContent) artwork = imgEl.textContent.trim();
    }
    if (artwork && artwork.startsWith('http://')) {
      artwork = 'https://' + artwork.slice(7);
    }

    const rawBlock = getChildText(channel, ['itunes:block', 'block', 'podcast:locked']) || '';
    const itunesBlock = /^\s*yes\s*$/i.test(rawBlock);

    const episodes = [];

    // Parse all episodes in feed without arbitrary 120 cap
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i];
      let audioUrl = getChildAttr(item, ['enclosure', 'media:content'], 'url');
      const epVideoId = isAtom ? getChildText(item, ['yt:videoId', 'videoId']) : '';
      if (!audioUrl && epVideoId) {
        audioUrl = `https://www.youtube.com/watch?v=${epVideoId}`;
      }
      if (!audioUrl) continue;

      const epTitle = getChildText(item, ['title']) || 'Untitled Episode';
      const epGuid = getChildText(item, ['guid', 'id', 'link']) || epVideoId || epTitle;
      const epPubDate = getChildText(item, ['pubDate', 'published', 'updated']) || '';
      const rawContent = getChildText(item, ['content:encoded', 'encoded', 'description', 'itunes:summary', 'summary', 'content']) || '';
      const epDesc = stripHtmlToSummary(rawContent, 240);
      let epDuration = getChildText(item, ['itunes:duration', 'duration']);
      if (epDuration === '0:00' || epDuration === '0' || epDuration === '00:00' || epDuration === '00:00:00') {
        epDuration = '';
      }

      let epArtwork = getChildAttr(item, ['itunes:image', 'image'], 'href')
        || getChildAttr(item, ['media:thumbnail', 'thumbnail'], 'url')
        || artwork;
      if (epArtwork && epArtwork.startsWith('http://')) {
        epArtwork = 'https://' + epArtwork.slice(7);
      }

      const transcriptUrl = getChildAttr(item, ['podcast:transcript', 'transcript'], 'url');
      const transcriptType = transcriptUrl ? (getChildAttr(item, ['podcast:transcript', 'transcript'], 'type') || 'text/vtt') : '';
      const chaptersUrl = getChildAttr(item, ['podcast:chapters', 'chapters'], 'url');
      const chaptersType = chaptersUrl ? (getChildAttr(item, ['podcast:chapters', 'chapters'], 'type') || 'application/json+chapters') : '';

      let timestamp = 0;
      if (epPubDate) {
        const parsed = Date.parse(epPubDate);
        if (!isNaN(parsed)) timestamp = parsed;
      }

      // Memory optimization for deep archives (e.g. 500-2,000+ items):
      // Keep full rich HTML content for the first 100 items; keep lightweight 2KB content for deep back-catalog
      const isRecent = episodes.length < 100;
      const content = isRecent
        ? (rawContent.length <= 24000 ? rawContent : rawContent.slice(0, 24000))
        : (rawContent.length <= 2000 ? rawContent : rawContent.slice(0, 2000));

      episodes.push({
        guid: epGuid,
        title: epTitle,
        description: epDesc,
        content,
        pubDate: epPubDate,
        timestamp,
        audioUrl,
        duration: epDuration || '',
        artwork: epArtwork,
        podcastTitle: title,
        feedUrl: originalUrl,
        isYouTube: Boolean(epVideoId),
        videoId: epVideoId || undefined,
        transcriptUrl: transcriptUrl || '',
        transcriptType: transcriptType || '',
        chaptersUrl: chaptersUrl || '',
        chaptersType: chaptersType || ''
      });
    }

    if (episodes.length > 0) {
      episodes.sort((a, b) => b.timestamp - a.timestamp);
      const etag = responseHeaders?.get ? (responseHeaders.get('etag') || responseHeaders.get('ETag')) : null;
      const lastModified = responseHeaders?.get ? (responseHeaders.get('last-modified') || responseHeaders.get('Last-Modified')) : null;
      return {
        title,
        description,
        author,
        artwork: artwork || (episodes[0]?.artwork || ''),
        link: originalUrl,
        feedUrl: originalUrl,
        itunesBlock: Boolean(itunesBlock),
        isBlocked: Boolean(itunesBlock),
        episodesCount: episodes.length,
        updatedAt: new Date().toISOString(),
        episodes,
        etag,
        lastModified
      };
    }
  }

  // Regex fallback: extracts episodes from raw XML when DOMParser fails or produces 0 items
  return parsePodcastXmlRegexClient(xmlText, originalUrl, responseHeaders);
}

function parsePodcastXmlRegexClient(xml, originalUrl, responseHeaders = null) {
  if (!xml || typeof xml !== 'string') return null;

  const getAttr = (str, tag, attr) => {
    const re = new RegExp(`<${tag}[^>]*\\s+${attr}=["']([^"']+)["']`, 'i');
    const m = str.match(re);
    if (!m) return '';
    const val = m[1].trim();
    return typeof decodeXmlEntities === 'function' ? decodeXmlEntities(val) : val;
  };

  const getTag = (str, tag) => {
    const re = new RegExp(`<(?:[a-zA-Z0-9]+:)?${tag}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/(?:[a-zA-Z0-9]+:)?${tag}>`, 'i');
    const m = str.match(re);
    if (!m) return '';
    const raw = (m[1] !== undefined ? m[1] : (m[2] || '')).trim();
    return typeof decodeXmlEntities === 'function' ? decodeXmlEntities(raw) : raw;
  };

  const stripHtml = (raw, maxLen = 240) => {
    if (!raw) return '';
    const slice = raw.length > maxLen * 5 ? raw.slice(0, maxLen * 5) : raw;
    const clean = slice.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return clean.length > maxLen ? clean.slice(0, maxLen) + '...' : clean;
  };

  const firstItemIdx = xml.search(/<item[\s>]/i);
  const header = firstItemIdx !== -1 ? xml.slice(0, firstItemIdx) : xml.slice(0, 16000);

  const title = getTag(header, 'title') || 'Untitled Podcast';
  const description = stripHtml(getTag(header, 'description') || getTag(header, 'summary'), 500);
  const author = getTag(header, 'author') || getTag(header, 'name') || '';
  let artwork = getAttr(header, 'itunes:image', 'href') || getAttr(header, 'image', 'href');
  if (!artwork) {
    const imgMatch = header.match(/<image[\s\S]*?<url>([^<]+)<\/url>/i);
    if (imgMatch) artwork = imgMatch[1].trim();
  }
  if (artwork && artwork.startsWith('http://')) {
    artwork = 'https://' + artwork.slice(7);
  }

  const rawBlock = getTag(header, 'itunes:block') || getTag(header, 'block') || getTag(header, 'podcast:locked');
  const itunesBlock = /^\s*yes\s*$/i.test(rawBlock);

  const items = [];
  let pos = 0;

  while (pos < xml.length) {
    const start = xml.indexOf('<item', pos);
    if (start === -1) break;
    const openEnd = xml.indexOf('>', start + 5);
    if (openEnd === -1) break;
    const end = xml.indexOf('</item>', openEnd + 1);
    if (end === -1) break;
    pos = end + 7;

    const itemXml = xml.slice(openEnd + 1, end);
    const audioUrl = getAttr(itemXml, 'enclosure', 'url') || getAttr(itemXml, 'media:content', 'url');
    if (!audioUrl) continue;

    const epTitle = getTag(itemXml, 'title') || 'Untitled Episode';
    const epGuid = getTag(itemXml, 'guid') || getTag(itemXml, 'link') || epTitle;
    const epPubDate = getTag(itemXml, 'pubDate') || getTag(itemXml, 'published');
    const rawContent = getTag(itemXml, 'encoded') || getTag(itemXml, 'description') || getTag(itemXml, 'summary') || '';
    const epDesc = stripHtml(rawContent, 240);
    let epDur = getTag(itemXml, 'duration');
    if (epDur === '0:00' || epDur === '0' || epDur === '00:00' || epDur === '00:00:00') epDur = '';

    let epArt = getAttr(itemXml, 'itunes:image', 'href') || getAttr(itemXml, 'media:thumbnail', 'url') || artwork;
    if (epArt && epArt.startsWith('http://')) epArt = 'https://' + epArt.slice(7);

    let ts = 0;
    if (epPubDate) {
      const parsed = Date.parse(epPubDate);
      if (!isNaN(parsed)) ts = parsed;
    }

    const isRecent = items.length < 100;
    const content = isRecent
      ? (rawContent.length <= 24000 ? rawContent : rawContent.slice(0, 24000))
      : (rawContent.length <= 2000 ? rawContent : rawContent.slice(0, 2000));

    items.push({
      guid: epGuid,
      title: epTitle,
      description: epDesc,
      content,
      pubDate: epPubDate,
      timestamp: ts,
      audioUrl,
      duration: epDur || '',
      artwork: epArt,
      podcastTitle: title,
      feedUrl: originalUrl,
      transcriptUrl: getAttr(itemXml, 'podcast:transcript', 'url') || '',
      transcriptType: getAttr(itemXml, 'podcast:transcript', 'type') || '',
      chaptersUrl: getAttr(itemXml, 'podcast:chapters', 'url') || '',
      chaptersType: getAttr(itemXml, 'podcast:chapters', 'type') || ''
    });
  }

  if (items.length === 0) return null;
  items.sort((a, b) => b.timestamp - a.timestamp);

  const etag = responseHeaders?.get ? (responseHeaders.get('etag') || responseHeaders.get('ETag')) : null;
  const lastModified = responseHeaders?.get ? (responseHeaders.get('last-modified') || responseHeaders.get('Last-Modified')) : null;

  return {
    title,
    description,
    author,
    artwork: artwork || (items[0]?.artwork || ''),
    link: originalUrl,
    feedUrl: originalUrl,
    itunesBlock: Boolean(itunesBlock),
    isBlocked: Boolean(itunesBlock),
    episodesCount: items.length,
    updatedAt: new Date().toISOString(),
    episodes: items,
    etag,
    lastModified
  };
}

async function refreshAllFeeds(options = {}) {
  const forceRefresh = Boolean(options && options.force);
  if (state.feeds.length === 0) {
    state.allEpisodes = [];
    state.filteredEpisodes = [];
    state.feedMetadata = {};
    saveCacheToStorage();
    updateFeedCountUI();
    renderContinueShelf();
    renderTimeline(true);
    renderFeedsGrid();
    renderDiscover();
    return;
  }

  if (state.allEpisodes.length === 0) {
    renderSkeletonTimeline();
  }

  const totalFeeds = state.feeds.length;
  let completedFeeds = 0;
  let newEpisodesCount = 0;
  let activeFeedTitle = '';

  if (window.activityTracker) {
    window.activityTracker.start('refresh-feeds', typeof t === 'function' ? t('activity.refreshing_feeds', { count: totalFeeds }) : `Refreshing ${totalFeeds} feeds…`);
  }

  // Track existing guids to detect newly discovered episodes
  const existingGuids = new Set(state.allEpisodes.map(e => e.guid).filter(Boolean));
  const allKnownGuids = new Set(existingGuids);

  const updateStatusText = () => {
    let text = `Updating feeds (${completedFeeds}/${totalFeeds})`;
    if (activeFeedTitle) {
      text += ` · ${activeFeedTitle}`;
    }
    if (newEpisodesCount > 0) {
      text += ` · ${newEpisodesCount} new episode${newEpisodesCount === 1 ? '' : 's'}`;
    }
    const pct = totalFeeds > 0 ? (completedFeeds / totalFeeds) * 100 : 0;
    showStatus(text, pct);
    if (window.activityTracker) {
      window.activityTracker.update('refresh-feeds', pct, text);
    }
  };

  updateStatusText();

  const incomingEpisodes = [];
  const updatedMetadata = { ...state.feedMetadata };

  // Throttled UI updater for smooth, non-blocking rendering as feeds complete
  let renderTimer = null;
  let pendingUiUpdate = false;
  const scheduleProgressiveRender = () => {
    pendingUiUpdate = true;
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (pendingUiUpdate) {
        pendingUiUpdate = false;
        processAndSortEpisodes();
        renderTimeline(true);
        if (elements.tabFeeds && elements.tabFeeds.classList.contains('active')) {
          renderFeedsGrid();
        }
        updateFeedCountUI();
      }
    }, 1200);
  };

  const CONCURRENCY = FEED_FETCH_CONCURRENCY;

  const feedPriority = new Map();
  const currentFeedUrl = state.currentEpisode?.feedUrl;
  if (currentFeedUrl) {
    feedPriority.set(currentFeedUrl, Date.now() + 10000000);
  }

  if (Array.isArray(state.favorites)) {
    const favBoostBase = Date.now() + 5000000;
    const favCounts = new Map();
    state.favorites.forEach(fav => {
      if (fav && fav.feedUrl) {
        favCounts.set(fav.feedUrl, (favCounts.get(fav.feedUrl) || 0) + 1);
      }
    });
    favCounts.forEach((cnt, fUrl) => {
      const existing = feedPriority.get(fUrl) || 0;
      if (existing < favBoostBase + cnt) {
        feedPriority.set(fUrl, favBoostBase + cnt);
      }
    });
  }

  // Calculate highest lastListenedAt per feed across all episodes
  if (state.allEpisodes && state.playbackPositions) {
    state.allEpisodes.forEach(ep => {
      if (!ep || !ep.feedUrl) return;
      const pos = state.playbackPositions[ep.guid];
      if (!pos) return;

      let score = 0;
      if (pos.lastListenedAt) {
        const t = new Date(pos.lastListenedAt).getTime();
        if (!isNaN(t)) score = t;
      } else if (pos.position && pos.position > 2) {
        score = 1; // Played something in this feed even without timestamp
      }

      if (score > (feedPriority.get(ep.feedUrl) || 0)) {
        feedPriority.set(ep.feedUrl, score);
      }
    });
  }

  const sortedFeeds = [...state.feeds].sort((a, b) => {
    const scoreA = feedPriority.get(a) || 0;
    const scoreB = feedPriority.get(b) || 0;
    return scoreB - scoreA;
  });

  const applyFetchedFeedResult = (result) => {
    if (result && Array.isArray(result.episodes) && result.episodes.length > 0) {
      let foundNewForThisFeed = 0;
      const newBatch = [];
      result.episodes.forEach(ep => {
        if (ep && ep.guid && !allKnownGuids.has(ep.guid)) {
          allKnownGuids.add(ep.guid);
          foundNewForThisFeed++;
          newBatch.push(ep);
        }
      });

      if (foundNewForThisFeed > 0) {
        newEpisodesCount += foundNewForThisFeed;
        state.allEpisodes = [...newBatch, ...state.allEpisodes];
        state.feedMetadata = { ...state.feedMetadata, ...updatedMetadata };
        scheduleProgressiveRender();
      }
    }
  };

  // Partition feeds into direct-CORS candidates (0 Worker requests) vs. Cloudflare proxy candidates
  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const cachedNoCors = getCachedNoCorsHosts();
  const directQueue = [];
  const proxyCandidates = [];

  const cachedUrlsWithEps = new Set(state.allEpisodes.map(e => e.feedUrl).filter(Boolean));
  const nowMs = Date.now();

  for (const rawUrl of sortedFeeds) {
    const url = sanitizeFeedUrl(rawUrl);
    if (!url) {
      completedFeeds++;
      continue;
    }
    const existingMeta = state.feedMetadata[url] || state.feedMetadata[rawUrl] || {};
    const existingForFeedCount = state.allEpisodes
      ? state.allEpisodes.filter(e => e && (e.feedUrl === url || e.feedUrl === rawUrl)).length
      : 0;

    if (shouldSkipFeedByTtl(existingMeta, existingForFeedCount || (cachedUrlsWithEps.has(url) ? 1 : 0), forceRefresh, nowMs)) {
      updatedMetadata[url] = { ...existingMeta };
      completedFeeds++;
      continue;
    }

    const isYouTubeUrl = url.includes('youtube.com') || url.includes('youtu.be');
    const isUserPro = Boolean((typeof isUserListenerPro === 'function' && isUserListenerPro()) || (state && state.isListenerPro));
    if (isYouTubeUrl && !isUserPro) {
      if (existingMeta.title) {
        updatedMetadata[url] = { ...existingMeta };
        if (rawUrl !== url) updatedMetadata[rawUrl] = updatedMetadata[url];
      }
      const existingEps = state.allEpisodes.filter(ep => ep.feedUrl === url || ep.feedUrl === rawUrl);
      if (existingEps.length > 0) incomingEpisodes.push(...existingEps);
      completedFeeds++;
      continue;
    }
    const isHttpFeedOnHttps = isHttpsPage && url.startsWith('http://');
    let feedHostname = '';
    try { feedHostname = new URL(url).hostname; } catch (_) {}
    const isKnownNoCors = KNOWN_NO_CORS_HOSTS.has(feedHostname) || cachedNoCors.has(feedHostname);

    if (!isYouTubeUrl && !isHttpFeedOnHttps && existingMeta.corsBlocked !== true && !isKnownNoCors) {
      directQueue.push(rawUrl);
    } else {
      proxyCandidates.push(rawUrl);
    }
  }

  if (directQueue.length === 0 && proxyCandidates.length === 0) {
    if (typeof hideStatus === 'function') hideStatus();
    if (window.activityTracker) {
      window.activityTracker.finish('refresh-feeds', 'ok', 'all fresh');
    }
    return;
  }

  // Phase 1: Run direct-CORS candidates first (0 Cloudflare Worker requests)
  if (directQueue.length > 0) {
    const directWorkers = Array(Math.min(CONCURRENCY, directQueue.length)).fill(0).map(async () => {
      while (directQueue.length > 0) {
        const rawUrl = directQueue.shift();
        if (!rawUrl) continue;
        const url = sanitizeFeedUrl(rawUrl);
        const existingMeta = state.feedMetadata[url] || state.feedMetadata[rawUrl] || {};
        activeFeedTitle = existingMeta.title || '';
        updateStatusText();

        let feedHostname = '';
        try { feedHostname = new URL(url).hostname; } catch (_) {}

        let directSuccess = false;
        try {
          const directHeaders = {
            'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
          };
          if (!forceRefresh && existingMeta.syncStats?.etag) {
            directHeaders['If-None-Match'] = existingMeta.syncStats.etag;
          }
          if (!forceRefresh && existingMeta.syncStats?.lastModified) {
            directHeaders['If-Modified-Since'] = existingMeta.syncStats.lastModified;
          }

          const directRes = await _sharedFeedFetchScheduler.schedule(() => fetch(url, {
            method: 'GET',
            headers: directHeaders,
            signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(7000) : undefined
          }));

          if (directRes.status === 304) {
            directSuccess = true;
            const currentFeedEps = state.allEpisodes ? state.allEpisodes.filter(e => e.feedUrl === url) : [];
            const prevCount = Math.max(existingMeta.episodesCount || 0, currentFeedEps.length);
            updatedMetadata[url] = {
              ...existingMeta,
              episodesCount: prevCount,
              error: undefined,
              errorStatus: undefined,
              lastFetchedAt: Date.now(),
              syncStats: {
                ...(existingMeta.syncStats || {}),
                lastCheckedAt: Date.now(),
                unchangedCount: ((existingMeta.syncStats?.unchangedCount) || 0) + 1
              }
            };
            if (rawUrl !== url) updatedMetadata[rawUrl] = updatedMetadata[url];
            incomingEpisodes.push(...currentFeedEps);
            completedFeeds++;
            updateStatusText();
          } else if (directRes.ok) {
            const xmlText = await directRes.text();
            const parsedClient = parsePodcastXmlClient(xmlText, url, directRes.headers);
            if (parsedClient && Array.isArray(parsedClient.episodes) && parsedClient.episodes.length > 0) {
              directSuccess = true;
              const cadence = computeFeedCadenceAndTtl(parsedClient.episodes, existingMeta.syncStats);
              const existingFeedEpsCount = state.allEpisodes ? state.allEpisodes.filter(e => e && (e.feedUrl === url || e.feedUrl === rawUrl)).length : 0;
              const mergedCount = Math.max(parsedClient.episodesCount || 0, existingMeta.episodesCount || 0, existingFeedEpsCount);
              updatedMetadata[url] = {
                title: parsedClient.title,
                artwork: parsedClient.artwork,
                episodesCount: mergedCount,
                description: parsedClient.description,
                isYouTubePlaylist: false,
                playlistId: null,
                nextToken: null,
                corsBlocked: false,
                lastFetchedAt: Date.now(),
                syncStats: {
                  lastCheckedAt: Date.now(),
                  lastNewEpisodeAt: Date.now(),
                  detectedCadenceHours: cadence.cadenceHours,
                  adaptiveTtlMs: cadence.adaptiveTtlMs,
                  classification: cadence.classification,
                  etag: parsedClient.etag || existingMeta.syncStats?.etag || null,
                  lastModified: parsedClient.lastModified || existingMeta.syncStats?.lastModified || null,
                  unchangedCount: 0
                }
              };
              if (rawUrl !== url) updatedMetadata[rawUrl] = updatedMetadata[url];
              incomingEpisodes.push(...parsedClient.episodes);
              completedFeeds++;
              applyFetchedFeedResult(parsedClient);
              updateStatusText();
            }
          }
        } catch (err) {
          existingMeta.corsBlocked = true;
          if (feedHostname) rememberNoCorsHost(feedHostname, err);
        }

        if (!directSuccess) {
          proxyCandidates.push(rawUrl);
        }
      }
    });
    await Promise.all(directWorkers);
  }

  const proxyQueue = [];
  for (const rawUrl of proxyCandidates) {
    const url = sanitizeFeedUrl(rawUrl);
    if (!url) {
      completedFeeds++;
      continue;
    }
    const existingMeta = state.feedMetadata[url] || state.feedMetadata[rawUrl] || {};
    const currentFeedEps = state.allEpisodes ? state.allEpisodes.filter(e => e.feedUrl === url) : [];

    if (shouldSkipFeedByTtl(existingMeta, currentFeedEps.length, forceRefresh, Date.now())) {
      updatedMetadata[url] = { ...existingMeta };
      if (rawUrl !== url) updatedMetadata[rawUrl] = updatedMetadata[url];
      incomingEpisodes.push(...currentFeedEps);
      completedFeeds++;
      updateStatusText();
    } else {
      proxyQueue.push(rawUrl);
    }
  }

  if (proxyQueue.length > 0) {
    const singleProxyQueue = [];
    const isUserPro = Boolean((typeof isUserListenerPro === 'function' && isUserListenerPro()) || (state && state.isListenerPro));
    for (const rawUrl of proxyQueue) {
      const clean = sanitizeFeedUrl(rawUrl);
      const isYt = clean.includes('youtube.com') || clean.includes('youtu.be');
      if (isYt) {
        if (isUserPro) {
          singleProxyQueue.push(rawUrl);
        } else {
          const existingMeta = state.feedMetadata[clean] || state.feedMetadata[rawUrl] || {};
          const currentFeedEps = state.allEpisodes.filter(ep => ep.feedUrl === clean || ep.feedUrl === rawUrl);
          if (existingMeta.title) {
            updatedMetadata[clean] = { ...existingMeta };
            if (rawUrl !== clean) updatedMetadata[rawUrl] = updatedMetadata[clean];
          }
          if (currentFeedEps.length > 0) incomingEpisodes.push(...currentFeedEps);
          completedFeeds++;
          updateStatusText();
        }
      } else {
        singleProxyQueue.push(rawUrl);
      }
    }

    if (singleProxyQueue.length > 0) {
      const proxyWorkers = Array(Math.min(CONCURRENCY, singleProxyQueue.length)).fill(0).map(async () => {
        while (singleProxyQueue.length > 0) {
          const rawUrl = singleProxyQueue.shift();
          if (!rawUrl) continue;
          const url = sanitizeFeedUrl(rawUrl);
          activeFeedTitle = (state.feedMetadata[url] || state.feedMetadata[rawUrl] || {}).title || '';
          updateStatusText();
          try {
            const res = await fetchSingleFeed(rawUrl, incomingEpisodes, updatedMetadata, { force: forceRefresh });
            applyFetchedFeedResult(res);
          } catch (fetchErr) {
            console.warn(`[Feeds] Failed to fetch feed ${url}:`, fetchErr.message);
          }
          completedFeeds++;
          updateStatusText();
        }
      });
      await Promise.all(proxyWorkers);
    }
  }

  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }

  const subscribedFeedSet = new Set(state.feeds || []);
  const preservedExisting = (state.allEpisodes || []).filter(ep => ep && subscribedFeedSet.has(ep.feedUrl));
  if (incomingEpisodes.length > 0) {
    state.allEpisodes = mergeEpisodesNonDestructive(preservedExisting, incomingEpisodes);
    for (const [metaUrl, metaObj] of Object.entries(updatedMetadata)) {
      if (!metaObj || typeof metaObj !== 'object') continue;
      const mergedFeedEpsCount = state.allEpisodes.filter(ep => ep && ep.feedUrl === metaUrl).length;
      if (mergedFeedEpsCount > (metaObj.episodesCount || 0)) {
        metaObj.episodesCount = mergedFeedEpsCount;
      }
    }
    state.feedMetadata = { ...state.feedMetadata, ...updatedMetadata };
    saveCacheToStorage();
  } else {
    state.feedMetadata = { ...state.feedMetadata, ...updatedMetadata };
    saveCacheToStorage();
  }

  processAndSortEpisodes();
  renderTimeline(true);
  renderFeedsGrid();
  updateFeedCountUI();
  if (window.activityTracker) {
    window.activityTracker.finish(
      'refresh-feeds',
      'ok',
      newEpisodesCount > 0 ? `${newEpisodesCount} new` : `${totalFeeds} feeds`
    );
  }

  if (
    typeof loadPlaybackPositionsFromD1 === 'function' &&
    (state.sessionToken || storage.getItem('anypod_has_session') === '1') &&
    (Date.now() - (state._lastPositionSyncTime || 0) > 10 * 60 * 1000)
  ) {
    loadPlaybackPositionsFromD1({ delta: true });
  }

  let finalSummary = `Updated ${totalFeeds} feed${totalFeeds === 1 ? '' : 's'}`;
  if (newEpisodesCount > 0) {
    finalSummary += ` · ${newEpisodesCount} new episode${newEpisodesCount === 1 ? '' : 's'}`;
  }
  showStatus(finalSummary);
  setTimeout(hideStatus, 3200);
}

function sanitizeFeedUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let clean = rawUrl.trim();
  // Strip accidental markdown wrapper syntax: [Title](https://...) or https://...](https://...)
  if (clean.includes('](') || clean.startsWith('[') || clean.endsWith(')')) {
    const match = clean.match(/https?:\/\/[^\s\)"'\]]+/);
    if (match) clean = match[0];
  }
  clean = clean.replace(/[\]\)>]+$/, '');
  const migrations = (typeof CANONICAL_FEED_MIGRATIONS !== 'undefined') ? CANONICAL_FEED_MIGRATIONS : {};
  if (migrations[clean]) {
    clean = migrations[clean];
  }
  return clean;
}

const KNOWN_NO_CORS_HOSTS = new Set([
  'feeds.npr.org',
  'podcasts.files.bbci.co.uk',
  'feeds.megaphone.fm',
  'deutschlandfunk.de',
  'www.deutschlandfunk.de',
  'deutschlandfunkkultur.de',
  'www.deutschlandfunkkultur.de',
  'hoerspielundfeature.de',
  'www.hoerspielundfeature.de',
  'www1.wdr.de',
  'wdr.de',
  'ndr.de',
  'www.ndr.de',
  'feeds.acast.com',
  'ra.co',
  'feeds.soundcloud.com',
  'feeds.feedburner.com',
  'trueunderground.one',
  'www.trueunderground.one',
  'thecreativeprocess.squarespace.com',
  'podcast.audiocon.de',
  'podcast.daskoimladja.com',
  'api.substack.com',
  'substack.com',
  'feeds.br.de',
  'br.de',
  'feed.ausha.co',
  'ausha.co',
  'api.sr.se',
  'public-api.sr.se',
  'sr.se',
  'rss.art19.com',
  'art19.com',
  'feeds.simplecast.com',
  'simplecast.com',
  'simplecastaudio.com',
  'zeitonline.simplecastaudio.com',
  'booksreader.space',
  'www.booksreader.space',
  'api.quantamagazine.org',
  'www.planetary.org',
  'planetary.org',
  'detektor.fm'
]);

const NO_CORS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function readNoCorsHostMap() {
  const now = Date.now();
  const map = {};
  try {
    const raw = storage.getItem('anypod_no_cors_hosts_v1');
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      parsed.forEach((h) => {
        if (typeof h === 'string' && h) map[h] = now + NO_CORS_CACHE_TTL_MS;
      });
      return map;
    }
    if (parsed && typeof parsed === 'object') {
      for (const [host, exp] of Object.entries(parsed)) {
        if (host && typeof exp === 'number' && exp > now) {
          map[host] = exp;
        }
      }
    }
  } catch (_) {}
  return map;
}

function getCachedNoCorsHosts() {
  return new Set(Object.keys(readNoCorsHostMap()));
}

function rememberNoCorsHost(hostname, err = null) {
  if (!hostname) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) return;
  try {
    const current = readNoCorsHostMap();
    current[hostname] = Date.now() + NO_CORS_CACHE_TTL_MS;
    storage.setItem('anypod_no_cors_hosts_v1', JSON.stringify(current));
  } catch (_) {}
}

async function fetchSingleFeed(rawUrl, incomingEpisodes, updatedMetadata, options = {}) {
  const url = sanitizeFeedUrl(rawUrl);
  if (!url) return null;
  const forceRefresh = Boolean(options && options.force);
  const existingMeta = state.feedMetadata[url] || state.feedMetadata[rawUrl] || {};
  const currentFeedEps = state.allEpisodes ? state.allEpisodes.filter(e => e && (e.feedUrl === url || e.feedUrl === rawUrl)) : [];
  const isYouTubeUrl = url.includes('youtube.com') || url.includes('youtu.be');
  const isUserPro = Boolean((typeof isUserListenerPro === 'function' && isUserListenerPro()) || (state && state.isListenerPro));
  if (isYouTubeUrl && !isUserPro) {
    if (existingMeta.title) {
      updatedMetadata[url] = { ...existingMeta };
      if (rawUrl !== url) updatedMetadata[rawUrl] = updatedMetadata[url];
    }
    if (currentFeedEps.length > 0) incomingEpisodes.push(...currentFeedEps);
    return null;
  }

  if (shouldSkipFeedByTtl(existingMeta, currentFeedEps.length, forceRefresh, Date.now())) {
    updatedMetadata[url] = { ...existingMeta };
    if (rawUrl !== url) updatedMetadata[rawUrl] = updatedMetadata[url];
    if (currentFeedEps.length > 0) incomingEpisodes.push(...currentFeedEps);
    return {
      title: existingMeta.title,
      artwork: existingMeta.artwork,
      episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
      description: existingMeta.description,
      episodes: currentFeedEps
    };
  }

  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const isHttpFeedOnHttps = isHttpsPage && url.startsWith('http://');

  let feedHostname = '';
  try { feedHostname = new URL(url).hostname; } catch (_) {}
  const isKnownNoCors = KNOWN_NO_CORS_HOSTS.has(feedHostname) || getCachedNoCorsHosts().has(feedHostname);

  const outcome = await deduplicateFeedFetch(url, async () => {
    let feedData = null;
    let usedDirectCors = false;
    let errorMeta = null;

    if (!isYouTubeUrl && !isHttpFeedOnHttps && existingMeta.corsBlocked !== true && !isKnownNoCors) {
      try {
        const directHeaders = { 'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' };
        if (!forceRefresh && existingMeta.syncStats?.etag) {
          directHeaders['If-None-Match'] = existingMeta.syncStats.etag;
        }
        if (!forceRefresh && existingMeta.syncStats?.lastModified) {
          directHeaders['If-Modified-Since'] = existingMeta.syncStats.lastModified;
        }
        const directRes = await executeFetchWithRetry(() => fetch(url, {
          method: 'GET',
          headers: directHeaders,
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(7000) : undefined
        }));
        if (directRes && directRes.status === 304) {
          feedData = {
            title: existingMeta.title,
            artwork: existingMeta.artwork,
            episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
            description: existingMeta.description,
            episodes: currentFeedEps,
            is304: true
          };
          usedDirectCors = true;
        } else if (directRes && directRes.ok) {
          const xmlText = await directRes.text();
          const parsedClient = parsePodcastXmlClient(xmlText, url, directRes.headers);
          if (parsedClient && Array.isArray(parsedClient.episodes) && parsedClient.episodes.length > 0) {
            feedData = parsedClient;
            usedDirectCors = true;
          }
        }
      } catch (err) {
        existingMeta.corsBlocked = true;
        if (feedHostname) rememberNoCorsHost(feedHostname, err);
      }
    }

    if (!feedData) {
      const headers = {};
      if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;

      if (!isYouTubeUrl) {
        try {
          const rawHeaders = { ...headers };
          if (!forceRefresh && existingMeta.syncStats?.etag) {
            rawHeaders['If-None-Match'] = existingMeta.syncStats.etag;
          }
          if (!forceRefresh && existingMeta.syncStats?.lastModified) {
            rawHeaders['If-Modified-Since'] = existingMeta.syncStats.lastModified;
          }
          const rawRes = await executeFetchWithRetry(() => fetch(`/api/feed?raw=1&url=${encodeURIComponent(url)}`, {
            headers: rawHeaders,
            signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(15000) : undefined
          }));
          if (rawRes && rawRes.status === 304) {
            feedData = {
              title: existingMeta.title,
              artwork: existingMeta.artwork,
              episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
              description: existingMeta.description,
              episodes: currentFeedEps,
              is304: true
            };
          } else if (rawRes && !rawRes.ok) {
            const status = rawRes.status;
            const errStatus = `HTTP ${status}`;
            errorMeta = {
              ...existingMeta,
              title: existingMeta.title || 'Unavailable Feed',
              artwork: existingMeta.artwork || '',
              episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
              error: errStatus,
              errorStatus: status
            };
            if (status === 404 || status === 410) {
              return { feedData: null, usedDirectCors, errorMeta };
            }
          } else if (rawRes && rawRes.ok) {
            const xmlText = await rawRes.text();
            const parsedClient = parsePodcastXmlClient(xmlText, url, rawRes.headers);
            if (parsedClient && Array.isArray(parsedClient.episodes) && parsedClient.episodes.length > 0) {
              feedData = parsedClient;
              errorMeta = null;
            }
          }
        } catch (rawErr) {
          errorMeta = {
            ...existingMeta,
            title: existingMeta.title || 'Error Loading Feed',
            artwork: existingMeta.artwork || '',
            episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
            error: rawErr?.message || 'Network timeout',
            errorStatus: 503
          };
        }
      }

      if (!feedData && (!errorMeta || (errorMeta.errorStatus !== 404 && errorMeta.errorStatus !== 410))) {
        const apiUrl = `/api/feed?url=${encodeURIComponent(url)}`;
        try {
          const response = await executeFetchWithRetry(() => fetch(apiUrl, {
            headers,
            signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(15000) : undefined
          }));

          if (response && response.status === 401) {
            return { feedData: null, usedDirectCors, errorMeta: null, throwError: new Error('Unauthorized') };
          }
          if (!response || !response.ok) {
            const status = response ? response.status : 503;
            errorMeta = {
              ...existingMeta,
              title: existingMeta.title || 'Unavailable Feed',
              artwork: existingMeta.artwork || '',
              episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
              error: `HTTP ${status}`,
              errorStatus: status
            };
          } else {
            feedData = await response.json();
          }
        } catch (apiErr) {
          errorMeta = {
            ...existingMeta,
            title: existingMeta.title || 'Error Loading Feed',
            artwork: existingMeta.artwork || '',
            episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
            error: apiErr?.message || 'Fetch failed',
            errorStatus: errorMeta?.errorStatus || 503
          };
        }
      }
    }

    return { feedData, usedDirectCors, errorMeta };
  });

  if (outcome && outcome.throwError) {
    throw outcome.throwError;
  }

  const { feedData, usedDirectCors, errorMeta } = outcome || {};

  if (!feedData || feedData.error) {
    const resolvedErrMeta = errorMeta || {
      ...existingMeta,
      title: (feedData && feedData.title) || existingMeta.title || 'Unavailable Feed',
      artwork: existingMeta.artwork || '',
      episodesCount: Math.max(existingMeta.episodesCount || 0, currentFeedEps.length),
      error: (feedData && feedData.error) || 'Failed to load feed',
      errorStatus: (errorMeta && errorMeta.errorStatus) || 503
    };
    updatedMetadata[url] = resolvedErrMeta;
    if (rawUrl && rawUrl !== url) {
      updatedMetadata[rawUrl] = updatedMetadata[url];
    }
    return null;
  }

  const expectedTotal = feedData.episodesCount || 0;
  const isAlreadyFullySynced = expectedTotal > 0 && currentFeedEps.length >= expectedTotal;

  if (feedData.isYouTubePlaylist && feedData.playlistId && !isAlreadyFullySynced) {
    startYouTubeBackgroundPaging(feedData.playlistId, url, feedData.nextToken || null);
  }

  const cadence = computeFeedCadenceAndTtl(feedData.episodes, existingMeta.syncStats);
  const preservedCount = Math.max(
    feedData.episodesCount || 0,
    existingMeta.episodesCount || 0,
    currentFeedEps.length
  );

  updatedMetadata[url] = {
    title: feedData.title || existingMeta.title || url,
    artwork: feedData.artwork || existingMeta.artwork || '',
    episodesCount: preservedCount,
    description: feedData.description || existingMeta.description || '',
    isYouTubePlaylist: feedData.isYouTubePlaylist || false,
    playlistId: feedData.playlistId || null,
    nextToken: feedData.nextToken || null,
    corsBlocked: usedDirectCors ? false : Boolean(existingMeta.corsBlocked || isKnownNoCors),
    lastFetchedAt: Date.now(),
    syncStats: {
      lastCheckedAt: Date.now(),
      lastNewEpisodeAt: (feedData.is304 || existingMeta.syncStats?.lastNewEpisodeAt)
        ? (existingMeta.syncStats?.lastNewEpisodeAt || Date.now())
        : Date.now(),
      detectedCadenceHours: cadence.cadenceHours,
      adaptiveTtlMs: cadence.adaptiveTtlMs,
      classification: cadence.classification,
      etag: feedData.etag || existingMeta.syncStats?.etag || null,
      lastModified: feedData.lastModified || existingMeta.syncStats?.lastModified || null,
      unchangedCount: feedData.is304 ? ((existingMeta.syncStats?.unchangedCount) || 0) + 1 : 0
    }
  };

  if (rawUrl && rawUrl !== url) {
    updatedMetadata[rawUrl] = updatedMetadata[url];
  }

  if (Array.isArray(feedData.episodes)) {
    incomingEpisodes.push(...feedData.episodes);
  }

  return feedData;
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 15 · Filtering, Sorting & Time Utilities
// processAndSortEpisodes — applies search query + filterMode + sortOrder
//   to produce state.filteredEpisodes.
// filterMode values: 'unplayed' | 'continue' | 'played' | 'downloaded' | 'all'
// Utility formatters: parseDurationSeconds, formatCompactDate,
//   formatDurationCompact, formatHumanRelativeDate, formatEpisodeDuration.
// ─────────────────────────────────────────────────────────────────────────

function updateFilterBadges() {
  const currentGuid = state.currentEpisode ? state.currentEpisode.guid : null;
  if (elements.continueCount) {
    const inProgressCount = state.allEpisodes.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      const isCurrent = currentGuid && ep.guid === currentGuid;
      return (!pos || !pos.completed) && (isCurrent || (pos && pos.position > 2));
    }).length;
    elements.continueCount.textContent = inProgressCount;
  }
  if (elements.playedCount) {
    const playedCount = state.allEpisodes.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      return pos && (pos.completed === 1 || pos.completed === true);
    }).length;
    elements.playedCount.textContent = playedCount;
  }
  if (elements.downloadedCount) {
    const dlCount = Object.keys(state.downloadedEpisodes || {}).length;
    elements.downloadedCount.textContent = dlCount;
  }
}

const parseDurationSeconds = window.AnypodShared.parseDurationSeconds;
const formatCompactDate = window.AnypodShared.formatCompactDate;
const formatDurationCompact = window.AnypodShared.formatDurationCompact;
const formatHumanRelativeDate = window.AnypodShared.formatHumanRelativeDate;
const formatEpisodeDuration = window.AnypodShared.formatEpisodeDuration;

function processAndSortEpisodes() {
  //console.log('[Anypod Debug] processAndSortEpisodes running. FilterMode:', state.filterMode);
  let list = [...state.allEpisodes];

  // Exclude false YouTube playlist/shelf items that lack playable duration and contain playlist indicators
  list = list.filter(ep => {
    if (ep && ep.isYouTube && (!ep.duration || ep.duration === '0' || ep.duration === '0:00')) {
      if (/\bplaylist\b/i.test(ep.title || '')) return false;
    }
    return true;
  });

  if (!state.searchQuery && state.mutedFeeds && state.mutedFeeds.length > 0) {
    list = list.filter(ep => !state.mutedFeeds.includes(ep.feedUrl));
  }

  if (state.searchQuery) {
    const q = state.searchQuery.toLowerCase().trim();
    const terms = q.split(/\s+/).filter(Boolean);
    list = list.filter(ep => {
      const fullDesc = (ep.content || ep.description || '').toLowerCase();
      const title = (ep.title || '').toLowerCase();
      const podTitle = (ep.podcastTitle || '').toLowerCase();
      const feedUrl = (ep.feedUrl || '').toLowerCase();
      const author = (ep.author || (state.feedMetadata[ep.feedUrl]?.author) || '').toLowerCase();

      // In-depth search: all terms must match across any of the fields
      return terms.every(term => 
        title.includes(term) ||
        podTitle.includes(term) ||
        fullDesc.includes(term) ||
        author.includes(term) ||
        feedUrl.includes(term)
      );
    });
  }

  const currentGuid = state.currentEpisode ? state.currentEpisode.guid : null;

  if (state.filterMode === 'continue') {
    list = list.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      const isCurrent = currentGuid && ep.guid === currentGuid;
      return (!pos || !pos.completed) && (isCurrent || (pos && pos.position > 2));
    });
    if (currentGuid) {
      const curIdx = list.findIndex(e => e.guid === currentGuid);
      if (curIdx > 0) {
        const cur = list.splice(curIdx, 1)[0];
        list.unshift(cur);
      }
    }
  } else if (state.filterMode === 'unplayed') {
    list = list.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      const isCurrent = currentGuid && ep.guid === currentGuid;
      // Keep episode in unplayed list if it's currently active or unplayed
      if (isCurrent) return true;
      // Keep active episode in list so it doesn't vanish on click
      return !pos || (!pos.completed);
    });
  } else if (state.filterMode === 'played') {
    list = list.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      return pos && (pos.completed === 1 || pos.completed === true);
    });
  } else if (state.filterMode === 'downloaded') {
    list = list.filter(ep => !!state.downloadedEpisodes[ep.guid]);
  }

  if (state.filterMode === 'continue') {
    list.sort((a, b) => {
      const posA = state.playbackPositions[a.guid];
      const posB = state.playbackPositions[b.guid];
      const timeA = (posA && posA.lastListenedAt) || (a.timestamp ? a.timestamp / 1000 : 0);
      const timeB = (posB && posB.lastListenedAt) || (b.timestamp ? b.timestamp / 1000 : 0);
      return timeB - timeA;
    });
    if (currentGuid) {
      const curIdx = list.findIndex(e => e.guid === currentGuid);
      if (curIdx > 0) {
        const cur = list.splice(curIdx, 1)[0];
        list.unshift(cur);
      }
    }
  } else if (state.sortOrder === 'newest') {
    list.sort((a, b) => b.timestamp - a.timestamp);
  } else if (state.sortOrder === 'oldest') {
    list.sort((a, b) => a.timestamp - b.timestamp);
  } else if (state.sortOrder === 'title-asc') {
    list.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  } else if (state.sortOrder === 'title-desc') {
    list.sort((a, b) => (b.title || '').localeCompare(a.title || ''));
  } else if (state.sortOrder === 'podcast-asc') {
    list.sort((a, b) => {
      const comp = (a.podcastTitle || '').localeCompare(b.podcastTitle || '');
      return comp !== 0 ? comp : b.timestamp - a.timestamp;
    });
  } else if (state.sortOrder === 'duration-asc') {
    list.sort((a, b) => parseDurationSeconds(a.duration) - parseDurationSeconds(b.duration));
  } else if (state.sortOrder === 'duration-desc') {
    list.sort((a, b) => parseDurationSeconds(b.duration) - parseDurationSeconds(a.duration));
  }

  state.filteredEpisodes = list;
  state.timelinePage = 1;
  updateFilterBadges();
  renderContinueShelf();
}

const DIR_PAGE_SIZE = 12;

const SUBGENRE_MAP = {
  'Science': [
    { label: 'General Science', query: 'Science Nature Research' },
    { label: 'Daily Science News', query: 'Daily Science Discovery News' },
    { label: 'Scientific Breakthroughs', query: 'Scientific Breakthroughs Frontiers' },
    { label: 'Deep Dive Science', query: 'Radiolab Science Vs Explained' },
    { label: 'Skepticism & Critical Thinking', query: 'Skeptics Guide Science Critical Thinking' },
    { label: 'Citizen & Open Science', query: 'Open Science Citizen Science' },
    { label: 'Laboratory & Methods', query: 'Laboratory Scientific Method Experiments' },
    { label: 'Science Communication', query: 'Science Communication Scicomm' },
    { label: 'Space & Earth Studies', query: 'Earth Space Science Discovery' },
    { label: 'Evolution & Origins', query: 'Evolution Origin of Life Science' },
    { label: 'Cutting-Edge Tech', query: 'Emerging Technology Science Trends' },
    { label: 'Women in STEM', query: 'Women in Science STEM Research' },
    { label: 'Science Journalism', query: 'Science Journalism Investigation' },
    { label: 'Nobel & Discoveries', query: 'Nobel Prize Science Discoveries' },
    { label: 'Science History & Society', query: 'Science Society Culture Future' }
  ],
  'Climate': [
    { label: 'Climate Science', query: 'Climate Science Global Warming Research' },
    { label: 'Climate Solutions', query: 'Climate Solutions Drawdown Carbon' },
    { label: 'Global Policy & COP', query: 'Climate Policy IPCC UN COP' },
    { label: 'Carbon Removal & Capture', query: 'Carbon Capture Removal Climate' },
    { label: 'Extreme Weather & Planet', query: 'Extreme Weather Climate Impacts' },
    { label: 'Climate Economics', query: 'Climate Economics Green Finance' },
    { label: 'Degrowth & Regeneration', query: 'Regenerative Climate Sustainability' },
    { label: 'Climate Justice', query: 'Climate Justice Frontline Communities' },
    { label: 'Urban Resilience', query: 'Climate Resilient Cities Urban Design' },
    { label: 'Cryosphere & Ice', query: 'Arctic Antarctic Glaciers Ice Melt' },
    { label: 'Decarbonization', query: 'Decarbonization Net Zero Transition' },
    { label: 'Climate Culture & Fiction', query: 'Climate Culture Storytelling Cli-Fi' },
    { label: 'Youth & Activism', query: 'Climate Activism Fridays Future Movement' },
    { label: 'Circular Economy', query: 'Circular Economy Waste Reduction Climate' },
    { label: 'Renewable Transition', query: 'Clean Transition Climate Action' }
  ],
  'Earth Nature': [
    { label: 'Biodiversity & Wildlife', query: 'Biodiversity Wildlife Animals Conservation' },
    { label: 'Geology & Earth Science', query: 'Geology Rocks Volcanoes Earthquakes' },
    { label: 'Soil & Mycelium', query: 'Soil Biology Fungi Mycelium Earth' },
    { label: 'Rainforests & Jungles', query: 'Rainforest Amazon Tropical Ecology' },
    { label: 'Mountains & Canyons', query: 'Mountains Alpine Ecology Geology' },
    { label: 'Deserts & Arid Lands', query: 'Desert Ecology Arid Landscapes Nature' },
    { label: 'Rivers & Freshwaters', query: 'Rivers Freshwater Ecology Wetlands' },
    { label: 'Wilderness & Rewilding', query: 'Rewilding Wilderness Restoration Nature' },
    { label: 'National Parks', query: 'National Parks Nature Preservation' },
    { label: 'Botany & Plant Life', query: 'Botany Plant Ecology Flora Nature' },
    { label: 'Birdwatching & Ornithology', query: 'Ornithology Birdwatching Birds Nature' },
    { label: 'Insect World', query: 'Entomology Insects Pollinators Bees' },
    { label: 'Caves & Subterranean', query: 'Speleology Caves Subterranean Earth' },
    { label: 'Islands & Endemism', query: 'Island Biogeography Endemic Wildlife' },
    { label: 'Earth System & Gaia', query: 'Earth System Science Biosphere Gaia' }
  ],
  'Space Astronomy': [
    { label: 'Astrophysics & Cosmos', query: 'Astrophysics Cosmos Universe Space' },
    { label: 'NASA Missions', query: 'NASA Space Exploration Missions' },
    { label: 'ESA & Global Agencies', query: 'European Space Agency Space Missions' },
    { label: 'James Webb & Telescopes', query: 'James Webb Hubble Space Telescope Astronomy' },
    { label: 'Solar System & Planets', query: 'Solar System Mars Jupiter Moon Planets' },
    { label: 'Exoplanets & Worlds', query: 'Exoplanets Habitable Zones Astronomy' },
    { label: 'Black Holes & Spacetime', query: 'Black Holes Gravitational Waves Spacetime' },
    { label: 'Commercial Spaceflight', query: 'SpaceX Rocket Launch Space Exploration' },
    { label: 'SETI & Astrobiology', query: 'SETI Astrobiology Alien Life Cosmos' },
    { label: 'Lunar Missions & Artemis', query: 'Artemis Moon Landing Lunar Base' },
    { label: 'Mars Colonization', query: 'Mars Rover Exploration Colony' },
    { label: 'The Sun & Space Weather', query: 'Solar Physics Space Weather Sun Flares' },
    { label: 'Stargazing & Night Sky', query: 'Stargazing Night Sky Constellations Astronomy' },
    { label: 'Dark Matter & Energy', query: 'Dark Matter Dark Energy Big Bang' },
    { label: 'Deep Space Telescopes', query: 'Radio Astronomy Deep Space Interferometry' }
  ],
  'Oceans Marine': [
    { label: 'Marine Biology', query: 'Marine Biology Ocean Sea Creatures' },
    { label: 'Deep Sea Exploration', query: 'Deep Sea Ocean Abyss Exploration Trench' },
    { label: 'Coral Reefs & Ecology', query: 'Coral Reefs Marine Conservation Ocean' },
    { label: 'Whales & Cetaceans', query: 'Whales Dolphins Marine Mammals Ocean' },
    { label: 'Sharks & Apex Predators', query: 'Sharks Marine Apex Predators Ocean' },
    { label: 'Ocean Currents & AMOC', query: 'Ocean Currents Atlantic AMOC Climate' },
    { label: 'Coastal & Mangrove Seas', query: 'Mangroves Coastal Wetlands Ocean Ecology' },
    { label: 'Plastic Pollution', query: 'Ocean Plastics Marine Debris Cleanup' },
    { label: 'Sustainable Fisheries', query: 'Sustainable Fisheries Overfishing Ocean' },
    { label: 'Bioluminescence & Abyssal', query: 'Bioluminescence Abyssal Creatures Deep Sea' },
    { label: 'Underwater Archaeology', query: 'Shipwrecks Marine Archaeology Submerged Cities' },
    { label: 'Scientific Diving', query: 'Scientific Diving Ocean Expedition Marine' },
    { label: 'Kelp Forests', query: 'Kelp Forests Sea Otters Marine Ecosystems' },
    { label: 'Polar Oceans & Sea Ice', query: 'Arctic Ocean Antarctic Marine Life Sea Ice' },
    { label: 'Submersibles & Ocean Tech', query: 'Submersibles Ocean Exploration ROV AUV' }
  ],
  'Physics Quantum': [
    { label: 'Quantum Mechanics', query: 'Quantum Mechanics Quantum Physics Science' },
    { label: 'Quantum Computing', query: 'Quantum Computing Qubits Quantum Tech' },
    { label: 'Particle Physics & CERN', query: 'CERN Particle Physics Large Hadron Collider' },
    { label: 'General Relativity', query: 'Einstein General Relativity Gravitation Physics' },
    { label: 'String Theory & Multiverse', query: 'String Theory Theoretical Physics Multiverse' },
    { label: 'Thermodynamics & Entropy', query: 'Thermodynamics Entropy Arrow of Time Physics' },
    { label: 'Lasers & Optics', query: 'Optics Photonics Laser Physics Light' },
    { label: 'Nuclear Physics', query: 'Nuclear Physics Fusion Fission Energy' },
    { label: 'Condensed Matter', query: 'Condensed Matter Superconductivity Materials' },
    { label: 'Acoustics & Waves', query: 'Acoustics Sound Physics Wave Theory' },
    { label: 'Quantum Entanglement', query: 'Quantum Entanglement Information Paradox' },
    { label: 'Standard Model & Higgs', query: 'Standard Model Higgs Boson Particles' },
    { label: 'Plasma & Fusion Physics', query: 'Plasma Physics Tokamak Nuclear Fusion' },
    { label: 'Biophysics', query: 'Biophysics Molecular Mechanics Physics of Life' },
    { label: 'Mathematical Physics', query: 'Mathematical Physics Symmetries Field Theory' }
  ],
  'Neuroscience Mind': [
    { label: 'Neuroplasticity & Memory', query: 'Neuroplasticity Brain Learning Memory' },
    { label: 'Consciousness & Qualia', query: 'Consciousness Philosophy of Mind Neuroscience' },
    { label: 'Cognitive Science', query: 'Cognitive Science Psychology Neuroscience' },
    { label: 'Neurons & Synapses', query: 'Neurobiology Neurons Synaptic Transmission' },
    { label: 'Brain-Computer Interfaces', query: 'Brain Computer Interface Neuralink Neurotech' },
    { label: 'Sleep & Dreams', query: 'Sleep Science Dreams Circadian Rhythm Neuro' },
    { label: 'Neurochemistry & Dopamine', query: 'Neurochemistry Dopamine Serotonin Brain' },
    { label: 'Memory & Recall', query: 'Memory Formation Recall Neuroscience' },
    { label: 'Emotions & Limbic System', query: 'Affective Neuroscience Emotion Brain Limbic' },
    { label: 'Sensory Perception', query: 'Sensory Perception Vision Auditory Neuroscience' },
    { label: 'Neurodegenerative Research', query: 'Alzheimers Parkinsons Brain Disease Research' },
    { label: 'Psychedelics & Brain', query: 'Psychedelic Science Neuroscience Therapy' },
    { label: 'Attention & Focus', query: 'Attention Focus ADHD Neuroscience Executive Function' },
    { label: 'Neuroethics', query: 'Neuroethics Free Will Moral Neuroscience' },
    { label: 'Animal Intelligence', query: 'Animal Intelligence Comparative Cognition Neuro' }
  ],
  'Biology Genetics': [
    { label: 'CRISPR & Gene Editing', query: 'CRISPR Gene Editing Genetic Engineering' },
    { label: 'Evolutionary Biology', query: 'Evolutionary Biology Natural Selection Genetics' },
    { label: 'Epigenetics', query: 'Epigenetics Gene Expression DNA Methylation' },
    { label: 'Synthetic Biology', query: 'Synthetic Biology Bioengineering DNA Design' },
    { label: 'Gut Microbiome & Microbes', query: 'Microbiome Gut Bacteria Microbes Biology' },
    { label: 'Genomics & DNA Sequencing', query: 'Human Genome Project Genomics DNA Sequencing' },
    { label: 'Cell Biology & Organelles', query: 'Cell Biology Organelles Mitosis Ribosomes' },
    { label: 'Immunology & Antibodies', query: 'Immunology Immune System White Blood Cells' },
    { label: 'Virology & Epidemics', query: 'Virology Viruses Epidemics Infectious Disease' },
    { label: 'Developmental Biology', query: 'Developmental Biology Embryology Morphogenesis' },
    { label: 'Plant Genetics & Crops', query: 'Plant Genetics GMO Photosynthesis Crop Biology' },
    { label: 'Rare Diseases & Precision Med', query: 'Rare Genetic Diseases Genomics Precision Medicine' },
    { label: 'Longevity & Cellular Aging', query: 'Telomeres Cellular Senescence Aging Biology' },
    { label: 'Extremophiles & Origins', query: 'Extremophiles Origin of Life Astrobiology' },
    { label: 'Structural Biology', query: 'Structural Biology Protein Folding Molecular Biology' }
  ],
  'Clean Energy': [
    { label: 'Solar & Photovoltaics', query: 'Solar Energy Photovoltaics Solar Power Clean Tech' },
    { label: 'Wind Energy', query: 'Wind Turbines Offshore Wind Renewable Energy' },
    { label: 'Battery Tech & Storage', query: 'Battery Technology Grid Storage Lithium Ion Solid State' },
    { label: 'Green Hydrogen', query: 'Hydrogen Fuel Cells Green Hydrogen Energy' },
    { label: 'Smart Grids & Transmission', query: 'Smart Grid Energy Transmission High Voltage' },
    { label: 'Geothermal Energy', query: 'Geothermal Energy Deep Geothermal Heat' },
    { label: 'Nuclear Fusion Power', query: 'Nuclear Fusion Clean Power Clean Energy' },
    { label: 'Electric Mobility & EVs', query: 'Electric Vehicles EV Charging Transport Transition' },
    { label: 'Heat Pumps & Efficiency', query: 'Heat Pumps Building Decarbonization Efficiency' },
    { label: 'Carbon Capture & Storage', query: 'Carbon Capture Sequestration Direct Air Capture' },
    { label: 'Hydro & Tidal Power', query: 'Hydropower Ocean Tidal Wave Energy' },
    { label: 'Biofuels & SAF', query: 'Sustainable Aviation Fuel Biofuels Clean Energy' },
    { label: 'Green Steel & Industry', query: 'Green Steel Cement Clean Industrial Transition' },
    { label: 'Energy Policy & Markets', query: 'Energy Markets Policy Power Grid Clean Energy' },
    { label: 'Microgrids & Decentralized', query: 'Microgrids Decentralized Power Offgrid Solar' }
  ],
  'Ecology Forests': [
    { label: 'Old-Growth & Ancient Trees', query: 'Old Growth Forests Ancient Trees Canopy Ecology' },
    { label: 'Reforestation & Rewilding', query: 'Reforestation Tree Planting Ecosystem Restoration' },
    { label: 'Wildfire Ecology', query: 'Wildfire Ecology Forest Management Pyrogeography' },
    { label: 'Boreal Forests & Taiga', query: 'Boreal Forest Taiga Ecology Carbon Sink' },
    { label: 'Tree Communication & Fungi', query: 'Tree Communication Suzanne Simard Wood Wide Web' },
    { label: 'Urban Forestry', query: 'Urban Forestry Green Canopy City Trees Ecology' },
    { label: 'Mangroves & Blue Carbon', query: 'Mangrove Restoration Blue Carbon Coastal Ecology' },
    { label: 'Deforestation & Conservation', query: 'Deforestation Tropical Rainforest Conservation' },
    { label: 'Agroforestry & Permaculture', query: 'Agroforestry Food Forests Regenerative Forestry' },
    { label: 'Canopy Research', query: 'Forest Canopy Biodiversity Tree Research' },
    { label: 'Indigenous Land Stewardship', query: 'Indigenous Forest Stewardship Traditional Ecological Knowledge' },
    { label: 'Temperate Rainforests', query: 'Temperate Rainforest Pacific Northwest Ecology' },
    { label: 'Mycorrhizal Ecology', query: 'Mycorrhizal Fungi Forest Ecology Mycology' },
    { label: 'Forest Invasive Species', query: 'Forest Pests Invasive Species Tree Diseases' },
    { label: 'Forest Carbon Offsets', query: 'Forest Carbon Offset Sequestration Biomass' }
  ],
  'Weather Atmosphere': [
    { label: 'Meteorology & Forecasting', query: 'Meteorology Weather Forecasting Atmospheric Science' },
    { label: 'Severe Storms & Tornadoes', query: 'Tornadoes Severe Storms Supercells Chasing' },
    { label: 'Hurricanes & Typhoons', query: 'Hurricanes Tropical Cyclones Typhoons Tracking' },
    { label: 'Jet Stream & Polar Vortex', query: 'Jet Stream Polar Vortex Atmosphere Climate' },
    { label: 'Cloud Physics & Rain', query: 'Cloud Microphysics Atmospheric Moisture Rain' },
    { label: 'Lightning & Thunderstorms', query: 'Lightning Atmospheric Electricity Thunderstorms' },
    { label: 'Monsoons & Global Weather', query: 'Monsoon Circulation Global Atmospheric Weather' },
    { label: 'Droughts & Heatwaves', query: 'Heatwaves Drought Atmospheric Blocking Science' },
    { label: 'Air Quality & Aerosols', query: 'Air Quality Particulate Matter Smog Atmospheric Chemistry' },
    { label: 'Stratosphere & Ozone', query: 'Ozone Layer Stratospheric Chemistry Atmosphere' },
    { label: 'Radar & Weather Satellites', query: 'Doppler Radar Weather Satellites Meteorology' },
    { label: 'Urban Microclimates', query: 'Microclimate Urban Heat Island Weather Science' },
    { label: 'El Niño & ENSO Cycles', query: 'El Nino Southern Oscillation ENSO Pacific Weather' },
    { label: 'Blizzards & Winter Storms', query: 'Winter Storms Blizzards Atmospheric Ice Snow' },
    { label: 'Planetary Weather', query: 'Planetary Atmospheres Mars Venus Weather' }
  ],
  'Paleontology Fossils': [
    { label: 'Dinosaurs & Theropods', query: 'Dinosaurs Paleontology T-Rex Sauropods Fossils' },
    { label: 'Mass Extinctions', query: 'Mass Extinctions Permian Cretaceous Asteroid Impact' },
    { label: 'Ice Age & Megafauna', query: 'Ice Age Megafauna Mammoths Paleontology' },
    { label: 'Marine Reptiles', query: 'Plesiosaurs Mosasaurs Ancient Oceans Fossils' },
    { label: 'Human Evolution & Hominins', query: 'Paleoanthropology Neanderthals Hominin Evolution' },
    { label: 'Fossil Hunting & Prep', query: 'Fossil Hunting Dig Sites Paleontology Prep' },
    { label: 'Cambrian Explosion', query: 'Cambrian Explosion Burgess Shale Early Animal Life' },
    { label: 'Paleoart & Reconstruction', query: 'Paleoart Dinosaur Reconstruction Paleontology' },
    { label: 'Paleobotany & Fossil Forests', query: 'Paleobotany Ancient Plants Fossil Trees Carboniferous' },
    { label: 'Amber & Ancient Insects', query: 'Amber Fossils Ancient Insects Prehistoric Resin' },
    { label: 'Feathered Dinosaurs', query: 'Feathered Dinosaurs Evolution of Birds Paleontology' },
    { label: 'Pterosaurs', query: 'Pterosaurs Flying Reptiles Paleontology Fossils' },
    { label: 'Trilobites & Invertebrates', query: 'Trilobites Paleozoic Fossils Invertebrate Paleontology' },
    { label: 'Ancient DNA & De-extinction', query: 'Ancient DNA Paleogenomics Mammoth De-extinction' },
    { label: 'Tar Pits & Quaternary Life', query: 'La Brea Tar Pits Quaternary Paleontology Fossils' }
  ],
  'Medicine Health': [
    { label: 'Immunology & Vaccines', query: 'Immunology Vaccine Development Infectious Disease' },
    { label: 'Cancer Research & Oncology', query: 'Oncology Cancer Research Immunotherapy Genetics' },
    { label: 'Longevity & Healthspan', query: 'Longevity Healthspan Lifespan Peter Attia Huberman' },
    { label: 'Public Health & Pandemics', query: 'Epidemiology Public Health Pandemics Global Health' },
    { label: 'Cardiology & Heart Health', query: 'Cardiology Heart Health Cardiovascular Science' },
    { label: 'Endocrinology & Metabolism', query: 'Endocrinology Hormones Metabolism Health Science' },
    { label: 'Gut Microbiome & Digestion', query: 'Gut Microbiome Gastroenterology Digestive Health' },
    { label: 'Pharmacology & Drugs', query: 'Pharmacology Drug Discovery Clinical Trials Medicine' },
    { label: 'Surgical Robotics & Tech', query: 'Medical Devices Surgical Robotics Health Tech' },
    { label: 'Rare Diseases & Genetics', query: 'Precision Medicine Rare Genetic Disorders Genomics' },
    { label: 'Psychiatry & Mental Health', query: 'Psychiatry Neurobiology Mental Health Science' },
    { label: 'Nutrition & Evidence', query: 'Nutrition Science Micronutrients Diet Health Evidence' },
    { label: 'Infectious Diseases & Superbugs', query: 'Infectious Diseases Antimicrobial Resistance Bacteria' },
    { label: 'Bioethics & Clinical Ethics', query: 'Bioethics Medical Ethics Patient Care Clinical Trials' },
    { label: 'Emergency & Critical Care', query: 'Critical Care Emergency Medicine Trauma Science' }
  ],
  'AI Tech': [
    { label: 'Large Language Models', query: 'Large Language Models LLM AI Deep Learning' },
    { label: 'Machine Learning Research', query: 'Machine Learning Neural Networks AI Research' },
    { label: 'Generative AI & Diffusion', query: 'Generative AI Diffusion Transformers Neural Nets' },
    { label: 'Autonomous AI Agents', query: 'AI Agents Autonomous Systems AI Tools' },
    { label: 'Computer Vision', query: 'Computer Vision Object Detection Image AI' },
    { label: 'Robotics & Embodied AI', query: 'Embodied AI Robotics Boston Dynamics Manipulation' },
    { label: 'AI Safety & Alignment', query: 'AI Safety Alignment Superintelligence Anthropic' },
    { label: 'Natural Language Processing', query: 'Natural Language Processing NLP Linguistics AI' },
    { label: 'AI Hardware & Silicon', query: 'GPU AI Hardware Accelerators Tensor Chips Nvidia' },
    { label: 'Reinforcement Learning', query: 'Reinforcement Learning RLHF AlphaGo DeepMind' },
    { label: 'AI in Science & AlphaFold', query: 'AlphaFold AI in Science Drug Discovery DeepMind' },
    { label: 'AI Ethics & Governance', query: 'AI Ethics Bias Fairness Technology Regulation' },
    { label: 'Open Source AI Models', query: 'Open Source AI Hugging Face Open Models Llama' },
    { label: 'Neuromorphic Computing', query: 'Neuromorphic Computing Spiking Neural Networks AI' },
    { label: 'History of AI & Pioneers', query: 'History of AI Turing Von Neumann Deep Learning' }
  ],
  'History Science': [
    { label: 'Scientific Revolution', query: 'Scientific Revolution Galileo Newton Copernicus History' },
    { label: 'Alchemy to Chemistry', query: 'History of Chemistry Alchemy Boyle Lavoisier' },
    { label: 'Medical History & Pandemics', query: 'History of Medicine Black Death Cholera Penicillin' },
    { label: 'Darwin & Evolution History', query: 'Charles Darwin Evolution Origin of Species History' },
    { label: 'Women Pioneers in STEM', query: 'Ada Lovelace Marie Curie Women in Science History' },
    { label: 'Space Race & Cold War', query: 'Space Race Cold War Apollo Sputnik History' },
    { label: 'Enlightenment & Natural Phil', query: 'Enlightenment Age of Reason Natural Philosophy' },
    { label: 'Islamic Golden Age Science', query: 'Islamic Golden Age Algebra Astronomy Science History' },
    { label: 'Ancient Greek & Roman Science', query: 'Ancient Greek Science Archimedes Aristotle Ptolemy' },
    { label: 'Manhattan Project & Atom', query: 'Manhattan Project Oppenheimer Atomic Age Nuclear History' },
    { label: 'History of Computing', query: 'History of Computing Alan Turing Babbage ENIAC' },
    { label: 'Victorian Naturalists', query: 'Victorian Science Naturalists Humboldt Expeditions' },
    { label: 'Renaissance Anatomy', query: 'Renaissance Science Da Vinci Vesalius Anatomy' },
    { label: 'History of Astronomy', query: 'History of Astronomy Telescopes Kepler Brahe' },
    { label: 'Paradigm Shifts (Kuhn)', query: 'History and Philosophy of Science Paradigm Shifts Kuhn' }
  ],
  'Archaeology Ancient': [
    { label: 'Ancient Egypt & Pyramids', query: 'Ancient Egypt Pyramids Pharaonic Archaeology Tombs' },
    { label: 'Roman Empire & Pompeii', query: 'Roman Archaeology Pompeii Colosseum Antiquity' },
    { label: 'Maya & Mesoamerica', query: 'Maya Archaeology Mesoamerica Aztec Teotihuacan' },
    { label: 'Bronze Age Civilizations', query: 'Bronze Age Minoans Mycenaeans Ancient Near East' },
    { label: 'Mesopotamia & Sumer', query: 'Mesopotamia Sumerian Babylon Cuneiform Archaeology' },
    { label: 'Maritime & Shipwrecks', query: 'Maritime Archaeology Shipwrecks Submerged Ruins' },
    { label: 'Silk Road Discoveries', query: 'Silk Road Archaeology Ancient Trade Routes Asia' },
    { label: 'Paleolithic Cave Art', query: 'Stone Age Paleolithic Cave Art Neanderthal Sites' },
    { label: 'LiDAR & Remote Sensing', query: 'LiDAR Archaeology Satellite Remote Sensing Discovery' },
    { label: 'Archaeogenetics & DNA', query: 'Archaeogenetics Ancient DNA Migration Civilizations' },
    { label: 'Ancient Greece & Aegean', query: 'Ancient Greece Archaeology Parthenon Knossos' },
    { label: 'Indus Valley Harappa', query: 'Indus Valley Harappa Mohenjo-daro Archaeology' },
    { label: 'Incas & Andes Civilizations', query: 'Inca Andes Machu Picchu Archaeology Tiwanaku' },
    { label: 'Viking Age & Runes', query: 'Viking Age Archaeology Norse Settlements Runes' },
    { label: 'Bioarchaeology & Mummies', query: 'Bioarchaeology Mummies Skeletal Analysis Antiquity' }
  ],
  'Math Logic': [
    { label: 'Pure Mathematics', query: 'Pure Mathematics Number Theory Algebra Geometry' },
    { label: 'Prime Numbers & Riemann', query: 'Number Theory Prime Numbers Riemann Hypothesis Math' },
    { label: 'Cryptography & Ciphers', query: 'Cryptography Ciphers Zero Knowledge Proofs Math' },
    { label: 'Topology & Manifolds', query: 'Topology Manifolds Poincaré Geometry Math' },
    { label: 'Probability & Bayes', query: 'Probability Statistics Bayesian Inference Math' },
    { label: 'Gödel & Mathematical Logic', query: 'Mathematical Logic Gödel Incompleteness Proof Theory' },
    { label: 'Game Theory & Strategy', query: 'Game Theory Nash Equilibrium Strategic Math' },
    { label: 'Chaos Theory & Fractals', query: 'Chaos Theory Mandelbrot Fractals Nonlinear Dynamics' },
    { label: 'Applied Mathematics', query: 'Applied Mathematics Fluid Dynamics Differential Equations' },
    { label: 'History of Mathematics', query: 'History of Mathematics Euler Gauss Newton Ramanujan' },
    { label: 'Puzzles & Recreational Math', query: 'Recreational Math Numberphile Puzzles Mathologer' },
    { label: 'Information Theory (Shannon)', query: 'Claude Shannon Information Theory Entropy Math' },
    { label: 'Graph Theory & Networks', query: 'Graph Theory Network Analysis Combinatorics' },
    { label: 'Linear Algebra & Tensors', query: 'Linear Algebra Matrices Vector Spaces Tensors' },
    { label: 'Quantum Information Math', query: 'Quantum Information Theory Quantum Math Linear Algebra' }
  ],
  'Agriculture Food': [
    { label: 'Regenerative Agriculture', query: 'Regenerative Agriculture Soil Health Carbon Farming' },
    { label: 'Food Science & Ferment', query: 'Food Science Fermentation Culinary Chemistry' },
    { label: 'Agtech & Precision Drones', query: 'Precision Agriculture Agtech Drones Satellite Farming' },
    { label: 'Vertical Farming & Hydro', query: 'Vertical Farming Hydroponics Controlled Environment Ag' },
    { label: 'Heirloom Seeds & Diversity', query: 'Heirloom Seeds Seed Saving Crop Diversity Botany' },
    { label: 'Sustainable Aquaculture', query: 'Sustainable Aquaculture Fish Farming Seaweed Ecology' },
    { label: 'Soil Microbiome & Compost', query: 'Soil Biology Compost Soil Health Agriculture' },
    { label: 'Cultivated Meat & Alt Protein', query: 'Cultivated Meat Alternative Protein Food Tech' },
    { label: 'Agroforestry & Food Forests', query: 'Agroforestry Food Forest Permaculture Systems' },
    { label: 'Water & Drip Irrigation', query: 'Agricultural Irrigation Drip Water Conservation Crops' },
    { label: 'Pollinators & Beekeeping', query: 'Pollinators Honeybees Beekeeping Agriculture Botany' },
    { label: 'Food Waste Reduction', query: 'Food Waste Circular Food Systems Sustainable Food' },
    { label: 'Crop Genetics & CRISPR', query: 'Crop Breeding GMO CRISPR Drought Tolerant Plants' },
    { label: 'Future Food Security', query: 'Future of Food Nutrition Security Sustainable Diets' },
    { label: 'Traditional Ecological Farming', query: 'Indigenous Agriculture Traditional Ecological Farming' }
  ],
  'Tech Robotics': [
    { label: 'Humanoid Robots', query: 'Humanoid Robotics Boston Dynamics Bipedal Robots' },
    { label: 'Autonomous Vehicles', query: 'Autonomous Vehicles Self-Driving Cars Waymo Tech' },
    { label: 'Drones & UAVs', query: 'Drones UAV Robotics Autonomous Flight Aerial' },
    { label: 'Industrial Automation', query: 'Industrial Robotics Factory Automation Tech' },
    { label: 'Surgical & Medical Robotics', query: 'Surgical Robotics Medical Devices Da Vinci Tech' },
    { label: 'Soft Robotics & Biomimicry', query: 'Soft Robotics Biomimicry Flexible Materials Actuators' },
    { label: 'Nanorobotics', query: 'Nanorobotics Microbots Targeted Delivery Tech' },
    { label: 'Swarm Robotics', query: 'Swarm Robotics Distributed Collective Intelligence' },
    { label: 'Computer Vision & Sensors', query: 'Robotic Sensors LiDAR Computer Vision Perception' },
    { label: 'Bionics & Cybernetics', query: 'Cybernetics Bionic Prosthetics Human Augmentation' },
    { label: 'Space Robotics & Mars Rovers', query: 'Space Robotics Mars Rovers Robotic Arms Canadarm' },
    { label: 'Agricultural Robotics', query: 'Agricultural Robotics Harvest Robots Weeding Automation' },
    { label: 'Deep Sea ROVs', query: 'Underwater Robotics Deep Sea ROV Exploration' },
    { label: 'Robotics Ethics & Safety', query: 'Robotics Ethics Laws of Robotics Automation Safety' },
    { label: 'ROS & Open Robotics', query: 'Robot Operating System ROS Open Robotics Tech' }
  ],
  'Wildlife Zoology': [
    { label: 'Animal Behavior & Ethology', query: 'Animal Behavior Ethology Jane Goodall Zoology' },
    { label: 'Big Cats & Apex Predators', query: 'Big Cats Lions Tigers Leopards Predators Wildlife' },
    { label: 'Primatology & Apes', query: 'Primatology Chimpanzees Gorillas Orangutans Jane Goodall' },
    { label: 'Elephants & Megafauna', query: 'Elephants Wildlife Conservation African Wildlife' },
    { label: 'Birds of Prey & Raptors', query: 'Raptors Birds of Prey Eagles Hawks Owls Zoology' },
    { label: 'Reptiles & Amphibians', query: 'Herpetology Reptiles Amphibians Snakes Frogs' },
    { label: 'Entomology & Arachnids', query: 'Entomology Arachnology Spiders Insects Biodiversity' },
    { label: 'Animal Communication', query: 'Animal Communication Bioacoustics Animal Vocalization' },
    { label: 'Bird & Animal Migration', query: 'Animal Migration Bird Migration Magnetic Navigation' },
    { label: 'Anti-Poaching & Rangers', query: 'Wildlife Conservation Anti Poaching Rangers Safari' },
    { label: 'Nocturnal Wildlife', query: 'Nocturnal Animals Bats Owls Night Wildlife Ecology' },
    { label: 'Deep Sea Zoology', query: 'Deep Sea Creatures Marine Zoology Abyssal Biology' },
    { label: 'Evolutionary Morphology', query: 'Evolutionary Zoology Adaptation Speciation Morphology' },
    { label: 'Endangered Species Recovery', query: 'Endangered Species Captive Breeding Rewilding' },
    { label: 'Urban Wildlife', query: 'Urban Wildlife Coyotes Raccoons City Animals Ecology' }
  ],
  'Chemistry Materials': [
    { label: 'Nanotechnology & Graphene', query: 'Materials Science Nanotechnology Graphene Metamaterials' },
    { label: 'Organic Chemistry', query: 'Organic Chemistry Chemical Synthesis Molecular Design' },
    { label: 'Battery Chemistry', query: 'Electrochemistry Battery Chemistry Lithium Solid State' },
    { label: 'Green Chemistry', query: 'Green Chemistry Sustainable Solvents Catalysis' },
    { label: 'Bioplastics & Polymers', query: 'Polymers Biodegradable Plastics Materials Chemistry' },
    { label: 'Superconductors', query: 'Superconductivity Room Temperature Superconductors Physics' },
    { label: 'Periodic Table Elements', query: 'Periodic Table Elements Chemistry Compounds' },
    { label: 'Biochemistry & Enzymes', query: 'Biochemistry Enzymes Proteins Metabolic Pathways' },
    { label: 'Catalysis & Reactions', query: 'Catalysis Chemical Reactions Catalysts Chemical Eng' },
    { label: 'Self-Healing Materials', query: 'Smart Materials Self-Healing Shape Memory Alloys' },
    { label: 'Quantum Chemistry', query: 'Quantum Chemistry Molecular Orbitals Computational Chemistry' },
    { label: 'Atmospheric Chemistry', query: 'Atmospheric Chemistry Ozone Aerosols Trace Gases' },
    { label: 'Crystallography', query: 'Crystallography X-Ray Diffraction Crystal Structure' },
    { label: 'Forensic Chemistry', query: 'Forensic Science Forensic Chemistry Mass Spectrometry' },
    { label: 'History of Chemistry', query: 'History of Chemistry Alchemy Elements Lavoisier Mendeleev' }
  ],
  'Philosophy Science': [
    { label: 'Scientific Realism & Method', query: 'Philosophy of Science Scientific Realism Epistemology' },
    { label: 'Epistemology & Knowledge', query: 'Epistemology Knowledge Truth Justified Belief Philosophy' },
    { label: 'Philosophy of Spacetime', query: 'Philosophy of Physics Time Space Spacetime Quantum' },
    { label: 'Philosophy of Biology', query: 'Philosophy of Biology Evolution Organisms Teleology' },
    { label: 'Consciousness & Physicalism', query: 'Philosophy of Mind Consciousness Qualia Dualism Physicalism' },
    { label: 'Tech Ethics & Bioethics', query: 'Ethics of Technology AI Ethics Bioethics Philosophy' },
    { label: 'Causality & Free Will', query: 'Causality Free Will Determinism Chaos Philosophy' },
    { label: 'Paradigm Shifts (Kuhn)', query: 'Thomas Kuhn Paradigms Incommensurability Science' },
    { label: 'Formal Logic & Fallacies', query: 'Formal Logic Deductive Inductive Reasoning Arguments' },
    { label: 'Philosophy of Mathematics', query: 'Philosophy of Mathematics Platonism Constructivism' },
    { label: 'Deep Ecology & Biosphere', query: 'Environmental Ethics Deep Ecology Biosphere Philosophy' },
    { label: 'Social Epistemology', query: 'Social Epistemology Peer Review Scientific Consensus' },
    { label: 'Reductionism & Emergence', query: 'Reductionism Emergence Complexity Complex Systems' },
    { label: 'Can Machines Think (Turing)', query: 'Can Machines Think Turing Test Chinese Room Philosophy' },
    { label: 'Philosophy of Time', query: 'Philosophy of Time Presentism Eternalism Arrow of Time' }
  ],
  'Wissen DE': [
    { label: 'Forschung aktuell (DLF)', query: 'Forschung aktuell Deutschlandfunk Wissen' },
    { label: 'SWR Wissen', query: 'SWR Wissen Wissenschaft Forschung Bildung' },
    { label: 'Terra X Natur & Erde', query: 'Terra X Natur Erde Tiere ZDF' },
    { label: 'WDR Quarks', query: 'WDR Quarks Science Wissenschaft Forschung' },
    { label: 'Sternengeschichten', query: 'Sternengeschichten Astronomie Universum Florian Freistetter' },
    { label: 'Hörsaal (DLF Nova)', query: 'Deutschlandfunk Nova Hörsaal Wissen Vortrag' },
    { label: 'Planet Wissen', query: 'Planet Wissen WDR SWR Natur Mensch Technik' },
    { label: 'Zeit Wissen', query: 'Zeit Wissen Medizin Gesundheit Wissenschaft' },
    { label: 'Spektrum der Wissenschaft', query: 'Spektrum der Wissenschaft Forschungsquadrant Podcast' },
    { label: 'Biologie & Natur (DE)', query: 'Biologie Evolution Tiere Natur Deutschlandfunk' },
    { label: 'Klimawandel & Zukunft (DE)', query: 'Klimawandel Energiewende Deutschlandfunk Klima' },
    { label: 'Welt der Physik (DE)', query: 'Welt der Physik Teilchenbeschleuniger Quanten' },
    { label: 'Archäologie & Antike (DE)', query: 'Archäologie Antike Geschichte Ausgrabungen DE' },
    { label: 'Technik & Zukunft (DE)', query: 'Zukunft Technologie Digitalisierung Wissenschaft DE' },
    { label: 'Psychologie & Hirnforschung', query: 'Psychologie Neurowissenschaft Gehirn Wissen DE' }
  ],
  'Sciences FR': [
    { label: 'La Terre au Carré (Inter)', query: 'La Terre au Carre France Inter Climat' },
    { label: 'CQFD Sciences (RTS)', query: 'CQFD Sciences Recherche Nature RTS' },
    { label: 'Sixième Science', query: 'Sixieme Science 20 Minutes Sciences Avenir' },
    { label: 'La Science CQFD (Culture)', query: 'La Science CQFD France Culture Recherche' },
    { label: 'Chaleur Humaine (Le Monde)', query: 'Chaleur Humaine Le Monde Climat Transition' },
    { label: 'Astronomie & Univers (FR)', query: 'Astronomie Espace Univers Sciences France' },
    { label: 'Océans & Biodiversité (FR)', query: 'Ecologie Oceans Biodiversite Mer Planete FR' },
    { label: 'Physique & Quantique (FR)', query: 'Physique Quantique CEA Recherche Sciences FR' },
    { label: 'Cerveau & Neurosciences (FR)', query: 'Neurosciences Cerveau Psychologie Sciences FR' },
    { label: 'Santé & Médecine (FR)', query: 'Sante Medecine Recherche Medicale France' },
    { label: 'Histoire des Sciences (FR)', query: 'Histoire des Sciences Decouvertes France Culture' },
    { label: 'Archéologie & Préhistoire', query: 'Archeologie Prehistoire Fouilles Histoire FR' },
    { label: 'IA & Nouvelles Tech (FR)', query: 'Intelligence Artificielle Tech Futur Sciences FR' },
    { label: 'Forêts & Botanique (FR)', query: 'Foret Botanique Arbres Nature France' },
    { label: 'Transition & Énergie (FR)', query: 'Transition Energetique Carbone Climat Solutions FR' }
  ],
  'Ciencia ES': [
    { label: 'Coffee Break Señal y Ruido', query: 'Coffee Break Señal y Ruido Ciencia Astrofísica' },
    { label: 'Materia Oscura & Física', query: 'Materia Oscura Ciencia Fisica Universo' },
    { label: 'Planeta Océano', query: 'Planeta Oceano Biologia Marina Mar Conservacion' },
    { label: 'A Hombros de Gigantes (RNE)', query: 'A hombros de gigantes RNE Ciencia Investigacion' },
    { label: 'Astronomía & Cosmos (ES)', query: 'Astronomia Cosmologia Espacio Universo ES' },
    { label: 'Biodiversidad & Fauna (ES)', query: 'Biodiversidad Naturaleza Vida Silvestre Ecologia ES' },
    { label: 'Genética & Células (ES)', query: 'Genetica Biologia Molecular Celulas Ciencia ES' },
    { label: 'Neurociencia & Mente (ES)', query: 'Neurociencia Cerebro Psicologia Investigacion ES' },
    { label: 'Historia de la Ciencia (ES)', query: 'Historia de la Ciencia Descubrimientos Cientificos ES' },
    { label: 'Atapuerca & Evolución (ES)', query: 'Arqueologia Atapuerca Paleontologia Evolucion Humana' },
    { label: 'Transición Ecológica (ES)', query: 'Transicion Ecologica Energia Renovable Clima ES' },
    { label: 'Paleontología & Fósiles (ES)', query: 'Paleontologia Dinosaurios Fosiles Tierra ES' },
    { label: 'IA & Tecnología (ES)', query: 'Inteligencia Artificial Robotica Futuro Ciencia ES' },
    { label: 'Salud & Biomedicina (ES)', query: 'Medicina Investigacion Biomedica Salud Evidencia ES' },
    { label: 'Química & Materiales (ES)', query: 'Quimica Materiales Nanotecnologia Divulgacion ES' }
  ]
};

function renderSubgenreChips(category, container = elements.modalSubgenreChips, onSelect = null) {
  if (!container) return;
  const subgenres = SUBGENRE_MAP[category];
  if (!subgenres || subgenres.length === 0) {
    container.innerHTML = '';
    container.classList.add('hidden');
    return;
  }

  container.classList.remove('hidden');
  container.innerHTML = `
    <span class="subgenre-label">Subgenres:</span>
    ${subgenres.map(sub => `
      <button type="button" class="subgenre-chip" data-query="${escapeHtml(sub.query)}" data-label="${escapeHtml(sub.label)}">
        ${escapeHtml(sub.label)}
      </button>
    `).join('')}
  `;

  container.querySelectorAll('.subgenre-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('.subgenre-chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const q = btn.dataset.query;
      if (typeof onSelect === 'function') {
        onSelect(q, btn.dataset.label);
      } else if (elements.podcastSearchQuery) {
        elements.podcastSearchQuery.value = q;
        searchPodcastDirectory(q);
      }
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 16 · Podcast Directory Search
// Queries iTunes Search API, renders results with lazy infinite scroll.
// searchPodcastDirectory — initiates search, sets up scroll listener.
function setDirectoryEnlarged(enlarged) {
  if (!elements.searchDirectoryResults) return;
  if (enlarged) {
    elements.searchDirectoryResults.classList.remove('dir-carousel-view');
    elements.searchDirectoryResults.classList.add('is-enlarged');
    if (elements.btnToggleEnlarge) {
      elements.btnToggleEnlarge.classList.add('active');
      const label = elements.btnToggleEnlarge.querySelector('.enlarge-label');
      if (label) label.textContent = '⤡ collapse to row';
    }
    if (elements.dirStickyCollapseBar) {
      elements.dirStickyCollapseBar.classList.remove('hidden');
    }
  } else {
    elements.searchDirectoryResults.classList.remove('is-enlarged');
    elements.searchDirectoryResults.classList.add('dir-carousel-view');
    if (elements.btnToggleEnlarge) {
      elements.btnToggleEnlarge.classList.remove('active');
      const label = elements.btnToggleEnlarge.querySelector('.enlarge-label');
      if (label) label.textContent = '⤢ enlarge (5 per row)';
    }
    if (elements.dirStickyCollapseBar) {
      elements.dirStickyCollapseBar.classList.add('hidden');
    }
  }
}

async function searchPodcastDirectory(query, targetContainer = null) {
  const q = query.trim();
  const container = targetContainer || elements.searchDirectoryResults;
  if (!container) return;
  if (!q) {
    container._dirSearch = null;
    container.innerHTML = '';
    return;
  }

  container._dirSearch = null;
  container.innerHTML = `
    <div style="padding: 0.75rem 0.25rem;">
      <div style="display: flex; align-items: center; gap: 0.5rem; color: var(--text-muted); font-size: 0.85rem; margin-bottom: 0.75rem;">
        <svg class="spinner" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-opacity="0.25"></circle><path d="M12 3a9 9 0 0 1 9 9" stroke-linecap="round"></path></svg>
        searching podcasts for "${escapeHtml(q)}"...
      </div>
      <div class="skeleton-card" style="margin-bottom: 0.5rem;"><div class="skeleton-art"></div><div class="skeleton-lines"><div class="skeleton-line" style="width: 40%;"></div><div class="skeleton-line" style="width: 70%;"></div></div></div>
      <div class="skeleton-card"><div class="skeleton-art"></div><div class="skeleton-lines"><div class="skeleton-line" style="width: 35%;"></div><div class="skeleton-line" style="width: 60%;"></div></div></div>
    </div>
  `;

  // Smoothly scroll results into view so they are never hidden offscreen
  if (container === elements.searchDirectoryResults && elements.addModal && !elements.addModal.classList.contains('hidden')) {
    const modalBody = elements.addModal.querySelector('.modal-body');
    if (modalBody) {
      modalBody.scrollTo({ top: container.offsetTop - 70, behavior: 'smooth' });
    }
  }

  try {
    const countryParam = (state.directoryCountry && state.directoryCountry !== 'all') ? `&country=${encodeURIComponent(state.directoryCountry)}` : '';
    let data = null;

    // 1. Try direct browser fetch to iTunes Search API first (0 Cloudflare requests!)
    try {
      const directUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=podcast${countryParam}&limit=50`;
      const directRes = await fetch(directUrl);
      if (directRes.ok) {
        data = await directRes.json();
      }
    } catch (_) {}

    // 2. Fallback to first-party API proxy only if direct browser fetch was blocked by an ad/privacy extension
    if (!data || !data.results) {
      try {
        const proxyRes = await fetch(`/api/search-directory?term=${encodeURIComponent(q)}${countryParam}&limit=50`);
        if (proxyRes.ok) {
          data = await proxyRes.json();
        }
      } catch (_) {}
    }

    const results = (data?.results || []).filter(item => Boolean(item.feedUrl));
    container.innerHTML = '';

    if (results.length === 0) {
      container.innerHTML = `
        <div style="padding: 1.5rem 1rem; text-align: center; color: var(--text-muted); background: rgba(0, 0, 0, 0.03); border: 1px solid var(--border-light); border-radius: var(--radius-sm);">
          <p style="font-weight: 500; color: var(--text-primary); margin-bottom: 0.25rem;">no podcasts found</p>
          <p style="font-size: 0.82rem;">no matching shows found for "${escapeHtml(q)}". try searching a broader term, or paste an rss feed url directly below.</p>
        </div>
      `;
      return;
    }

    if (elements.dirResultsTitle) {
      elements.dirResultsTitle.textContent = `podcasts (${results.length} found)`;
    }

    if (container === elements.searchDirectoryResults) {
      if (!container.classList.contains('is-enlarged')) {
        container.classList.add('dir-carousel-view');
      }
    }

    const listEl = document.createElement('div');
    listEl.className = 'dir-search-list';
    if (container !== elements.searchDirectoryResults) {
      listEl.style.display = 'flex';
      listEl.style.flexDirection = 'column';
      listEl.style.gap = '0.5rem';
    }
    container.appendChild(listEl);

    container._dirSearch = {
      results,
      renderedCount: 0,
      listEl
    };

    renderNextDirectoryBatch(container);

    if (!container._hasDirScroll) {
      container._hasDirScroll = true;
      container.addEventListener('scroll', () => {
        if (container.scrollTop + container.clientHeight >= container.scrollHeight - 70) {
          renderNextDirectoryBatch(container);
        }
      }, { passive: true });
    }

    if (!listEl._hasHorizontalScroll) {
      listEl._hasHorizontalScroll = true;
      listEl.addEventListener('scroll', () => {
        if (listEl.scrollLeft + listEl.clientWidth >= listEl.scrollWidth - 120) {
          renderNextDirectoryBatch(container);
        }
      }, { passive: true });
    }

    if (elements.addModalBody && !elements.addModalBody._hasDirInfiniteScroll) {
      elements.addModalBody._hasDirInfiniteScroll = true;
      elements.addModalBody.addEventListener('scroll', () => {
        if (container.classList.contains('is-enlarged')) {
          if (elements.addModalBody.scrollTop + elements.addModalBody.clientHeight >= elements.addModalBody.scrollHeight - 200) {
            renderNextDirectoryBatch(container);
          }
        }
      }, { passive: true });
    }
  } catch (e) {
    container.innerHTML = `<p style="color: #fca5a5; padding: 0.5rem;">Error searching directory: ${escapeHtml(e.message)}</p>`;
  }
}

function buildUnifiedSearchResultCard(item) {
  const isYt = Boolean(item.isYouTube || item.type === 'youtube' || item.type === 'youtube_music');
  const isMusic = item.type === 'youtube_music';
  const isPodcastShow = Boolean(item.feedUrl && !isYt);
  const guid = isYt ? (item.guid || `yt:${item.id}`) : (item.feedUrl || '');

  const titleText = item.title || item.collectionName || item.trackName || 'Untitled';
  const authorText = item.author || item.artistName || (isMusic ? 'YouTube Music' : 'YouTube');
  const artworkUrl = item.artwork || item.artworkUrl600 || item.artworkUrl100 || FALLBACK_ARTWORK;
  const durationText = item.duration || (item.trackCount ? (typeof t === 'function' ? t('discover.eps_short', { n: item.trackCount }) : `${item.trackCount} eps`) : '');
  const sourceLabel = isMusic ? 'YT Music' : (isYt ? 'YouTube' : 'Podcast');
  const pubDateText = item.pubDate || (isPodcastShow ? (typeof t === 'function' ? t('discover.show_label') : 'Show') : (isMusic ? 'Track' : 'Video'));

  const isSubbed = isPodcastShow ? (state.feeds && state.feeds.includes(item.feedUrl)) : false;
  const isCurrent = state.currentEpisode && (state.currentEpisode.guid === guid || (isYt && state.currentEpisode.videoId === item.id));
  const isPlaying = isCurrent && (state.playbackStatus === 'playing' || state.playbackStatus === 'loading');

  const card = document.createElement('div');
  card.className = `episode-card search-result-card ${isPlaying ? 'playing' : ''}`;
  card.dataset.guid = guid;
  if (item.feedUrl) card.dataset.feed = item.feedUrl;

  const epItem = isYt ? {
    guid,
    title: titleText,
    author: authorText,
    podcastTitle: authorText || sourceLabel,
    audioUrl: `https://www.youtube.com/watch?v=${item.id}`,
    artwork: artworkUrl,
    duration: durationText,
    isYouTube: true,
    videoId: item.id
  } : null;

  const isFav = isEpisodeFavorited(guid);
  const isQueued = isEpisodeQueued(guid);

  let playIconHtml = isPlaying ? CARD_ICONS.PAUSE : CARD_ICONS.PLAY;
  let playTitle = isPlaying ? 'Pause' : 'Play';

  const savedPos = state.playbackPositions && state.playbackPositions[guid];
  const curPos = isCurrent
    ? ((state.activeEngine === 'audio' ? elements.audio?.currentTime : (state.ytPlayer && state.ytPlayer.getCurrentTime ? state.ytPlayer.getCurrentTime() : 0)) || (savedPos ? savedPos.position : 0))
    : (savedPos ? savedPos.position : 0);
  const durSec = parseDurationSeconds(durationText) || 0;
  const progressPct = durSec > 0 ? Math.min(100, Math.max(1, Math.round((curPos / durSec) * 100))) : 0;
  const progressTrackHtml = (isCurrent || (savedPos && savedPos.position > 2))
    ? `<div class="ep-progress-track" title="Click or scrub to resume at any point"><div class="ep-progress-fill" style="width: ${progressPct}%"></div></div>`
    : '';
  const resumeTimeStr = (curPos > 2 && !(savedPos && (savedPos.completed === 1 || savedPos.completed === true))) ? (typeof t === 'function' ? t('ui.resumes_at', { time: formatTime(curPos) }) : `resumes at ${formatTime(curPos)}`) : '';

  const favBtnHtml = `
    <button type="button" class="ep-more-item btn-fav-ep ${isFav ? 'is-favorited' : ''}" role="menuitem" title="${isFav ? 'Remove from favorites' : 'Add to favorites'}">
      <span class="ep-more-item-icon">${isFav ? CARD_ICONS.HEART_FILLED : CARD_ICONS.HEART}</span>
      <span class="ep-more-item-label">${isFav ? 'Favorited' : 'Favorite'}</span>
    </button>
  `;

  const shareBtnHtml = `
    <button type="button" class="ep-more-item btn-share-ep" role="menuitem">
      <span class="ep-more-item-icon">${CARD_ICONS.SHARE}</span>
      <span class="ep-more-item-label">${typeof t === 'function' ? t('card.share') : 'Share'}</span>
    </button>
  `;

  const followBtnHtml = isPodcastShow ? `
    <button type="button" class="ep-more-item btn-sub-dir ${isSubbed ? 'subscribed' : ''}" role="menuitem">
      <span class="ep-more-item-icon">${CARD_ICONS.PODCAST}</span>
      <span class="ep-more-item-label">${isSubbed ? (typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe') : (typeof t === 'function' ? t('card.subscribe') : 'Subscribe')}</span>
    </button>
  ` : '';

  card.innerHTML = `
    <div class="episode-card-top">
      <img class="episode-artwork" src="${escapeHtml(artworkUrl)}" alt="" loading="lazy" decoding="async" width="76" height="76" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
      <div class="episode-header-info">
        <div class="episode-podcast-name">${escapeHtml(sourceLabel)}${authorText ? ` • ${escapeHtml(authorText)}` : ''}</div>
        <div class="episode-title">${escapeHtml(titleText)}</div>
      </div>
    </div>
    ${progressTrackHtml}
    <div class="episode-footer">
      <div class="episode-meta">
        <span class="date-line">${escapeHtml(pubDateText)}</span>
        ${durationText ? `<span class="meta-sep">•</span><span class="episode-duration">${escapeHtml(durationText)}</span>` : ''}
        ${resumeTimeStr ? `<span class="ep-resume-time" title="Click to resume playback">• ${resumeTimeStr}</span>` : ''}
      </div>
      <div class="episode-footer-row">
        <div class="episode-card-actions">
          <div class="ep-more-menu-wrap">
            <button type="button" class="btn-more-ep" title="More options" aria-label="More options" aria-haspopup="true" aria-expanded="false">
              ${CARD_ICONS.MORE}
            </button>
            <div class="ep-more-dropdown hidden" role="menu">
              ${favBtnHtml}
              ${shareBtnHtml}
              ${followBtnHtml}
            </div>
          </div>
          <button type="button" class="btn-queue-ep ${isQueued ? 'is-queued' : ''}" title="${isQueued ? 'Remove from queue' : 'Add to Up Next'}">
            ${isQueued ? CARD_ICONS.QUEUE_ADDED : CARD_ICONS.QUEUE}
          </button>
          <button type="button" class="btn-mark-played ${isSubbed ? 'is-completed' : ''}" title="${isPodcastShow ? (isSubbed ? 'Followed' : 'Follow show') : 'Save to library'}">
            ${isSubbed ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK}
          </button>
        </div>
        <button type="button" class="btn-play-ep" title="${playTitle}">
          ${playIconHtml}
        </button>
      </div>
    </div>
  `;

  // 1. More menu toggle & dropdown item handlers
  const moreBtn = card.querySelector('.btn-more-ep');
  const moreDropdown = card.querySelector('.ep-more-dropdown');
  if (moreBtn && moreDropdown) {
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !moreDropdown.classList.contains('hidden');
      if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus(moreDropdown);
      if (isOpen) {
        moreDropdown.classList.add('hidden');
        moreBtn.setAttribute('aria-expanded', 'false');
      } else {
        moreDropdown.classList.remove('hidden');
        moreBtn.setAttribute('aria-expanded', 'true');
      }
    });
  }

  const favMenuBtn = card.querySelector('.ep-more-dropdown .btn-fav-ep');
  if (favMenuBtn) {
    favMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus();
      if (epItem && typeof toggleFavoriteEpisode === 'function') {
        toggleFavoriteEpisode(epItem);
        const favNow = isEpisodeFavorited(guid);
        favMenuBtn.classList.toggle('is-favorited', favNow);
        const iconEl = favMenuBtn.querySelector('.ep-more-item-icon');
        const labelEl = favMenuBtn.querySelector('.ep-more-item-label');
        if (iconEl) iconEl.innerHTML = favNow ? CARD_ICONS.HEART_FILLED : CARD_ICONS.HEART;
        if (labelEl) labelEl.textContent = favNow ? 'Favorited' : 'Favorite';
      } else if (isPodcastShow) {
        showToast(typeof t === 'function' ? t('toast.explore_to_fav', { title: titleText }) : `Open "${titleText}" to favorite episodes`);
      }
    });
  }

  const shareMenuBtn = card.querySelector('.ep-more-dropdown .btn-share-ep');
  if (shareMenuBtn) {
    shareMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus();
      if (epItem && typeof shareEpisode === 'function') {
        shareEpisode(epItem);
      } else if (typeof shareEpisode === 'function') {
        shareEpisode({ title: titleText, podcastTitle: authorText || titleText, link: item.feedUrl || window.location.href });
      }
    });
  }

  const subMenuBtn = card.querySelector('.ep-more-dropdown .btn-sub-dir');
  if (subMenuBtn && isPodcastShow) {
    subMenuBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus();
      if (state.feeds.includes(item.feedUrl)) {
        promptRemoveFeed(item.feedUrl);
      } else {
        await addFeed(item.feedUrl, titleText, artworkUrl);
        subMenuBtn.classList.add('subscribed');
        const labelEl = subMenuBtn.querySelector('.ep-more-item-label');
        if (labelEl) labelEl.textContent = typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe';
        const markBtnEl = card.querySelector('.btn-mark-played');
        if (markBtnEl) {
          markBtnEl.innerHTML = CARD_ICONS.CHECK_FILLED;
          markBtnEl.classList.add('is-completed');
        }
        showToast(typeof t === 'function' ? t('toast.followed', { title: titleText }) : `Subscribed to ${titleText}!`);
      }
    });
  }

  // 2. Play button action
  const playBtn = card.querySelector('.btn-play-ep');
  if (playBtn) {
    playBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isYt && epItem) {
        toggleEpisodePlayback(epItem);
        const nowPlaying = state.currentEpisode?.guid === guid && (state.playbackStatus === 'playing' || state.playbackStatus === 'loading');
        playBtn.innerHTML = nowPlaying ? CARD_ICONS.PAUSE : CARD_ICONS.PLAY;
      } else if (isPodcastShow) {
        if (!state.feedMetadata[item.feedUrl]) {
          state.feedMetadata[item.feedUrl] = {
            title: titleText,
            author: authorText,
            artwork: artworkUrl
          };
        }
        openFeedDetail(item.feedUrl);
      }
    });
  }

  // 3. Queue button action
  const queueBtn = card.querySelector('.btn-queue-ep');
  if (queueBtn) {
    queueBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isYt && epItem) {
        if (isEpisodeQueued(guid)) {
          removeFromQueue(guid);
          queueBtn.innerHTML = CARD_ICONS.QUEUE;
          queueBtn.classList.remove('is-queued');
          showToast(typeof t === 'function' ? t('toast.removed_queue') : 'Removed from Up Next');
        } else {
          toggleEpisodeQueue(epItem);
          queueBtn.innerHTML = CARD_ICONS.QUEUE_ADDED;
          queueBtn.classList.add('is-queued');
          showToast(typeof t === 'function' ? t('toast.added_queue') : 'Added to Up Next queue');
        }
      } else if (isPodcastShow) {
        showToast(typeof t === 'function' ? t('toast.explore_to_queue', { title: titleText }) : `Explore "${titleText}" to queue episodes`);
      }
    });
  }

  // 4. Mark played / Follow button
  const markBtn = card.querySelector('.btn-mark-played');
  if (markBtn) {
    markBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (isPodcastShow) {
        if (state.feeds.includes(item.feedUrl)) {
          promptRemoveFeed(item.feedUrl);
          markBtn.innerHTML = CARD_ICONS.CHECK;
          markBtn.classList.remove('is-completed');
        } else {
          await addFeed(item.feedUrl, titleText, artworkUrl);
          markBtn.innerHTML = CARD_ICONS.CHECK_FILLED;
          markBtn.classList.add('is-completed');
          showToast(typeof t === 'function' ? t('toast.followed', { title: titleText }) : `Subscribed to ${titleText}!`);
        }
      } else if (isYt && epItem) {
        toggleFavoriteEpisode(epItem);
        const favNow = isEpisodeFavorited(guid);
        markBtn.innerHTML = favNow ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK;
        markBtn.classList.toggle('is-completed', favNow);
      }
    });
  }

  // 5. Card click
  card.addEventListener('click', (e) => {
    if (e.target.closest('.episode-card-actions') || e.target.closest('.btn-play-ep')) return;
    if (isPodcastShow) {
      if (!state.feedMetadata[item.feedUrl]) {
        state.feedMetadata[item.feedUrl] = {
          title: titleText,
          author: authorText,
          artwork: artworkUrl
        };
      }
      openFeedDetail(item.feedUrl);
    } else if (isYt && epItem) {
      toggleEpisodePlayback(epItem);
    }
  });

  const resumeBadge = card.querySelector('.ep-resume-time');
  if (resumeBadge && isYt && epItem) {
    resumeBadge.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleEpisodePlayback(epItem);
    });
  }

  return card;
}

const _unifiedSearchCache = new Map();
const UNIFIED_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

async function executeUnifiedSearch(query, source = 'all', targetContainer = null) {
  const q = (query || '').trim();
  const container = targetContainer || document.getElementById('empty-quick-results');
  if (!container) return;

  if (!q) {
    container.innerHTML = '';
    return;
  }

  // Scoped at function level so it is universally available across cache, fetch, and render paths
  const userHasPro = Boolean((typeof isUserListenerPro === 'function' && isUserListenerPro()) || (state && state.isListenerPro));

  // Video sources do not exist for non-Pro viewers: a stale/forced source silently becomes 'all'
  if (!userHasPro && (source === 'youtube' || source === 'music')) source = 'all';

  // Audiobooks reuse the podcast directory, biased toward audiobook titles
  const podcastTerm = source === 'audiobooks' ? `${q} audiobook` : q;
  const searchesDirectory = source === 'all' || source === 'podcasts' || source === 'audiobooks';

  const countryKey = (state.directoryCountry && state.directoryCountry !== 'all') ? state.directoryCountry : 'all';
  const cacheKey = `${q.toLowerCase()}::${source}::${countryKey}`;
  const cachedEntry = _unifiedSearchCache.get(cacheKey);

  if (!cachedEntry || (Date.now() - cachedEntry.ts >= UNIFIED_SEARCH_CACHE_TTL_MS)) {
    container.innerHTML = `
      <div style="padding: 0.75rem 0.25rem; width: 100%;">
        <div style="display: flex; align-items: center; gap: 0.5rem; color: var(--text-muted); font-size: 0.85rem; margin-bottom: 0.85rem;">
          <svg class="spinner" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-opacity="0.25"></circle><path d="M12 3a9 9 0 0 1 9 9" stroke-linecap="round"></path></svg>
          <span>searching ${escapeHtml(source === 'all' ? (userHasPro ? 'podcasts, youtube & music' : 'podcasts & audiobooks') : source)} for "${escapeHtml(q)}"...</span>
        </div>
        <div class="discover-narrative-grid">
          <div class="skeleton-card"><div class="skeleton-art"></div><div class="skeleton-lines"><div class="skeleton-line" style="width: 40%;"></div><div class="skeleton-line" style="width: 75%;"></div></div></div>
          <div class="skeleton-card"><div class="skeleton-art"></div><div class="skeleton-lines"><div class="skeleton-line" style="width: 35%;"></div><div class="skeleton-line" style="width: 60%;"></div></div></div>
        </div>
      </div>
    `;
  }

  try {
    let podcastResults = [];
    let ytResults = [];

    if (cachedEntry && (Date.now() - cachedEntry.ts < UNIFIED_SEARCH_CACHE_TTL_MS)) {
      podcastResults = cachedEntry.podcastResults;
      ytResults = cachedEntry.ytResults;
    } else {
      const fetchPromises = [];

      // 1. Podcast Directory search (all / podcasts / audiobooks - 100% free for guests & subscribers)
      if (searchesDirectory) {
        const countryParam = (state.directoryCountry && state.directoryCountry !== 'all') ? `&country=${encodeURIComponent(state.directoryCountry)}` : '';
        const podcastLimit = source === 'all' ? 12 : 30;

        const fetchPodcasts = async () => {
          let pData = null;
          try {
            const directRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(podcastTerm)}&entity=podcast${countryParam}&limit=${podcastLimit}`);
            if (directRes.ok) pData = await directRes.json();
          } catch (_) {}

          if (!pData || !pData.results) {
            try {
              const proxyRes = await fetch(`/api/search-directory?term=${encodeURIComponent(podcastTerm)}${countryParam}&limit=${podcastLimit}`);
              if (proxyRes.ok) pData = await proxyRes.json();
            } catch (_) {}
          }
          return (pData?.results || []).filter(item => Boolean(item.feedUrl)).map(item => ({
            ...item,
            type: 'podcast',
            isPodcast: true
          }));
        };
        fetchPromises.push(fetchPodcasts());
      } else {
        fetchPromises.push(Promise.resolve([]));
      }

      // 2. YouTube / YouTube Music search (gated to Listener Pro; guests/free accounts search podcasts unhindered)
      if (source === 'all' || source === 'youtube' || source === 'music') {
        if (!userHasPro && (source === 'youtube' || source === 'music')) {
          // Explicit YouTube tab selected by guest/free user -> resolve empty, preview banner rendered below
          fetchPromises.push(Promise.resolve([]));
        } else if (!userHasPro && source === 'all') {
          // 'all' search on guest/free account -> omit YouTube results, search podcasts normally
          fetchPromises.push(Promise.resolve([]));
        } else {
          const ytType = source === 'music' ? 'music' : (source === 'youtube' ? 'video' : 'all');
          const ytLimit = source === 'all' ? 14 : 30;

          const fetchYt = async () => {
            try {
              const headers = {};
              if (state && state.sessionToken) {
                headers['X-Session-Token'] = state.sessionToken;
              }
              const res = await fetch(`/api/search-youtube?q=${encodeURIComponent(q)}&type=${ytType}&limit=${ytLimit}`, { headers });
              if (res.ok) {
                const data = await res.json();
                return data.results || [];
              }
            } catch (_) {}
            return [];
          };
          fetchPromises.push(fetchYt());
        }
      } else {
        fetchPromises.push(Promise.resolve([]));
      }

      [podcastResults, ytResults] = await Promise.all(fetchPromises);

      if (_unifiedSearchCache.size > 40) {
        const oldestKey = _unifiedSearchCache.keys().next().value;
        if (oldestKey) _unifiedSearchCache.delete(oldestKey);
      }
      _unifiedSearchCache.set(cacheKey, {
        ts: Date.now(),
        podcastResults,
        ytResults
      });
    }

    container.innerHTML = '';

    const totalResults = (podcastResults?.length || 0) + (ytResults?.length || 0);
    if (totalResults === 0) {
      container.innerHTML = `
        <div style="padding: 1.5rem 1rem; text-align: center; color: var(--text-muted); background: rgba(0, 0, 0, 0.03); border: 1px solid var(--border-light); border-radius: var(--radius-sm); width: 100%;">
          <p style="font-weight: 500; color: var(--text-primary); margin-bottom: 0.25rem;">no results found</p>
          <p style="font-size: 0.82rem;">no matches found for "${escapeHtml(q)}" in ${escapeHtml(source)}. try a broader keyword or paste a direct RSS link.</p>
        </div>
      `;
      return;
    }

    const headerEl = document.createElement('div');
    headerEl.className = 'discover-section-header';
    headerEl.style.width = '100%';
    headerEl.style.marginTop = '0.5rem';
    headerEl.style.marginBottom = '0.75rem';
    const sourcePillMap = {
      all: typeof t === 'function' ? t('discover.cat_all') : 'All',
      podcasts: typeof t === 'function' ? t('discover.cat_podcasts') : 'Podcasts',
      audiobooks: typeof t === 'function' ? t('discover.cat_audiobooks') : 'Audiobooks',
      youtube: typeof t === 'function' ? t('discover.cat_youtube') : 'YouTube',
      music: typeof t === 'function' ? t('discover.cat_ytmusic') : 'YT Music'
    };
    const sourcePillLabel = sourcePillMap[source] || source.toUpperCase();
    headerEl.innerHTML = `
      <div class="discover-section-title-wrap">
        <h3 class="discover-section-title" style="font-size: 1.05rem;">${typeof t === 'function' ? t('discover.search_results', { n: totalResults }) : `Search Results (${totalResults})`}</h3>
        <span class="discover-section-pill">${escapeHtml(sourcePillLabel)}</span>
      </div>
    `;
    container.appendChild(headerEl);

    const gridEl = document.createElement('div');
    gridEl.className = 'discover-narrative-grid unified-search-results-grid';
    container.appendChild(gridEl);

    const combined = [];
    if (source === 'all') {
      const maxLen = Math.max(podcastResults.length, ytResults.length);
      for (let i = 0; i < maxLen; i++) {
        if (i < podcastResults.length) combined.push(podcastResults[i]);
        if (i < ytResults.length) combined.push(ytResults[i]);
      }
    } else if (source === 'podcasts' || source === 'audiobooks') {
      combined.push(...podcastResults);
    } else {
      combined.push(...ytResults);
    }

    combined.forEach(item => {
      const card = buildUnifiedSearchResultCard(item);
      gridEl.appendChild(card);
    });

  } catch (err) {
    container.innerHTML = `<p style="color: #fca5a5; padding: 0.5rem;">Error searching: ${escapeHtml(err.message)}</p>`;
  }
}

if (typeof window !== 'undefined') {
  window.buildUnifiedSearchResultCard = buildUnifiedSearchResultCard;
  window.executeUnifiedSearch = executeUnifiedSearch;
}

function renderNextDirectoryBatch(container) {
  const s = container._dirSearch;
  if (!s || s.renderedCount >= s.results.length) return;

  const nextBatch = s.results.slice(s.renderedCount, s.renderedCount + DIR_PAGE_SIZE);
  s.renderedCount += nextBatch.length;

  nextBatch.forEach(item => {
    const isSubbed = state.feeds.includes(item.feedUrl);
    const artwork = item.artworkUrl600 || item.artworkUrl100 || FALLBACK_ARTWORK;
    const title = item.collectionName || item.trackName || 'Untitled Podcast';
    const author = item.artistName || '';
    const genre = item.primaryGenreName ? ` • ${item.primaryGenreName}` : '';
    const epCount = item.trackCount
      ? (typeof t === 'function' ? t('feed.episodes_count', { n: item.trackCount }) : `${item.trackCount} episodes`)
      : 'Podcast';

    // Look up pre-loaded episodes if available in state
    const allForFeed = (state.allEpisodes || []).filter(e => e.feedUrl === item.feedUrl);
    const recentWidgetHtml = typeof buildRecentEpisodesWidget === 'function' ? buildRecentEpisodesWidget(allForFeed, item.feedUrl) : '';

    const card = document.createElement('div');
    card.className = 'feed-card directory-result-card';
    card.dataset.feed = item.feedUrl;
    card.dataset.title = title;

    card.innerHTML = `
      <div class="feed-header">
        <img class="feed-art" src="${escapeHtml(artwork)}" alt="" width="64" height="64" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
        <div class="feed-info">
          <h4>${escapeHtml(title)}</h4>
          <p>${escapeHtml(epCount)}${escapeHtml(genre)}</p>
        </div>
        <div class="feed-header-actions">
          <div class="ep-more-menu-wrap">
            <button type="button" class="btn-more-ep" title="More options" aria-label="More options" aria-expanded="false">
              ${CARD_ICONS.MORE}
            </button>
            <div class="ep-more-dropdown hidden" role="menu">
              <button type="button" class="ep-more-item btn-feed-share" role="menuitem">
                <span class="ep-more-item-icon">${CARD_ICONS.SHARE}</span>
                <span class="ep-more-item-label">${typeof t === 'function' ? t('card.share_podcast') : 'Share podcast'}</span>
              </button>
            </div>
          </div>
          <button type="button" class="btn ${isSubbed ? 'btn-secondary is-subbed' : 'btn-primary'} btn-sm btn-sub-dir btn-discover-follow ${isSubbed ? 'subscribed' : ''}" data-feed="${escapeHtml(item.feedUrl)}" data-title="${escapeHtml(title)}">
            ${isSubbed ? `<span class="sub-label-default">${typeof t === 'function' ? t('card.subscribed') : 'Subscribed'}</span><span class="sub-label-hover">${typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe'}</span>` : `+ ${typeof t === 'function' ? t('card.subscribe') : 'Subscribe'}`}
          </button>
        </div>
      </div>
      ${recentWidgetHtml}
    `;

    // Clicking anywhere opens feed detail (unless clicking actions/episodes)
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-sub-dir') || e.target.closest('.btn-feed-share') || e.target.closest('.ep-more-menu-wrap') || e.target.closest('.recent-ep-row')) return;
      if (!state.feedMetadata[item.feedUrl]) {
        state.feedMetadata[item.feedUrl] = {
          title,
          author,
          artwork
        };
      }
      openFeedDetail(item.feedUrl);
    });

    const moreBtn = card.querySelector('.btn-more-ep');
    const moreDropdown = card.querySelector('.ep-more-dropdown');
    if (moreBtn && moreDropdown) {
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = !moreDropdown.classList.contains('hidden');
        if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus(moreDropdown);
        if (isOpen) {
          moreDropdown.classList.add('hidden');
          moreBtn.setAttribute('aria-expanded', 'false');
          card.classList.remove('menu-open');
        } else {
          moreDropdown.classList.remove('hidden');
          moreBtn.setAttribute('aria-expanded', 'true');
          card.classList.add('menu-open');
        }
      });
    }

    // Share button handler
    const shareBtn = card.querySelector('.btn-feed-share');
    if (shareBtn) {
      shareBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus();
        if (typeof shareFeed === 'function') {
          shareFeed(item.feedUrl, title);
        }
      });
    }

    // Follow / subscribe button handler
    const subBtn = card.querySelector('.btn-sub-dir');
    if (subBtn) {
      subBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (state.feeds.includes(item.feedUrl)) {
          if (typeof promptRemoveFeed === 'function') promptRemoveFeed(item.feedUrl);
          return;
        }
        subBtn.textContent = typeof t === 'function' ? t('discover.adding') : 'adding...';
        subBtn.disabled = true;
        await addFeed(item.feedUrl, title, artwork);
        subBtn.disabled = false;
        subBtn.classList.remove('btn-primary');
        subBtn.classList.add('btn-secondary', 'is-subbed', 'subscribed');
        subBtn.innerHTML = `<span class="sub-label-default">${typeof t === 'function' ? t('card.subscribed') : 'Subscribed'}</span><span class="sub-label-hover">${typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe'}</span>`;
      });
    }

    // Playable recent episode rows wiring
    card.querySelectorAll('.recent-ep-row').forEach(row => {
      const guid = row.dataset.guid;
      if (!guid) return;
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        const ep = (state.allEpisodes || []).find(item => item.guid === guid);
        if (ep) {
          if (typeof toggleEpisodePlayback === 'function') {
            toggleEpisodePlayback(ep);
          } else if (typeof playEpisode === 'function') {
            playEpisode(ep);
          }
        }
      });
    });

    s.listEl.appendChild(card);
  });

  // Trigger the background lazy loader to fetch episodes for newly rendered directory cards
  if (typeof loadCuratedFeedEpisodes === 'function') {
    loadCuratedFeedEpisodes(container);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 17 · Continue Shelf
// Horizontal shelf showing in-progress episodes above the timeline.
// getContinueRowCapacity — responsive slot count based on viewport width.
// renderContinueShelf — sorts by lastListenedAt, pins current episode first.
// ─────────────────────────────────────────────────────────────────────────

let _continueGridCols = 0;
let _continueResizeObserver = null;

function getContinueRowCapacity() {
  const grid = elements.continueGrid;
  if (grid && typeof getComputedStyle === 'function') {
    const colsStr = getComputedStyle(grid).gridTemplateColumns;
    if (colsStr && colsStr !== 'none') {
      const tracks = colsStr.trim().split(/\s+/).filter(Boolean);
      if (tracks.length > 0) return Math.max(1, tracks.length);
    }
    const gridW = grid.clientWidth;
    if (gridW > 0) {
      return gridW <= 768 ? 2 : Math.max(1, Math.floor((gridW + 16) / 316));
    }
  }
  const w = window.innerWidth;
  if (w <= 768) return 2;
  return Math.max(1, Math.floor((w - 48 + 16) / 316));
}

function ensureContinueShelfResizeObserver() {
  if (_continueResizeObserver || typeof window === 'undefined') return;
  const checkResize = () => {
    if (!state.continueCollapsed || !elements.continueShelf || elements.continueShelf.classList.contains('hidden')) return;
    const nextCols = getContinueRowCapacity();
    if (nextCols !== _continueGridCols) {
      renderContinueShelf();
    }
  };
  if (typeof ResizeObserver !== 'undefined' && elements.continueGrid) {
    _continueResizeObserver = new ResizeObserver(checkResize);
    _continueResizeObserver.observe(elements.continueGrid);
  } else {
    _continueResizeObserver = true;
  }
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(checkResize, 150);
  }, { passive: true });
}

function renderContinueShelf() {
  if (!elements.continueShelf || !elements.continueGrid) return;

  const currentGuid = state.currentEpisode ? state.currentEpisode.guid : null;

  let inProgressEps = state.allEpisodes.filter(ep => {
    const pos = state.playbackPositions[ep.guid];
    const isCurrent = currentGuid && ep.guid === currentGuid;
    return (!pos || !pos.completed) && (isCurrent || (pos && pos.position > 2));
  });

  inProgressEps.sort((a, b) => {
    const posA = state.playbackPositions[a.guid];
    const posB = state.playbackPositions[b.guid];
    const timeA = (posA && posA.lastListenedAt) || (a.timestamp ? a.timestamp / 1000 : 0);
    const timeB = (posB && posB.lastListenedAt) || (b.timestamp ? b.timestamp / 1000 : 0);
    return timeB - timeA;
  });

  if (currentGuid) {
    const curIdx = inProgressEps.findIndex(e => e.guid === currentGuid);
    if (curIdx > 0) {
      const cur = inProgressEps.splice(curIdx, 1)[0];
      inProgressEps.unshift(cur);
    }
  }

  if (elements.continueCount) {
    elements.continueCount.textContent = inProgressEps.length;
  }

  if (inProgressEps.length === 0 || state.filterMode === 'played') {
    elements.continueShelf.classList.add('hidden');
    return;
  }

  const prevScroll = window.scrollY;
  const prevGridHeight = elements.continueGrid.clientHeight;
  if (prevGridHeight > 0) elements.continueGrid.style.minHeight = `${prevGridHeight}px`;

  elements.continueShelf.classList.remove('hidden');
  ensureContinueShelfResizeObserver();

  const capacity = getContinueRowCapacity();
  _continueGridCols = capacity;

  if (elements.btnToggleContinue && elements.continueToggleLabel) {
    if (inProgressEps.length <= capacity) {
      elements.btnToggleContinue.style.display = 'none';
      elements.continueShelf.classList.remove('is-expanded');
    } else {
      elements.btnToggleContinue.style.display = 'inline-flex';
      if (state.continueCollapsed) {
        elements.continueToggleLabel.textContent = typeof t === 'function' ? t('ui.show_all', { count: inProgressEps.length }) : `Show all (${inProgressEps.length})`;
        elements.continueShelf.classList.remove('is-expanded');
      } else {
        elements.continueToggleLabel.textContent = typeof t === 'function' ? t('ui.show_less') : 'Show less';
        elements.continueShelf.classList.add('is-expanded');
      }
    }
  }
  const visibleEps = state.continueCollapsed ? inProgressEps.slice(0, capacity) : inProgressEps;
  const continueContext = {
    type: 'continue',
    id: 'continue',
    title: 'Continue Listening',
    items: inProgressEps
  };
  if (typeof reconcileKeyedContainer === 'function' && typeof patchEpisodeCard === 'function') {
    reconcileKeyedContainer(
      elements.continueGrid,
      visibleEps,
      ep => ep.guid,
      (ep, idx) => createEpisodeCard(ep, continueContext, idx),
      (card, ep, idx) => patchEpisodeCard(card, ep, continueContext, idx)
    );
  } else {
    elements.continueGrid.innerHTML = '';
    visibleEps.forEach((ep, idx) => {
      elements.continueGrid.appendChild(createEpisodeCard(ep, continueContext, idx));
    });
  }

  requestAnimationFrame(() => {
    elements.continueGrid.style.minHeight = '';
    if (window.scrollY !== prevScroll) {
      window.scrollTo({ top: prevScroll, behavior: 'instant' });
    }
  });
}

function updateCardPlaybackProgress(episodeGuid, positionSeconds, durationSeconds) {
  if (!episodeGuid) return;
  const cards = document.querySelectorAll(`.episode-card[data-guid="${CSS.escape(episodeGuid)}"]`);
  if (!cards || !cards.length) return;

  const rawDur = durationSeconds || (state.currentEpisode && state.currentEpisode.guid === episodeGuid ? (elements.audio?.duration || (state.currentEpisode.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0)) : 0);
  const dur = (rawDur && isFinite(rawDur) && rawDur > 0) ? rawDur : 0;
  const pct = dur > 0 ? Math.min(100, Math.max(1, Math.round((positionSeconds / dur) * 100))) : 5;

  cards.forEach(card => {
    let fill = card.querySelector('.ep-progress-fill');
    if (!fill) {
      const footer = card.querySelector('.episode-footer');
      if (footer) {
        const track = document.createElement('div');
        track.className = 'ep-progress-track';
        track.title = 'Click or scrub to resume at any point';
        track.innerHTML = `<div class="ep-progress-fill" style="width: ${pct}%"></div>`;
        card.insertBefore(track, footer);
        if (typeof setupProgressTrackInteractivity === 'function') {
          setupProgressTrackInteractivity(track, card, state.currentEpisode);
        }
      }
    } else {
      fill.style.width = `${pct}%`;
    }
  });
}

function setDirectoryCountry(code) {
  state.directoryCountry = code || 'all';
  document.querySelectorAll('.region-chip').forEach(c => {
    c.classList.toggle('active', c.dataset.region === state.directoryCountry);
  });
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 29b · Local AI Taste Profiler & Narrated Discover
// ─────────────────────────────────────────────────────────────────────────

const CURATED_DE_TEXT = {
  'Classic literature read aloud, serialized fiction, short stories, and true tales.': 'Klassische Literatur vorgelesen, Fortsetzungsromane, Kurzgeschichten und wahre Erzählungen.',
  'Public-domain classics, read by volunteers': 'Gemeinfreie Klassiker, gelesen von Freiwilligen',
  'The complete Conan Doyle canon, read aloud': 'Der vollständige Sherlock-Holmes-Kanon, vorgelesen',
  'A full novel, chapter by chapter': 'Ein ganzer Roman, Kapitel für Kapitel',
  'Classic short stories, narrated': 'Klassische Kurzgeschichten, vorgelesen',
  'Timeless poems, read aloud': 'Zeitlose Gedichte, vorgelesen',
  'Planetary science, cosmic mysteries, cutting-edge research, and ecology.': 'Planetenforschung, kosmische Rätsel, Spitzenforschung und Ökologie.',
  'Explore cosmic wonders with NASA scientists': 'Kosmische Wunder mit NASA-Wissenschaftlern entdecken',
  'Investigative curiosity and scientific wonder': 'Investigative Neugier und wissenschaftliches Staunen',
  'World-class climate reporting from the BBC': 'Erstklassige Klimaberichterstattung der BBC',
  'Fads, trends, and what the science really says': 'Mythen, Trends und was die Wissenschaft wirklich sagt',
  'Frontier physics, mathematics, and cosmology': 'Moderne Physik, Mathematik und Kosmologie',
  'Investigative journalism, civics, democratic integrity, and global affairs.': 'Investigativer Journalismus, Bürgerrechte, Demokratie und Weltgeschehen.',
  'Deep investigative reporting on critical issues': 'Tiefgehende investigative Recherchen zu zentralen Themen',
  'Essential news reporting and analysis from NYT': 'Aktuelle Nachrichten und Analysen der New York Times',
  'Comprehensive world news coverage from the BBC': 'Umfassende Weltnachrichten der BBC',
  'How media shapes narrative, politics, and democracy': 'Wie Medien Narrative, Politik und Demokratie prägen',
  'Culture, human experience, philosophy, psychology, and personal journeys.': 'Kultur, menschliche Erfahrungen, Philosophie, Psychologie und Lebensgeschichten.',
  'Pioneering journalistic storytelling and human empathy': 'Wegweisendes journalistisches Storytelling und Empathie',
  'Jonathan Goldstein helps people resolve past regrets': 'Jonathan Goldstein hilft Menschen, alte Konflikte aufzulösen',
  'Exploring unseen patterns that drive human behavior': 'Verborgene Muster menschlichen Verhaltens erforschen',
  'Accessible deep-dives into human thought through the ages': 'Zugängliche Streifzüge durch die Philosophiegeschichte',
  'Unseeable forces controlling human behavior and beliefs': 'Unsichtbare Kräfte, die unser Denken und Handeln lenken',
  'Cinema, comedy, music, storytelling, and contemporary pop culture.': 'Kino, Comedy, Musik, Storytelling und zeitgenössische Popkultur.',
  'Musicians break down the creative anatomy of their songs': 'Musiker zerlegen die Entstehung ihrer eigenen Songs',
  'Hilarious, heartfelt conversations with extraordinary people': 'Witzige, herzliche Gespräche mit außergewöhnlichen Gästen',
  "The UK's leading cinematic critics and cultural banter": 'Großbritanniens bekannteste Filmkritiker im Kulturgespräch',
  'Lively, thoughtful examinations of TV, movies, and arts': 'Lebhafte und kluge Analysen zu TV, Film und Kunst',
  'Surprise guest interviews with Jason, Sean, and Will': 'Überraschungsgäste im Gespräch mit Jason, Sean und Will',
  'Global football, endurance athletics, performance science, and sports journalism.': 'Weltfußball, Ausdauersport, Trainingswissenschaft und Sportjournalismus.',
  'Authoritative insider analysis from premier football journalists': 'Fundierte Insider-Analysen führender Fußballjournalisten',
  'Cinematic, deeply told stories from sports history': 'Packend erzählte Geschichten aus der Sportgeschichte',
  'Daily debate and reactions from the Premier League & Europe': 'Tägliche Debatten und Reaktionen zur Premier League & Europa',
  'Ultra-endurance, nutrition, and wellness mastery': 'Ultra-Ausdauer, Ernährung und mentale Stärke',
  'Expert insight and technical deep-dives into Grand Prix racing': 'Expertenwissen und Technik-Analysen zur Formel 1',
  'Open source, software craftsmanship, artificial intelligence, security, and digital freedom.': 'Open Source, Softwareentwicklung, künstliche Intelligenz, IT-Sicherheit und digitale Freiheit.',
  'Conversations with open source creators, hackers, and leaders': 'Gespräche mit Open-Source-Machern, Hackern und Pionieren',
  'Thrilling true stories from the dark side of the Internet': 'Spannende wahre Geschichten aus den Tiefen des Internets',
  'Deep dialogues on AI, physics, computing, and intelligence': 'Tiefgehende Dialoge über KI, Physik, Informatik und Intelligenz',
  'Technical interviews on distributed systems and software design': 'Technische Interviews über verteilte Systeme und Softwarearchitektur',
  'Fast-moving reporting on AI breakthroughs and tech titans': 'Aktuelle Berichte über KI-Durchbrüche und Tech-Konzerne',
  'Epic historical journeys, archaeology, pivotal events, and intellectual evolution.': 'Große historische Epochen, Archäologie, Wendepunkte und Ideengeschichte.',
  "Epic, intense deep-dives into humanity's most dramatic crucibles": 'Epische Tiefenanalysen der dramatischsten Kapitel der Menschheit',
  'Tom Holland and Dominic Sandbrook explore history with sharp wit': 'Tom Holland und Dominic Sandbrook erkunden Geschichte mit scharfem Witz',
  'How past events directly created our present dilemmas': 'Wie vergangene Ereignisse unsere heutigen Krisen geformt haben',
  'Melvyn Bragg and top scholars dissect the history of ideas': 'Melvyn Bragg und führende Gelehrte über die Geschichte der Ideen',
  'Haunting, beautifully scored stories of societies that collapsed': 'Eindringliche Geschichten über den Untergang großer Zivilisationen'
};

const CURATED_BADGE_DE = {
  'Classics': 'Klassiker',
  'Mystery': 'Krimi',
  'Novel': 'Roman',
  'Poetry': 'Lyrik',
  'Space': 'Weltraum',
  'Science': 'Wissenschaft',
  'Climate': 'Klima',
  'Physics': 'Physik',
  'Investigative': 'Investigativ',
  'Journalism': 'Journalismus',
  'Global': 'Weltweit',
  'Free Press': 'Pressefreiheit',
  'Storytelling': 'Erzählkunst',
  'Life': 'Leben',
  'Psychology': 'Psychologie',
  'Philosophy': 'Philosophie',
  'Ideas': 'Ideen',
  'Music': 'Musik',
  'Comedy': 'Comedy',
  'Cinema': 'Kino',
  'Culture': 'Kultur',
  'Football': 'Fußball',
  'Documentaries': 'Dokus',
  'Endurance': 'Ausdauer',
  'Formula 1': 'Formel 1',
  'Open Source': 'Open Source',
  'Security': 'Sicherheit',
  'AI & Tech': 'KI & Tech',
  'Architecture': 'Architektur',
  'Future': 'Zukunft',
  'Epic': 'Epos',
  'Acclaimed': 'Prämiert',
  'Perspectives': 'Perspektiven',
  'Intellectual': 'Geistesgeschichte',
  'Ancient': 'Antike',
  'Nature': 'Natur',
  'Research': 'Forschung',
  'Ecology': 'Ökologie',
  'Planet': 'Planet',
  'Forests': 'Wälder',
  'Environment': 'Umwelt',
  'Biology': 'Biologie',
  'Energy': 'Energie',
  'Food Sci': 'Ernährung',
  'Fiction': 'Fiktion',
  'Audio Drama': 'Hörspiel',
  'Short Stories': 'Kurzgeschichten',
  'Fairy Tales': 'Märchen',
  'Family': 'Familie',
  'Bedtime': 'Gute Nacht',
  'Politics': 'Politik',
  'History': 'Geschichte',
  'Law': 'Recht',
  'Justice': 'Justiz',
  'Europe': 'Europa',
  'Civics': 'Bürgerrechte',
  'Policy': 'Politik',
  'Analysis': 'Analyse',
  'World': 'Welt',
  'Media': 'Medien',
  'Diplomacy': 'Diplomatie',
  'Foreign Policy': 'Außenpolitik',
  'Strategy': 'Strategie',
  'Ethics': 'Ethik',
  'Debate': 'Debatte',
  'News': 'Nachrichten',
  'Culture & Civics': 'Kultur & Gesellschaft',
  'Public Interest': 'Gemeinwohl',
  'Pop Culture': 'Popkultur',
  'Bad Movies': 'Trash-Filme',
  'Filmography': 'Filmografie',
  'Cinema & Death': 'Kino & Tod',
  'Classic Movies': 'Filmklassiker',
  'Album Analysis': 'Alben-Analyse',
  'Musicology': 'Musikwissenschaft',
  'Music Legends': 'Musiklegenden',
  'Discovery': 'Entdeckung',
  'Live Sessions': 'Live-Sessions',
  'Studio Craft': 'Studiokunst',
  'News Quiz': 'Nachrichten-Quiz',
  'Advice': 'Ratgeber',
  'Sci-Fi Drama': 'Sci-Fi-Hörspiel',
  'Archive': 'Archiv',
  'Literature': 'Literatur',
  'Cultural Debate': 'Kulturdebatte',
  'Artists': 'Künstler',
  'Freak Culture': 'Subkultur',
  'Reviews': 'Rezensionen',
  'Classical': 'Klassik',
  'Opinions': 'Meinungen',
  'Writers': 'Autoren',
  'Perspective': 'Perspektive',
  'Rome': 'Rom',
  'Passion': 'Leidenschaft',
  'Comedy History': 'Geschichte & Humor',
  'Daily': 'Täglich',
  'Colonialism': 'Kolonialismus',
  'Archaeology': 'Archäologie',
  'Myths': 'Mythen',
  'Royalty': 'Königshäuser',
  'Curiosities': 'Kuriositäten',
  'Antiquity': 'Antike',
  'Battles': 'Schlachten',
  'Artefacts': 'Artefakte',
  'Britain': 'Großbritannien',
  'Linguistics': 'Sprachwissenschaft',
  'Byzantium': 'Byzanz',
  'Greece': 'Griechenland',
  'Modern War': 'Moderne Kriege',
  'Chronology': 'Chronologie',
  'Eye Witness': 'Zeitzeugen',
  'Profiles': 'Porträts',
  'Tyranny': 'Tyrannei',
  'Military Fails': 'Militärgeschichte',
  'Masterpiece': 'Meisterwerk',
  'Stories': 'Geschichten',
  'Mind': 'Geist',
  'True Stories': 'Wahre Geschichten',
  'Society': 'Gesellschaft',
  'Intimacy': 'Intimität',
  'Relationships': 'Beziehungen',
  'Identity': 'Identität',
  'World Culture': 'Weltkultur',
  'Big Ideas': 'Große Ideen',
  'Overlooked': 'Übersehen',
  'Mythbusting': 'Mythencheck',
  'Human Nature': 'Menschenbild',
  'Couples Therapy': 'Paartherapie',
  'Honest Talk': 'Ehrliche Gespräche',
  'Empathy': 'Empathie',
  'Soundscape': 'Klangwelt',
  'Stoicism': 'Stoizismus',
  'Ancient Wisdom': 'Antike Weisheit',
  'Thought': 'Denken',
  'Consciousness': 'Bewusstsein',
  'Mindfulness': 'Achtsamkeit',
  'Sound Stories': 'Klanggeschichten',
  'Community': 'Gemeinschaft',
  'Wit & Tactics': 'Witz & Taktik',
  'Tactics': 'Taktik',
  'Trails': 'Trails',
  'Longevity': 'Langlebigkeit',
  'Physiology': 'Physiologie',
  'Cycling': 'Radsport',
  'Drivers': 'Fahrer',
  'Racing': 'Motorsport',
  'In-Depth': 'Hintergrund',
  'UK Sport': 'UK-Sport',
  'F1 Icons': 'F1-Ikonen',
  'Track & Field': 'Leichtathletik',
  'Dev': 'Entwicklung',
  'Tech': 'Technik',
  'AI in Action': 'KI in der Praxis',
  'Hardware': 'Hardware',
  'Deep Learning': 'Deep Learning',
  'Industry AI': 'Industrie-KI',
  'Breaches': 'Datenlecks',
  'Cryptography': 'Kryptografie',
  'Cyber Warfare': 'Cyberkrieg',
  'OS History': 'OS-Geschichte',
  'Fresh Tech': 'Neue Technik',
  'Digital Rights': 'Digitale Rechte',
  'Open Web': 'Offenes Web',
  'AI News': 'KI-News',
  'Concepts': 'Konzepte',
  'Hardening': 'Sicherheit'
};

const SUBTOPIC_DE = {
  'All Shows': 'Alle Podcasts',
  'Classic Literature': 'Klassische Literatur',
  'Fiction & Audio Drama': 'Fiktion & Hörspiel',
  'True Stories': 'Wahre Geschichten',
  'Family & Bedtime': 'Familie & Gute Nacht',
  'Space & Cosmos': 'Weltraum & Kosmos',
  'Research & Physics': 'Forschung & Physik',
  'Climate & Energy': 'Klima & Energie',
  'Earth & Nature': 'Erde & Natur',
  'Investigative': 'Investigativ',
  'Global Affairs': 'Weltgeschehen',
  'Civics & Law': 'Recht & Gesellschaft',
  'Free Press': 'Pressefreiheit',
  'Culture & Society': 'Kultur & Gesellschaft',
  'Mind & Behavior': 'Geist & Verhalten',
  'Philosophy': 'Philosophie',
  'Personal Stories': 'Lebensgeschichten',
  'Film & TV': 'Film & TV',
  'Comedy & Wit': 'Comedy & Humor',
  'Music & Sound': 'Musik & Klang',
  'Pop Culture': 'Popkultur',
  'Football / Soccer': 'Fußball',
  'Endurance & Running': 'Ausdauer & Laufen',
  'Analytics & Tactics': 'Analyse & Taktik',
  'F1 & Motorsport': 'F1 & Motorsport',
  'Open Source': 'Open Source',
  'AI & Machine Learning': 'KI & Machine Learning',
  'Engineering & Code': 'Software & Code',
  'Security & Privacy': 'Sicherheit & Datenschutz',
  'Epic & Military History': 'Epische & Militärgeschichte',
  'World History': 'Weltgeschichte',
  'History of Ideas': 'Ideengeschichte',
  'Ancient & Archaeology': 'Antike & Archäologie'
};

function localizeSubtopicLabel(label) {
  if (!label) return '';
  const lang = typeof AnypodI18n !== 'undefined' ? AnypodI18n.getLanguage() : 'en';
  if (lang === 'de' && SUBTOPIC_DE[label]) return SUBTOPIC_DE[label];
  return label;
}

function localizeCuratedText(text) {
  if (!text) return '';
  const lang = typeof AnypodI18n !== 'undefined' ? AnypodI18n.getLanguage() : 'en';
  if (lang === 'de' && CURATED_DE_TEXT[text]) {
    return CURATED_DE_TEXT[text];
  }
  return text;
}

function localizeShowBadge(badge) {
  if (!badge) return '';
  const lang = typeof AnypodI18n !== 'undefined' ? AnypodI18n.getLanguage() : 'en';
  if (lang !== 'de') return badge;
  const parts = String(badge).split('•');
  if (parts.length === 2) {
    const prefix = parts[0].trim();
    const cat = parts[1].trim();
    return `${prefix} • ${CURATED_BADGE_DE[cat] || cat}`;
  }
  return CURATED_BADGE_DE[badge] || badge;
}

const DISCOVER_AI_TOPICS = {
  science: {
    key: 'science',
    shelfId: 'science',
    label: 'Science & Cosmos',
    icon: '',
    shortLabel: 'Science & Cosmos',
    keywords: [
      'science', 'space', 'cosmos', 'universe', 'nasa', 'astronomy', 'astrophysics',
      'galaxy', 'physics', 'quantum', 'planet', 'climate', 'earth', 'nature', 'ocean',
      'ecology', 'biology', 'evolution', 'dna', 'genetics', 'research', 'experiment',
      'laboratory', 'wissen', 'forschung', 'spektrum', 'curiosity', 'quanta'
    ],
    feedPatterns: ['nasa', 'radiolab', 'climate question', 'science vs', 'quanta', 'startalk', 'planetary', 'nature', 'science friday', 'sternengeschichten', 'terra x', 'spektrum', 'quarks']
  },
  democracy: {
    key: 'democracy',
    shelfId: 'democracy',
    label: 'Democracy & Free Press',
    icon: '',
    shortLabel: 'Democracy & Press',
    keywords: [
      'democracy', 'press', 'investigative', 'civics', 'politics', 'election', 'court',
      'constitution', 'rights', 'freedom', 'justice', 'corruption', 'government', 'senate',
      'law', 'propublica', 'frontline', 'the daily', 'whistleblower', 'journalism'
    ],
    feedPatterns: ['frontline', 'the daily', 'de correspondent', 'inside europe', 'propublica', 'lawfare', 'intercept', 'investigative', 'guardian', 'democracynow']
  },
  social: {
    key: 'social',
    shelfId: 'social',
    label: 'Social & Human Stories',
    icon: '',
    shortLabel: 'Human Stories',
    keywords: [
      'social', 'human', 'stories', 'culture', 'psychology', 'philosophy', 'society',
      'empathy', 'relationships', 'mind', 'behavior', 'heavyweight', 'hidden brain',
      'this american life', 'invisibilia', 'philosophize', 'personal', 'identity'
    ],
    feedPatterns: ['heavyweight', 'hidden brain', 'philosophize', 'this american life', 'invisibilia', 'rough translation', 'strangers', 'death, sex', 'modern love']
  },
  entertainment: {
    key: 'entertainment',
    shelfId: 'entertainment',
    label: 'Entertainment & Culture',
    icon: '',
    shortLabel: 'Entertainment & Arts',
    keywords: [
      'entertainment', 'cinema', 'film', 'movies', 'music', 'comedy', 'pop culture',
      'television', 'critics', 'hollywood', 'song exploder', 'conan', 'humor',
      'arts', 'the moth', 'screenplay', 'actor', 'director', 'album', 'sound'
    ],
    feedPatterns: ['song exploder', 'kermode', 'conan', 'pop culture happy hour', 'the moth', 'blank check', 'fresh air', 'sound opinions', 'wtf with marc maron']
  },
  sports: {
    key: 'sports',
    shelfId: 'sports',
    label: 'Sports & Athletics',
    icon: '',
    shortLabel: 'Sports & Athletics',
    keywords: [
      'sports', 'football', 'soccer', 'nba', 'nfl', 'athletics', 'endurance', 'running',
      'marathon', 'f1', 'formula 1', 'tactics', 'premier league', 'bundesliga', 'champion',
      'athletic', 'rasenfunk', 'training', 'fitness', 'cycling', 'racing'
    ],
    feedPatterns: ['athletic football', 'rasenfunk', 'trail runner', '30 for 30', 'football daily', 'ringer fc', 'bill simmons', 'cyclist', 'formula 1', 'f1']
  },
  technology: {
    key: 'technology',
    shelfId: 'technology',
    label: 'Technology & Future',
    icon: '',
    shortLabel: 'Technology & Future',
    keywords: [
      'technology', 'software', 'programming', 'developer', 'code', 'open source', 'ai',
      'artificial intelligence', 'security', 'cyber', 'engineering', 'linux', 'hardware',
      'systems', 'computing', 'changelog', 'darknet', 'data', 'algorithm', 'robot'
    ],
    feedPatterns: ['changelog', 'darknet diaries', 'lex fridman', 'software engineering', 'internet health', 'syntax', 'latentspace', 'oxide', 'twit', 'vergecast']
  },
  history: {
    key: 'history',
    shelfId: 'history',
    label: 'History & Ideas',
    icon: '',
    shortLabel: 'History & Ideas',
    keywords: [
      'history', 'ancient', 'war', 'empire', 'civilization', 'medieval', 'century',
      'historian', 'archaeology', 'revolution', 'historical', 'dan carlin', 'turning points',
      'throughline', 'in our time', 'fall of civilizations', 'past', 'heritage', 'rome'
    ],
    feedPatterns: ['dan carlin', 'hardcore history', 'the rest is history', 'throughline', 'in our time', 'fall of civilizations', 'history of rome', 'history extra', 'revolutions']
  }
};

// Aliases for legacy topic keys
DISCOVER_AI_TOPICS.space_cosmos = DISCOVER_AI_TOPICS.science;
DISCOVER_AI_TOPICS.climate_planet = DISCOVER_AI_TOPICS.science;
DISCOVER_AI_TOPICS.pure_science = DISCOVER_AI_TOPICS.science;
DISCOVER_AI_TOPICS.tech_futures = DISCOVER_AI_TOPICS.technology;
DISCOVER_AI_TOPICS.investigative_ideas = DISCOVER_AI_TOPICS.democracy;
DISCOVER_AI_TOPICS.mind_biology = DISCOVER_AI_TOPICS.social;
DISCOVER_AI_TOPICS.electronic_audio = DISCOVER_AI_TOPICS.entertainment;

let _cachedTasteProfile = null;
let _cachedTasteFingerprint = null;

function analyzeTasteProfile(currentState, force = false) {
  const feeds = currentState.feeds || [];
  const feedMeta = currentState.feedMetadata || {};
  const allEps = currentState.allEpisodes || [];
  const positions = currentState.playbackPositions || {};
  const favorites = currentState.favorites || [];
  const queue = currentState.queue || [];

  const lang = typeof AnypodI18n !== 'undefined' ? AnypodI18n.getLanguage() : 'en';
  const fingerprint = `${lang}_${feeds.join(',')}_${Math.min(allEps.length, 100)}_${favorites.length}_${queue.length}`;
  if (!force && _cachedTasteProfile && _cachedTasteFingerprint === fingerprint) {
    return _cachedTasteProfile;
  }

  const uniqueTopics = Array.from(new Set(Object.values(DISCOVER_AI_TOPICS)));
  const topicScores = {};
  uniqueTopics.forEach(topic => { topicScores[topic.key] = 0; });

  let totalEngagedEps = 0;
  let totalDurationSec = 0;
  let durationSamples = 0;

  // 1. Score based on subscribed feeds & metadata
  feeds.forEach(fUrl => {
    const meta = feedMeta[fUrl] || {};
    const textCorpus = `${meta.title || ''} ${meta.description || ''} ${meta.author || ''}`.toLowerCase();
    
    uniqueTopics.forEach(topic => {
      let matchCount = 0;
      topic.keywords.forEach(kw => {
        if (textCorpus.includes(kw)) matchCount += 1.5;
      });
      topic.feedPatterns.forEach(pat => {
        if (textCorpus.includes(pat)) matchCount += 3;
      });
      topicScores[topic.key] += matchCount;
    });
  });

  // 2. Score based on episodes with engagement weights (O(1) Set lookups + top 100 sample for <1ms speed)
  const favGuids = new Set(favorites.map(f => (typeof f === 'string' ? f : f?.guid)).filter(Boolean));
  const queueGuids = new Set(queue.map(q => (typeof q === 'string' ? q : q?.guid)).filter(Boolean));
  const sampleEps = allEps.length > 100 ? allEps.slice(0, 100) : allEps;

  sampleEps.forEach(ep => {
    if (!ep || !ep.guid) return;
    const guid = ep.guid;
    const pos = positions[guid];
    const isCompleted = pos && (pos.completed === 1 || pos.completed === true);
    const hasProgress = pos && pos.position > 10;
    const isFav = favGuids.has(guid);
    const isQueued = queueGuids.has(guid);

    let weight = 1.0;
    if (isCompleted) { weight = 4.0; totalEngagedEps++; }
    else if (isFav) { weight = 4.5; totalEngagedEps++; }
    else if (isQueued) { weight = 3.0; totalEngagedEps++; }
    else if (hasProgress) { weight = 2.5; totalEngagedEps++; }

    if (isCompleted || hasProgress || isFav) {
      const durSec = parseDurationSeconds(ep.duration);
      if (durSec > 60) {
        totalDurationSec += durSec;
        durationSamples++;
      }
    }

    const epText = `${ep.title || ''} ${ep.podcastTitle || ''} ${ep.description || ''}`.toLowerCase();
    uniqueTopics.forEach(topic => {
      let matched = false;
      for (const kw of topic.keywords) {
        if (epText.includes(kw)) {
          topicScores[topic.key] += (weight * 0.8);
          matched = true;
          break;
        }
      }
      if (!matched) {
        for (const pat of topic.feedPatterns) {
          if (epText.includes(pat)) {
            topicScores[topic.key] += (weight * 1.2);
            break;
          }
        }
      }
    });
  });

  // Sort topics by score
  const sortedTopics = Object.keys(topicScores)
    .map(key => ({ key, score: topicScores[key], def: DISCOVER_AI_TOPICS[key] }))
    .sort((a, b) => b.score - a.score);

  const top1 = sortedTopics[0] && sortedTopics[0].score > 0 ? sortedTopics[0] : null;
  const top2 = sortedTopics[1] && sortedTopics[1].score > 0 ? sortedTopics[1] : null;

  const _tr = (k, vars, fb) => (typeof t === 'function' ? t(k, vars) : (fb || k));
  const topicLabelFor = (topicKey, fb) => _tr(`taste.vibe.${topicKey}`, null, fb);

  const avgSec = durationSamples > 0 ? (totalDurationSec / durationSamples) : 2100;
  let durationStyle = 'Balanced Flow (25-45m)';
  let durationVibe = _tr('taste.vibe.deep', null, 'Deep Dives (40m+)');
  if (avgSec < 1500) {
    durationStyle = 'Snackable Listens (<25m)';
    durationVibe = _tr('taste.vibe.snackable', null, 'Snackable (<25m)');
  } else if (avgSec > 2700) {
    durationStyle = 'Expansive Masterclasses (45m+)';
    durationVibe = _tr('taste.vibe.expansive', null, 'Expansive (45m+)');
  }

  let personaTitle = _tr('taste.persona.polymath.title');
  let personaNarrative = _tr('taste.persona.polymath.desc');
  const vibes = [];

  if (feeds.length === 0) {
    personaTitle = _tr('taste.persona.explorer.title');
    personaNarrative = _tr('taste.persona.explorer.desc');
    vibes.push(
      { label: _tr('taste.vibe.science'), target: 'shelf-science' },
      { label: _tr('taste.vibe.democracy'), target: 'shelf-democracy' },
      { label: _tr('taste.vibe.tech_ai'), target: 'shelf-technology' },
      { label: _tr('taste.vibe.history'), target: 'shelf-history' }
    );
  } else if (top1 && top1.key === 'technology') {
    personaTitle = top2 && top2.key === 'democracy' ? _tr('taste.persona.tech_dem.title') : _tr('taste.persona.tech.title');
    personaNarrative = _tr('taste.persona.tech.desc');
    vibes.push({ label: _tr('taste.vibe.technology'), target: 'shelf-technology' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else if (top1 && top1.key === 'democracy') {
    personaTitle = top2 && top2.key === 'technology' ? _tr('taste.persona.tech_dem.title') : _tr('taste.persona.dem.title');
    personaNarrative = _tr('taste.persona.dem.desc');
    vibes.push({ label: _tr('taste.vibe.democracy'), target: 'shelf-democracy' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else if (top1 && top1.key === 'science') {
    personaTitle = _tr('taste.persona.science.title');
    personaNarrative = _tr('taste.persona.science.desc');
    vibes.push({ label: _tr('taste.vibe.science'), target: 'shelf-science' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else if (top1 && top1.key === 'history') {
    personaTitle = _tr('taste.persona.history.title');
    personaNarrative = _tr('taste.persona.history.desc');
    vibes.push({ label: _tr('taste.vibe.history'), target: 'shelf-history' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else if (top1 && top1.key === 'social') {
    personaTitle = _tr('taste.persona.social.title');
    personaNarrative = _tr('taste.persona.social.desc');
    vibes.push({ label: _tr('taste.vibe.social'), target: 'shelf-social' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else if (top1 && top1.key === 'entertainment') {
    personaTitle = _tr('taste.persona.arts.title');
    personaNarrative = _tr('taste.persona.arts.desc');
    vibes.push({ label: _tr('taste.vibe.entertainment'), target: 'shelf-entertainment' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else if (top1 && top1.key === 'sports') {
    personaTitle = _tr('taste.persona.sports.title');
    personaNarrative = _tr('taste.persona.sports.desc');
    vibes.push({ label: _tr('taste.vibe.sports'), target: 'shelf-sports' });
    if (top2) vibes.push({ label: topicLabelFor(top2.key, top2.def.shortLabel), target: `shelf-${top2.def.shelfId || top2.key}` });
    vibes.push({ label: durationVibe, target: null });
  } else {
    personaTitle = _tr('taste.persona.polymath.title');
    personaNarrative = _tr('taste.persona.polymath.desc');
    vibes.push({ label: _tr('taste.vibe.science'), target: 'shelf-science' });
    if (top1) vibes.push({ label: topicLabelFor(top1.key, top1.def.shortLabel), target: `shelf-${top1.def.shelfId || top1.key}` });
    vibes.push({ label: durationVibe, target: null });
  }

  let statText = _tr('taste.stats.starter');
  if (feeds.length > 0) {
    const baseStats = feeds.length === 1
      ? _tr('taste.stats.subscribed_one', { feeds: feeds.length })
      : _tr('taste.stats.subscribed_many', { feeds: feeds.length });
    const epSuffix = totalEngagedEps > 0 ? _tr('taste.stats.episodes_suffix', { episodes: totalEngagedEps }) : '';
    statText = `${baseStats}${epSuffix}`;
  }

  const profile = {
    title: personaTitle,
    narrative: personaNarrative,
    vibes: vibes.slice(0, 4),
    stats: statText,
    durationStyle,
    topTopics: sortedTopics.filter(t => t.score > 0).map(t => t.key),
    engineLabel: typeof t === 'function' ? t('taste.engine') : 'Local AI Taste Engine'
  };

  _cachedTasteProfile = profile;
  _cachedTasteFingerprint = fingerprint;
  return profile;
}

function buildDiscoverEpisodeCard(ep, whyNote, isExternal = false) {
  let card = null;
  if (typeof createEpisodeCard === 'function') {
    card = createEpisodeCard(ep, 'discover');
  } else {
    card = document.createElement('div');
    card.className = 'episode-card';
    card.dataset.guid = ep.guid;
  }

  if (whyNote) {
    const badge = document.createElement('div');
    badge.className = 'discover-why-badge';
    let icon = '✦';
    let text = String(whyNote || '').trim();
    const firstChar = text.slice(0, 2).trim();
    if (['⏳', '', '✦', '', '', '', '', '', '', ''].includes(firstChar) || ['⏳', '', '✦'].includes(text[0])) {
      icon = text.slice(0, 2).trim() || text[0];
      text = text.slice(icon.length).trim();
    }
    badge.innerHTML = `<span class="why-icon">${escapeHtml(icon)}</span><span class="why-text">${escapeHtml(text)}</span>`;
    const topEl = card.querySelector('.episode-card-top');
    if (topEl) {
      card.insertBefore(badge, topEl);
    } else {
      card.prepend(badge);
    }
  }

  if (isExternal && ep.feedUrl && !state.feeds.includes(ep.feedUrl)) {
    const actionsEl = card.querySelector('.episode-card-actions');
    if (actionsEl) {
      const subLabel = typeof t === 'function' ? t('card.subscribe') : 'Subscribe';
      const subbedLabel = typeof t === 'function' ? t('card.subscribed') : 'Subscribed';
      const unsubLabel = typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe';
      const addingLabel = typeof t === 'function' ? t('discover.adding') : 'Adding...';
      const followBtn = document.createElement('button');
      followBtn.type = 'button';
      followBtn.className = 'btn btn-primary btn-sm btn-discover-follow';
      followBtn.innerHTML = `+ ${subLabel}`;
      followBtn.title = `${subLabel}: ${ep.podcastTitle || 'Show'}`;
      followBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (state.feeds.includes(ep.feedUrl)) {
          if (typeof promptRemoveFeed === 'function') promptRemoveFeed(ep.feedUrl);
          return;
        }
        followBtn.textContent = addingLabel;
        followBtn.disabled = true;
        try {
          await addFeed(ep.feedUrl, ep.podcastTitle, ep.artwork);
          followBtn.disabled = false;
          followBtn.classList.remove('btn-primary');
          followBtn.classList.add('btn-secondary', 'is-subbed');
          followBtn.innerHTML = `<span class="sub-label-default">${subbedLabel}</span><span class="sub-label-hover">${unsubLabel}</span>`;
          showToast(`${subbedLabel}: ${ep.podcastTitle}`);
        } catch (err) {
          followBtn.textContent = `+ ${subLabel}`;
          followBtn.disabled = false;
        }
      });
      actionsEl.prepend(followBtn);
    }
  }

  return card;
}

function buildDiscoverShowCard(show, whyNote, idx = 0) {
  const card = document.createElement('div');
  card.className = 'episode-card discover-show-recommendation-card discover-shelf-card';
  card.dataset.feed = show.feed;
  card.dataset.title = show.title || '';

  const isSubbed = state.feeds.includes(show.feed);
  let art = show.artwork || (state.feedMetadata[show.feed] && state.feedMetadata[show.feed].artwork) || (_curatedArtworkCache && _curatedArtworkCache[show.feed]) || makeCoverArt(show.title);
  if (typeof art === 'string' && art.includes('600x600bb')) {
    art = art.replace('600x600bb', '100x100bb');
  }

  let icon = '✦';
  let text = String(whyNote || '').trim();
  const firstChar = text.slice(0, 2).trim();
  if (['⏳', '', '✦', '', '', '', '', '', '', ''].includes(firstChar) || ['⏳', '', '✦'].includes(text[0])) {
    icon = text.slice(0, 2).trim() || text[0];
    text = text.slice(icon.length).trim();
  }

  const loadingAttr = idx < 2 ? 'decoding="async"' : 'loading="lazy" decoding="async"';

  const subLabel = typeof t === 'function' ? t('card.subscribe') : 'Subscribe';
  const subbedLabel = typeof t === 'function' ? t('card.subscribed') : 'Subscribed';
  const unsubLabel = typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe';
  const addingLabel = typeof t === 'function' ? t('discover.adding') : 'Adding...';
  const recLabel = typeof t === 'function' ? t('discover.recommended_show') : 'Recommended Show';
  const epArrowLabel = typeof t === 'function' ? t('discover.episodes_arrow') : 'Episodes →';
  const badgeText = localizeShowBadge(show.badge) || recLabel;
  const whyText = localizeCuratedText(text);

  card.innerHTML = `
    <div class="discover-why-badge">
      <span class="why-icon">${escapeHtml(icon)}</span>
      <span class="why-text">${escapeHtml(whyText)}</span>
    </div>
    <div class="episode-card-top">
      <img class="episode-artwork feed-art" src="${escapeHtml(art)}" alt="" ${loadingAttr} width="76" height="76" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
      <div class="episode-header-info">
        <div class="episode-podcast-name">${escapeHtml(badgeText)}</div>
        <div class="episode-title">${escapeHtml(show.title)}</div>
      </div>
    </div>
    <div class="episode-footer" style="margin-top:auto;">
      <div class="episode-footer-left">
        <div class="episode-meta">
          <span class="time-line"><span class="btn-preview-link">${escapeHtml(epArrowLabel)}</span></span>
        </div>
      </div>
      <div class="episode-card-actions" style="display:flex; gap:6px;">
        <button type="button" class="btn ${isSubbed ? 'btn-secondary is-subbed' : 'btn-primary'} btn-sm btn-discover-follow">
          ${isSubbed ? `<span class="sub-label-default">${escapeHtml(subbedLabel)}</span><span class="sub-label-hover">${escapeHtml(unsubLabel)}</span>` : `+ ${escapeHtml(subLabel)}`}
        </button>
      </div>
    </div>
  `;

  const followBtn = card.querySelector('.btn-discover-follow');
  if (followBtn) {
    followBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (state.feeds.includes(show.feed)) {
        if (typeof promptRemoveFeed === 'function') promptRemoveFeed(show.feed);
        return;
      }
      followBtn.textContent = addingLabel;
      followBtn.disabled = true;
      try {
        await addFeed(show.feed, show.title, art);
        followBtn.disabled = false;
        followBtn.classList.remove('btn-primary');
        followBtn.classList.add('btn-secondary', 'is-subbed');
        followBtn.innerHTML = `<span class="sub-label-default">${escapeHtml(subbedLabel)}</span><span class="sub-label-hover">${escapeHtml(unsubLabel)}</span>`;
        showToast(`${subbedLabel}: ${show.title}`);
      } catch (err) {
        followBtn.textContent = `+ ${subLabel}`;
        followBtn.disabled = false;
      }
    });
  }

  card.addEventListener('click', (e) => {
    if (e.target.closest('.btn-discover-follow')) return;
    if (typeof openFeedDetail === 'function') {
      openFeedDetail(show.feed);
    }
  });

  return card;
}

/**
 * Resolves up to 10 recommended / hot podcast feeds that the user does NOT have subscribed already.
 * Prioritizes any unsubscribed feeds with playback activity, followed by top-matched curated shows.
 */
let _trendingCommunityShows = [];
let _trendingCommunitySet = new Set();
let _trendingFetchPromise = null;

function fetchTrendingCommunityShows() {
  if (_trendingFetchPromise) return _trendingFetchPromise;
  const cdnBase = (typeof getPublicCdnUrl === 'function')
    ? getPublicCdnUrl()
    : (typeof window !== 'undefined' && typeof window.getPublicCdnUrl === 'function' ? window.getPublicCdnUrl() : '');
  const fetchFromFallback = () => fetch('/api/trending').then(r => (r.ok ? r.json() : { shows: [] }));
  const loadTrending = cdnBase
    ? fetch(`${cdnBase}/trending.json`)
        .then(r => (r.ok ? r.json() : fetchFromFallback()))
        .catch(() => fetchFromFallback())
    : fetchFromFallback();

  _trendingFetchPromise = loadTrending
    .then(data => {
      const list = Array.isArray(data?.shows) ? data.shows : [];
      _trendingCommunityShows = list.filter(s => s && s.feedUrl);
      _trendingCommunitySet = new Set(_trendingCommunityShows.map(s => s.feedUrl));
      _trendingCommunityShows.forEach(s => {
        if (!state.feedMetadata[s.feedUrl]) {
          state.feedMetadata[s.feedUrl] = {
            title: s.title || '',
            artwork: s.artworkUrl || ''
          };
        } else {
          if (!state.feedMetadata[s.feedUrl].title && s.title) state.feedMetadata[s.feedUrl].title = s.title;
          if (!state.feedMetadata[s.feedUrl].artwork && s.artworkUrl) state.feedMetadata[s.feedUrl].artwork = s.artworkUrl;
        }
      });
      return _trendingCommunityShows;
    })
    .catch(() => []);
  return _trendingFetchPromise;
}

function getHotUnsubscribedFeeds(limit = 10, profile = null) {
  const result = [];
  const seenUrls = new Set();
  const subbedSet = new Set(state.feeds || []);

  // 1. Any podcasts with playback history that are NOT in state.feeds (e.g. played via discover, search, or shared link)
  const feedTimes = new Map();
  const now = Math.floor(Date.now() / 1000);

  if (state.currentEpisode && state.currentEpisode.feedUrl && !subbedSet.has(state.currentEpisode.feedUrl)) {
    feedTimes.set(state.currentEpisode.feedUrl, now + 100000);
  }

  const epMap = new Map();
  (state.allEpisodes || []).forEach(ep => {
    if (ep && ep.guid) epMap.set(ep.guid, ep);
  });

  const positions = state.playbackPositions || {};
  for (const [guid, pos] of Object.entries(positions)) {
    if (!pos) continue;
    const ep = epMap.get(guid) || (state.currentEpisode?.guid === guid ? state.currentEpisode : null);
    if (!ep || !ep.feedUrl || subbedSet.has(ep.feedUrl)) continue;

    let t = 0;
    if (pos.lastListenedAt) {
      t = pos.lastListenedAt > 1e11 ? Math.floor(pos.lastListenedAt / 1000) : pos.lastListenedAt;
    } else if (pos.position > 2) {
      t = (pos.position || 0) + (ep.timestamp ? Math.floor(ep.timestamp / 1000) : 0);
    } else if (pos.completed) {
      t = (ep.timestamp ? Math.floor(ep.timestamp / 1000) : 1);
    }

    if (t > 0) {
      const prev = feedTimes.get(ep.feedUrl) || 0;
      if (t > prev) {
        feedTimes.set(ep.feedUrl, t);
      }
    }
  }

  const sortedPlayedUnsubbed = Array.from(feedTimes.entries())
    .sort((a, b) => b[1] - a[1])
    .map(entry => entry[0]);

  for (const url of sortedPlayedUnsubbed) {
    if (result.length >= limit) break;
    if (!seenUrls.has(url)) {
      seenUrls.add(url);
      result.push(url);
    }
  }

  for (const show of _trendingCommunityShows) {
    if (result.length >= limit) break;
    if (show && show.feedUrl && !subbedSet.has(show.feedUrl) && !seenUrls.has(show.feedUrl)) {
      seenUrls.add(show.feedUrl);
      result.push(show.feedUrl);
    }
  }

  // 2. Fill up to limit with curated catalog shows that are NOT subscribed, ranked by taste profile
  if (result.length < limit && typeof CURATED_SCIENCE_FEEDS !== 'undefined') {
    const unsubscribedCurated = CURATED_SCIENCE_FEEDS.filter(item => !subbedSet.has(item.feed) && !seenUrls.has(item.feed));
    const topTopics = profile?.topTopics || ['science', 'space', 'climate', 'nature'];
    const scored = unsubscribedCurated.map(item => {
      let score = 1.0;
      const text = `${item.title} ${item.badge || ''} ${item.topic || ''}`.toLowerCase();
      topTopics.forEach((tKey, idx) => {
        const topic = (typeof DISCOVER_AI_TOPICS !== 'undefined') && DISCOVER_AI_TOPICS[tKey];
        if (topic) {
          if (item.topic === topic.key || topic.feedPatterns.some(p => text.includes(p))) {
            score += (10 - idx * 2);
          }
        } else if (item.topic === tKey) {
          score += (10 - idx * 2);
        }
      });
      return { item, score };
    });

    scored.sort((a, b) => b.score - a.score);

    for (const entry of scored) {
      if (result.length >= limit) break;
      seenUrls.add(entry.item.feed);
      result.push(entry.item.feed);
    }
  }

  return result.slice(0, limit);
}

/**
 * Builds a feed card with a 3-episode preview and share action for the Discover view.
 */
function buildDiscoverRecentFeedCard(url) {
  const meta = state.feedMetadata[url] || {};
  if (meta.itunesBlock) {
    // Explicit <itunes:block> Guard: prevent private/subscriber-only feed from being surfaced in shared discovery
    return null;
  }
  let curatedItem = (typeof CURATED_SCIENCE_FEEDS !== 'undefined')
    ? CURATED_SCIENCE_FEEDS.find(c => c.feed === url)
    : null;
  if (!curatedItem && typeof CURATED_CATEGORIES !== 'undefined') {
    for (const cat of CURATED_CATEGORIES) {
      const match = (cat.featured || []).find(f => f.feed === url);
      if (match) {
        curatedItem = match;
        break;
      }
    }
  }
  const isSubbed = state.feeds && state.feeds.includes(url);
  const title = meta.title || curatedItem?.title || url;
  const art = meta.artwork || curatedItem?.artwork || (_curatedArtworkCache && _curatedArtworkCache[url]) || FALLBACK_ARTWORK;
  const card = document.createElement('div');
  card.className = 'feed-card starter-show-card discover-recent-feed-card';
  card.dataset.feed = url;
  card.dataset.title = title;

  const rawDesc = meta.description || curatedItem?.description || '';
  const plainDesc = rawDesc.replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim();

  const allForFeed = getEpisodesByFeed(url)
    .slice()
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  const inProgressEps = allForFeed.filter(ep => {
    const pos = state.playbackPositions ? state.playbackPositions[ep.guid] : null;
    return pos && !pos.completed && pos.position > 2;
  });

  const unplayedEps = allForFeed.filter(ep => {
    const pos = state.playbackPositions ? state.playbackPositions[ep.guid] : null;
    const isProg = inProgressEps.some(p => p.guid === ep.guid);
    return !isProg && (!pos || (!pos.completed && (!pos.position || pos.position <= 2)));
  });

  let feedEpisodes = [...inProgressEps, ...unplayedEps].slice(0, 3);
  const hasUnplayed = feedEpisodes.length > 0;
  if (feedEpisodes.length < 3) {
    const existingGuids = new Set(feedEpisodes.map(e => e.guid));
    const remaining = allForFeed.filter(e => !existingGuids.has(e.guid)).slice(0, 3 - feedEpisodes.length);
    feedEpisodes.push(...remaining);
  }

  const widgetHeader = hasUnplayed
    ? (inProgressEps.length > 0 ? 'Continue & up next' : 'Up next (unplayed)')
    : 'Caught up • Latest';

  let recentWidgetHtml = '';
  if (feedEpisodes.length > 0) {
    recentWidgetHtml = `
      <div class="feed-recent-widget">
        <div class="feed-recent-list">
          ${feedEpisodes.map(ep => {
            const isCurrent = state.currentEpisode && state.currentEpisode.guid === ep.guid;
            const isEpPlaying = isCurrent && state.playbackStatus === 'playing';
            const pos = state.playbackPositions ? state.playbackPositions[ep.guid] : null;
            const isCompleted = pos && (pos.completed === 1 || pos.completed === true);
            const isInProgress = pos && !isCompleted && pos.position > 2;
            let durStr = ep.duration ? (typeof formatDurationCompact === 'function' ? formatDurationCompact(ep.duration) : ep.duration) : '';
            if (isInProgress && typeof formatTime === 'function') {
              durStr = `Resume ${formatTime(pos.position)}`;
            } else if (isCompleted) {
              durStr = `✓ ${durStr}`;
            }
            return `
              <div class="recent-ep-row ${isCurrent ? 'active' : ''} ${isCompleted ? 'is-played' : ''} ${isInProgress ? 'is-in-progress' : ''}" data-guid="${escapeHtml(ep.guid)}" title="${escapeHtml(ep.title)}">
                <button type="button" class="btn-recent-play ${isEpPlaying ? 'is-playing' : ''}" data-guid="${escapeHtml(ep.guid)}" aria-label="Play ${escapeHtml(ep.title)}">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">${isEpPlaying ? '<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>' : '<polygon points="5 3 19 12 5 21 5 3"></polygon>'}</svg>
                </button>
                <span class="recent-ep-title">${escapeHtml(ep.title)}</span>
                ${durStr ? `<span class="recent-ep-duration">${escapeHtml(durStr)}</span>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  } else {
    recentWidgetHtml = `
      <div class="feed-recent-widget feed-recent-preview-empty" data-feed="${escapeHtml(url)}">
        <div class="feed-recent-list">
          <div class="recent-ep-row recent-ep-placeholder" style="color: var(--text-muted); font-size: 0.78rem; padding: 0.35rem 0.5rem;">
            <span>${typeof t === 'function' ? t('discover.click_explore') : 'Click card to explore episodes'}</span>
          </div>
        </div>
      </div>
    `;
  }

  const rawCount = allForFeed.length > 0 ? allForFeed.length : (meta.episodesCount || 0);
  const epCountLabel = rawCount > 0
    ? (typeof t === 'function' ? t('feed.episodes_count', { n: rawCount }) : `${rawCount} episodes`)
    : (localizeShowBadge(curatedItem?.badge) || (typeof t === 'function' ? t('discover.new_show') : 'New Show'));

  const isCommunityPick = _trendingCommunitySet.has(url);
  const chipLabel = isCommunityPick
    ? (typeof t === 'function' ? t('discover.community_pick') : 'Community Pick')
    : (typeof t === 'function' ? t('discover.hot_chip') : 'Hot');

  card.innerHTML = `
    <div class="feed-header">
      <img class="feed-art" loading="lazy" decoding="async" width="64" height="64" src="${escapeHtml(art)}" alt="" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
      <div class="feed-info">
        <h4>${escapeHtml(title)}</h4>
        <p><span class="hot-feed-chip">${escapeHtml(chipLabel)}</span> • ${escapeHtml(epCountLabel)}</p>
      </div>
      <div class="feed-header-actions">
        <div class="ep-more-menu-wrap">
          <button type="button" class="btn-more-ep" title="More options" aria-label="More options" aria-expanded="false">
            ${CARD_ICONS.MORE}
          </button>
          <div class="ep-more-dropdown hidden" role="menu">
            <button type="button" class="ep-more-item btn-feed-share" role="menuitem">
              <span class="ep-more-item-icon">${CARD_ICONS.SHARE}</span>
              <span class="ep-more-item-label">${typeof t === 'function' ? t('card.share_podcast') : 'Share podcast'}</span>
            </button>
          </div>
        </div>
        ${!isSubbed ? `
          <button type="button" class="btn btn-primary btn-sm starter-chip-add" data-feed="${escapeHtml(url)}" data-title="${escapeHtml(title)}">+ ${typeof t === 'function' ? t('card.subscribe') : 'Subscribe'}</button>
        ` : ''}
      </div>
    </div>
    ${recentWidgetHtml}
  `;

  // Wire events
  card.addEventListener('click', (e) => {
    if (e.target.closest('.feed-header-actions') || e.target.closest('.ep-more-menu-wrap') || e.target.closest('.recent-ep-row')) return;
    if (typeof openFeedDetail === 'function') {
      openFeedDetail(url);
    }
  });

  const moreBtn = card.querySelector('.btn-more-ep');
  const moreDropdown = card.querySelector('.ep-more-dropdown');
  if (moreBtn && moreDropdown) {
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !moreDropdown.classList.contains('hidden');
      if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus(moreDropdown);
      if (isOpen) {
        moreDropdown.classList.add('hidden');
        moreBtn.setAttribute('aria-expanded', 'false');
        card.classList.remove('menu-open');
      } else {
        moreDropdown.classList.remove('hidden');
        moreBtn.setAttribute('aria-expanded', 'true');
        card.classList.add('menu-open');
      }
    });
  }

  const shareBtn = card.querySelector('.btn-feed-share');
  if (shareBtn) {
    shareBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof closeAllCardMoreMenus === 'function') closeAllCardMoreMenus();
      if (typeof shareFeed === 'function') {
        shareFeed(url, title);
      }
    });
  }

  const addBtn = card.querySelector('.starter-chip-add');
  if (addBtn) {
    addBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      addBtn.textContent = 'Adding...';
      try {
        await addFeed(url, title, art);
        addBtn.textContent = '✓ followed';
        addBtn.classList.remove('btn-primary');
        addBtn.classList.add('btn-secondary');
        addBtn.disabled = true;
        if (typeof showStatus === 'function') showStatus('Subscribed! Added to your library');
      } catch (err) {
        addBtn.textContent = '+ follow';
      }
    });
  }

  card.querySelectorAll('.recent-ep-row').forEach(row => {
    const guid = row.dataset.guid;
    const ep = feedEpisodes.find(item => item.guid === guid) || (state.allEpisodes || []).find(item => item.guid === guid);
    if (!ep) return;
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof toggleEpisodePlayback === 'function') {
        toggleEpisodePlayback(ep, {
          type: 'feed',
          id: url,
          title: title || 'Podcast Show',
          items: allForFeed
        });
      } else if (typeof playEpisode === 'function') {
        playEpisode(ep);
      }
    });
  });

  return card;
}

// ── Curated Catalog Modal & Multi-Category Shelves ─────────────────────────
let _currentCatalogCategory = null;
let _currentCatalogData = null;
const _catalogCache = {};
const _langCatalogCache = {};
const _langCatalogPending = {};
let _currentCatalogLangFilter = 'all';

function getActiveUiLanguage() {
  return (typeof AnypodI18n !== 'undefined' && typeof AnypodI18n.getLanguage === 'function')
    ? (AnypodI18n.getLanguage() || 'en').toLowerCase()
    : 'en';
}

async function loadLanguageCatalog(lang) {
  if (!lang || lang === 'en') return null;
  if (_langCatalogCache[lang]) return _langCatalogCache[lang];
  if (_langCatalogPending[lang]) return _langCatalogPending[lang];
  _langCatalogPending[lang] = fetch(`/catalogs/lang/${encodeURIComponent(lang)}.json`)
    .then(res => (res.ok ? res.json() : null))
    .then(data => {
      if (data && Array.isArray(data.shows)) {
        _langCatalogCache[lang] = data;
        return data;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      delete _langCatalogPending[lang];
    });
  return _langCatalogPending[lang];
}

function mergeCatalogWithLanguagePack(catData, categoryKey, langPack) {
  if (!catData || !Array.isArray(catData.shows)) return catData;
  if (!langPack || !Array.isArray(langPack.shows)) return catData;
  const extraShows = langPack.shows.filter(s => s && s.category === categoryKey && s.feed);
  if (extraShows.length === 0) return catData;
  const seen = new Set(catData.shows.map(s => s.feed));
  const merged = [...catData.shows];
  for (const s of extraShows) {
    if (!seen.has(s.feed)) {
      seen.add(s.feed);
      merged.push(s);
    }
  }
  return { ...catData, shows: merged, totalShows: merged.length };
}

function renderCatalogLangPills(shows) {
  if (!elements.catalogSubtopicsRow || !elements.catalogSubtopicsRow.parentElement) return;
  let langRow = document.getElementById('catalog-lang-row');
  if (!langRow) {
    langRow = document.createElement('div');
    langRow.className = 'catalog-subtopics-row';
    langRow.id = 'catalog-lang-row';
    langRow.style.marginTop = '0.35rem';
    elements.catalogSubtopicsRow.parentElement.insertBefore(langRow, elements.catalogSubtopicsRow.nextSibling);
  }
  langRow.innerHTML = '';
  _currentCatalogLangFilter = 'all';

  const activeLang = getActiveUiLanguage();
  const langsSet = new Set();
  for (const s of (shows || [])) {
    if (s && s.lang) langsSet.add(String(s.lang).toLowerCase());
  }
  if (langsSet.size <= 1) {
    langRow.classList.add('hidden');
    return;
  }
  langRow.classList.remove('hidden');

  const orderedLangs = [];
  if (activeLang !== 'en' && langsSet.has(activeLang)) {
    orderedLangs.push(activeLang);
    langsSet.delete(activeLang);
  }
  if (langsSet.has('en')) {
    orderedLangs.push('en');
    langsSet.delete('en');
  }
  orderedLangs.push(...[...langsSet].sort());

  const pills = [{ id: 'all', label: 'All' }, ...orderedLangs.map(code => ({ id: code, label: code.toUpperCase() }))];
  pills.forEach((p, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `catalog-topic-pill ${idx === 0 ? 'active' : ''}`;
    btn.dataset.lang = p.id;
    btn.textContent = p.label;
    btn.addEventListener('click', () => {
      langRow.querySelectorAll('.catalog-topic-pill').forEach(el => el.classList.remove('active'));
      btn.classList.add('active');
      _currentCatalogLangFilter = p.id;
      filterAndRenderCatalogShows();
    });
    langRow.appendChild(btn);
  });
}

async function openCategoryCatalogModal(categoryKey, options = {}) {
  if (!elements.catalogModal) return;
  _currentCatalogCategory = categoryKey;

  const catMeta = (typeof CURATED_CATEGORIES !== 'undefined')
    ? CURATED_CATEGORIES.find(c => c.id === categoryKey)
    : null;

  const catTitleKey = `discover.cat_title_${categoryKey}`;
  const catTitle = (catMeta && typeof t === 'function' && t(catTitleKey) !== catTitleKey) ? t(catTitleKey) : (catMeta?.title || 'Curated Catalog');
  const title = catMeta ? `${catMeta.emoji} ${catTitle}` : catTitle;
  if (elements.catalogModalTitle) elements.catalogModalTitle.textContent = title;
  if (elements.catalogModalCount) elements.catalogModalCount.textContent = typeof t === 'function' ? t('catalog.loading') : 'Loading...';
  if (elements.catalogSearchInput) elements.catalogSearchInput.value = '';
  if (elements.btnClearCatalogSearch) elements.btnClearCatalogSearch.classList.add('hidden');

  if (elements.catalogSubtopicsRow) {
    elements.catalogSubtopicsRow.innerHTML = '';
    const subtopics = catMeta?.subtopics || [{ id: 'all', label: 'All Shows' }];
    subtopics.forEach((st, idx) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `catalog-topic-pill ${idx === 0 ? 'active' : ''}`;
      pill.dataset.topic = st.id;
      pill.textContent = localizeSubtopicLabel(st.label);
      pill.addEventListener('click', () => {
        elements.catalogSubtopicsRow.querySelectorAll('.catalog-topic-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        filterAndRenderCatalogShows();
      });
      elements.catalogSubtopicsRow.appendChild(pill);
    });
  }

  // Wire search input events once
  if (elements.catalogSearchInput && !elements.catalogSearchInput.dataset.wired) {
    elements.catalogSearchInput.dataset.wired = 'true';
    elements.catalogSearchInput.addEventListener('input', () => {
      const q = elements.catalogSearchInput.value.trim();
      if (elements.btnClearCatalogSearch) {
        if (q) elements.btnClearCatalogSearch.classList.remove('hidden');
        else elements.btnClearCatalogSearch.classList.add('hidden');
      }
      filterAndRenderCatalogShows();
    });
    elements.btnClearCatalogSearch?.addEventListener('click', () => {
      elements.catalogSearchInput.value = '';
      elements.btnClearCatalogSearch.classList.add('hidden');
      elements.catalogSearchInput.focus();
      filterAndRenderCatalogShows();
    });
  }

  // Open modal
  elements.catalogModal.classList.remove('hidden');
  if (!options?.skipHistoryPush) {
    const cur = typeof _currentView === 'function' ? _currentView() : { tab: 'discover', feedUrl: null };
    window.history.pushState({ modal: 'catalog', category: categoryKey, tab: cur.tab, feedUrl: cur.feedUrl }, '', window.location.hash);
  }

  const activeLang = getActiveUiLanguage();

  // Check in-memory cache
  if (_catalogCache[categoryKey]) {
    const langPack = activeLang !== 'en' ? await loadLanguageCatalog(activeLang) : null;
    _currentCatalogData = mergeCatalogWithLanguagePack(_catalogCache[categoryKey], categoryKey, langPack);
    if (elements.catalogModalCount) elements.catalogModalCount.textContent = typeof t === 'function' ? t('catalog.shows_count', { n: _currentCatalogData.shows.length }) : `${_currentCatalogData.shows.length} shows`;
    renderCatalogLangPills(_currentCatalogData.shows);
    filterAndRenderCatalogShows();
    return;
  }

  if (elements.catalogGrid) {
    elements.catalogGrid.innerHTML = `
      <div class="catalog-empty-msg" style="padding: 2.5rem 0;">
        <p style="color: var(--text-muted);">${typeof t === 'function' ? t('catalog.loading_shows', { title: catTitle }) : `Loading ${catTitle} shows...`}</p>
      </div>
    `;
  }

  try {
    const [res, langPack] = await Promise.all([
      fetch(`/catalogs/${categoryKey}.json`),
      activeLang !== 'en' ? loadLanguageCatalog(activeLang) : Promise.resolve(null)
    ]);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    _catalogCache[categoryKey] = data;
    _currentCatalogData = mergeCatalogWithLanguagePack(data, categoryKey, langPack);
    if (elements.catalogModalCount) elements.catalogModalCount.textContent = typeof t === 'function' ? t('catalog.shows_count', { n: _currentCatalogData.shows.length }) : `${_currentCatalogData.shows.length} shows`;
    renderCatalogLangPills(_currentCatalogData.shows);
    filterAndRenderCatalogShows();
  } catch (err) {
    console.error('Failed to load catalog:', err);
    if (elements.catalogGrid) {
      elements.catalogGrid.innerHTML = `
        <div class="catalog-empty-msg">
          <p>${typeof t === 'function' ? t('catalog.load_error') : 'Unable to load catalog shows.'}</p>
        </div>
      `;
    }
  }
}

function filterAndRenderCatalogShows() {
  if (!_currentCatalogData || !elements.catalogGrid) return;
  const shows = _currentCatalogData.shows || [];
  const searchQuery = (elements.catalogSearchInput?.value || '').trim().toLowerCase();
  const activeTopicPill = elements.catalogSubtopicsRow?.querySelector('.catalog-topic-pill.active');
  const activeTopic = activeTopicPill?.dataset.topic || 'all';

  const filtered = shows.filter(show => {
    if (activeTopic !== 'all' && show.topic !== activeTopic) {
      return false;
    }
    if (_currentCatalogLangFilter && _currentCatalogLangFilter !== 'all') {
      if ((show.lang || 'en').toLowerCase() !== _currentCatalogLangFilter) return false;
    }
    if (searchQuery) {
      const text = `${show.title} ${show.badge || ''} ${show.description || ''} ${show.lang || ''}`.toLowerCase();
      if (!text.includes(searchQuery)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    elements.catalogGrid.innerHTML = `
      <div class="catalog-empty-msg">
        <p>${typeof t === 'function' ? t('catalog.empty_filter') : 'No shows found matching your filter.'}</p>
      </div>
    `;
    return;
  }

  elements.catalogGrid.innerHTML = '';
  filtered.forEach(show => {
    const card = renderCatalogShowCard(show);
    elements.catalogGrid.appendChild(card);
  });
  if (typeof loadCuratedArtworks === 'function') {
    loadCuratedArtworks(elements.catalogGrid);
  }
}

function renderCatalogShowCard(show) {
  const card = document.createElement('div');
  card.className = 'catalog-show-card';
  card.dataset.feed = show.feed;
  const isSubbed = state.feeds && state.feeds.includes(show.feed);
  const art = show.artwork || (_curatedArtworkCache && _curatedArtworkCache[show.feed]) || makeCoverArt(show.title);

  card.innerHTML = `
    <div class="catalog-card-header">
      <img class="catalog-card-art feed-art" src="${escapeHtml(art)}" alt="" loading="lazy" decoding="async" width="64" height="64" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
      <div class="catalog-card-info">
        <h4 class="catalog-card-title">${escapeHtml(show.title)}</h4>
        <span class="catalog-card-badge">${escapeHtml(localizeShowBadge(show.badge) || show.lang?.toUpperCase() || 'PODCAST')}</span>
      </div>
    </div>
    <div class="catalog-card-actions">
      <button type="button" class="btn ${isSubbed ? 'btn-secondary is-subbed' : 'btn-primary'} btn-sm btn-catalog-follow btn-discover-follow">
        ${isSubbed ? `<span class="sub-label-default">${escapeHtml(typeof t === 'function' ? t('card.subscribed') : 'Subscribed')}</span><span class="sub-label-hover">${escapeHtml(typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe')}</span>` : `+ ${escapeHtml(typeof t === 'function' ? t('card.subscribe') : 'Subscribe')}`}
      </button>
    </div>
  `;

  const followBtn = card.querySelector('.btn-catalog-follow');
  if (followBtn) {
    followBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (state.feeds.includes(show.feed)) {
        if (typeof promptRemoveFeed === 'function') promptRemoveFeed(show.feed);
        return;
      }
      const subLabel = typeof t === 'function' ? t('card.subscribe') : 'Subscribe';
      const subbedLabel = typeof t === 'function' ? t('card.subscribed') : 'Subscribed';
      const unsubLabel = typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe';
      followBtn.textContent = typeof t === 'function' ? t('discover.adding') : 'Adding...';
      followBtn.disabled = true;
      try {
        await addFeed(show.feed, show.title, art);
        followBtn.disabled = false;
        followBtn.classList.remove('btn-primary');
        followBtn.classList.add('btn-secondary', 'is-subbed');
        followBtn.innerHTML = `<span class="sub-label-default">${escapeHtml(subbedLabel)}</span><span class="sub-label-hover">${escapeHtml(unsubLabel)}</span>`;
        showToast(typeof t === 'function' ? t('toast.followed', { title: show.title }) : `Subscribed to ${show.title}!`);
      } catch (err) {
        followBtn.textContent = `+ ${subLabel}`;
        followBtn.disabled = false;
      }
    });
  }

  card.addEventListener('click', (e) => {
    if (e.target.closest('.btn-catalog-follow')) return;
    closeCatalogModal(true);
    if (!state.feedMetadata[show.feed]) {
      const currentArt = card.querySelector('.feed-art')?.src || art;
      state.feedMetadata[show.feed] = {
        title: show.title || '',
        artwork: currentArt && !currentArt.startsWith('data:image/svg+xml') ? currentArt : ''
      };
    }
    if (typeof openFeedDetail === 'function') {
      openFeedDetail(show.feed);
    }
  });

  return card;
}

function closeCatalogModal(skipHistoryBack = false) {
  if (elements.catalogModal) {
    elements.catalogModal.classList.add('hidden');
  }
  if (!skipHistoryBack && window.history.state && window.history.state.modal === 'catalog') {
    window.history.back();
  }
}

if (typeof window !== 'undefined') {
  window.openCategoryCatalogModal = openCategoryCatalogModal;
  window.closeCatalogModal = closeCatalogModal;
}

function updateDiscoverPersonaBanner(wrap, profile) {
  if (!wrap || !profile) return;
  const banner = wrap.querySelector('.discover-persona-banner');
  if (!banner) return;

  const titleEl = banner.querySelector('.persona-title');
  if (titleEl) titleEl.textContent = profile.title;

  const narrativeEl = banner.querySelector('.persona-narrative');
  if (narrativeEl) narrativeEl.textContent = profile.narrative;

  const vibesEl = banner.querySelector('.persona-vibes');
  if (vibesEl && Array.isArray(profile.vibes)) {
    vibesEl.innerHTML = profile.vibes.map(v => {
      const label = typeof v === 'object' ? v.label : v;
      const target = typeof v === 'object' ? v.target : null;
      return `<span class="persona-vibe-chip ${target ? 'clickable' : ''}" ${target ? `data-target-shelf="${escapeHtml(target)}"` : ''}>${escapeHtml(label)}</span>`;
    }).join('');

    vibesEl.querySelectorAll('.persona-vibe-chip[data-target-shelf]').forEach(chip => {
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        const targetId = chip.dataset.targetShelf;
        const shelfEl = document.getElementById(targetId);
        if (shelfEl) shelfEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  const statsEl = banner.querySelector('.persona-stats');
  if (statsEl) {
    statsEl.innerHTML = `
      <span>${escapeHtml(profile.stats)}</span>
      <span class="persona-engine-tag" title="Runs privately and locally on your device">${escapeHtml(profile.engineLabel)}</span>
    `;
  }
}

function updateDiscoverLibrarySection(wrap, selectedLibraryEps, hasFeeds) {
  if (!wrap) return;
  let libSection = wrap.querySelector('.discover-library-section');
  if (!hasFeeds || !selectedLibraryEps || selectedLibraryEps.length === 0) {
    if (libSection) libSection.remove();
    return;
  }

  const narrative = typeof t === 'function'
    ? t('discover.library_narrative', { n: state.feeds.length })
    : `Curated unplayed gems and in-progress deep cuts from your ${state.feeds.length} subscribed shows, aligned with your current listening persona.`;

  if (!libSection) {
    libSection = document.createElement('div');
    libSection.className = 'discover-section discover-library-section';
    libSection.innerHTML = `
      <div class="discover-section-header">
        <div class="discover-section-title-wrap">
          <h3 class="discover-section-title">${typeof t === 'function' ? t('discover.rediscover') : 'Rediscover Your Library'}</h3>
          <span class="discover-section-pill">From Your Shows</span>
        </div>
        <p class="discover-section-narrative">${escapeHtml(narrative)}</p>
      </div>
      <div class="discover-narrative-grid" id="discover-library-grid"></div>
    `;
    const shelves = wrap.querySelector('.discover-shelves-container');
    if (shelves && shelves.parentNode) {
      shelves.parentNode.insertBefore(libSection, shelves);
    } else {
      wrap.appendChild(libSection);
    }
  }

  const libGrid = libSection.querySelector('#discover-library-grid');
  if (libGrid) {
    libGrid.innerHTML = '';
    selectedLibraryEps.forEach(item => {
      const card = buildDiscoverEpisodeCard(item.ep, item.whyNote, false);
      if (card) libGrid.appendChild(card);
    });
  }
}

function updateDiscoverFollowButtons(wrap) {
  if (!wrap) return;
  const subbed = new Set(state.feeds || []);
  const subLabel = typeof t === 'function' ? t('card.subscribe') : 'Subscribe';
  const subbedLabel = typeof t === 'function' ? t('card.subscribed') : 'Subscribed';
  const unsubLabel = typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe';
  wrap.querySelectorAll('.btn-discover-follow').forEach(btn => {
    const card = btn.closest('[data-feed]');
    const feedUrl = card?.dataset.feed;
    if (!feedUrl) return;
    if (subbed.has(feedUrl)) {
      btn.classList.remove('btn-primary');
      btn.classList.add('btn-secondary', 'is-subbed');
      btn.disabled = false;
      btn.innerHTML = `<span class="sub-label-default">${escapeHtml(subbedLabel)}</span><span class="sub-label-hover">${escapeHtml(unsubLabel)}</span>`;
    } else {
      btn.classList.remove('btn-secondary', 'is-subbed');
      btn.classList.add('btn-primary');
      btn.disabled = false;
      btn.textContent = `+ ${subLabel}`;
    }
  });
}

function buildLanguageDiscoverShelf(langPack) {
  const shelf = document.createElement('section');
  shelf.className = 'discover-shelf';
  shelf.id = `shelf-lang-${langPack.lang}`;
  shelf.dataset.lang = langPack.lang;

  shelf.innerHTML = `
    <div class="discover-shelf-header">
      <div class="discover-shelf-title-wrap">
        <h3 class="discover-shelf-title">
          <span>Popular in ${escapeHtml(langPack.label || langPack.lang.toUpperCase())}</span>
        </h3>
      </div>
      <div class="discover-shelf-actions">
        <div class="discover-shelf-scroll-controls">
          <button type="button" class="btn-shelf-scroll btn-shelf-scroll-left" data-target="shelf-track-lang-${langPack.lang}" aria-label="Scroll left" title="Scroll left">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"></polyline></svg>
          </button>
          <button type="button" class="btn-shelf-scroll btn-shelf-scroll-right" data-target="shelf-track-lang-${langPack.lang}" aria-label="Scroll right" title="Scroll right">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
          </button>
        </div>
      </div>
    </div>
    <div class="discover-shelf-track" id="shelf-track-lang-${langPack.lang}"></div>
  `;

  const track = shelf.querySelector('.discover-shelf-track');
  (langPack.shows || []).forEach((show, idx) => {
    const card = buildDiscoverShowCard(show, show.badge || langPack.label || show.lang?.toUpperCase() || '', idx < 2 ? 0 : 2);
    card.classList.add('discover-shelf-card');
    track.appendChild(card);
  });

  shelf.querySelectorAll('.btn-shelf-scroll').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const isLeft = btn.classList.contains('btn-shelf-scroll-left');
      track.scrollBy({ left: isLeft ? -300 : 300, behavior: 'smooth' });
    });
  });

  return shelf;
}

function renderDiscoverShelves() {
  const container = document.createElement('div');
  container.className = 'discover-shelves-container';
  container.id = 'discover-shelves-container';

  const activeLang = getActiveUiLanguage();
  if (activeLang !== 'en') {
    if (_langCatalogCache[activeLang] && (_langCatalogCache[activeLang].shows || []).length > 0) {
      container.appendChild(buildLanguageDiscoverShelf(_langCatalogCache[activeLang]));
    } else {
      loadLanguageCatalog(activeLang).then((pack) => {
        if (pack && (pack.shows || []).length > 0 && container.isConnected && !container.querySelector(`#shelf-lang-${activeLang}`)) {
          const langShelf = buildLanguageDiscoverShelf(pack);
          container.insertBefore(langShelf, container.firstChild);
          if (typeof loadCuratedArtworks === 'function') {
            loadCuratedArtworks(langShelf);
          }
        }
      });
    }
  }

  const categories = (typeof CURATED_CATEGORIES !== 'undefined') ? CURATED_CATEGORIES : [];
  categories.forEach((cat, catIdx) => {
    const shelf = document.createElement('section');
    shelf.className = 'discover-shelf';
    shelf.id = `shelf-${cat.id}`;
    shelf.dataset.category = cat.id;

    const catTitleKey = `discover.cat_title_${cat.id}`;
    const catTitle = (typeof t === 'function' && t(catTitleKey) !== catTitleKey) ? t(catTitleKey) : cat.title;
    const seeAllLabel = typeof t === 'function' ? t('discover.see_all_n', { n: cat.totalShows || 50 }) : `See all ${cat.totalShows || 50}`;

    shelf.innerHTML = `
      <div class="discover-shelf-header">
        <div class="discover-shelf-title-wrap">
          <h3 class="discover-shelf-title">
            <span>${cat.emoji}</span>
            <span>${escapeHtml(catTitle)}</span>
          </h3>
          <p class="discover-shelf-sub">${escapeHtml(localizeCuratedText(cat.description))}</p>
        </div>
        <div class="discover-shelf-actions">
          <div class="discover-shelf-scroll-controls">
            <button type="button" class="btn-shelf-scroll btn-shelf-scroll-left" data-target="shelf-track-${cat.id}" aria-label="Scroll left" title="Scroll left">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"></polyline></svg>
            </button>
            <button type="button" class="btn-shelf-scroll btn-shelf-scroll-right" data-target="shelf-track-${cat.id}" aria-label="Scroll right" title="Scroll right">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
            </button>
          </div>
          <button type="button" class="btn-shelf-see-all" data-category="${cat.id}">
            <span>${escapeHtml(seeAllLabel)}</span>
            <span aria-hidden="true">→</span>
          </button>
        </div>
      </div>
      <div class="discover-shelf-track" id="shelf-track-${cat.id}"></div>
    `;

    const track = shelf.querySelector('.discover-shelf-track');
    const featuredShows = cat.featured || [];
    featuredShows.forEach((show, showIdx) => {
      const card = buildDiscoverShowCard(show, show.whyNote || `✦ Curated ${cat.title} selection`, catIdx === 0 && showIdx < 2 ? 0 : 2);
      card.classList.add('discover-shelf-card');
      track.appendChild(card);
    });

    container.appendChild(shelf);
  });

  return container;
}

function getOnboardingDismissedKey() {
  const emailKey = (state.userEmail || '').toLowerCase().trim();
  return emailKey ? `anypod_onboarding_dismissed_${emailKey}` : 'anypod_onboarding_dismissed';
}

function isOnboardingDismissed() {
  return storage.getItem(getOnboardingDismissedKey()) === '1';
}

function renderDiscover(forceRebuild = false) {
  const container = document.getElementById('discover-content-container');
  if (!container) return;

  const hasFeeds = state.feeds && state.feeds.length > 0;
  const existingWrap = container.querySelector('.discover-view-wrap');
  const isProViewer = typeof isUserListenerPro === 'function' && isUserListenerPro();
  const isAuthenticatedUser = Boolean(state.userEmail || (state.sessionToken && state._syncState === 'synced'));
  const showPostLoginOnboarding = !hasFeeds && isAuthenticatedUser && !isOnboardingDismissed();
  const hasOnboardingCard = Boolean(existingWrap && existingWrap.querySelector('#discover-post-login-onboarding'));
  const currentLang = typeof AnypodI18n !== 'undefined' ? AnypodI18n.getLanguage() : 'en';
  const currentFeedsKey = (hasFeeds ? state.feeds.join(',') : 'empty') + (isProViewer ? ':pro' : '') + (showPostLoginOnboarding ? ':onboard' : '') + ':' + currentLang;

  if (!forceRebuild && existingWrap && existingWrap.dataset.prerendered === 'hydrated') {
    if (existingWrap.dataset.feedsKey === currentFeedsKey && showPostLoginOnboarding === hasOnboardingCard) {
      updateDiscoverFollowButtons(existingWrap);
      return;
    }
  }

  if (!hasFeeds && !isProViewer && !showPostLoginOnboarding && !hasOnboardingCard && existingWrap && (existingWrap.dataset.prerendered === 'true' || existingWrap.dataset.prerendered === 'hydrated')) {
    existingWrap.dataset.prerendered = 'hydrated';
    existingWrap.dataset.feedsKey = currentFeedsKey;
    wireEmptyStateEvents(container);
    return;
  }

  const profile = analyzeTasteProfile(state);

  // Gather up to 10 hot / trending podcast feeds that are not yet in library
  const lastPlayedFeeds = getHotUnsubscribedFeeds(10, profile);

  // 1. Gather Unplayed/Backlog library episodes matching taste (scan top 150 candidate library episodes)
  const completedGuids = new Set();
  Object.entries(state.playbackPositions || {}).forEach(([g, pos]) => {
    if (pos && (pos.completed === 1 || pos.completed === true)) {
      completedGuids.add(g);
    }
  });

  const favGuids = new Set((state.favorites || []).map(f => (typeof f === 'string' ? f : f?.guid)).filter(Boolean));
  const subbedSet = new Set(state.feeds || []);
  const libraryCandidates = [];
  const candidatePool = (state.allEpisodes || []).filter(ep => ep && ep.guid && subbedSet.has(ep.feedUrl) && !completedGuids.has(ep.guid)).slice(0, 150);

  candidatePool.forEach(ep => {
    const pos = state.playbackPositions[ep.guid];
    const isResuming = pos && pos.position > 10;
    const isFav = favGuids.has(ep.guid);

    let score = 1.0;
    let whyNote = typeof t === 'function' ? t('discover.from_backlog') : '✦ From your subscribed library backlog';

    if (isResuming) {
      score += 5.0;
      whyNote = typeof t === 'function' ? t('discover.pick_up', { time: formatTime(pos.position) }) : `⏳ Pick up where you left off • Resumes at ${formatTime(pos.position)}`;
    } else if (isFav) {
      score += 4.0;
      whyNote = typeof t === 'function' ? t('discover.fav_cut') : 'Favorite show cut • High engagement';
    }

    const text = `${ep.title || ''} ${ep.description || ''}`.toLowerCase();
    for (const tKey of profile.topTopics) {
      const topic = DISCOVER_AI_TOPICS[tKey];
      if (topic) {
        for (const kw of topic.keywords) {
          if (text.includes(kw)) {
            score += 2.5;
            if (!isResuming) {
              const focusLabel = typeof t === 'function' ? t(`taste.vibe.${tKey}`) : topic.shortLabel;
              whyNote = typeof t === 'function' ? `✦ ${t('discover.matches_focus', { focus: focusLabel })}` : `✦ Matches your ${topic.shortLabel} focus`;
            }
            break;
          }
        }
      }
    }

    libraryCandidates.push({ ep, score, whyNote });
  });

  libraryCandidates.sort((a, b) => b.score - a.score);
  const selectedLibraryEps = libraryCandidates.slice(0, 6);

  // 2. Fast In-Place DOM Update if shelves are already mounted and hero mode matches!
  const existingShelves = existingWrap ? existingWrap.querySelector('.discover-shelves-container') : null;
  const hasPersonaBanner = Boolean(existingWrap && existingWrap.querySelector('.discover-persona-banner'));
  if (!forceRebuild && existingWrap && existingShelves && (hasFeeds === hasPersonaBanner) && (showPostLoginOnboarding === hasOnboardingCard)) {
    updateDiscoverPersonaBanner(existingWrap, profile);
    updateDiscoverLibrarySection(existingWrap, selectedLibraryEps, hasFeeds);
    updateDiscoverFollowButtons(existingWrap);
    existingWrap.dataset.prerendered = 'hydrated';
    existingWrap.dataset.feedsKey = currentFeedsKey;
    return;
  }

  // 3. Gather External Recommendations outside library matching taste
  const externalCandidates = [];
  const unsubscribedCurated = CURATED_SCIENCE_FEEDS.filter(item => !state.feeds.includes(item.feed));

  unsubscribedCurated.forEach(show => {
    let score = 1.0;
    let matchedTopicLabel = 'Science';

    const showText = `${show.title} ${show.badge} ${show.topic}`.toLowerCase();
    for (const tKey of profile.topTopics) {
      const topic = DISCOVER_AI_TOPICS[tKey];
      if (topic) {
        if (show.topic === topic.key || topic.feedPatterns.some(p => showText.includes(p))) {
          score += 4.0;
          matchedTopicLabel = topic.shortLabel;
          break;
        }
      }
    }

    const whyNote = `Recommended companion for your ${matchedTopicLabel} taste`;
    externalCandidates.push({ show, score, whyNote });
  });

  externalCandidates.sort((a, b) => b.score - a.score);
  const selectedExternalShows = externalCandidates.slice(0, 6);

  // Narrative descriptions for sections
  const librarySectionNarrative = hasFeeds
    ? (typeof t === 'function'
        ? t('discover.library_narrative', { n: state.feeds.length })
        : `Curated unplayed gems and in-progress deep cuts from your ${state.feeds.length} subscribed shows, aligned with your current listening persona.`)
    : `Once you subscribe to shows, your personal unplayed deep cuts and backlog highlights will narrate here.`;

  const externalSectionNarrative = hasFeeds
    ? `Handpicked podcasts outside your current library, selected because their reporting depth directly complements your audio taste.`
    : `Curated starter shows from worldwide producers to introduce fresh perspectives and tune your profile.`;

  // Video sources (YouTube / YT Music) are invisible unless the account has Listener Pro.
  const showVideoSources = typeof isUserListenerPro === 'function' && isUserListenerPro();
  if (!showVideoSources && (state.searchSource === 'youtube' || state.searchSource === 'music')) {
    state.searchSource = 'all';
  }
  const activeSource = state.searchSource || 'all';

  container.innerHTML = `
    <div class="discover-view-wrap" data-prerendered="hydrated" data-feeds-key="${escapeHtml(currentFeedsKey)}">
      ${showPostLoginOnboarding ? `
      <div class="discover-onboarding-card" id="discover-post-login-onboarding">
        <div class="discover-onboarding-header">
          <div>
            <span class="discover-onboarding-eyebrow">${typeof t === 'function' ? t('discover.onboard_eyebrow') : 'cloud library connected'}</span>
            <h2 class="discover-onboarding-title">${typeof t === 'function' ? t('discover.onboard_title', { email: state.userEmail ? `, ${escapeHtml(state.userEmail)}` : '' }) : `Welcome${state.userEmail ? `, ${escapeHtml(state.userEmail)}` : ''} — pick how you want to start`}</h2>
          </div>
          <button type="button" class="discover-onboarding-dismiss" id="btn-dismiss-onboarding" title="dismiss" aria-label="dismiss">&times;</button>
        </div>
        <p class="discover-onboarding-body">${typeof t === 'function' ? t('discover.onboard_body') : 'Your cloud sync is active, and your library is currently empty. Add a few starter shows, import an OPML file from another app, or explore trending podcasts below.'}</p>
        <div class="discover-onboarding-actions">
          <button type="button" class="btn btn-primary btn-sm" id="btn-onboarding-starter-pack">${typeof t === 'function' ? t('discover.onboard_starter') : 'Add 3 Starter Podcasts'}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-onboarding-import-opml">${typeof t === 'function' ? t('discover.onboard_opml') : 'Import OPML'}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-onboarding-browse-trending">${typeof t === 'function' ? t('discover.onboard_trending') : 'Browse Trending'}</button>
        </div>
      </div>` : ''}
      ${!hasFeeds ? `
      <!-- Unified First-Time Visitor Hero (shown while library is empty) -->
      <div class="discover-welcome-manifesto" id="discover-welcome-manifesto">
        <div class="welcome-manifesto-main">
          <h2 class="welcome-manifesto-title">${typeof t === 'function' ? t('discover.welcome_title') : 'Your podcasts. No algorithm. No ads. No account required.'}</h2>
          <p class="welcome-manifesto-body">${typeof t === 'function' ? t('discover.welcome_body') : 'Anypod is a free, open-source podcast player that respects you. Open it, search any podcast, and start listening — no sign-up wall, no tracking, no data sold. Cloud sync is optional and the data you give us has an expiry date.'}</p>
        </div>
        <div class="welcome-manifesto-footer">
          <div class="persona-vibes">
            ${profile.vibes.map(v => {
              const label = typeof v === 'object' ? v.label : v;
              const target = typeof v === 'object' ? v.target : null;
              return `<span class="persona-vibe-chip ${target ? 'clickable' : ''}" ${target ? `data-target-shelf="${escapeHtml(target)}"` : ''}>${escapeHtml(label)}</span>`;
            }).join('')}
          </div>
          <div class="persona-stats">
            <span>${escapeHtml(profile.stats)}</span>
          </div>
        </div>
      </div>` : `
      <!-- AI Taste Persona Banner (shown once user has subscribed feeds) -->
      <div class="discover-persona-banner">
        <div class="persona-banner-header">
          <div class="persona-badge">
            <span class="persona-sparkle">✦</span>
            <span class="persona-badge-title">${typeof t === 'function' ? t('taste.title') : 'AI Taste Profile'}</span>
          </div>
          <button type="button" class="btn-recalibrate-taste" id="btn-recalibrate-taste" title="Recalibrate taste profile based on current library and history">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="23 4 23 10 17 10"></polyline>
              <polyline points="1 20 1 14 7 14"></polyline>
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
            </svg>
            <span>${typeof t === 'function' ? t('taste.recalibrate') : 'Recalibrate'}</span>
          </button>
        </div>
        <div class="persona-main">
          <h2 class="persona-title">${escapeHtml(profile.title)}</h2>
          <p class="persona-narrative">${escapeHtml(profile.narrative)}</p>
        </div>
        <div class="persona-footer">
          <div class="persona-vibes">
            ${profile.vibes.map(v => {
              const label = typeof v === 'object' ? v.label : v;
              const target = typeof v === 'object' ? v.target : null;
              return `<span class="persona-vibe-chip ${target ? 'clickable' : ''}" ${target ? `data-target-shelf="${escapeHtml(target)}"` : ''}>${escapeHtml(label)}</span>`;
            }).join('')}
          </div>
          <div class="persona-stats">
            <span>${escapeHtml(profile.stats)}</span>
            <span class="persona-engine-tag" title="Runs privately and locally on your device">${escapeHtml(profile.engineLabel)}</span>
          </div>
        </div>
      </div>`}

      <!-- Unified Multi-Source Search & Exploration -->
      <div class="discover-search-box">
        <div class="discover-search-controls">
          <div class="search-source-tabs" role="tablist" aria-label="Search source" aria-orientation="horizontal">
            <button type="button" role="tab" id="source-tab-all" class="source-tab ${state.searchSource === 'all' || !state.searchSource ? 'active' : ''}" data-source="all" aria-selected="${state.searchSource === 'all' || !state.searchSource ? 'true' : 'false'}" tabindex="${state.searchSource === 'all' || !state.searchSource ? '0' : '-1'}" aria-controls="empty-quick-results">${typeof t === 'function' ? t('discover.cat_all') : 'All'}</button>
            <button type="button" role="tab" id="source-tab-podcasts" class="source-tab ${state.searchSource === 'podcasts' ? 'active' : ''}" data-source="podcasts" aria-selected="${state.searchSource === 'podcasts' ? 'true' : 'false'}" tabindex="${state.searchSource === 'podcasts' ? '0' : '-1'}" aria-controls="empty-quick-results">${typeof t === 'function' ? t('discover.cat_podcasts') : 'Podcasts'}</button>
            <button type="button" role="tab" id="source-tab-audiobooks" class="source-tab ${activeSource === 'audiobooks' ? 'active' : ''}" data-source="audiobooks" aria-selected="${activeSource === 'audiobooks' ? 'true' : 'false'}" tabindex="${activeSource === 'audiobooks' ? '0' : '-1'}" aria-controls="empty-quick-results">${typeof t === 'function' ? t('discover.cat_audiobooks') : 'Audiobooks'}</button>
            ${showVideoSources ? `
            <button type="button" role="tab" id="source-tab-youtube" class="source-tab ${activeSource === 'youtube' ? 'active' : ''}" data-source="youtube" aria-selected="${activeSource === 'youtube' ? 'true' : 'false'}" tabindex="${activeSource === 'youtube' ? '0' : '-1'}" aria-controls="empty-quick-results">${typeof t === 'function' ? t('discover.cat_youtube') : 'YouTube'}</button>
            <button type="button" role="tab" id="source-tab-music" class="source-tab ${activeSource === 'music' ? 'active' : ''}" data-source="music" aria-selected="${activeSource === 'music' ? 'true' : 'false'}" tabindex="${activeSource === 'music' ? '0' : '-1'}" aria-controls="empty-quick-results">${typeof t === 'function' ? t('discover.cat_ytmusic') : 'YT Music'}</button>` : ''}
          </div>
          <form id="empty-quick-form" class="quick-add-form" action="javascript:void(0);">
            <div class="quick-add-input-wrap">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="quick-add-icon">
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
              <input type="text" id="empty-quick-input" placeholder="${typeof t === 'function' ? t('discover.search_placeholder') : (showVideoSources ? 'search podcasts, audiobooks, youtube, or paste url...' : 'search podcasts, audiobooks, or paste an rss link...')}" autocomplete="off">
              <button type="button" class="btn-discover-clear-search hidden" id="btn-discover-clear-search" title="clear">×</button>
              <button type="submit" class="btn btn-primary btn-quick-submit" id="btn-empty-quick-submit">${typeof t === 'function' ? t('discover.search_btn') : 'search / add'}</button>
            </div>
          </form>
        </div>
        <div class="empty-category-chips" id="empty-category-chips">
          <button type="button" class="category-chip" data-category="Audiobooks">${typeof t === 'function' ? t('discover.chip_audiobooks') : 'audiobooks'}</button>
          <button type="button" class="category-chip" data-category="Science">${typeof t === 'function' ? t('discover.chip_science') : 'science'}</button>
          <button type="button" class="category-chip" data-category="Music">${typeof t === 'function' ? t('discover.chip_music') : 'music'}</button>
          <button type="button" class="category-chip" data-category="Climate">${typeof t === 'function' ? t('discover.chip_climate') : 'climate &amp; planet'}</button>
          <button type="button" class="category-chip" data-category="Tech">${typeof t === 'function' ? t('discover.chip_tech') : 'tech &amp; ai'}</button>
          <button type="button" class="category-chip" data-category="History">${typeof t === 'function' ? t('discover.chip_history') : 'history'}</button>
          <button type="button" class="category-chip" data-category="News">${typeof t === 'function' ? t('discover.chip_news') : 'news'}</button>
          <button type="button" class="category-chip" data-category="Wissen DE">${typeof t === 'function' ? t('discover.chip_wissen') : 'wissen (de)'}</button>
        </div>
        <div id="empty-quick-results" class="quick-results-container"></div>
      </div>

      <div class="discover-opml-box">
        <div class="discover-opml-box-text">
          <span class="discover-opml-box-title">${typeof t === 'function' ? t('discover.opml_title') : 'Import OPML File'}</span>
          <span class="discover-opml-box-sub">${typeof t === 'function' ? t('discover.opml_subtitle') : 'Bring your subscriptions from Apple Podcasts, Pocket Casts, or AntennaPod'}</span>
        </div>
        <button class="btn btn-secondary btn-sm" id="btn-empty-opml-trigger">${typeof t === 'function' ? t('discover.import_opml') : 'Import OPML File'}</button>
      </div>

      <!-- Section 1: From Your Library -->
      ${hasFeeds && selectedLibraryEps.length > 0 ? `
        <div class="discover-section discover-library-section">
          <div class="discover-section-header">
            <div class="discover-section-title-wrap">
              <h3 class="discover-section-title">${typeof t === 'function' ? t('discover.rediscover') : 'Rediscover Your Library'}</h3>
              <span class="discover-section-pill">${typeof t === 'function' ? t('discover.from_shows_pill') : 'From Your Shows'}</span>
            </div>
            <p class="discover-section-narrative">${escapeHtml(librarySectionNarrative)}</p>
          </div>
          <div class="discover-narrative-grid" id="discover-library-grid"></div>
        </div>
      ` : ''}

      <!-- Section: Hot Shows To Discover -->
      ${lastPlayedFeeds.length > 0 ? `
        <div class="discover-section discover-recent-feeds-section">
          <div class="discover-section-header">
            <div class="discover-section-title-wrap">
              <h3 class="discover-section-title">${typeof t === 'function' ? t('discover.hot_shows') : 'Hot Shows To Discover'}</h3>
              <span class="discover-section-pill">${typeof t === 'function' ? t('discover.new_to_you', { n: lastPlayedFeeds.length }) : `New To You (${lastPlayedFeeds.length})`}</span>
            </div>
            <p class="discover-section-narrative">${typeof t === 'function' ? t('discover.hot_shows_desc') : 'Top recommended shows not yet in your library with 3-episode previews — tap to preview, subscribe (+ follow), or share with friends.'}</p>
          </div>
          <div class="feeds-grid discover-recent-feeds-grid" id="discover-recent-feeds-grid"></div>
        </div>
      ` : ''}

      <!-- Multi-Category Curated Shelves (7 Categories x 5 Featured Shows) -->
      <div id="discover-shelves-mount"></div>
    </div>
  `;

  // Mount shelves
  const shelvesMount = container.querySelector('#discover-shelves-mount');
  if (shelvesMount) {
    shelvesMount.replaceWith(renderDiscoverShelves());
  }

  // Populate dynamic cards
  const libGrid = container.querySelector('#discover-library-grid');
  if (libGrid && selectedLibraryEps.length > 0) {
    selectedLibraryEps.forEach(item => {
      const card = buildDiscoverEpisodeCard(item.ep, item.whyNote, false);
      libGrid.appendChild(card);
    });
  }

  const recentFeedsGrid = container.querySelector('#discover-recent-feeds-grid');
  if (recentFeedsGrid && lastPlayedFeeds.length > 0) {
    lastPlayedFeeds.forEach(url => {
      const card = buildDiscoverRecentFeedCard(url);
      if (card) recentFeedsGrid.appendChild(card);
    });
    if (typeof loadCuratedFeedEpisodes === 'function') {
      loadCuratedFeedEpisodes(recentFeedsGrid);
    }
  }

  if (_trendingCommunityShows.length === 0) {
    fetchTrendingCommunityShows().then(shows => {
      if (!shows || shows.length === 0) return;
      const grid = document.getElementById('discover-recent-feeds-grid');
      if (!grid) return;
      const updated = getHotUnsubscribedFeeds(10, profile);
      grid.innerHTML = '';
      updated.forEach(url => {
        const card = buildDiscoverRecentFeedCard(url);
        if (card) grid.appendChild(card);
      });
      if (typeof loadCuratedFeedEpisodes === 'function') {
        loadCuratedFeedEpisodes(grid);
      }
    });
  }

  // Wire events
  wireEmptyStateEvents(container);

  const recalibrateBtn = container.querySelector('#btn-recalibrate-taste');
  if (recalibrateBtn) {
    recalibrateBtn.addEventListener('click', (e) => {
      e.preventDefault();
      recalibrateBtn.style.opacity = '0.5';
      showToast(typeof t === 'function' ? t('toast.taste_recalibrated') : 'AI taste profile recalibrated against your library!');
      setTimeout(() => {
        _cachedTasteProfile = null;
        renderDiscover(true);
      }, 200);
    });
  }
}

let emptySearchDebounceTimer = null;

function wireEmptyStateEvents(targetRoot = document) {
  const normalizeUrl = (str) => {
    let u = str.trim();
    if ((u.startsWith('www.') || u.includes('youtube.com/') || u.includes('youtu.be/')) && !u.startsWith('http://') && !u.startsWith('https://')) {
      u = 'https://' + u;
    }
    return u;
  };

  const isDirectUrl = (str) => {
    const u = str.trim().toLowerCase();
    return u.startsWith('http://') || u.startsWith('https://') || u.startsWith('www.') || u.includes('youtube.com/') || u.includes('youtu.be/');
  };

  const quickForm = targetRoot.querySelector('#empty-quick-form');
  const quickInput = targetRoot.querySelector('#empty-quick-input');
  const quickSubmit = targetRoot.querySelector('#btn-empty-quick-submit');
  const quickResults = targetRoot.querySelector('#empty-quick-results');
  const clearSearchBtn = targetRoot.querySelector('#btn-discover-clear-search');
  const sourceTabs = targetRoot.querySelectorAll('.search-source-tabs .source-tab');

  // Wire Source Filter Tabs (All, Podcasts, YouTube, YT Music)
  if (sourceTabs.length > 0) {
    sourceTabs.forEach((tab, index) => {
      tab.addEventListener('click', () => {
        sourceTabs.forEach(t => {
          t.classList.remove('active');
          t.setAttribute('aria-selected', 'false');
          t.setAttribute('tabindex', '-1');
        });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
        tab.setAttribute('tabindex', '0');
        tab.focus();
        state.searchSource = tab.dataset.source || 'all';
        const raw = quickInput ? quickInput.value.trim() : '';
        if (raw && !isDirectUrl(raw) && quickResults) {
          executeUnifiedSearch(raw, state.searchSource, quickResults);
        }
      });

      // Keyboard navigation: ArrowLeft, ArrowRight, Home, End (W3C WAI-ARIA 1.2 tablist pattern)
      tab.addEventListener('keydown', (e) => {
        let newIdx = -1;
        if (e.key === 'ArrowRight') {
          newIdx = (index + 1) % sourceTabs.length;
        } else if (e.key === 'ArrowLeft') {
          newIdx = (index - 1 + sourceTabs.length) % sourceTabs.length;
        } else if (e.key === 'Home') {
          newIdx = 0;
        } else if (e.key === 'End') {
          newIdx = sourceTabs.length - 1;
        }

        if (newIdx !== -1) {
          e.preventDefault();
          sourceTabs[newIdx].click();
        }
      });
    });
  }

  // Wire Clear Search Button
  if (clearSearchBtn && quickInput) {
    clearSearchBtn.addEventListener('click', () => {
      quickInput.value = '';
      clearSearchBtn.classList.add('hidden');
      if (quickResults) quickResults.innerHTML = '';
      quickInput.focus();
    });
  }

  if (quickInput && quickForm) {
    quickInput.addEventListener('input', () => {
      const raw = quickInput.value.trim();
      if (clearSearchBtn) {
        clearSearchBtn.classList.toggle('hidden', !raw);
      }
      if (quickSubmit) {
        quickSubmit.textContent = isDirectUrl(raw)
          ? (typeof t === 'function' ? t('discover.add_feed_btn') : 'Add Feed')
          : (typeof t === 'function' ? t('discover.search_only_btn') : 'Search');
      }
      if (emptySearchDebounceTimer) clearTimeout(emptySearchDebounceTimer);
      if (!raw || raw.length < 2 || isDirectUrl(raw)) {
        if (quickResults) quickResults.innerHTML = '';
        return;
      }
      emptySearchDebounceTimer = setTimeout(() => {
        if (quickResults) executeUnifiedSearch(raw, state.searchSource || 'all', quickResults);
      }, 500);
    });

    quickForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = quickInput.value.trim();
      if (!raw) return;

      if (isDirectUrl(raw)) {
        const val = normalizeUrl(raw);
        const isYtUrl = val.includes('youtube.com/') || val.includes('youtu.be/');
        const userHasPro = typeof isUserListenerPro === 'function' ? isUserListenerPro() : Boolean(state.isListenerPro);

        if (isYtUrl && !userHasPro) {
          showToast(typeof t === 'function' ? t('toast.unsupported_link') : 'That link type is not supported. Paste a podcast RSS feed link instead.', 4000);
          return;
        }

        if (quickSubmit) {
          quickSubmit.textContent = typeof t === 'function' ? t('discover.adding') : 'adding...';
          quickSubmit.disabled = true;
        }
        try {
          const added = await addFeed(val);
          if (added) {
            const meta = state.feedMetadata[val] || {};
            if (meta.error) {
              showToast(typeof t === 'function' ? t('toast.feed_load_error', { error: meta.error }) : `Could not load feed: ${meta.error}`, 4000);
              if (quickSubmit) {
                quickSubmit.textContent = typeof t === 'function' ? t('discover.add_feed_btn') : 'Add Feed';
                quickSubmit.disabled = false;
              }
            } else {
              quickInput.value = '';
              if (quickResults) quickResults.innerHTML = '';
              const feedTitle = meta.title || 'podcast';
              const count = meta.episodesCount || (state.allEpisodes ? state.allEpisodes.filter(ep => ep.feedUrl === val).length : 0);
              showToast(typeof t === 'function' ? t('toast.subscribed_episodes', { title: feedTitle, n: count }) : `✓ Subscribed to "${feedTitle}" (${count} episodes)!`, 3500);
              if (quickSubmit) {
                quickSubmit.textContent = typeof t === 'function' ? t('discover.added_btn') : '✓ added';
                setTimeout(() => {
                  if (quickSubmit) {
                    quickSubmit.textContent = typeof t === 'function' ? t('discover.search_btn') : 'search / add';
                    quickSubmit.disabled = false;
                  }
                }, 2500);
              }
              if (typeof _currentView === 'function' && (_currentView().tab === 'discover' || state.feeds.length === 1)) {
                if (typeof navigateTo === 'function') {
                  navigateTo('timeline', null);
                }
              }
            }
          } else {
            if (quickSubmit) {
              quickSubmit.textContent = typeof t === 'function' ? t('discover.add_feed_btn') : 'Add Feed';
              quickSubmit.disabled = false;
            }
          }
        } catch (err) {
          showToast(typeof t === 'function' ? t('toast.add_feed_error', { error: err?.message || 'Network error' }) : `Error adding feed: ${err?.message || 'Network error'}`, 4000);
          if (quickSubmit) {
            quickSubmit.textContent = typeof t === 'function' ? t('discover.add_feed_btn') : 'Add Feed';
            quickSubmit.disabled = false;
          }
        }
      } else {
        if (emptySearchDebounceTimer) clearTimeout(emptySearchDebounceTimer);
        if (quickResults) executeUnifiedSearch(raw, state.searchSource || 'all', quickResults);
      }
    });
  }

  targetRoot.querySelector('#btn-empty-open-add')?.addEventListener('click', openAddModal);
  targetRoot.querySelector('#btn-empty-opml-trigger')?.addEventListener('click', () => elements.opmlFileInput?.click());

  const onboardingCard = targetRoot.querySelector('#discover-post-login-onboarding');
  if (onboardingCard) {
    const dismissOnboarding = () => {
      storage.setItem(getOnboardingDismissedKey(), '1');
      onboardingCard.remove();
      const wrap = targetRoot.querySelector('.discover-view-wrap');
      if (wrap) {
        wrap.dataset.feedsKey = (state.feeds && state.feeds.length > 0 ? state.feeds.join(',') : 'empty') + (typeof isUserListenerPro === 'function' && isUserListenerPro() ? ':pro' : '');
      }
    };
    onboardingCard.querySelector('#btn-dismiss-onboarding')?.addEventListener('click', dismissOnboarding);
    onboardingCard.querySelector('#btn-onboarding-import-opml')?.addEventListener('click', () => elements.opmlFileInput?.click());
    onboardingCard.querySelector('#btn-onboarding-browse-trending')?.addEventListener('click', () => {
      const shelvesEl = targetRoot.querySelector('.discover-shelves-container') || targetRoot.querySelector('#empty-quick-results');
      if (shelvesEl) shelvesEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    const starterBtn = onboardingCard.querySelector('#btn-onboarding-starter-pack');
    if (starterBtn) {
      starterBtn.addEventListener('click', async () => {
        const starters = (typeof CURATED_SCIENCE_FEEDS !== 'undefined' ? CURATED_SCIENCE_FEEDS : []).slice(0, 3);
        if (starters.length === 0 || typeof addFeed !== 'function') return;
        starterBtn.disabled = true;
        starterBtn.textContent = 'Adding…';
        for (const item of starters) {
          await addFeed(item.feed, item.title || '', item.artwork || '');
        }
        storage.setItem(getOnboardingDismissedKey(), '1');
        if (typeof showToast === 'function') showToast(typeof t === 'function' ? t('toast.starters_added', { n: starters.length }) : `Added ${starters.length} starter podcasts`);
        renderDiscover(true);
      });
    }
  }

  const emptyCatChips = targetRoot.querySelectorAll('#empty-category-chips .category-chip');
  if (emptyCatChips && quickInput && quickResults) {
    emptyCatChips.forEach(chip => {
      chip.addEventListener('click', () => {
        const cat = chip.dataset.category;
        quickInput.value = cat;
        if (clearSearchBtn) clearSearchBtn.classList.remove('hidden');
        if (quickSubmit) quickSubmit.textContent = typeof t === 'function' ? t('discover.search_only_btn') : 'search';
        executeUnifiedSearch(cat, state.searchSource || 'all', quickResults);
      });
    });
  }

  function wireDiscoverCards(scopeRoot) {
    if (!scopeRoot) return;
    // Wire discover show card clicks (open feed detail preview)
    scopeRoot.querySelectorAll('.discover-shelf-card, .discover-show-recommendation-card').forEach(card => {
      if (card.dataset.cardWired) return;
      card.dataset.cardWired = 'true';
      const feedUrl = card.dataset.feed;
      if (!feedUrl) return;
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn-discover-follow') || e.target.closest('.recent-ep-row')) return;
        if (typeof openFeedDetail === 'function') {
          openFeedDetail(feedUrl);
        }
      });
    });

    // Wire follow buttons on pre-rendered or dynamically rendered show cards
    scopeRoot.querySelectorAll('.btn-discover-follow').forEach(btn => {
      if (btn.dataset.wired) return;
      btn.dataset.wired = 'true';
      const card = btn.closest('[data-feed]');
      const feedUrl = card?.dataset.feed;
      if (!feedUrl) return;
      const subLabel = typeof t === 'function' ? t('card.subscribe') : 'Subscribe';
      const subbedLabel = typeof t === 'function' ? t('card.subscribed') : 'Subscribed';
      const unsubLabel = typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe';
      const addingLabel = typeof t === 'function' ? t('discover.adding') : 'Adding...';
      if (state.feeds && state.feeds.includes(feedUrl)) {
        btn.classList.remove('btn-primary');
        btn.classList.add('btn-secondary', 'is-subbed');
        btn.disabled = false;
        btn.innerHTML = `<span class="sub-label-default">${escapeHtml(subbedLabel)}</span><span class="sub-label-hover">${escapeHtml(unsubLabel)}</span>`;
      }
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (state.feeds && state.feeds.includes(feedUrl)) {
          if (typeof promptRemoveFeed === 'function') promptRemoveFeed(feedUrl);
          return;
        }
        btn.textContent = addingLabel;
        btn.disabled = true;
        try {
          const title = card.querySelector('.episode-title, h4')?.textContent || 'Podcast';
          const art = card.querySelector('.episode-artwork, .feed-art')?.src || '';
          await addFeed(feedUrl, title, art);
          btn.disabled = false;
          btn.classList.remove('btn-primary');
          btn.classList.add('btn-secondary', 'is-subbed');
          btn.innerHTML = `<span class="sub-label-default">${escapeHtml(subbedLabel)}</span><span class="sub-label-hover">${escapeHtml(unsubLabel)}</span>`;
          showToast(typeof t === 'function' ? t('toast.followed', { title }) : `Subscribed to ${title}!`);
        } catch (err) {
          btn.textContent = `+ ${subLabel}`;
          btn.disabled = false;
        }
      });
    });
  }

  function hydrateLazyShelf(shelfEl) {
    if (!shelfEl || shelfEl.dataset.lazyCards !== 'true') return;
    shelfEl.removeAttribute('data-lazy-cards');
    const catId = shelfEl.dataset.category;
    const track = shelfEl.querySelector('.discover-shelf-track');
    if (!catId || !track || track.children.length > 0) return;

    const categories = (typeof CURATED_CATEGORIES !== 'undefined') ? CURATED_CATEGORIES : [];
    const cat = categories.find(c => c.id === catId);
    if (!cat || !Array.isArray(cat.featured)) return;

    const frag = document.createDocumentFragment();
    cat.featured.forEach(show => {
      const card = buildDiscoverShowCard(show, show.whyNote || `✦ Curated ${cat.title} selection`, 2);
      card.classList.add('discover-shelf-card');
      frag.appendChild(card);
    });
    track.appendChild(frag);
    wireDiscoverCards(track);
    if (typeof loadCuratedArtworks === 'function') {
      loadCuratedArtworks(track);
    }
  }

  // Wire clickable vibe chips to hydrate (if lazy) and smooth-scroll to shelves
  targetRoot.querySelectorAll('.persona-vibe-chip[data-target-shelf]').forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      const targetId = chip.dataset.targetShelf;
      const shelfEl = document.getElementById(targetId);
      if (shelfEl) {
        hydrateLazyShelf(shelfEl);
        shelfEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });

  // Wire "See all 50" buttons
  targetRoot.querySelectorAll('.btn-shelf-see-all').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const catId = btn.dataset.category;
      if (catId) openCategoryCatalogModal(catId);
    });
  });

  // Wire horizontal shelf scroll buttons
  targetRoot.querySelectorAll('.btn-shelf-scroll').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const targetTrackId = btn.dataset.target;
      const track = document.getElementById(targetTrackId);
      if (!track) return;
      const shelfEl = track.closest('.discover-shelf');
      if (shelfEl) hydrateLazyShelf(shelfEl);
      const isLeft = btn.classList.contains('btn-shelf-scroll-left');
      track.scrollBy({ left: isLeft ? -300 : 300, behavior: 'smooth' });
    });
  });

  wireDiscoverCards(targetRoot);

  const lazyShelves = targetRoot.querySelectorAll('.discover-shelf[data-lazy-cards="true"]');
  if (renderDiscover._shelfObserver) {
    renderDiscover._shelfObserver.disconnect();
    renderDiscover._shelfObserver = null;
  }
  if (lazyShelves.length > 0) {
    if ('IntersectionObserver' in window) {
      let remaining = lazyShelves.length;
      const shelfObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (!entry.isIntersecting) return;
          shelfObserver.unobserve(entry.target);
          remaining--;
          hydrateLazyShelf(entry.target);
          if (remaining <= 0) {
            shelfObserver.disconnect();
            if (renderDiscover._shelfObserver === shelfObserver) {
              renderDiscover._shelfObserver = null;
            }
          }
        });
      }, { rootMargin: '400px 0px' });
      renderDiscover._shelfObserver = shelfObserver;
      lazyShelves.forEach(s => shelfObserver.observe(s));
    } else {
      lazyShelves.forEach(hydrateLazyShelf);
    }
  }

  if (typeof loadCuratedArtworks === 'function') {
    loadCuratedArtworks(targetRoot);
  }

  if (typeof loadCuratedFeedEpisodes === 'function') {
    loadCuratedFeedEpisodes(targetRoot);
  }

  if (targetRoot.querySelector('.starter-filter-pill') && typeof wireStarterSuggestionsEvents === 'function') {
    wireStarterSuggestionsEvents(targetRoot);
  }
}

