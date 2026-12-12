import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_PLAYER_PATH = path.resolve(__dirname, '../public/app/06-audio-player.js');
const FORMATTERS_PATH = path.resolve(__dirname, '../public/shared/formatters.js');

function createHarness() {
  let fakeNow = 1700000000000;
  let nextTimerId = 1;
  const timers = new Map();
  const logs = [];
  const advanceNextCalls = [];

  class MockAudioElement {
    constructor(id = 'audio-engine') {
      this.id = id;
      this.src = '';
      this.currentTime = 0;
      this.duration = NaN;
      this.readyState = 4;
      this.networkState = 1;
      this.paused = false;
      this.ended = false;
      this.error = null;
      this.playbackRate = 1.0;
      this.volume = 1.0;
      this.muted = false;
      this.crossOrigin = null;
      this.preload = 'auto';
      this.loop = false;
      this.seeking = false;
      this.attributes = {};
      this.parentNode = {
        replaceChild: () => {},
        insertBefore: () => {}
      };
      this.nextSibling = null;
      this._bufferedRanges = [];
      this._listeners = new Map();
      this.loadCalls = 0;
      this.playCalls = 0;
      this.srcHistory = [];
      this.seekHistory = [];
      this.playBehavior = 'resolve';
    }

    set bufferedRanges(ranges) {
      this._bufferedRanges = Array.isArray(ranges) ? ranges : [];
    }

    get buffered() {
      const ranges = this._bufferedRanges;
      return {
        get length() {
          return ranges.length;
        },
        start(i) {
          return ranges[i][0];
        },
        end(i) {
          return ranges[i][1];
        }
      };
    }

    get seekable() {
      return this.buffered;
    }

    addEventListener(type, fn, opts) {
      if (!this._listeners.has(type)) {
        this._listeners.set(type, []);
      }
      this._listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
    }

    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(type, list.filter((entry) => entry.fn !== fn));
    }

    dispatchEvent(eventOrType) {
      const evt = typeof eventOrType === 'string' ? { type: eventOrType } : eventOrType;
      const list = (this._listeners.get(evt.type) || []).slice();
      for (const entry of list) {
        if (entry.once) {
          this.removeEventListener(evt.type, entry.fn);
        }
        entry.fn.call(this, evt);
      }
    }

    load() {
      this.loadCalls += 1;
      this.readyState = 0;
      this.ended = false;
      this.srcHistory.push(this.src);
    }

    pause() {
      this.paused = true;
    }

    play() {
      this.playCalls += 1;
      if (this.playBehavior === 'pending') {
        return new Promise(() => {});
      }
      if (this.playBehavior instanceof Error) {
        return Promise.reject(this.playBehavior);
      }
      this.paused = false;
      this.ended = false;
      return Promise.resolve();
    }

    removeAttribute(name) {
      delete this.attributes[name];
      if (name === 'src') this.src = '';
      if (name === 'crossorigin') this.crossOrigin = null;
    }

    setAttribute(name, val) {
      this.attributes[name] = val;
    }
  }

  const dummyEl = () => ({
    style: { setProperty: () => {} },
    classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
    setAttribute: () => {},
    addEventListener: () => {},
    querySelector: () => null,
    value: 0,
    textContent: ''
  });

  const audioEl = new MockAudioElement('audio-engine');
  const originalPlayDescriptor = Object.getOwnPropertyDescriptor(MockAudioElement.prototype, 'currentTime');
  let internalCurrentTime = 0;
  Object.defineProperty(audioEl, 'currentTime', {
    get() {
      return internalCurrentTime;
    },
    set(val) {
      internalCurrentTime = val;
      audioEl.seekHistory.push(val);
    }
  });
  if (originalPlayDescriptor) {
    void originalPlayDescriptor;
  }

  const fakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() {
      return fakeNow;
    }
  };

  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Error,
    Promise,
    JSON,
    URL,
    Blob,
    Uint8Array,
    Headers,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    encodeURIComponent,
    decodeURIComponent,
    Date: fakeDate,
    MediaError: { MEDIA_ERR_ABORTED: 1, MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 },
    HTMLMediaElement: { NETWORK_NO_SOURCE: 3 },
    CSS: { escape: (s) => String(s) },
    MediaMetadata: function MediaMetadata(obj) {
      return obj;
    },
    performance: { now: () => fakeNow },
    requestAnimationFrame: () => 0,
    setTimeout(fn, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: fakeNow + delay, interval: null });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: fakeNow + delay, interval: delay });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    window: {
      location: { protocol: 'https:', origin: 'https://anypod.org' },
      addEventListener: () => {}
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      mediaSession: {
        playbackState: 'none',
        metadata: null,
        setActionHandler: () => {},
        setPositionState: () => {}
      }
    },
    document: {
      hidden: false,
      visibilityState: 'visible',
      body: dummyEl(),
      createElement: (tag) => (tag === 'audio' ? new MockAudioElement('audio-engine-standby') : dummyEl()),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    storage: {
      getItem: () => null,
      setItem: () => {}
    },
    STORAGE_KEYS: {
      PLAYBACK_SPEED: 'anypod_speed',
      SHUFFLE: 'anypod_shuffle'
    },
    FALLBACK_ARTWORK: '',
    elements: {
      audio: audioEl,
      seekBar: dummyEl(),
      btnPlayToggle: dummyEl(),
      btnPrev15: dummyEl(),
      btnNext15: dummyEl(),
      btnSpeedToggle: dummyEl(),
      btnVoiceBoost: null,
      btnSkipBackward: null,
      btnSkipForward: null,
      btnAutoplayToggle: null,
      btnPlayerShuffle: null,
      currentTimeLabel: dummyEl(),
      durationLabel: dummyEl(),
      totalDurationLabel: dummyEl(),
      playerTitle: dummyEl(),
      playerPodcast: dummyEl(),
      playerArtwork: dummyEl(),
      playerDock: null,
      queueModal: null,
      ytPlayerContainer: null
    },
    state: {
      activeEngine: 'audio',
      playbackStatus: 'playing',
      playbackSpeed: 1.0,
      skipIntervalSeconds: 15,
      sleepTimer: { active: false, minutes: 0, fadeout: false },
      autoplayEnabled: true,
      isShuffle: false,
      voiceBoost: false,
      experimentalSettings: {},
      downloadedEpisodes: {},
      playbackPositions: {},
      episodeTimeline: { guid: '', duration: 0, cues: [] },
      isTabActive: true,
      queue: [],
      allEpisodes: [],
      filteredEpisodes: [],
      playbackContext: { type: 'timeline', id: '', title: 'Timeline', items: [] },
      currentEpisode: null,
      pendingStartTime: null,
      _userIntentionalPause: false,
      _osAudioFocusLost: false,
      _episodeEndedTriggered: false,
      _trackStartTime: fakeNow - 20000
    },
    logPlayerDiagnostic(event, details = '') {
      logs.push({ event, details });
    },
    setUserIntentionalPause(val) {
      sandbox.state._userIntentionalPause = Boolean(val);
    },
    savePlaybackPositionToD1: () => {},
    savePositionsToStorage: () => {},
    syncPlaybackButtons: () => {},
    processAndSortEpisodes: () => {},
    renderTimeline: () => {},
    renderContinueShelf: () => {},
    renderFeedDetail: () => {},
    updateActiveTranscriptCue: () => {},
    updateEpisodeTimeline: () => {},
    hideTranscriptCaption: () => {},
    liveTranscription: {
      onEpisodeChange: () => {},
      onPlayStateChange: () => {}
    },
    _captionDismissed: false,
    _hideLiveCaption: () => {},
    initOrLoadEpisodeTimeline: () => {},
    saveQueueToStorage: () => {},
    updateQueueUI: () => {},
    getAutoQueueEpisodes: () => sandbox.state.filteredEpisodes || [],
    renderEpisodeDetailHero: () => {},
    updateEpisodeTimeline: () => {},
    updatePlayerFavButton: () => {},
    loadEpisodeChapters: () => {},
    updateFilterBadges: () => {},
    setPlayerCollapsed: () => {},
    updateActiveChapter: () => {},
    updateProgressBar: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    isEpisodeQueued: (guid) => sandbox.state.queue.some((q) => q.guid === guid),
    removeFromQueue: (guid) => {
      sandbox.state.queue = sandbox.state.queue.filter((q) => q.guid !== guid);
    },
    showToast: () => {}
  };

  const formattersCode = fs.readFileSync(FORMATTERS_PATH, 'utf8');
  const audioCode = fs.readFileSync(AUDIO_PLAYER_PATH, 'utf8');

  vm.createContext(sandbox);
  vm.runInContext(formattersCode, sandbox, { filename: 'formatters.js' });
  if (sandbox.window && sandbox.window.AnypodFormatters) {
    Object.assign(sandbox, sandbox.window.AnypodFormatters);
  }
  if (!sandbox.formatTime) {
    sandbox.formatTime = (sec) => {
      const s = Math.max(0, Math.floor(Number(sec) || 0));
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m}:${String(r).padStart(2, '0')}`;
    };
  }
  vm.runInContext(audioCode, sandbox, { filename: '06-audio-player.js' });

  const originalPlayEpisode = sandbox.playEpisode;
  sandbox.playEpisode = function wrappedPlayEpisode(ep, overrideStartTime, ctx) {
    advanceNextCalls.push({ guid: ep?.guid, title: ep?.title });
    return originalPlayEpisode(ep, overrideStartTime, ctx);
  };

  sandbox.setupAudioEngines();

  async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
    }
  }

  async function advanceTime(ms) {
    const target = fakeNow + ms;
    while (true) {
      let nextEntry = null;
      let nextId = null;
      for (const [id, t] of timers.entries()) {
        if (t.runAt <= target && (!nextEntry || t.runAt < nextEntry.runAt)) {
          nextEntry = t;
          nextId = id;
        }
      }
      if (!nextEntry) break;
      fakeNow = nextEntry.runAt;
      if (nextEntry.interval !== null) {
        nextEntry.runAt = fakeNow + nextEntry.interval;
      } else {
        timers.delete(nextId);
      }
      nextEntry.fn();
      await flushMicrotasks();
    }
    fakeNow = target;
    await flushMicrotasks();
  }

  return {
    sandbox,
    audio: audioEl,
    logs,
    advanceNextCalls,
    advanceTime,
    flushMicrotasks,
    setNow(ts) {
      fakeNow = ts;
    }
  };
}

const results = [];
async function runTest(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL: ${name} -> ${err.stack || err.message}`);
  }
}

await runTest('1. Exact Log Replay #1 (Babyccino)', async () => {
  const h = createHarness();
  const ep = {
    guid: 'babyccino-ep1',
    title: 'Babyccino Long Mix',
    podcastTitle: 'Radio Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/babyccino.mp3',
    durationSeconds: 6000
  };
  const nextEp = {
    guid: 'next-ep',
    title: 'Next Ep',
    podcastTitle: 'Radio Show',
    audioUrl: 'https://cdn.example.com/next.mp3',
    durationSeconds: 1800
  };
  h.sandbox.state.currentEpisode = ep;
  h.sandbox.state.queue = [nextEp];
  h.sandbox.state.playbackStatus = 'playing';
  h.audio.src = ep.audioUrl;
  h.audio.currentTime = 907.14;
  h.audio.duration = NaN;
  h.audio.bufferedRanges = [[26.6, 909.5]];
  h.audio.paused = true;
  h.audio.ended = true;
  h.audio.seekHistory = [];
  h.audio.playCalls = 0;

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  assert.equal(h.advanceNextCalls.length, 0);
  const recoveryLog = h.logs.find((l) => l.event === 'audio.recovery_start');
  assert.ok(recoveryLog && recoveryLog.details.includes('stage=direct') && recoveryLog.details.includes('attempt=1') && recoveryLog.details.includes('resumeAt=907.14s'));
  assert.equal(h.audio.src, ep.audioUrl);
  assert.ok(h.audio.loadCalls >= 1);

  h.audio.currentTime = 0;
  h.audio.readyState = 4;
  h.audio.duration = 6000;
  h.audio.dispatchEvent('loadedmetadata');
  await h.flushMicrotasks();

  assert.equal(h.audio.currentTime, 907.14);
  assert.ok(h.audio.playCalls >= 1);
  assert.equal(h.advanceNextCalls.length, 0);
});

await runTest('2. Exact Log Replay #2 (Gina Demarchi)', async () => {
  const h = createHarness();
  const ep = {
    guid: 'gina-demarchi-ep',
    title: 'Gina Demarchi Guest Mix',
    podcastTitle: 'Club Series',
    audioUrl: 'https://feeds.soundcloud.com/stream/gina.mp3',
    durationSeconds: 6000
  };
  h.sandbox.state.currentEpisode = ep;
  h.sandbox.state.queue = [{ guid: 'q2', title: 'Queue 2', audioUrl: 'https://cdn.example.com/q2.mp3' }];
  h.audio.src = ep.audioUrl;
  h.audio.currentTime = 1722.19;
  h.audio.duration = 6000;
  h.audio.bufferedRanges = [[819.5, 1724.1]];
  h.audio.paused = true;
  h.audio.ended = true;
  h.audio.playCalls = 0;

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  assert.equal(h.advanceNextCalls.length, 0);
  const recLog = h.logs.find((l) => l.event === 'audio.recovery_start');
  assert.ok(recLog && recLog.details.includes('stage=direct') && recLog.details.includes('resumeAt=1722.19s'));

  h.audio.currentTime = 0;
  h.audio.dispatchEvent('canplay');
  await h.flushMicrotasks();

  assert.equal(h.audio.currentTime, 1722.19);
  assert.ok(h.audio.playCalls >= 1);
});

await runTest('3. Safari Shrunk mediaDuration Case', async () => {
  const h = createHarness();
  const ep = {
    guid: 'shrunk-dur-ep',
    title: 'Shrunk Duration Mix',
    podcastTitle: 'Club Series',
    audioUrl: 'https://feeds.soundcloud.com/stream/shrunk.mp3',
    durationSeconds: 6000
  };
  h.sandbox.state.currentEpisode = ep;
  h.audio.src = ep.audioUrl;
  h.audio.duration = 909.5;
  h.audio.currentTime = 907.14;
  h.audio.bufferedRanges = [[20, 909.5]];
  h.audio.paused = true;
  h.audio.ended = true;

  assert.equal(h.sandbox.isPrematureEnded({ currentTime: 907.14, mediaDuration: 909.5, metadataDuration: 6000, toleranceSec: 15 }), true);

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  assert.equal(h.advanceNextCalls.length, 0);
  const premLog = h.logs.find((l) => l.event === 'audio.premature_ended_detected');
  assert.ok(premLog && premLog.details.includes('dur_mismatch(dur=909.50s vs metaDur=6000.00s)'));
});

await runTest('4. Stage 2 Proxy Escalation', async () => {
  const h = createHarness();
  const ep = {
    guid: 'proxy-esc-ep',
    title: 'Proxy Escalation Test',
    podcastTitle: 'Test Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/esc.mp3',
    durationSeconds: 6000
  };
  h.sandbox.state.currentEpisode = ep;
  h.audio.src = ep.audioUrl;
  h.audio.currentTime = 907.14;
  h.audio.duration = 6000;
  h.audio.ended = true;

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  h.audio.currentTime = 0;
  h.audio.dispatchEvent('loadedmetadata');
  await h.flushMicrotasks();
  assert.equal(h.audio.currentTime, 907.14);

  h.audio.ended = true;
  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  assert.equal(h.advanceNextCalls.length, 0);
  const stage2Log = h.logs.filter((l) => l.event === 'audio.recovery_start').find((l) => l.details.includes('stage=proxy'));
  assert.ok(stage2Log && stage2Log.details.includes('attempt=2') && stage2Log.details.includes('resumeAt=907.14s'));
  assert.equal(h.audio.src, `/api/audio-proxy?url=${encodeURIComponent(ep.audioUrl)}`);

  h.audio.currentTime = 0;
  h.audio.dispatchEvent('loadedmetadata');
  await h.flushMicrotasks();
  assert.equal(h.audio.currentTime, 907.14);
});

await runTest('5. Exhausted-Retry Queue Fallback (Sub-Option 2)', async () => {
  const h = createHarness();
  const ep1 = {
    guid: 'exhaust-ep1',
    title: 'Broken Mix',
    podcastTitle: 'Test Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/broken.mp3',
    durationSeconds: 6000
  };
  const ep2 = {
    guid: 'exhaust-ep2',
    title: 'Healthy Next Mix',
    podcastTitle: 'Test Show',
    audioUrl: 'https://cdn.example.com/ep2.mp3',
    durationSeconds: 1800
  };
  h.sandbox.state.currentEpisode = ep1;
  h.sandbox.state.queue = [ep2];
  h.audio.src = ep1.audioUrl;
  h.audio.currentTime = 907.14;
  h.audio.duration = 6000;
  h.audio.ended = true;

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();
  h.audio.dispatchEvent('loadedmetadata');
  await h.flushMicrotasks();

  h.audio.ended = true;
  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();
  assert.ok(h.audio.src.includes('/api/audio-proxy'));

  h.audio.currentTime = 907.5;
  h.audio.ended = true;
  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  const exhaustedLog = h.logs.find((l) => l.event === 'audio.recovery_exhausted');
  assert.ok(exhaustedLog);
  assert.equal(h.advanceNextCalls.length, 1);
  assert.equal(h.advanceNextCalls[0].guid, 'exhaust-ep2');
  const advLog = h.logs.find((l) => l.event === 'audio.advance_next');
  assert.ok(advLog && advLog.details.includes('Healthy Next Mix'));
});

await runTest('6. Retry Budget Reset', async () => {
  const h = createHarness();
  const ep = {
    guid: 'budget-reset-ep',
    title: 'Long Episode',
    podcastTitle: 'Test Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/long.mp3',
    durationSeconds: 6000
  };
  h.sandbox.state.currentEpisode = ep;
  h.audio.src = ep.audioUrl;
  h.audio.currentTime = 907.14;
  h.audio.duration = 6000;
  h.audio.ended = true;

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();
  h.audio.currentTime = 0;
  h.audio.dispatchEvent('loadedmetadata');
  await h.flushMicrotasks();

  h.audio.paused = false;
  h.audio.ended = false;
  h.audio.currentTime = 925.0;
  h.audio.dispatchEvent('timeupdate');
  await h.flushMicrotasks();

  h.audio.currentTime = 1815.0;
  h.audio.paused = true;
  h.audio.ended = true;
  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  const recoveryStarts = h.logs.filter((l) => l.event === 'audio.recovery_start');
  assert.equal(recoveryStarts.length, 2);
  assert.ok(recoveryStarts[1].details.includes('stage=direct') && recoveryStarts[1].details.includes('attempt=1') && recoveryStarts[1].details.includes('resumeAt=1815.00s'));
  assert.equal(h.advanceNextCalls.length, 0);
});

await runTest('7. Genuine End of Track', async () => {
  const h = createHarness();
  const ep = {
    guid: 'genuine-end-ep',
    title: 'Finished Episode',
    podcastTitle: 'Test Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/done.mp3'
  };
  const nextEp = {
    guid: 'next-genuine-ep',
    title: 'After Finish',
    podcastTitle: 'Test Show',
    audioUrl: 'https://cdn.example.com/after.mp3'
  };
  h.sandbox.state.currentEpisode = ep;
  h.sandbox.state.queue = [nextEp];
  h.audio.src = ep.audioUrl;
  h.audio.currentTime = 6167.5;
  h.audio.duration = 6168.06;
  h.audio.ended = true;

  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  assert.equal(h.logs.filter((l) => l.event === 'audio.recovery_start').length, 0);
  assert.equal(h.advanceNextCalls.length, 1);
  assert.equal(h.advanceNextCalls[0].guid, 'next-genuine-ep');
});

await runTest('8. User Interrupt Safety', async () => {
  const h1 = createHarness();
  const ep1 = {
    guid: 'interrupt-ep1',
    title: 'Interrupt Track',
    podcastTitle: 'Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/int1.mp3',
    durationSeconds: 6000
  };
  h1.sandbox.state.currentEpisode = ep1;
  h1.audio.src = ep1.audioUrl;
  h1.audio.currentTime = 907.14;
  h1.audio.readyState = 0;
  h1.audio.ended = true;

  h1.audio.dispatchEvent('ended');
  await h1.flushMicrotasks();

  const playsBeforePause = h1.audio.playCalls;
  h1.sandbox.pauseCurrentEngine({ intentional: true });
  h1.audio.readyState = 4;
  h1.audio.currentTime = 50;
  h1.audio.dispatchEvent('loadedmetadata');
  await h1.flushMicrotasks();

  assert.equal(h1.audio.currentTime, 50);
  assert.equal(h1.audio.playCalls, playsBeforePause);

  const h2 = createHarness();
  const epA = {
    guid: 'track-a',
    title: 'Track A',
    podcastTitle: 'Show',
    audioUrl: 'https://feeds.soundcloud.com/stream/a.mp3',
    durationSeconds: 6000
  };
  const epB = {
    guid: 'track-b',
    title: 'Track B',
    podcastTitle: 'Show',
    audioUrl: 'https://cdn.example.com/b.mp3',
    durationSeconds: 1800
  };
  h2.sandbox.state.currentEpisode = epA;
  h2.audio.src = epA.audioUrl;
  h2.audio.currentTime = 907.14;
  h2.audio.readyState = 0;
  h2.audio.ended = true;

  h2.audio.dispatchEvent('ended');
  await h2.flushMicrotasks();

  h2.audio.currentTime = 0;
  h2.audio.seekHistory = [];
  h2.sandbox.playEpisode(epB);
  h2.audio.readyState = 4;
  h2.audio.dispatchEvent('loadedmetadata');
  await h2.flushMicrotasks();

  assert.equal(h2.sandbox.state.currentEpisode.guid, 'track-b');
  assert.ok(!h2.audio.seekHistory.includes(907.14));
  assert.equal(h2.audio.currentTime, 0);
});

await runTest('9. Diagnostic Log Format Assertion', async () => {
  const h = createHarness();
  const ep = {
    guid: 'diag-ep',
    title: 'Telemetry Episode',
    podcastTitle: 'Diag Cast',
    audioUrl: 'https://cdn.example.com/diag.mp3',
    durationSeconds: 1200
  };
  h.sandbox.state.currentEpisode = ep;
  h.audio.src = ep.audioUrl;
  h.audio.currentTime = 450.25;
  h.audio.duration = 1200.5;
  h.audio.bufferedRanges = [[0, 610.3]];
  h.audio.paused = true;
  h.audio.ended = false;
  h.sandbox.setUserIntentionalPause(true);

  h.audio.dispatchEvent('pause');
  await h.flushMicrotasks();

  const pauseLog = h.logs.find((l) => l.event === 'audio.pause');
  assert.ok(pauseLog);
  assert.ok(pauseLog.details.includes('dur=1200.50s'));
  assert.ok(pauseLog.details.includes('metaDur=1200.00s'));
  assert.ok(pauseLog.details.includes('bufferedEnd=610.3s'));

  h.audio.currentTime = 1200.0;
  h.audio.ended = true;
  h.audio.dispatchEvent('ended');
  await h.flushMicrotasks();

  const endedLog = h.logs.find((l) => l.event === 'audio.ended');
  assert.ok(endedLog);
  assert.ok(endedLog.details.includes('dur=1200.50s'));
  assert.ok(endedLog.details.includes('metaDur=1200.00s'));
  assert.ok(endedLog.details.includes('bufferedEnd=610.3s'));
});

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  process.exit(1);
}
