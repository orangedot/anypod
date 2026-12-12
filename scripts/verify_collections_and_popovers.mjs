import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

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

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function rectIntersects(a, b) {
  return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
}

async function seedAndOpenPage(browser, baseUrl, viewport, theme) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  await page.evaluateOnNewDocument((selectedTheme) => {
    if (sessionStorage.getItem('__test_seeded') === '1') return;
    sessionStorage.setItem('__test_seeded', '1');
    localStorage.clear();
    localStorage.setItem('anypod_theme', selectedTheme);
    localStorage.setItem('anypod_feeds', JSON.stringify(['https://feeds.example.com/main.rss']));
    localStorage.setItem('anypod_cached_metadata', JSON.stringify({
      'https://feeds.example.com/main.rss': {
        title: 'Main Podcast',
        artwork: '/icon-192.png'
      }
    }));
    const now = Date.now();
    const ep1 = {
      guid: 'ep-1',
      feedUrl: 'https://feeds.example.com/main.rss',
      title: 'Alpha Episode',
      podcastTitle: 'Zeta Cast',
      audioUrl: 'https://cdn.example.com/ep1.mp3',
      duration: '15:00',
      pubDate: 'Mon, 01 Dec 2026 10:00:00 GMT',
      timestamp: Date.parse('Mon, 01 Dec 2026 10:00:00 GMT'),
      artwork: '/icon-192.png'
    };
    const ep2 = {
      guid: 'ep-2',
      feedUrl: 'https://feeds.example.com/main.rss',
      title: 'Überraschung Spezial',
      podcastTitle: 'Alpha Cast',
      audioUrl: 'https://cdn.example.com/ep2.mp3',
      duration: '05:00',
      pubDate: 'Wed, 03 Dec 2026 10:00:00 GMT',
      timestamp: Date.parse('Wed, 03 Dec 2026 10:00:00 GMT'),
      artwork: '/icon-192.png'
    };
    const ep3 = {
      guid: 'ep-3',
      feedUrl: 'https://feeds.example.com/main.rss',
      title: 'Middle Track',
      podcastTitle: 'Beta Cast',
      audioUrl: 'https://cdn.example.com/ep3.mp3',
      duration: '45:00',
      pubDate: 'Tue, 02 Dec 2026 10:00:00 GMT',
      timestamp: Date.parse('Tue, 02 Dec 2026 10:00:00 GMT'),
      artwork: '/icon-192.png'
    };
    localStorage.setItem('anypod_cached_episodes', JSON.stringify([ep1, ep2, ep3]));
    localStorage.setItem('anypod_playback_positions', JSON.stringify({
      'ep-1': { position: 900, completed: 1, lastListenedAt: Math.floor(now / 1000) },
      'ep-2': { position: 120, completed: 0, lastListenedAt: Math.floor(now / 1000) }
    }));
    localStorage.setItem('anypod_favorites', JSON.stringify([
      { ...ep1, favoritedAt: now - 5000, addedAt: now - 5000 },
      { ...ep2 },
      { ...ep3, favoritedAt: now - 1000, addedAt: now - 1000 }
    ]));
    localStorage.setItem('anypod_downloads', JSON.stringify({
      'ep-1': { ...ep1, size: 2831155, sizeBytes: 2831155, downloadedAt: now - 4000 },
      'ep-2': { ...ep2, size: 13107200, sizeBytes: 13107200, downloadedAt: now - 1000 }
    }));
  }, theme);

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#tab-timeline');
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
  return page;
}

async function runUnitChecks(browser, baseUrl) {
  const page = await seedAndOpenPage(browser, baseUrl, { width: 1440, height: 900 }, 'light');
  const unitResults = await page.evaluate(() => {
    const sample = [
      { guid: 'g1', title: 'Alpha', podcastTitle: 'Zeta', duration: '10:00', pubDate: '2026-12-01T10:00:00Z', favoritedAt: 100, downloadedAt: 300, sizeBytes: 500 },
      { guid: 'g2', title: 'Ärger', podcastTitle: 'Alpha', duration: '', pubDate: '2026-12-03T10:00:00Z', sizeBytes: 2000 },
      { guid: 'g3', title: 'Beta', podcastTitle: 'Alpha', duration: '02:30', pubDate: '2026-12-02T10:00:00Z', favoritedAt: 300, downloadedAt: 100, sizeBytes: 1000 },
      { guid: 'g4', title: 'Beta', podcastTitle: 'Beta', duration: '02:30', pubDate: '2026-12-04T10:00:00Z', favoritedAt: 200, downloadedAt: 200, sizeBytes: 1000 }
    ];
    const orderOf = (k) => window.sortCollectionEpisodes(sample, k).map((x) => x.guid);
    return {
      favorited: orderOf('favorited-desc'),
      downloaded: orderOf('downloaded-desc'),
      size: orderOf('size-desc'),
      newest: orderOf('newest'),
      oldest: orderOf('oldest'),
      titleAsc: orderOf('title-asc'),
      titleDesc: orderOf('title-desc'),
      podcastAsc: orderOf('podcast-asc'),
      durationAsc: orderOf('duration-asc'),
      durationDesc: orderOf('duration-desc')
    };
  });

  assert.deepEqual(unitResults.size, ['g2', 'g4', 'g3', 'g1']);
  assert.deepEqual(unitResults.newest, ['g4', 'g2', 'g3', 'g1']);
  assert.deepEqual(unitResults.oldest, ['g1', 'g3', 'g2', 'g4']);
  assert.deepEqual(unitResults.titleAsc, ['g1', 'g2', 'g4', 'g3']);
  assert.deepEqual(unitResults.titleDesc, ['g4', 'g3', 'g2', 'g1']);
  assert.deepEqual(unitResults.podcastAsc, ['g2', 'g3', 'g4', 'g1']);
  assert.deepEqual(unitResults.durationAsc, ['g4', 'g3', 'g1', 'g2']);
  assert.deepEqual(unitResults.durationDesc, ['g1', 'g4', 'g3', 'g2']);
  assert.equal(unitResults.favorited[0], 'g2');
  assert.equal(unitResults.downloaded[0], 'g2');

  await page.close();
  console.log('PASS: Unit Tests (10 Sort Comparators + Unicode + Tie-Breaking + Legacy Fallback)');
}

async function runE2EMatrix(browser, baseUrl) {
  const matrix = [
    { name: 'Desktop Light', viewport: { width: 1440, height: 900 }, theme: 'light' },
    { name: 'Mobile Dark', viewport: { width: 390, height: 844 }, theme: 'dark' }
  ];

  for (const cfg of matrix) {
    const page = await seedAndOpenPage(browser, baseUrl, cfg.viewport, cfg.theme);

    await page.click('#tab-timeline');
    await page.evaluate(() => {
      const chips = document.querySelectorAll('.chip-filter');
      const allChip = Array.from(chips).find((c) => c.dataset.filter === 'all');
      if (allChip) allChip.click();
    });
    await page.waitForSelector('#timeline-list .episode-card');
    const timelinePlayedState = await page.evaluate(() => {
      const card = document.querySelector('#timeline-list .episode-card[data-guid="ep-1"]');
      return {
        variant: card?.dataset.variant,
        hasIsPlayed: card?.classList.contains('is-played'),
        markPlayedCount: card?.querySelectorAll('.btn-mark-played').length || 0,
        opacity: card ? getComputedStyle(card).opacity : null
      };
    });
    assert.equal(timelinePlayedState.variant, 'feed');
    assert.equal(timelinePlayedState.hasIsPlayed, true);
    assert.equal(timelinePlayedState.markPlayedCount, 1);

    await page.click('#tab-favorites');
    await page.waitForSelector('#favorites-episodes-list .episode-card');

    await page.click('#btn-favorites-sort-picker');
    assert.equal(
      await page.evaluate(() => document.getElementById('favorites-sort-picker-menu').classList.contains('hidden')),
      false
    );

    await page.click('#btn-lang-pill');
    const mutualExclusion1 = await page.evaluate(() => ({
      langHidden: document.getElementById('lang-picker-menu').classList.contains('hidden'),
      favSortHidden: document.getElementById('favorites-sort-picker-menu').classList.contains('hidden')
    }));
    assert.equal(mutualExclusion1.langHidden, false);
    assert.equal(mutualExclusion1.favSortHidden, true);

    await page.click('#favorites-episodes-list .episode-card .btn-more-ep');
    const mutualExclusion2 = await page.evaluate(() => ({
      langHidden: document.getElementById('lang-picker-menu').classList.contains('hidden'),
      favSortHidden: document.getElementById('favorites-sort-picker-menu').classList.contains('hidden'),
      cardMenuHidden: document.querySelector('#favorites-episodes-list .episode-card .ep-more-dropdown').classList.contains('hidden')
    }));
    assert.equal(mutualExclusion2.langHidden, true);
    assert.equal(mutualExclusion2.favSortHidden, true);
    assert.equal(mutualExclusion2.cardMenuHidden, false);
    await page.keyboard.press('Escape');

    const favCheck = await page.evaluate(() => {
      const playedCard = document.querySelector('#favorites-episodes-list .episode-card[data-guid="ep-1"]');
      const partialCard = document.querySelector('#favorites-episodes-list .episode-card[data-guid="ep-2"]');
      const favOnlyCard = document.querySelector('#favorites-episodes-list .episode-card[data-guid="ep-3"]');
      return {
        variant: playedCard?.dataset.variant,
        playedOpacity: playedCard ? getComputedStyle(playedCard).opacity : null,
        hasIsPlayedClass: playedCard?.classList.contains('is-played'),
        markPlayedCount: document.querySelectorAll('#favorites-episodes-list .btn-mark-played').length,
        favBtnCount: document.querySelectorAll('#favorites-episodes-list .btn-collection-fav').length,
        ep1DualDlCount: playedCard?.querySelectorAll('.btn-collection-dl').length || 0,
        ep3DualDlCount: favOnlyCard?.querySelectorAll('.btn-collection-dl').length || 0,
        partialProgressTrackCount: partialCard?.querySelectorAll('.ep-progress-track').length || 0,
        partialResumeText: partialCard?.querySelector('.ep-resume-time')?.textContent || '',
        headerCountText: document.getElementById('favorites-header-count')?.textContent || '',
        headerDescText: document.getElementById('favorites-header-desc')?.textContent || '',
        hasPlayAllBtn: Boolean(document.getElementById('btn-favorites-play-all')),
        hasShuffleBtn: Boolean(document.getElementById('btn-favorites-shuffle'))
      };
    });
    assert.equal(favCheck.variant, 'favorites');
    assert.equal(favCheck.playedOpacity, '1');
    assert.equal(favCheck.hasIsPlayedClass, false);
    assert.equal(favCheck.markPlayedCount, 0);
    assert.equal(favCheck.favBtnCount, 3);
    assert.equal(favCheck.ep1DualDlCount, 1);
    assert.equal(favCheck.ep3DualDlCount, 0);
    assert.equal(favCheck.partialProgressTrackCount, 1);
    assert.ok(favCheck.partialResumeText.includes('2:00'));
    assert.ok(favCheck.headerCountText.includes('3'));
    assert.ok(favCheck.headerDescText.toLowerCase().includes('local'));
    assert.equal(favCheck.hasPlayAllBtn, true);
    assert.equal(favCheck.hasShuffleBtn, true);

    await page.type('#favorites-inline-filter', 'Middle');
    await new Promise((r) => setTimeout(r, 220));
    const filteredCount = await page.evaluate(() => document.querySelectorAll('#favorites-episodes-list .episode-card').length);
    assert.equal(filteredCount, 1);
    await page.evaluate(() => {
      const inp = document.getElementById('favorites-inline-filter');
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      await page.evaluate(() => document.querySelectorAll('#favorites-episodes-list .episode-card').length),
      3
    );

    await page.select('#favorites-podcast-filter', 'Zeta Cast');
    assert.equal(
      await page.evaluate(() => document.querySelectorAll('#favorites-episodes-list .episode-card').length),
      1
    );
    await page.select('#favorites-podcast-filter', 'all');
    assert.equal(
      await page.evaluate(() => document.querySelectorAll('#favorites-episodes-list .episode-card').length),
      3
    );

    await page.click('#btn-favorites-shuffle');
    assert.equal(
      await page.evaluate(() => document.getElementById('btn-favorites-shuffle')?.getAttribute('aria-pressed')),
      'true'
    );
    await page.click('#btn-favorites-shuffle');

    await page.click('#btn-favorites-sort-picker');
    await page.click('#favorites-sort-picker-menu .sort-picker-item[data-value="title-asc"]');
    const favOrderTitleAsc = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#favorites-episodes-list .episode-card')).map((c) => c.dataset.guid)
    );
    assert.deepEqual(favOrderTitleAsc, ['ep-1', 'ep-3', 'ep-2']);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.click('#tab-favorites');
    await page.waitForSelector('#favorites-episodes-list .episode-card');
    const favPersistedSort = await page.evaluate(() => ({
      sortVal: document.getElementById('favorites-sort-order')?.value,
      order: Array.from(document.querySelectorAll('#favorites-episodes-list .episode-card')).map((c) => c.dataset.guid)
    }));
    assert.equal(favPersistedSort.sortVal, 'title-asc');
    assert.deepEqual(favPersistedSort.order, ['ep-1', 'ep-3', 'ep-2']);

    await page.click('#favorites-episodes-list .episode-card[data-guid="ep-1"] .btn-collection-fav');
    assert.equal(
      await page.evaluate(() => document.getElementById('confirm-modal')?.classList.contains('hidden')),
      false
    );
    await page.click('#btn-confirm-delete');
    const favAfterRemove = await page.evaluate(() => ({
      count: document.querySelectorAll('#favorites-episodes-list .episode-card').length,
      headerText: document.getElementById('favorites-header-count')?.textContent || ''
    }));
    assert.equal(favAfterRemove.count, 2);
    assert.ok(favAfterRemove.headerText.includes('2'));

    await page.click('#tab-downloads');
    await page.waitForSelector('#offline-episodes-list .episode-card');

    await page.click('#offline-episodes-list .episode-card .btn-more-ep');
    const dlOverlapCheck = await page.evaluate(() => {
      const descRect = document.getElementById('offline-storage-desc').getBoundingClientRect();
      const popRect = document.querySelector('#offline-episodes-list .episode-card .ep-more-dropdown:not(.hidden)').getBoundingClientRect();
      return {
        intersectsHeaderDesc: !(popRect.right <= descRect.left || popRect.left >= descRect.right || popRect.bottom <= descRect.top || popRect.top >= descRect.bottom),
        popTop: popRect.top,
        descBottom: descRect.bottom
      };
    });
    assert.equal(dlOverlapCheck.intersectsHeaderDesc, false);
    assert.ok(dlOverlapCheck.popTop > dlOverlapCheck.descBottom);
    await page.keyboard.press('Escape');

    const dlCheck = await page.evaluate(() => {
      const playedCard = document.querySelector('#offline-episodes-list .episode-card[data-guid="ep-1"]');
      return {
        variant: playedCard?.dataset.variant,
        playedOpacity: playedCard ? getComputedStyle(playedCard).opacity : null,
        markPlayedCount: document.querySelectorAll('#offline-episodes-list .btn-mark-played').length,
        dlBtnCount: document.querySelectorAll('#offline-episodes-list .btn-collection-dl').length,
        sizeTextEp1: playedCard?.querySelector('.episode-size')?.textContent || '',
        clearBtnText: document.getElementById('btn-clear-downloads')?.textContent?.trim() || '',
        clearBtnBorder: getComputedStyle(document.getElementById('btn-clear-downloads')).borderTopWidth,
        hasDownloadsPlayAll: Boolean(document.getElementById('btn-downloads-play-all')),
        ep2DualFavCount: document.querySelector('#offline-episodes-list .episode-card[data-guid="ep-2"]')?.querySelectorAll('.btn-collection-fav').length || 0,
        ep1DualFavCount: playedCard?.querySelectorAll('.btn-collection-fav').length || 0
      };
    });
    assert.equal(dlCheck.variant, 'downloads');
    assert.equal(dlCheck.playedOpacity, '1');
    assert.equal(dlCheck.markPlayedCount, 0);
    assert.equal(dlCheck.dlBtnCount, 2);
    assert.equal(dlCheck.sizeTextEp1, '2.7 MB');
    assert.equal(dlCheck.clearBtnText, 'Delete all');
    assert.notEqual(dlCheck.clearBtnBorder, '0px');
    assert.equal(dlCheck.hasDownloadsPlayAll, true);
    assert.equal(dlCheck.ep2DualFavCount, 1);
    assert.equal(dlCheck.ep1DualFavCount, 0);

    await page.click('#offline-episodes-list .episode-card[data-guid="ep-1"] .btn-collection-dl');
    assert.equal(
      await page.evaluate(() => document.getElementById('confirm-modal')?.classList.contains('hidden')),
      false
    );
    await page.click('#btn-confirm-delete');
    const dlAfterRemove = await page.evaluate(() => ({
      count: document.querySelectorAll('#offline-episodes-list .episode-card').length,
      storageCount: document.getElementById('offline-storage-count')?.textContent || ''
    }));
    assert.equal(dlAfterRemove.count, 1);
    assert.ok(dlAfterRemove.storageCount.includes('1 episode'));

    await page.close();
    console.log(`PASS: E2E Matrix (${cfg.name})`);
  }
}

const { server, port } = await startStaticServer();
const baseUrl = `http://127.0.0.1:${port}/`;
let browser;
try {
  browser = await puppeteer.launch({
    executablePath: findChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  await runUnitChecks(browser, baseUrl);
  await runE2EMatrix(browser, baseUrl);
} finally {
  if (browser) await browser.close();
  server.close();
}
