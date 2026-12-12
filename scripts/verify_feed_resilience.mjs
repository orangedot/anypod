import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import {
  normalizeFeedTargetUrl,
  buildCanonicalFeedCacheRequest,
  handleCachedFeedRequest,
  FEED_CACHE_VERSION
} from '../functions/api/feed-cache.js';
import {
  parsePodcastXml,
  decodeEntitiesFast
} from '../functions/api/feed.js';
import {
  onRequest as audioProxyOnRequest,
  decodeProxyTargetUrl,
  isAllowedMediaContentType
} from '../functions/api/audio-proxy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDir = path.resolve(__dirname, '..');
const distDir = path.join(appDir, 'public', 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
};

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chrome executable found');
}

function loadClientFeedResilienceHelpers() {
  const src = fs.readFileSync(path.join(appDir, 'public', 'app', '04-feeds-and-discover.js'), 'utf8');
  const startMarker = 'const CLOUDFLARE_FEED_TTL_MS =';
  const endMarker = 'function parsePodcastXmlClient(';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Could not locate helper slice in 04-feeds-and-discover.js');
  const slice = src.slice(startIdx, endIdx);
  const context = {
    console,
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Set,
    Map,
    Promise,
    Error,
    TypeError,
    setTimeout,
    clearTimeout,
    storage: { getItem: () => null, setItem: () => {} },
    state: {},
    renderDiscoverTopics: () => {}
  };
  vm.runInNewContext(
    `${slice}\nglobalThis.__helpers = { normalizeFeedUrlForDedup, getEffectiveFeedTtlMs, shouldSkipFeedByTtl, parseRetryAfterHeaderMs, createFeedFetchScheduler, executeFetchWithRetry, deduplicateFeedFetch, mergeEpisodesNonDestructive };`,
    context
  );
  return context.__helpers;
}

async function runClientUnitTests() {
  const h = loadClientFeedResilienceHelpers();

  let virtualNow = 10000;
  const virtualTimers = [];
  let timerIdSeq = 0;
  let flushScheduled = false;
  const dispatchTimes = [];
  const retrySleeps = [];
  let inFlight = 0;
  let maxObservedInFlight = 0;
  const attemptsPerFeed = new Map();

  const flushVirtualClock = () => {
    flushScheduled = false;
    if (virtualTimers.length === 0) return;
    virtualTimers.sort((a, b) => (a.at - b.at) || (a.id - b.id));
    const next = virtualTimers.shift();
    if (next.at > virtualNow) virtualNow = next.at;
    next.resolve();
    if (virtualTimers.length > 0 && !flushScheduled) {
      flushScheduled = true;
      setTimeout(flushVirtualClock, 0);
    }
  };

  const sleepWithVirtualClock = (ms) => new Promise((resolve) => {
    virtualTimers.push({ at: virtualNow + Math.max(0, ms), id: ++timerIdSeq, resolve });
    if (!flushScheduled) {
      flushScheduled = true;
      setTimeout(flushVirtualClock, 0);
    }
  });

  const scheduler = h.createFeedFetchScheduler({
    concurrency: 2,
    jitterMs: 150,
    nowFn: () => virtualNow,
    sleepFn: sleepWithVirtualClock
  });

  const failingFeeds = new Set(['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7']);
  const feedIds = Array.from({ length: 12 }, (_, idx) => `f${idx + 1}`);

  await Promise.all(
    feedIds.map((id) =>
      h.executeFetchWithRetry(
        async () => {
          inFlight++;
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
          dispatchTimes.push(virtualNow);
          const attempt = (attemptsPerFeed.get(id) || 0) + 1;
          attemptsPerFeed.set(id, attempt);
          await sleepWithVirtualClock(20);
          inFlight--;
          if (failingFeeds.has(id) && attempt === 1) {
            return {
              status: 503,
              ok: false,
              headers: new Headers(id === 'f7' ? { 'Retry-After': '2' } : {})
            };
          }
          return { status: 200, ok: true, headers: new Headers() };
        },
        {
          scheduleFn: scheduler.schedule,
          nowFn: () => virtualNow,
          sleepFn: async (ms) => {
            retrySleeps.push(ms);
            await sleepWithVirtualClock(ms);
          }
        }
      )
    )
  );

  assert.ok(maxObservedInFlight <= 2, `Expected max active <= 2, got ${maxObservedInFlight}`);
  for (let i = 1; i < dispatchTimes.length; i++) {
    const delta = dispatchTimes[i] - dispatchTimes[i - 1];
    assert.ok(delta >= 150, `Expected >= 150ms jitter between dispatches, got ${delta}ms at index ${i}`);
  }
  assert.ok(retrySleeps.includes(1000), 'Expected 1000ms first retry backoff');
  assert.ok(retrySleeps.includes(2000), 'Expected Retry-After header (2s -> 2000ms) to be honored');
  for (const id of failingFeeds) {
    assert.equal(attemptsPerFeed.get(id), 2, `Feed ${id} should recover on 2nd attempt`);
  }

  const secondFailureAttempts = [];
  let twoRetryCalls = 0;
  await h.executeFetchWithRetry(
    async () => {
      twoRetryCalls++;
      return { status: 503, ok: false, headers: new Headers() };
    },
    {
      scheduleFn: (fn) => fn(),
      sleepFn: async (ms) => {
        secondFailureAttempts.push(ms);
      }
    }
  );
  assert.equal(twoRetryCalls, 3);
  assert.deepEqual(secondFailureAttempts, [1000, 3000]);

  let permanentCalls = 0;
  const res404 = await h.executeFetchWithRetry(
    async () => {
      permanentCalls++;
      return { status: 404, ok: false, headers: new Headers() };
    },
    { scheduleFn: (fn) => fn(), sleepFn: async () => {} }
  );
  assert.equal(res404.status, 404);
  assert.equal(permanentCalls, 1, 'Permanent 404 must not retry');

  let perm410Calls = 0;
  const res410 = await h.executeFetchWithRetry(
    async () => {
      perm410Calls++;
      return { status: 410, ok: false, headers: new Headers() };
    },
    { scheduleFn: (fn) => fn(), sleepFn: async () => {} }
  );
  assert.equal(res410.status, 410);
  assert.equal(perm410Calls, 1, 'Permanent 410 must not retry');

  const dedupMap = new Map();
  let dedupFetchCount = 0;
  const work = async () => {
    dedupFetchCount++;
    await new Promise(r => setTimeout(r, 10));
    return { feedData: { title: 'Shared' } };
  };
  const [d1, d2, d3] = await Promise.all([
    h.deduplicateFeedFetch('https://Example.com/feed.xml?b=2&utm_source=rss&a=1', work, dedupMap),
    h.deduplicateFeedFetch('https://example.com/feed.xml?a=1&b=2', work, dedupMap),
    h.deduplicateFeedFetch('https://example.com/feed.xml?a=1&b=2&cb=999', work, dedupMap)
  ]);
  assert.equal(dedupFetchCount, 1, 'Concurrent normalized duplicate requests must share one in-flight promise');
  assert.equal(d1, d2);
  assert.equal(d2, d3);

  const now = 1_700_000_000_000;
  const freshMeta = { lastFetchedAt: now - 10 * 60 * 1000, episodesCount: 25 };
  assert.equal(h.shouldSkipFeedByTtl(freshMeta, 25, false, now), true, '10m old feed should skip auto-refresh');
  assert.equal(h.shouldSkipFeedByTtl(freshMeta, 25, true, now), false, 'Manual force refresh should bypass 30m TTL');
  const staleMeta = { lastFetchedAt: now - 31 * 60 * 1000, episodesCount: 25, syncStats: { adaptiveTtlMs: 1000 } };
  assert.equal(h.shouldSkipFeedByTtl(staleMeta, 25, false, now), false, '31m old feed should refresh even with small adaptiveTtl');

  const existing210 = Array.from({ length: 210 }, (_, idx) => ({
    guid: `guid-${210 - idx}`,
    title: `Old Title ${210 - idx}`,
    pubDate: new Date(now - idx * 86400000).toUTCString(),
    timestamp: now - idx * 86400000,
    audioUrl: `https://cdn.example.com/ep-${210 - idx}.mp3`,
    feedUrl: 'https://feeds.example.com/show.xml',
    position: idx === 100 ? 450 : undefined,
    isFavorite: idx === 180 ? true : undefined,
    favoritedAt: idx === 180 ? 123456 : undefined,
    isDownloaded: idx === 5 ? true : undefined,
    downloadedAt: idx === 5 ? 654321 : undefined,
    isPlayed: idx === 190 ? true : undefined
  }));
  const incoming60 = Array.from({ length: 60 }, (_, idx) => ({
    guid: `guid-${210 - idx}`,
    title: `Updated Title ${210 - idx}`,
    pubDate: new Date(now - idx * 86400000).toUTCString(),
    timestamp: now - idx * 86400000,
    audioUrl: `https://cdn.example.com/ep-${210 - idx}.mp3`,
    feedUrl: 'https://feeds.example.com/show.xml'
  }));
  const merged = h.mergeEpisodesNonDestructive(existing210, incoming60);
  assert.equal(merged.length, 210, 'Non-destructive merge must keep all 210 historical episodes');
  const updatedTop = merged.find(e => e.guid === 'guid-210');
  assert.equal(updatedTop.title, 'Updated Title 210');
  const keptDownloaded = merged.find(e => e.guid === 'guid-205');
  assert.equal(keptDownloaded.isDownloaded, true);
  assert.equal(keptDownloaded.downloadedAt, 654321);
  const keptHistoricPos = merged.find(e => e.guid === 'guid-110');
  assert.equal(keptHistoricPos.position, 450);
  const keptHistoricFav = merged.find(e => e.guid === 'guid-30');
  assert.equal(keptHistoricFav.isFavorite, true);
  assert.equal(keptHistoricFav.favoritedAt, 123456);
  const keptHistoricPlayed = merged.find(e => e.guid === 'guid-20');
  assert.equal(keptHistoricPlayed.isPlayed, true);
  for (let i = 1; i < merged.length; i++) {
    assert.ok(merged[i - 1].timestamp >= merged[i].timestamp, 'Merged episodes must remain sorted desc');
  }

  const noGuidExisting = [{
    title: 'Ep Without Guid',
    audioUrl: 'https://cdn.example.com/no-guid.mp3?token=abc',
    pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT',
    timestamp: Date.parse('Mon, 01 Jan 2024 00:00:00 GMT'),
    isFavorite: true
  }];
  const noGuidIncoming = [{
    title: 'Ep Without Guid Updated',
    audioUrl: 'https://CDN.example.com/no-guid.mp3?token=xyz',
    pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT',
    timestamp: Date.parse('Mon, 01 Jan 2024 00:00:00 GMT')
  }];
  const noGuidMerged = h.mergeEpisodesNonDestructive(noGuidExisting, noGuidIncoming);
  assert.equal(noGuidMerged.length, 1);
  assert.equal(noGuidMerged[0].title, 'Ep Without Guid Updated');
  assert.equal(noGuidMerged[0].isFavorite, true);
}

async function runWorkerCacheUnitTests() {
  const normA = normalizeFeedTargetUrl('HTTP://Feeds.Example.COM/rss.xml?b=2&utm_campaign=x&a=1&_=99');
  const normB = normalizeFeedTargetUrl('http://feeds.example.com/rss.xml?a=1&b=2');
  assert.equal(normA, normB);

  const reqA = buildCanonicalFeedCacheRequest('http://anypod.org/api/feed?url=x&raw=1', normA, new URLSearchParams('raw=1'));
  const reqB = buildCanonicalFeedCacheRequest('https://anypod.org/api/feed?raw=1&url=y', normB, new URLSearchParams('raw=1'));
  assert.equal(reqA.url, reqB.url);
  assert.ok(reqA.url.startsWith('https://'), 'Canonical cache key must use https://');

  const store = new Map();
  const mockCache = {
    async match(key) {
      const stored = store.get(key.url);
      if (!stored) return undefined;
      return stored.clone();
    },
    async put(key, res) {
      const buf = await res.text();
      store.set(key.url, new Response(buf, { status: res.status, headers: res.headers }));
    }
  };

  let fakeNow = 1_700_000_000_000;
  let upstreamCount = 0;
  let bgPromises = [];
  const waitUntil = (p) => {
    bgPromises.push(p);
  };
  const inFlightMap = new Map();

  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      handleCachedFeedRequest({
        cache: mockCache,
        cacheKey: reqA,
        coalesceKey: `raw:${normA}`,
        waitUntil,
        nowFn: () => fakeNow,
        inFlightMap,
        fetchUpstreamBuffered: async () => {
          upstreamCount++;
          await new Promise(r => setTimeout(r, 15));
          return {
            status: 200,
            headers: { 'Content-Type': 'application/xml' },
            body: '<rss version="2.0"><channel><title>Coalesced</title></channel></rss>',
            cacheable: true,
            staleErrorEligible: false
          };
        }
      })
    )
  );
  await Promise.all(bgPromises);
  bgPromises = [];

  assert.equal(upstreamCount, 1, '5 simultaneous callers must trigger only 1 upstream fetch');
  for (const r of responses) {
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('X-Cache'), 'MISS');
    assert.ok((await r.text()).includes('Coalesced'));
  }

  fakeNow += 120 * 1000;
  const hitRes = await handleCachedFeedRequest({
    cache: mockCache,
    cacheKey: reqA,
    coalesceKey: `raw:${normA}`,
    waitUntil,
    nowFn: () => fakeNow,
    inFlightMap,
    fetchUpstreamBuffered: async () => {
      upstreamCount++;
      throw new Error('Should not hit upstream during fresh cache window');
    }
  });
  assert.equal(hitRes.headers.get('X-Cache'), 'HIT');
  assert.equal(upstreamCount, 1);

  fakeNow += 400 * 1000;
  const staleRes = await handleCachedFeedRequest({
    cache: mockCache,
    cacheKey: reqA,
    coalesceKey: `raw:${normA}`,
    waitUntil,
    nowFn: () => fakeNow,
    inFlightMap,
    fetchUpstreamBuffered: async () => {
      upstreamCount++;
      return {
        status: 200,
        headers: { 'Content-Type': 'application/xml' },
        body: '<rss version="2.0"><channel><title>Revalidated</title></channel></rss>',
        cacheable: true,
        staleErrorEligible: false
      };
    }
  });
  assert.equal(staleRes.headers.get('X-Cache'), 'STALE');
  await Promise.all(bgPromises);
  bgPromises = [];
  assert.equal(upstreamCount, 2, 'Stale window should trigger background revalidation');
  assert.ok((await staleRes.text()).includes('Coalesced'));

  fakeNow += 2000 * 1000;
  const staleErrRes = await handleCachedFeedRequest({
    cache: mockCache,
    cacheKey: reqA,
    coalesceKey: `raw:${normA}`,
    waitUntil,
    nowFn: () => fakeNow,
    inFlightMap,
    fetchUpstreamBuffered: async () => {
      upstreamCount++;
      return {
        status: 503,
        headers: {},
        body: 'Upstream HTTP 503',
        cacheable: false,
        staleErrorEligible: true
      };
    }
  });
  assert.equal(staleErrRes.status, 200);
  assert.equal(staleErrRes.headers.get('X-Cache'), 'STALE-ERROR');
  assert.ok((await staleErrRes.text()).includes('Revalidated'));
}

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/api/feed') {
        const target = reqUrl.searchParams.get('url') || '';
        if (target.includes('cached.rss')) {
          res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Cached Archive Show</title><item><title>Latest Ep</title><guid>cached-ep-417</guid><pubDate>Tue, 01 Dec 2026 12:00:00 GMT</pubDate><enclosure url="https://cdn.example.com/417.mp3" type="audio/mpeg" length="1024"/></item></channel></rss>');
          return;
        }
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Upstream HTTP 503');
        return;
      }
      const reqPath = reqUrl.pathname;
      let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function runUiVerification(baseUrl, theme) {
  const browser = await puppeteer.launch({
    executablePath: findChromeExecutable(),
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 860 });
    await page.evaluateOnNewDocument((selectedTheme) => {
      localStorage.clear();
      localStorage.setItem('anypod_theme', selectedTheme);
      const cachedFeed = 'https://feeds.example.com/cached.rss';
      const emptyFeed = 'https://feeds.example.com/empty-broken.rss';
      localStorage.setItem('anypod_feeds', JSON.stringify([cachedFeed, emptyFeed]));
      localStorage.setItem('anypod_cached_metadata', JSON.stringify({
        [cachedFeed]: {
          title: 'Cached Archive Show',
          artwork: '',
          episodesCount: 418,
          corsBlocked: true,
          lastFetchedAt: Date.now(),
          error: 'HTTP 503',
          errorStatus: 503
        },
        [emptyFeed]: {
          title: 'Zero Cached Show',
          artwork: '',
          episodesCount: 0,
          corsBlocked: true,
          lastFetchedAt: Date.now(),
          error: 'HTTP 503',
          errorStatus: 503
        }
      }));
      const eps = Array.from({ length: 418 }, (_, i) => ({
        guid: `cached-ep-${i}`,
        title: `Episode ${i}`,
        pubDate: 'Mon, 30 Nov 2026 12:00:00 GMT',
        timestamp: 1796040000000 - i * 3600000,
        audioUrl: `https://cdn.example.com/${i}.mp3`,
        duration: '12:00',
        feedUrl: cachedFeed,
        podcastTitle: 'Cached Archive Show'
      }));
      localStorage.setItem('anypod_cached_episodes', JSON.stringify(eps));
    }, theme);

    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle2' });
    await page.evaluate(() => {
      if (typeof navigateTo === 'function') navigateTo('feeds');
      if (typeof renderFeedsGrid === 'function') renderFeedsGrid();
    });
    await page.waitForSelector('.feed-card[data-card-key="https://feeds.example.com/cached.rss"]');

    const uiResult = await page.evaluate(() => {
      const cachedCard = document.querySelector('.feed-card[data-card-key="https://feeds.example.com/cached.rss"]');
      const emptyCard = document.querySelector('.feed-card[data-card-key="https://feeds.example.com/empty-broken.rss"]');
      const warnBtn = cachedCard.querySelector('.feed-stale-warning-btn');
      const warnColor = warnBtn ? getComputedStyle(warnBtn).color : '';
      const fatalEl = emptyCard.querySelector('.feed-fatal-error');
      const retryBtn = emptyCard.querySelector('.feed-retry-btn');
      return {
        cachedText: cachedCard.querySelector('.feed-info p')?.textContent || '',
        cachedFatal: Boolean(cachedCard.querySelector('.feed-fatal-error')),
        warnTitle: warnBtn?.getAttribute('title') || '',
        warnAria: warnBtn?.getAttribute('aria-label') || '',
        warnColor,
        fatalText: fatalEl?.textContent || '',
        hasRetryBtn: Boolean(retryBtn)
      };
    });

    assert.ok(uiResult.cachedText.includes('418 episodes'), `[${theme}] Expected cached card to show 418 episodes, got "${uiResult.cachedText}"`);
    assert.equal(uiResult.cachedFatal, false, `[${theme}] Cached feed on 503 must not show fatal red state`);
    assert.ok(uiResult.warnTitle.includes('Refresh failed (HTTP 503) · Showing cached episodes'));
  const normalizedCheck = await page.evaluate(() => {
    const ep = {
      guid: 'patreon-ep-1',
      title: 'Patreon Signed Ep',
      audioUrl: 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&amp;token-time=1797552000',
      enclosureUrl: 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&amp;token-time=1797552000'
    };
    const resolved = typeof resolvePlayableAudioUrl === 'function' ? resolvePlayableAudioUrl(ep) : '';
    return {
      resolved,
      audioUrlAfter: ep.audioUrl,
      enclosureUrlAfter: ep.enclosureUrl
    };
  });
  assert.equal(normalizedCheck.resolved, 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&token-time=1797552000');
  assert.equal(normalizedCheck.audioUrlAfter, 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&token-time=1797552000');
  assert.equal(normalizedCheck.enclosureUrlAfter, 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&token-time=1797552000');
    assert.ok(uiResult.warnAria.includes('Refresh failed (HTTP 503) · Showing cached episodes'));
    assert.notEqual(uiResult.warnColor, 'rgb(239, 68, 68)', `[${theme}] Stale warning must remain muted, not bright red`);
    assert.equal(uiResult.fatalText, 'HTTP 503', `[${theme}] Zero-cached feed must show HTTP 503 fatal error`);
    assert.equal(uiResult.hasRetryBtn, true, `[${theme}] Zero-cached feed must expose retry button`);

    await page.click('.feed-card[data-card-key="https://feeds.example.com/cached.rss"] .feed-stale-warning-btn');
    await page.waitForFunction(() => {
      const card = document.querySelector('.feed-card[data-card-key="https://feeds.example.com/cached.rss"]');
      return card && !card.querySelector('.feed-stale-warning-btn');
    }, { timeout: 5000 });

    const afterRetryText = await page.$eval(
      '.feed-card[data-card-key="https://feeds.example.com/cached.rss"] .feed-info p',
      el => el.textContent
    );
    assert.ok(afterRetryText.includes('418 episodes'), `[${theme}] Retrying cached feed must retain all 418 episodes`);
  } finally {
    await browser.close();
  }
}

async function runXmlEntityAndProxyTests() {
  const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Patreon &amp; Friends &apos;Show&apos;</title>
    <link>https://patreon.com/show?a=1&amp;b=2</link>
    <itunes:image href="https://c10.patreonusercontent.com/art.jpg?token-hash=art1&amp;token-time=1797552000" />
    <item>
      <guid>patreon-1</guid>
      <title>Episode &quot;One&quot; &amp; Two</title>
      <pubDate>Tue, 01 Dec 2026 12:00:00 GMT</pubDate>
      <itunes:image href="https://c10.patreonusercontent.com/ep.jpg?w=400&amp;t=123" />
      <enclosure url="https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&amp;token-time=1797552000" type="audio/mpeg" length="1024" />
    </item>
  </channel>
</rss>`;

  const parsed = parsePodcastXml(sampleRss, 'https://patreon.com/rss?auth=tok&type=feed', 'https://patreon.com/rss?auth=tok&type=feed');
  assert.equal(parsed.title, "Patreon & Friends 'Show'");
  assert.equal(parsed.link, 'https://patreon.com/show?a=1&b=2');
  assert.equal(parsed.artwork, 'https://c10.patreonusercontent.com/art.jpg?token-hash=art1&token-time=1797552000');
  assert.equal(parsed.episodes.length, 1);
  assert.equal(parsed.episodes[0].audioUrl, 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&token-time=1797552000');
  assert.equal(parsed.episodes[0].audioUrl.includes('&amp;'), false);
  assert.equal(parsed.episodes[0].artwork, 'https://c10.patreonusercontent.com/ep.jpg?w=400&t=123');
  assert.equal(parsed.episodes[0].title, 'Episode "One" & Two');
  assert.equal(decodeEntitiesFast('a&#38;b&#x26;c&apos;d'), "a&b&c'd");

  const versionedReq = buildCanonicalFeedCacheRequest(
    'https://anypod.org/api/feed?url=https%3A%2F%2Fpatreon.com%2Frss',
    'https://patreon.com/rss',
    new URLSearchParams('')
  );
  assert.equal(new URL(versionedReq.url).searchParams.get('v'), FEED_CACHE_VERSION);
  assert.equal(FEED_CACHE_VERSION, 'v2');

  const stateDomSrc = fs.readFileSync(path.join(appDir, 'public', 'app', '01-state-and-dom.js'), 'utf8');
  const decodeStart = stateDomSrc.indexOf('function decodeXmlEntities(');
  const decodeEnd = stateDomSrc.indexOf('function _setLruCache(');
  assert.ok(decodeStart !== -1 && decodeEnd > decodeStart);
  const stateDomSlice = stateDomSrc.slice(decodeStart, decodeEnd);

  const playerSrc = fs.readFileSync(path.join(appDir, 'public', 'app', '06-audio-player.js'), 'utf8');
  const playerStart = playerSrc.indexOf('function resolveCleanEpisodeAudioUrl(');
  const playerEnd = playerSrc.indexOf('function ensureAudioPool(');
  assert.ok(playerStart !== -1 && playerEnd > playerStart);
  const playerSlice = playerSrc.slice(playerStart, playerEnd);

  const clientCtx = {
    URL,
    Blob,
    window: { location: { protocol: 'https:' } },
    state: { downloadedEpisodes: {}, voiceBoost: true, experimentalSettings: { enableVoiceBoost: true } },
    notifyManualSeek: () => {},
    isPrematureEnded: () => false,
    resolveEpisodeMetadataDuration: () => 0
  };
  vm.runInNewContext(
    `${stateDomSlice}\n${playerSlice}\nglobalThis.__out = { resolvePlayableAudioUrl, buildAudioProxyUrl, resolveAudioStreamConfig };`,
    clientCtx
  );

  const persistedEp = {
    guid: 'persisted-patreon-1',
    audioUrl: 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&amp;token-time=1797552000',
    enclosureUrl: 'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&amp;token-time=1797552000'
  };
  const proxyUrl = clientCtx.__out.buildAudioProxyUrl(persistedEp);
  assert.equal(
    proxyUrl,
    '/api/audio-proxy?url=https%3A%2F%2Fc10.patreonusercontent.com%2Flive%2F1.mp3%3Ftoken-hash%3Dabc%26token-time%3D1797552000'
  );
  assert.equal(proxyUrl.includes('%26amp%3B'), false);
  const streamCfg = clientCtx.__out.resolveAudioStreamConfig({
    guid: 'persisted-patreon-2',
    audioUrl: 'https://c10.patreonusercontent.com/live/2.mp3?token-hash=def&amp;token-time=1797552001'
  });
  assert.equal(
    streamCfg.streamUrl,
    '/api/audio-proxy?url=https%3A%2F%2Fc10.patreonusercontent.com%2Flive%2F2.mp3%3Ftoken-hash%3Ddef%26token-time%3D1797552001'
  );

  assert.equal(
    decodeProxyTargetUrl('https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&amp;token-time=1797552000'),
    'https://c10.patreonusercontent.com/live/1.mp3?token-hash=abc&token-time=1797552000'
  );
  assert.equal(isAllowedMediaContentType('binary/octet-stream'), true);
  assert.equal(isAllowedMediaContentType('audio/mpeg'), true);
  assert.equal(isAllowedMediaContentType('application/xml'), false);
  assert.equal(isAllowedMediaContentType('text/html; charset=utf-8'), false);

  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  let cancelCount = 0;
  try {
    globalThis.fetch = async (url) => {
      fetchedUrls.push(url);
      if (url.includes('mode=binary206')) {
        return new Response('MP3DATA', {
          status: 206,
          headers: { 'Content-Type': 'binary/octet-stream', 'Content-Range': 'bytes 0-6/100' }
        });
      }
      if (url.includes('mode=audio206')) {
        return new Response('MP3DATA', {
          status: 206,
          headers: { 'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 0-6/100' }
        });
      }
      if (url.includes('mode=forbidden403')) {
        const res = new Response('<Error><Code>AccessDenied</Code></Error>', {
          status: 403,
          headers: { 'Content-Type': 'application/xml' }
        });
        Object.defineProperty(res, 'body', {
          value: { cancel: async () => { cancelCount++; } }
        });
        return res;
      }
      if (url.includes('mode=notfound404')) {
        return new Response('<html>404</html>', {
          status: 404,
          headers: { 'Content-Type': 'text/html' }
        });
      }
      return new Response('<html>captive portal</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    };

    const encodedEntityUrl = encodeURIComponent('https://c10.patreonusercontent.com/1.mp3?token-hash=abc&amp;mode=binary206&amp;token-time=1797552000');
    const resBinary = await audioProxyOnRequest({
      request: new Request(`https://anypod.org/api/audio-proxy?url=${encodedEntityUrl}`, {
        headers: { Range: 'bytes=0-6' }
      })
    });
    assert.equal(resBinary.status, 206);
    assert.equal(fetchedUrls[0], 'https://c10.patreonusercontent.com/1.mp3?token-hash=abc&mode=binary206&token-time=1797552000');

    const resAudio = await audioProxyOnRequest({
      request: new Request(`https://anypod.org/api/audio-proxy?url=${encodeURIComponent('https://c10.patreonusercontent.com/1.mp3?mode=audio206')}`, {
        headers: { Range: 'bytes=0-6' }
      })
    });
    assert.equal(resAudio.status, 206);

    const res403 = await audioProxyOnRequest({
      request: new Request(`https://anypod.org/api/audio-proxy?url=${encodeURIComponent('https://c10.patreonusercontent.com/1.mp3?mode=forbidden403')}`)
    });
    assert.equal(res403.status, 403);
    assert.equal(cancelCount, 1);

    const res404 = await audioProxyOnRequest({
      request: new Request(`https://anypod.org/api/audio-proxy?url=${encodeURIComponent('https://c10.patreonusercontent.com/1.mp3?mode=notfound404')}`)
    });
    assert.equal(res404.status, 404);

    const res415 = await audioProxyOnRequest({
      request: new Request(`https://anypod.org/api/audio-proxy?url=${encodeURIComponent('https://c10.patreonusercontent.com/1.mp3?mode=html200')}`)
    });
    assert.equal(res415.status, 415);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const headersFile = fs.readFileSync(path.join(appDir, 'public', '_headers'), 'utf8');
  assert.ok(/connect-src[^;\n]*'self'/i.test(headersFile), 'CSP connect-src must include self');
}

async function main() {
  await runClientUnitTests();
  console.log('PASS client unit tests: concurrency<=2, 150ms jitter, backoff, 404/410 no-retry, dedup, 30m TTL, 210->210 merge');
  await runWorkerCacheUnitTests();
  console.log('PASS worker cache unit tests: canonical keys, single-flight coalescing, HIT, STALE SWR, STALE-ERROR');
  await runXmlEntityAndProxyTests();
  console.log('PASS XML entity & audio-proxy regression tests: enclosure decoding, v2 cache key, client URL healing, 206 binary/octet-stream, 403/404 forwarding, CSP connect-src self');

  assert.ok(fs.existsSync(distDir), 'public/dist must exist before E2E check (run npm run build)');
  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await runUiVerification(baseUrl, 'light');
    console.log('PASS E2E stale-while-error UI verification (light theme)');
    await runUiVerification(baseUrl, 'dark');
    console.log('PASS E2E stale-while-error UI verification (dark theme)');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
