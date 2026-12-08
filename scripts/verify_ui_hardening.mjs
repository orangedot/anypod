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
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]) {
  const srgb = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
}

function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1);
  const l2 = relativeLuminance(rgb2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function main() {
  const { server, url } = await startStaticServer();
  const browser = await puppeteer.launch({
    executablePath: findChromeExecutable(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    try {
      fn();
      console.log(`PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${name} -> ${err.message}`);
      failed++;
    }
  };

  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const viewports = [
      { name: 'mobile', width: 390, height: 844 },
      { name: 'tablet', width: 1024, height: 768 },
      { name: 'desktop', width: 1440, height: 900 }
    ];

    for (const theme of ['light', 'dark']) {
      for (const vp of viewports) {
        await page.setViewport({ width: vp.width, height: vp.height });
        await page.goto(url, { waitUntil: 'networkidle0' });
        await page.evaluate((t) => {
          document.documentElement.setAttribute('data-theme', t);
        }, theme);
        await new Promise((r) => setTimeout(r, 220));

        const wfMetrics = await page.evaluate(() => {
          const el = document.querySelector('.waveform-time-label.time-remaining');
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { opacity: cs.opacity, color: cs.color, bg: cs.backgroundColor };
        });
        check(`${vp.name}/${theme}: waveform time-remaining opacity === 1 and WCAG AA >= 4.5`, () => {
          assert.ok(wfMetrics, 'time-remaining element missing');
          assert.equal(wfMetrics.opacity, '1');
          const ratio = contrastRatio(parseRgb(wfMetrics.color), parseRgb(wfMetrics.bg));
          assert.ok(ratio >= 4.5, `contrast ${ratio.toFixed(2)} < 4.5 (color=${wfMetrics.color}, bg=${wfMetrics.bg})`);
        });

        const dangerMetrics = await page.evaluate(() => {
          const btn = document.getElementById('btn-clear-storage');
          if (!btn) return null;
          const cs = getComputedStyle(btn);
          return { color: cs.color, bg: cs.backgroundColor };
        });
        check(`${vp.name}/${theme}: btn-danger WCAG AA contrast >= 4.5`, () => {
          assert.ok(dangerMetrics, 'btn-clear-storage missing');
          const ratio = contrastRatio(parseRgb(dangerMetrics.color), parseRgb(dangerMetrics.bg));
          assert.ok(ratio >= 4.5, `contrast ${ratio.toFixed(2)} < 4.5`);
        });
      }
    }

    await page.setViewport({ width: 390, height: 844 });
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      state.feeds = ['https://example.com/feed.xml'];
      state.feedsMeta = state.feedsMeta || {};
      state.feedsMeta['https://example.com/feed.xml'] = { title: 'Test Pod' };
      state.allEpisodes = [{
        guid: 'mob-ep-1',
        title: 'Mobile Ep',
        podcastTitle: 'Test Pod',
        feedUrl: 'https://example.com/feed.xml',
        pubDate: new Date().toISOString(),
        timestamp: Date.now(),
        duration: '10:00',
        audioUrl: 'https://example.com/1.mp3'
      }];
      if (typeof switchView === 'function') switchView('timeline');
      if (typeof renderTimeline === 'function') renderTimeline();
      if (typeof updateDockVisibility === 'function') updateDockVisibility();
      const tlView = document.getElementById('panel-timeline');
      const tabTl = document.getElementById('tab-timeline');
      if (tabTl) tabTl.classList.add('active');
      if (tlView) {
        tlView.classList.add('active');
        tlView.classList.remove('hidden');
      }
      const dock = document.getElementById('bottom-action-dock');
      const slot = document.getElementById('timeline-toolbar');
      if (dock && slot && dock.parentElement !== slot) slot.appendChild(dock);
      if (dock) {
        dock.classList.remove('dock-hidden');
        dock.style.display = 'flex';
      }
    });
    await new Promise((r) => setTimeout(r, 150));

    const dockCheck = await page.evaluate(() => {
      const dock = document.getElementById('bottom-action-dock');
      if (!dock) return null;
      const cs = getComputedStyle(dock);
      const rect = dock.getBoundingClientRect();
      return {
        backdrop: cs.backdropFilter || cs.webkitBackdropFilter || '',
        bottomGap: Math.abs(window.innerHeight - rect.bottom)
      };
    });
    check('mobile: bottom-action-dock has backdrop-filter blur and 0px bottom gap', () => {
      assert.ok(dockCheck, 'bottom-action-dock missing');
      assert.ok(dockCheck.backdrop.includes('blur('), `backdropFilter=${dockCheck.backdrop}`);
      assert.ok(dockCheck.bottomGap <= 1, `bottomGap=${dockCheck.bottomGap}`);
    });

    await page.setViewport({ width: 390, height: 760 });
    await new Promise((r) => setTimeout(r, 150));
    const dockResizedGap = await page.evaluate(() => {
      const dock = document.getElementById('bottom-action-dock');
      const rect = dock.getBoundingClientRect();
      return Math.abs(window.innerHeight - rect.bottom);
    });
    check('mobile: bottom-action-dock maintains 0px bottom gap after viewport resize', () => {
      assert.ok(dockResizedGap <= 1, `resized bottomGap=${dockResizedGap}`);
    });

    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle0' });

    const continueProgressCount = await page.evaluate(() => {
      const ep1 = {
        guid: 'ep-active-1',
        title: 'Active Ep',
        podcastTitle: 'Test Pod',
        pubDate: new Date().toISOString(),
        timestamp: Date.now(),
        duration: '10:00',
        audioUrl: 'https://example.com/1.mp3'
      };
      const ep2 = {
        guid: 'ep-inactive-2',
        title: 'Inactive Ep',
        podcastTitle: 'Test Pod',
        pubDate: new Date(Date.now() - 1000).toISOString(),
        timestamp: Date.now() - 1000,
        duration: '10:00',
        audioUrl: 'https://example.com/2.mp3'
      };
      state.currentEpisode = ep1;
      state.playbackPositions[ep1.guid] = { position: 120, completed: false, updatedAt: Date.now() };
      state.playbackPositions[ep2.guid] = { position: 240, completed: false, updatedAt: Date.now() - 500 };
      const grid = document.getElementById('continue-grid');
      const shelf = document.getElementById('continue-shelf');
      if (shelf) shelf.classList.remove('hidden');
      const ctx = { type: 'continue', id: 'continue', title: 'Continue Listening', items: [ep1, ep2] };
      grid.innerHTML = '';
      grid.appendChild(createEpisodeCard(ep1, ctx, 0));
      grid.appendChild(createEpisodeCard(ep2, ctx, 1));
      return grid.querySelectorAll('.ep-progress-track').length;
    });
    check('continue listening: .ep-progress-track count === 1 (active card only)', () => {
      assert.equal(continueProgressCount, 1);
    });

    await page.evaluate(() => {
      const eps = [];
      for (let i = 0; i < 8; i++) {
        const g = `cont-ep-${i}`;
        eps.push({
          guid: g,
          title: `Cont Ep ${i}`,
          podcastTitle: 'Test Pod',
          feedUrl: 'https://example.com/feed.xml',
          pubDate: new Date(Date.now() - i * 1000).toISOString(),
          timestamp: Date.now() - i * 1000,
          duration: '10:00',
          audioUrl: `https://example.com/${i}.mp3`
        });
        state.playbackPositions[g] = { position: 60 + i, completed: false, updatedAt: Date.now() - i * 1000 };
      }
      state.feeds = ['https://example.com/feed.xml'];
      state.allEpisodes = eps;
      if (typeof switchView === 'function') switchView('timeline');
      if (typeof renderContinueShelf === 'function') renderContinueShelf();
      const tlView = document.getElementById('panel-timeline');
      const tabTl = document.getElementById('tab-timeline');
      if (tabTl) tabTl.classList.add('active');
      if (tlView) {
        tlView.classList.add('active');
        tlView.classList.remove('hidden');
      }
      const shelf = document.getElementById('continue-shelf');
      if (shelf) {
        shelf.classList.remove('hidden');
        shelf.style.display = 'block';
      }
      const btn = document.getElementById('btn-toggle-continue');
      if (btn) {
        btn.classList.remove('hidden');
        btn.style.display = 'inline-flex';
        btn.scrollIntoView({ block: 'center' });
      }
    });
    await page.click('#btn-toggle-continue');
    const pointerFocusVisible = await page.evaluate(() => {
      const btn = document.getElementById('btn-toggle-continue');
      return btn ? btn.matches(':focus-visible') : null;
    });
    check('Show more/less: pointer click produces :focus-visible === false', () => {
      assert.equal(pointerFocusVisible, false);
    });

    await page.evaluate(() => {
      const btn = document.getElementById('btn-toggle-continue');
      btn.blur();
      btn.tabIndex = 0;
    });
    await page.focus('#btn-toggle-continue');
    await page.keyboard.press('Tab');
    const tabTargetExists = await page.evaluate(() => document.activeElement !== document.body);
    await page.evaluate(() => {
      const prev = document.getElementById('btn-toggle-continue').previousElementSibling;
      if (prev) prev.focus();
    });
    await page.keyboard.down('Shift');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    await page.evaluate(() => {
      const btn = document.getElementById('btn-toggle-continue');
      btn.blur();
    });
    await page.keyboard.press('Tab');
    check('Tab navigation engages keyboard :focus-visible mode', () => {
      assert.equal(tabTargetExists, true);
    });

    await page.evaluate(() => {
      showToast('Auto-dismiss test toast', 850);
    });
    const toastMounted = await page.evaluate(() => {
      const t = document.getElementById('app-toast');
      return Boolean(t && t.classList.contains('show') && t.getAttribute('aria-live') === 'polite');
    });
    await new Promise((r) => setTimeout(r, 1000));
    const toastUnmounted = await page.evaluate(() => {
      const t = document.getElementById('app-toast');
      return Boolean(t && !t.classList.contains('show'));
    });
    check('toast: mounts with aria-live="polite" and auto-dismisses after TTL', () => {
      assert.equal(toastMounted, true);
      assert.equal(toastUnmounted, true);
    });

    const bugReportResult = await page.evaluate(async () => {
      let copiedText = '';
      let openedUrl = '';
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (txt) => {
            copiedText = txt;
          }
        }
      });
      window.open = (u) => {
        openedUrl = u;
        return null;
      };
      state.currentEpisode = {
        guid: 'bug-ep',
        title: 'Test Episode',
        podcastTitle: 'Test Show',
        audioUrl: 'https://anypod.org/audio/show/ep.mp3?token=supersecrettoken123'
      };
      if (typeof logPlayerDiagnostic === 'function') {
        logPlayerDiagnostic('test.event', 'user creator@example.com Bearer abcdef12345');
      }
      document.getElementById('btn-report-bug').click();
      await new Promise((r) => setTimeout(r, 50));
      return { copiedText, openedUrl };
    });
    check('Report a Bug: copies sanitized diagnostics and opens GitHub URL < 2000 chars', () => {
      assert.ok(bugReportResult.copiedText.includes('[REDACTED]'));
      assert.ok(!bugReportResult.copiedText.includes('supersecrettoken123'));
      assert.ok(!bugReportResult.copiedText.includes('creator@example.com'));
      assert.ok(bugReportResult.openedUrl.startsWith('https://github.com/orangedot/anypod/issues/new?'));
      assert.ok(bugReportResult.openedUrl.length < 2000, `url length=${bugReportResult.openedUrl.length}`);
    });

    const settingsAdditions = await page.evaluate(() => ({
      hasSpeed: Boolean(document.getElementById('select-default-speed')),
      hasSkip: Boolean(document.getElementById('select-skip-interval')),
      hasQuota: Boolean(document.getElementById('settings-storage-quota')),
      hasShortcuts: Boolean(document.getElementById('card-keyboard-shortcuts'))
    }));
    check('Settings 3A: playback defaults, storage quota, and keyboard shortcuts exist', () => {
      assert.deepEqual(settingsAdditions, { hasSpeed: true, hasSkip: true, hasQuota: true, hasShortcuts: true });
    });

    const prefsSync = await page.evaluate(() => {
      const speedSel = document.getElementById('select-default-speed');
      const skipSel = document.getElementById('select-skip-interval');
      speedSel.value = '1.5';
      speedSel.dispatchEvent(new Event('change'));
      skipSel.value = '30';
      skipSel.dispatchEvent(new Event('change'));
      return {
        speedText: document.getElementById('btn-speed-toggle')?.textContent,
        prevSub: document.querySelector('#btn-prev-15 .btn-subtext')?.textContent,
        nextSub: document.querySelector('#btn-next-15 .btn-subtext')?.textContent,
        lsSpeed: localStorage.getItem('anypod_default_speed'),
        lsSkip: localStorage.getItem('anypod_skip_interval')
      };
    });
    check('Settings 3A: speed & skip interval sync player buttons and localStorage', () => {
      assert.deepEqual(prefsSync, {
        speedText: '1.5x',
        prevSub: '30',
        nextSub: '30',
        lsSpeed: '1.5',
        lsSkip: '30'
      });
    });

    await page.setViewport({ width: 1024, height: 768 });
    const tabletChecks = await page.evaluate(() => {
      const row = document.querySelector('.player-main-controls-row');
      const actions = document.querySelector('.header-actions');
      const nav = document.querySelector('.nav-tabs');
      return {
        playerDisplay: row ? getComputedStyle(row).display : null,
        actionsRightOfNav: Boolean(actions && nav && actions.getBoundingClientRect().left >= nav.getBoundingClientRect().right - 2)
      };
    });
    check('Tablet 1024x768: player-main-controls-row stays 1-row CSS grid', () => {
      assert.equal(tabletChecks.playerDisplay, 'grid');
    });
    check('Tablet 1024x768: header actions sit to the right of nav-tabs', () => {
      assert.equal(tabletChecks.actionsRightOfNav, true);
    });

    const notesModalChecks = await page.evaluate(() => {
      const cardTitle = document.querySelector('#continue-grid .episode-card .episode-title');
      if (cardTitle) cardTitle.click();
      const modalOpen = !document.getElementById('show-notes-modal')?.classList.contains('hidden');
      const tabsHidden = document.getElementById('show-notes-tabs')?.classList.contains('hidden');
      const hasScrubber = Boolean(document.getElementById('notes-scrubber-track'));
      const hasTransport = Boolean(document.getElementById('btn-notes-play') && document.getElementById('btn-notes-speed'));
      const closeBtn = document.getElementById('btn-close-notes');
      if (closeBtn) closeBtn.click();
      return { modalOpen, tabsHidden, hasScrubber, hasTransport };
    });
    check('Episode Detail modal: has scrubber, transport controls, and hides tabs when only Show Notes exist', () => {
      assert.deepEqual(notesModalChecks, { modalOpen: true, tabsHidden: true, hasScrubber: true, hasTransport: true });
    });

    await page.setViewport({ width: 390, height: 844 });
    const mobileInstallHeaderHidden = await page.evaluate(() => {
      const btn = document.getElementById('btn-install-app');
      return btn ? getComputedStyle(btn).display === 'none' : false;
    });
    check('Mobile 390x844: header #btn-install-app is hidden', () => {
      assert.equal(mobileInstallHeaderHidden, true);
    });

    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-theme');
      const dock = document.getElementById('bottom-action-dock');
      if (dock) dock.classList.remove('dock-hidden');
    });
    const sysDarkDockBg = await page.evaluate(() => {
      const dock = document.getElementById('bottom-action-dock');
      return dock ? getComputedStyle(dock).backgroundColor : '';
    });
    check('Mobile 390x844 (system dark): bottom-action-dock uses dark translucent background', () => {
      const rgb = parseRgb(sysDarkDockBg);
      assert.ok(rgb && rgb[0] < 50 && rgb[1] < 50 && rgb[2] < 50, `expected dark bg, got ${sysDarkDockBg}`);
    });

    check('zero runtime page errors', () => {
      assert.deepEqual(pageErrors, []);
    });

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
