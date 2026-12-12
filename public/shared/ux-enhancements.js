/**
 * Anypod UX Enhancements:
 * - Activity Drawer & Pill wiring
 * - EN/DE Language Switcher
 * - Contextual Bubble-Help Popover ([data-help])
 * - Dismissible View Info Panels ("Infotafeln")
 * - Shared Episode Preview Modal (#shared-episode-modal)
 */
(function (global) {
  'use strict';

  const DISMISSED_TIPS_KEY = 'anypod_dismissed_tips';

  function _t(key, vars, fallback) {
    if (typeof global.t === 'function') return global.t(key, vars);
    return fallback || key;
  }

  function _getDismissedTips() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(DISMISSED_TIPS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? new Set(parsed) : new Set();
    } catch (_) {
      return new Set();
    }
  }

  function _saveDismissedTips(set) {
    try {
      global.localStorage && global.localStorage.setItem(DISMISSED_TIPS_KEY, JSON.stringify([...set]));
    } catch (_) {}
  }

  // ── 1. Activity Drawer Wiring ──────────────────────────────────────────
  function initActivityDrawer() {
    const doc = global.document;
    const pill = doc.getElementById('activity-pill');
    const drawer = doc.getElementById('activity-drawer');
    const closeBtn = doc.getElementById('btn-close-activity');
    const clearBtn = doc.getElementById('btn-clear-activity-log');

    if (pill && drawer) {
      pill.addEventListener('click', () => {
        drawer.classList.remove('hidden');
        if (global.activityTracker) global.activityTracker.renderDrawerContent();
      });
    }
    if (closeBtn && drawer) {
      closeBtn.addEventListener('click', () => drawer.classList.add('hidden'));
    }
    if (drawer) {
      drawer.addEventListener('click', (e) => {
        if (e.target === drawer) drawer.classList.add('hidden');
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        if (global.activityTracker) global.activityTracker.clearLog();
      });
    }
  }

  const _popoverClosers = new Set();
  function registerPopoverCloser(menuEl, closeFn) {
    if (!menuEl || typeof closeFn !== 'function') return;
    _popoverClosers.add({ menuEl, closeFn });
  }
  function closeAllPopovers(exceptEl = null) {
    for (const entry of _popoverClosers) {
      if (entry.menuEl !== exceptEl) {
        try { entry.closeFn(); } catch (_) {}
      }
    }
    if (typeof global.closeAllCardMoreMenus === 'function') {
      global.closeAllCardMoreMenus(exceptEl);
    }
  }
  global.AnypodPopovers = {
    register: registerPopoverCloser,
    closeAll: closeAllPopovers
  };

  function initLanguageSwitcher() {
    const doc = global.document;
    const pill = doc.getElementById('btn-lang-pill');
    const menu = doc.getElementById('lang-picker-menu');
    const wrap = doc.getElementById('lang-picker-wrap');
    const selectEl = doc.getElementById('settings-lang-select');
    if (!pill || !global.AnypodI18n) return;

    const closeMenu = () => {
      if (!menu) return;
      menu.classList.add('hidden');
      pill.setAttribute('aria-expanded', 'false');
    };
    if (menu) {
      registerPopoverCloser(menu, closeMenu);
    }

    const langs = global.AnypodI18n.SUPPORTED_LANGS || ['en', 'de'];
    const labels = global.AnypodI18n.LANG_LABELS || { en: 'English', de: 'Deutsch' };

    const syncControls = () => {
      const lang = global.AnypodI18n.getLanguage();
      pill.textContent = lang.toUpperCase();
      if (selectEl) selectEl.value = lang;
      if (menu) {
        menu.querySelectorAll('.lang-picker-item').forEach(item => {
          const isCurrent = item.dataset.lang === lang;
          item.classList.toggle('is-active', isCurrent);
          const check = item.querySelector('.lang-picker-check');
          if (check) check.textContent = isCurrent ? '✓' : '';
        });
      }
    };

    const applyLangSelection = async (code) => {
      if (code === global.AnypodI18n.getLanguage()) return;
      await global.AnypodI18n.setLanguage(code);
      syncControls();
      renderInfoPanels();
      if (typeof global.showToast === 'function') {
        global.showToast(_t('toast.lang_changed'));
      }
    };

    if (menu) {
      menu.innerHTML = langs.map(code => `
        <button type="button" class="lang-picker-item" role="menuitem" data-lang="${code}">
          <span>${labels[code] || code.toUpperCase()}</span>
          <span class="lang-picker-code">${code.toUpperCase()} <span class="lang-picker-check"></span></span>
        </button>
      `).join('');
      menu.querySelectorAll('.lang-picker-item').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          applyLangSelection(btn.dataset.lang);
          menu.classList.add('hidden');
          pill.setAttribute('aria-expanded', 'false');
        });
      });
    }

    if (selectEl) {
      selectEl.innerHTML = langs.map(code => `<option value="${code}">${labels[code] || code.toUpperCase()}</option>`).join('');
      selectEl.addEventListener('change', () => applyLangSelection(selectEl.value));
    }

    syncControls();

    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!menu) return;
      const isHidden = menu.classList.contains('hidden');
      if (isHidden) {
        closeAllPopovers(menu);
      }
      menu.classList.toggle('hidden', !isHidden);
      pill.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
    });

    doc.addEventListener('click', (e) => {
      if (menu && !menu.classList.contains('hidden') && wrap && !wrap.contains(e.target)) {
        menu.classList.add('hidden');
        pill.setAttribute('aria-expanded', 'false');
      }
    });

    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menu && !menu.classList.contains('hidden')) {
        menu.classList.add('hidden');
        pill.setAttribute('aria-expanded', 'false');
      }
    });

    global.AnypodI18n.onLanguageChange(() => {
      syncControls();
      renderInfoPanels();
      if (typeof global.renderTimeline === 'function') global.renderTimeline(true);
      if (typeof global.renderFeedsGrid === 'function') global.renderFeedsGrid();
      if (typeof global.renderContinueShelf === 'function') global.renderContinueShelf();
      if (typeof global.renderDiscover === 'function') global.renderDiscover(true);
      if (typeof global.updateAuthUI === 'function') global.updateAuthUI();
      if (typeof global.updateShuffleButtonUI === 'function') global.updateShuffleButtonUI();
      if (typeof global.updateFavoritesCountUI === 'function') global.updateFavoritesCountUI();
      if (typeof global.updateDownloadedCountUI === 'function') global.updateDownloadedCountUI();
      const searchInput = doc.getElementById('search-input');
      if (searchInput && global.state) {
        const tabPlaceholderKeys = {
          feeds: 'search.feeds_placeholder',
          timeline: 'search.loaded_episodes',
          favorites: 'fav.search_placeholder',
          downloads: 'search.downloaded_episodes',
          discover: 'search.directory_placeholder',
          settings: 'search.episodes'
        };
        const pKey = tabPlaceholderKeys[global.state.currentTab];
        if (pKey) searchInput.placeholder = _t(pKey);
      }
    });

    const btnResetTips = doc.getElementById('btn-reset-help-tips');
    if (btnResetTips) btnResetTips.addEventListener('click', () => resetAllHelpTips());
  }

  // ── 3. Contextual Bubble-Help Popover ──────────────────────────────────
  function initBubbleHelps() {
    const doc = global.document;
    const popover = doc.getElementById('bubble-help-popover');
    if (!popover) return;

    let activeTarget = null;

    function show(target) {
      const text = target.getAttribute('data-help');
      if (!text || !text.trim()) {
        hide();
        return;
      }
      activeTarget = target;
      popover.textContent = text;
      popover.classList.remove('hidden');
      popover.setAttribute('aria-hidden', 'false');

      const rect = target.getBoundingClientRect();
      const popRect = popover.getBoundingClientRect();
      const margin = 10;

      let top = rect.bottom + 8;
      if (top + popRect.height > global.innerHeight - margin) {
        top = Math.max(margin, rect.top - popRect.height - 8);
      }
      let left = rect.left + (rect.width / 2) - (popRect.width / 2);
      left = Math.max(margin, Math.min(left, global.innerWidth - popRect.width - margin));

      popover.style.top = `${Math.round(top)}px`;
      popover.style.left = `${Math.round(left)}px`;
    }

    function hide() {
      activeTarget = null;
      popover.textContent = '';
      popover.classList.add('hidden');
      popover.setAttribute('aria-hidden', 'true');
    }

    doc.addEventListener('mouseover', (e) => {
      const target = e.target.closest && e.target.closest('[data-help]');
      if (target) show(target);
    });
    doc.addEventListener('mouseout', (e) => {
      if (activeTarget && (!e.relatedTarget || !activeTarget.contains(e.relatedTarget))) {
        hide();
      }
    });
    doc.addEventListener('focusin', (e) => {
      const target = e.target.closest && e.target.closest('[data-help]');
      if (target) show(target);
    });
    doc.addEventListener('focusout', () => hide());
    doc.addEventListener('click', (e) => {
      const badge = e.target.closest && e.target.closest('.help-badge[data-help]');
      if (badge) {
        e.stopPropagation();
        if (activeTarget === badge) hide();
        else show(badge);
      } else if (activeTarget && !popover.contains(e.target)) {
        hide();
      }
    });
  }

  // ── 4. Dismissible View Info Panels ("Infotafeln") ─────────────────────
  const INFO_PANELS = [
    { id: 'timeline', mountId: 'panel-timeline', titleKey: 'tip.timeline.title', bodyKey: 'tip.timeline.body' },
    { id: 'discover', mountId: 'panel-discover', titleKey: 'tip.discover.title', bodyKey: 'tip.discover.body' },
    { id: 'settings-audio', mountId: 'panel-settings', titleKey: 'tip.audio.title', bodyKey: 'tip.audio.body' },
    { id: 'settings-sync', mountId: 'panel-settings', titleKey: 'tip.sync.title', bodyKey: 'tip.sync.body' }
  ];

  function renderInfoPanels() {
    const doc = global.document;
    const dismissed = _getDismissedTips();

    INFO_PANELS.forEach((cfg) => {
      const mount = doc.getElementById(cfg.mountId);
      if (!mount) return;

      const existing = doc.getElementById(`info-panel-${cfg.id}`);
      if (dismissed.has(cfg.id)) {
        if (existing) existing.remove();
        return;
      }

      const el = existing || doc.createElement('div');
      el.id = `info-panel-${cfg.id}`;
      el.className = 'view-info-panel';
      el.innerHTML = `
        <div class="view-info-panel-text">
          <strong>${_t(cfg.titleKey)}</strong>
          <span>${_t(cfg.bodyKey)}</span>
        </div>
        <button type="button" class="btn-text-subtle view-info-dismiss">${_t('tip.dismiss')}</button>
      `;

      el.querySelector('.view-info-dismiss').onclick = () => {
        const next = _getDismissedTips();
        next.add(cfg.id);
        _saveDismissedTips(next);
        el.remove();
      };

      if (!existing) {
        mount.insertBefore(el, mount.firstChild);
      }
    });
  }

  function resetAllHelpTips() {
    _saveDismissedTips(new Set());
    renderInfoPanels();
    if (typeof global.showToast === 'function') {
      global.showToast(_t('help.tips_reset_toast'));
    }
  }

  // ── 5. Shared Episode Preview Modal ────────────────────────────────────
  async function openSharedEpisodePreview(feedUrl, guid) {
    const doc = global.document;
    const modal = doc.getElementById('shared-episode-modal');
    const body = doc.getElementById('shared-ep-body');
    const closeBtn = doc.getElementById('btn-close-shared-ep');
    if (!modal || !body) return;

    const closeModal = () => {
      modal.classList.add('hidden');
      try {
        const cleanUrl = global.location.pathname + (global.location.hash && global.location.hash.startsWith('#feed=') ? global.location.hash : '');
        global.history.replaceState({}, doc.title, cleanUrl);
      } catch (_) {}
    };

    if (closeBtn) closeBtn.onclick = closeModal;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };

    body.innerHTML = `<div class="shared-ep-loading">${_t('preview.loading')}</div>`;
    modal.classList.remove('hidden');

    if (global.activityTracker) {
      global.activityTracker.start('shared-preview', _t('preview.loading'));
    }

    try {
      const res = await fetch(`/api/feed?url=${encodeURIComponent(feedUrl)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const episodes = Array.isArray(data.episodes) ? data.episodes : (Array.isArray(data.items) ? data.items : []);
      const ep = (guid && episodes.find(e => e.guid === guid || e.title === guid)) || episodes[0];
      if (!ep) throw new Error('Episode not found');

      ep.feedUrl = ep.feedUrl || feedUrl;
      ep.podcastTitle = ep.podcastTitle || data.title || 'Podcast';
      ep.artwork = ep.artwork || data.artwork || global.FALLBACK_ARTWORK || '/icon-192.png';

      const st = global.state || {};
      const isFollowing = Array.isArray(st.feeds) && st.feeds.includes(feedUrl);
      const isLiked = Array.isArray(st.favorites) && st.favorites.some(f => (f.guid && f.guid === ep.guid) || f.audioUrl === ep.audioUrl);
      const isQueued = Array.isArray(st.queue) && st.queue.some(q => (q.guid && q.guid === ep.guid) || q.audioUrl === ep.audioUrl);

      const safeTitle = typeof global.escapeHtml === 'function' ? global.escapeHtml(ep.title || '') : (ep.title || '');
      const safePod = typeof global.escapeHtml === 'function' ? global.escapeHtml(ep.podcastTitle || '') : (ep.podcastTitle || '');
      const notes = (ep.description || ep.summary || '').replace(/<[^>]+>/g, ' ').trim().slice(0, 420);

      body.innerHTML = `
        <div class="shared-ep-hero">
          <img src="${ep.artwork}" alt="${safePod}" class="shared-ep-art" onerror="this.src='/icon-192.png'">
          <div class="shared-ep-meta">
            <div class="shared-ep-podcast">${safePod}</div>
            <h2 id="shared-ep-title" class="shared-ep-title">${safeTitle}</h2>
          </div>
        </div>
        ${notes ? `<p class="shared-ep-notes">${notes}${notes.length >= 420 ? '…' : ''}</p>` : ''}
        <div class="shared-ep-actions">
          <button type="button" class="btn btn-primary" id="shared-ep-play-btn">▶ ${_t('preview.play')}</button>
          <button type="button" class="btn btn-secondary ${isFollowing ? 'is-subbed' : ''}" id="shared-ep-follow-btn">${isFollowing ? `<span class="sub-label-default">${_t('card.subscribed')}</span><span class="sub-label-hover">${_t('card.unsubscribe')}</span>` : _t('preview.follow')}</button>
          <button type="button" class="btn btn-secondary" id="shared-ep-like-btn">${isLiked ? _t('preview.liked') : _t('preview.like')}</button>
          <button type="button" class="btn btn-secondary" id="shared-ep-queue-btn">${isQueued ? _t('preview.queued') : _t('preview.queue')}</button>
        </div>
      `;

      doc.getElementById('shared-ep-play-btn').onclick = () => {
        if (typeof global.playEpisode === 'function') global.playEpisode(ep);
        closeModal();
      };

      const followBtn = doc.getElementById('shared-ep-follow-btn');
      followBtn.onclick = async () => {
        if (st.feeds && st.feeds.includes(feedUrl)) {
          if (typeof global.promptRemoveFeed === 'function') global.promptRemoveFeed(feedUrl);
          return;
        }
        if (st.feeds && !st.feeds.includes(feedUrl)) {
          st.feeds.push(feedUrl);
          if (typeof global.saveFeedsToStorage === 'function') global.saveFeedsToStorage();
          if (typeof global.saveFeedToD1 === 'function') global.saveFeedToD1(feedUrl, ep.podcastTitle, ep.artwork);
          if (typeof global.refreshAllFeeds === 'function') global.refreshAllFeeds();
          followBtn.classList.add('is-subbed');
          followBtn.innerHTML = `<span class="sub-label-default">${_t('card.subscribed')}</span><span class="sub-label-hover">${_t('card.unsubscribe')}</span>`;
          if (typeof global.showToast === 'function') global.showToast(_t('toast.followed', { title: ep.podcastTitle }));
        }
      };

      const likeBtn = doc.getElementById('shared-ep-like-btn');
      likeBtn.onclick = () => {
        if (typeof global.toggleFavorite === 'function') {
          global.toggleFavorite(ep);
          const nowLiked = Array.isArray(st.favorites) && st.favorites.some(f => (f.guid && f.guid === ep.guid) || f.audioUrl === ep.audioUrl);
          likeBtn.textContent = nowLiked ? _t('preview.liked') : _t('preview.like');
        }
      };

      const queueBtn = doc.getElementById('shared-ep-queue-btn');
      queueBtn.onclick = () => {
        if (typeof global.addToQueue === 'function') {
          global.addToQueue(ep);
          queueBtn.textContent = _t('preview.queued');
        }
      };

      if (global.activityTracker) global.activityTracker.finish('shared-preview', 'ok', ep.title);
    } catch (err) {
      if (global.activityTracker) global.activityTracker.finish('shared-preview', 'error', err?.message || 'Failed');
      body.innerHTML = `<div class="shared-ep-error">${_t('preview.error')}</div>`;
    }
  }

  function mountSortPicker({ selectId, btnId, labelId, menuId, placement = 'above', defaultValue = 'newest' }) {
    const doc = global.document;
    const selectEl = doc.getElementById(selectId);
    const btn = doc.getElementById(btnId);
    const labelEl = doc.getElementById(labelId);
    const menu = doc.getElementById(menuId);
    if (!selectEl || !btn || !labelEl || !menu) return;

    const closeMenu = () => {
      menu.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
    };
    registerPopoverCloser(menu, closeMenu);

    const syncMenu = () => {
      const currentVal = selectEl.value || defaultValue;
      const options = Array.from(selectEl.options || []);
      const activeOpt = options.find(o => o.value === currentVal) || options[0];
      if (activeOpt) labelEl.textContent = activeOpt.textContent;

      menu.innerHTML = options.map(opt => {
        const isCurrent = opt.value === currentVal;
        return `
          <button type="button" class="sort-picker-item${isCurrent ? ' is-active' : ''}" role="menuitem" data-value="${opt.value}">
            <span>${opt.textContent}</span>
            <span>${isCurrent ? '✓' : ''}</span>
          </button>
        `;
      }).join('');

      menu.querySelectorAll('.sort-picker-item').forEach(item => {
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          const val = item.dataset.value;
          if (val && selectEl.value !== val) {
            selectEl.value = val;
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
          }
          syncMenu();
          closeMenu();
        });
      });
    };

    const positionMenu = () => {
      const rect = btn.getBoundingClientRect();
      const rightPx = Math.max(12, global.innerWidth - rect.right);
      menu.style.right = `${Math.round(rightPx)}px`;
      menu.style.left = 'auto';
      if (placement === 'below') {
        const approxHeight = Math.min(320, (selectEl.options?.length || 7) * 34 + 16);
        const spaceBelow = global.innerHeight - rect.bottom - 12;
        if (spaceBelow < approxHeight && rect.top > approxHeight) {
          menu.style.bottom = `${Math.max(12, Math.round(global.innerHeight - rect.top + 8))}px`;
          menu.style.top = 'auto';
        } else {
          menu.style.top = `${Math.round(rect.bottom + 8)}px`;
          menu.style.bottom = 'auto';
        }
      } else {
        const bottomPx = Math.max(12, global.innerHeight - rect.top + 8);
        menu.style.bottom = `${Math.round(bottomPx)}px`;
        menu.style.top = 'auto';
      }
    };

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = menu.classList.contains('hidden');
      if (isHidden) {
        closeAllPopovers(menu);
        syncMenu();
        positionMenu();
        menu.classList.remove('hidden');
        btn.setAttribute('aria-expanded', 'true');
      } else {
        closeMenu();
      }
    });

    selectEl.addEventListener('change', syncMenu);
    selectEl.addEventListener('anypod:sync-sort-ui', syncMenu);
    doc.addEventListener('click', (e) => {
      if (!menu.classList.contains('hidden') && !menu.contains(e.target) && !btn.contains(e.target)) {
        closeMenu();
      }
    });
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.classList.contains('hidden')) {
        closeMenu();
      }
    });
    global.addEventListener('resize', () => {
      if (!menu.classList.contains('hidden')) positionMenu();
    });

    if (global.AnypodI18n && typeof global.AnypodI18n.onLanguageChange === 'function') {
      global.AnypodI18n.onLanguageChange(() => {
        setTimeout(syncMenu, 0);
      });
    }

    syncMenu();
  }

  function initSortPicker() {
    mountSortPicker({
      selectId: 'sort-order',
      btnId: 'btn-sort-picker',
      labelId: 'sort-picker-label',
      menuId: 'sort-picker-menu',
      placement: 'above',
      defaultValue: 'newest'
    });
    mountSortPicker({
      selectId: 'favorites-sort-order',
      btnId: 'btn-favorites-sort-picker',
      labelId: 'favorites-sort-picker-label',
      menuId: 'favorites-sort-picker-menu',
      placement: 'below',
      defaultValue: 'favorited-desc'
    });
    mountSortPicker({
      selectId: 'downloads-sort-order',
      btnId: 'btn-downloads-sort-picker',
      labelId: 'downloads-sort-picker-label',
      menuId: 'downloads-sort-picker-menu',
      placement: 'below',
      defaultValue: 'downloaded-desc'
    });
  }

  function init() {
    initActivityDrawer();
    initLanguageSwitcher();
    initSortPicker();
    initBubbleHelps();
    renderInfoPanels();
  }

  global.AnypodUX = {
    init,
    renderInfoPanels,
    resetAllHelpTips,
    openSharedEpisodePreview
  };

  if (global.document) {
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})(window);
