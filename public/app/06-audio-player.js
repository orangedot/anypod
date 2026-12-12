'use strict';

// ─────────────────────────────────────────────────────────────────────────
// SECTION 21 · Audio Engine
// Sets up all <audio> element event listeners, the seek bar, the
// position-save interval (every 8 s), MediaSession API integration,
// and YouTube poll interval (every 500 ms for progress updates).
// ─────────────────────────────────────────────────────────────────────────

let _isProxyFallbackInProgress = false;
let _advanceUnplayableTimer = null;
let _bindAudioListeners = null;
let _autoResumeTimer = null;
let _autoResumeAttempts = 0;
let _transitionPauseTimer = null;
let _playbackEpoch = 0;
let _resumeStartPerf = 0;
let _resumeTriggerSource = '';
let _lastAudioCtxState = 'uninitialized';
const AUTO_RESUME_DELAYS_MS = [250, 800, 2000];

// Dual-<audio> preloading pool (ping-pong between activeAudio and standbyAudio)
let activeAudio = null;
let standbyAudio = null;
let _audioPoolUnlocked = false;
let _standbyPreloadGuid = null;
let _standbyPreloadUrl = '';

// Automated transition grace-window tracking for pause_os_focus
let _lastAutoAdvanceAt = 0;
let _lastPlayingAfterAdvanceAt = 0;
let _graceRetryTimer = null;
let _graceRetryAttempts = 0;
const GRACE_RETRY_DELAYS_MS = [250, 800];
const PREMATURE_END_TOLERANCE_SEC = 15;
const RECOVERY_PROGRESS_RESET_SEC = 15;
const RECOVERY_TIMEOUT_MS = 8000;
let _manualSeekSeq = 0;
let _recoveryState = {
  inProgress: false,
  isSeeking: false,
  stage: 0,
  attempt: 0,
  savedCurrentTime: 0,
  targetAnchorTime: 0,
  epoch: 0,
  timerId: null,
  cleanupListeners: null
};

function resolveEpisodeMetadataDuration(episode) {
  if (!episode) return 0;
  if (typeof episode.durationSeconds === 'number' && isFinite(episode.durationSeconds) && episode.durationSeconds > 0) {
    return episode.durationSeconds;
  }
  if (episode.duration !== undefined && episode.duration !== null && typeof parseDurationSeconds === 'function') {
    const parsed = parseDurationSeconds(episode.duration);
    if (isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function isPrematureEnded({ currentTime, mediaDuration, metadataDuration, toleranceSec = PREMATURE_END_TOLERANCE_SEC } = {}) {
  const cur = Number(currentTime);
  if (!isFinite(cur) || cur < 0) return false;
  const tol = (typeof toleranceSec === 'number' && isFinite(toleranceSec) && toleranceSec >= 0)
    ? toleranceSec
    : PREMATURE_END_TOLERANCE_SEC;
  const metaDur = (typeof metadataDuration === 'number' && isFinite(metadataDuration) && metadataDuration > 0)
    ? metadataDuration
    : 0;
  const mediaDur = (typeof mediaDuration === 'number' && isFinite(mediaDuration) && mediaDuration > 0)
    ? mediaDuration
    : 0;
  if (metaDur > 0 && cur < metaDur - tol) return true;
  if (mediaDur > 0 && cur < mediaDur - tol) return true;
  return false;
}

function getAudioBufferedEnd(audio) {
  if (!audio || !audio.buffered || !audio.buffered.length) return 0;
  let maxEnd = 0;
  for (let i = 0; i < audio.buffered.length; i++) {
    const end = audio.buffered.end(i);
    if (isFinite(end) && end > maxEnd) maxEnd = end;
  }
  return maxEnd;
}

function formatDurationMetric(val) {
  if (typeof val !== 'number') return 'NaN';
  if (Number.isNaN(val)) return 'NaN';
  if (!isFinite(val)) return 'Inf';
  return `${val.toFixed(2)}s`;
}

function clearRecoveryHandlersAndTimers() {
  if (_recoveryState.timerId) {
    clearTimeout(_recoveryState.timerId);
    _recoveryState.timerId = null;
  }
  if (typeof _recoveryState.cleanupListeners === 'function') {
    try { _recoveryState.cleanupListeners(); } catch (_) {}
    _recoveryState.cleanupListeners = null;
  }
}

function resetRecoveryState(reason = '') {
  const hadStage = _recoveryState.stage > 0 || _recoveryState.inProgress;
  clearRecoveryHandlersAndTimers();
  if (hadStage) {
    state.pendingStartTime = null;
  }
  if (reason && _recoveryState.stage > 0 && typeof logPlayerDiagnostic === 'function') {
    logPlayerDiagnostic('audio.recovery_reset', `reason=${reason} stage=${_recoveryState.stage}`, true);
  }
  _recoveryState.inProgress = false;
  _recoveryState.isSeeking = false;
  _recoveryState.stage = 0;
  _recoveryState.attempt = 0;
  _recoveryState.savedCurrentTime = 0;
  _recoveryState.targetAnchorTime = 0;
  _recoveryState.epoch = _playbackEpoch;
}

function abortActiveRecovery(reason = 'aborted') {
  const wasActive = _recoveryState.inProgress;
  clearRecoveryHandlersAndTimers();
  _recoveryState.inProgress = false;
  _recoveryState.isSeeking = false;
  if (wasActive) {
    state.pendingStartTime = null;
    if (typeof logPlayerDiagnostic === 'function') {
      logPlayerDiagnostic('audio.recovery_aborted', `reason=${reason} stage=${_recoveryState.stage}`);
    }
  }
}

function notifyManualSeek() {
  _manualSeekSeq += 1;
  if (_recoveryState.inProgress) {
    abortActiveRecovery('manual_seek');
  }
}
function resolveCleanEpisodeAudioUrl(episodeOrUrl) {
  if (typeof resolvePlayableAudioUrl === 'function') {
    return resolvePlayableAudioUrl(episodeOrUrl);
  }
  if (!episodeOrUrl) return '';
  const isObj = typeof episodeOrUrl === 'object';
  const raw = isObj ? (episodeOrUrl.audioUrl || episodeOrUrl.enclosureUrl || '') : String(episodeOrUrl);
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const clean = trimmed.includes('&')
    ? trimmed
        .replace(/&amp;/gi, '&')
        .replace(/&#0*38;/gi, '&')
        .replace(/&#x0*26;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'")
    : trimmed;
  if (isObj) {
    if (episodeOrUrl.audioUrl && episodeOrUrl.audioUrl !== clean) {
      episodeOrUrl.audioUrl = clean;
    } else if (!episodeOrUrl.audioUrl && clean) {
      episodeOrUrl.audioUrl = clean;
    }
    if (episodeOrUrl.enclosureUrl && episodeOrUrl.enclosureUrl !== clean) {
      episodeOrUrl.enclosureUrl = clean;
    }
  }
  return clean;
}

if (typeof window !== 'undefined') {
  window.notifyManualSeek = notifyManualSeek;
  window.isPrematureEnded = isPrematureEnded;
  window.resolveEpisodeMetadataDuration = resolveEpisodeMetadataDuration;
  window.resolveCleanEpisodeAudioUrl = resolveCleanEpisodeAudioUrl;
}

function buildAudioProxyUrl(episode) {
  const cleanUrl = resolveCleanEpisodeAudioUrl(episode);
  if (!cleanUrl) return '';
  if (episode.isYouTube || cleanUrl.includes('youtube.com') || cleanUrl.includes('youtu.be')) return '';
  if (state.experimentalSettings && state.experimentalSettings.disableAudioProxy) return '';
  return `/api/audio-proxy?url=${encodeURIComponent(cleanUrl)}`;
}
let _silentWavBlobUrl = null;
function getSilentWavBlobUrl() {
  if (_silentWavBlobUrl) return _silentWavBlobUrl;
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return '';
  const wavBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x26, 0x00, 0x00, 0x00,
    0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
    0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
    0x44, 0xac, 0x00, 0x00, 0x88, 0x58, 0x01, 0x00,
    0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74, 0x61,
    0x02, 0x00, 0x00, 0x00, 0x00, 0x00
  ]);
  _silentWavBlobUrl = URL.createObjectURL(new Blob([wavBytes], { type: 'audio/wav' }));
  return _silentWavBlobUrl;
}

// Lightweight Web Audio silent keep-alive bridge across track transitions
let _keepAliveCtx = null;
let _keepAliveOsc = null;
let _keepAliveGain = null;
let _keepAliveSuspendTimer = null;

function resolveAudioStreamConfig(episode) {
  let streamUrl = resolveCleanEpisodeAudioUrl(episode);
  if (!streamUrl) return { streamUrl: '', needsCors: false };
  const isDownloaded = Boolean(state.downloadedEpisodes && state.downloadedEpisodes[episode.guid]);
  const isVoiceBoostActive = Boolean(state.voiceBoost && state.experimentalSettings?.enableVoiceBoost);
  const isLiveTranscriptActive = Boolean(state.experimentalSettings?.enableLiveTranscript);

  if (isDownloaded) {
    streamUrl = `${streamUrl}${streamUrl.includes('?') ? '&' : '?'}offline=1`;
    return { streamUrl, needsCors: true };
  }
  if (isVoiceBoostActive || isLiveTranscriptActive || (window.location.protocol === 'https:' && streamUrl.startsWith('http://'))) {
    streamUrl = `/api/audio-proxy?url=${encodeURIComponent(streamUrl)}`;
    return { streamUrl, needsCors: true };
  }
  return { streamUrl, needsCors: false };
}

function ensureAudioPool() {
  if (!activeAudio && elements.audio) {
    activeAudio = elements.audio;
  }
  if (!standbyAudio && typeof document !== 'undefined' && activeAudio) {
    standbyAudio = document.createElement('audio');
    standbyAudio.id = 'audio-engine-standby';
    standbyAudio.preload = 'auto';
    if (activeAudio.parentNode) {
      activeAudio.parentNode.insertBefore(standbyAudio, activeAudio.nextSibling);
    }
    if (typeof _bindAudioListeners === 'function') {
      _bindAudioListeners(standbyAudio);
    }
  }
}

function unlockAudioPool() {
  ensureAudioPool();
  if (_audioPoolUnlocked || !standbyAudio) return;
  // Synchronously touch standbyAudio with a valid silent WAV Blob URL within the
  // user-gesture call stack so Chromium marks both pool elements as user-activated.
  if (!_standbyPreloadGuid && !standbyAudio.src && standbyAudio.paused) {
    const silentUrl = getSilentWavBlobUrl();
    if (!silentUrl) return;
    _audioPoolUnlocked = true;
    const prevMuted = standbyAudio.muted;
    try {
      standbyAudio.muted = true;
      standbyAudio.src = silentUrl;
      const p = standbyAudio.play();
      if (p && typeof p.then === 'function') {
        p.catch(() => {}).finally(() => {
          if (!_standbyPreloadGuid && standbyAudio && standbyAudio.src === silentUrl) {
            try {
              standbyAudio.pause();
              standbyAudio.removeAttribute('src');
            } catch (_) {}
          }
          if (standbyAudio) {
            standbyAudio.muted = prevMuted;
          }
        });
      } else {
        standbyAudio.pause();
        standbyAudio.removeAttribute('src');
        standbyAudio.muted = prevMuted;
      }
    } catch (_) {
      standbyAudio.muted = prevMuted;
    }
  }
}

function clearStandbyPreload() {
  _standbyPreloadGuid = null;
  _standbyPreloadUrl = '';
  if (standbyAudio) {
    try {
      standbyAudio.pause();
      standbyAudio.removeAttribute('src');
    } catch (_) {}
  }
}

function invalidateStaleStandbyPreload() {
  if (!_standbyPreloadGuid) return;
  const nextEp = getNextAudioCandidateForPreload();
  if (!nextEp || nextEp.guid !== _standbyPreloadGuid) {
    clearStandbyPreload();
  }
}
if (typeof window !== 'undefined') {
  window.clearStandbyPreload = clearStandbyPreload;
  window.invalidateStaleStandbyPreload = invalidateStaleStandbyPreload;
}

function isYouTubeEpisode(episode) {
  if (!episode) return false;
  return Boolean(
    episode.isYouTube ||
    episode.videoId ||
    episode.playlistId ||
    (typeof episode.audioUrl === 'string' && (episode.audioUrl.includes('youtube.com') || episode.audioUrl.includes('youtu.be')))
  );
}
if (typeof window !== 'undefined') {
  window.isYouTubeEpisode = isYouTubeEpisode;
}

function getNextAudioCandidateForPreload() {
  if (state.queue && state.queue.length > 0) {
    const candidate = state.queue.find(ep => !isYouTubeEpisode(ep) && ep.audioUrl);
    if (candidate) return candidate;
  }
  if (state.autoplayEnabled && typeof getAutoQueueEpisodes === 'function') {
    const autoList = getAutoQueueEpisodes(1);
    if (autoList.length > 0 && !isYouTubeEpisode(autoList[0]) && autoList[0].audioUrl) {
      return autoList[0];
    }
  }
  return null;
}

function maybePreloadNextTrack() {
  if (state.activeEngine !== 'audio' || !activeAudio || activeAudio.paused || !state.currentEpisode) return;
  if (state._episodeEndedTriggered) return;

  const cur = activeAudio.currentTime || 0;
  const rawDur = activeAudio.duration;
  const dur = (rawDur && isFinite(rawDur) && rawDur > 0)
    ? rawDur
    : (state.currentEpisode.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0);

  if (dur > 5 && (dur - cur) <= 5) {
    startSilentKeepAlive();
  }

  if (!(dur > 5 && (dur - cur) <= 45 && (dur - cur) > 1.0)) return;

  const nextEp = getNextAudioCandidateForPreload();
  if (!nextEp || nextEp.guid === state.currentEpisode.guid) return;
  if (_standbyPreloadGuid === nextEp.guid) return;

  ensureAudioPool();
  if (!standbyAudio) return;

  let { streamUrl, needsCors } = resolveAudioStreamConfig(nextEp);
  if (!streamUrl) return;
  if (!needsCors && standbyAudio._vbSource) {
    const cleanNextUrl = resolveCleanEpisodeAudioUrl(nextEp);
    streamUrl = `/api/audio-proxy?url=${encodeURIComponent(cleanNextUrl)}`;
    needsCors = true;
  }

  _standbyPreloadGuid = nextEp.guid;
  _standbyPreloadUrl = streamUrl;

  if (needsCors) {
    standbyAudio.crossOrigin = 'anonymous';
  } else {
    standbyAudio.removeAttribute('crossorigin');
  }
  standbyAudio.loop = false;
  standbyAudio.preload = 'auto';
  standbyAudio.src = streamUrl;
  standbyAudio.playbackRate = state.playbackSpeed || 1.0;

  // Apply saved resume position on standby if applicable
  const savedPos = state.playbackPositions?.[nextEp.guid];
  const nextDur = nextEp.duration ? parseDurationSeconds(nextEp.duration) : 0;
  const isCompleted = savedPos && (savedPos.completed === true || savedPos.completed === 1);
  const isNearEnd = savedPos && nextDur > 10 && savedPos.position >= nextDur - 5;
  const resumePos = (savedPos && savedPos.position > 1 && !isCompleted && !isNearEnd) ? savedPos.position : 0;
  if (resumePos > 1) {
    const preloadGuid = nextEp.guid;
    standbyAudio.addEventListener('loadedmetadata', () => {
      if (_standbyPreloadGuid === preloadGuid && standbyAudio && standbyAudio.readyState >= 1) {
        try {
          if (Math.abs((standbyAudio.currentTime || 0) - resumePos) > 1.5) {
            standbyAudio.currentTime = resumePos;
          }
        } catch (_) {}
      }
    }, { once: true });
  }

  try {
    logPlayerDiagnostic('audio.preload_start', `Preloading next track "${nextEp.title}" (remaining=${(dur - cur).toFixed(1)}s)`, true);
  } catch (_) {}
}

function cancelKeepAliveSuspendTimer() {
  if (_keepAliveSuspendTimer) {
    clearTimeout(_keepAliveSuspendTimer);
    _keepAliveSuspendTimer = null;
  }
}

function scheduleKeepAliveSuspend(delayMs = 2000) {
  cancelKeepAliveSuspendTimer();
  _keepAliveSuspendTimer = setTimeout(() => {
    _keepAliveSuspendTimer = null;
    if (state.playbackStatus === 'playing' && elements.audio && !elements.audio.paused && !state._episodeEndedTriggered) {
      stopSilentKeepAlive();
    }
  }, delayMs);
}

function startSilentKeepAlive() {
  cancelKeepAliveSuspendTimer();
  if (typeof window === 'undefined') return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;

  try {
    if (!_keepAliveCtx || _keepAliveCtx.state === 'closed') {
      _keepAliveCtx = new AudioCtx();
      _keepAliveOsc = _keepAliveCtx.createOscillator();
      _keepAliveGain = _keepAliveCtx.createGain();
      _keepAliveOsc.frequency.setValueAtTime(1, _keepAliveCtx.currentTime);
      _keepAliveGain.gain.setValueAtTime(0.0001, _keepAliveCtx.currentTime);
      _keepAliveOsc.connect(_keepAliveGain);
      _keepAliveGain.connect(_keepAliveCtx.destination);
      _keepAliveOsc.start();
    }
    if (_keepAliveCtx.state === 'suspended' || _keepAliveCtx.state === 'interrupted') {
      _keepAliveCtx.resume().catch(() => {});
    }
  } catch (_) {}
}

function stopSilentKeepAlive() {
  cancelKeepAliveSuspendTimer();
  if (_keepAliveCtx && _keepAliveCtx.state === 'running') {
    try {
      _keepAliveCtx.suspend().catch(() => {});
    } catch (_) {}
  }
}
if (typeof window !== 'undefined') {
  window.stopSilentKeepAlive = stopSilentKeepAlive;
}

function markResumeStart(source) {
  _resumeStartPerf = performance.now();
  _resumeTriggerSource = source;
}

function formatAudioTelemetry(audio) {
  if (!audio) return 'no-audio';
  const cur = (audio.currentTime || 0).toFixed(2);
  const durLabel = formatDurationMetric(audio.duration);
  const metaDur = resolveEpisodeMetadataDuration(state.currentEpisode);
  const metaDurLabel = metaDur > 0 ? `${metaDur.toFixed(2)}s` : '0s';
  const bufferedEnd = getAudioBufferedEnd(audio);
  const errCode = audio.error && audio.error.code !== undefined ? audio.error.code : 'none';
  const ranges = [];
  if (audio.buffered) {
    for (let i = 0; i < audio.buffered.length; i++) {
      ranges.push(`[${audio.buffered.start(i).toFixed(1)}-${audio.buffered.end(i).toFixed(1)}]`);
    }
  }
  return `cur=${cur}s dur=${durLabel} metaDur=${metaDurLabel} bufferedEnd=${bufferedEnd.toFixed(1)}s readyState=${audio.readyState} networkState=${audio.networkState} err=${errCode} buffered=${ranges.join(',') || 'none'}`;
}

function isTimeInBufferedRanges(audio, targetTime) {
  if (!audio || !audio.buffered || !isFinite(targetTime)) return false;
  for (let i = 0; i < audio.buffered.length; i++) {
    if (targetTime >= audio.buffered.start(i) && targetTime <= audio.buffered.end(i)) {
      return true;
    }
  }
  return false;
}

function shouldSkipAudioSeek(audio, targetTime) {
  if (!audio || !isFinite(targetTime)) return true;
  return Math.abs((audio.currentTime || 0) - targetTime) < 1.5;
}

function cancelPendingAutoResume() {
  if (_autoResumeTimer) {
    clearTimeout(_autoResumeTimer);
    _autoResumeTimer = null;
  }
  if (_transitionPauseTimer) {
    clearTimeout(_transitionPauseTimer);
    _transitionPauseTimer = null;
  }
  if (_graceRetryTimer) {
    clearTimeout(_graceRetryTimer);
    _graceRetryTimer = null;
  }
  _autoResumeAttempts = 0;
  _graceRetryAttempts = 0;
}

function scheduleGraceRetry(epoch, contextInfo = '') {
  if (_graceRetryTimer || state._userIntentionalPause || state._osAudioFocusLost) return;
  if (_graceRetryAttempts >= GRACE_RETRY_DELAYS_MS.length) {
    const curAudio = elements.audio;
    const cur = curAudio ? (curAudio.currentTime || 0) : 0;
    const readyState = curAudio ? curAudio.readyState : 0;
    state._osAudioFocusLost = true;
    state._pendingBgPlayResume = false;
    cancelPendingAutoResume();
    stopSilentKeepAlive();
    logPlayerDiagnostic('audio.pause_os_focus', `External/OS pause respected after grace retries exhausted (hidden=${Boolean(document.hidden)}, readyState=${readyState}, cur=${cur.toFixed(2)}s)`);
    state.playbackStatus = 'paused';
    syncPlaybackButtons();
    syncMediaSession(state.currentEpisode, false);
    liveTranscription.onPlayStateChange(false);
    return;
  }

  const attemptNum = _graceRetryAttempts + 1;
  const delayMs = GRACE_RETRY_DELAYS_MS[_graceRetryAttempts];
  _graceRetryAttempts = attemptNum;

  logPlayerDiagnostic(
    'audio.pause_transition_grace_retry',
    `Attempt ${attemptNum}/${GRACE_RETRY_DELAYS_MS.length} in ${delayMs}ms${contextInfo ? ` ${contextInfo}` : ''}`
  );
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
  }

  _graceRetryTimer = setTimeout(() => {
    _graceRetryTimer = null;
    if (epoch !== _playbackEpoch) return;
    const curAudio = elements.audio;
    if (state.activeEngine !== 'audio' || state._userIntentionalPause || state._osAudioFocusLost || !curAudio || !curAudio.paused || curAudio.ended) {
      return;
    }
    resumeActiveAudioContext();
    startSilentKeepAlive();
    const p = curAudio.play();
    if (p !== undefined) {
      p.then(() => {
        if (epoch !== _playbackEpoch) return;
        logPlayerDiagnostic('audio.pause_transition_grace_retry', `Attempt ${attemptNum} succeeded at cur=${(curAudio.currentTime || 0).toFixed(2)}s`);
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
        syncMediaSession(state.currentEpisode, false);
      }).catch((err) => {
        logPlayerDiagnostic('audio.pause_transition_grace_retry', `Attempt ${attemptNum} failed: ${err?.name || 'Error'}: ${err?.message || 'blocked'}`);
        if (epoch !== _playbackEpoch) return;
        scheduleGraceRetry(epoch);
      });
    }
  }, delayMs);
}

function setUserIntentionalPause(value) {
  state._userIntentionalPause = Boolean(value);
  if (state._userIntentionalPause) {
    cancelPendingAutoResume();
  } else {
    state._osAudioFocusLost = false;
  }
}

function resumeActiveAudioContext() {
  if (_keepAliveCtx && (_keepAliveCtx.state === 'suspended' || _keepAliveCtx.state === 'interrupted')) {
    _keepAliveCtx.resume().catch(() => {});
  }
  if (typeof _voiceBoostCtx !== 'undefined' && _voiceBoostCtx && (_voiceBoostCtx.state === 'suspended' || _voiceBoostCtx.state === 'interrupted')) {
    const startPerf = performance.now();
    const prevState = _voiceBoostCtx.state;
    _voiceBoostCtx.resume().then(() => {
      const durMs = (performance.now() - startPerf).toFixed(1);
      logPlayerDiagnostic('[AudioContext] statechange', `${prevState}->${_voiceBoostCtx.state} resumeMs=${durMs}`);
    }).catch(() => {});
  }
}

function scheduleAutoResume(epoch) {
  if (_autoResumeTimer || state._userIntentionalPause || state._osAudioFocusLost) return;
  if (_autoResumeAttempts >= AUTO_RESUME_DELAYS_MS.length) {
    const audio = elements.audio;
    const cur = audio ? (audio.currentTime || 0) : 0;
    logPlayerDiagnostic('auto_resume_failed', `Exhausted ${AUTO_RESUME_DELAYS_MS.length} auto-resume attempts at cur=${cur.toFixed(2)}s`);
    if (typeof triggerAudioProxyFallback === 'function' && audio && audio.src && !audio.src.includes('/api/audio-proxy') && state.currentEpisode?.audioUrl) {
      triggerAudioProxyFallback(`Auto-resume exhausted (${_autoResumeAttempts} attempts)`);
      return;
    }
    state.playbackStatus = 'paused';
    syncPlaybackButtons();
    syncMediaSession(state.currentEpisode, false);
    stopSilentKeepAlive();
    liveTranscription.onPlayStateChange(false);
    return;
  }

  const attemptNum = _autoResumeAttempts + 1;
  const delayMs = AUTO_RESUME_DELAYS_MS[_autoResumeAttempts];
  _autoResumeAttempts = attemptNum;
  const curPos = elements.audio ? (elements.audio.currentTime || 0) : 0;
  logPlayerDiagnostic('auto_resume_attempt', `Attempt ${attemptNum}/${AUTO_RESUME_DELAYS_MS.length} in ${delayMs}ms at cur=${curPos.toFixed(2)}s`);

  _autoResumeTimer = setTimeout(() => {
    _autoResumeTimer = null;
    if (epoch !== _playbackEpoch) return;
    const audio = elements.audio;
    if (state.activeEngine !== 'audio' || state._userIntentionalPause || !audio || !audio.paused || audio.ended) {
      return;
    }
    markResumeStart('AutoResume');
    logPlayerDiagnostic('auto_resume_requested', formatAudioTelemetry(audio));
    resumeActiveAudioContext();
    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise.then(() => {
        if (epoch !== _playbackEpoch) return;
        _autoResumeAttempts = 0;
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
        syncMediaSession(state.currentEpisode, false);
      }).catch(err => {
        logPlayerDiagnostic('auto_resume_failed', `Attempt ${attemptNum} failed: ${err?.name || 'Error'}: ${err?.message || 'blocked'}`);
        if (epoch !== _playbackEpoch) return;
        if (!state._userIntentionalPause && elements.audio && elements.audio.paused && !elements.audio.ended) {
          scheduleAutoResume(epoch);
        }
      });
    }
  }, delayMs);
}

function handleUnplayableTrackInQueue() {
  if (_advanceUnplayableTimer) return;
  if ((state.queue && state.queue.length > 0) || state.autoplayEnabled) {
    logPlayerDiagnostic('audio.advance_unplayable', `Track failed to load: "${state.currentEpisode?.title || ''}" -> Auto-advancing to next track`);
    console.warn('[Anypod] Track unplayable. Auto-advancing playlist in 1.5s...');
    _advanceUnplayableTimer = setTimeout(() => {
      _advanceUnplayableTimer = null;
      playNextEpisode({ isAutoAdvance: true });
    }, 1500);
  }
}

function triggerAudioProxyFallback(reason) {
  if (typeof document !== 'undefined' && document.hidden) return;
  if (_isProxyFallbackInProgress) return;
  const cleanCurrentAudioUrl = resolveCleanEpisodeAudioUrl(state.currentEpisode);
  if (!cleanCurrentAudioUrl) return;
  if (state.currentEpisode.isYouTube || cleanCurrentAudioUrl.includes('youtube.com') || cleanCurrentAudioUrl.includes('youtu.be')) return;
  if (elements.audio && elements.audio.src && elements.audio.src.includes('/api/audio-proxy')) return;

  _isProxyFallbackInProgress = true;
  state.playbackStatus = 'loading';
  state._trackStartTime = Date.now();
  state._audioSpuriousPauseRetries = 0;
  syncPlaybackButtons();

  const proxySrc = `/api/audio-proxy?url=${encodeURIComponent(cleanCurrentAudioUrl)}`;
  window.__ANYPOD_CURRENT_STREAM_URL = proxySrc;
  logPlayerDiagnostic('audio.error_proxy_fallback', `${reason}. Switching to proxy URL`);
  if (state.experimentalSettings?.enableVerboseDiagnostics) console.log('[Anypod Audio Stream URL (Proxy Fallback)]:', proxySrc);

  const savedTime = state.pendingStartTime || (elements.audio ? elements.audio.currentTime : 0) || 0;
  if (elements.audio) {
    if (state.voiceBoost || state.experimentalSettings?.enableTranscript) {
      elements.audio.crossOrigin = 'anonymous';
    }
    elements.audio.src = proxySrc;
    if (savedTime > 1) {
      try { elements.audio.currentTime = savedTime; } catch (_) {}
      elements.audio.addEventListener('loadedmetadata', () => {
        if (savedTime > 1 && Math.abs(elements.audio.currentTime - savedTime) > 2) {
          elements.audio.currentTime = savedTime;
        }
      }, { once: true });
    } else {
      try { elements.audio.currentTime = 0; } catch (_) {}
    }

    elements.audio.playbackRate = state.playbackSpeed || 1.0;
    const playPromise = elements.audio.play();
    if (playPromise !== undefined) {
      playPromise.then(() => {
        _isProxyFallbackInProgress = false;
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
        syncMediaSession(state.currentEpisode, true);
      }).catch(err => {
        _isProxyFallbackInProgress = false;
        if (err && err.name === 'AbortError') return;
        state.playbackStatus = 'paused';
        syncPlaybackButtons();
        logPlayerDiagnostic('audio.play_failed_after_fallback', err?.message || 'Playback blocked');
        handleUnplayableTrackInQueue();
      });
    }
  }
}

let _audioEnginesInitialized = false;

function setupAudioEngines() {
  if (_audioEnginesInitialized) return;
  _audioEnginesInitialized = true;
  const applyPendingAudioSeek = () => {
    if (state.pendingStartTime === null || state.pendingStartTime === undefined || state.pendingStartTime <= 1) return;
    const target = state.pendingStartTime;
    if (shouldSkipAudioSeek(elements.audio, target)) {
      state.pendingStartTime = null;
      return;
    }
    try {
      if (elements.audio.seekable && elements.audio.seekable.length > 0) {
        elements.audio.currentTime = target;
        state.pendingStartTime = null;
      } else if (elements.audio.duration && elements.audio.duration > 0 && isFinite(elements.audio.duration)) {
        elements.audio.currentTime = Math.min(target, elements.audio.duration);
        state.pendingStartTime = null;
      } else if (elements.audio.readyState >= 1) {
        elements.audio.currentTime = target;
        state.pendingStartTime = null;
      }
    } catch (_) {}
  };

  function startRecoveryStage(stageNum, resumeAt, triggerReason = 'ended') {
    const audio = elements.audio;
    const episode = state.currentEpisode;
    const cleanTargetUrl = resolveCleanEpisodeAudioUrl(episode);
    if (!audio || !episode || !cleanTargetUrl || state.activeEngine !== 'audio') return false;
    if (state._userIntentionalPause) return false;

    clearRecoveryHandlersAndTimers();

    const epoch = _playbackEpoch;
    const seekSeq = _manualSeekSeq;
    const stageName = stageNum === 1 ? 'direct' : 'proxy';
    let targetSrc = cleanTargetUrl;
    let isUsingProxy = false;

    if (stageNum === 2) {
      const proxyUrl = buildAudioProxyUrl(episode);
      if (proxyUrl) {
        targetSrc = proxyUrl;
        isUsingProxy = true;
      } else {
        targetSrc = cleanTargetUrl;
      }
    }

    _recoveryState.inProgress = true;
    _recoveryState.stage = stageNum;
    _recoveryState.attempt = stageNum;
    _recoveryState.savedCurrentTime = resumeAt;
    _recoveryState.targetAnchorTime = resumeAt;
    _recoveryState.epoch = epoch;

    state._episodeEndedTriggered = false;
    state.playbackStatus = 'loading';
    state.pendingStartTime = resumeAt > 1 ? resumeAt : null;
    syncPlaybackButtons();

    logPlayerDiagnostic(
      'audio.recovery_start',
      `stage=${stageName} attempt=${stageNum} resumeAt=${resumeAt.toFixed(2)}s reason=${triggerReason}`
    );

    const runLoadAndPlay = () => {
      if (epoch !== _playbackEpoch || audio !== elements.audio || !_recoveryState.inProgress || state._userIntentionalPause || _manualSeekSeq !== seekSeq) {
        return;
      }

      window.__ANYPOD_CURRENT_STREAM_URL = targetSrc;
      if (isUsingProxy && (state.voiceBoost || state.experimentalSettings?.enableTranscript || state.experimentalSettings?.enableLiveTranscript)) {
        audio.crossOrigin = 'anonymous';
      } else if (!isUsingProxy && !state.downloadedEpisodes?.[episode.guid] && !state.voiceBoost) {
        if (typeof audio.removeAttribute === 'function') {
          audio.removeAttribute('crossorigin');
        }
      }

      let settledPlay = false;
      let metadataHandled = false;

      const cleanup = () => {
        if (_recoveryState.timerId) {
          clearTimeout(_recoveryState.timerId);
          _recoveryState.timerId = null;
        }
        audio.removeEventListener('loadedmetadata', onReady);
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('error', onRecoveryError);
        if (_recoveryState.cleanupListeners === cleanup) {
          _recoveryState.cleanupListeners = null;
        }
      };

      const isStaleOrInterrupted = () => {
        return (
          epoch !== _playbackEpoch ||
          audio !== elements.audio ||
          !_recoveryState.inProgress ||
          _recoveryState.stage !== stageNum ||
          state._userIntentionalPause ||
          _manualSeekSeq !== seekSeq ||
          state.activeEngine !== 'audio'
        );
      };

      const failCurrentStage = (failReason) => {
        if (isStaleOrInterrupted()) {
          cleanup();
          return;
        }
        cleanup();
        _recoveryState.inProgress = false;
        if (stageNum === 1) {
          startRecoveryStage(2, resumeAt, failReason);
        } else {
          logPlayerDiagnostic(
            'audio.recovery_exhausted',
            `stage=${stageName} attempt=${stageNum} resumeAt=${resumeAt.toFixed(2)}s reason=${failReason} ${formatAudioTelemetry(audio)}`
          );
          resetRecoveryState('exhausted');
          state._episodeEndedTriggered = true;
          state.playbackStatus = 'loading';
          syncPlaybackButtons();
          onEpisodeEnded();
        }
      };

      const applySeekAndPlay = () => {
        if (isStaleOrInterrupted()) {
          cleanup();
          return;
        }
        if (resumeAt > 1 && !metadataHandled) {
          metadataHandled = true;
          try {
            if (Math.abs((audio.currentTime || 0) - resumeAt) > 1.0) {
              _recoveryState.isSeeking = true;
              audio.currentTime = resumeAt;
              _recoveryState.isSeeking = false;
            }
            state.pendingStartTime = null;
          } catch (_) {
            _recoveryState.isSeeking = false;
          }
        }
        if (settledPlay) return;
        settledPlay = true;
        cleanup();
        audio.playbackRate = state.playbackSpeed || 1.0;
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise.then(() => {
            if (epoch !== _playbackEpoch || audio !== elements.audio || state._userIntentionalPause || _manualSeekSeq !== seekSeq) {
              return;
            }
            _recoveryState.inProgress = false;
            state.playbackStatus = 'playing';
            syncPlaybackButtons();
            syncMediaSession(state.currentEpisode, true);
          }).catch((err) => {
            if (epoch !== _playbackEpoch || audio !== elements.audio || state._userIntentionalPause || _manualSeekSeq !== seekSeq) {
              return;
            }
            if (err && err.name === 'AbortError') return;
            failCurrentStage(`play_rejected:${err?.name || 'Error'}`);
          });
        } else {
          _recoveryState.inProgress = false;
          state.playbackStatus = 'playing';
          syncPlaybackButtons();
        }
      };

      const onReady = () => {
        applySeekAndPlay();
      };

      const onRecoveryError = () => {
        const err = audio.error;
        failCurrentStage(`media_error:${err?.code || 'unknown'}`);
      };

      _recoveryState.cleanupListeners = cleanup;
      audio.addEventListener('loadedmetadata', onReady);
      audio.addEventListener('canplay', onReady);
      audio.addEventListener('error', onRecoveryError);

      _recoveryState.timerId = setTimeout(() => {
        failCurrentStage('recovery_timeout');
      }, RECOVERY_TIMEOUT_MS);

      audio.src = targetSrc;
      if (typeof audio.load === 'function') {
        audio.load();
      }
    };

    if (stageNum === 2 && !isUsingProxy) {
      _recoveryState.timerId = setTimeout(() => {
        _recoveryState.timerId = null;
        runLoadAndPlay();
      }, 300);
    } else {
      runLoadAndPlay();
    }
    return true;
  }

  function triggerEpisodeEnd(reason = 'ended') {
    if (state._episodeEndedTriggered) return;
    const audio = elements.audio;
    const cur = audio ? (audio.currentTime || 0) : 0;
    if (cur < 5 && !_recoveryState.inProgress && state._trackStartTime && (Date.now() - state._trackStartTime < 1500)) {
      logPlayerDiagnostic('audio.end_ignored', `Ignored premature ${reason} within 1.5s of track start`, true);
      if (state.activeEngine === 'audio' && elements.audio && !state._userIntentionalPause && !state._osAudioFocusLost) {
        const epoch = _playbackEpoch;
        setTimeout(() => {
          if (epoch !== _playbackEpoch) return;
          if (state.activeEngine === 'audio' && !state._userIntentionalPause && !state._osAudioFocusLost && (state.playbackStatus === 'loading' || state.playbackStatus === 'playing') && elements.audio && elements.audio.paused) {
            logPlayerDiagnostic('audio.resume_after_prior_ended', `Resuming play for incoming track after prior EOF`, true);
            elements.audio.play().then(() => {
              state.playbackStatus = 'playing';
              syncPlaybackButtons();
            }).catch(() => {});
          }
        }, 150);
      }
      return;
    }
    if (reason !== 'event: ended') {
      if (state.playbackStatus === 'loading') return;
      if (state._trackStartTime && (Date.now() - state._trackStartTime < 4000)) return;
    }

    if (state.activeEngine === 'audio' && reason === 'event: ended' && audio && state.currentEpisode && !state._userIntentionalPause) {
      const rawDur = audio.duration;
      const metaDur = resolveEpisodeMetadataDuration(state.currentEpisode);
      if (isPrematureEnded({
        currentTime: cur,
        mediaDuration: rawDur,
        metadataDuration: metaDur,
        toleranceSec: PREMATURE_END_TOLERANCE_SEC
      })) {
        if (!_recoveryState.inProgress && _recoveryState.stage > 0 && cur >= _recoveryState.targetAnchorTime + RECOVERY_PROGRESS_RESET_SEC) {
          resetRecoveryState('progressed_past_recovery_threshold');
        }
        const durMismatchNote = (metaDur > 0 && isFinite(rawDur) && rawDur > 0 && (metaDur - rawDur) > PREMATURE_END_TOLERANCE_SEC)
          ? ` dur_mismatch(dur=${rawDur.toFixed(2)}s vs metaDur=${metaDur.toFixed(2)}s)`
          : '';
        logPlayerDiagnostic(
          'audio.premature_ended_detected',
          `${formatAudioTelemetry(audio)} stage=${_recoveryState.stage}${durMismatchNote}`
        );
        const resumeAt = cur > 1 ? cur : (_recoveryState.savedCurrentTime || 0);
        if (_recoveryState.stage === 0) {
          if (startRecoveryStage(1, resumeAt, 'premature_ended')) return;
        } else if (_recoveryState.stage === 1) {
          if (startRecoveryStage(2, resumeAt, 'premature_ended_stage1')) return;
        } else {
          logPlayerDiagnostic(
            'audio.recovery_exhausted',
            `stage=proxy attempt=${_recoveryState.attempt} resumeAt=${resumeAt.toFixed(2)}s ${formatAudioTelemetry(audio)}`
          );
          resetRecoveryState('exhausted');
        }
      }
    }

    state._episodeEndedTriggered = true;
    clearRecoveryHandlersAndTimers();
    cancelPendingAutoResume();
    if (state.activeEngine === 'audio') {
      startSilentKeepAlive();
      logPlayerDiagnostic(
        'audio.ended',
        `Track finished (${reason}): "${state.currentEpisode?.title || ''}" -> Advancing queue (${formatAudioTelemetry(audio)})`
      );
      state.playbackStatus = 'loading';
      syncPlaybackButtons();
      onEpisodeEnded();
    }
  }

  function checkEpisodeEndWatchdog() {
    if (state.activeEngine !== 'audio' || !elements.audio || !state.currentEpisode) return;
    if (state._episodeEndedTriggered) return;
    // CRITICAL: Watchdog must NEVER run while loading a new track or paused.
    if (state.playbackStatus !== 'playing') return;
    if (elements.audio.paused) return;
    if (elements.audio.readyState < 2) return;
    // Stale currentTime guard: ensure track has been playing for at least 4 seconds
    if (state._trackStartTime && (Date.now() - state._trackStartTime < 4000)) return;

    const audio = elements.audio;
    const cur = audio.currentTime || 0;
    if (cur < 2.0) return;

    const rawDur = audio.duration;
    const dur = (rawDur && isFinite(rawDur) && rawDur > 0)
      ? rawDur
      : (state.currentEpisode.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0);

    // If track is > 5s and currentTime is within 0.75s of the end (or past it):
    if (dur > 5 && cur >= Math.max(1, dur - 0.75)) {
      triggerEpisodeEnd('watchdog: near-end');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Silent Decoder Stall Watchdog (Self-Healing Audio Agent)
  // Catches Android Chrome / mobile pipeline freezes where audio.paused === false,
  // playbackStatus === 'playing', and plenty of audio is buffered ahead in memory,
  // but currentTime completely freezes without any DOM error or waiting event.
  // ─────────────────────────────────────────────────────────────────────────
  let _lastStallCheckPos = -1;
  let _stallTicks = 0;
  let _stallRecoveryAttempts = 0;
  let _isStallRecovering = false;

  function getAudioBufferedAhead(curPos) {
    if (!elements.audio || !elements.audio.buffered) return 0;
    const ranges = elements.audio.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (curPos >= (ranges.start(i) - 0.5) && curPos <= ranges.end(i)) {
        return Math.max(0, ranges.end(i) - curPos);
      }
    }
    return 0;
  }

  async function checkSilentStallWatchdog() {
    if (_isStallRecovering) return;
    if (state.activeEngine !== 'audio' || !elements.audio || !state.currentEpisode) {
      _stallTicks = 0;
      _lastStallCheckPos = -1;
      return;
    }
    if (state.playbackStatus !== 'playing' || elements.audio.paused || elements.audio.seeking) {
      _stallTicks = 0;
      _lastStallCheckPos = -1;
      return;
    }
    // Give newly loaded tracks 5s to stabilize before checking for stalls
    if (state._trackStartTime && (Date.now() - state._trackStartTime < 5000)) {
      _lastStallCheckPos = elements.audio.currentTime || 0;
      return;
    }

    const cur = elements.audio.currentTime || 0;
    const dur = elements.audio.duration || 0;

    // Do not flag stall if we are at the very end of track (near-end watchdog will trigger end)
    if (dur > 5 && cur >= dur - 1.5) {
      _stallTicks = 0;
      _lastStallCheckPos = cur;
      return;
    }

    if (_lastStallCheckPos >= 0) {
      const delta = Math.abs(cur - _lastStallCheckPos);
      const bufferedAhead = getAudioBufferedAhead(cur);

      // Condition: playback position hasn't moved (< 0.05s) despite having ample buffer (> 4s ahead)
      if (delta < 0.05 && bufferedAhead >= 4.0) {
        _stallTicks++;
        if (_stallTicks >= 2) { // 2 consecutive checks (2 x 1.5s = 3s stalled with full buffer)
          _isStallRecovering = true;
          _stallRecoveryAttempts++;
          logPlayerDiagnostic(
            'audio.silent_stall_detected',
            `Playback stalled at pos=${cur.toFixed(2)}s with ${bufferedAhead.toFixed(1)}s buffer ahead (attempt ${_stallRecoveryAttempts}/3, bg=${Boolean(document.hidden)})`
          );
          console.warn(`[Anypod Stall Watchdog] Silent decoder stall detected at ${cur.toFixed(2)}s (${bufferedAhead.toFixed(1)}s buffered). Executing recovery attempt ${_stallRecoveryAttempts}...`);

          try {
            // Step 1: Resume any suspended Web Audio context & nudge playback head
            resumeActiveAudioContext();

            if (_stallRecoveryAttempts === 1) {
              // Micro-nudge: flush pipeline by tiny forward seek + play
              elements.audio.currentTime = cur + 0.05;
              await elements.audio.play();
              logPlayerDiagnostic('audio.stall_nudge_recovered', `Micro-nudge to pos=${elements.audio.currentTime.toFixed(2)}s`);
            } else if (_stallRecoveryAttempts === 2) {
              // Step 2: Stream re-bind to flush locked hardware decoder
              startSilentKeepAlive();
              const currentSrc = elements.audio.currentSrc || elements.audio.src;
              state.pendingStartTime = cur + 0.1;
              elements.audio.src = currentSrc;
              elements.audio.playbackRate = state.playbackSpeed || 1.0;
              await elements.audio.play();
              logPlayerDiagnostic('audio.stall_rebind_recovered', `Stream re-bound to pos=${elements.audio.currentTime.toFixed(2)}s`);
            } else {
              // Step 3: Decoder locked permanently on direct CDN (e.g. malformed ad stitch); fallback to proxy
              _stallRecoveryAttempts = 0;
              _stallTicks = 0;
              if (typeof triggerAudioProxyFallback === 'function' && !elements.audio.src.includes('/api/audio-proxy')) {
                logPlayerDiagnostic('audio.stall_proxy_fallback', `Falling back to audio proxy after repeated decoder stalls`);
                triggerAudioProxyFallback(`Repeated silent hardware stalls at ${cur.toFixed(1)}s`);
              }
            }
          } catch (err) {
            logPlayerDiagnostic('audio.stall_recovery_failed', err?.message || String(err));
          } finally {
            _stallTicks = 0;
            _lastStallCheckPos = elements.audio ? elements.audio.currentTime : -1;
            _isStallRecovering = false;
          }
        }
      } else {
        _stallTicks = 0;
        _stallRecoveryAttempts = 0;
      }
    }

    _lastStallCheckPos = cur;
  }

  function checkYouTubeEndWatchdog() {
    if (state.activeEngine !== 'youtube' || !state.ytPlayer || !state.currentEpisode) return;
    if (state._episodeEndedTriggered) return;
    if (state.playbackStatus !== 'playing') return;
    if (state._trackStartTime && (Date.now() - state._trackStartTime < 4000)) return;

    let cur = 0;
    let dur = 0;
    try {
      if (typeof state.ytPlayer.getCurrentTime === 'function') cur = state.ytPlayer.getCurrentTime() || 0;
      if (typeof state.ytPlayer.getDuration === 'function') dur = state.ytPlayer.getDuration() || 0;
    } catch (_) {}

    if (cur < 2.0) return;
    if (dur > 5 && cur >= Math.max(1, dur - 0.75)) {
      state._episodeEndedTriggered = true;
      logPlayerDiagnostic('youtube.watchdog_ended', `Watchdog detected track end at cur=${cur.toFixed(1)}s/${dur.toFixed(1)}s -> Advancing queue`);
      state.playbackStatus = 'loading';
      syncPlaybackButtons();
      onEpisodeEnded();
    }
  }

  function attachAudioElementListeners(targetAudio) {
    const audio = targetAudio;
    if (!audio) return;

    audio.addEventListener('timeupdate', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio') {
      updateProgress();
      checkEpisodeEndWatchdog();
      maybePreloadNextTrack();
      const cur = audio.currentTime || 0;
      if (cur > 2.5 && state._audioSpuriousPauseRetries > 0) {
        state._audioSpuriousPauseRetries = 0;
      }
    }
  });

  audio.addEventListener('loadedmetadata', () => {
    if (audio !== elements.audio) return;
    applyPendingAudioSeek();
    if (state.activeEngine === 'audio') {
      updateDuration();
      if (audio.duration && state.currentEpisode && !document.hidden && state.isTabActive && typeof initOrLoadEpisodeTimeline === 'function') {
        initOrLoadEpisodeTimeline(state.currentEpisode, audio.duration);
      }
      if (state.currentEpisode) {
        syncMediaSession(state.currentEpisode, false);
      }
      if (!state._userIntentionalPause && !state._osAudioFocusLost && (state.playbackStatus === 'loading' || state.playbackStatus === 'playing') && audio.paused) {
        audio.play().then(() => {
          state.playbackStatus = 'playing';
          syncPlaybackButtons();
        }).catch(() => {});
      }
    }
  });

  audio.addEventListener('durationchange', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio' && audio.duration && state.currentEpisode && !document.hidden && state.isTabActive && typeof initOrLoadEpisodeTimeline === 'function') {
      initOrLoadEpisodeTimeline(state.currentEpisode, audio.duration);
    }
  });

  audio.addEventListener('ended', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio') {
      triggerEpisodeEnd('event: ended');
    }
  });

  audio.addEventListener('loadstart', () => {
    if (audio !== elements.audio) return;
    // Only set loading if audio is actively playing or attempting to play,
    // so restoring a paused episode on reload keeps the paused state intact!
    if (state.activeEngine === 'audio' && state.currentEpisode && (!audio.paused || state.playbackStatus === 'playing')) {
      state.playbackStatus = 'loading';
      syncPlaybackButtons();
    }
  });

  audio.addEventListener('waiting', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio') {
      const cur = audio.currentTime || 0;
      const rawDur = audio.duration;
      const dur = (rawDur && isFinite(rawDur) && rawDur > 0)
        ? rawDur
        : (state.currentEpisode?.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0);
      if (state.playbackStatus === 'playing' && (!state._trackStartTime || Date.now() - state._trackStartTime >= 4000) && cur > 2.0 && dur > 5 && cur >= Math.max(1, dur - 2.5)) {
        triggerEpisodeEnd('waiting-near-end');
        return;
      }
      logPlayerDiagnostic('audio.waiting', formatAudioTelemetry(audio));
      startSilentKeepAlive();
      state.playbackStatus = 'loading';
      syncPlaybackButtons();
    }
  });

  audio.addEventListener('seeking', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio') {
      if (!_recoveryState.isSeeking && _recoveryState.inProgress) {
        notifyManualSeek();
      }
      logPlayerDiagnostic('audio.seeking', formatAudioTelemetry(audio));
    }
  });

  audio.addEventListener('seeked', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio') {
      logPlayerDiagnostic('audio.seeked', formatAudioTelemetry(audio));
    }
  });

  audio.addEventListener('canplay', () => {
    if (audio !== elements.audio) {
      if (audio === standbyAudio && _standbyPreloadGuid) {
        logPlayerDiagnostic('audio.preload_ready', `Standby readyState=${audio.readyState} for guid=${_standbyPreloadGuid}`, true);
      }
      return;
    }
    applyPendingAudioSeek();
    if (state.activeEngine === 'audio') {
      logPlayerDiagnostic('audio.canplay', `paused=${audio.paused} ${formatAudioTelemetry(audio)}`);
      if (!audio.paused) {
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
        if (state.currentEpisode) {
          syncMediaSession(state.currentEpisode, false);
        }
      } else if (!state._userIntentionalPause && !state._osAudioFocusLost && (state.playbackStatus === 'loading' || state.playbackStatus === 'playing')) {
        audio.play().then(() => {
          state.playbackStatus = 'playing';
          syncPlaybackButtons();
          if (state.currentEpisode) {
            syncMediaSession(state.currentEpisode, false);
          }
        }).catch(() => {});
      }
    }
  });

  audio.addEventListener('playing', () => {
    if (audio !== elements.audio) return;
    applyPendingAudioSeek();
    cancelPendingAutoResume();
    state._userIntentionalPause = false;
    state._osAudioFocusLost = false;
    if (_lastAutoAdvanceAt > 0 && _lastPlayingAfterAdvanceAt === 0 && (Date.now() - _lastAutoAdvanceAt) < 30000) {
      _lastPlayingAfterAdvanceAt = Date.now();
    }
    scheduleKeepAliveSuspend(2000);
    if (state.activeEngine === 'audio') {
      let latencyInfo = '';
      if (_resumeStartPerf > 0) {
        const elapsedMs = (performance.now() - _resumeStartPerf).toFixed(1);
        latencyInfo = ` resumeMs=${elapsedMs} source=${_resumeTriggerSource}`;
        _resumeStartPerf = 0;
        _resumeTriggerSource = '';
      }
      logPlayerDiagnostic('audio.playing', `${formatAudioTelemetry(audio)}${latencyInfo}`);
      state.playbackStatus = 'playing';
      syncPlaybackButtons();

      if (state.currentEpisode) {
        state._nowPlayingActiveGuid = state.currentEpisode.guid;
        // Reassert playbackState and positionState without re-instantiating redundant MediaMetadata objects
        syncMediaSession(state.currentEpisode, false);

        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'playing';
        }
      }
    }
  });

  audio.addEventListener('play', () => {
    if (audio !== elements.audio) return;
    _stallTicks = 0;
    _stallRecoveryAttempts = 0;
    _lastStallCheckPos = -1;
    state._userIntentionalPause = false;
    if (state.activeEngine === 'audio') {
      logPlayerDiagnostic('audio.play', `Play triggered (paused=${audio.paused}, status=${state.playbackStatus})`, true);
      if (state.playbackStatus !== 'playing') {
        state.playbackStatus = 'loading';
      }
      syncPlaybackButtons();
      if (state.currentEpisode) {
        syncMediaSession(state.currentEpisode, false);
      }
      if (state.voiceBoost && state.experimentalSettings && state.experimentalSettings.enableVoiceBoost) {
        applyVoiceBoostGraph(true);
      }
      liveTranscription.onPlayStateChange(true);
    }
  });

  audio.addEventListener('pause', () => {
    if (audio !== elements.audio) return;
    _stallTicks = 0;
    _lastStallCheckPos = -1;
    if (state.activeEngine === 'audio') {
      const isIntentionalPause = Boolean(state._userIntentionalPause);
      state._userIntentionalPause = false;
      const cur = audio.currentTime || 0;
      logPlayerDiagnostic(
        'audio.pause',
        `userIntentional=${isIntentionalPause} paused=${audio.paused} ended=${audio.ended} ${formatAudioTelemetry(audio)}`
      );

      if (audio.ended || state._episodeEndedTriggered) {
        logPlayerDiagnostic('audio.pause_ignored', `Ignored transition pause (ended=${audio.ended}, loading=${state.playbackStatus === 'loading'}, endedTriggered=${state._episodeEndedTriggered})`, true);
        return;
      }

      if (_recoveryState.inProgress && !isIntentionalPause) {
        return;
      }

      if (state.playbackStatus === 'loading' && !isIntentionalPause && !document.hidden && !state._osAudioFocusLost && audio.readyState < 3) {
        logPlayerDiagnostic('audio.pause_ignored', `Ignored transition pause (ended=${audio.ended}, loading=true, endedTriggered=${state._episodeEndedTriggered})`, true);
        const epoch = _playbackEpoch;
        if (_transitionPauseTimer) clearTimeout(_transitionPauseTimer);
        _transitionPauseTimer = setTimeout(() => {
          _transitionPauseTimer = null;
          if (epoch !== _playbackEpoch) return;
          if (state.activeEngine === 'audio' && !state._userIntentionalPause && !state._osAudioFocusLost && !document.hidden && (state.playbackStatus === 'loading' || state.playbackStatus === 'playing') && elements.audio && elements.audio.paused && !elements.audio.ended) {
            logPlayerDiagnostic('audio.resume_after_transition_pause', `Auto-reasserting audio.play() after transition pause`, true);
            resumeActiveAudioContext();
            elements.audio.play().then(() => {
              state.playbackStatus = 'playing';
              syncPlaybackButtons();
            }).catch(() => {});
          }
        }, 150);
        return;
      }

      const rawDur = audio.duration;
      const dur = (rawDur && isFinite(rawDur) && rawDur > 0)
        ? rawDur
        : (state.currentEpisode?.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0);
      if (state.playbackStatus === 'playing' && (!state._trackStartTime || Date.now() - state._trackStartTime >= 4000) && cur > 2.0 && dur > 5 && cur >= Math.max(1, dur - 1.5)) {
        triggerEpisodeEnd('pause-near-end');
        return;
      }

      if (!isIntentionalPause && !audio.ended) {
        if (!document.hidden && (audio.readyState < 3 || audio.error) && !state._osAudioFocusLost) {
          scheduleAutoResume(_playbackEpoch);
          return;
        }

        const now = Date.now();
        const msSinceAutoAdvance = _lastAutoAdvanceAt > 0 ? (now - _lastAutoAdvanceAt) : Infinity;
        const msSincePlaying = _lastPlayingAfterAdvanceAt > 0 ? (now - _lastPlayingAfterAdvanceAt) : Infinity;
        const inPostAdvanceGraceWindow = Boolean(
          document.hidden &&
          audio.readyState >= 3 &&
          _lastAutoAdvanceAt > 0 &&
          (msSincePlaying <= 2500 || (_lastPlayingAfterAdvanceAt === 0 && msSinceAutoAdvance <= 2500))
        );

        if (inPostAdvanceGraceWindow && _graceRetryAttempts < GRACE_RETRY_DELAYS_MS.length) {
          const contextInfo = `(cur=${cur.toFixed(2)}s, readyState=${audio.readyState}, msSincePlaying=${_lastPlayingAfterAdvanceAt > 0 ? msSincePlaying : 'n/a'}, msSinceAdvance=${msSinceAutoAdvance})`;
          scheduleGraceRetry(_playbackEpoch, contextInfo);
          return;
        }

        state._osAudioFocusLost = true;
        state._pendingBgPlayResume = false;
        cancelPendingAutoResume();
        stopSilentKeepAlive();
        logPlayerDiagnostic('audio.pause_os_focus', `External/OS pause respected (hidden=${Boolean(document.hidden)}, readyState=${audio.readyState}, cur=${cur.toFixed(2)}s)`);
      } else {
        stopSilentKeepAlive();
      }

      state.playbackStatus = 'paused';
      syncPlaybackButtons();
      syncMediaSession(state.currentEpisode, false);
      liveTranscription.onPlayStateChange(false);

      if (state.currentEpisode && audio.currentTime > 2) {
        savePlaybackPositionToD1(state.currentEpisode.guid, audio.currentTime, false, true);
      }
    }
  });

  let _stalledRetryCount = 0;
  let _stalledRetryTimer = null;

  audio.addEventListener('stalled', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine !== 'audio') return;
    logPlayerDiagnostic('audio.stalled', formatAudioTelemetry(audio));
    const cur = audio.currentTime || 0;
    const rawDur = audio.duration;
    const dur = (rawDur && isFinite(rawDur) && rawDur > 0)
      ? rawDur
      : (state.currentEpisode?.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0);
    if (state.playbackStatus === 'playing' && (!state._trackStartTime || Date.now() - state._trackStartTime >= 4000) && cur > 2.0 && dur > 5 && cur >= Math.max(1, dur - 2.5)) {
      triggerEpisodeEnd('stalled-near-end');
      return;
    }
    // CRITICAL: On mobile (iOS Safari & Android Chrome), browsers fire 'stalled' normally
    // whenever the audio buffer reaches capacity and pauses downloading network chunks.
    // 1. If tab is in background (screen locked / pocket), NEVER touch the audio element.
    // Calling audio.load() while hidden causes mobile OS autoplay policies to kill playback.
    if (document.hidden) return;

    // 2. If the user paused or track ended, do nothing
    if (audio.paused || audio.ended) return;

    // 3. If the audio already has enough buffered data to keep playing, this is a normal network pause
    if (audio.readyState >= 3) return;

    // Only if playback has actually halted waiting for data do we show loading
    state.playbackStatus = 'loading';
    syncPlaybackButtons();

    if (_stalledRetryTimer) return; // already retrying
    _stalledRetryCount = 0;

    const attemptResume = () => {
      if (audio !== elements.audio) {
        if (_stalledRetryTimer) { clearTimeout(_stalledRetryTimer); _stalledRetryTimer = null; }
        return;
      }
      if (state.activeEngine !== 'audio' || state.playbackStatus !== 'loading' || document.hidden || audio.paused) {
        if (_stalledRetryTimer) { clearTimeout(_stalledRetryTimer); _stalledRetryTimer = null; }
        return;
      }

      if (_stalledRetryCount >= 3) {
        const cleanStalledUrl = resolveCleanEpisodeAudioUrl(state.currentEpisode);
        if (cleanStalledUrl && elements.audio.src && !elements.audio.src.includes('/api/audio-proxy')) {
          const proxySrc = `/api/audio-proxy?url=${encodeURIComponent(cleanStalledUrl)}`;
          window.__ANYPOD_CURRENT_STREAM_URL = proxySrc;
          if (state.experimentalSettings?.enableVerboseDiagnostics) console.log('[Anypod Audio Stream URL (Proxy Fallback)]:', proxySrc);
          const savedTime = audio.currentTime;
          elements.audio.src = proxySrc;
          if (savedTime > 1) elements.audio.currentTime = savedTime;
          elements.audio.playbackRate = state.playbackSpeed || 1.0;
          const playPromise = elements.audio.play();
          if (playPromise !== undefined) {
            playPromise.then(() => {
              state.playbackStatus = 'playing';
              syncPlaybackButtons();
            }).catch(err => {
              if (err && err.name === 'AbortError') return;
              state.playbackStatus = 'paused';
              syncPlaybackButtons();
            });
          }
        }
        _stalledRetryCount = 0;
        _stalledRetryTimer = null;
        return;
      }

      _stalledRetryCount++;
      // Do NOT call audio.load() here! Calling load() dumps the hardware buffer.
      // Simply attempt to resume playback gently:
      audio.play().catch(() => {});
      _stalledRetryTimer = setTimeout(attemptResume, 2000);
    };

    _stalledRetryTimer = setTimeout(attemptResume, 3000);
  });

  // Clear stall retry on successful play or forward playback
  audio.addEventListener('playing', () => {
    if (audio !== elements.audio) return;
    _stalledRetryCount = 0;
    if (_stalledRetryTimer) { clearTimeout(_stalledRetryTimer); _stalledRetryTimer = null; }
  });

  audio.addEventListener('timeupdate', () => {
    if (audio !== elements.audio) return;
    if (_stalledRetryTimer && !audio.paused && audio.readyState >= 3) {
      _stalledRetryCount = 0;
      clearTimeout(_stalledRetryTimer);
      _stalledRetryTimer = null;
    }
    if (
      !_recoveryState.inProgress &&
      _recoveryState.stage > 0 &&
      state.activeEngine === 'audio' &&
      !audio.paused &&
      !audio.ended &&
      (audio.currentTime || 0) >= (_recoveryState.targetAnchorTime + RECOVERY_PROGRESS_RESET_SEC)
    ) {
      resetRecoveryState('progressed_past_recovery_threshold');
    }
  });

  audio.addEventListener('error', () => {
    if (audio !== elements.audio) return;
    if (state.activeEngine === 'audio') {
      logPlayerDiagnostic('audio.error', formatAudioTelemetry(audio));
      if (_recoveryState.inProgress && _recoveryState.epoch === _playbackEpoch) {
        return;
      }
      const err = elements.audio.error;
      const isNetworkErr = err && err.code === MediaError.MEDIA_ERR_NETWORK;
      const savedTime = elements.audio.currentTime || 0;

      if (!document.hidden && state.currentEpisode && elements.audio.src && !elements.audio.src.includes('/api/audio-proxy')) {
        triggerAudioProxyFallback(`Code ${err?.code || 'unknown'}: ${err?.message || ''}`);
        return;
      }

      if (!document.hidden && isNetworkErr && state.currentEpisode && elements.audio.src && elements.audio.src.includes('/api/audio-proxy')) {
        state.playbackStatus = 'loading';
        syncPlaybackButtons();
        logPlayerDiagnostic('audio.reconnect_watchdog', `Transient disconnect at ${savedTime.toFixed(1)}s. Re-binding stream`);
        console.warn(`[Anypod Audio Watchdog] Stream disconnect at ${savedTime.toFixed(1)}s. Auto-reconnecting...`);
        const currentSrc = elements.audio.src;
        const epoch = _playbackEpoch;
        setTimeout(() => {
          if (epoch !== _playbackEpoch) return;
          elements.audio.src = currentSrc;
          if (savedTime > 1) {
            try { elements.audio.currentTime = savedTime; } catch (_) {}
            elements.audio.addEventListener('loadedmetadata', () => {
              if (savedTime > 1 && Math.abs(elements.audio.currentTime - savedTime) > 2) {
                elements.audio.currentTime = savedTime;
              }
            }, { once: true });
          }
          elements.audio.playbackRate = state.playbackSpeed || 1.0;
          const playPromise = elements.audio.play();
          if (playPromise !== undefined) {
            playPromise.then(() => {
              state.playbackStatus = 'playing';
              syncPlaybackButtons();
              syncMediaSession(state.currentEpisode, true);
            }).catch(err => {
              if (err && err.name === 'AbortError') return;
              state.playbackStatus = 'paused';
              syncPlaybackButtons();
              handleUnplayableTrackInQueue();
            });
          }
        }, 500);
        return;
      }

      state.playbackStatus = 'paused';
      syncPlaybackButtons();
      handleUnplayableTrackInQueue();
    }
  });
}

  _bindAudioListeners = attachAudioElementListeners;
  attachAudioElementListeners(elements.audio);
  ensureAudioPool();
  initPlayerOffsetObserver();

  let seekBarDebounce = null;
  const updateSeekBarVisual = (pct) => {
    elements.seekBar.style.setProperty('--seek-pct', `${pct * 100}%`);
    state._lastDrawnWaveformBarIndex = -1;
    let total = 0;
    if (state.activeEngine === 'youtube' && state.ytPlayer && typeof state.ytPlayer.getDuration === 'function') {
      total = state.ytPlayer.getDuration() || 0;
    } else {
      total = elements.audio?.duration || 0;
    }
    if (total > 0 && elements.currentTimeLabel) {
      elements.currentTimeLabel.textContent = formatTime(pct * total);
    }
    const progressOverlay = document.getElementById('waveform-progress-overlay');
    const playheadLine = document.getElementById('waveform-playhead-line');
    if (progressOverlay) progressOverlay.style.width = `${pct * 100}%`;
    if (playheadLine) playheadLine.style.left = `${pct * 100}%`;
  };

  const commitAudioSeek = (pct) => {
    notifyManualSeek();
    if (state.activeEngine === 'audio' && elements.audio && elements.audio.duration && isFinite(elements.audio.duration)) {
      elements.audio.currentTime = pct * elements.audio.duration;
    } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getDuration) {
      const dur = state.ytPlayer.getDuration();
      if (dur) state.ytPlayer.seekTo(pct * dur, true);
    }
    updateProgress();
    if (state.experimentalSettings.enableVisualizer) {
      renderWaveformChart();
    }
  };

  elements.seekBar.addEventListener('input', () => {
    const pct = elements.seekBar.value / 100;
    updateSeekBarVisual(pct);
    clearTimeout(seekBarDebounce);
    seekBarDebounce = setTimeout(() => {
      commitAudioSeek(pct);
    }, 120);
  });
  elements.seekBar.addEventListener('change', () => {
    clearTimeout(seekBarDebounce);
    const pct = elements.seekBar.value / 100;
    commitAudioSeek(pct);
  });

  const miniProgBar = document.querySelector('.mini-progress-bar');
  if (miniProgBar) {
    let touchStartX = 0;
    let touchStartY = 0;
    let isTouchScrolling = false;

    // Detect touch gesture intention: if finger moves > 8px in any direction, it's a scroll!
    miniProgBar.addEventListener('touchstart', (e) => {
      if (e.touches && e.touches[0]) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        isTouchScrolling = false;
      }
    }, { passive: true });

    miniProgBar.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches[0]) {
        const deltaX = Math.abs(e.touches[0].clientX - touchStartX);
        const deltaY = Math.abs(e.touches[0].clientY - touchStartY);
        if (deltaX > 8 || deltaY > 8) {
          isTouchScrolling = true;
        }
      }
    }, { passive: true });

    miniProgBar.addEventListener('click', (e) => {
      e.stopPropagation();

      // 1. Guard against active page scroll or scroll-drag
      if (isTouchScrolling || document.body.classList.contains('is-scrolling')) {
        isTouchScrolling = false;
        return;
      }

      // 2. Only scrub if an episode is actually loaded
      if (!state.currentEpisode) return;
      notifyManualSeek();

      const rect = miniProgBar.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));

      if (state.activeEngine === 'audio' && elements.audio && elements.audio.duration) {
        elements.audio.currentTime = pct * elements.audio.duration;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getDuration) {
        state.ytPlayer.seekTo(pct * state.ytPlayer.getDuration(), true);
      }
      updateProgress();
    });
  }

  setInterval(() => {
    if (state.currentEpisode && isEnginePlaying()) {
      let currentPos = 0;
      if (state.activeEngine === 'audio') {
        currentPos = elements.audio.currentTime || 0;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
        currentPos = state.ytPlayer.getCurrentTime() || 0;
      }
      if (currentPos > 3) {
        savePlaybackPositionToD1(state.currentEpisode.guid, currentPos);
      }
    }
  }, 8000);

  setInterval(() => {
    if (state.activeEngine === 'audio' && isEnginePlaying()) {
      checkEpisodeEndWatchdog();
      checkSilentStallWatchdog();
      maybePreloadNextTrack();
    } else if (state.activeEngine === 'youtube' && isEnginePlaying() && state.ytPlayer && state.ytPlayer.getCurrentTime) {
      updateProgress();
      updateDuration();
      checkYouTubeEndWatchdog();
    }
  }, 1000);

  elements.btnPlayToggle.addEventListener('click', () => {
    if (!state.currentEpisode) {
      if (state.filteredEpisodes.length > 0) {
        toggleEpisodePlayback(state.filteredEpisodes[0]);
      }
      return;
    }
    toggleEpisodePlayback(state.currentEpisode);
  });

  function syncSkipButtonLabels(sec) {
    const val = Number(sec) || 15;
    if (elements.btnPrev15) {
      const sub = elements.btnPrev15.querySelector('.btn-subtext');
      if (sub) sub.textContent = String(val);
      elements.btnPrev15.title = `skip back ${val}s`;
    }
    if (elements.btnNext15) {
      const sub = elements.btnNext15.querySelector('.btn-subtext');
      if (sub) sub.textContent = String(val);
      elements.btnNext15.title = `skip forward ${val}s`;
    }
  }
  window.syncSkipButtonLabels = syncSkipButtonLabels;

  const savedSpeed = Number(storage.getItem('anypod_default_speed'));
  if (savedSpeed && Number.isFinite(savedSpeed)) {
    state.playbackSpeed = savedSpeed;
    if (elements.audio) elements.audio.playbackRate = savedSpeed;
    if (elements.btnSpeedToggle) {
      elements.btnSpeedToggle.textContent = `${Number.isInteger(savedSpeed) ? savedSpeed + '.0' : savedSpeed}x`;
    }
  }
  const savedSkip = Number(storage.getItem('anypod_skip_interval'));
  if (savedSkip && Number.isFinite(savedSkip)) {
    state.skipIntervalSeconds = savedSkip;
  }
  syncSkipButtonLabels(state.skipIntervalSeconds || 15);

  elements.btnPrev15.addEventListener('click', () => {
    notifyManualSeek();
    const skipSec = state.skipIntervalSeconds || 15;
    if (state.activeEngine === 'audio' && elements.audio) {
      elements.audio.currentTime = Math.max(0, elements.audio.currentTime - skipSec);
    } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
      const cur = state.ytPlayer.getCurrentTime();
      state.ytPlayer.seekTo(Math.max(0, cur - skipSec), true);
    }
  });

  elements.btnNext15.addEventListener('click', () => {
    notifyManualSeek();
    const skipSec = state.skipIntervalSeconds || 15;
    if (state.activeEngine === 'audio' && elements.audio && elements.audio.duration) {
      elements.audio.currentTime = Math.min(elements.audio.duration, elements.audio.currentTime + skipSec);
    } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
      const cur = state.ytPlayer.getCurrentTime();
      const dur = state.ytPlayer.getDuration();
      state.ytPlayer.seekTo(Math.min(dur, cur + skipSec), true);
    }
  });

  elements.btnSpeedToggle.addEventListener('click', cyclePlaybackSpeed);

  if (elements.btnVoiceBoost) {
    updateVoiceBoostUI();
    elements.btnVoiceBoost.addEventListener('click', toggleVoiceBoost);
  }

  if ('mediaSession' in navigator) {
    const setHandler = (action, handler) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (_) {}
    };

    setHandler('play', () => {
      markResumeStart('MediaSession');
      logPlayerDiagnostic('[MediaSession] action=play', `guid=${state.currentEpisode?.guid || 'none'}`);
      playCurrentEngine();
    });
    setHandler('pause', () => {
      logPlayerDiagnostic('[MediaSession] action=pause', `guid=${state.currentEpisode?.guid || 'none'}`);
      pauseCurrentEngine({ intentional: true });
    });
    setHandler('seekbackward', (details) => {
      notifyManualSeek();
      const skipTime = details?.seekOffset || state.skipIntervalSeconds || 15;
      if (state.activeEngine === 'audio' && elements.audio) {
        elements.audio.currentTime = Math.max(0, elements.audio.currentTime - skipTime);
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
        const cur = state.ytPlayer.getCurrentTime();
        state.ytPlayer.seekTo(Math.max(0, cur - skipTime), true);
      }
      updateProgress();
    });
    setHandler('seekforward', (details) => {
      notifyManualSeek();
      const skipTime = details?.seekOffset || state.skipIntervalSeconds || 15;
      if (state.activeEngine === 'audio' && elements.audio && elements.audio.duration) {
        elements.audio.currentTime = Math.min(elements.audio.duration, elements.audio.currentTime + skipTime);
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
        const cur = state.ytPlayer.getCurrentTime();
        const dur = state.ytPlayer.getDuration();
        state.ytPlayer.seekTo(Math.min(dur, cur + skipTime), true);
      }
      updateProgress();
    });
    setHandler('previoustrack', () => {
      notifyManualSeek();
      if (state.activeEngine === 'audio' && elements.audio) {
        elements.audio.currentTime = 0;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.seekTo) {
        state.ytPlayer.seekTo(0, true);
      }
      updateProgress();
    });
    // Handles lock-screen / Bluetooth headphone next track button:
    setHandler('nexttrack', () => {
      logPlayerDiagnostic('mediaSession.nexttrack', `Lockscreen next tapped (bg=${Boolean(document.hidden)}, autoplay=${Boolean(state.autoplayEnabled)}, queue=${state.queue?.length || 0})`);
      skipToNextEpisode(false);
    });
    setHandler('seekto', (details) => {
      if (details && details.seekTime !== undefined && !isNaN(details.seekTime)) {
        notifyManualSeek();
        seekToExactTime(details.seekTime);
      }
    });
    setHandler('stop', () => {
      logPlayerDiagnostic('[MediaSession] action=stop', `guid=${state.currentEpisode?.guid || 'none'}`);
      pauseCurrentEngine({ intentional: true });
      state.playbackStatus = 'idle';
      syncPlaybackButtons();
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 22 · Playback Control
// Core playback logic: start/pause/resume/skip episodes, track progress,
// auto-advance queue. Handles both <audio> and YouTube engines.
// Key functions: toggleEpisodePlayback, playEpisode, playNextEpisode,
// onEpisodeEnded, skipToNextEpisode, updateProgress, updateDuration.
// ─────────────────────────────────────────────────────────────────────────

function isEnginePlaying() {
  if (state.activeEngine === 'audio') {
    return Boolean(elements.audio && !elements.audio.paused);
  } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getPlayerState) {
    return state.ytPlayer.getPlayerState() === YT.PlayerState.PLAYING;
  }
  return false;
}

function playCurrentEngine() {
  setUserIntentionalPause(false);
  state._ytSpuriousPauseRetries = 0;
  if (state.activeEngine === 'audio' && elements.audio) {
    unlockAudioPool();
    startSilentKeepAlive();
    resumeActiveAudioContext();

    // 2. Play with stream auto-recovery
    const playPromise = elements.audio.play();
    if (playPromise !== undefined) {
      playPromise.catch(err => {
        console.warn('[anypod] Playback interrupted on wakeup, recovering stream:', err);

        // If the network socket dropped during sleep, reload the stream source
        if (state.currentEpisode && elements.audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) {
          const currentPos = elements.audio.currentTime || 0;
          state.pendingStartTime = currentPos > 0 ? currentPos : null;
          elements.audio.load();
          elements.audio.play().catch(() => {
            state.playbackStatus = 'paused';
            syncPlaybackButtons();
          });
        } else {
          state.playbackStatus = 'paused';
          syncPlaybackButtons();
        }
      });
    }
  } else if (state.activeEngine === 'youtube' && state.ytPlayer) {
    state.ytPlayer.playVideo();
  }
}
if (typeof window !== 'undefined') {
  window.resumeCurrentEngine = playCurrentEngine;
}

function pauseCurrentEngine(options = {}) {
  const intentional = options.intentional !== false;
  setUserIntentionalPause(intentional);
  if (intentional) {
    abortActiveRecovery('user_pause');
    stopSilentKeepAlive();
  }
  if (state.activeEngine === 'audio' && elements.audio) {
    elements.audio.pause();
  } else if (state.activeEngine === 'youtube' && state.ytPlayer) {
    state.ytPlayer.pauseVideo();
  }
}

function toggleEpisodePlayback(episode, context = null) {
  if (state.currentEpisode && state.currentEpisode.guid === episode.guid) {
    if (state.playbackStatus === 'playing' || state.playbackStatus === 'loading') {
      logPlayerDiagnostic('[UI] pause_clicked', `guid=${episode.guid}`);
      state.playbackStatus = 'paused';
      syncPlaybackButtons();
      pauseCurrentEngine({ intentional: true });
    } else {
      markResumeStart('UI');
      unlockAudioPool();
      logPlayerDiagnostic('[UI] play_requested', `guid=${episode.guid}`);
      state.playbackStatus = 'loading';
      syncPlaybackButtons();
      playCurrentEngine();
    }
  } else {
    markResumeStart('UI');
    unlockAudioPool();
    _lastAutoAdvanceAt = 0;
    _lastPlayingAfterAdvanceAt = 0;
    logPlayerDiagnostic('[UI] play_requested', `guid=${episode.guid}`);
    state.currentEpisode = episode;
    state.playbackStatus = 'loading';
    syncPlaybackButtons();
    playEpisode(episode, null, context);
  }
}

function playEpisode(episode, overrideStartTime, context = null) {
  _playbackEpoch++;
  resetRecoveryState('track_switched');
  cancelPendingAutoResume();
  ensureAudioPool();
  if (!document.hidden) {
    unlockAudioPool();
  }
  const prevGuid = state.currentEpisode ? state.currentEpisode.guid : 'none';
  if (state.currentEpisode && state.currentEpisode.guid && state.currentEpisode.guid !== episode?.guid) {
    let prevPos = 0;
    if (state.activeEngine === 'audio' && elements.audio) {
      prevPos = elements.audio.currentTime || 0;
    } else if (state.activeEngine === 'youtube' && state.ytPlayer && typeof state.ytPlayer.getCurrentTime === 'function') {
      prevPos = state.ytPlayer.getCurrentTime() || 0;
    }
    if (prevPos > 1) {
      const existingPrev = state.playbackPositions[state.currentEpisode.guid] || {};
      state.playbackPositions[state.currentEpisode.guid] = {
        position: prevPos,
        completed: Boolean(existingPrev.completed),
        lastListenedAt: Math.floor(Date.now() / 1000)
      };
    }
  }
  logPlayerDiagnostic('[Player] track_switched', `from=${prevGuid} to=${episode?.guid || 'none'} title="${episode?.title || ''}"`);
  setUserIntentionalPause(false);
  state._ytSpuriousPauseRetries = 0;
  state._audioSpuriousPauseRetries = 0;
  state._episodeEndedTriggered = false;
  state._nowPlayingActiveGuid = null;
  state._trackStartTime = Date.now();
  resolveCleanEpisodeAudioUrl(episode);
  state.currentEpisode = episode;
  state.playbackStatus = 'loading';

  liveTranscription.onEpisodeChange(episode);
  // Reset caption popup for the new episode
  _captionDismissed = false;
  _hideLiveCaption(false);
  syncPlaybackButtons();

  if (context && Array.isArray(context.items)) {
    state.playbackContext = {
      type: context.type || 'timeline',
      id: context.id || '',
      title: context.title || 'Timeline',
      items: context.items
    };
  } else if (!state.playbackContext || !state.playbackContext.items || state.playbackContext.items.length === 0) {
    state.playbackContext = {
      type: state.searchQuery ? 'search' : state.filterMode,
      id: '',
      title: state.searchQuery ? `Search: "${state.searchQuery}"` : 'Timeline',
      items: state.filteredEpisodes
    };
  }

  if (state.ytPlayer && state.ytPlayer.stopVideo) {
    state.ytPlayer.stopVideo();
  }

  const savedPos = state.playbackPositions[episode.guid];
  let startTime = 0;
  const epDur = episode.duration ? parseDurationSeconds(episode.duration) : 0;
  const isCompleted = savedPos && (savedPos.completed === true || savedPos.completed === 1);
  const isNearEnd = savedPos && epDur > 10 && savedPos.position >= epDur - 5;

  if (typeof overrideStartTime === 'number') {
    startTime = overrideStartTime;
  } else if (savedPos && savedPos.position > 1 && !isCompleted && !isNearEnd) {
    startTime = savedPos.position;
  } else {
    startTime = 0;
  }

  state.playbackPositions[episode.guid] = {
    position: startTime || 0,
    completed: false,
    lastListenedAt: Math.floor(Date.now() / 1000)
  };
  savePositionsToStorage();

  if (isEpisodeQueued(episode.guid)) {
    state.queue = state.queue.filter(q => q.guid !== episode.guid);
    saveQueueToStorage();
    updateQueueUI();
  }

  const isYt = episode.isYouTube || Boolean(episode.videoId) || Boolean(episode.playlistId) || (typeof episode.audioUrl === 'string' && (episode.audioUrl.includes('youtube.com') || episode.audioUrl.includes('youtu.be')));
  if (isYt) {
    episode.isYouTube = true;
    if (!episode.videoId && typeof episode.audioUrl === 'string') {
      const vMatch = episode.audioUrl.match(/(?:v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
      if (vMatch) episode.videoId = vMatch[1];
    }
    // 1. Stop native audio element completely so YouTube iframe has exclusive audio focus
    stopSilentKeepAlive();
    clearStandbyPreload();
    if (elements.audio) {
      if (!elements.audio.paused) {
        setUserIntentionalPause(true);
      }
      elements.audio.pause();
      elements.audio.removeAttribute('src');
      setUserIntentionalPause(false);
    }

    state.activeEngine = 'youtube';
    syncMediaSession(episode, true);
    logPlayerDiagnostic('youtube.play_start', `Starting YouTube playback: "${episode.title}" (videoId=${episode.videoId || episode.playlistId || 'unknown'})`);

    if (state.ytPlayer && typeof state.ytPlayer.loadVideoById === 'function') {
      if (episode.videoId) {
        state.ytPlayer.loadVideoById(episode.videoId, startTime || 0);
      } else if (episode.isYouTubePlaylist && episode.playlistId) {
        state.ytPlayer.loadPlaylist({
          list: episode.playlistId,
          listType: 'playlist'
        });
      }
      if (state.ytPlayer.playVideo) state.ytPlayer.playVideo();
      if (state.ytPlayer.setPlaybackRate) state.ytPlayer.setPlaybackRate(state.playbackSpeed);
    } else if (window.YT && window.YT.Player) {
      const container = document.getElementById('yt-player-container');
      if (container) {
        container.innerHTML = '<div id="yt-player"></div>';
      }
      const playerConfig = {
        height: '120',
        width: '200',
        playerVars: {
          autoplay: 1,
          controls: 0,
          playsinline: 1,
          enablejsapi: 1,
          origin: window.location.origin
        },
        events: {
          onReady: (event) => {
            state.ytReady = true;
            if (startTime > 0 && event.target.seekTo) {
              event.target.seekTo(startTime, true);
            }
            if (event.target.playVideo) event.target.playVideo();
            if (event.target.setPlaybackRate) event.target.setPlaybackRate(state.playbackSpeed);
          },
          onStateChange: handleYouTubeStateChange,
          onError: handleYouTubeError
        }
      };

      if (episode.videoId) {
        playerConfig.videoId = episode.videoId;
        if (startTime > 0) {
          playerConfig.playerVars.start = Math.floor(startTime);
        }
      } else if (episode.isYouTubePlaylist && episode.playlistId) {
        playerConfig.playerVars.listType = 'playlist';
        playerConfig.playerVars.list = episode.playlistId;
      }

      state.ytPlayer = new YT.Player('yt-player', playerConfig);
    } else {
      state.pendingYouTubePlay = { episode, startTime };
      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const s = document.createElement('script');
        s.src = 'https://www.youtube.com/iframe_api';
        document.head.appendChild(s);
      }
    }
  } else {
    state.activeEngine = 'audio';
    ensureAudioPool();
    startSilentKeepAlive();

    let { streamUrl, needsCors } = resolveAudioStreamConfig(episode);
    const canSwapStandby = Boolean(
      standbyAudio &&
      _standbyPreloadGuid === episode.guid &&
      _standbyPreloadUrl === streamUrl &&
      (!standbyAudio._vbSource || standbyAudio.crossOrigin === 'anonymous') &&
      standbyAudio.src &&
      !standbyAudio.error
    );

    if (canSwapStandby) {
      const prevActive = activeAudio || elements.audio;
      const prevVolume = (prevActive && typeof prevActive.volume === 'number') ? prevActive.volume : 1.0;
      if (prevActive && prevActive !== standbyAudio) {
        try {
          prevActive.pause();
          prevActive.removeAttribute('src');
          prevActive.volume = 1.0;
        } catch (_) {}
      }
      activeAudio = standbyAudio;
      standbyAudio = prevActive;
      activeAudio.volume = prevVolume;
      activeAudio.muted = false;
      elements.audio = activeAudio;
      _standbyPreloadGuid = null;
      _standbyPreloadUrl = '';
    } else {
      if (standbyAudio && _standbyPreloadGuid) {
        clearStandbyPreload();
      }
      if (elements.audio) {
        if (needsCors) {
          elements.audio.crossOrigin = 'anonymous';
        } else if (elements.audio._vbSource || _voiceBoostSource) {
          if (document.hidden) {
            if (standbyAudio && !standbyAudio._vbSource) {
              const prevActive = activeAudio || elements.audio;
              const prevVolume = (prevActive && typeof prevActive.volume === 'number') ? prevActive.volume : 1.0;
              try {
                prevActive.pause();
                prevActive.removeAttribute('src');
                prevActive.volume = 1.0;
              } catch (_) {}
              activeAudio = standbyAudio;
              standbyAudio = prevActive;
              activeAudio.volume = prevVolume;
              activeAudio.muted = false;
              elements.audio = activeAudio;
              elements.audio.removeAttribute('crossorigin');
            } else {
              streamUrl = `/api/audio-proxy?url=${encodeURIComponent(resolveCleanEpisodeAudioUrl(episode))}`;
              elements.audio.crossOrigin = 'anonymous';
            }
          } else if (typeof resetAudioElement === 'function' && _voiceBoostSource) {
            resetAudioElement();
          } else {
            elements.audio.removeAttribute('crossorigin');
          }
        } else {
          elements.audio.removeAttribute('crossorigin');
        }
      }
    }

    if (elements.audio) {
      elements.audio.loop = false;
    }

    window.__ANYPOD_CURRENT_STREAM_URL = streamUrl;
    window.__ANYPOD_CURRENT_EPISODE = episode;
    if (state.experimentalSettings?.enableVerboseDiagnostics) console.log('[Anypod Audio Stream URL]:', streamUrl);

    resumeActiveAudioContext();
    _isProxyFallbackInProgress = false;
    state.pendingStartTime = (startTime > 1) ? startTime : null;
    // CRITICAL: Synchronize MediaSession BEFORE reassigning audio.src!
    // On mobile Android/iOS, if the tab is hidden (lockscreen playback),
    // swapping audio.src resets the decoder. If MediaSession already holds the
    // new track metadata and playbackState is 'playing', Android's NotificationManager
    // maintains the existing lockscreen player continuously instead of tearing it down!
    syncMediaSession(episode, true);

    resumeActiveAudioContext();
    state._pendingBgPlayResume = false;

    elements.audio.preload = 'auto';
    if (!canSwapStandby) {
      elements.audio.src = streamUrl;
      // Do NOT call audio.load() here! Calling load() while hidden resets the user activation token and halts background playback
    } else if (state.pendingStartTime && elements.audio.readyState >= 1) {
      try {
        if (!shouldSkipAudioSeek(elements.audio, state.pendingStartTime)) {
          elements.audio.currentTime = state.pendingStartTime;
        }
        state.pendingStartTime = null;
      } catch (_) {}
    }
    elements.audio.playbackRate = state.playbackSpeed || 1.0;

    logPlayerDiagnostic('audio.play_start', `Starting "${episode.title}" via ${streamUrl.startsWith('/api/') ? 'proxy' : 'direct CDN'}${canSwapStandby ? ` (preloaded readyState=${elements.audio.readyState})` : ''}`);
    const playPromise = elements.audio.play();
    if (playPromise !== undefined) {
      playPromise.then(() => {
        state._pendingBgPlayResume = false;
        logPlayerDiagnostic('audio.play_promise_resolved', `Playback active for "${episode.title}"`, true);
      }).catch((err) => {
        logPlayerDiagnostic('audio.play_rejected', `${err?.name}: ${err?.message || ''}`);
        if (err && err.name === 'AbortError') {
          const epoch = _playbackEpoch;
          setTimeout(() => {
            if (epoch !== _playbackEpoch) return;
            if (state.activeEngine === 'audio' && !state._userIntentionalPause && elements.audio && elements.audio.paused) {
              logPlayerDiagnostic('audio.abort_retry', `Retrying audio.play() after AbortError for "${episode.title}"`, true);
              elements.audio.play().then(() => {
                state._pendingBgPlayResume = false;
                state.playbackStatus = 'playing';
                syncPlaybackButtons();
              }).catch(retryErr => {
                if (retryErr && retryErr.name === 'AbortError') return;
                logPlayerDiagnostic('audio.abort_retry_failed', retryErr?.message || 'blocked', true);
                if (!elements.audio.src.includes('/api/audio-proxy') && episode.audioUrl) {
                  triggerAudioProxyFallback(`AbortError retry failed (${retryErr?.message || 'blocked'})`);
                }
              });
            }
          }, 150);
          return;
        }
        if (elements.audio.error && !elements.audio.src.includes('/api/audio-proxy') && episode.audioUrl) {
          triggerAudioProxyFallback(`Direct play error (${elements.audio.error?.code || err?.name || 'error'})`);
          return;
        }
        if (document.hidden && !state._userIntentionalPause) {
          state._pendingBgPlayResume = true;
          logPlayerDiagnostic('audio.bg_play_deferred', `Background play deferred (${err?.name || 'error'}); will retry on canplay/foreground`);
          elements.audio.addEventListener('canplay', () => {
            if (state._pendingBgPlayResume && !state._userIntentionalPause && state.activeEngine === 'audio' && elements.audio.paused) {
              elements.audio.play().then(() => {
                state._pendingBgPlayResume = false;
                state.playbackStatus = 'playing';
                syncPlaybackButtons();
              }).catch(() => {});
            }
          }, { once: true });
        }
        state.playbackStatus = 'paused';
        syncPlaybackButtons();
      });
    }
  }

  if (elements.playerTitle) elements.playerTitle.textContent = episode.title;
  if (elements.playerPodcast) elements.playerPodcast.textContent = episode.podcastTitle;
  if (elements.playerArtwork) {
    elements.playerArtwork.src = episode.artwork || FALLBACK_ARTWORK;
    elements.playerArtwork.onerror = () => {
      elements.playerArtwork.onerror = null;
      elements.playerArtwork.src = FALLBACK_ARTWORK;
    };
  }

  if (elements.miniTitle) elements.miniTitle.textContent = episode.title;
  if (elements.miniPodcast) elements.miniPodcast.textContent = episode.podcastTitle;
  if (elements.miniArtwork) {
    elements.miniArtwork.src = episode.artwork || FALLBACK_ARTWORK;
    elements.miniArtwork.onerror = () => {
      elements.miniArtwork.onerror = null;
      elements.miniArtwork.src = FALLBACK_ARTWORK;
    };
  }

  if (elements.playerBar) {
    elements.playerBar.classList.add('active-episode');
  }
  document.body.classList.add('has-active-episode');
  updatePlayerOffset();
  updatePlayerFavButton();
  syncPlaybackButtons();
  updateAutoplayButtonUI();
  updateShuffleButtonUI();
  loadEpisodeChapters(episode);

  if (!document.hidden) {
    renderContinueShelf();
    updateFilterBadges();
    setPlayerCollapsed(false, false);
    initOrLoadEpisodeTimeline(episode, (episode.duration ? parseDurationSeconds(episode.duration) : 0));
  }
}

const _activeYtPaginations = new Set();

/**
 * Lazily streams the full YouTube playlist in the background without UI lag.
 */
async function startYouTubeBackgroundPaging(playlistId, feedUrl, initialToken) {
  if (!playlistId) return;
  if (_activeYtPaginations.has(playlistId)) return;
  _activeYtPaginations.add(playlistId);

  const totalExpected = state.feedMetadata[feedUrl]?.episodesCount || 0;
  const currentTotal = state.allEpisodes ? state.allEpisodes.filter(e => e.feedUrl === feedUrl).length : 0;
  if (totalExpected > 0 && currentTotal >= totalExpected) {
    _activeYtPaginations.delete(playlistId);
    return;
  }

  let nextToken = initialToken || state.feedMetadata[feedUrl]?.nextToken || null;
  let isFirstBatch = !nextToken;

  try {
    while (nextToken || isFirstBatch) {
      // 500ms delay protects against rate limits & keeps the UI responsive
      await new Promise(r => setTimeout(r, 500));

      // Abort if user removed this feed and is not viewing it in detail preview
      if (!state.feeds.includes(feedUrl) && state.activeFeedDetailUrl !== feedUrl) break;

      const apiUrl = nextToken
        ? `/api/feed?batch=1&playlistId=${encodeURIComponent(playlistId)}&continuation=${encodeURIComponent(nextToken)}`
        : `/api/feed?batch=1&playlistId=${encodeURIComponent(playlistId)}`;

      isFirstBatch = false;

      let res = null;
      let retryCount = 0;
      const maxRetries = 3;

      while (retryCount <= maxRetries) {
        try {
          res = await fetch(apiUrl);
          if (res.ok) break;

          // Retry on 503 (Cloudflare worker temporarily unavailable / CPU spike), 429 (Rate limit), 524 (Timeout)
          if ((res.status === 503 || res.status === 429 || res.status === 524) && retryCount < maxRetries) {
            retryCount++;
            const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 8000);
            console.warn(`[YouTube Hydration] Got HTTP ${res.status}, retrying in ${backoffMs}ms (attempt ${retryCount}/${maxRetries})...`);
            if (state.activeFeedDetailUrl === feedUrl) {
              const badge = document.getElementById('feed-episodes-badge');
              if (badge) {
                const currentEps = state.allEpisodes.filter(e => e.feedUrl === feedUrl);
                const expected = state.feedMetadata[feedUrl]?.episodesCount || currentEps.length;
                badge.textContent = `${currentEps.length} / ${expected} episodes (retrying in ${Math.round(backoffMs / 1000)}s...)`;
              }
            }
            await new Promise(r => setTimeout(r, backoffMs));
            continue;
          }
        } catch (netErr) {
          if (retryCount < maxRetries) {
            retryCount++;
            const backoffMs = Math.min(1000 * Math.pow(2, retryCount), 8000);
            console.warn(`[YouTube Hydration] Network error, retrying in ${backoffMs}ms:`, netErr);
            await new Promise(r => setTimeout(r, backoffMs));
            continue;
          }
        }
        break;
      }

      if (!res || !res.ok) {
        console.warn(`[YouTube Hydration] Batch request stopped with HTTP ${res ? res.status : 'NetworkError'}.`);
        break;
      }

      const batch = await res.json();
      if (!batch.episodes || batch.episodes.length === 0) {
        nextToken = batch.nextToken || null;
        if (state.feedMetadata[feedUrl]) {
          state.feedMetadata[feedUrl].nextToken = nextToken;
        }
        if (!nextToken) break;
        continue;
      }

      // Deduplicate against state.allEpisodes
      const currentGuids = new Set(state.allEpisodes.map(e => e.guid));
      let addedAny = false;

      for (const ep of batch.episodes) {
        if (!currentGuids.has(ep.guid)) {
          currentGuids.add(ep.guid);
          ep.feedUrl = feedUrl;
          if (state.feedMetadata[feedUrl]?.title) {
            ep.podcastTitle = state.feedMetadata[feedUrl].title;
          }
          state.allEpisodes.push(ep);
          addedAny = true;
        }
      }

      nextToken = batch.nextToken || null;
      if (state.feedMetadata[feedUrl]) {
        state.feedMetadata[feedUrl].nextToken = nextToken;
      }

      if (addedAny) {
        saveCacheToStorage();
        processAndSortEpisodes();
        renderTimeline(true);
        // Keep Feed Detail view up to date while user is browsing this feed
        if (state.activeFeedDetailUrl === feedUrl && typeof renderFeedDetail === 'function') {
          renderFeedDetail(feedUrl);
        }
      }

      const currentEpCount = state.allEpisodes ? state.allEpisodes.filter(e => e.feedUrl === feedUrl).length : 0;
      const targetEpCount = state.feedMetadata[feedUrl]?.episodesCount || 0;
      if (targetEpCount > 0 && currentEpCount >= targetEpCount) {
        break;
      }
    }
  } catch (err) {
    console.warn('[YouTube Hydration] Paging stopped:', err);
  } finally {
    _activeYtPaginations.delete(playlistId);
    if (state.activeFeedDetailUrl === feedUrl && typeof renderFeedDetail === 'function') {
      renderFeedDetail(feedUrl);
    }
  }
}

function updatePlaylistCountBadges(feedUrl, loadedCount, expectedTotal) {
  // Target any badge displaying episode count for this feed
  const badges = document.querySelectorAll(`[data-feed-badge="${feedUrl}"], .feed-item[data-url="${feedUrl}"] .feed-count`);

  badges.forEach(badge => {
    if (expectedTotal && loadedCount < expectedTotal) {
      badge.textContent = `${loadedCount} / ${expectedTotal} ep (syncing...)`;
      badge.classList.add('is-syncing');
    } else {
      badge.textContent = typeof t === 'function' ? t('feed.episodes_count', { n: loadedCount }) : `${loadedCount} episodes`;
      badge.classList.remove('is-syncing');
    }
  });
}

let _lastPositionStateUpdate = 0;

function updateProgress() {
  let current = 0;
  let total = 0;

  if (state.activeEngine === 'audio' && elements.audio) {
    current = elements.audio.currentTime || 0;
    total = elements.audio.duration || 0;
  } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
    current = state.ytPlayer.getCurrentTime() || 0;
    total = state.ytPlayer.getDuration() || 0;
  }

  // 1. Lock-screen MediaSession scrubber: throttled so OS doesn't receive redundant IPC spam
  const now = Date.now();
  if ('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession && total > 0 && isFinite(total)) {
    if (now - _lastPositionStateUpdate > 3000) {
      _lastPositionStateUpdate = now;
      const accelerating = typeof isAcceleratingSilence !== 'undefined' && isAcceleratingSilence;
      try {
        navigator.mediaSession.setPositionState({
          duration: Math.max(0.1, total),
          playbackRate: (accelerating ? 2.5 : (state.playbackSpeed || 1.0)),
          position: Math.min(Math.max(0, current), total)
        });
      } catch (_) {}
    }
  }

  // 2. Sleep timer volume fadeout (keeps working in background)
  if (state.sleepTimer.active && state.sleepTimer.fadeout && state.sleepTimer.endTime) {
    const remainingSec = Math.max(0, (state.sleepTimer.endTime - Date.now()) / 1000);
    if (remainingSec <= 30 && remainingSec > 0) {
      if (state.activeEngine === 'audio' && elements.audio) {
        elements.audio.volume = Math.max(0, (remainingSec / 30) * state.sleepTimer.initialVolume);
      } else if (state.activeEngine === 'youtube' && state.ytPlayer) {
        state.ytPlayer.setVolume(Math.max(0, (remainingSec / 30) * 100));
      }
    }
  }

  // 3. BATTERY GUARD: If phone is locked or tab is hidden, skip all DOM layout queries & visual repaints
  if (document.hidden || !state.isTabActive) {
    return;
  }

  updateActiveChapter(current);

  const currentInt = Math.floor(current);
  if (updateProgress._lastDomSync !== currentInt) {
    updateProgress._lastDomSync = currentInt;

    if (elements.currentTimeLabel) {
      elements.currentTimeLabel.textContent = formatTime(current);
    }
    if (elements.totalDurationLabel) {
      if (total > 0 && state.showRemainingTime && total > current) {
        elements.totalDurationLabel.textContent = `-${formatTime(total - current)}`;
      } else if (total > 0) {
        elements.totalDurationLabel.textContent = formatTime(total);
      } else {
        elements.totalDurationLabel.textContent = '0:00';
      }
    }

    if (state.currentEpisode) {
      const activeCards = document.querySelectorAll(`.episode-card[data-guid="${CSS.escape(state.currentEpisode.guid)}"]`);
      const cardPct = total > 0 ? (current / total) * 100 : 0;
      activeCards.forEach(card => {
        let track = card.querySelector('.ep-progress-track');
        let fill = card.querySelector('.ep-progress-fill');
        if (!track && current > 2) {
          track = document.createElement('div');
          track.className = 'ep-progress-track';
          track.title = 'Click or scrub to resume at any point';
          fill = document.createElement('div');
          fill.className = 'ep-progress-fill';
          track.appendChild(fill);
          const footer = card.querySelector('.episode-footer');
          if (footer) {
            card.insertBefore(track, footer);
            setupProgressTrackInteractivity(track, card, state.currentEpisode);
          }
        }
        if (fill) {
          fill.style.width = `${Math.min(100, Math.max(1, cardPct))}%`;
        }
        if (elements.showNotesModal && !elements.showNotesModal.classList.contains('hidden') && state.activeNotesEpisode && state.activeNotesEpisode.guid === state.currentEpisode.guid) {
          syncShowNotesPlayButton(state.activeNotesEpisode);
        }
        let resumeBadge = card.querySelector('.ep-resume-time');
        if (!resumeBadge && current > 2) {
          const meta = card.querySelector('.episode-meta');
          if (meta) {
            resumeBadge = document.createElement('span');
            resumeBadge.className = 'ep-resume-time';
            resumeBadge.title = 'Click to resume playback';
            meta.appendChild(resumeBadge);
            resumeBadge.addEventListener('click', (e) => {
              e.stopPropagation();
              toggleEpisodePlayback(state.currentEpisode);
            });
          }
        }
        if (resumeBadge) {
          resumeBadge.textContent = `• ${typeof t === 'function' ? t('ui.resumes_at', { time: formatTime(current) }) : `resumes at ${formatTime(current)}`}`;
        }
      });
    }
  }

  if (total > 0) {
    const pct = (current / total) * 100;
    if (elements.seekBar) {
      elements.seekBar.value = pct;
      elements.seekBar.style.setProperty('--seek-pct', `${pct}%`);
    }
    if (elements.miniProgressFill) {
      elements.miniProgressFill.style.width = `${pct}%`;
    }
    if (elements.waveformPlayheadLine) {
      elements.waveformPlayheadLine.style.left = `${pct}%`;
    }
    if (elements.waveformTimelineWrap) {
      elements.waveformTimelineWrap.setAttribute('aria-valuenow', Math.round(pct));
    }

    const dur = state.episodeTimeline.duration || total || 0;
    const progressRatio = dur > 0 ? (current / dur) : (pct / 100);
    state.episodeTimeline.progressPct = progressRatio;

    const barCount = (state.episodeTimeline.bars && state.episodeTimeline.bars.length) || 85;
    const curBarIdx = Math.floor(progressRatio * barCount);
    
    if (state._lastDrawnWaveformBarIndex !== curBarIdx) {
      state._lastDrawnWaveformBarIndex = curBarIdx;
      if (state.experimentalSettings.enableVisualizer) {
        renderWaveformChart();
      }
    }

    if (state.experimentalSettings.autoSkipSpeech && isEnginePlaying()) {
      const segments = state.episodeTimeline.segments || [];
      const currentSegment = segments.find(s => current >= s.start && current < s.end);

      if (currentSegment && currentSegment.type === 'speech') {
        if (!state._autoSkipTimer) {
          state._autoSkipTimer = setTimeout(() => {
            if (state.experimentalSettings.autoSkipSpeech && isEnginePlaying()) {
              jumpToNextSegment('music');
              showToast(typeof t === 'function' ? t('toast.skipped_talk') : 'skipped talk section');
            }
            state._autoSkipTimer = null;
          }, 1500);
        }
      } else if (state._autoSkipTimer) {
        clearTimeout(state._autoSkipTimer);
        state._autoSkipTimer = null;
      }
    }

    if (elements.showTranscriptContent && !elements.showTranscriptContent.classList.contains('hidden')) {
      const cues = state.episodeTimeline && Array.isArray(state.episodeTimeline.cues) ? state.episodeTimeline.cues : [];
      if (state.episodeTimeline.guid !== updateProgress._lastActiveCueGuid) {
        updateProgress._lastActiveCueGuid = state.episodeTimeline.guid;
        updateProgress._lastActiveCueIndex = -1;
      }
      let foundIdx = -1;
      let lo = 0;
      let hi = cues.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = cues[mid];
        if (current < c.start) {
          hi = mid - 1;
        } else if (current > c.end) {
          lo = mid + 1;
        } else {
          foundIdx = mid;
          break;
        }
      }
      if (foundIdx !== updateProgress._lastActiveCueIndex) {
        if (updateProgress._lastActiveCueIndex >= 0) {
          const prevEl = document.getElementById(`transcript-cue-${updateProgress._lastActiveCueIndex}`);
          if (prevEl) prevEl.classList.remove('is-active');
        }
        if (foundIdx >= 0) {
          const nextEl = document.getElementById(`transcript-cue-${foundIdx}`);
          if (nextEl) {
            nextEl.classList.add('is-active');
            nextEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }
        updateProgress._lastActiveCueIndex = foundIdx;
      }
    }

    // Live transcription: notify on time update (throttled to ~2s)
    if (state.experimentalSettings.enableLiveTranscript) {
      const nowMs = Date.now();
      if (!updateProgress._lastLiveTick || nowMs - updateProgress._lastLiveTick > 2000) {
        updateProgress._lastLiveTick = nowMs;
        liveTranscription.onTimeUpdate(current);
      }
    }
  }
}

function updateDuration() {
  let dur = 0;
  if (state.activeEngine === 'audio') {
    dur = elements.audio.duration;
  } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getDuration) {
    dur = state.ytPlayer.getDuration();
  }
  if (dur && isFinite(dur) && dur > 0) {
    const formatted = formatTime(dur);
    elements.totalDurationLabel.textContent = formatted;
    if (state.currentEpisode) {
      state.currentEpisode.duration = formatted;
      const matchAll = state.allEpisodes.find(e => e.guid === state.currentEpisode.guid);
      if (matchAll) matchAll.duration = formatted;
      const matchFiltered = state.filteredEpisodes.find(e => e.guid === state.currentEpisode.guid);
      if (matchFiltered) matchFiltered.duration = formatted;
      const card = document.querySelector(`.episode-card[data-guid="${CSS.escape(state.currentEpisode.guid)}"]`);
      if (card) {
        const durBadge = card.querySelector('.episode-duration');
        if (durBadge && (!durBadge.textContent || durBadge.textContent === '0:00')) {
          durBadge.textContent = formatted;
        }
      }
      if (state.episodeTimeline.guid !== state.currentEpisode.guid || !state.episodeTimeline.duration || state.episodeTimeline.duration <= 0) {
        if (!document.hidden && state.isTabActive) {
          initOrLoadEpisodeTimeline(state.currentEpisode, dur);
        }
      }
    }
  }
}

function playNextEpisode(options = {}) {
  const isAutoAdvance = Boolean(options && options.isAutoAdvance);
  let nextEp = null;

  // 1. Manual user queue always takes priority
  if (state.queue && state.queue.length > 0) {
    if (document.hidden && state.activeEngine === 'audio') {
      // Only if device is playing audio in the background:
      // skip YouTube tracks to avoid mobile browser iframe autoplay block.
      const audioIdx = state.queue.findIndex(ep => !isYouTubeEpisode(ep));
      if (audioIdx !== -1) {
        nextEp = state.queue.splice(audioIdx, 1)[0];
        saveQueueToStorage();
        updateQueueUI();
      } else {
        logPlayerDiagnostic('audio.bg_yt_skipped', `Skipped background YouTube queue tracks to avoid mobile audio freeze`);
      }
    } else {
      nextEp = state.queue.shift();
      saveQueueToStorage();
      updateQueueUI();
    }
  }
  
  if (!nextEp && state.autoplayEnabled) {
    // 2. Only pull auto-play candidate if autoplay is enabled
    const autoList = getAutoQueueEpisodes(1);
    if (autoList.length > 0) {
      nextEp = autoList[0];
    }
  }

  // 3. Play next or stop engine completely
  if (nextEp) {
    const isYt = isYouTubeEpisode(nextEp);
    const standbyReadyState = (standbyAudio && _standbyPreloadGuid === nextEp.guid) ? standbyAudio.readyState : 'not_preloaded';
    if (isAutoAdvance && !isYt) {
      _lastAutoAdvanceAt = Date.now();
      _lastPlayingAfterAdvanceAt = 0;
    } else {
      _lastAutoAdvanceAt = 0;
      _lastPlayingAfterAdvanceAt = 0;
    }
    logPlayerDiagnostic(isYt ? 'youtube.advance_next' : 'audio.advance_next', `Advancing queue to: "${nextEp.title}" (engine=${isYt ? 'youtube' : 'audio'}, autoplay=${Boolean(state.autoplayEnabled)}, queueLeft=${state.queue?.length || 0}, standbyReadyState=${standbyReadyState})`);
    playEpisode(nextEp, null, state.playbackContext);
    if (!document.hidden) {
      processAndSortEpisodes();
      renderTimeline(true);
      renderContinueShelf();
      if (state.activeFeedDetailUrl) {
        renderFeedDetail(state.activeFeedDetailUrl);
      }
    }
  } else {
    _lastAutoAdvanceAt = 0;
    _lastPlayingAfterAdvanceAt = 0;
    logPlayerDiagnostic('audio.advance_empty', `No next episode found (autoplay=${Boolean(state.autoplayEnabled)}, queueLeft=${state.queue?.length || 0}, allEpisodes=${state.allEpisodes?.length || 0})`);
    state.playbackStatus = 'idle';
    pauseCurrentEngine({ intentional: true });
    syncPlaybackButtons();
  }
}

function onEpisodeEnded() {
  if (state.currentEpisode) {
    savePlaybackPositionToD1(state.currentEpisode.guid, 0, true);
  }

  if (state.sleepTimer.active) {
    if (state.sleepTimer.minutes === 'end') {
      logPlayerDiagnostic('[Player] sleep_timer_pause', `Sleep timer ended playback at end of episode`);
      stopSleepTimer();
      pauseCurrentEngine({ intentional: true });
      return;
    }
    if (state.sleepTimer.minutes === 'end-queue') {
      if (!state.queue || state.queue.length === 0) {
        logPlayerDiagnostic('[Player] sleep_timer_pause', `Sleep timer ended playback at end of queue`);
        stopSleepTimer();
        pauseCurrentEngine({ intentional: true });
        return;
      }
    }
  }

  playNextEpisode({ isAutoAdvance: true });
}

function skipToNextEpisode(markCompleted = false) {
  if (!state.currentEpisode) return;
  state._episodeEndedTriggered = false;
  const curEp = state.currentEpisode;
  if (markCompleted) {
    savePlaybackPositionToD1(curEp.guid, 0, true);
    if (isEpisodeQueued(curEp.guid)) {
      removeFromQueue(curEp.guid);
    }
  } else {
    let curPos = 0;
    if (state.activeEngine === 'audio' && elements.audio) {
      curPos = elements.audio.currentTime || 0;
    } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
      curPos = state.ytPlayer.getCurrentTime() || 0;
    }
    if (curPos > 2) {
      savePlaybackPositionToD1(curEp.guid, curPos, false);
    }
  }
  renderContinueShelf();
  playNextEpisode();
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (state.currentEpisode && isEnginePlaying()) {
        let currentPos = 0;
        if (state.activeEngine === 'audio' && elements.audio) {
          currentPos = elements.audio.currentTime || 0;
        } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
          currentPos = state.ytPlayer.getCurrentTime() || 0;
        }
        if (currentPos > 2) {
          savePlaybackPositionToD1(state.currentEpisode.guid, currentPos, false, true);
        }
      }
    } else if (state._pendingBgPlayResume && !state._userIntentionalPause && !state._osAudioFocusLost && state.activeEngine === 'audio' && elements.audio && elements.audio.paused) {
      state._pendingBgPlayResume = false;
      logPlayerDiagnostic('audio.fg_resume_deferred', 'Resuming background-deferred playback on foreground return');
      elements.audio.play().then(() => {
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
      }).catch(() => {});
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 23 · Player UI Sync
// syncPlaybackButtons keeps play/pause icons, episode cards, and mini
// player in sync with state.playbackStatus.
// ─────────────────────────────────────────────────────────────────────────
function updateAutoplayButtonUI() {
  const btn = elements.btnAutoplayToggle || document.getElementById('btn-autoplay-toggle');
  if (!btn) return;

  const isEnabled = state.autoplayEnabled === true;
  btn.classList.toggle('active', isEnabled);
  btn.setAttribute('aria-pressed', String(isEnabled));
  btn.title = isEnabled
    ? `Autoplay ON (${state.playbackContext?.title || 'Timeline'})`
    : 'Autoplay OFF';
}

function updateShuffleButtonUI() {
  const btn = elements.btnPlayerShuffle || document.getElementById('btn-player-shuffle');
  if (btn) {
    const isShuffle = state.isShuffle === true;
    btn.classList.toggle('active', isShuffle);
    btn.setAttribute('aria-pressed', String(isShuffle));
    btn.title = isShuffle
      ? (typeof t === 'function' ? t('player.shuffle_on') : 'Shuffle Playback (ON)')
      : (typeof t === 'function' ? t('player.shuffle_off') : 'Shuffle Playback (OFF)');
  }
  const feedShuffleBtn = document.getElementById('btn-feed-shuffle');
  if (feedShuffleBtn) {
    const isShuffle = state.isShuffle === true;
    feedShuffleBtn.classList.toggle('is-active', isShuffle);
    feedShuffleBtn.setAttribute('aria-pressed', String(isShuffle));
    feedShuffleBtn.title = isShuffle ? 'Shuffle mode ON (click to disable)' : 'Shuffle mode OFF (click to enable)';
  }
  const favShuffleBtn = document.getElementById('btn-favorites-shuffle');
  if (favShuffleBtn) {
    const isShuffle = state.isShuffle === true;
    favShuffleBtn.classList.toggle('is-active', isShuffle);
    favShuffleBtn.setAttribute('aria-pressed', String(isShuffle));
    favShuffleBtn.title = isShuffle ? 'Shuffle mode ON (click to disable)' : 'Shuffle mode OFF (click to enable)';
  }
  const chk = document.getElementById('chk-feed-shuffle');
  if (chk) {
    chk.checked = state.isShuffle === true;
  }
}

function toggleShuffle() {
  state.isShuffle = !state.isShuffle;
  storage.setItem(STORAGE_KEYS.SHUFFLE, String(state.isShuffle));
  updateShuffleButtonUI();
  showToast(state.isShuffle
    ? (typeof t === 'function' ? t('toast.shuffle_on') : 'Shuffle mode ON')
    : (typeof t === 'function' ? t('toast.shuffle_off') : 'Shuffle mode OFF'));
  if (elements.queueModal && !elements.queueModal.classList.contains('hidden')) {
    renderQueueModalContent();
  }
}

function syncMediaSession(episode, forceReassert = false) {
  if (!('mediaSession' in navigator) || !episode) return;

  try {
    const feedMeta = (state.feedMetadata && episode.feedUrl) ? state.feedMetadata[episode.feedUrl] : null;
    let rawArt = episode.artwork || episode.image || (feedMeta && (feedMeta.artwork || feedMeta.image)) || '';

    if (!rawArt && typeof FALLBACK_ARTWORK !== 'undefined') {
      rawArt = FALLBACK_ARTWORK;
    }

    let resolvedArt = '';
    const isSvg = rawArt && (rawArt.includes('data:image/svg') || rawArt.endsWith('.svg') || rawArt.includes('.svg?'));
    if (rawArt && !rawArt.startsWith('data:') && !isSvg) {
      try {
        if (window.location.protocol === 'https:' && rawArt.startsWith('http://')) {
          resolvedArt = new URL(`/api/audio-proxy?url=${encodeURIComponent(rawArt)}`, window.location.origin).href;
        } else {
          resolvedArt = new URL(rawArt, window.location.origin).href;
        }
      } catch (_) {
        resolvedArt = '';
      }
    }

    const artworkList = [];
    if (resolvedArt && !isSvg) {
      // Multi-resolution episode artwork: omit 'type' to let Chromium & iOS inspect magic bytes
      // and decode JPEG, PNG, or WebP regardless of CDN params or headers
      artworkList.push(
        { src: resolvedArt, sizes: '96x96' },
        { src: resolvedArt, sizes: '128x128' },
        { src: resolvedArt, sizes: '192x192' },
        { src: resolvedArt, sizes: '256x256' },
        { src: resolvedArt, sizes: '384x384' },
        { src: resolvedArt, sizes: '512x512' }
      );
    } else {
      // Fallback to local PWA icons ONLY when no episode/podcast artwork is available
      artworkList.push(
        { src: new URL('/icon-512.png', window.location.origin).href, sizes: '512x512', type: 'image/png' },
        { src: new URL('/icon-192.png', window.location.origin).href, sizes: '192x192', type: 'image/png' }
      );
    }

    const titleStr = episode.title || 'Untitled Episode';
    const artistStr = episode.podcastTitle || 'Podcast';

    document.title = `${titleStr} • ${artistStr} — anypod`;

    // Debounce MediaMetadata: Only instantiate a new MediaMetadata object when the episode actually changes,
    // on forceReassert (e.g. chapter artwork change), or if metadata is uninitialized.
    const metadataNeedsUpdate = !navigator.mediaSession.metadata || state._mediaSessionGuid !== episode.guid || forceReassert;

    if (metadataNeedsUpdate) {
      state._mediaSessionGuid = episode.guid;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: titleStr,
        artist: artistStr,
        album: artistStr,
        artwork: artworkList
      });
      logPlayerDiagnostic('mediasession.synced', `Title: "${titleStr}", Artist: "${artistStr}", ArtCount: ${artworkList.length}`, true);
    }

    // Maintain playing state during transitions to keep lockscreen alive
    if (state.playbackStatus === 'paused') {
      navigator.mediaSession.playbackState = 'paused';
    } else {
      navigator.mediaSession.playbackState = 'playing';
    }

    // Always reset or update positionState immediately so Android lockscreen never holds
    // the previous track's end-of-track (position == duration) state, which causes OS dismissal!
    if ('setPositionState' in navigator.mediaSession) {
      let durSec = 0;
      let curSec = 0;

      if (state.activeEngine === 'audio' && elements.audio) {
        if (elements.audio.duration && isFinite(elements.audio.duration) && elements.audio.duration > 0) {
          durSec = elements.audio.duration;
        } else if (episode.duration) {
          durSec = parseDurationSeconds(episode.duration);
        }
        curSec = elements.audio.currentTime || 0;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer) {
        if (typeof state.ytPlayer.getDuration === 'function') {
          const yd = state.ytPlayer.getDuration();
          if (yd && isFinite(yd) && yd > 0) durSec = yd;
        }
        if (typeof state.ytPlayer.getCurrentTime === 'function') {
          curSec = state.ytPlayer.getCurrentTime() || 0;
        }
        if (!durSec && episode.duration) {
          durSec = parseDurationSeconds(episode.duration);
        }
      }

      if (durSec > 0 && isFinite(durSec) && curSec >= 0) {
        const now = Date.now();
        if (now - _lastPositionStateUpdate >= 2500 || forceReassert) {
          _lastPositionStateUpdate = now;
          try {
            navigator.mediaSession.setPositionState({
              duration: Math.max(0.1, durSec),
              playbackRate: state.playbackSpeed || 1.0,
              position: Math.min(curSec, durSec)
            });
          } catch (_) {}
        }
      } else if (forceReassert) {
        try {
          navigator.mediaSession.setPositionState({
            duration: 1.0,
            playbackRate: state.playbackSpeed || 1.0,
            position: 0
          });
        } catch (_) {}
      }
    }
  } catch (err) {
    console.warn('[Anypod MediaSession] sync failed:', err);
  }
}

function syncPlaybackButtons() {
  const isPlaying = state.playbackStatus === 'playing';
  const isLoading = state.playbackStatus === 'loading';

  if (elements.iconPlay && elements.iconPause && elements.iconSpinner) {
    if (isLoading) {
      elements.iconPlay.classList.add('hidden');
      elements.iconPause.classList.add('hidden');
      elements.iconSpinner.classList.remove('hidden');
    } else if (isPlaying) {
      elements.iconPlay.classList.add('hidden');
      elements.iconPause.classList.remove('hidden');
      elements.iconSpinner.classList.add('hidden');
    } else {
      elements.iconPlay.classList.remove('hidden');
      elements.iconPause.classList.add('hidden');
      elements.iconSpinner.classList.add('hidden');
    }
  }

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = (isPlaying || isLoading)
      ? 'playing'
      : (state.currentEpisode ? 'paused' : 'none');
  }

  if (elements.miniIconPlay && elements.miniIconPause && elements.miniIconSpinner) {
    if (isLoading) {
      elements.miniIconPlay.classList.add('hidden');
      elements.miniIconPause.classList.add('hidden');
      elements.miniIconSpinner.classList.remove('hidden');
    } else if (isPlaying) {
      elements.miniIconPlay.classList.add('hidden');
      elements.miniIconPause.classList.remove('hidden');
      elements.miniIconSpinner.classList.add('hidden');
    } else {
      elements.miniIconPlay.classList.remove('hidden');
      elements.miniIconPause.classList.add('hidden');
      elements.miniIconSpinner.classList.add('hidden');
    }
  }

  // if (elements.showNotesModal && !elements.showNotesModal.classList.contains('hidden') && state.currentEpisode) {
  //   syncShowNotesPlayButton(state.currentEpisode);
  // }
  if (elements.showNotesModal && !elements.showNotesModal.classList.contains('hidden') && state.activeNotesEpisode) {
    syncShowNotesPlayButton(state.activeNotesEpisode);
  }

  const activeGuid = state.currentEpisode ? state.currentEpisode.guid : null;
  const prevGuid = syncPlaybackButtons._lastActiveGuid || null;

  if (prevGuid !== activeGuid) {
    document.querySelectorAll('.episode-card.playing').forEach(card => {
      if (card.dataset.guid === activeGuid) return;
      card.classList.remove('playing');
      const btn = card.querySelector('.btn-play-ep');
      if (btn) {
        btn.innerHTML = CARD_ICONS.PLAY;
        btn.title = 'Play';
      }
    });
    document.querySelectorAll('.recent-ep-row.active').forEach(row => {
      if (row.dataset.guid === activeGuid) return;
      row.classList.remove('active');
      const btn = row.querySelector('.btn-recent-play');
      if (btn) {
        btn.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
        btn.classList.remove('is-playing');
      }
    });
    syncPlaybackButtons._lastActiveGuid = activeGuid;
  }

  if (activeGuid) {
    const escapedGuid = CSS.escape(activeGuid);
    document.querySelectorAll(`.episode-card[data-guid="${escapedGuid}"]`).forEach(card => {
      card.classList.add('playing');
      const btn = card.querySelector('.btn-play-ep');
      if (!btn) return;
      if (isLoading) {
        btn.innerHTML = CARD_ICONS.SPINNER;
        btn.title = 'Loading...';
      } else if (isPlaying) {
        btn.innerHTML = CARD_ICONS.PAUSE;
        btn.title = 'Pause';
      } else {
        btn.innerHTML = CARD_ICONS.PLAY;
        btn.title = 'Play';
      }
    });
    document.querySelectorAll(`.recent-ep-row[data-guid="${escapedGuid}"]`).forEach(row => {
      row.classList.add('active');
      const btn = row.querySelector('.btn-recent-play');
      if (!btn) return;
      if (isLoading) {
        btn.innerHTML = `<span class="spinner" style="width: 10px; height: 10px;"></span>`;
        btn.classList.remove('is-playing');
      } else if (isPlaying) {
        btn.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>`;
        btn.classList.add('is-playing');
      } else {
        btn.innerHTML = `<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
        btn.classList.remove('is-playing');
      }
    });
  }
}

function updatePlayerUI(isPlaying) {
  state.playbackStatus = isPlaying ? 'playing' : 'paused';
  syncPlaybackButtons();
  updatePlayerFavButton();
  updateQueueUI();
}
function updatePlayerOffset() {
  if (typeof document === 'undefined' || !document.documentElement) return;
  let offset = 0;
  if (document.body.classList.contains('has-active-episode')) {
    if (document.body.classList.contains('has-mini-player')) {
      const miniEl = document.getElementById('player-mini');
      const rect = miniEl ? miniEl.getBoundingClientRect() : null;
      offset = (miniEl && miniEl.offsetHeight > 0) ? miniEl.offsetHeight : (rect && rect.height > 0 ? rect.height : 52);
    } else {
      const barEl = document.getElementById('player-bar');
      const wrapEl = document.getElementById('waveform-timeline-wrap');
      const controlsEl = barEl ? barEl.querySelector('.player-main-controls-row') : null;
      const barH = barEl ? (barEl.offsetHeight || barEl.getBoundingClientRect().height || 0) : 0;
      const wrapH = (wrapEl && getComputedStyle(wrapEl).display !== 'none') ? (wrapEl.offsetHeight || wrapEl.getBoundingClientRect().height || 0) : 0;
      const controlsH = controlsEl ? (controlsEl.offsetHeight || controlsEl.getBoundingClientRect().height || 0) : 0;
      offset = Math.max(barH, wrapH + controlsH) || 108;
    }
  }
  document.documentElement.style.setProperty('--player-offset', `${Math.round(offset)}px`);
}
window.updatePlayerOffset = updatePlayerOffset;

let _playerResizeObserver = null;
function initPlayerOffsetObserver() {
  updatePlayerOffset();
  if (_playerResizeObserver || typeof ResizeObserver === 'undefined') return;
  _playerResizeObserver = new ResizeObserver(() => {
    updatePlayerOffset();
  });
  const barEl = document.getElementById('player-bar');
  const miniEl = document.getElementById('player-mini');
  const wrapEl = document.getElementById('waveform-timeline-wrap');
  if (barEl) _playerResizeObserver.observe(barEl);
  if (miniEl) _playerResizeObserver.observe(miniEl);
  if (wrapEl) _playerResizeObserver.observe(wrapEl);
  let playerOffsetResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(playerOffsetResizeTimer);
    playerOffsetResizeTimer = setTimeout(updatePlayerOffset, 120);
  }, { passive: true });
}

function setPlayerCollapsed(collapsed, save = true) {
  if (collapsed) {
    // console.log('[Anypod Debug] Player MINIMIZED (collapsed = true). Triggered by:', new Error().stack);
    document.body.classList.add('has-mini-player');
    document.body.classList.remove('has-full-player');
    if (elements.btnCollapsePlayer) elements.btnCollapsePlayer.setAttribute('aria-expanded', 'false');
    if (elements.miniToggle) elements.miniToggle.setAttribute('aria-expanded', 'false');
  } else {
    // console.log('[Anypod Debug] Player EXPANDED (collapsed = false).');
    // Cooldown timer to prevent background reflows from immediately re-collapsing
    state._lastPlayerExpandTime = Date.now();
    document.body.classList.remove('has-mini-player');
    document.body.classList.add('has-full-player');
    if (elements.btnCollapsePlayer) elements.btnCollapsePlayer.setAttribute('aria-expanded', 'true');
    if (elements.miniToggle) elements.miniToggle.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => renderWaveformChart());
    setTimeout(() => renderWaveformChart(), 350);
  }
  requestAnimationFrame(updatePlayerOffset);
  setTimeout(updatePlayerOffset, 320);
  if (save) {
    try {
      storage.setItem('anypod_player_collapsed', collapsed ? 'true' : 'false');
    } catch (e) {}
  }
}

function cyclePlaybackSpeed() {
  const speeds = [1.0, 1.25, 1.5, 1.75, 2.0, 0.8];
  let nextIdx = speeds.indexOf(state.playbackSpeed) + 1;
  if (nextIdx >= speeds.length) nextIdx = 0;

  state.playbackSpeed = speeds[nextIdx];
  storage.setItem('anypod_default_speed', String(state.playbackSpeed));

  if (state.activeEngine === 'audio') {
    elements.audio.playbackRate = state.playbackSpeed;
  } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.setPlaybackRate) {
    state.ytPlayer.setPlaybackRate(state.playbackSpeed);
  }

  const label = `${Number.isInteger(state.playbackSpeed) ? state.playbackSpeed + '.0' : state.playbackSpeed}x`;
  if (elements.btnSpeedToggle) {
    elements.btnSpeedToggle.textContent = label;
  }
  const selectDefaultSpeed = document.getElementById('select-default-speed');
  if (selectDefaultSpeed) {
    selectDefaultSpeed.value = String(state.playbackSpeed);
  }
  if (state.currentEpisode) {
    syncMediaSession(state.currentEpisode, true);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 23.5 · Voice Boost (Overcast-Style Speech Normalization)
// Wires Web Audio BiquadFilterNode (85Hz highpass) + DynamicsCompressorNode
// (threshold: -24 dB, knee: 12 dB, ratio: 4:1, attack: 0.003s, release: 0.25s)
// + makeup GainNode + brickwall limiter DynamicsCompressorNode.
// ─────────────────────────────────────────────────────────────────────────

let _voiceBoostCtx = null;
let _voiceBoostSource = null;
let _voiceBoostHighpass = null;
let _voiceBoostCompressor = null;
let _voiceBoostGain = null;
let _voiceBoostLimiter = null;
let _voiceBoostActive = false;

function resetAudioElement() {
  if (!elements.audio) return;
  const oldAudio = elements.audio;
  try {
    oldAudio.pause();
    oldAudio.removeAttribute('src');
    oldAudio.load();
  } catch (_) {}

  if (_voiceBoostSource) {
    try {
      _voiceBoostSource.disconnect();
      if (_voiceBoostHighpass) _voiceBoostHighpass.disconnect();
      if (_voiceBoostGain) _voiceBoostGain.disconnect();
      if (_voiceBoostCompressor) _voiceBoostCompressor.disconnect();
      if (_voiceBoostLimiter) _voiceBoostLimiter.disconnect();
    } catch (_) {}
    _voiceBoostSource = null;
    _voiceBoostHighpass = null;
    _voiceBoostCompressor = null;
    _voiceBoostGain = null;
    _voiceBoostLimiter = null;
    _voiceBoostActive = false;
  }
  if (_voiceBoostCtx) {
    try { _voiceBoostCtx.close().catch(() => {}); } catch (_) {}
    _voiceBoostCtx = null;
  }

  const newAudio = document.createElement('audio');
  newAudio.id = 'audio-engine';
  newAudio.preload = 'auto';
  if (oldAudio.parentNode) {
    oldAudio.parentNode.replaceChild(newAudio, oldAudio);
  }
  elements.audio = newAudio;
  activeAudio = newAudio;
  if (standbyAudio && standbyAudio._vbSource) {
    const oldStandby = standbyAudio;
    try {
      oldStandby.pause();
      oldStandby.removeAttribute('src');
    } catch (_) {}
    const newStandby = document.createElement('audio');
    newStandby.id = 'audio-engine-standby';
    newStandby.preload = 'auto';
    if (oldStandby.parentNode) {
      oldStandby.parentNode.replaceChild(newStandby, oldStandby);
    }
    standbyAudio = newStandby;
    _standbyPreloadGuid = null;
    _standbyPreloadUrl = '';
    if (typeof _bindAudioListeners === 'function') {
      _bindAudioListeners(newStandby);
    }
  }
  _audioPoolUnlocked = false;
  if (typeof _bindAudioListeners === 'function') {
    _bindAudioListeners(newAudio);
  }
}

function ensureVoiceBoostCORSStream() {
  if (!elements.audio || !state.currentEpisode || !state.currentEpisode.audioUrl) return;
  if (state.activeEngine !== 'audio') return;

  const currentSrc = elements.audio.currentSrc || elements.audio.src || '';
  const isAlreadyProxied = currentSrc.includes('/api/audio-proxy') || currentSrc.includes('offline=1');
  const hasAnonymousCORS = elements.audio.crossOrigin === 'anonymous';

  if (isAlreadyProxied && hasAnonymousCORS) {
    return;
  }

  const cleanVbUrl = resolveCleanEpisodeAudioUrl(state.currentEpisode);
  if (!cleanVbUrl) return;
  const savedTime = elements.audio.currentTime || 0;
  const wasPlaying = !elements.audio.paused;
  const proxyUrl = `/api/audio-proxy?url=${encodeURIComponent(cleanVbUrl)}`;

  elements.audio.crossOrigin = 'anonymous';
  elements.audio.src = proxyUrl;
  window.__ANYPOD_CURRENT_STREAM_URL = proxyUrl;

  if (savedTime > 0.5) {
    try { elements.audio.currentTime = savedTime; } catch (_) {}
    elements.audio.addEventListener('loadedmetadata', () => {
      if (savedTime > 0.5 && Math.abs(elements.audio.currentTime - savedTime) > 1.5) {
        elements.audio.currentTime = savedTime;
      }
    }, { once: true });
  }

  elements.audio.playbackRate = state.playbackSpeed || 1.0;
  if (wasPlaying) {
    elements.audio.play().catch(err => {
      if (err && err.name === 'AbortError') return;
      console.warn('[VoiceBoost] Play failed after proxy rebind:', err);
    });
  }
}

function initVoiceBoostNodes() {
  if (!elements.audio) return false;
  if (_voiceBoostSource && elements.audio._vbSource === _voiceBoostSource) return true;

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return false;

  try {
    if (!_voiceBoostCtx) {
      _voiceBoostCtx = new AudioCtx();
      _lastAudioCtxState = _voiceBoostCtx.state;
      _voiceBoostCtx.addEventListener('statechange', () => {
        const nextState = _voiceBoostCtx.state;
        const prevState = _lastAudioCtxState;
        _lastAudioCtxState = nextState;
        logPlayerDiagnostic('[AudioContext] statechange', `${prevState}->${nextState}`);
        if (nextState === 'interrupted' &&
            state.activeEngine === 'audio' &&
            elements.audio &&
            !elements.audio.paused &&
            !elements.audio.ended) {
          state._osAudioFocusLost = true;
          state._pendingBgPlayResume = false;
          setUserIntentionalPause(true);
          elements.audio.pause();
        } else if (nextState === 'suspended' &&
            state.activeEngine === 'audio' &&
            !state._userIntentionalPause &&
            !state._osAudioFocusLost &&
            elements.audio &&
            !elements.audio.paused &&
            !elements.audio.ended) {
          resumeActiveAudioContext();
        }
      });
    }
    if (_voiceBoostSource) {
      try { _voiceBoostSource.disconnect(); } catch (_) {}
    }
    if (elements.audio._vbSource && elements.audio._vbCtx === _voiceBoostCtx) {
      _voiceBoostSource = elements.audio._vbSource;
    } else {
      _voiceBoostSource = _voiceBoostCtx.createMediaElementSource(elements.audio);
      elements.audio._vbSource = _voiceBoostSource;
      elements.audio._vbCtx = _voiceBoostCtx;
    }

    if (!_voiceBoostHighpass) {
      // 85 Hz high-pass filter to stop rumble/plosives from pumping the compressor
      _voiceBoostHighpass = _voiceBoostCtx.createBiquadFilter();
      _voiceBoostHighpass.type = 'highpass';
      _voiceBoostHighpass.frequency.setValueAtTime(85, _voiceBoostCtx.currentTime);
    }

    if (!_voiceBoostCompressor) {
      // Speech compressor node matching Overcast normalization specs:
      // threshold: -24 dB, knee: 12 dB, ratio: 4:1, attack: 0.003s, release: 0.25s
      _voiceBoostCompressor = _voiceBoostCtx.createDynamicsCompressor();
      _voiceBoostCompressor.threshold.setValueAtTime(-24, _voiceBoostCtx.currentTime);
      _voiceBoostCompressor.knee.setValueAtTime(12, _voiceBoostCtx.currentTime);
      _voiceBoostCompressor.ratio.setValueAtTime(4, _voiceBoostCtx.currentTime);
      _voiceBoostCompressor.attack.setValueAtTime(0.003, _voiceBoostCtx.currentTime);
      _voiceBoostCompressor.release.setValueAtTime(0.25, _voiceBoostCtx.currentTime);
    }

    if (!_voiceBoostGain) {
      // Makeup gain (~+3 dB)
      _voiceBoostGain = _voiceBoostCtx.createGain();
      _voiceBoostGain.gain.setValueAtTime(1.41, _voiceBoostCtx.currentTime);
    }

    if (!_voiceBoostLimiter) {
      // Brickwall limiter to prevent clipping on loud podcasts
      _voiceBoostLimiter = _voiceBoostCtx.createDynamicsCompressor();
      _voiceBoostLimiter.threshold.setValueAtTime(-1, _voiceBoostCtx.currentTime);
      _voiceBoostLimiter.knee.setValueAtTime(0, _voiceBoostCtx.currentTime);
      _voiceBoostLimiter.ratio.setValueAtTime(20, _voiceBoostCtx.currentTime);
      _voiceBoostLimiter.attack.setValueAtTime(0.001, _voiceBoostCtx.currentTime);
      _voiceBoostLimiter.release.setValueAtTime(0.05, _voiceBoostCtx.currentTime);
    }

    // Default passthrough
    _voiceBoostSource.connect(_voiceBoostCtx.destination);
    return true;
  } catch (err) {
    console.warn('[VoiceBoost] Failed to initialize Web Audio nodes:', err);
    return false;
  }
}

function updateVoiceBoostUI() {
  const btn = elements.btnVoiceBoost;
  if (!btn) return;
  const isEnabled = Boolean(state.voiceBoost);
  btn.classList.toggle('active', isEnabled);
  btn.setAttribute('aria-pressed', String(isEnabled));
  btn.title = isEnabled
    ? 'Voice Boost ON (speech compression & normalization)'
    : 'Voice Boost OFF (click to normalize speech)';
}

function applyVoiceBoostGraph(enabled) {
  if (!initVoiceBoostNodes()) return;

  if (_voiceBoostCtx && (_voiceBoostCtx.state === 'suspended' || _voiceBoostCtx.state === 'interrupted')) {
    _voiceBoostCtx.resume().catch(() => {});
  }

  try {
    _voiceBoostSource.disconnect();
    if (_voiceBoostHighpass) _voiceBoostHighpass.disconnect();
    if (_voiceBoostGain) _voiceBoostGain.disconnect();
    if (_voiceBoostCompressor) _voiceBoostCompressor.disconnect();
    if (_voiceBoostLimiter) _voiceBoostLimiter.disconnect();

    if (enabled) {
      _voiceBoostSource.connect(_voiceBoostHighpass);
      _voiceBoostHighpass.connect(_voiceBoostCompressor);
      _voiceBoostCompressor.connect(_voiceBoostGain);
      _voiceBoostGain.connect(_voiceBoostLimiter);
      _voiceBoostLimiter.connect(_voiceBoostCtx.destination);
      _voiceBoostActive = true;
    } else {
      _voiceBoostSource.connect(_voiceBoostCtx.destination);
      _voiceBoostActive = false;
    }
  } catch (err) {
    console.warn('[VoiceBoost] Audio routing error:', err);
  }
}

function toggleVoiceBoost() {
  state.voiceBoost = !state.voiceBoost;
  try {
    storage.setItem(STORAGE_KEYS.VOICE_BOOST, String(state.voiceBoost));
  } catch (_) {}

  if (state.activeEngine === 'audio') {
    if (state.voiceBoost) {
      ensureVoiceBoostCORSStream();
    }
    if (_standbyPreloadGuid) {
      clearStandbyPreload();
    }
    applyVoiceBoostGraph(state.voiceBoost);
  }
  updateVoiceBoostUI();

  if (typeof showToast === 'function') {
    showToast(state.voiceBoost
      ? (typeof t === 'function' ? t('toast.voice_boost_on') : 'Voice Boost ON (speech normalization)')
      : (typeof t === 'function' ? t('toast.voice_boost_off') : 'Voice Boost OFF'));
  }
  logPlayerDiagnostic('audio.voice_boost', `Voice Boost set to ${state.voiceBoost ? 'enabled' : 'disabled'}`);
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 24 · Sleep Timer
// Pauses playback after a set duration, with optional volume fadeout.
// ─────────────────────────────────────────────────────────────────────────

function updateSleepTimerUI() {
  const isActive = Boolean(state.sleepTimer && state.sleepTimer.active);
  const currentMin = state.sleepTimer ? state.sleepTimer.minutes : 0;

  elements.timerBtns.forEach(btn => {
    const val = btn.dataset.minutes;
    if (val === '0') {
      btn.classList.toggle('is-inactive', !isActive);
      return;
    }
    const isThisActive = isActive && (
      val === String(currentMin) ||
      (val === 'end' && currentMin === 'end') ||
      (val === 'end-queue' && currentMin === 'end-queue')
    );
    btn.classList.toggle('active', Boolean(isThisActive));
  });

  const statusEl = document.getElementById('sleep-status-text');
  if (statusEl) {
    if (isActive) {
      if (state.sleepTimer.endTime) {
        const remainingSec = Math.max(0, Math.round((state.sleepTimer.endTime - Date.now()) / 1000));
        const remainingMin = Math.ceil(remainingSec / 60);
        statusEl.innerHTML = `<span style="color: var(--primary); font-weight: 600;">● Active:</span> stops in <strong>${remainingMin} min</strong> (${formatTime(remainingSec)})`;
      } else if (currentMin === 'end') {
        statusEl.innerHTML = `<span style="color: var(--primary); font-weight: 600;">● Active:</span> stops at <strong>end of current episode</strong>`;
      } else if (currentMin === 'end-queue') {
        statusEl.innerHTML = `<span style="color: var(--primary); font-weight: 600;">● Active:</span> stops at <strong>end of queue</strong>`;
      }
    } else {
      statusEl.textContent = typeof t === 'function' ? t('sleep.subtitle') : 'Automatically stop audio playback after specified time:';
    }
  }

  if (elements.sleepBadge) {
    if (isActive) {
      elements.sleepBadge.classList.remove('hidden');
      if (state.sleepTimer.endTime) {
        const remainingMin = Math.max(1, Math.ceil((state.sleepTimer.endTime - Date.now()) / 60000));
        elements.sleepBadge.textContent = `${remainingMin}m`;
      } else {
        elements.sleepBadge.textContent = '✓';
      }
    } else {
      elements.sleepBadge.classList.add('hidden');
      elements.sleepBadge.textContent = '';
    }
  }
}

function startSleepTimer(minutes) {
  if (state.sleepTimer.intervalId) {
    clearInterval(state.sleepTimer.intervalId);
  }

  if (minutes === 0 || minutes === '0') {
    stopSleepTimer();
    return;
  }

  state.sleepTimer.active = true;
  state.sleepTimer.minutes = minutes;
  state.sleepTimer.initialVolume = (elements.audio && typeof elements.audio.volume === 'number') ? elements.audio.volume : 1.0;

  if (minutes !== 'end' && minutes !== 'end-queue') {
    const ms = minutes * 60 * 1000;
    state.sleepTimer.endTime = Date.now() + ms;

    state.sleepTimer.intervalId = setInterval(() => {
      const remaining = Math.max(0, state.sleepTimer.endTime - Date.now());
      if (remaining <= 0) {
        logPlayerDiagnostic('[Player] sleep_timer_pause', `Sleep timer expired after ${minutes}m`);
        pauseCurrentEngine({ intentional: true });
        if (elements.audio) {
          elements.audio.volume = state.sleepTimer.initialVolume;
        }
        if (state.ytPlayer && typeof state.ytPlayer.setVolume === 'function') {
          state.ytPlayer.setVolume(100);
        }
        stopSleepTimer();
      } else {
        updateSleepTimerUI();
      }
    }, 1000);
  } else {
    state.sleepTimer.endTime = null;
  }

  updateSleepTimerUI();
  closeSleepModal();
}

function stopSleepTimer() {
  if (state.sleepTimer.intervalId) {
    clearInterval(state.sleepTimer.intervalId);
  }
  const restoreVolume = typeof state.sleepTimer.initialVolume === 'number' ? state.sleepTimer.initialVolume : 1.0;
  if (elements.audio) {
    elements.audio.volume = restoreVolume;
  }
  if (state.ytPlayer && typeof state.ytPlayer.setVolume === 'function') {
    state.ytPlayer.setVolume(100);
  }
  state.sleepTimer = {
    active: false,
    minutes: 0,
    endTime: null,
    intervalId: null,
    fadeout: true,
    initialVolume: 1.0
  };
  updateSleepTimerUI();
  closeSleepModal();
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 25 · Feed Management
// addFeed, promptRemoveFeed, purgeOrphanedDownloads, removeFeed
// ─────────────────────────────────────────────────────────────────────────

async function addFeed(url, title = '', artwork = '') {
  const cleanUrl = url.trim();
  if (!cleanUrl) return false;

  if (!state.feeds.includes(cleanUrl)) {
    state.feeds.push(cleanUrl);
    saveFeedsToStorage();
    try {
      await saveFeedToD1(cleanUrl, title, artwork);
    } catch (_) {}

    // Fetch ONLY the newly subscribed feed instead of re-fetching the entire library
    showStatus(`Adding ${title || 'podcast'}...`);
    const incoming = [];
    const updatedMeta = { ...state.feedMetadata };
    await fetchSingleFeed(cleanUrl, incoming, updatedMeta, { force: true });
    if (incoming.length > 0) {
      const existingGuids = new Set(state.allEpisodes.map(e => e.guid).filter(Boolean));
      const newBatch = incoming.filter(ep => ep && ep.guid && !existingGuids.has(ep.guid));
      state.allEpisodes = [...newBatch, ...state.allEpisodes];
    }
    state.feedMetadata = updatedMeta;
    saveCacheToStorage();
    processAndSortEpisodes();
    renderTimeline(true);
    renderFeedsGrid();
    updateFeedCountUI();
    showStatus(`Added ${updatedMeta[cleanUrl]?.title || title || 'podcast'}`);
    setTimeout(hideStatus, 2500);

    if (elements.feedUrlInput && elements.feedUrlInput.value.trim() === cleanUrl) {
      elements.feedUrlInput.value = '';
    }
    return true;
  } else {
    showStatus('This podcast is already in your subscriptions');
    return true;
  }
}

function openConfirmDialog({ title, message, actionLabel = 'Confirm', onConfirm }) {
  state.confirmModalAction = onConfirm;
  const titleEl = elements.confirmModal?.querySelector('h2');
  if (titleEl && title) titleEl.textContent = title;
  if (elements.confirmModalMsg && message) elements.confirmModalMsg.textContent = message;
  if (elements.btnConfirmDelete && actionLabel) elements.btnConfirmDelete.textContent = actionLabel;
  if (elements.confirmModal) elements.confirmModal.classList.remove('hidden');
}

function promptRemoveFeed(url) {
  state.feedToDelete = url;
  state.confirmModalAction = null;
  const meta = state.feedMetadata[url] || {};
  const title = meta.title || 'Podcast';
  openConfirmDialog({
    title: typeof t === 'function' ? t('confirm.title') : 'Remove from Library',
    message: typeof t === 'function' ? t('confirm.msg_title', { title }) : `Do you want to unsubscribe from "${title}"?`,
    actionLabel: typeof t === 'function' ? t('confirm.remove') : 'Remove',
    onConfirm: () => {
      removeFeed(url);
      state.feedToDelete = null;
    }
  });
}

function purgeOrphanedDownloads() {
  if (!state.feeds || !state.downloadedEpisodes) return;
  const activeFeedSet = new Set(state.feeds);
  const activeGuidSet = new Set(state.allEpisodes.map(e => e.guid));
  let changed = false;
  for (const [guid, dl] of Object.entries(state.downloadedEpisodes)) {
    const isFeedMissing = dl.feedUrl && !activeFeedSet.has(dl.feedUrl);
    const isGuidMissing = state.allEpisodes.length > 0 && !activeGuidSet.has(guid);
    const isAllFeedsGone = state.feeds.length === 0;
    if (isAllFeedsGone || isFeedMissing || (!dl.feedUrl && isGuidMissing)) {
      if ('caches' in window) {
        try {
          caches.open('anypod-audio-v1').then(cache => cache.delete(dl.audioUrl)).catch(() => {});
        } catch (e) {}
      }
      delete state.downloadedEpisodes[guid];
      changed = true;
    }
  }
  if (changed) {
    saveDownloadsToStorage();
  }
}

function removeFeed(url) {
  if (state.activeFeedDetailUrl === url) {
    state.activeFeedDetailUrl = null;
    if (elements.panelFeedDetail) elements.panelFeedDetail.classList.remove('active');
    const feedsTab = document.getElementById('tab-feeds');
    const feedsPanel = document.getElementById('panel-feeds');
    elements.tabs.forEach(t => t.classList.remove('active'));
    elements.panels.forEach(p => p.classList.remove('active'));
    if (feedsTab) feedsTab.classList.add('active');
    if (feedsPanel) feedsPanel.classList.add('active');
  }

  const epsToRemove = state.allEpisodes.filter(ep => ep.feedUrl === url);
  const guidsToRemove = new Set(epsToRemove.map(ep => ep.guid));
  let downloadsChanged = false;
  for (const [guid, dl] of Object.entries(state.downloadedEpisodes)) {
    if (guidsToRemove.has(guid) || dl.feedUrl === url) {
      if ('caches' in window) {
        try {
          caches.open('anypod-audio-v1').then(cache => cache.delete(dl.audioUrl)).catch(() => {});
        } catch (e) {}
      }
      delete state.downloadedEpisodes[guid];
      downloadsChanged = true;
    }
  }
  if (downloadsChanged) {
    saveDownloadsToStorage();
  }

  state.allEpisodes = state.allEpisodes.filter(ep => ep.feedUrl !== url);
  state.feeds = state.feeds.filter(f => f !== url);
  if (state.mutedFeeds) {
    state.mutedFeeds = state.mutedFeeds.filter(f => f !== url);
    saveMutedFeedsToStorage();
  }
  delete state.feedMetadata[url];
  saveFeedsToStorage();
  saveCacheToStorage();
  removeFeedFromD1(url);
  processAndSortEpisodes();
  if (state.feeds.length === 0) {
    navigateTo('discover');
  } else {
    renderTimeline();
    renderFeedsGrid();
  }
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 26 · OPML Import / Export
// ─────────────────────────────────────────────────────────────────────────

function importOpml(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    const xmlText = e.target.result;
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    if (doc.querySelector('parsererror')) {
      alert('Could not parse OPML file. Please check that it is valid XML.');
      return;
    }
    const outlines = doc.querySelectorAll('outline[xmlUrl], outline[xmlurl]');

    let addedCount = 0;
    const importedBatch = [];
    outlines.forEach(node => {
      const rawFeedUrl = node.getAttribute('xmlUrl') || node.getAttribute('xmlurl');
      const feedUrl = typeof sanitizeExternalUrl === 'function' ? sanitizeExternalUrl(rawFeedUrl) : rawFeedUrl;
      if (feedUrl && !state.feeds.includes(feedUrl)) {
        state.feeds.push(feedUrl);
        importedBatch.push({ feedUrl, title: node.getAttribute('text') || '' });
        addedCount++;
      }
    });

    if (addedCount > 0) {
      if (typeof saveFeedsBatchToD1 === 'function') {
        saveFeedsBatchToD1(importedBatch);
      } else if (typeof window !== 'undefined' && typeof window.saveFeedsBatchToD1 === 'function') {
        window.saveFeedsBatchToD1(importedBatch);
      }
      saveFeedsToStorage();
      refreshAllFeeds();
      alert(`Successfully imported ${addedCount} podcast feeds!`);
    } else {
      alert('No new podcast feeds found in this OPML file.');
    }
  };
  reader.readAsText(file);
}

function exportOpml() {
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head>\n    <title>Anypod Export</title>\n  </head>\n  <body>\n`;
  
  state.feeds.forEach(url => {
    const meta = state.feedMetadata[url] || {};
    const title = meta.title ? escapeHtml(meta.title) : 'Podcast';
    xml += `    <outline type="rss" text="${title}" title="${title}" xmlUrl="${escapeHtml(url)}"/>\n`;
  });

  xml += `  </body>\n</opml>`;

  const blob = new Blob([xml], { type: 'text/xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'anypod_subscriptions.opml';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

if (window.AnypodI18n && typeof window.AnypodI18n.onLanguageChange === 'function') {
  window.AnypodI18n.onLanguageChange(() => {
    updateSleepTimerUI();
  });
}

