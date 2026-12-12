'use strict';

// ─────────────────────────────────────────────────────────────────────────
// SECTION 7 · Auth & Session
// Two auth paths:
//   a) Magic link → ?session=TOKEN in URL → stored in localStorage.
//   b) Session cookie (set by /api/auth/send-link verify flow).
// getWebmailProvider — returns a deeplink to the user's inbox provider
//   so we can render an "Open Gmail / Outlook" button after sending a link.
// ─────────────────────────────────────────────────────────────────────────

function checkUrlSessionParam() {
  const urlParams = new URLSearchParams(window.location.search);
  const sessionParam = urlParams.get('session');
  if (sessionParam) {
    state.sessionToken = sessionParam;
    storage.setItem(STORAGE_KEYS.SESSION, sessionParam);
    storage.setItem('anypod_has_session', '1');
    urlParams.delete('session');
    const remainingSearch = urlParams.toString();
    const nextUrl = window.location.pathname + (remainingSearch ? `?${remainingSearch}` : '') + (window.location.hash || '');
    window.history.replaceState({}, document.title, nextUrl);
  } else {
    state.sessionToken = storage.getItem(STORAGE_KEYS.SESSION) || storage.getItem('podcast_pulse_session_token') || '';
  }
  state.userEmail = storage.getItem(STORAGE_KEYS.USER_EMAIL) || '';
}

function isUserListenerPro() {
  if (typeof state === 'undefined' || !state) return false;
  return Boolean(state.isListenerPro || state.listenerPlan === 'pro');
}

function applyBundledD1State(data) {
  if (!data) return;
  if (data.userEmail) {
    state.userEmail = data.userEmail;
    storage.setItem(STORAGE_KEYS.USER_EMAIL, data.userEmail);
  }
  if (typeof data.isListenerPro !== 'undefined') {
    state.isListenerPro = Boolean(data.isListenerPro);
    state.listenerPlan = data.listener_plan || 'free';
  } else if (isUserListenerPro()) {
    state.isListenerPro = true;
    state.listenerPlan = 'pro';
  }
  if (data.serverTime) {
    state._lastPositionSyncServerTime = data.serverTime;
  }
  state._lastPositionSyncTime = Date.now();
  if (data.positions && typeof data.positions === 'object') {
    const merged = { ...state.playbackPositions };
    for (const [guid, rPos] of Object.entries(data.positions)) {
      const lPos = merged[guid];
      if (!lPos || (rPos.lastListenedAt || 0) >= (lPos.lastListenedAt || 0)) {
        merged[guid] = rPos;
      }
    }
    state.playbackPositions = merged;
    savePositionsToStorage();
    renderContinueShelf();
    updateFilterBadges();
  }
  if (Array.isArray(data.favorites)) {
    const map = new Map();
    (state.favorites || []).forEach(f => map.set(f.guid, f));
    data.favorites.forEach(rf => {
      if (!map.has(rf.guid)) {
        map.set(rf.guid, rf);
      } else {
        map.set(rf.guid, { ...map.get(rf.guid), ...rf });
      }
    });
    state.favorites = Array.from(map.values()).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    state.favoriteGuids = new Set(state.favorites.map(f => f.guid).filter(Boolean));
    if (typeof saveFavoritesToStorage === 'function') saveFavoritesToStorage();
    if (typeof updateFavoritesCountUI === 'function') updateFavoritesCountUI();
  }
}

async function checkAuth() {
  setupSyncRecoveryListeners();
  if (state.sessionToken) {
    elements.authModal.classList.add('hidden');
    updateSyncStatusUI('syncing cloud library...', state.userEmail, true, 'syncing');
    syncFeedsWithD1();
    return;
  }

  // Skip calling /api/sync/feeds if no session token and no client session hint exists (prevents 401 Worker calls for guests)
  const rawCookies = typeof document !== 'undefined' ? (document.cookie || '') : '';
  const hasSessionHint = storage.getItem('anypod_has_session') === '1' || rawCookies.includes('anypod_session=') || rawCookies.includes('podcast_session=') || rawCookies.includes('sessionid=');
  if (!hasSessionHint) {
    elements.authModal.classList.add('hidden');
    updateSyncStatusUI('logged in as guest / local device storage', '', false);
    if (state.feeds.length > 0) {
      refreshAllFeeds();
    } else {
      renderTimeline();
    }
    return;
  }

  try {
    const res = await fetch('/api/sync/feeds?bundle=1', { credentials: 'include' });
    if (res.status === 401) {
      try { storage.removeItem('anypod_has_session'); } catch (_) {}
      elements.authModal.classList.add('hidden');
      updateSyncStatusUI('logged in as guest / local device storage', '', false);
      if (state.feeds.length > 0) {
        refreshAllFeeds();
      } else {
        renderTimeline();
      }
      return;
    }
    if (res.ok) {
      const data = await res.json();
      elements.authModal.classList.add('hidden');
      if (data.sessionToken) {
        state.sessionToken = data.sessionToken;
        try {
          storage.setItem(STORAGE_KEYS.SESSION, data.sessionToken);
          storage.setItem('anypod_has_session', '1');
        } catch (_) {}
      } else if (data.authenticated) {
        try {
          storage.setItem('anypod_has_session', '1');
        } catch (_) {}
      }
      state.userEmail = data.userEmail || '';
      try {
        if (state.userEmail) storage.setItem(STORAGE_KEYS.USER_EMAIL, state.userEmail);
      } catch (_) {}
      updateSyncStatusUI('authenticated via session cookie (cloud d1 synced)', state.userEmail, true);
      if (Array.isArray(data.feeds) && data.feeds.length > 0) {
        state.feeds = data.feeds.map(f => f.feed_url);
        saveFeedsToStorage();
      }
      applyBundledD1State(data);
      await refreshAllFeeds();
      return;
    } else {
      console.warn('Sync server responded with', res.status);
      elements.authModal.classList.add('hidden');
      updateSyncStatusUI('cloud sync temporarily unavailable — listening offline', state.userEmail, !!state.sessionToken, state.sessionToken ? 'degraded' : 'guest');
      if (!state.feeds || state.feeds.length === 0) {
        loadFeedsFromStorage();
      }
      loadCacheFromStorage();
      if (state.feeds.length > 0) {
        refreshAllFeeds();
      } else {
        renderTimeline();
      }
      return;
    }
  } catch (e) {
    console.warn('Auth check network error:', e);
    elements.authModal.classList.add('hidden');
    updateSyncStatusUI('cloud sync temporarily unavailable — listening offline', state.userEmail, !!state.sessionToken, state.sessionToken ? 'degraded' : 'guest');
    if (!state.feeds || state.feeds.length === 0) {
      loadFeedsFromStorage();
    }
    loadCacheFromStorage();
    if (state.feeds.length > 0) {
      refreshAllFeeds();
    } else {
      renderTimeline();
    }
    return;
  }

  elements.authModal.classList.add('hidden');
  updateSyncStatusUI('logged in as guest / local device storage', '', false);
  if (state.feeds.length > 0) {
    refreshAllFeeds();
  } else {
    renderTimeline();
  }
}

function updateSyncStatusUI(statusText, email = '', isConnected = false, syncState = null) {
  const resolvedState = syncState || (isConnected ? 'synced' : 'guest');
  state._syncState = resolvedState;

  if (elements.userSyncStatus) {
    elements.userSyncStatus.textContent = (statusText || '').toLowerCase();
  }
  if (elements.statusIndicator) {
    elements.statusIndicator.classList.remove('online', 'sync-warning', 'sync-error', 'syncing');
    if (resolvedState === 'synced') {
      elements.statusIndicator.classList.add('online');
    } else if (resolvedState === 'syncing') {
      elements.statusIndicator.classList.add('sync-warning', 'syncing');
    } else if (resolvedState === 'degraded') {
      elements.statusIndicator.classList.add('sync-warning');
    } else if (resolvedState === 'expired') {
      elements.statusIndicator.classList.add('sync-error');
    }
  }
  if (elements.userStatusPill) {
    elements.userStatusPill.title = statusText || 'Account & sync status';
  }
  if (elements.btnPillResync) {
    elements.btnPillResync.classList.remove('is-warning', 'is-error');
    if (resolvedState === 'guest') {
      elements.btnPillResync.classList.add('hidden');
    } else {
      elements.btnPillResync.classList.remove('hidden');
      elements.btnPillResync.disabled = resolvedState === 'syncing';
      if (resolvedState === 'expired') {
        elements.btnPillResync.textContent = 'sign in';
        elements.btnPillResync.classList.add('is-error');
        elements.btnPillResync.title = 'Session expired — tap to sign in again';
      } else if (resolvedState === 'degraded') {
        elements.btnPillResync.textContent = 're-sync';
        elements.btnPillResync.classList.add('is-warning');
        elements.btnPillResync.title = 'Cloud sync unavailable — tap to retry';
      } else if (resolvedState === 'syncing') {
        elements.btnPillResync.textContent = 'syncing…';
        elements.btnPillResync.title = 'Syncing with cloud…';
      } else {
        elements.btnPillResync.textContent = 'sync';
        elements.btnPillResync.title = 'Re-sync cloud library now';
      }
    }
  }
  if (elements.userEmailLabel) {
    const guestStr = typeof t === 'function' ? t('account.guest') : 'guest mode';
    const loggedInStr = typeof t === 'function' ? t('account.logged_in') : 'logged in';
    elements.userEmailLabel.textContent = (email || (isConnected ? loggedInStr : guestStr)).toLowerCase();
  }
  if (elements.btnAccountToggle) {
    elements.btnAccountToggle.textContent = isConnected
      ? (typeof t === 'function' ? t('account.sign_out') : 'sign out')
      : (typeof t === 'function' ? t('account.login') : 'log in');
  }
  const cardDelete = document.getElementById('card-delete-account');
  if (cardDelete) {
    cardDelete.style.display = isConnected ? 'block' : 'none';
  }
  if (typeof updateFavoritesCountUI === 'function') {
    updateFavoritesCountUI();
  }
}

function getWebmailProvider(email) {
  if (!email || !email.includes('@')) return null;
  const domain = email.split('@')[1].toLowerCase().trim();
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return { name: 'Gmail', url: 'https://mail.google.com/' };
  }
  if (['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.de'].includes(domain)) {
    return { name: 'Outlook', url: 'https://outlook.live.com/mail/' };
  }
  if (['yahoo.com', 'ymail.com', 'yahoo.de', 'yahoo.fr', 'yahoo.co.uk'].includes(domain)) {
    return { name: 'Yahoo Mail', url: 'https://mail.yahoo.com/' };
  }
  if (['icloud.com', 'me.com', 'mac.com'].includes(domain)) {
    return { name: 'iCloud Mail', url: 'https://www.icloud.com/mail/' };
  }
  if (domain === 'proton.me' || domain === 'protonmail.com') {
    return { name: 'Proton Mail', url: 'https://mail.proton.me/' };
  }
  if (domain.startsWith('gmx.')) {
    return { name: 'GMX', url: 'https://www.gmx.net/' };
  }
  if (domain === 'web.de') {
    return { name: 'WEB.DE', url: 'https://web.de/' };
  }
  if (domain === 't-online.de') {
    return { name: 'Telekom Mail', url: 'https://email.t-online.de/' };
  }
  if (domain === 'posteo.de' || domain === 'posteo.net' || domain === 'posteo.org') {
    return { name: 'Posteo', url: 'https://posteo.de/' };
  }
  if (domain === 'mailbox.org') {
    return { name: 'mailbox.org', url: 'https://mailbox.org/' };
  }
  if (domain === 'freenet.de') {
    return { name: 'freenet Mail', url: 'https://email.freenet.de/' };
  }
  if (domain === 'zoho.com' || domain === 'zoho.eu') {
    return { name: 'Zoho Mail', url: 'https://mail.zoho.com/' };
  }
  if (domain === 'fastmail.com' || domain === 'fastmail.fm') {
    return { name: 'Fastmail', url: 'https://app.fastmail.com/' };
  }
  if (domain === 'ionos.de' || domain === 'ionos.com' || domain === 'online.de') {
    return { name: 'IONOS Webmail', url: 'https://mail.ionos.de/' };
  }
  return { name: domain, url: `https://${domain}` };
}

async function submitMagicAuth() {
  const email = elements.magicEmailInput.value.trim();
  if (!email || !email.includes('@')) return;

  elements.magicStatusMsg.style.display = 'block';
  elements.magicStatusMsg.style.color = '#a5b4fc';
  elements.magicStatusMsg.textContent = 'Sending sign-in link...';

  try {
    const res = await fetch('/api/auth/send-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, origin: window.location.origin })
    });

    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      data = { error: `Server error (${res.status}). Please try again in a moment.` };
    }
    if (!res.ok || data.error) throw new Error(data.error || 'Failed to send link');

    const provider = getWebmailProvider(email);
    let content = '<div style="margin-top: 6px; line-height: 1.45;">';
    content += '<div style="color: #cbd5e1;">Sign-in link sent! Check your email inbox (and spam folder) to complete sign in.</div>';

    const safeVerifyUrl = data.verifyUrl ? sanitizeExternalUrl(data.verifyUrl, true) : '';
    if (safeVerifyUrl) {
      content += `<div style="margin-top: 10px;"><span style="color:#22c55e; font-weight: 600;">${escapeHtml(data.sandboxNotice || data.devNotice || 'Direct Login:')}</span> <a href="${escapeHtml(safeVerifyUrl)}" style="color:#60a5fa; text-decoration:underline; font-weight: 500;">Click here to sign in instantly</a></div>`;
    }

    const safeProviderUrl = provider ? sanitizeExternalUrl(provider.url) : '';
    if (provider && safeProviderUrl) {
      content += `<div style="margin-top: 12px;">
        <a href="${escapeHtml(safeProviderUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary" style="display: flex; align-items: center; justify-content: center; gap: 8px; text-decoration: none; padding: 9px 16px; font-size: 0.9rem; border-radius: 8px; font-weight: 600;">
          <span>Open ${escapeHtml(provider.name)}</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
        </a>
      </div>`;
    }
    content += '</div>';
    elements.magicStatusMsg.innerHTML = content;
  } catch (e) {
    elements.magicStatusMsg.style.color = '#ef4444';
    elements.magicStatusMsg.textContent = `Error: ${e.message}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 8 · Cloud Sync (Cloudflare D1)
// API endpoints: /api/sync/feeds (GET/POST/DELETE), /api/sync/position
// Auth header: X-Session-Token (magic link) or session cookie.
// syncFeedsWithD1 — pulls remote feeds + positions on login/startup.
// ─────────────────────────────────────────────────────────────────────────

let _syncRecoveryListenersAttached = false;

function setupSyncRecoveryListeners() {
  if (_syncRecoveryListenersAttached || typeof window === 'undefined') return;
  _syncRecoveryListenersAttached = true;

  const tryAutoRecoverSync = () => {
    const hasSession = Boolean(state.sessionToken || storage.getItem('anypod_has_session') === '1');
    if (!hasSession || state._syncInFlight) return;
    const isDegraded = state._syncState === 'degraded';
    const isStale = !state._lastCloudSyncAt || (Date.now() - state._lastCloudSyncAt > 5 * 60 * 1000);
    if (isDegraded || isStale) {
      syncFeedsWithD1({ silent: true });
    }
  };

  window.addEventListener('online', tryAutoRecoverSync);
  window.addEventListener('pagehide', () => {
    flushPendingPositionUpdates();
  });
}

async function handleQuickResync() {
  if (state._syncState === 'expired') {
    if (elements.magicEmailInput && state.userEmail) {
      elements.magicEmailInput.value = state.userEmail;
    }
    if (elements.authModal) elements.authModal.classList.remove('hidden');
    if (elements.userStatusPill) elements.userStatusPill.classList.remove('is-expanded');
    return;
  }
  const ok = await syncFeedsWithD1({ silent: true });
  if (typeof showToast === 'function') {
    if (ok) {
      showToast(typeof t === 'function' ? t('toast.cloud_restored') : 'Cloud sync restored');
    } else if (state._syncState === 'expired') {
      showToast(typeof t === 'function' ? t('toast.session_expired') : 'Session expired — please sign in again');
    } else {
      showToast(typeof t === 'function' ? t('toast.cloud_offline') : 'Still unable to reach cloud sync — listening offline');
    }
  }
}

async function syncFeedsWithD1(options = {}) {
  if (state._syncInFlight) return false;
  state._syncInFlight = true;
  const silent = Boolean(options && options.silent);
  if (!silent) {
    showStatus('syncing feeds & playback state with cloud d1...');
  }
  updateSyncStatusUI('syncing cloud library...', state.userEmail, true, 'syncing');

  const fallbackOfflineRender = () => {
    if (!state.feeds || state.feeds.length === 0) {
      loadFeedsFromStorage();
    }
    loadCacheFromStorage();
    if (state.feeds && state.feeds.length > 0) {
      refreshAllFeeds();
    } else {
      renderTimeline();
    }
  };

  try {
    const headers = {};
    if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;

    const res = await fetch('/api/sync/feeds?bundle=1', { headers, credentials: 'include' });

    if (res.status === 401) {
      console.warn('D1 sync returned 401. Session expired; preserving offline library.');
      updateSyncStatusUI('session expired — sign in again to re-sync', state.userEmail, !!state.sessionToken, state.sessionToken ? 'expired' : 'guest');
      fallbackOfflineRender();
      return false;
    }

    if (!res.ok) {
      console.warn('D1 sync HTTP error:', res.status);
      updateSyncStatusUI('cloud sync temporarily unavailable — listening offline', state.userEmail, true, 'degraded');
      fallbackOfflineRender();
      return false;
    }

    const data = await res.json();
    if (data.sessionToken && !state.sessionToken) {
      state.sessionToken = data.sessionToken;
      try {
        storage.setItem(STORAGE_KEYS.SESSION, data.sessionToken);
        storage.setItem('anypod_has_session', '1');
      } catch (_) {}
    } else if (data.authenticated) {
      try {
        storage.setItem('anypod_has_session', '1');
      } catch (_) {}
    }
    if (data.userEmail) {
      state.userEmail = data.userEmail;
      try {
        storage.setItem(STORAGE_KEYS.USER_EMAIL, data.userEmail);
      } catch (_) {}
    }
    state._lastCloudSyncAt = Date.now();
    updateSyncStatusUI('cloud d1 synced', state.userEmail, true, 'synced');

    const remoteFeeds = Array.isArray(data.feeds) ? data.feeds : [];
    if (remoteFeeds.length > 0 || !state.feeds || state.feeds.length === 0) {
      const migrations = (typeof CANONICAL_FEED_MIGRATIONS !== 'undefined') ? CANONICAL_FEED_MIGRATIONS : {};
      state.feeds = [...new Set(remoteFeeds.map(f => migrations[f.feed_url] || f.feed_url))];
      saveFeedsToStorage();
    }

    applyBundledD1State(data);
    await refreshAllFeeds();
    return true;

  } catch (err) {
    console.warn('D1 sync warning:', err);
    updateSyncStatusUI('cloud sync temporarily unavailable — listening offline', state.userEmail, true, 'degraded');
    fallbackOfflineRender();
    return false;
  } finally {
    state._syncInFlight = false;
    if (!silent) hideStatus();
  }
}

async function saveFeedToD1(feedUrl, title = '', artwork = '') {
  if (!state.sessionToken && storage.getItem('anypod_has_session') !== '1') return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;
    await fetch('/api/sync/feeds', {
      method: 'POST',
      headers,
      credentials: 'include',
      body: JSON.stringify({ feedUrl, title, artwork })
    });
  } catch (e) {}
}

async function saveFeedsBatchToD1(feedsArray) {
  if (!state.sessionToken && storage.getItem('anypod_has_session') !== '1') return;
  if (!Array.isArray(feedsArray) || feedsArray.length === 0) return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;
    await fetch('/api/sync/feeds', {
      method: 'POST',
      headers,
      credentials: 'include',
      body: JSON.stringify({ feeds: feedsArray })
    });
  } catch (e) {}
}
if (typeof window !== 'undefined') {
  window.saveFeedsBatchToD1 = saveFeedsBatchToD1;
}

async function removeFeedFromD1(feedUrl) {
  if (!state.sessionToken && storage.getItem('anypod_has_session') !== '1') return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;
    await fetch('/api/sync/feeds', {
      method: 'DELETE',
      headers,
      credentials: 'include',
      body: JSON.stringify({ feedUrl })
    });
  } catch (e) {}
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 9 · Playback Position Sync
// state.playbackPositions: { [guid]: { position, completed, lastListenedAt } }
// Saved locally every 8 s and immediately on pause/skip/completion.
// Also synced to/from Cloudflare D1 via /api/sync/position.
// ─────────────────────────────────────────────────────────────────────────

function savePositionsToStorage() {
  try {
    storage.setItem(STORAGE_KEYS.POSITIONS, JSON.stringify(state.playbackPositions));
    if (state.currentEpisode) {
      storage.setItem(STORAGE_KEYS.LAST_EPISODE, JSON.stringify(state.currentEpisode));
    }
    if (typeof window.AnypodShared?.notifyStorageUpdated === 'function') {
      window.AnypodShared.notifyStorageUpdated(STORAGE_KEYS.POSITIONS);
    }
  } catch (e) {}
}

function loadPositionsFromStorage() {
  try {
    const saved = storage.getItem(STORAGE_KEYS.POSITIONS);
    if (saved) {
      state.playbackPositions = JSON.parse(saved);
    }
  } catch (e) {}
}

function restoreLastActiveEpisode() {
  try {
    const raw = storage.getItem(STORAGE_KEYS.LAST_EPISODE);
    if (!raw) return;
    const lastEp = JSON.parse(raw);
    if (!lastEp || !lastEp.guid) return;

    state.currentEpisode = lastEp;
    state.playbackStatus = 'paused';
    
    if (elements.playerTitle) elements.playerTitle.textContent = lastEp.title || '';
    if (elements.playerPodcast) elements.playerPodcast.textContent = lastEp.podcastTitle || '';
    if (elements.playerArtwork) {
      elements.playerArtwork.src = lastEp.artwork || FALLBACK_ARTWORK;
    }
    if (elements.miniTitle) elements.miniTitle.textContent = lastEp.title || '';
    if (elements.miniPodcast) elements.miniPodcast.textContent = lastEp.podcastTitle || '';
    if (elements.miniArtwork) {
      elements.miniArtwork.src = lastEp.artwork || FALLBACK_ARTWORK;
    }

    if (elements.playerBar) {
      elements.playerBar.classList.add('active-episode');
    }
    document.body.classList.add('has-active-episode');

    const savedPos = state.playbackPositions[lastEp.guid];
    const curSec = (savedPos && savedPos.position) ? savedPos.position : 0;
    let durSec = 0;
    if (lastEp.duration && typeof parseDurationSeconds === 'function') {
      durSec = parseDurationSeconds(lastEp.duration);
    }
    if (elements.currentTimeLabel) elements.currentTimeLabel.textContent = formatTime(curSec);
    if (elements.totalDurationLabel && durSec > 0) elements.totalDurationLabel.textContent = formatTime(durSec);

    // Pre-load stream metadata or set YouTube engine without downloading full audio on boot
    const isYt = Boolean(
      lastEp.isYouTube ||
      lastEp.videoId ||
      lastEp.playlistId ||
      (typeof lastEp.audioUrl === 'string' && (lastEp.audioUrl.includes('youtube.com') || lastEp.audioUrl.includes('youtu.be')))
    );
    if (isYt) {
      lastEp.isYouTube = true;
      state.activeEngine = 'youtube';
      if (elements.audio) {
        elements.audio.removeAttribute('src');
      }
    } else if (lastEp.audioUrl && elements.audio) {
      state.activeEngine = 'audio';
      let streamUrl = lastEp.audioUrl;
      const isDownloaded = !!(state.downloadedEpisodes && state.downloadedEpisodes[lastEp.guid]);
      const isVoiceBoostActive = Boolean(state.voiceBoost && state.experimentalSettings && state.experimentalSettings.enableVoiceBoost);

      if (isDownloaded) {
        streamUrl = `${streamUrl}${streamUrl.includes('?') ? '&' : '?'}offline=1`;
        elements.audio.crossOrigin = 'anonymous';
      } else if (isVoiceBoostActive || (window.location.protocol === 'https:' && streamUrl.startsWith('http://'))) {
        streamUrl = `/api/audio-proxy?url=${encodeURIComponent(streamUrl)}`;
        elements.audio.crossOrigin = 'anonymous';
      } else {
        elements.audio.removeAttribute('crossorigin');
      }
      state.pendingStartTime = curSec > 0 ? curSec : null;
      elements.audio.preload = 'metadata';
      elements.audio.src = streamUrl;
      elements.audio.playbackRate = state.playbackSpeed || 1.0;
    }

    const savedCollapsed = storage.getItem('anypod_player_collapsed');
    const shouldCollapse = savedCollapsed === 'true';
    setPlayerCollapsed(shouldCollapse, false);
    syncMediaSession(lastEp);
    syncPlaybackButtons();
    updatePlayerFavButton();

    // Render waveform
    state.episodeTimeline.guid = lastEp.guid;
    state.episodeTimeline.duration = durSec || 1800;
    state.episodeTimeline.progressPct = (durSec > 0 && curSec > 0) ? (curSec / durSec) : 0;
    setTimeout(() => {
      initOrLoadEpisodeTimeline(lastEp, durSec || 1800);
      renderWaveformChart();
    }, 50);
    setTimeout(() => {
      renderWaveformChart();
    }, 250);
  } catch (_) {}
}

async function loadPlaybackPositionsFromD1(options = {}) {
  try {
    const isDelta = Boolean(options && options.delta);
    const headers = {};
    if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;

    let url = '/api/sync/position';
    if (isDelta && state._lastPositionSyncServerTime) {
      url += `?since=${encodeURIComponent(state._lastPositionSyncServerTime)}`;
    }

    const res = await fetch(url, { headers, credentials: 'include' });
    if (res.ok) {
      const data = await res.json();
      if (data.serverTime) {
        state._lastPositionSyncServerTime = data.serverTime;
      }
      state._lastPositionSyncTime = Date.now();

      const remotePositions = data.positions || {};
      const changedGuids = [];
      const merged = { ...state.playbackPositions };

      for (const [guid, rPos] of Object.entries(remotePositions)) {
        const lPos = merged[guid];
        const isCompletedDiff = !lPos || Boolean(lPos.completed) !== Boolean(rPos.completed);
        const isPosDiff = !lPos || Math.abs((lPos.position || 0) - (rPos.position || 0)) >= 3;
        if (!lPos || (rPos.lastListenedAt || 0) >= (lPos.lastListenedAt || 0)) {
          merged[guid] = rPos;
          if (isCompletedDiff || isPosDiff) {
            changedGuids.push(guid);
          }
        }
      }

      state.playbackPositions = merged;
      savePositionsToStorage();

      if (changedGuids.length > 0) {
        changedGuids.forEach(guid => {
          const pos = state.playbackPositions[guid];
          const isCompleted = pos && (pos.completed === 1 || pos.completed === true);
          try {
            const escapedGuid = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(guid) : guid.replace(/["\\]/g, '\\$&');
            const cards = document.querySelectorAll(`.episode-card[data-guid="${escapedGuid}"]`);
            cards.forEach(card => {
              const isColCard = card.dataset.variant === 'favorites' || card.dataset.variant === 'downloads';
              card.classList.toggle('is-played', Boolean(isCompleted && !isColCard));
              const checkBtn = card.querySelector('.btn-mark-played');
              if (checkBtn) {
                checkBtn.classList.toggle('is-completed', isCompleted);
                checkBtn.innerHTML = isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK;
                checkBtn.title = isCompleted ? 'Mark as Unplayed' : 'Mark as Played';
              }
              if (typeof updateCardPlaybackProgress === 'function') {
                updateCardPlaybackProgress(guid, pos?.position || 0);
              }
            });
          } catch (_) {}
        });

        renderContinueShelf();
        updateFilterBadges();

        const hasCompletionChange = changedGuids.some(g => {
          const p = state.playbackPositions[g];
          return p && (p.completed === 1 || p.completed === true);
        });
        if (hasCompletionChange && (state.filterMode === 'unplayed' || state.filterMode === 'played' || state.filterMode === 'continue')) {
          if (typeof processAndSortEpisodes === 'function') processAndSortEpisodes();
          if (typeof renderTimeline === 'function') renderTimeline(true);
        }
      }
    }
  } catch (e) {}
  renderContinueShelf();
  updateFilterBadges();
}

let _lastCloudSyncTime = 0;
let _lastSyncedGuid = null;
let _lastSyncedPos = -1;
let _lastSyncedCompleted = null;
const _pendingPositionUpdates = new Map();
let _positionBatchTimer = null;

async function flushPendingPositionUpdates() {
  if (_positionBatchTimer) {
    clearTimeout(_positionBatchTimer);
    _positionBatchTimer = null;
  }
  const hasSession = Boolean(state.sessionToken || storage.getItem('anypod_has_session') === '1');
  if (_pendingPositionUpdates.size === 0 || !hasSession) return;

  const updates = Array.from(_pendingPositionUpdates.values());
  _pendingPositionUpdates.clear();
  _lastCloudSyncTime = Date.now();

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.sessionToken) headers['X-Session-Token'] = state.sessionToken;
    const payload = updates.length === 1
      ? updates[0]
      : { updates };
    await fetch('/api/sync/position', {
      method: 'POST',
      headers,
      credentials: 'include',
      keepalive: true,
      body: JSON.stringify(payload)
    });
  } catch (_) {}
}

async function savePlaybackPositionToD1(episodeGuid, positionSeconds, completed = false, immediate = false) {
  if (!episodeGuid) return;

  // 1. Instant local storage update (instant crash-proofing, zero network)
  state.playbackPositions[episodeGuid] = {
    position: positionSeconds,
    completed: completed ? 1 : 0,
    lastListenedAt: Math.floor(Date.now() / 1000)
  };
  savePositionsToStorage();

  // 2. Only update UI DOM when screen is visible (without re-rendering DOM tree every 8s)
  if (!document.hidden) {
    if (completed) {
      renderContinueShelf();
      updateFilterBadges();
    } else if (typeof updateCardPlaybackProgress === 'function') {
      updateCardPlaybackProgress(episodeGuid, positionSeconds);
    }
  }

  const hasSession = Boolean(state.sessionToken || storage.getItem('anypod_has_session') === '1');
  if (!hasSession) return;

  // 3. Throttle & coalesce remote HTTP sync:
  // - Skip redundant network writes if same episode, completion unchanged, and position changed < 5s
  // - Coalesce rapid updates (e.g. marking multiple episodes played or scrubbing) into a single batched POST
  const now = Date.now();
  const posDiff = Math.abs(positionSeconds - _lastSyncedPos);
  const isDifferentEpisode = _lastSyncedGuid !== episodeGuid;
  const isCompletionChanged = _lastSyncedCompleted !== Boolean(completed);

  if (!completed && !isCompletionChanged) {
    if (immediate) {
      if (!isDifferentEpisode && posDiff < 5) {
        return; // No meaningful progress since last sync
      }
    } else if (now - _lastCloudSyncTime < 600000) {
      return; // Periodic interval hasn't reached 10 minutes (600s) — local storage already saved above!
    }
  }

  _lastSyncedGuid = episodeGuid;
  _lastSyncedPos = completed ? -1 : positionSeconds;
  _lastSyncedCompleted = Boolean(completed);

  _pendingPositionUpdates.set(episodeGuid, { episodeGuid, positionSeconds, completed: Boolean(completed) });

  // Flush immediately if tab is hidden / unloading; otherwise coalesce within a 1.5s window
  if (typeof document !== 'undefined' && document.hidden) {
    await flushPendingPositionUpdates();
  } else {
    if (_positionBatchTimer) clearTimeout(_positionBatchTimer);
    _positionBatchTimer = setTimeout(() => {
      flushPendingPositionUpdates();
    }, 1500);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 10 · Feed Storage & Cache
// state.feeds — ordered array of RSS feed URLs (strings).
// state.feedMetadata — { [feedUrl]: { title, artwork, episodesCount, … } }
// state.allEpisodes — flat array of all episodes across all feeds.
// Cache is capped at 2000 episodes to avoid localStorage quota issues.
// ─────────────────────────────────────────────────────────────────────────

function loadFeedsFromStorage() {
  try {
    const saved = storage.getItem(STORAGE_KEYS.FEEDS) || storage.getItem('podcast_pulse_feeds');
    let loaded = saved ? JSON.parse(saved) : [];
    if (Array.isArray(loaded)) {
      let migrated = false;
      const migrations = (typeof CANONICAL_FEED_MIGRATIONS !== 'undefined') ? CANONICAL_FEED_MIGRATIONS : {};
      loaded = loaded.map(url => {
        if (migrations[url]) {
          migrated = true;
          return migrations[url];
        }
        return url;
      });
      // Deduplicate
      loaded = [...new Set(loaded)];
      state.feeds = loaded;
      if (migrated) {
        saveFeedsToStorage();
      }
    } else {
      state.feeds = [];
    }
    updateFeedCountUI();
  } catch (e) {
    state.feeds = [];
  }
  loadMutedFeedsFromStorage();
}

function loadMutedFeedsFromStorage() {
  try {
    const saved = storage.getItem(STORAGE_KEYS.MUTED_FEEDS);
    state.mutedFeeds = saved ? JSON.parse(saved) : [];
    if (!Array.isArray(state.mutedFeeds)) state.mutedFeeds = [];
  } catch (e) {
    state.mutedFeeds = [];
  }
}

function saveMutedFeedsToStorage() {
  try {
    storage.setItem(STORAGE_KEYS.MUTED_FEEDS, JSON.stringify(state.mutedFeeds));
  } catch (e) {}
}

function isFeedMuted(url) {
  return Array.isArray(state.mutedFeeds) && state.mutedFeeds.includes(url);
}

function toggleMuteFeed(url) {
  if (!url) return;
  if (isFeedMuted(url)) {
    state.mutedFeeds = state.mutedFeeds.filter(u => u !== url);
  } else {
    if (!state.mutedFeeds.includes(url)) {
      state.mutedFeeds.push(url);
    }
  }
  saveMutedFeedsToStorage();
  processAndSortEpisodes();
  renderTimeline();
  renderFeedsGrid();
  if (state.activeFeedDetailUrl === url) {
    renderFeedDetail(url);
  }
}

function saveFeedsToStorage() {
  try {
    storage.setItem(STORAGE_KEYS.FEEDS, JSON.stringify(state.feeds));
    updateFeedCountUI();
  } catch (e) {}
}

function updateFeedCountUI() {
  updateDockVisibility();
}

function updateDockVisibility() {
  if (!elements.bottomActionDock) return;
  const isTimelineActive = elements.tabTimeline && elements.tabTimeline.classList.contains('active');
  const isDetailActive = !!state.activeFeedDetailUrl;
  const hasEpisodes = state.allEpisodes && state.allEpisodes.length > 0;

  // Mount the filter/sort bar inline in the active list's toolbar (never floating over cards).
  const slot = document.getElementById(isDetailActive ? 'feed-detail-toolbar' : 'timeline-toolbar');
  if (slot && elements.bottomActionDock.parentElement !== slot) {
    slot.appendChild(elements.bottomActionDock);
  }

  if ((isTimelineActive || isDetailActive) && hasEpisodes) {
    elements.bottomActionDock.classList.remove('dock-hidden');
  } else {
    elements.bottomActionDock.classList.add('dock-hidden');
  }
}

// IndexedDB Persistent Store for large libraries (1,000+ items without 5MB quota limits)
const idbStore = window.AnypodShared.idbStore;

function healCachedEpisodesList(episodes) {
  if (!Array.isArray(episodes)) return episodes;
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (!ep || typeof ep !== 'object') continue;
    if (typeof resolvePlayableAudioUrl === 'function') {
      resolvePlayableAudioUrl(ep);
    }
    if (ep.artwork && ep.artwork.includes('&') && typeof decodeXmlEntities === 'function') {
      ep.artwork = decodeXmlEntities(ep.artwork);
    }
  }
  return episodes;
}

function loadCacheFromStorage() {
  try {
    const cachedEps = storage.getItem(STORAGE_KEYS.CACHED_EPISODES);
    const cachedMeta = storage.getItem(STORAGE_KEYS.CACHED_METADATA);
    if (cachedEps) {
      state.allEpisodes = healCachedEpisodesList(JSON.parse(cachedEps));
    }
    if (cachedMeta) {
      state.feedMetadata = JSON.parse(cachedMeta);
    }
    if (state.allEpisodes && state.allEpisodes.length > 0) {
      processAndSortEpisodes();
      renderTimeline(false);
      renderContinueShelf();
      renderFeedsGrid();
    }
  } catch (e) {}

  idbStore.get(STORAGE_KEYS.CACHED_EPISODES).then(idbEps => {
    if (Array.isArray(idbEps) && idbEps.length > 0) {
      const currentCount = state.allEpisodes ? state.allEpisodes.length : 0;
      if (idbEps.length >= currentCount) {
        state.allEpisodes = healCachedEpisodesList(idbEps);
        processAndSortEpisodes();
        renderTimeline(true);
        renderContinueShelf();
        renderFeedsGrid();
        if (state.activeFeedDetailUrl && typeof renderFeedDetail === 'function') {
          renderFeedDetail(state.activeFeedDetailUrl);
        }
      }
    }
  }).catch(() => {});

  idbStore.get(STORAGE_KEYS.CACHED_METADATA).then(idbMeta => {
    if (idbMeta && typeof idbMeta === 'object') {
      state.feedMetadata = { ...idbMeta, ...state.feedMetadata };
    }
  }).catch(() => {});
}

function saveCacheToStorage() {
  if (!state.allEpisodes || state.allEpisodes.length === 0) return;

  // 1. Save full, unbounded episodes & metadata to IndexedDB (safe from 5MB quota)
  idbStore.set(STORAGE_KEYS.CACHED_EPISODES, state.allEpisodes).catch(() => {});
  if (state.feedMetadata) {
    idbStore.set(STORAGE_KEYS.CACHED_METADATA, state.feedMetadata).catch(() => {});
  }

  // 2. Save lean/compact slice to localStorage for synchronous 0ms startup
  try {
    const leanEps = state.allEpisodes.slice(0, 1500).map(ep => ({
      guid: ep.guid,
      videoId: ep.videoId,
      title: ep.title,
      podcastTitle: ep.podcastTitle,
      artwork: ep.artwork,
      audioUrl: ep.audioUrl,
      duration: ep.duration,
      pubDate: ep.pubDate,
      timestamp: ep.timestamp,
      isYouTube: ep.isYouTube,
      feedUrl: ep.feedUrl,
      description: (ep.description || '').slice(0, 200)
    }));
    storage.setItem(STORAGE_KEYS.CACHED_EPISODES, JSON.stringify(leanEps));
    if (state.feedMetadata) {
      storage.setItem(STORAGE_KEYS.CACHED_METADATA, JSON.stringify(state.feedMetadata));
    }
  } catch (e) {
    // If localStorage is full, IndexedDB already holds the complete dataset
  }
}

