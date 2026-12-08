const CACHE_NAME = 'anypod-v24';
const AUDIO_CACHE_NAME = 'anypod-audio-v1';

const APP_SHELL = [
  '/',
  '/index.html',
  '/studio.html',
  '/dj.html',
  '/sets.html',
  '/style.css',
  '/style.min.css',
  '/app.min.js',
  '/player.min.js',
  '/fonts/outfit-latin.woff2',
  '/fonts/outfit-latin-ext.woff2',
  '/scripts/settings.js',
  '/shared/i18n.js',
  '/shared/activity.js',
  '/shared/formatters.js',
  '/shared/cover-art.js',
  '/shared/storage.js',
  '/shared/sync-bridge.js',
  '/shared/audio-utils.js',
  '/shared/studio-uploader.js',
  '/shared/install-manager.js',
  '/shared/ux-enhancements.js',
  '/app/01-state-and-dom.js',
  '/app/02-auth-and-sync.js',
  '/app/03-queue-favorites-downloads.js',
  '/app/04-feeds-and-discover.js',
  '/app/05-timeline-and-cards.js',
  '/app/06-audio-player.js',
  '/app/07-events-and-modals.js',
  '/app/08-waveform-and-ai.js',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png'
];

let cachedAudioUrls = new Set();

async function refreshAudioCacheKeys() {
  try {
    const cache = await caches.open(AUDIO_CACHE_NAME);
    const keys = await cache.keys();
    cachedAudioUrls = new Set(keys.map(k => k.url));
  } catch (_) {}
}

refreshAudioCacheKeys();

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        APP_SHELL.map((url) => cache.add(url).catch(() => {}))
      );
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME && key !== AUDIO_CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => refreshAudioCacheKeys())
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SYNC_AUDIO_CACHE') {
    refreshAudioCacheKeys();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 1. Audio handling:
  // - Cached offline audio must be served from cache (even for cross-origin URLs)
  // - ALL live online audio streams MUST bypass the Service Worker completely!
  //   Returning without calling event.respondWith lets the native browser engine stream
  //   directly. This prevents OS background sleep from killing the connection after 30-90s.
  const isAudioRequest = req.destination === 'audio' ||
    Boolean(req.headers.get('range')) ||
    url.pathname.endsWith('.mp3') ||
    url.pathname.endsWith('.m4a') ||
    url.pathname.endsWith('.aac') ||
    url.pathname.endsWith('.ogg') ||
    url.pathname.endsWith('.wav') ||
    url.pathname.includes('/audio-proxy') ||
    url.pathname.includes('/audio') ||
    url.searchParams.has('audioUrl') ||
    url.searchParams.has('url');

  if (isAudioRequest) {
    const isCachedOffline = url.searchParams.has('offline') || (typeof cachedAudioUrls !== 'undefined' && cachedAudioUrls.has(req.url));
    if (isCachedOffline) {
      event.respondWith(handleCachedAudioRequest(req));
      return;
    }
    // Live streaming audio: Return with NO event.respondWith() call.
    // This allows the native browser engine to stream byte ranges directly.
    return;
  }

  // 2. Only handle same-origin requests for static app shell assets
  // Cross-origin requests (e.g. iTunes, CDN images, external APIs) must bypass the SW!
  if (url.origin !== self.location.origin) {
    return;
  }

  // 3. API requests bypass the SW
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  if (url.pathname.startsWith('/shared/locales/') && url.pathname.endsWith('.json')) {
    event.respondWith(handleLocaleRequest(req, event));
    return;
  }

  event.respondWith(handleStaticRequest(req));
});

async function handleCachedAudioRequest(req) {
  try {
    const audioCache = await caches.open(AUDIO_CACHE_NAME);
    const cleanUrlObj = new URL(req.url);
    cleanUrlObj.searchParams.delete('offline');
    const cleanUrl = cleanUrlObj.toString();

    const cachedResponse = (await audioCache.match(cleanUrl)) || (await audioCache.match(req.url));
    if (cachedResponse) {
      return servePartialAudio(req, cachedResponse);
    }
    return await fetch(req);
  } catch (err) {
    return new Response(null, { status: 504, statusText: 'Gateway Timeout (Offline)' });
  }
}

async function servePartialAudio(req, cachedResponse) {
  const rangeHeader = req.headers.get('range');
  if (!rangeHeader) {
    const headers = new Headers(cachedResponse.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    return new Response(cachedResponse.body, {
      status: cachedResponse.status,
      statusText: cachedResponse.statusText,
      headers
    });
  }

  const blob = await cachedResponse.blob();
  const total = blob.size;
  const parts = rangeHeader.replace(/bytes=/i, '').trim().split('-');
  const rawStart = parts[0];
  const rawEnd = parts[1];

  let start = 0;
  let end = total - 1;

  if (rawStart === '' && rawEnd !== '') {
    // Suffix range: bytes=-N
    const suffixLen = parseInt(rawEnd, 10);
    if (!isNaN(suffixLen) && suffixLen > 0) {
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    }
  } else {
    start = parseInt(rawStart, 10) || 0;
    end = rawEnd ? parseInt(rawEnd, 10) : total - 1;
  }

  if (isNaN(start) || isNaN(end) || start < 0 || start >= total || end < start) {
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers: {
        'Content-Range': `bytes */${total}`,
        'Access-Control-Allow-Origin': '*'
      }
    });
  }

  const boundedEnd = Math.max(start, Math.min(end, total - 1));
  const chunk = blob.slice(start, boundedEnd + 1);

  return new Response(chunk, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${boundedEnd}/${total}`,
      'Content-Length': String(chunk.size),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

async function handleLocaleRequest(req, event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);

  const networkPromise = fetch(req)
    .then((networkResponse) => {
      if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
        cache.put(req, networkResponse.clone());
      }
      return networkResponse;
    })
    .catch(() => null);

  if (cached) {
    if (event && typeof event.waitUntil === 'function') {
      event.waitUntil(networkPromise);
    }
    return cached;
  }

  const networkResponse = await networkPromise;
  if (networkResponse) return networkResponse;

  return new Response('Locale unavailable', {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'text/plain' }
  });
}

async function handleStaticRequest(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);

  try {
    const networkResponse = await fetch(req);
    if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
      cache.put(req, networkResponse.clone());
    }
    return networkResponse;
  } catch (err) {
    if (cached) return cached;
    const ignoredSearchMatch = await cache.match(req, { ignoreSearch: true });
    if (ignoredSearchMatch) return ignoredSearchMatch;
    if (req.mode === 'navigate') {
      try {
        const url = new URL(req.url);
        if (url.pathname.startsWith('/studio')) {
          const studioFallback = await cache.match('/studio.html');
          if (studioFallback) return studioFallback;
        }
        if (url.pathname.startsWith('/dj')) {
          const djFallback = await cache.match('/dj.html');
          if (djFallback) return djFallback;
        }
        if (url.pathname.startsWith('/sets')) {
          const setsFallback = await cache.match('/sets.html');
          if (setsFallback) return setsFallback;
        }
      } catch (_) {}
      const fallback = (await cache.match('/')) || (await cache.match('/index.html'));
      if (fallback) return fallback;
    }
    return new Response('Network unavailable', {
      status: 503,
      statusText: 'Service Unavailable',
      headers: { 'Content-Type': 'text/plain' }
    });
  }
}
