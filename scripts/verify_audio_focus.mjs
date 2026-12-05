import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '..', 'public', 'dist');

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

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome'
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Chrome executable not found');
}

const server = http.createServer((req, res) => {
  const reqPath = (req.url || '/').split('?')[0];
  let filePath = path.join(distDir, reqPath === '/' ? 'index.html' : reqPath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(distDir, 'index.html');
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anypod-focus-test-'));

let browser;
try {
  browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: 'new',
    userDataDir,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage();
  await page.goto(baseUrl, { waitUntil: 'networkidle0' });
  await page.evaluate(() => {
    if (typeof window.ensurePlayerEngineLoaded === 'function') {
      return window.ensurePlayerEngineLoaded();
    }
  });
  await page.waitForFunction(() => Boolean(window.elements && window.elements.audio && window.state));

  const result = await page.evaluate(async () => {
    const audio = window.elements.audio;
    let playCalls = 0;
    audio.play = () => {
      playCalls++;
      return Promise.resolve();
    };

    let isPaused = false;
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => isPaused });
    Object.defineProperty(audio, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(audio, 'ended', { configurable: true, get: () => false });

    window.state.activeEngine = 'audio';
    window.state.currentEpisode = { guid: 'focus-test-1', title: 'Focus Test Episode', podcastTitle: 'Anypod' };
    window.state.playbackStatus = 'playing';
    window.state._userIntentionalPause = false;
    window.state._osAudioFocusLost = false;
    window.state._pendingBgPlayResume = true;

    let hidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

    isPaused = true;
    audio.dispatchEvent(new Event('pause'));

    await new Promise((r) => setTimeout(r, 2000));

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));

    await new Promise((r) => setTimeout(r, 500));

    return {
      playCalls,
      playbackStatus: window.state.playbackStatus,
      osAudioFocusLost: Boolean(window.state._osAudioFocusLost),
      pendingBgPlayResume: Boolean(window.state._pendingBgPlayResume),
      mediaSessionState: ('mediaSession' in navigator) ? navigator.mediaSession.playbackState : 'n/a'
    };
  });

  console.log('Audio-focus test result:', JSON.stringify(result));
  if (result.playCalls !== 0) throw new Error(`Expected 0 audio.play() calls, got ${result.playCalls}`);
  if (result.playbackStatus !== 'paused') throw new Error(`Expected playbackStatus='paused', got ${result.playbackStatus}`);
  if (!result.osAudioFocusLost) throw new Error('Expected _osAudioFocusLost=true');
  if (result.pendingBgPlayResume) throw new Error('Expected _pendingBgPlayResume=false');
  console.log('verify_audio_focus: PASSED');
} finally {
  if (browser) await browser.close();
  server.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
