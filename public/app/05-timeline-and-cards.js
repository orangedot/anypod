'use strict';

// ─────────────────────────────────────────────────────────────────────────
// SECTION 18 · Timeline Rendering
// renderTimeline — main episode list (handles empty/onboarding state).
// appendTimelineBatch / setupSentinelObserver — infinite scroll via
// IntersectionObserver; loads 30 cards at a time.
// wireEmptyStateEvents — wires up the onboarding empty state UI.
// ─────────────────────────────────────────────────────────────────────────

function getTimelineEmptyStateHtml() {
  let emptyTitle = 'No episodes found';
  let emptyMsg = 'Try clearing your search query or refreshing your feeds.';
  if (state.filterMode === 'played') {
    emptyTitle = 'No played episodes';
    emptyMsg = 'Episodes you finish or mark as played will appear here.';
  } else if (state.filterMode === 'continue') {
    emptyTitle = 'No episodes in progress';
    emptyMsg = 'Episodes you start listening to will appear here.';
  } else if (state.filterMode === 'unplayed') {
    emptyTitle = 'All caught up';
    emptyMsg = 'You have listened to all episodes.';
  } else if (state.filterMode === 'downloaded') {
    emptyTitle = 'No downloaded episodes';
    emptyMsg = 'Episodes you download for offline listening will appear here.';
  }
  return `
    <div class="empty-state">
      <h3>${emptyTitle}</h3>
      <p>${emptyMsg}</p>
    </div>
  `;
}

function reconcileKeyedContainer(container, items, getKey, buildNode, patchNode, tailNodes = []) {
  if (!container) return;
  const existingMap = new Map();
  Array.from(container.children).forEach(child => {
    const key = child.dataset ? child.dataset.cardKey : '';
    if (key && !existingMap.has(key)) {
      existingMap.set(key, child);
    } else {
      child.remove();
    }
  });

  const orderedNodes = [];
  items.forEach((item, idx) => {
    const key = getKey(item);
    let node = existingMap.get(key);
    if (node) {
      existingMap.delete(key);
      patchNode(node, item, idx);
    } else {
      node = buildNode(item, idx);
      node.dataset.cardKey = key;
    }
    orderedNodes.push(node);
  });

  existingMap.forEach(stale => stale.remove());

  const desired = [...orderedNodes, ...tailNodes];
  let cursor = container.firstElementChild;
  for (let i = 0; i < desired.length; i++) {
    const target = desired[i];
    if (cursor === target) {
      cursor = cursor.nextElementSibling;
    } else {
      container.insertBefore(target, cursor || null);
    }
  }
}
window.reconcileKeyedContainer = reconcileKeyedContainer;

function getTimelineSkeletonHtml(count = 8) {
  const card = `
    <div class="episode-card skeleton-card" aria-hidden="true">
      <div class="episode-card-top">
        <div class="skeleton-block skeleton-art"></div>
        <div class="skeleton-lines"><div class="skeleton-block"></div><div class="skeleton-block"></div><div class="skeleton-block short"></div></div>
      </div>
      <div class="skeleton-block skeleton-footer"></div>
    </div>`;
  return `<span class="visually-hidden" role="status">Loading episodes…</span>${card.repeat(count)}`;
}

function renderTimeline(preserveScroll = true) {
  // console.log('[Anypod Debug] renderTimeline called. preserveScroll:', preserveScroll, {
  //   scrollTopBeforeRender: elements.timelineList?.scrollTop,
  //   stack: new Error().stack.split('\n')[2] // Shows what triggered the render!
  // });

  updateDockVisibility();
  const container = elements.timelineList;
  if (!container) return;
  const timelineHeader = document.getElementById('timeline-section-header');

  if (state.feeds.length === 0) {
    if (timelineHeader) timelineHeader.classList.add('hidden');
    navigateTo('discover');
    return;
  }

  if (state.filteredEpisodes.length === 0) {
    if (timelineHeader) timelineHeader.classList.add('hidden');
    // First load with nothing cached yet: show placeholders for up to 15s, then fall back to the empty state.
    const isFirstLoad = (!state.allEpisodes || state.allEpisodes.length === 0) && performance.now() < 15000;
    container.innerHTML = isFirstLoad ? getTimelineSkeletonHtml() : getTimelineEmptyStateHtml();
    return;
  }

  if (timelineHeader) timelineHeader.classList.remove('hidden');

  if (preserveScroll) {
    const prevWindowScroll = window.scrollY;
    const prevScroll = container.scrollTop;
    const prevHeight = container.clientHeight;
    if (prevHeight > 0) container.style.minHeight = `${prevHeight}px`;

    const timelineContext = {
      type: state.searchQuery ? 'search' : state.filterMode,
      id: state.searchQuery || state.filterMode,
      title: state.searchQuery ? `Search: "${state.searchQuery}"` : (state.filterMode === 'continue' ? 'Continue Listening' : 'Timeline'),
      items: state.filteredEpisodes
    };

    const total = Math.max(state.pageSize || 30, (state.timelinePage || 1) * (state.pageSize || 30));
    const batch = state.filteredEpisodes.slice(0, total);
    const tailNodes = [];
    if (total < state.filteredEpisodes.length) {
      const sentinel = document.createElement('div');
      sentinel.id = 'timeline-sentinel';
      sentinel.className = 'timeline-sentinel';
      tailNodes.push(sentinel);
      setupSentinelObserver(sentinel);
    }
    reconcileKeyedContainer(
      container,
      batch,
      ep => ep.guid,
      (ep, idx) => createEpisodeCard(ep, timelineContext, idx),
      (card, ep, idx) => patchEpisodeCard(card, ep, timelineContext, idx),
      tailNodes
    );

    if (container.scrollTop !== prevScroll) container.scrollTop = prevScroll;
    if (window.scrollY !== prevWindowScroll) window.scrollTo({ top: prevWindowScroll, behavior: 'instant' });
    requestAnimationFrame(() => {
      container.style.minHeight = '';
    });
    return;
  }

  state.timelinePage = 1;
  const timelineContext = {
    type: state.searchQuery ? 'search' : state.filterMode,
    id: state.searchQuery || state.filterMode,
    title: state.searchQuery ? `Search: "${state.searchQuery}"` : (state.filterMode === 'continue' ? 'Continue Listening' : 'Timeline'),
    items: state.filteredEpisodes
  };
  const firstBatch = state.filteredEpisodes.slice(0, state.pageSize);
  const tailNodes = [];
  if (firstBatch.length < state.filteredEpisodes.length) {
    const sentinel = document.createElement('div');
    sentinel.id = 'timeline-sentinel';
    sentinel.className = 'timeline-sentinel';
    tailNodes.push(sentinel);
    setupSentinelObserver(sentinel);
  }
  reconcileKeyedContainer(
    container,
    firstBatch,
    ep => ep.guid,
    (ep, idx) => createEpisodeCard(ep, timelineContext, idx),
    (card, ep, idx) => patchEpisodeCard(card, ep, timelineContext, idx),
    tailNodes
  );
}

function appendTimelineBatch() {
  const container = elements.timelineList;
  if (!container) return;

  const existingSentinel = document.getElementById('timeline-sentinel');
  if (existingSentinel) existingSentinel.remove();

  const start = (state.timelinePage - 1) * state.pageSize;
  const end = state.timelinePage * state.pageSize;
  const batch = state.filteredEpisodes.slice(start, end);

  const timelineContext = {
    type: state.searchQuery ? 'search' : state.filterMode,
    id: state.searchQuery || state.filterMode,
    title: state.searchQuery ? `Search: "${state.searchQuery}"` : (state.filterMode === 'continue' ? 'Continue Listening' : 'Timeline'),
    items: state.filteredEpisodes
  };

  const frag = document.createDocumentFragment();
  batch.forEach((ep, idx) => {
    frag.appendChild(createEpisodeCard(ep, timelineContext, start + idx));
  });
  container.appendChild(frag);

  if (end < state.filteredEpisodes.length) {
    const sentinel = document.createElement('div');
    sentinel.id = 'timeline-sentinel';
    sentinel.className = 'timeline-sentinel';
    container.appendChild(sentinel);
    setupSentinelObserver(sentinel);
  }
}

let sentinelObserver = null;

function setupSentinelObserver(sentinel) {
  if (sentinelObserver) sentinelObserver.disconnect();
  sentinelObserver = new IntersectionObserver((entries) => {
    if (entries[0] && entries[0].isIntersecting) {
      sentinelObserver.disconnect();
      state.timelinePage++;
      appendTimelineBatch();
    }
  }, { rootMargin: '400px' });
  sentinelObserver.observe(sentinel);
}

// ─────────────────────────────────────────────────────────────────────────
// SECTION 19 · Episode Cards
// createEpisodeCard — builds the full interactive episode card element.
// Show notes: formatShowNotesHtml, openShowNotes, closeShowNotes.
// Progress scrubbing: setupProgressTrackInteractivity.
// ─────────────────────────────────────────────────────────────────────────

function toggleMarkPlayed(ep) {
  const savedScrollY = window.scrollY;
  const current = state.playbackPositions[ep.guid];
  const isCompleted = current && (current.completed === 1 || current.completed === true);

  if (isCompleted) {
    savePlaybackPositionToD1(ep.guid, 0, false);
  } else {
    savePlaybackPositionToD1(ep.guid, 0, true);
    if (isEpisodeQueued(ep.guid)) {
      removeFromQueue(ep.guid);
    }
  }
  renderContinueShelf();

  const cards = document.querySelectorAll(`.episode-card[data-guid="${CSS.escape(ep.guid)}"]`);
  cards.forEach(card => {
    const isColCard = card.dataset.variant === 'favorites' || card.dataset.variant === 'downloads';
    card.classList.toggle('is-played', Boolean(!isCompleted && !isColCard));
    const checkBtn = card.querySelector('.btn-mark-played');
    if (checkBtn) {
      checkBtn.classList.toggle('is-completed', !isCompleted);
      checkBtn.innerHTML = !isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK;
      checkBtn.title = !isCompleted ? 'Mark as Unplayed' : 'Mark as Played';
    }
    const mobileMarkBtn = card.querySelector('.ep-more-item--mobile-only[data-proxy=".btn-mark-played"]');
    if (mobileMarkBtn) {
      const mIcon = mobileMarkBtn.querySelector('.ep-more-item-icon');
      const mLabel = mobileMarkBtn.querySelector('.ep-more-item-label');
      if (mIcon) mIcon.innerHTML = !isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK;
      if (mLabel) mLabel.textContent = !isCompleted ? 'Mark as Unplayed' : 'Mark as Played';
    }
  });

  if (state.filterMode === 'unplayed' || state.filterMode === 'continue' || state.filterMode === 'played') {
    processAndSortEpisodes();
    renderTimeline(true);
  }

  // Ensure scroll position remains rock-solid after card removal
  requestAnimationFrame(() => {
    if (window.scrollY !== savedScrollY) {
      window.scrollTo({ top: savedScrollY, behavior: 'instant' });
    }
  });
}

function formatShowNotesHtml(rawInput) {
  if (!rawInput) return '<p>No show notes available for this episode.</p>';

  const ALLOWED_TAGS = new Set([
    'P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL',
    'A', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'IMG', 'SPAN', 'DIV',
    'SUB', 'SUP', 'SMALL', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD',
    'FIGURE', 'FIGCAPTION'
  ]);
  const DROP_CONTENT_TAGS = new Set([
    'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT',
    'BUTTON', 'APPLET', 'META', 'LINK', 'BASE', 'SVG', 'MATH', 'TEMPLATE',
    'TEXTAREA', 'SELECT', 'OPTION'
  ]);
  const ALLOWED_ATTRS = {
    A: new Set(['href', 'title', 'target', 'rel']),
    IMG: new Set(['src', 'alt', 'title', 'width', 'height', 'loading'])
  };

  let htmlString = rawInput;
  const hasHtmlTags = /<\/?[a-z][\s\S]*>/i.test(htmlString);

  if (!hasHtmlTags) {
    htmlString = escapeHtml(htmlString);
    htmlString = htmlString.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    htmlString = htmlString.split(/\r?\n\r?\n/).map(p => `<p>${p.replace(/\r?\n/g, '<br>')}</p>`).join('');
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${htmlString}</div>`, 'text/html');
  const container = doc.body.firstElementChild || doc.body;

  if (hasHtmlTags) {
    const allNodes = Array.from(container.querySelectorAll('*'));
    for (let i = allNodes.length - 1; i >= 0; i--) {
      const el = allNodes[i];
      const tag = el.tagName.toUpperCase();
      if (DROP_CONTENT_TAGS.has(tag)) {
        el.remove();
        continue;
      }
      if (!ALLOWED_TAGS.has(tag)) {
        const frag = doc.createDocumentFragment();
        while (el.firstChild) frag.appendChild(el.firstChild);
        el.replaceWith(frag);
        continue;
      }
      const allowedForTag = ALLOWED_ATTRS[tag];
      for (const attr of Array.from(el.attributes)) {
        const nameLower = attr.name.toLowerCase();
        if (nameLower === 'title') continue;
        if (!allowedForTag || !allowedForTag.has(nameLower)) {
          el.removeAttribute(attr.name);
        }
      }
      if (tag === 'A') {
        const safeHref = sanitizeExternalUrl(el.getAttribute('href'));
        if (safeHref) {
          el.setAttribute('href', safeHref);
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        } else {
          el.removeAttribute('href');
          el.removeAttribute('target');
          el.removeAttribute('rel');
        }
      } else if (tag === 'IMG') {
        const safeSrc = sanitizeExternalUrl(el.getAttribute('src'));
        if (safeSrc) {
          el.setAttribute('src', safeSrc);
        } else {
          el.remove();
        }
      }
    }
  }

  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  let currentNode;
  while ((currentNode = walker.nextNode())) {
    if (!currentNode.nodeValue || !/\b(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\b/.test(currentNode.nodeValue)) continue;
    let ancestor = currentNode.parentElement;
    let skip = false;
    while (ancestor && ancestor !== container) {
      if (ancestor.tagName === 'A' || ancestor.tagName === 'BUTTON') {
        skip = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    if (!skip) textNodes.push(currentNode);
  }

  const timeRegex = /\b(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\b/g;
  for (const textNode of textNodes) {
    const val = textNode.nodeValue;
    const frag = doc.createDocumentFragment();
    let lastIndex = 0;
    timeRegex.lastIndex = 0;
    let match;
    while ((match = timeRegex.exec(val)) !== null) {
      if (match.index > lastIndex) {
        frag.appendChild(doc.createTextNode(val.slice(lastIndex, match.index)));
      }
      const hours = match[1] ? parseInt(match[1], 10) : 0;
      const mins = parseInt(match[2], 10);
      const secs = parseInt(match[3], 10);
      const totalSec = (hours * 3600) + (mins * 60) + secs;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'note-timestamp';
      btn.setAttribute('data-seconds', String(totalSec));
      btn.textContent = match[0];
      frag.appendChild(btn);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < val.length) {
      frag.appendChild(doc.createTextNode(val.slice(lastIndex)));
    }
    textNode.replaceWith(frag);
  }

  return container.innerHTML;
}

function seekToExactTime(seconds) {
  if (typeof notifyManualSeek === 'function') notifyManualSeek();
  if (state.activeEngine === 'audio' && elements.audio) {
    elements.audio.currentTime = seconds;
  } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.seekTo) {
    state.ytPlayer.seekTo(seconds, true);
  }
  updateProgress();
}

/**
 * Render an inline "Audio Analysis" section at the bottom of the show-notes
 * content pane. Called every time openShowNotes() populates the notes tab.
 *
 * Shows:
 *  - Segment chapter pills (only when a real analysis source exists)
 *  - Live-transcript cues inline (if any)
 *  - A nudge/link to Settings when the classifier/transcript is not enabled
 */
function _renderInlineAnalysisSection(container) {
  if (!container) return;
  // Remove previous section if present
  const prev = container.querySelector('.notes-analysis-section');
  if (prev) prev.remove();

  const segments  = state.episodeTimeline.segments || [];
  const cues      = state.episodeTimeline.cues || [];
  const src       = state.episodeTimeline.transcriptSource || '';
  const hasReal   = segments.length > 0 && !!src;
  const hasCues   = cues.length > 0;
  const isClassOn = !!state.experimentalSettings.enableAudioClassifier;
  const isLiveOn  = !!state.experimentalSettings.enableLiveTranscript;

  // Nothing to show and features are enabled (will populate once analysis runs)
  if (!hasReal && !hasCues && isClassOn) return;

  const section = document.createElement('div');
  section.className = 'notes-analysis-section';

  let innerHtml = '';

  if (hasReal || hasCues) {
    // ── Header pill ─────────────────────────────────────────────────────
    const sourcePillText = hasCues ? (src || 'live') : (src || 'probe');
    innerHtml += `
      <div class="analysis-header">
        <span>Audio Analysis</span>
        <span class="source-pill">${escapeHtml(sourcePillText)}</span>
      </div>
    `;

    // ── Segment chapter pills (only when real analysis) ─────────────────
    if (hasReal) {
      innerHtml += `<div class="transcript-segment-pills" style="justify-content:flex-start;">
        ${segments.slice(0, 20).map(s => `
          <button type="button" class="segment-jump-pill ${s.type === 'music' ? 'is-music' : 'is-speech'}" data-seconds="${s.start}">
            ${s.type === 'music' ? '' : ''} ${formatTime(s.start)}
          </button>
        `).join('')}
      </div>`;
    }

    // ── Live cues preview (only when transcript is enabled) ──
    const isTransOn = state.experimentalSettings.enableTranscript !== false;
    if (hasCues && isTransOn) {
      const preview = cues.slice(-3);
      innerHtml += `
        <div style="margin-top:0.75rem; font-size:0.82rem; color:var(--text-secondary);">
          <strong style="color:var(--text-primary);">Live transcript</strong>
          ${preview.map(c => `<p style="margin:0.3rem 0 0; color:var(--text-primary);">"${escapeHtml(c.text)}"</p>`).join('')}
          ${cues.length > 3 ? `<button type="button" class="inline-link notes-open-transcript">see all ${cues.length} lines →</button>` : ''}
        </div>
      `;
    }
  } else {
    return;
  }

  section.innerHTML = innerHtml;
  container.appendChild(section);

  // Wire segment-jump clicks
  section.querySelectorAll('.segment-jump-pill').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const sec = parseFloat(btn.dataset.seconds);
      if (!isNaN(sec)) {
        seekToExactTime(sec);
        if (state.playbackStatus !== 'playing') playCurrentEngine();
      }
    });
  });

  // Wire "see all" → switch to transcript tab
  const seeAllBtn = section.querySelector('.notes-open-transcript');
  if (seeAllBtn) {
    seeAllBtn.addEventListener('click', () => switchShowNotesTab('transcript'));
  }

  // Wire settings deeplink
  const settingsBtn = section.querySelector('#inline-goto-settings');
  if (settingsBtn) {
    settingsBtn.addEventListener('click', (e) => {
      e.preventDefault();
      closeShowNotes();
      const settingsTab = document.getElementById('tab-settings');
      if (settingsTab) settingsTab.click();
    });
  }
}

function updateShowNotesTabsVisibility(ep) {
  const tabsWrap = document.getElementById('show-notes-tabs');
  if (!tabsWrap) return;
  const hasChapters = Boolean(elements.tabBtnChapters && !elements.tabBtnChapters.classList.contains('hidden'));
  const hasTranscript = Boolean(
    state.experimentalSettings.enableTranscript !== false &&
    ep &&
    (ep.transcriptUrl || (state.currentEpisode && state.currentEpisode.guid === ep.guid && state.episodeTimeline && Array.isArray(state.episodeTimeline.cues) && state.episodeTimeline.cues.length > 0))
  );
  if (elements.tabBtnTranscript) {
    elements.tabBtnTranscript.style.display = hasTranscript ? '' : 'none';
  }
  tabsWrap.classList.toggle('hidden', !hasChapters && !hasTranscript);
}

function switchShowNotesTab(tab = 'notes') {
  if (state.experimentalSettings.enableTranscript === false && tab === 'transcript') {
    tab = 'notes';
  }
  const isNotes = tab === 'notes';
  const isChapters = tab === 'chapters';
  const isTranscript = tab === 'transcript';

  if (elements.tabBtnNotes) elements.tabBtnNotes.classList.toggle('active', isNotes);
  if (elements.tabBtnChapters) elements.tabBtnChapters.classList.toggle('active', isChapters);
  if (elements.tabBtnTranscript) {
    const isTransAllowed = state.experimentalSettings.enableTranscript !== false;
    elements.tabBtnTranscript.style.display = isTransAllowed ? '' : 'none';
    elements.tabBtnTranscript.classList.toggle('active', isTranscript);
    const isYt = !!(state.activeNotesEpisode?.isYouTube || state.activeNotesEpisode?.guid?.startsWith('yt:'));
    const span = elements.tabBtnTranscript.querySelector('span');
    if (span) span.textContent = isYt ? 'lyrics' : 'transcript';
  }

  if (elements.showNotesContent) elements.showNotesContent.classList.toggle('hidden', !isNotes);
  if (elements.showChaptersContent) elements.showChaptersContent.classList.toggle('hidden', !isChapters);
  if (elements.showTranscriptContent) elements.showTranscriptContent.classList.toggle('hidden', !isTranscript);

  if (isChapters) {
    renderChaptersTab();
  } else if (isTranscript) {
    if ((!state.episodeTimeline.cues || state.episodeTimeline.cues.length === 0) && state.activeNotesEpisode) {
      const ep = state.activeNotesEpisode;
      if (ep.isYouTube || ep.videoId || ep.guid?.startsWith('yt:')) {
        const dur = ep.duration ? parseDurationSeconds(ep.duration) : (state.episodeTimeline.duration || 0);
        fetchLyricsFromLrclib(ep, dur).then(found => {
          if (found) renderTranscriptView();
        });
      }
    }
    renderTranscriptView();
  }
}

function renderTranscriptView(filterText = '') {
  const cuesList = elements.transcriptCuesList;
  if (!cuesList) return;

  const cues = state.episodeTimeline.cues || [];
  const source = state.episodeTimeline.transcriptSource || (cues.length > 0 ? 'RSS' : '');

  if (elements.transcriptSourcePill) {
    if (source) {
      elements.transcriptSourcePill.textContent = source.toUpperCase();
      elements.transcriptSourcePill.classList.remove('hidden');
    } else {
      elements.transcriptSourcePill.classList.add('hidden');
    }
  }

  if (cues.length === 0) {
    const segments = state.episodeTimeline.segments || [];
    const hasRealAnalysis = segments.length > 0 && !!state.episodeTimeline.transcriptSource;
    const speechSegs = segments.filter(s => s.type === 'speech');
    const musicSegs  = segments.filter(s => s.type === 'music');

    const isLiveAvailable = !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    const isLiveEnabled   = !!state.experimentalSettings.enableLiveTranscript;
    const isClassifierEnabled = !!state.experimentalSettings.enableAudioClassifier;

    // Segment pills — only visible when we have a real analysis (RSS, probe, community)
    const pillsHtml = hasRealAnalysis ? `
      <div class="transcript-segment-pills">
        ${segments.slice(0, 16).map(s => `
          <button type="button" class="segment-jump-pill ${s.type === 'music' ? 'is-music' : 'is-speech'}" data-seconds="${s.start}">
            <span>${s.type === 'music' ? 'Music' : 'Talk'} · ${formatTime(s.start)}</span>
          </button>
        `).join('')}
      </div>
    ` : '';

    // Live transcription status box
    const liveHtml = isLiveAvailable ? `
      <div style="margin: 1rem 0; padding: 0.75rem 1rem; background: var(--bg-surface); border: 1px solid var(--border-light); border-radius: var(--radius-sm); font-size: 0.85rem;">
        ${isLiveEnabled
          ? `<strong>Live transcription is on</strong> — text appears here as you listen.`
          : `<strong>Live Transcription available!</strong>
             <button type="button" class="inline-link" id="transcript-goto-settings">Enable it in Experimental Settings →</button>`
        }
      </div>
    ` : '';

    // Summary line
    let summaryHtml = '';
    if (hasRealAnalysis) {
      const src = state.episodeTimeline.transcriptSource;
      summaryHtml = `<p>Anypod's FFT classifier detected <strong>${speechSegs.length} speech</strong> and <strong>${musicSegs.length} music</strong> sections.<br><small style="color:var(--text-secondary)">source: ${escapeHtml(src)}</small></p>`;
    } else if (isClassifierEnabled) {
      summaryHtml = `<p>The audio classifier is active — open this episode to start analysis.</p>`;
    } else {
      summaryHtml = `<p>No transcript in RSS. <button type="button" class="inline-link" id="transcript-goto-settings">Enable Audio Classifier in Settings</button> or search online lyrics below.</p>`;
    }

    cuesList.innerHTML = `
      <div class="transcript-empty-state">
        <div style="font-size: 2.2rem; margin-bottom: 0.75rem;"></div>
        <h4>No Lyrics or Transcript Found</h4>
        ${summaryHtml}
        <div style="margin-top: 1rem;">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-fetch-lyrics">
            Search Lyrics on LRCLIB
          </button>
        </div>
        ${liveHtml}
        ${pillsHtml}
      </div>
    `;

    // Search lyrics button click
    const fetchLyricsBtn = cuesList.querySelector('#btn-fetch-lyrics');
    if (fetchLyricsBtn) {
      fetchLyricsBtn.addEventListener('click', async () => {
        fetchLyricsBtn.disabled = true;
        fetchLyricsBtn.textContent = 'Searching LRCLIB...';
        const ep = state.activeNotesEpisode || state.currentEpisode;
        const dur = ep?.duration ? parseDurationSeconds(ep.duration) : (state.episodeTimeline.duration || 0);
        const found = await fetchLyricsFromLrclib(ep, dur);
        if (found) {
          renderTranscriptView();
        } else {
          fetchLyricsBtn.textContent = 'No Lyrics Found on LRCLIB';
          setTimeout(() => {
            if (fetchLyricsBtn) {
              fetchLyricsBtn.disabled = false;
              fetchLyricsBtn.textContent = 'Search Lyrics on LRCLIB';
            }
          }, 3000);
        }
      });
    }

    // Segment-jump clicks
    cuesList.querySelectorAll('.segment-jump-pill').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const sec = parseFloat(btn.dataset.seconds);
        if (!isNaN(sec)) {
          seekToExactTime(sec);
          if (state.playbackStatus !== 'playing') playCurrentEngine();
        }
      });
    });

    // Settings deeplink
    const gotoSettingsBtn = cuesList.querySelector('#transcript-goto-settings');
    if (gotoSettingsBtn) {
      gotoSettingsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        closeShowNotes();
        // Switch to settings tab
        const settingsTab = document.getElementById('tab-settings');
        if (settingsTab) settingsTab.click();
      });
    }
    return;
  }


  const query = (filterText || '').toLowerCase().trim();
  const filteredCues = query
    ? cues.filter(c => c.text && c.text.toLowerCase().includes(query))
    : cues;

  if (filteredCues.length === 0) {
    cuesList.innerHTML = `
      <div class="transcript-empty-state">
        <p>No lines matching "<strong>${escapeHtml(filterText)}</strong>"</p>
      </div>
    `;
    return;
  }

  let currentSec = 0;
  if (state.activeEngine === 'audio' && elements.audio) {
    currentSec = elements.audio.currentTime || 0;
  } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getCurrentTime) {
    currentSec = state.ytPlayer.getCurrentTime() || 0;
  }

  const cuesHtml = filteredCues.map((c, idx) => {
    const isActive = currentSec >= c.start && currentSec <= c.end;
    let textHtml = escapeHtml(c.text || '');
    if (query) {
      const regex = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      textHtml = textHtml.replace(regex, '<mark>$1</mark>');
    }

    return `
      <div class="transcript-cue ${isActive ? 'is-active' : ''}" data-start="${c.start}" data-end="${c.end}" id="transcript-cue-${idx}">
        <button type="button" class="transcript-cue-time" data-seconds="${c.start}" title="Jump to ${formatTime(c.start)}">
          ${formatTime(c.start)}
        </button>
        <div class="transcript-cue-text">${textHtml}</div>
      </div>
    `;
  }).join('');

  const ep = state.activeNotesEpisode || state.currentEpisode;
  const isYt = !!(ep?.isYouTube || ep?.guid?.startsWith('yt:'));
  const clearLyricsBar = isYt ? `
    <div style="display: flex; justify-content: flex-end; margin-bottom: 0.5rem; padding-bottom: 0.25rem;">
      <button type="button" class="inline-link" id="btn-clear-lyrics" style="font-size: 0.72rem; color: var(--text-muted, #94a3b8);">
        ✕ wrong lyrics? clear &amp; retry
      </button>
    </div>
  ` : '';

  cuesList.innerHTML = clearLyricsBar + cuesHtml;

  const btnClearLyrics = cuesList.querySelector('#btn-clear-lyrics');
  if (btnClearLyrics && ep) {
    btnClearLyrics.addEventListener('click', () => {
      const cachePrefix = (typeof window !== 'undefined' && window.TIMELINE_CACHE_PREFIX) || 'anypod_timeline_v6_';
      const cacheKey = cachePrefix + ep.guid;
      try { storage.removeItem(cacheKey); } catch (_) {}
      if (typeof idbStore !== 'undefined' && idbStore && typeof idbStore.delete === 'function') {
        idbStore.delete(cacheKey).catch(() => {});
      }
      state.episodeTimeline.cues = [];
      state.episodeTimeline.transcriptSource = '';
      renderWaveformChart();
      renderTranscriptView();
      showStatus('Lyrics cleared for this track');
    });
  }

  cuesList.querySelectorAll('.transcript-cue-time').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const sec = parseFloat(btn.dataset.seconds);
      if (!isNaN(sec)) {
        seekToExactTime(sec);
        if (state.playbackStatus !== 'playing') playCurrentEngine();
      }
    });
  });
}

function openShowNotes(targetEp, defaultTab = 'notes') {
  const ep = targetEp || state.currentEpisode;
  if (!ep || !elements.showNotesModal) return;

  state.activeNotesEpisode = ep;

  // 1. Artwork
  if (elements.showNotesArtwork || elements.showNotesArt) {
    const artEl = elements.showNotesArtwork || elements.showNotesArt;
    artEl.src = ep.artwork || FALLBACK_ARTWORK;
    artEl.onerror = () => {
      artEl.onerror = null;
      artEl.src = FALLBACK_ARTWORK;
    };
  }

  // 2. Clickable Podcast Feed Name (larger & links to full show detail)
  if (elements.showNotesPodcastTitle) {
    const showName = ep.playlistTitle || ep.podcastTitle || 'Podcast';
    elements.showNotesPodcastTitle.innerHTML = `
      <span>${escapeHtml(showName)}</span>
      <span class="podcast-link-arrow">→</span>
    `;
    elements.showNotesPodcastTitle.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.activeNotesEpisode = null;
      if (elements.showNotesModal) elements.showNotesModal.classList.add('hidden');
      if (ep.feedUrl) {
        if (window.history.state && window.history.state.modal === 'showNotes') {
          window.history.replaceState({ tab: null, feedUrl: ep.feedUrl }, '', '#feed=' + encodeURIComponent(ep.feedUrl));
          openFeedDetail(ep.feedUrl, false);
        } else {
          openFeedDetail(ep.feedUrl);
        }
      } else if (window.history.state && window.history.state.modal === 'showNotes') {
        window.history.back();
      }
    };
  }

  // 3. Episode Title
  if (elements.showNotesEpisodeTitle) {
    elements.showNotesEpisodeTitle.textContent = ep.title || 'Untitled Episode';
  }

  // 4. Centered Rich Meta: Artist • Track • Relative Date • Exact Date • Duration • Resume info
  if (elements.showNotesMeta) {
    const dateInput = ep.timestamp || ep.pubDate;
    const relDate = dateInput ? formatHumanRelativeDate(dateInput) : '';
    const fullDate = dateInput ? new Date(dateInput).toLocaleDateString(undefined, { 
      month: 'short', 
      day: 'numeric', 
      year: 'numeric' 
    }) : '';
    const dur = ep.duration ? formatEpisodeDuration(ep.duration) : '';
    
    const savedPos = state.playbackPositions[ep.guid];
    const hasProgress = savedPos && !savedPos.completed && savedPos.position > 2;
    const resumeStr = hasProgress ? (typeof t === 'function' ? t('ui.resumes_at', { time: formatTime(savedPos.position) }) : `resumes at ${formatTime(savedPos.position)}`) : '';

    // Extract music track info if available (e.g. from YouTube or music feeds)
    const musicInfo = parseMusicTrackInfo(ep.title || '', ep.podcastTitle || '');
    const musicParts = [];
    if (musicInfo.artist && musicInfo.track) {
      musicParts.push(`<span class="meta-music-artist" style="font-weight: 600; color: var(--text-primary, #fff);">${escapeHtml(musicInfo.artist)}</span>`);
      musicParts.push(`<span class="meta-music-track" style="color: var(--accent, #3b82f6);">${escapeHtml(musicInfo.track)}</span>`);
    }

    // Check description for Album / Year hints (common in music descriptions: "Album: ...", "Released: 2024")
    const descText = ep.content || ep.description || '';
    const albumMatch = descText.match(/\b(?:album|from the album)[:\s]+([^,\n\r\.\<]+)/i);
    const yearMatch = descText.match(/\b(?:released|release date|year|℗|©)[:\s]*(?:[a-z]+\s+\d{1,2},?\s+)?(19\d{2}|20\d{2})\b/i);
    if (albumMatch && albumMatch[1] && albumMatch[1].trim().length < 50) {
      musicParts.push(`<span class="meta-music-album">${escapeHtml(albumMatch[1].trim())}</span>`);
    }
    if (yearMatch && yearMatch[1]) {
      musicParts.push(`<span class="meta-music-year">${escapeHtml(yearMatch[1].trim())}</span>`);
    }

    const standardParts = [
      relDate ? `<span class="meta-rel-date">${escapeHtml(relDate)}</span>` : '',
      fullDate ? `<span class="meta-full-date">${escapeHtml(fullDate)}</span>` : '',
      dur ? `<span class="meta-dur">${escapeHtml(dur)}</span>` : '',
      resumeStr ? `<span class="meta-resume" style="color: var(--primary, #f97316);">${escapeHtml(resumeStr)}</span>` : ''
    ].filter(Boolean);

    const allRows = [];
    if (musicParts.length > 0) {
      allRows.push(`<div class="show-notes-music-row" style="margin-bottom: 0.25rem;">${musicParts.join('<span class="meta-sep" style="margin: 0 0.35rem; opacity: 0.5;">•</span>')}</div>`);
    }
    if (standardParts.length > 0) {
      allRows.push(`<div>${standardParts.join('<span class="meta-sep" style="margin: 0 0.35rem; opacity: 0.5;">•</span>')}</div>`);
    }

    elements.showNotesMeta.innerHTML = allRows.join('');
  }

  // 5. Notes Content (with lazy on-demand full HTML show-notes hydration if stripped during fast feed sync)
  const renderNotesHtmlIntoModal = (htmlContent) => {
    if (!elements.showNotesContent) return;
    elements.showNotesContent.innerHTML = formatShowNotesHtml(htmlContent);

    elements.showNotesContent.querySelectorAll('.note-timestamp').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const sec = parseFloat(btn.dataset.seconds);
        if (isNaN(sec)) return;
        if (state.currentEpisode && state.currentEpisode.guid === ep.guid) {
          seekToExactTime(sec);
          if (state.playbackStatus !== 'playing') playCurrentEngine();
        } else {
          playEpisode(ep);
          setTimeout(() => seekToExactTime(sec), 300);
        }
      });
    });

    _renderInlineAnalysisSection(elements.showNotesContent);
  };

  if (elements.showNotesContent) {
    const rawContent = ep.content || ep.description || '';
    renderNotesHtmlIntoModal(rawContent);

    // Lazy-load full HTML show-notes on demand if only the short summary was synced
    if (!ep.content && ep.feedUrl && ep.guid && !ep.isYouTube) {
      fetch(`/api/feed?url=${encodeURIComponent(ep.feedUrl)}&guid=${encodeURIComponent(ep.guid)}&fullContent=1`)
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data && data.content && data.content.length > (ep.description || '').length) {
            ep.content = data.content;
            if (state.activeNotesEpisode && state.activeNotesEpisode.guid === ep.guid) {
              renderNotesHtmlIntoModal(ep.content);
              loadEpisodeChapters(ep);
            }
          }
        })
        .catch(() => {});
    }
  }


  // Wire main popup Play button
  if (elements.btnNotesPlay) {
    syncShowNotesPlayButton(ep);
    elements.btnNotesPlay.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleEpisodePlayback(ep);
      syncShowNotesPlayButton(ep);
    };
  }

  const notesSpeedBtn = document.getElementById('btn-notes-speed');
  if (notesSpeedBtn) {
    notesSpeedBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof cyclePlaybackSpeed === 'function') {
        cyclePlaybackSpeed();
      } else {
        const speeds = [1.0, 1.25, 1.5, 1.75, 2.0, 0.8];
        let idx = speeds.indexOf(state.playbackSpeed) + 1;
        if (idx >= speeds.length) idx = 0;
        state.playbackSpeed = speeds[idx];
        storage.setItem('anypod_default_speed', String(state.playbackSpeed));
        if (elements.audio) elements.audio.playbackRate = state.playbackSpeed;
      }
      syncShowNotesPlayButton(ep);
    };
  }

  const notesSkipBack = document.getElementById('btn-notes-skip-back');
  if (notesSkipBack) {
    notesSkipBack.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const skipSec = state.skipIntervalSeconds || 15;
      const isCurrent = state.currentEpisode && state.currentEpisode.guid === ep.guid;
      if (isCurrent && state.activeEngine === 'audio' && elements.audio) {
        elements.audio.currentTime = Math.max(0, (elements.audio.currentTime || 0) - skipSec);
      } else {
        const saved = state.playbackPositions[ep.guid];
        const nextPos = Math.max(0, (saved ? saved.position : 0) - skipSec);
        state.playbackPositions[ep.guid] = { ...(saved || {}), position: nextPos, updatedAt: Date.now() };
      }
      syncShowNotesPlayButton(ep);
    };
  }

  const notesSkipFwd = document.getElementById('btn-notes-skip-fwd');
  if (notesSkipFwd) {
    notesSkipFwd.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const skipSec = state.skipIntervalSeconds || 15;
      const isCurrent = state.currentEpisode && state.currentEpisode.guid === ep.guid;
      if (isCurrent && state.activeEngine === 'audio' && elements.audio) {
        const dur = elements.audio.duration || Infinity;
        elements.audio.currentTime = Math.min(dur, (elements.audio.currentTime || 0) + skipSec);
      } else {
        const saved = state.playbackPositions[ep.guid];
        const nextPos = (saved ? saved.position : 0) + skipSec;
        state.playbackPositions[ep.guid] = { ...(saved || {}), position: nextPos, updatedAt: Date.now() };
      }
      syncShowNotesPlayButton(ep);
    };
  }

  const notesQueueBtn = document.getElementById('btn-notes-queue');
  if (notesQueueBtn) {
    notesQueueBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof isEpisodeQueued === 'function' && isEpisodeQueued(ep.guid)) {
        if (typeof removeFromQueue === 'function') removeFromQueue(ep.guid);
      } else if (typeof addToQueue === 'function') {
        addToQueue(ep);
      }
      syncShowNotesPlayButton(ep);
    };
  }

  const notesPlayedBtn = document.getElementById('btn-notes-mark-played');
  if (notesPlayedBtn) {
    notesPlayedBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof toggleEpisodePlayed === 'function') {
        toggleEpisodePlayed(ep);
      }
      syncShowNotesPlayButton(ep);
    };
  }

  const scrubberTrack = document.getElementById('notes-scrubber-track');
  if (scrubberTrack) {
    scrubberTrack.onclick = (e) => {
      e.stopPropagation();
      const rect = scrubberTrack.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const isCurrent = state.currentEpisode && state.currentEpisode.guid === ep.guid;
      let dur = 0;
      if (isCurrent && state.activeEngine === 'audio' && elements.audio && Number.isFinite(elements.audio.duration)) {
        dur = elements.audio.duration;
      } else if (ep.duration && typeof parseDurationSeconds === 'function') {
        dur = parseDurationSeconds(ep.duration) || 0;
      }
      if (dur > 0) {
        const targetSec = ratio * dur;
        if (isCurrent && state.activeEngine === 'audio' && elements.audio) {
          elements.audio.currentTime = targetSec;
        } else {
          state.playbackPositions[ep.guid] = { position: targetSec, completed: false, updatedAt: Date.now() };
          toggleEpisodePlayback(ep);
        }
        syncShowNotesPlayButton(ep);
      }
    };
  }

  loadEpisodeChapters(ep);
  updateShowNotesTabsVisibility(ep);
  switchShowNotesTab(defaultTab);
  elements.showNotesModal.classList.remove('hidden');
  window.history.pushState({ modal: 'showNotes' }, '', window.location.hash);
}

function closeShowNotes() {
  state.activeNotesEpisode = null;

  if (window.history.state && window.history.state.modal) {
    window.history.back();
  } else if (elements.showNotesModal) {
    elements.showNotesModal.classList.add('hidden');
  }
}

// ─────────────────────────────────────────────────────────────────────────
// PODCASTING 2.0 & FALLBACK CHAPTERS SUBSYSTEM
// ─────────────────────────────────────────────────────────────────────────

function extractChaptersFromShowNotes(rawText) {
  if (!rawText) return [];
  const chapters = [];
  const lines = rawText.split(/\r?\n/);
  const timeRegex = /\b(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)\b/;

  for (let line of lines) {
    const cleanLine = line.replace(/<[^>]+>/g, ' ').trim();
    const match = cleanLine.match(timeRegex);
    if (match) {
      const h = match[1] ? parseInt(match[1], 10) : 0;
      const m = parseInt(match[2], 10);
      const s = parseInt(match[3], 10);
      const totalSec = (h * 3600) + (m * 60) + s;

      let title = cleanLine.replace(match[0], '').replace(/^[\s\-–—:|.]+/, '').replace(/[\s\-–—:|.]+$/, '').trim();
      if (!title) title = `Chapter at ${match[0]}`;

      chapters.push({
        startTime: totalSec,
        title: title,
        img: '',
        url: '',
        source: 'show-notes'
      });
    }
  }

  chapters.sort((a, b) => a.startTime - b.startTime);
  const unique = [];
  for (const ch of chapters) {
    if (unique.length === 0 || unique[unique.length - 1].startTime !== ch.startTime) {
      unique.push(ch);
    }
  }
  return unique;
}

/**
 * Lightweight Client-Side ID3v2 CHAP & CTOC binary frame parser.
 * Extracts embedded chapter markers from audio container headers (first 64 KB).
 */
function parseId3v2Chapters(buffer) {
  if (!buffer || buffer.byteLength < 10) return [];
  const u8 = new Uint8Array(buffer);
  if (u8[0] !== 0x49 || u8[1] !== 0x44 || u8[2] !== 0x33) return []; // Must start with "ID3"
  const version = u8[3];
  if (version < 3) return []; // Require ID3v2.3+

  const tagSize = ((u8[6] & 0x7F) << 21) | ((u8[7] & 0x7F) << 14) | ((u8[8] & 0x7F) << 7) | (u8[9] & 0x7F);
  const maxPos = Math.min(u8.byteLength, tagSize + 10);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  const chapters = [];
  let pos = 10;

  function decodeText(bytes, encoding) {
    if (!bytes || bytes.length === 0) return '';
    try {
      if (encoding === 0) return new TextDecoder('iso-8859-1').decode(bytes);
      if (encoding === 1) return new TextDecoder('utf-16').decode(bytes);
      if (encoding === 2) return new TextDecoder('utf-16be').decode(bytes);
      if (encoding === 3) return new TextDecoder('utf-8').decode(bytes);
    } catch (_) {}
    try { return new TextDecoder('utf-8').decode(bytes); } catch (_) { return ''; }
  }

  while (pos + 10 <= maxPos) {
    if (u8[pos] === 0) break; // Padding reached
    const frameId = String.fromCharCode(u8[pos], u8[pos + 1], u8[pos + 2], u8[pos + 3]);
    let frameSize = 0;
    if (version === 4) {
      frameSize = ((u8[pos + 4] & 0x7F) << 21) | ((u8[pos + 5] & 0x7F) << 14) | ((u8[pos + 6] & 0x7F) << 7) | (u8[pos + 7] & 0x7F);
    } else {
      frameSize = view.getUint32(pos + 4, false);
    }

    if (frameSize <= 0 || pos + 10 + frameSize > u8.byteLength) break;

    if (frameId === 'CHAP') {
      let subPos = pos + 10;
      const frameEnd = subPos + frameSize;

      // Element ID (null-terminated string)
      let elemIdEnd = subPos;
      while (elemIdEnd < frameEnd && u8[elemIdEnd] !== 0) {
        elemIdEnd++;
      }
      const elementId = decodeText(u8.subarray(subPos, elemIdEnd), 0);
      subPos = elemIdEnd + 1; // skip null byte

      if (subPos + 16 <= frameEnd) {
        const startMs = view.getUint32(subPos, false);
        const endMs = view.getUint32(subPos + 4, false);
        subPos += 16; // skip startMs(4), endMs(4), startOffset(4), endOffset(4)

        let title = '';
        let url = '';

        // Parse nested sub-frames within CHAP (e.g. TIT2, WXXX)
        while (subPos + 10 <= frameEnd && u8[subPos] !== 0) {
          const subId = String.fromCharCode(u8[subPos], u8[subPos + 1], u8[subPos + 2], u8[subPos + 3]);
          let subSize = 0;
          if (version === 4) {
            subSize = ((u8[subPos + 4] & 0x7F) << 21) | ((u8[subPos + 5] & 0x7F) << 14) | ((u8[subPos + 6] & 0x7F) << 7) | (u8[subPos + 7] & 0x7F);
          } else {
            subSize = view.getUint32(subPos + 4, false);
          }
          if (subSize <= 0 || subPos + 10 + subSize > frameEnd) break;

          const subContent = u8.subarray(subPos + 10, subPos + 10 + subSize);
          if (subId === 'TIT2' && subContent.length > 1) {
            const enc = subContent[0];
            title = decodeText(subContent.subarray(1), enc).replace(/\0+$/, '').trim();
          } else if ((subId === 'WXXX' || subId === 'WOAR') && subContent.length > 1) {
            url = decodeText(subContent.subarray(1), 0).replace(/\0+$/, '').trim();
          }

          subPos += 10 + subSize;
        }

        chapters.push({
          id: chapters.length,
          startTime: startMs / 1000,
          endTime: endMs > startMs ? endMs / 1000 : 0,
          title: title || elementId || `Chapter ${chapters.length + 1}`,
          url: url || '',
          img: '',
          source: 'id3v2'
        });
      }
    }

    pos += 10 + frameSize;
  }

  return chapters;
}

let _chaptersLoadRequestId = 0;

async function loadEpisodeChapters(episode) {
  if (!episode) return;
  const reqId = ++_chaptersLoadRequestId;
  const isStillRelevant = () => {
    if (reqId !== _chaptersLoadRequestId) return false;
    const isPlayingMatch = Boolean(state.currentEpisode && state.currentEpisode.guid === episode.guid);
    const isNotesMatch = Boolean(state.activeNotesEpisode && state.activeNotesEpisode.guid === episode.guid);
    return isPlayingMatch || isNotesMatch;
  };

  const isInitialPlayingEp = Boolean(state.currentEpisode && state.currentEpisode.guid === episode.guid);
  if (isInitialPlayingEp) {
    state.episodeChapters = [];
    state.currentChapter = null;
    if (elements.playerChapterBar) elements.playerChapterBar.classList.add('hidden');
  }

  let chapters = [];
  let source = '';

  // 1. TIER 1: Podcasting 2.0 <podcast:chapters> JSON
  if (episode.chaptersUrl) {
    try {
      let json = null;
      let chapHost = '';
      try { chapHost = new URL(episode.chaptersUrl).hostname; } catch (_) {}
      const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
      const isHttpOnHttps = isHttps && episode.chaptersUrl.startsWith('http://');
      const isNoCors = (typeof KNOWN_NO_CORS_HOSTS !== 'undefined' && KNOWN_NO_CORS_HOSTS.has(chapHost)) ||
                       (typeof getCachedNoCorsHosts === 'function' && getCachedNoCorsHosts().has(chapHost));

      // 1a. Try direct client fetch first (0 Cloudflare Worker requests) if host is not known to block CORS
      if (!isHttpOnHttps && !isNoCors) {
        try {
          const directRes = await fetch(episode.chaptersUrl, {
            signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(6000) : undefined
          });
          if (!isStillRelevant()) return;
          if (directRes.ok) {
            json = await directRes.json();
            if (!isStillRelevant()) return;
          }
        } catch (err) {
          if (!isStillRelevant()) return;
          if (chapHost && typeof rememberNoCorsHost === 'function') rememberNoCorsHost(chapHost, err);
        }
      }

      // 1b. Fallback to Cloudflare proxy only if direct fetch was blocked
      if (!json) {
        const proxyUrl = `/api/chapters-proxy?url=${encodeURIComponent(episode.chaptersUrl)}`;
        const res = await fetch(proxyUrl);
        if (!isStillRelevant()) return;
        if (res.ok) {
          json = await res.json();
          if (!isStillRelevant()) return;
        }
      }

      if (json && Array.isArray(json.chapters) && json.chapters.length > 0) {
        chapters = json.chapters.map((c, i) => {
          const start = typeof c.startTime === 'number' ? c.startTime : parseDurationSeconds(String(c.startTime || 0));
          const end = typeof c.endTime === 'number' ? c.endTime : (c.endTime ? parseDurationSeconds(String(c.endTime)) : 0);
          return {
            id: i,
            startTime: start,
            endTime: end,
            title: (c.title || `Chapter ${i + 1}`).trim(),
            img: c.img || '',
            url: c.url || '',
            source: 'podcast:chapters'
          };
        });
        source = 'Podcasting 2.0';
      }
    } catch (err) {
      console.warn('[Chapters] Failed to fetch Podcasting 2.0 chapters:', err);
    }
  }

  if (!isStillRelevant()) return;

  // 2. TIER 2: ID3v2 Embedded Binary Chapters (Stream probe first 64 KB via Range: bytes=0-65535)
  // Skip while tab is hidden so background auto-advances never trigger extra Cloudflare Worker probes.
  if (!chapters.length && !document.hidden && episode.audioUrl && !episode.isYouTube && !episode.audioUrl.includes('youtube.com') && !episode.audioUrl.includes('youtu.be')) {
    try {
      let arrayBuf = null;
      // 2a. Direct stream range probe
      try {
        const directProbe = await fetch(episode.audioUrl, {
          headers: { 'Range': 'bytes=0-65535' },
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(4000) : undefined
        });
        if (!isStillRelevant()) return;
        if (directProbe.ok || directProbe.status === 206) {
          arrayBuf = await directProbe.arrayBuffer();
          if (!isStillRelevant()) return;
        }
      } catch (_) {
        if (!isStillRelevant()) return;
      }

      if (!arrayBuf) {
        const cleanProbeUrl = typeof resolvePlayableAudioUrl === 'function' ? resolvePlayableAudioUrl(episode) : episode.audioUrl;
        const proxyProbeUrl = `/api/audio-proxy?url=${encodeURIComponent(cleanProbeUrl)}`;
        const proxyProbe = await fetch(proxyProbeUrl, {
          headers: { 'Range': 'bytes=0-65535' },
          signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(5000) : undefined
        });
        if (!isStillRelevant()) return;
        if (proxyProbe.ok || proxyProbe.status === 206) {
          arrayBuf = await proxyProbe.arrayBuffer();
          if (!isStillRelevant()) return;
        }
      }

      if (arrayBuf) {
        const id3Chapters = parseId3v2Chapters(arrayBuf);
        if (id3Chapters && id3Chapters.length > 0) {
          chapters = id3Chapters;
          source = 'ID3v2 (Forecast)';
        }
      }
    } catch (err) {
      console.warn('[Chapters] ID3v2 stream probe skipped or failed:', err);
    }
  }

  if (!isStillRelevant()) return;

  // 3. TIER 3: Fallback to Show Notes Regex Timestamps
  if (!chapters.length) {
    const rawNotes = episode.content || episode.description || '';
    const fallbackChapters = extractChaptersFromShowNotes(rawNotes);
    if (fallbackChapters.length > 0) {
      chapters = fallbackChapters.map((c, i) => ({
        id: i,
        startTime: c.startTime,
        endTime: 0,
        title: c.title,
        img: '',
        url: '',
        source: 'show-notes'
      }));
      source = 'Show Notes';
    }
  }

  // 4. Compute chapter endTimes if not provided
  if (chapters.length > 0) {
    chapters.sort((a, b) => a.startTime - b.startTime);
    const totalDur = episode.duration ? parseDurationSeconds(episode.duration) : 0;
    for (let i = 0; i < chapters.length; i++) {
      if (!chapters[i].endTime || chapters[i].endTime <= chapters[i].startTime) {
        chapters[i].endTime = (i < chapters.length - 1) ? chapters[i + 1].startTime : totalDur;
      }
    }
  }

  const isCurrentPlayingEp = Boolean(state.currentEpisode && state.currentEpisode.guid === episode.guid);
  const isOpenNotesEp = Boolean(state.activeNotesEpisode && state.activeNotesEpisode.guid === episode.guid);

  if (isCurrentPlayingEp) {
    state.episodeChapters = chapters;
  }

  // 4. Update UI
  if (isOpenNotesEp || isCurrentPlayingEp) {
    updateChaptersTabBadge(source, chapters);
    renderChaptersTab(chapters);
  }

  if (isCurrentPlayingEp) {
    renderChapterTicksOnWaveform();
    // 5. Assert current chapter
    const curTime = (state.activeEngine === 'audio' && elements.audio) ? (elements.audio.currentTime || 0) : 0;
    updateActiveChapter(curTime);
  }
}

function updateChaptersTabBadge(source = '', chapters = state.episodeChapters) {
  const hasChapters = chapters.length > 0;
  if (elements.tabBtnChapters) {
    elements.tabBtnChapters.classList.toggle('hidden', !hasChapters);
  }
  updateShowNotesTabsVisibility(state.activeNotesEpisode);
  if (elements.chaptersSourcePill) {
    if (hasChapters) {
      elements.chaptersSourcePill.textContent = `${chapters.length}`;
      elements.chaptersSourcePill.classList.remove('hidden');
      elements.chaptersSourcePill.title = source ? `Source: ${source}` : '';
    } else {
      elements.chaptersSourcePill.classList.add('hidden');
    }
  }
  if (elements.chaptersSourceLabel && source) {
    elements.chaptersSourceLabel.textContent = source === 'Podcasting 2.0' ? 'Podcasting 2.0 Chapters' : 'Show Notes Timestamps';
  }
  if (elements.chaptersCountText) {
    elements.chaptersCountText.textContent = hasChapters ? `${chapters.length} chapters` : '';
  }
}

function renderChaptersTab(chapters = state.episodeChapters || []) {
  const listEl = elements.chaptersList;
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!chapters.length) {
    listEl.innerHTML = '<div style="padding:1.5rem; text-align:center; color:var(--text-muted); font-size:0.85rem;">No chapters available for this episode.</div>';
    return;
  }

  chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    const isActive = state.currentChapter && state.currentChapter.startTime === ch.startTime;
    row.className = `chapter-row ${isActive ? 'is-active' : ''}`;
    row.dataset.index = idx;
    row.dataset.start = ch.startTime;

    const durText = (ch.endTime && ch.endTime > ch.startTime)
      ? `(${formatTime(ch.endTime - ch.startTime)})`
      : '';

    const thumbHtml = ch.img
      ? `<img class="chapter-thumb" src="${escapeHtml(ch.img)}" alt="" onerror="this.style.display='none'">`
      : '';

    const isSafeUrl = typeof ch.url === 'string' && /^https?:\/\//i.test(ch.url.trim());
    const safeChapterUrl = isSafeUrl ? escapeHtml(ch.url.trim()) : '';
    const linkHtml = safeChapterUrl
      ? `<a href="${safeChapterUrl}" target="_blank" rel="noopener noreferrer" class="chapter-link-btn" title="Open chapter link" onclick="event.stopPropagation()">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
         </a>`
      : '';

    row.innerHTML = `
      <div class="chapter-left">
        <span class="chapter-idx">${idx + 1}</span>
        ${thumbHtml}
        <div class="chapter-meta">
          <div class="chapter-title">${escapeHtml(ch.title)}</div>
          <div class="chapter-times">
            <span>${formatTime(ch.startTime)}</span>
            ${durText ? `<span>${durText}</span>` : ''}
            ${isActive ? '<span class="active-badge">playing</span>' : ''}
          </div>
        </div>
      </div>
      <div class="chapter-actions">
        ${linkHtml}
      </div>
    `;

    row.addEventListener('click', () => {
      seekToExactTime(ch.startTime);
      if (state.playbackStatus !== 'playing') playCurrentEngine();
    });

    listEl.appendChild(row);
  });
}

function renderChapterTicksOnWaveform() {
  const ticksWrap = elements.waveformChapterTicks;
  if (!ticksWrap) return;

  ticksWrap.innerHTML = '';
  const chapters = state.episodeChapters || [];
  const dur = (elements.audio?.duration && isFinite(elements.audio.duration) && elements.audio.duration > 0)
    ? elements.audio.duration
    : (state.episodeTimeline.duration || (state.currentEpisode?.duration ? parseDurationSeconds(state.currentEpisode.duration) : 0));

  if (!chapters.length || !dur) {
    ticksWrap.classList.add('hidden');
    return;
  }

  ticksWrap.classList.remove('hidden');
  chapters.forEach(ch => {
    if (ch.startTime > 0 && ch.startTime < dur) {
      const pct = (ch.startTime / dur) * 100;
      const tick = document.createElement('div');
      tick.className = 'waveform-chapter-tick';
      tick.style.left = `${pct}%`;
      tick.title = `${formatTime(ch.startTime)} - ${ch.title}`;
      ticksWrap.appendChild(tick);
    }
  });
}

function updateActiveChapter(currentTime) {
  if (!state.episodeChapters || state.episodeChapters.length === 0) {
    if (elements.playerChapterBar) elements.playerChapterBar.classList.add('hidden');
    return;
  }

  const cur = typeof currentTime === 'number' ? currentTime : (elements.audio?.currentTime || 0);
  const chapters = state.episodeChapters;
  let active = null;

  for (let i = chapters.length - 1; i >= 0; i--) {
    if (cur >= chapters[i].startTime) {
      active = chapters[i];
      break;
    }
  }
  if (!active) active = chapters[0];

  if (state.currentChapter !== active) {
    state.currentChapter = active;

    // 1. Update Player bar label
    if (elements.playerChapterBar && elements.playerChapterTitle) {
      elements.playerChapterTitle.textContent = active.title;
      elements.playerChapterBar.classList.remove('hidden');
    }

    // 2. Dynamic Chapter Artwork Swap
    if (active.img) {
      if (elements.playerArtwork) elements.playerArtwork.src = active.img;
      if (state.currentEpisode && state._activeChapterImg !== active.img) {
        state._activeChapterImg = active.img;
        syncMediaSession({ ...state.currentEpisode, artwork: active.img }, true);
      }
    } else if (state.currentEpisode) {
      if (elements.playerArtwork) elements.playerArtwork.src = state.currentEpisode.artwork || FALLBACK_ARTWORK;
      if (state._activeChapterImg) {
        state._activeChapterImg = null;
        syncMediaSession(state.currentEpisode, true);
      }
    }

    // 3. Highlight row in chapters list
    if (elements.chaptersList) {
      const rows = elements.chaptersList.querySelectorAll('.chapter-row');
      rows.forEach((r, idx) => {
        const isRowActive = (chapters[idx] && chapters[idx].startTime === active.startTime);
        r.classList.toggle('is-active', isRowActive);
        const badge = r.querySelector('.active-badge');
        if (isRowActive && !badge) {
          const times = r.querySelector('.chapter-times');
          if (times) {
            const b = document.createElement('span');
            b.className = 'active-badge';
            b.textContent = 'playing';
            times.appendChild(b);
          }
        } else if (!isRowActive && badge) {
          badge.remove();
        }
      });
    }
  }
}

function setupProgressTrackInteractivity(progressTrack, card, ep, context = null) {
  if (!progressTrack) return;
  let isDragging = false;
  let trackRect = null;

  const handleScrub = (clientX, commit) => {
    if (!trackRect) trackRect = progressTrack.getBoundingClientRect();
    if (trackRect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - trackRect.left) / trackRect.width));
    const pct = Math.round(ratio * 100);
    const fillEl = progressTrack.querySelector('.ep-progress-fill');
    if (fillEl) fillEl.style.width = `${pct}%`;

    let totalDur = 0;
    if (state.currentEpisode && state.currentEpisode.guid === ep.guid) {
      if (state.activeEngine === 'audio' && elements.audio.duration && !isNaN(elements.audio.duration) && isFinite(elements.audio.duration)) {
        totalDur = elements.audio.duration;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getDuration) {
        totalDur = state.ytPlayer.getDuration() || 0;
      }
    }
    if (!totalDur && ep.duration) {
      totalDur = parseDurationSeconds(ep.duration);
    }

    if (totalDur > 0) {
      const targetTime = Math.round(ratio * totalDur);
      const resumeBadge = card.querySelector('.ep-resume-time');
      if (resumeBadge) resumeBadge.textContent = `• ${typeof t === 'function' ? t('ui.resumes_at', { time: formatTime(targetTime) }) : `resumes at ${formatTime(targetTime)}`}`;

      if (commit) {
        state.playbackPositions[ep.guid] = {
          position: targetTime,
          completed: false,
          lastListenedAt: Math.floor(Date.now() / 1000)
        };
        savePositionsToStorage();

        if (state.currentEpisode && state.currentEpisode.guid === ep.guid) {
          if (state.activeEngine === 'audio') {
            elements.audio.currentTime = targetTime;
            if (elements.audio.paused) {
              elements.audio.play().catch(() => {});
              state.playbackStatus = 'playing';
              syncPlaybackButtons();
            }
          } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.seekTo) {
            state.ytPlayer.seekTo(targetTime, true);
            state.ytPlayer.playVideo();
            state.playbackStatus = 'playing';
            syncPlaybackButtons();
          }
        } else {
          playEpisode(ep, targetTime, context);
        }
      }
    } else if (commit) {
      if (!state.currentEpisode || state.currentEpisode.guid !== ep.guid) {
        playEpisode(ep, null, context);
      } else if (state.activeEngine === 'audio' && elements.audio.paused) {
        elements.audio.play().catch(() => {});
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.playVideo) {
        state.ytPlayer.playVideo();
        state.playbackStatus = 'playing';
        syncPlaybackButtons();
      }
    }
  };

  progressTrack.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    isDragging = true;
    trackRect = progressTrack.getBoundingClientRect();
    try { progressTrack.setPointerCapture(e.pointerId); } catch (_) {}
    handleScrub(e.clientX, false);
  });

  progressTrack.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    e.stopPropagation();
    handleScrub(e.clientX, false);
  });

  progressTrack.addEventListener('pointerup', (e) => {
    if (!isDragging) return;
    e.stopPropagation();
    isDragging = false;
    try { progressTrack.releasePointerCapture(e.pointerId); } catch (_) {}
    handleScrub(e.clientX, true);
    trackRect = null;
  });

  progressTrack.addEventListener('pointercancel', (e) => {
    if (!isDragging) return;
    isDragging = false;
    trackRect = null;
    try { progressTrack.releasePointerCapture(e.pointerId); } catch (_) {}
  });

  progressTrack.addEventListener('click', (e) => {
    e.stopPropagation();
  });
}

function closeAllCardMoreMenus(exceptDropdown = null) {
  document.querySelectorAll('.ep-more-dropdown:not(.hidden)').forEach(menu => {
    if (menu === exceptDropdown) return;
    menu.classList.add('hidden');
    menu.classList.remove('drop-up', 'align-right');
    const card = menu.closest('.episode-card, .feed-card, .catalog-show-card');
    if (card) card.classList.remove('menu-open');
    const btn = menu.parentElement?.querySelector('.btn-more-ep');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  });
  const feedDropdown = document.getElementById('feed-more-dropdown');
  if (feedDropdown && feedDropdown !== exceptDropdown && !feedDropdown.classList.contains('hidden')) {
    feedDropdown.classList.add('hidden');
    const feedMoreBtn = document.getElementById('btn-feed-more');
    if (feedMoreBtn) feedMoreBtn.setAttribute('aria-expanded', 'false');
  }
}

function positionCardMoreMenu(triggerBtn, dropdown) {
  if (!triggerBtn || !dropdown) return;
  dropdown.classList.remove('drop-up', 'align-right');
  const btnRect = triggerBtn.getBoundingClientRect();
  const menuRect = dropdown.getBoundingClientRect();
  let effectiveBottom = window.innerHeight || 800;
  const dock = document.getElementById('bottom-action-dock');
  if (dock && !dock.classList.contains('dock-hidden')) {
    const dRect = dock.getBoundingClientRect();
    if (dRect.height > 0 && dRect.top < effectiveBottom) effectiveBottom = dRect.top;
  }
  const playerBar = document.querySelector('.player-bar');
  if (playerBar && playerBar.classList.contains('active-episode')) {
    const pRect = playerBar.getBoundingClientRect();
    if (pRect.height > 0 && pRect.top < effectiveBottom) effectiveBottom = pRect.top;
  }
  const needsFlipUp = (btnRect.bottom + menuRect.height + 12 > effectiveBottom) && (btnRect.top - menuRect.height - 12 >= 60);
  if (needsFlipUp) {
    dropdown.classList.add('drop-up');
  }
  if (btnRect.left + menuRect.width > (window.innerWidth || 1200) - 12) {
    dropdown.classList.add('align-right');
  }
}

function resolveCardVariant(context) {
  const v = context && context.variant ? context.variant : (context && context.type);
  if (v === 'favorites') return 'favorites';
  if (v === 'downloads') return 'downloads';
  return 'feed';
}

function buildCollectionPrimarySlotHtml(ep, variant) {
  const isFav = isEpisodeFavorited(ep.guid);
  const isDownloaded = !!state.downloadedEpisodes[ep.guid];
  const removeFavLabel = typeof t === 'function' ? t('card.remove_favorites') : 'Remove from favorites';
  const favBtn = `
          <button type="button" class="btn-collection-action btn-collection-fav is-favorited" aria-label="${escapeHtml(removeFavLabel)}" title="${escapeHtml(removeFavLabel)}">
            ${CARD_ICONS.HEART_FILLED}
          </button>
  `;
  const dlBtn = `
          <button type="button" class="btn-collection-action btn-collection-dl is-downloaded" aria-label="Remove download" title="Remove download">
            <span class="icon-dl-rest">${CARD_ICONS.DOWNLOADED}</span>
            <span class="icon-dl-hover">${CARD_ICONS.TRASH}</span>
          </button>
  `;
  if (variant === 'favorites') {
    return (isFav && isDownloaded) ? `${favBtn}${dlBtn}` : favBtn;
  }
  if (variant === 'downloads') {
    return (isDownloaded && isFav) ? `${favBtn}${dlBtn}` : dlBtn;
  }
  return '';
}

function bindCollectionActionButtons(card) {
  const colFavBtn = card.querySelector('.btn-collection-fav');
  if (colFavBtn) {
    colFavBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetEp = card._ep;
      if (!targetEp) return;
      const titleText = targetEp.title || 'this episode';
      openConfirmDialog({
        title: typeof t === 'function' ? t('confirm.remove_fav_title') : 'Remove from Favorites',
        message: typeof t === 'function' ? t('confirm.remove_fav_msg', { title: titleText }) : `Remove "${titleText}" from your Favorites?`,
        actionLabel: typeof t === 'function' ? t('confirm.remove') : 'Remove',
        onConfirm: () => {
          toggleFavoriteEpisode(targetEp);
        }
      });
    });
  }
  const colDlBtn = card.querySelector('.btn-collection-dl');
  if (colDlBtn) {
    colDlBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetEp = card._ep;
      if (!targetEp) return;
      const titleText = targetEp.title || 'this episode';
      openConfirmDialog({
        title: typeof t === 'function' ? t('confirm.remove_dl_title') : 'Remove Download',
        message: typeof t === 'function' ? t('confirm.remove_dl_msg', { title: titleText }) : `Delete the offline download for "${titleText}"?`,
        actionLabel: typeof t === 'function' ? t('confirm.remove') : 'Remove',
        onConfirm: () => {
          removeDownloadedEpisode(targetEp.guid);
        }
      });
    });
  }
}

function formatCardDownloadSize(ep) {
  const bytes = Number(ep?.sizeBytes ?? ep?.size) || 0;
  if (bytes <= 0) return '';
  if (window.AnypodShared && typeof window.AnypodShared.formatBytes === 'function') {
    return window.AnypodShared.formatBytes(bytes);
  }
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

if (typeof document !== 'undefined' && !window._cardMoreMenusWired) {
  window._cardMoreMenusWired = true;
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.ep-more-menu-wrap') && !e.target.closest('.feed-more-menu-wrap')) {
      closeAllCardMoreMenus();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllCardMoreMenus();
    }
  });
}

function createEpisodeCard(ep, context = null, cardIndex = 0) {
  const variant = resolveCardVariant(context);
  const isCollectionVariant = variant === 'favorites' || variant === 'downloads';
  const isCurrentlyActive = state.currentEpisode && state.currentEpisode.guid === ep.guid;
  const isPlaying = isCurrentlyActive && state.playbackStatus === 'playing';
  const isLoading = isCurrentlyActive && state.playbackStatus === 'loading';
  const isQueued = isEpisodeQueued(ep.guid);

  const savedPos = state.playbackPositions[ep.guid];
  const isCompleted = savedPos && (savedPos.completed === 1 || savedPos.completed === true);
  const showPlayedDimming = Boolean(isCompleted && !isCollectionVariant);
  const hasProgress = (isCurrentlyActive || (savedPos && savedPos.position > 0)) && !isCompleted;
  const curPos = isCurrentlyActive ? ((state.activeEngine === 'audio' ? elements.audio.currentTime : (state.ytPlayer && state.ytPlayer.getCurrentTime ? state.ytPlayer.getCurrentTime() : 0)) || (savedPos ? savedPos.position : 0)) : (savedPos ? savedPos.position : 0);
  const resumeTimeStr = hasProgress ? (typeof t === 'function' ? t('ui.resumes_at', { time: formatTime(curPos) }) : `resumes at ${formatTime(curPos)}`) : '';

  const showProgressTrack = (context && context.type === 'continue') ? (isCurrentlyActive && !isCompleted) : hasProgress;
  let progressTrackHtml = '';
  if (showProgressTrack) {
    let durSec = 0;
    if (isCurrentlyActive) {
      if (state.activeEngine === 'audio' && elements.audio.duration && !isNaN(elements.audio.duration) && isFinite(elements.audio.duration)) {
        durSec = elements.audio.duration;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getDuration) {
        durSec = state.ytPlayer.getDuration();
      }
    }
    if (!durSec && ep.duration) {
      durSec = parseDurationSeconds(ep.duration);
    }
    let progressPct = 0;
    if (durSec > 0) {
      progressPct = Math.min(100, Math.max(1, Math.round((curPos / durSec) * 100)));
    } else {
      progressPct = 5;
    }
    progressTrackHtml = `<div class="ep-progress-track" title="Click or scrub to resume at any point"><div class="ep-progress-fill" style="width: ${progressPct}%"></div></div>`;
  }

  const card = document.createElement('div');
  card.className = `episode-card ${isCurrentlyActive ? 'playing' : ''} ${showPlayedDimming ? 'is-played' : ''}`;
  card.dataset.guid = ep.guid;
  card.dataset.cardKey = ep.guid;
  card.dataset.variant = variant;
  card._ep = ep;
  card._context = context;
  card._titleText = ep.title || '';
  card._podText = ep.isYouTube ? 'YouTube' : (ep.podcastTitle || '');
  card._searchQ = state.searchQuery || '';

  const dateInput = ep.timestamp || ep.pubDate;
  const humanDate = dateInput ? formatHumanRelativeDate(dateInput) : 'Unknown date';
  const fullDate = dateInput ? new Date(dateInput).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  const formattedDuration = ep.duration ? formatEpisodeDuration(ep.duration) : '';
  const formattedSize = variant === 'downloads' ? formatCardDownloadSize(ep) : '';

  let btnHtml = CARD_ICONS.PLAY;
  let btnTitle = 'Play';
  if (isLoading) {
    btnHtml = CARD_ICONS.SPINNER;
    btnTitle = 'Loading...';
  } else if (isPlaying) {
    btnHtml = CARD_ICONS.PAUSE;
    btnTitle = 'Pause';
  }

  const isDownloaded = !!state.downloadedEpisodes[ep.guid];
  const isDownloading = state.downloadingGuids.has(ep.guid);
  let dlIcon = CARD_ICONS.DOWNLOAD;
  let dlTitle = typeof t === 'function' ? t('card.download_offline') : 'Download for offline';
  if (isDownloading) {
    dlIcon = CARD_ICONS.DOWNLOAD_SPINNER;
    dlTitle = 'Downloading...';
  } else if (isDownloaded) {
    dlIcon = CARD_ICONS.TRASH;
    dlTitle = 'Remove download';
  }

  const isFav = isEpisodeFavorited(ep.guid);
  const favLabel = isFav
    ? (typeof t === 'function' ? t('card.remove_favorites') : 'Remove from favorites')
    : (typeof t === 'function' ? t('card.add_favorites') : 'Add to favorites');
  const favBtnHtml = `
    <button type="button" class="ep-more-item btn-fav-ep ${isFav ? 'is-favorited' : ''}" role="menuitem" title="${favLabel}">
      <span class="ep-more-item-icon">${isFav ? CARD_ICONS.HEART_FILLED : CARD_ICONS.HEART}</span>
      <span class="ep-more-item-label">${favLabel}</span>
    </button>
  `;

  const downloadBtnHtml = ep.isYouTube ? '' : `
    <button type="button" class="ep-more-item btn-download-ep ${isDownloaded ? 'is-downloaded' : ''} ${isDownloading ? 'is-downloading' : ''}" role="menuitem" title="${dlTitle}">
      <span class="ep-more-item-icon">${dlIcon}</span>
      <span class="ep-more-item-label">${dlTitle}</span>
    </button>
  `;

  const mobileMarkPlayedMenuHtml = isCollectionVariant ? '' : `
              <button type="button" class="ep-more-item ep-more-item--mobile-only" data-proxy=".btn-mark-played" role="menuitem">
                <span class="ep-more-item-icon">${isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK}</span>
                <span class="ep-more-item-label">${isCompleted ? 'Mark as Unplayed' : 'Mark as Played'}</span>
              </button>
  `;

  let primarySlotHtml = `
          <button type="button" class="btn-mark-played ${isCompleted ? 'is-completed' : ''}" title="${isCompleted ? 'Mark as Unplayed' : 'Mark as Played'}">
            ${isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK}
          </button>
  `;
  if (isCollectionVariant) {
    primarySlotHtml = buildCollectionPrimarySlotHtml(ep, variant);
  }

  const artUrl = ep.artwork || FALLBACK_ARTWORK;
  const imgLoadingAttr = cardIndex < 5
    ? 'loading="eager" fetchpriority="high"'
    : (cardIndex < 15 ? 'loading="eager"' : 'loading="lazy"');
  card.innerHTML = `
    <div class="episode-card-top">
      <img class="episode-artwork" src="${escapeHtml(artUrl)}" data-src="${escapeHtml(artUrl)}" alt="" ${imgLoadingAttr} width="76" height="76" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
      <div class="episode-header-info">
        ${(context && context.type === 'feed') ? '' : `<div class="episode-podcast-name">${ep.isYouTube ? 'YouTube' : highlightText(ep.podcastTitle, state.searchQuery)}</div>`}
        <div class="episode-title">${highlightText(ep.title, state.searchQuery)}</div>
      </div>
    </div>
    ${progressTrackHtml}
    <div class="episode-footer">
      <div class="episode-meta">
        <span title="${escapeHtml(fullDate)}" class="date-line">${escapeHtml(humanDate)}</span>
        ${formattedDuration ? `<span class="meta-sep">•</span><span class="episode-duration">${escapeHtml(formattedDuration)}</span>` : ''}
        ${formattedSize ? `<span class="meta-sep">•</span><span class="episode-size">${escapeHtml(formattedSize)}</span>` : ''}
        ${resumeTimeStr ? `<span class="ep-resume-time" title="Click to resume playback">• ${resumeTimeStr}</span>` : ''}
      </div>
      <div class="episode-footer-row">
        <div class="episode-card-actions">
          <div class="ep-more-menu-wrap">
            <button type="button" class="btn-more-ep" title="More options" aria-label="More options" aria-haspopup="true" aria-expanded="false">
              ${CARD_ICONS.MORE}
            </button>
            <div class="ep-more-dropdown hidden" role="menu">
              <button type="button" class="ep-more-item btn-notes-ep" role="menuitem">
                <span class="ep-more-item-icon">${CARD_ICONS.NOTES}</span>
                <span class="ep-more-item-label">Notes &amp; links</span>
              </button>
              <button type="button" class="ep-more-item ep-more-item--mobile-only" data-proxy=".btn-queue-ep" role="menuitem">
                <span class="ep-more-item-icon">${isQueued ? CARD_ICONS.QUEUE_ADDED : CARD_ICONS.QUEUE}</span>
                <span class="ep-more-item-label">${isQueued ? 'Remove from Up Next' : 'Add to Up Next'}</span>
              </button>
              ${mobileMarkPlayedMenuHtml}
              ${favBtnHtml}
              ${downloadBtnHtml}
              <button type="button" class="ep-more-item btn-transcript-ep" role="menuitem" style="${state.experimentalSettings.enableTranscript === false ? 'display:none;' : ''}">
                <span class="ep-more-item-icon">${CARD_ICONS.TRANSCRIPT}</span>
                <span class="ep-more-item-label">Transcript</span>
              </button>
              <button type="button" class="ep-more-item btn-share-ep" role="menuitem">
                <span class="ep-more-item-icon">${CARD_ICONS.SHARE}</span>
                <span class="ep-more-item-label">${typeof t === 'function' ? t('card.share_episode') : 'Share episode'}</span>
              </button>
              ${ep.feedUrl ? `
                <button type="button" class="ep-more-item btn-goto-podcast-ep" role="menuitem">
                  <span class="ep-more-item-icon">${CARD_ICONS.PODCAST}</span>
                  <span class="ep-more-item-label">${typeof t === 'function' ? t('card.goto_podcast') : 'Go to podcast'}</span>
                </button>
              ` : ''}
            </div>
          </div>
          <button type="button" class="btn-queue-ep ${isQueued ? 'is-queued' : ''}" title="${isQueued ? 'Remove from Up Next' : 'Add to Up Next'}">
            ${isQueued ? CARD_ICONS.QUEUE_ADDED : CARD_ICONS.QUEUE}
          </button>
          ${primarySlotHtml}
        </div>
        <button type="button" class="btn-play-ep" title="${btnTitle}">
          ${btnHtml}
        </button>
      </div>
    </div>
  `;

  const moreBtn = card.querySelector('.btn-more-ep');
  const moreDropdown = card.querySelector('.ep-more-dropdown');
  if (moreBtn && moreDropdown) {
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpening = moreDropdown.classList.contains('hidden');
      if (isOpening && window.AnypodPopovers && typeof window.AnypodPopovers.closeAll === 'function') {
        window.AnypodPopovers.closeAll(moreDropdown);
      } else {
        closeAllCardMoreMenus(moreDropdown);
      }
      moreDropdown.classList.toggle('hidden', !isOpening);
      card.classList.toggle('menu-open', isOpening);
      moreBtn.setAttribute('aria-expanded', String(isOpening));
      if (isOpening) {
        positionCardMoreMenu(moreBtn, moreDropdown);
      } else {
        moreDropdown.classList.remove('drop-up', 'align-right');
      }
    });
  }

  // Mobile-only menu entries forward to the (CSS-hidden) inline queue / played buttons.
  card.querySelectorAll('.ep-more-item[data-proxy]').forEach((item) => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      const target = card.querySelector(item.dataset.proxy);
      if (target) target.click();
    });
  });

  const notesBtn = card.querySelector('.btn-notes-ep');
  if (notesBtn) {
    notesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      openShowNotes(card._ep);
    });
  }

  const gotoPodBtn = card.querySelector('.btn-goto-podcast-ep');
  if (gotoPodBtn && ep.feedUrl) {
    gotoPodBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      openFeedDetail(card._ep.feedUrl);
    });
  }

  const titleEl = card.querySelector('.episode-title');
  if (titleEl) {
    titleEl.addEventListener('click', (e) => {
      e.stopPropagation();
      openShowNotes(card._ep);
    });
  }

  const podNameEl = card.querySelector('.episode-podcast-name');
  if (podNameEl && ep.feedUrl) {
    podNameEl.addEventListener('click', (e) => {
      e.stopPropagation();
      openFeedDetail(card._ep.feedUrl);
    });
  }

  if (isCollectionVariant) {
    const actionsEl = card.querySelector('.episode-card-actions');
    if (actionsEl) {
      actionsEl.querySelectorAll('.btn-collection-action').forEach(btn => btn.remove());
      const slotHtml = buildCollectionPrimarySlotHtml(ep, variant);
      if (slotHtml) {
        actionsEl.insertAdjacentHTML('beforeend', slotHtml);
        bindCollectionActionButtons(card);
      }
    }
  }

  const favBtn = card.querySelector('.btn-fav-ep');
  if (favBtn) {
    favBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      toggleFavoriteEpisode(card._ep);
    });
  }

  const dlBtn = card.querySelector('.btn-download-ep');
  if (dlBtn) {
    dlBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      const targetEp = card._ep;
      if (state.downloadedEpisodes[targetEp.guid]) {
        removeDownloadedEpisode(targetEp.guid);
      } else {
        downloadEpisode(targetEp);
      }
    });
  }

  const transcriptBtn = card.querySelector('.btn-transcript-ep');
  if (transcriptBtn) {
    transcriptBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      openShowNotes(card._ep, 'transcript');
    });
  }

  card.querySelector('.btn-play-ep').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleEpisodePlayback(card._ep, card._context);
  });

  card.querySelector('.btn-queue-ep').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleEpisodeQueue(card._ep);
  });

  const shareBtn = card.querySelector('.btn-share-ep');
  if (shareBtn) {
    shareBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeAllCardMoreMenus();
      shareEpisode(card._ep);
    });
  }

  const markPlayedBtn = card.querySelector('.btn-mark-played');
  if (markPlayedBtn) {
    markPlayedBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMarkPlayed(card._ep);
    });
  }
  bindCollectionActionButtons(card);

  const progressTrack = card.querySelector('.ep-progress-track');
  if (progressTrack) {
    setupProgressTrackInteractivity(progressTrack, card, ep, context);
  }

  const resumeBadge = card.querySelector('.ep-resume-time');
  if (resumeBadge) {
    resumeBadge.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleEpisodePlayback(card._ep, card._context);
    });
  }

  return card;
}
window.createEpisodeCard = createEpisodeCard;

function patchEpisodeCard(card, ep, context = null, cardIndex = 0) {
  const variant = resolveCardVariant(context || card._context);
  const isCollectionVariant = variant === 'favorites' || variant === 'downloads';
  card._ep = ep;
  card._context = context;
  card.dataset.variant = variant;
  const isCurrentlyActive = state.currentEpisode && state.currentEpisode.guid === ep.guid;
  const isPlaying = isCurrentlyActive && state.playbackStatus === 'playing';
  const isLoading = isCurrentlyActive && state.playbackStatus === 'loading';
  const isQueued = isEpisodeQueued(ep.guid);
  const savedPos = state.playbackPositions[ep.guid];
  const isCompleted = savedPos && (savedPos.completed === 1 || savedPos.completed === true);
  const hasProgress = (isCurrentlyActive || (savedPos && savedPos.position > 0)) && !isCompleted;
  const curPos = isCurrentlyActive ? ((state.activeEngine === 'audio' ? elements.audio.currentTime : (state.ytPlayer && state.ytPlayer.getCurrentTime ? state.ytPlayer.getCurrentTime() : 0)) || (savedPos ? savedPos.position : 0)) : (savedPos ? savedPos.position : 0);

  card.classList.toggle('playing', Boolean(isCurrentlyActive));
  card.classList.toggle('is-played', Boolean(isCompleted && !isCollectionVariant));

  const nextArt = ep.artwork || FALLBACK_ARTWORK;
  const img = card.querySelector('.episode-artwork');
  if (img) {
    if (cardIndex < 15 && img.getAttribute('loading') === 'lazy') {
      img.setAttribute('loading', 'eager');
    }
    if (img.dataset.src !== nextArt) {
      img.dataset.src = nextArt;
      img.onerror = () => {
        img.onerror = null;
        img.src = FALLBACK_ARTWORK;
      };
      img.src = nextArt;
    }
  }

  const searchQ = state.searchQuery || '';
  const nextTitle = ep.title || '';
  const titleEl = card.querySelector('.episode-title');
  if (titleEl && (card._titleText !== nextTitle || card._searchQ !== searchQ)) {
    card._titleText = nextTitle;
    titleEl.innerHTML = highlightText(nextTitle, searchQ);
  }
  const nextPod = ep.isYouTube ? 'YouTube' : (ep.podcastTitle || '');
  const podEl = card.querySelector('.episode-podcast-name');
  if (podEl && (card._podText !== nextPod || card._searchQ !== searchQ)) {
    card._podText = nextPod;
    podEl.innerHTML = ep.isYouTube ? 'YouTube' : highlightText(ep.podcastTitle, searchQ);
  }
  card._searchQ = searchQ;

  const dateInput = ep.timestamp || ep.pubDate;
  const dateEl = card.querySelector('.date-line');
  if (dateEl && dateInput) {
    const humanDate = formatHumanRelativeDate(dateInput);
    if (dateEl.textContent !== humanDate) dateEl.textContent = humanDate;
  }

  const metaEl = card.querySelector('.episode-meta');
  if (metaEl) {
    let resumeBadge = metaEl.querySelector('.ep-resume-time');
    if (hasProgress) {
      const resumeTimeStr = typeof t === 'function' ? t('ui.resumes_at', { time: formatTime(curPos) }) : `resumes at ${formatTime(curPos)}`;
      if (!resumeBadge) {
        resumeBadge = document.createElement('span');
        resumeBadge.className = 'ep-resume-time';
        resumeBadge.title = 'Click to resume playback';
        resumeBadge.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleEpisodePlayback(card._ep, card._context);
        });
        metaEl.appendChild(resumeBadge);
      }
      const nextText = `• ${resumeTimeStr}`;
      if (resumeBadge.textContent !== nextText) resumeBadge.textContent = nextText;
    } else if (resumeBadge) {
      resumeBadge.remove();
    }
  }

  const showProgressTrack = (context && context.type === 'continue') ? (isCurrentlyActive && !isCompleted) : hasProgress;
  let progressTrack = card.querySelector('.ep-progress-track');
  if (showProgressTrack) {
    let durSec = 0;
    if (isCurrentlyActive) {
      if (state.activeEngine === 'audio' && elements.audio.duration && !isNaN(elements.audio.duration) && isFinite(elements.audio.duration)) {
        durSec = elements.audio.duration;
      } else if (state.activeEngine === 'youtube' && state.ytPlayer && state.ytPlayer.getDuration) {
        durSec = state.ytPlayer.getDuration();
      }
    }
    if (!durSec && ep.duration) durSec = parseDurationSeconds(ep.duration);
    const progressPct = durSec > 0 ? Math.min(100, Math.max(1, Math.round((curPos / durSec) * 100))) : 5;
    if (!progressTrack) {
      progressTrack = document.createElement('div');
      progressTrack.className = 'ep-progress-track';
      progressTrack.title = 'Click or scrub to resume at any point';
      progressTrack.innerHTML = `<div class="ep-progress-fill" style="width: ${progressPct}%"></div>`;
      const footer = card.querySelector('.episode-footer');
      if (footer) card.insertBefore(progressTrack, footer);
      setupProgressTrackInteractivity(progressTrack, card, ep, context);
    } else {
      const fill = progressTrack.querySelector('.ep-progress-fill');
      if (fill) fill.style.width = `${progressPct}%`;
    }
  } else if (progressTrack) {
    progressTrack.remove();
  }

  const playBtn = card.querySelector('.btn-play-ep');
  if (playBtn) {
    if (isLoading) {
      playBtn.innerHTML = CARD_ICONS.SPINNER;
      playBtn.title = 'Loading...';
    } else if (isPlaying) {
      playBtn.innerHTML = CARD_ICONS.PAUSE;
      playBtn.title = 'Pause';
    } else {
      playBtn.innerHTML = CARD_ICONS.PLAY;
      playBtn.title = 'Play';
    }
  }

  const queueBtn = card.querySelector('.btn-queue-ep');
  if (queueBtn) {
    queueBtn.classList.toggle('is-queued', Boolean(isQueued));
    queueBtn.title = isQueued ? 'Remove from Up Next' : 'Add to Up Next';
    queueBtn.innerHTML = isQueued ? CARD_ICONS.QUEUE_ADDED : CARD_ICONS.QUEUE;
  }
  const mobileQueueBtn = card.querySelector('.ep-more-item--mobile-only[data-proxy=".btn-queue-ep"]');
  if (mobileQueueBtn) {
    const mqIcon = mobileQueueBtn.querySelector('.ep-more-item-icon');
    const mqLabel = mobileQueueBtn.querySelector('.ep-more-item-label');
    if (mqIcon) mqIcon.innerHTML = isQueued ? CARD_ICONS.QUEUE_ADDED : CARD_ICONS.QUEUE;
    if (mqLabel) mqLabel.textContent = isQueued ? 'Remove from Up Next' : 'Add to Up Next';
  }

  const markBtn = card.querySelector('.btn-mark-played');
  if (markBtn) {
    markBtn.classList.toggle('is-completed', Boolean(isCompleted));
    markBtn.title = isCompleted ? 'Mark as Unplayed' : 'Mark as Played';
    markBtn.innerHTML = isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK;
  }
  const mobileMarkBtn = card.querySelector('.ep-more-item--mobile-only[data-proxy=".btn-mark-played"]');
  if (mobileMarkBtn) {
    const mmIcon = mobileMarkBtn.querySelector('.ep-more-item-icon');
    const mmLabel = mobileMarkBtn.querySelector('.ep-more-item-label');
    if (mmIcon) mmIcon.innerHTML = isCompleted ? CARD_ICONS.CHECK_FILLED : CARD_ICONS.CHECK;
    if (mmLabel) mmLabel.textContent = isCompleted ? 'Mark as Unplayed' : 'Mark as Played';
  }

  if (isCollectionVariant) {
    const actionsEl = card.querySelector('.episode-card-actions');
    if (actionsEl) {
      actionsEl.querySelectorAll('.btn-collection-action').forEach(btn => btn.remove());
      const slotHtml = buildCollectionPrimarySlotHtml(ep, variant);
      if (slotHtml) {
        actionsEl.insertAdjacentHTML('beforeend', slotHtml);
        bindCollectionActionButtons(card);
      }
    }
  }

  const favBtn = card.querySelector('.btn-fav-ep');
  if (favBtn) {
    const isFav = isEpisodeFavorited(ep.guid);
    const favLabel = isFav
      ? (typeof t === 'function' ? t('card.remove_favorites') : 'Remove from favorites')
      : (typeof t === 'function' ? t('card.add_favorites') : 'Add to favorites');
    favBtn.classList.toggle('is-favorited', Boolean(isFav));
    favBtn.title = favLabel;
    const favIcon = favBtn.querySelector('.ep-more-item-icon');
    const favText = favBtn.querySelector('.ep-more-item-label');
    if (favIcon) favIcon.innerHTML = isFav ? CARD_ICONS.HEART_FILLED : CARD_ICONS.HEART;
    if (favText) favText.textContent = favLabel;
  }

  const dlBtn = card.querySelector('.btn-download-ep');
  if (dlBtn) {
    const isDownloaded = !!state.downloadedEpisodes[ep.guid];
    const isDownloading = state.downloadingGuids.has(ep.guid);
    let dlIcon = CARD_ICONS.DOWNLOAD;
    let dlTitle = typeof t === 'function' ? t('card.download_offline') : 'Download for offline';
    if (isDownloading) {
      dlIcon = CARD_ICONS.DOWNLOAD_SPINNER;
      dlTitle = 'Downloading...';
    } else if (isDownloaded) {
      dlIcon = CARD_ICONS.TRASH;
      dlTitle = 'Remove download';
    }
    dlBtn.classList.toggle('is-downloaded', isDownloaded);
    dlBtn.classList.toggle('is-downloading', isDownloading);
    dlBtn.title = dlTitle;
    const dlIconEl = dlBtn.querySelector('.ep-more-item-icon');
    const dlLabelEl = dlBtn.querySelector('.ep-more-item-label');
    if (dlIconEl) dlIconEl.innerHTML = dlIcon;
    if (dlLabelEl) dlLabelEl.textContent = dlTitle;
  }
}
window.patchEpisodeCard = patchEpisodeCard;

let feedsSearchDebounceTimer = null;

// ─────────────────────────────────────────────────────────────────────────
// SECTION 20 · Feeds Grid & Feed Detail
// renderFeedsGrid — podcast library grid with per-feed episode widgets.
// openFeedDetail / renderFeedDetail — drills into a single podcast.
// ─────────────────────────────────────────────────────────────────────────

function wireFeedsEmptyStateEvents() {
  const quickForm = document.getElementById('feeds-empty-quick-form');
  const quickInput = document.getElementById('feeds-empty-quick-input');
  const quickSubmit = document.getElementById('btn-feeds-empty-quick-submit');
  const quickResults = document.getElementById('feeds-empty-quick-results');

  if (quickInput && quickForm) {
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

    quickInput.addEventListener('input', () => {
      const raw = quickInput.value.trim();
      if (quickSubmit) {
        quickSubmit.textContent = isDirectUrl(raw) ? 'Add Feed' : 'Search';
      }
      if (feedsSearchDebounceTimer) clearTimeout(feedsSearchDebounceTimer);
      if (!raw || raw.length < 3 || isDirectUrl(raw)) {
        if (quickResults) quickResults.innerHTML = '';
        return;
      }
      feedsSearchDebounceTimer = setTimeout(() => {
        if (quickResults) {
          searchPodcastDirectory(raw, quickResults);
        }
      }, 650);
    });

    quickForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = quickInput.value.trim();
      if (!raw) return;

      if (isDirectUrl(raw)) {
        const val = normalizeUrl(raw);
        if (quickSubmit) {
          quickSubmit.textContent = 'adding...';
          quickSubmit.disabled = true;
        }
        try {
          const added = await addFeed(val);
          if (added) {
            const meta = state.feedMetadata[val] || {};
            if (meta.error) {
              showToast(typeof t === 'function' ? t('toast.feed_load_error', { error: meta.error }) : `Could not load feed: ${meta.error}`, 4000);
              if (quickSubmit) {
                quickSubmit.textContent = 'Add Feed';
                quickSubmit.disabled = false;
              }
            } else {
              quickInput.value = '';
              if (quickResults) quickResults.innerHTML = '';
              const feedTitle = meta.title || 'podcast';
              const count = meta.episodesCount || (state.allEpisodes ? state.allEpisodes.filter(ep => ep.feedUrl === val).length : 0);
              showToast(typeof t === 'function' ? t('toast.subscribed_episodes', { title: feedTitle, n: count }) : `✓ Subscribed to "${feedTitle}" (${count} episodes added)!`, 3500);
              if (quickSubmit) {
                quickSubmit.textContent = '✓ added';
                setTimeout(() => {
                  if (quickSubmit) {
                    quickSubmit.textContent = typeof t === 'function' ? t('discover.search_btn') : 'search / add';
                    quickSubmit.disabled = false;
                  }
                }, 2500);
              }
              renderFeedsGrid();
            }
          } else {
            if (quickSubmit) {
              quickSubmit.textContent = 'Add Feed';
              quickSubmit.disabled = false;
            }
          }
        } catch (err) {
          showToast(typeof t === 'function' ? t('toast.add_feed_error', { error: err?.message || 'Network error' }) : `Error adding feed: ${err?.message || 'Network error'}`, 4000);
          if (quickSubmit) {
            quickSubmit.textContent = 'Add Feed';
            quickSubmit.disabled = false;
          }
        }
      } else {
        if (feedsSearchDebounceTimer) clearTimeout(feedsSearchDebounceTimer);
        if (quickResults) {
          searchPodcastDirectory(raw, quickResults);
        }
      }
    });
  }

  const catChips = document.querySelectorAll('#feeds-empty-category-chips .category-chip');
  catChips.forEach(chip => {
    chip.addEventListener('click', () => {
      const cat = chip.dataset.category;
      if (quickInput) quickInput.value = cat;
      if (quickResults) searchPodcastDirectory(cat, quickResults);
    });
  });

  document.getElementById('btn-feeds-empty-open-add')?.addEventListener('click', () => {
    openAddModal();
  });
  document.getElementById('btn-feeds-empty-opml')?.addEventListener('click', () => {
    elements.opmlFileInput?.click();
  });
  document.getElementById('btn-feeds-empty-defaults')?.addEventListener('click', () => {
    elements.btnLoadDefaults?.click();
  });

  wireStarterSuggestionsEvents(elements.feedsGrid);
}

const FEED_CATEGORIES = [
  { id: 'all', label: 'all podcasts', match: () => true },
  { id: 'audiobooks', label: 'audiobooks', match: (url, meta) => /audiobook|librivox|novel|fiction|classic|tales|poetry|story|stories|drama|hörbuch/i.test(((meta.title || '') + ' ' + (meta.description || ''))) },
  { id: 'audio', label: 'audio', match: (url) => !url.includes('youtube.com') && !url.includes('youtu.be') },
  { id: 'video', label: 'video', match: (url) => url.includes('youtube.com') || url.includes('youtu.be') },
  { id: 'news', label: 'news', match: (url, meta) => /news|nachrichten|politik|zeit|hintergrund|berichte|report|tagesschau|bbc|spiegel|echo/i.test(((meta.title || '') + ' ' + (meta.description || ''))) },
  { id: 'science', label: 'science', match: (url, meta) => /science|forschung|wissen|spektrum|nature|nasa|physik|biology|climate|klima|space|planet/i.test(((meta.title || '') + ' ' + (meta.description || ''))) },
  { id: 'doc', label: 'docs', match: (url, meta) => /doc|doku|story|geschichten|history|investigative|feature|crime|leben/i.test(((meta.title || '') + ' ' + (meta.description || ''))) },
  { id: 'music', label: 'music', match: (url, meta) => /music|techno|dj|sound|mix|beats|song|dance/i.test(((meta.title || '') + ' ' + (meta.description || ''))) },
  { id: 'tech', label: 'tech & ai', match: (url, meta) => /tech|technology|software|ai|computer|digital|code|gadget/i.test(((meta.title || '') + ' ' + (meta.description || ''))) }
];

function renderFeedsFilterChips() {
  if (!elements.feedsFilterChips) return;
  const active = state.feedFilter || 'all';

  // Compute counts for each category based on current saved feeds
  const visibleChips = FEED_CATEGORIES.map(cat => {
    const count = state.feeds.filter(url => {
      const meta = state.feedMetadata[url] || {};
      return cat.match(url, meta);
    }).length;
    return { ...cat, count };
  }).filter(c => c.id === 'all' || c.count > 0);

  elements.feedsFilterChips.innerHTML = visibleChips.map(c => `
    <button type="button" class="feed-filter-chip ${active === c.id ? 'active' : ''}" data-filter="${c.id}">
      <span>${escapeHtml(c.label)}</span>
      <span class="chip-count">(${c.count})</span>
    </button>
  `).join('');

  elements.feedsFilterChips.querySelectorAll('.feed-filter-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      state.feedFilter = btn.dataset.filter;
      renderFeedsGrid();
    });
  });
}

const FEEDS_SORT_KEY = 'anypod_feeds_sort';
const isYouTubeFeedUrl = (url) => /youtube\.com|youtu\.be/i.test(url || '');

function getFeedsSortOrder() {
  return storage.getItem(FEEDS_SORT_KEY) || 'recent';
}

function sortFeedsForGrid(urls) {
  const order = getFeedsSortOrder();
  const addedIndex = new Map(state.feeds.map((u, i) => [u, i]));
  const titleOf = (u) => ((state.feedMetadata[u] || {}).title || u).toLowerCase();

  // One pass over all episodes → per-feed stats
  const stats = new Map();
  urls.forEach(u => stats.set(u, { lastPlayed: 0, newest: 0, unplayed: 0 }));
  state.allEpisodes.forEach(ep => {
    const s = stats.get(ep.feedUrl);
    if (!s) return;
    const ts = ep.timestamp || 0;
    if (ts > s.newest) s.newest = ts;
    const pos = state.playbackPositions[ep.guid];
    if (pos && pos.lastListenedAt) {
      // lastListenedAt may be stored in seconds or ms — normalise to ms
      const l = pos.lastListenedAt < 1e12 ? pos.lastListenedAt * 1000 : pos.lastListenedAt;
      if (l > s.lastPlayed) s.lastPlayed = l;
    }
    if (!pos || (!pos.completed && (!pos.position || pos.position <= 2))) s.unplayed++;
  });

  const byName = (a, b) => titleOf(a).localeCompare(titleOf(b));
  const sorted = [...urls];
  switch (order) {
    case 'newest':
      sorted.sort((a, b) => stats.get(b).newest - stats.get(a).newest || byName(a, b));
      break;
    case 'unplayed':
      sorted.sort((a, b) => stats.get(b).unplayed - stats.get(a).unplayed || byName(a, b));
      break;
    case 'name-asc':
      sorted.sort(byName);
      break;
    case 'name-desc':
      sorted.sort((a, b) => byName(b, a));
      break;
    case 'added-desc':
      sorted.sort((a, b) => addedIndex.get(b) - addedIndex.get(a));
      break;
    case 'added-asc':
      sorted.sort((a, b) => addedIndex.get(a) - addedIndex.get(b));
      break;
    case 'type':
      sorted.sort((a, b) => (isYouTubeFeedUrl(a) - isYouTubeFeedUrl(b)) || byName(a, b));
      break;
    case 'recent':
    default:
      // Last played first; never-played feeds fall back to newest episode
      sorted.sort((a, b) => {
        const sa = stats.get(a), sb = stats.get(b);
        if (sa.lastPlayed || sb.lastPlayed) return sb.lastPlayed - sa.lastPlayed;
        return sb.newest - sa.newest;
      });
  }
  return sorted;
}

function setupFeedsSortSelect() {
  const sel = document.getElementById('feeds-sort-order');
  if (!sel || sel.dataset.wired) return;
  sel.dataset.wired = '1';
  sel.value = getFeedsSortOrder();
  sel.addEventListener('change', () => {
    storage.setItem(FEEDS_SORT_KEY, sel.value);
    renderFeedsGrid();
  });
}

function getFeedCardData(url) {
  const meta = state.feedMetadata[url] || {};
  const allForFeed = state.allEpisodes
    .filter(e => e.feedUrl === url)
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  const inProgressEps = allForFeed.filter(ep => {
    const pos = state.playbackPositions[ep.guid];
    return pos && !pos.completed && pos.position > 2;
  });

  const unplayedEps = allForFeed.filter(ep => {
    const pos = state.playbackPositions[ep.guid];
    const isProg = inProgressEps.some(p => p.guid === ep.guid);
    return !isProg && (!pos || (!pos.completed && (!pos.position || pos.position <= 2)));
  });

  let feedEpisodes = [...inProgressEps, ...unplayedEps].slice(0, 3);
  if (feedEpisodes.length < 3) {
    const existingGuids = new Set(feedEpisodes.map(e => e.guid));
    const remaining = allForFeed.filter(e => !existingGuids.has(e.guid)).slice(0, 3 - feedEpisodes.length);
    feedEpisodes.push(...remaining);
  }
  return { meta, allForFeed, feedEpisodes };
}

function buildFeedRecentWidgetHtml(feedEpisodes) {
  if (feedEpisodes.length === 0) return '';
  return `
    <div class="feed-recent-widget">
      <div class="feed-recent-list">
        ${feedEpisodes.map(ep => {
          const isCurrent = state.currentEpisode && state.currentEpisode.guid === ep.guid;
          const isEpPlaying = isCurrent && state.playbackStatus === 'playing';
          const pos = state.playbackPositions[ep.guid];
          const isCompleted = pos && (pos.completed === 1 || pos.completed === true);
          const isInProgress = pos && !isCompleted && pos.position > 2;
          let durStr = ep.duration ? formatDurationCompact(ep.duration) : '';
          if (isInProgress) {
            durStr = typeof t === 'function' ? t('card.resume_short', { time: formatTime(pos.position) }) : `Resume ${formatTime(pos.position)}`;
          } else if (isCompleted) {
            durStr = `✓ ${durStr}`;
          }
          return `
            <div class="recent-ep-row ${isCurrent ? 'active' : ''} ${isCompleted ? 'is-played' : ''} ${isInProgress ? 'is-in-progress' : ''}" data-guid="${escapeHtml(ep.guid)}" title="${escapeHtml(ep.title)}">
              <button class="btn-recent-play ${isEpPlaying ? 'is-playing' : ''}" data-guid="${escapeHtml(ep.guid)}" aria-label="Play ${escapeHtml(ep.title)}">
                <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">${isEpPlaying ? '<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>' : '<polygon points="5 3 19 12 5 21 5 3"></polygon>'}</svg>
              </button>
              <span class="recent-ep-title">${highlightText(ep.title, state.searchQuery)}</span>
              ${durStr ? `<span class="recent-ep-duration">${escapeHtml(durStr)}</span>` : ''}
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function wireFeedRecentRows(card, url, meta, allForFeed, feedEpisodes) {
  card._feedUrl = url;
  card._feedTitle = meta.title || 'Podcast Show';
  card._allForFeed = allForFeed;
  card._feedEpisodes = feedEpisodes;
  card.querySelectorAll('.recent-ep-row').forEach(row => {
    const guid = row.dataset.guid;
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      const ep = (card._feedEpisodes || []).find(item => item.guid === guid);
      if (!ep) return;
      toggleEpisodePlayback(ep, {
        type: 'feed',
        id: card._feedUrl,
        title: card._feedTitle,
        items: card._allForFeed
      });
    });
  });
}

function isPermanentFeedError(meta) {
  if (!meta) return false;
  if (meta.errorStatus === 404 || meta.errorStatus === 410) return true;
  return /^HTTP\s+(404|410)\b/i.test(String(meta.error || ''));
}

function buildFeedSubtitleHtml(url, meta, allForFeed) {
  const cachedCount = Array.isArray(allForFeed) ? allForFeed.length : 0;
  const displayCount = Math.max(Number(meta?.episodesCount) || 0, cachedCount);
  const mutedHtml = isFeedMuted(url) ? ' • <span style="color: var(--danger); font-weight: 500;">Muted</span>' : '';
  if (!meta || !meta.error) {
    return `<span class="feed-ep-count">${displayCount} episodes</span>${mutedHtml}`;
  }
  const reason = String(meta.error || 'Refresh failed');
  if (cachedCount > 0 && !isPermanentFeedError(meta)) {
    const tip = `Refresh failed (${reason}) · Showing cached episodes`;
    return `<span class="feed-ep-count">${displayCount} episodes</span> <button type="button" class="feed-stale-warning-btn" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}" data-retry-url="${escapeHtml(url)}"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg><span>${escapeHtml(reason)}</span></button>${mutedHtml}`;
  }
  return `<span class="feed-fatal-error">${escapeHtml(reason)}</span> <button type="button" class="feed-retry-btn" title="Retry feed refresh" aria-label="Retry feed refresh" data-retry-url="${escapeHtml(url)}">Retry</button>${mutedHtml}`;
}

async function retrySingleFeedFromCard(url, card, triggerBtn = null) {
  if (!url) return;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.classList.add('is-retrying');
  }
  try {
    const incoming = [];
    const updatedMeta = { ...state.feedMetadata };
    await fetchSingleFeed(url, incoming, updatedMeta, { force: true });
    if (incoming.length > 0 && typeof mergeEpisodesNonDestructive === 'function') {
      state.allEpisodes = mergeEpisodesNonDestructive(state.allEpisodes, incoming);
    }
    if (updatedMeta[url]) {
      const mergedCount = state.allEpisodes ? state.allEpisodes.filter(e => e && e.feedUrl === url).length : 0;
      if (mergedCount > (updatedMeta[url].episodesCount || 0)) {
        updatedMeta[url].episodesCount = mergedCount;
      }
    }
    state.feedMetadata = { ...state.feedMetadata, ...updatedMeta };
    saveCacheToStorage();
    processAndSortEpisodes();
    if (card && card.isConnected) {
      patchFeedCard(card, url);
    } else {
      renderFeedsGrid();
    }
    renderTimeline();
  } catch (err) {
    console.warn('[Feed Retry] Failed:', err);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.classList.remove('is-retrying');
    }
  }
}

function wireFeedRetryButtons(card, url) {
  const retryBtns = card.querySelectorAll('.feed-stale-warning-btn, .feed-retry-btn');
  retryBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      retrySingleFeedFromCard(url, card, btn);
    });
  });
}

function createFeedCard(url, cardIndex = 0) {
  const { meta, allForFeed, feedEpisodes } = getFeedCardData(url);
  const card = document.createElement('div');
  card.className = 'feed-card';
  card.dataset.cardKey = url;
  const artUrl = meta.artwork || FALLBACK_ARTWORK;
  const loadingAttr = cardIndex < 15 ? 'loading="eager"' : 'loading="lazy"';
  const recentWidgetHtml = buildFeedRecentWidgetHtml(feedEpisodes);
  const subtitleHtml = buildFeedSubtitleHtml(url, meta, allForFeed);

  card.innerHTML = `
    <div class="feed-header">
      <img class="feed-art" ${loadingAttr} width="64" height="64" src="${escapeHtml(artUrl)}" data-src="${escapeHtml(artUrl)}" alt="" onerror="this.onerror=null;this.src='${FALLBACK_ARTWORK}';">
      <div class="feed-info">
        <h4>${highlightText(meta.title || url, state.searchQuery)}</h4>
        <p>${subtitleHtml}</p>
      </div>
      <div class="feed-header-actions">
        <div class="ep-more-menu-wrap">
          <button type="button" class="btn-more-ep" title="More options" aria-label="More options" aria-haspopup="true" aria-expanded="false">
            ${CARD_ICONS.MORE}
          </button>
          <div class="ep-more-dropdown hidden" role="menu">
            <button type="button" class="ep-more-item btn-feed-share" role="menuitem">
              <span class="ep-more-item-icon">${CARD_ICONS.SHARE}</span>
              <span class="ep-more-item-label">${typeof t === 'function' ? t('card.share_podcast') : 'Share podcast'}</span>
            </button>
            <button type="button" class="ep-more-item btn-feed-unsubscribe" role="menuitem">
              <span class="ep-more-item-icon">${CARD_ICONS.TRASH}</span>
              <span class="ep-more-item-label">${typeof t === 'function' ? t('card.remove_podcast') : 'Remove podcast'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    ${recentWidgetHtml}
  `;

  card.addEventListener('click', (e) => {
    if (e.target.closest('.feed-header-actions') || e.target.closest('.recent-ep-row') || e.target.closest('.ep-more-menu-wrap') || e.target.closest('.feed-stale-warning-btn') || e.target.closest('.feed-retry-btn')) return;
    openFeedDetail(url);
  });

  const moreBtn = card.querySelector('.btn-more-ep');
  const moreDropdown = card.querySelector('.ep-more-dropdown');
  if (moreBtn && moreDropdown) {
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !moreDropdown.classList.contains('hidden');
      closeAllCardMoreMenus(moreDropdown);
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

  card.querySelector('.btn-feed-share')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeAllCardMoreMenus();
    shareFeed(url, (state.feedMetadata[url] || {}).title);
  });

  card.querySelector('.btn-feed-unsubscribe')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeAllCardMoreMenus();
    promptRemoveFeed(url);
  });

  wireFeedRecentRows(card, url, meta, allForFeed, feedEpisodes);
  wireFeedRetryButtons(card, url);
  return card;
}

function patchFeedCard(card, url, cardIndex = 0) {
  const { meta, allForFeed, feedEpisodes } = getFeedCardData(url);
  const nextArt = meta.artwork || FALLBACK_ARTWORK;
  const img = card.querySelector('.feed-art');
  if (img) {
    if (cardIndex < 15 && img.getAttribute('loading') === 'lazy') {
      img.setAttribute('loading', 'eager');
    }
    if (img.dataset.src !== nextArt) {
      img.dataset.src = nextArt;
      img.onerror = () => {
        img.onerror = null;
        img.src = FALLBACK_ARTWORK;
      };
      img.src = nextArt;
    }
  }
  const titleEl = card.querySelector('.feed-info h4');
  if (titleEl) {
    titleEl.innerHTML = highlightText(meta.title || url, state.searchQuery);
  }
  const subEl = card.querySelector('.feed-info p');
  if (subEl) {
    subEl.innerHTML = buildFeedSubtitleHtml(url, meta, allForFeed);
  }
  const existingWidget = card.querySelector('.feed-recent-widget');
  const nextWidgetHtml = buildFeedRecentWidgetHtml(feedEpisodes);
  if (existingWidget) {
    existingWidget.outerHTML = nextWidgetHtml;
  } else if (nextWidgetHtml) {
    card.insertAdjacentHTML('beforeend', nextWidgetHtml);
  }
  wireFeedRecentRows(card, url, meta, allForFeed, feedEpisodes);
  wireFeedRetryButtons(card, url);
}

function renderFeedsGrid() {
  setupFeedsSortSelect();
  updateDockVisibility();
  const grid = elements.feedsGrid;
  if (!grid) return;

  if (state.feeds.length === 0) {
    grid.innerHTML = '';
    if (elements.feedsFilterBar) elements.feedsFilterBar.classList.add('hidden');
    navigateTo('discover');
    return;
  }

  if (elements.feedsFilterBar) {
    elements.feedsFilterBar.classList.remove('hidden');
    // renderFeedsFilterChips();
  }

  let feedsToRender = state.feeds;

  // Apply quick category filter
  if (state.feedFilter && state.feedFilter !== 'all') {
    const catObj = FEED_CATEGORIES.find(c => c.id === state.feedFilter);
    if (catObj) {
      feedsToRender = feedsToRender.filter(url => {
        const meta = state.feedMetadata[url] || {};
        return catObj.match(url, meta);
      });
    }
  }

  // Apply active search query filter
  if (state.searchQuery && elements.tabFeeds && elements.tabFeeds.classList.contains('active')) {
    const q = state.searchQuery.toLowerCase();
    feedsToRender = feedsToRender.filter(url => {
      const meta = state.feedMetadata[url] || {};
      return (meta.title && meta.title.toLowerCase().includes(q)) ||
             (meta.author && meta.author.toLowerCase().includes(q)) ||
             url.toLowerCase().includes(q);
    });
  }

  if (feedsToRender.length === 0) {
    grid.innerHTML = `
      <div class="empty-state">
        <h3>No matching podcasts</h3>
        <p>${state.searchQuery ? `No podcasts in your library match "${escapeHtml(state.searchQuery)}".` : 'No podcasts match the selected filter.'}</p>
      </div>
    `;
    return;
  }

  feedsToRender = sortFeedsForGrid(feedsToRender);
  reconcileKeyedContainer(
    grid,
    feedsToRender,
    url => url,
    (url, idx) => createFeedCard(url, idx),
    (card, url, idx) => patchFeedCard(card, url, idx)
  );
}

function openFeedDetail(feedUrl, pushBrowser = true) {
  navigateTo(null, feedUrl, pushBrowser);
}

const previewLoadingSet = new Set();
const _feedDetailPreviewCache = new Map();
let _feedDetailObserver = null;

function renderFeedDetail(feedUrl) {
  const cleanUrl = (typeof sanitizeFeedUrl === 'function' ? sanitizeFeedUrl(feedUrl) : feedUrl) || feedUrl;
  const isSubbed = state.feeds.includes(cleanUrl) || state.feeds.includes(feedUrl);
  const isMuted = isFeedMuted(cleanUrl) || isFeedMuted(feedUrl);
  const meta = state.feedMetadata[cleanUrl] || state.feedMetadata[feedUrl] || {};
  let episodes = cleanUrl !== feedUrl
    ? [...getEpisodesByFeed(cleanUrl), ...getEpisodesByFeed(feedUrl)]
    : getEpisodesByFeed(feedUrl).slice();
  if (!isSubbed && episodes.length === 0) {
    episodes = (_feedDetailPreviewCache.get(cleanUrl) || _feedDetailPreviewCache.get(feedUrl) || []).slice();
  }
  const header = elements.feedDetailHeader;
  if (!header) return;

  const totalCount = episodes.length;
  const q = (state.searchQuery || '').trim().toLowerCase();
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    episodes = episodes.filter(ep => {
      const title = (ep.title || '').toLowerCase();
      const fullDesc = (ep.content || ep.description || '').toLowerCase();
      return terms.every(term => title.includes(term) || fullDesc.includes(term));
    });
  }

  // Filter by unplayed / played / all according to dock filterMode
  if (state.filterMode === 'unplayed') {
    episodes = episodes.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      return !pos || !pos.completed;
    });
  } else if (state.filterMode === 'played') {
    episodes = episodes.filter(ep => {
      const pos = state.playbackPositions[ep.guid];
      return pos && pos.completed;
    });
  }

  // Sort episodes according to dock sortOrder with played/listened episodes ordered last by default
  episodes.sort((a, b) => {
    // 1. Order played episodes last when viewing 'all' episodes
    if (state.filterMode === 'all') {
      const isPlayedA = !!(state.playbackPositions[a.guid]?.completed);
      const isPlayedB = !!(state.playbackPositions[b.guid]?.completed);
      if (isPlayedA !== isPlayedB) {
        return isPlayedA ? 1 : -1;
      }
    }

    // 2. Primary sort order within unplayed / played groups
    if (state.sortOrder === 'newest') {
      return (b.timestamp || 0) - (a.timestamp || 0);
    } else if (state.sortOrder === 'oldest') {
      return (a.timestamp || 0) - (b.timestamp || 0);
    } else if (state.sortOrder === 'title-asc') {
      return (a.title || '').localeCompare(b.title || '');
    } else if (state.sortOrder === 'title-desc') {
      return (b.title || '').localeCompare(a.title || '');
    } else if (state.sortOrder === 'duration-asc') {
      return parseDurationSeconds(a.duration) - parseDurationSeconds(b.duration);
    } else if (state.sortOrder === 'duration-desc') {
      return parseDurationSeconds(b.duration) - parseDurationSeconds(a.duration);
    }
    return 0;
  });

  const loadedCount = episodes.length;
  const expectedTotal = meta.episodesCount || totalCount;

  const isPaging = (typeof _activeYtPaginations !== 'undefined') && (
    (meta.playlistId && _activeYtPaginations.has(meta.playlistId)) ||
    (feedUrl.includes('list=') && _activeYtPaginations.has(feedUrl.split('list=')[1].split('&')[0]))
  );

  const isPartial = expectedTotal > 0 && totalCount < expectedTotal;

  const badgeText = q
    ? `${loadedCount} of ${totalCount} episodes`
    : (isPartial && isPaging)
      ? `${totalCount} / ${expectedTotal} episodes (syncing...)`
      : isPartial
        ? `${totalCount} / ${expectedTotal} episodes • Click to sync`
        : state.filterMode === 'unplayed' && loadedCount !== totalCount
          ? (typeof t === 'function' ? t('feed.unplayed_count', { unplayed: loadedCount, total: totalCount }) : `${loadedCount} unplayed • ${totalCount} episodes`)
          : state.filterMode === 'played' && loadedCount !== totalCount
            ? `${loadedCount} played • ${totalCount} episodes`
            : (typeof t === 'function' ? t('feed.episodes_count', { n: totalCount }) : `${totalCount} episodes`);

  if (header.dataset.feedUrl !== feedUrl) {
    header.dataset.feedUrl = feedUrl;
    const prevView = state.navHistory[state.navHistory.length - 1];
    const backLabel = prevView?.feedUrl
      ? '← Back'
      : prevView?.tab
        ? `← ${prevView.tab.charAt(0).toUpperCase() + prevView.tab.slice(1)}`
        : '← Back';

    header.innerHTML = `
      <div class="feed-detail-main">
        <img class="feed-detail-art" loading="lazy" decoding="async" width="110" height="110" src="${escapeHtml(meta.artwork || FALLBACK_ARTWORK)}" alt="">
        <div class="feed-detail-info">
          <div class="feed-detail-title">${escapeHtml(meta.title || 'Untitled Podcast')}</div>
          <div class="feed-detail-author">${escapeHtml(meta.author || '')}</div>
          ${meta.description ? `<div class="feed-detail-desc">${escapeHtml(meta.description)}</div>` : ''}

          <div class="feed-detail-action-bar">
            <!-- Tier 1: Primary Actions -->
            <button class="feed-btn-primary btn-feed-play" id="btn-feed-play-all" title="Play episodes from this feed">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              <span>${typeof t === 'function' ? t('card.play_all') : 'Play All'}</span>
            </button>
            <button class="feed-btn-action btn-feed-shuffle ${state.isShuffle ? 'is-active' : ''}" id="btn-feed-shuffle" title="Toggle shuffle mode" aria-pressed="${state.isShuffle ? 'true' : 'false'}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line></svg>
              <span>${typeof t === 'function' ? t('card.shuffle') : 'Shuffle'}</span>
            </button>
            <button class="feed-btn-action btn-feed-action ${isSubbed ? 'is-subbed' : 'is-unsubbed'}" id="btn-feed-action">
              ${isSubbed ? `
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
                <span class="sub-label-default">${typeof t === 'function' ? t('card.subscribed') : 'Subscribed'}</span>
                <span class="sub-label-hover">${typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe'}</span>
              ` : `
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                <span>${typeof t === 'function' ? t('card.subscribe') : 'Subscribe'}</span>
              `}
            </button>

            <!-- Tier 2: Secondary Utilities -->
            <button class="feed-btn-ghost" id="btn-share-feed-link" title="Share Podcast">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path><polyline points="16 6 12 2 8 6"></polyline><line x1="12" y1="2" x2="12" y2="15"></line></svg>
              <span>${typeof t === 'function' ? t('card.share') : 'Share'}</span>
            </button>
            ${(() => { const safeLink = meta.link ? sanitizeExternalUrl(meta.link) : ''; return safeLink ? `<a href="${escapeHtml(safeLink)}" target="_blank" rel="noopener noreferrer" class="feed-btn-ghost">Website</a>` : ''; })()}

            <!-- Tier 3: Overflow Menu -->
            <div class="feed-more-menu-wrap">
              <button type="button" class="feed-btn-ghost btn-feed-more" id="btn-feed-more" title="More options" aria-label="More options" aria-haspopup="true" aria-expanded="false">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="2"></circle><circle cx="19" cy="12" r="2"></circle><circle cx="5" cy="12" r="2"></circle></svg>
              </button>
              <div class="feed-more-dropdown hidden" id="feed-more-dropdown" role="menu">
                <button type="button" class="feed-dropdown-item" id="btn-copy-rss" role="menuitem">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11a9 9 0 0 1 9 9"></path><path d="M4 4a16 16 0 0 1 16 16"></path><circle cx="5" cy="19" r="1"></circle></svg>
                  <span>Copy RSS Feed</span>
                </button>
                <button type="button" class="feed-dropdown-item" id="btn-copy-link" role="menuitem">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
                  <span>Copy Link</span>
                </button>
                <button type="button" class="feed-dropdown-item" id="btn-refresh-feed-detail" role="menuitem">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6"></path><path d="M1 20v-6h6"></path><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>
                  <span>↻ Refresh Feed</span>
                </button>
                ${isSubbed ? `
                  <button type="button" class="feed-dropdown-item ${isMuted ? 'is-muted' : ''}" id="btn-feed-mute" role="menuitem">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${isMuted ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>' : '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>'}</svg>
                    <span>${isMuted ? 'Unmute in Timeline' : 'Mute in Timeline'}</span>
                  </button>
                ` : ''}
              </div>
            </div>

            <span class="feed-episodes-count-badge ${isPartial && !isPaging ? 'feed-sync-resumable' : ''}" id="feed-episodes-badge" style="cursor: ${isPartial && !isPaging ? 'pointer' : 'default'};" title="${isPartial && !isPaging ? 'Click to resume syncing remaining episodes' : isPaging ? 'Sync in progress' : ''}">${badgeText}</span>
            ${isSubbed && isMuted ? `<span class="feed-muted-pill">Timeline Muted</span>` : ''}
          </div>
        </div>
      </div>
    `;

    const moreBtn = header.querySelector('#btn-feed-more');
    const moreDropdown = header.querySelector('#feed-more-dropdown');
    if (moreBtn && moreDropdown) {
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpening = moreDropdown.classList.contains('hidden');
        closeAllCardMoreMenus(isOpening ? moreDropdown : null);
        moreDropdown.classList.toggle('hidden', !isOpening);
        moreBtn.setAttribute('aria-expanded', String(isOpening));
      });
    }

    const feedBackBtn = header.querySelector('#btn-feed-back');
    if (feedBackBtn) {
      feedBackBtn.addEventListener('click', () => {
        navigateBack();
      });
    }

    const refreshFeedBtn = header.querySelector('#btn-refresh-feed-detail');
    if (refreshFeedBtn) {
      refreshFeedBtn.addEventListener('click', async () => {
        showStatus('Refreshing feed metadata & tracks...');
        const refreshLabel = refreshFeedBtn.querySelector('span');
        if (refreshLabel) refreshLabel.textContent = 'Syncing...';
        else refreshFeedBtn.textContent = '↻ Syncing...';
        try {
          const incoming = [];
          const updatedMeta = { ...state.feedMetadata };
          await fetchSingleFeed(feedUrl, incoming, updatedMeta, { force: true });
          if (incoming.length > 0) {
            state.allEpisodes = typeof mergeEpisodesNonDestructive === 'function'
              ? mergeEpisodesNonDestructive(state.allEpisodes, incoming)
              : state.allEpisodes;
            if (updatedMeta[feedUrl]) {
              const mergedCount = state.allEpisodes.filter(ep => ep && ep.feedUrl === feedUrl).length;
              if (mergedCount > (updatedMeta[feedUrl].episodesCount || 0)) {
                updatedMeta[feedUrl].episodesCount = mergedCount;
              }
            }
            state.feedMetadata = { ...state.feedMetadata, ...updatedMeta };
            saveCacheToStorage();
            processAndSortEpisodes();
            header.dataset.feedUrl = '';
            renderFeedDetail(feedUrl);
            renderTimeline();
            showStatus('Feed updated with latest metadata!');
          } else {
            showStatus('Feed checked: up to date.');
          }
        } catch (err) {
          console.error('[Feed Refresh Error]:', err);
          showStatus('Failed to refresh feed.');
        } finally {
          if (refreshFeedBtn) {
            const rl = refreshFeedBtn.querySelector('span');
            if (rl) rl.textContent = 'Refresh Feed';
            else refreshFeedBtn.textContent = '↻ Refresh';
          }
          setTimeout(hideStatus, 2000);
        }
      });
    }

    header._currentEpisodes = episodes;
    const playAllBtn = header.querySelector('#btn-feed-play-all');
    if (playAllBtn) {
      playAllBtn.addEventListener('click', () => {
        const currentEpisodes = header._currentEpisodes || [];
        if (currentEpisodes.length === 0) return;
        const feedContext = {
          type: 'feed',
          id: feedUrl,
          title: meta.title || 'Podcast Show',
          items: currentEpisodes
        };
        if (state.isShuffle) {
          const randIdx = Math.floor(Math.random() * currentEpisodes.length);
          playEpisode(currentEpisodes[randIdx], null, feedContext);
        } else {
          playEpisode(currentEpisodes[0], null, feedContext);
        }
      });
    }

    const btnShuffle = header.querySelector('#btn-feed-shuffle');
    if (btnShuffle) {
      btnShuffle.addEventListener('click', () => {
        toggleShuffle();
      });
    }

    const copyLinkBtn = header.querySelector('#btn-copy-link');
    if (copyLinkBtn) {
      copyLinkBtn.addEventListener('click', async () => {
        const shareUrl = `${window.location.origin}/?feed=${encodeURIComponent(feedUrl)}#feed=${encodeURIComponent(feedUrl)}`;
        try {
          await navigator.clipboard.writeText(shareUrl);
          const linkLabel = copyLinkBtn.querySelector('span');
          if (linkLabel) linkLabel.textContent = 'Copied!';
          else copyLinkBtn.textContent = 'Copied!';
          showToast(typeof t === 'function' ? t('toast.podcast_link_copied') : 'Podcast link copied to clipboard');
          setTimeout(() => {
            if (copyLinkBtn) {
              const ll = copyLinkBtn.querySelector('span');
              if (ll) ll.textContent = 'Copy Link';
              else copyLinkBtn.textContent = 'Copy Link';
            }
          }, 2000);
        } catch (_) {
          window.prompt('Copy podcast link:', shareUrl);
        }
      });
    }

    const shareFeedLink = header.querySelector('#btn-share-feed-link');
    if (shareFeedLink) {
      shareFeedLink.addEventListener('click', () => {
        shareFeed(feedUrl, meta.title);
      });
    }

    const muteBtn = header.querySelector('#btn-feed-mute');
    if (muteBtn) {
      muteBtn.addEventListener('click', () => {
        toggleMuteFeed(feedUrl);
      });
    }

    const actionBtn = header.querySelector('#btn-feed-action');
    if (actionBtn) {
      actionBtn.addEventListener('click', () => {
        if (state.feeds.includes(feedUrl)) {
          promptRemoveFeed(feedUrl);
        } else {
          addFeed(feedUrl, meta.title, meta.artwork);
          header.dataset.feedUrl = '';
          renderFeedDetail(feedUrl);
        }
      });
    }

    header.querySelector('#btn-copy-rss').addEventListener('click', () => {
      navigator.clipboard.writeText(feedUrl).then(() => {
        const btn = header.querySelector('#btn-copy-rss');
        const rssLabel = btn?.querySelector('span');
        if (rssLabel) rssLabel.textContent = 'Copied!';
        else if (btn) btn.textContent = 'Copied!';
        setTimeout(() => {
          const rl = btn?.querySelector('span');
          if (rl) rl.textContent = 'Copy RSS Feed';
          else if (btn) btn.textContent = 'Copy RSS';
        }, 2000);
      });
    });

    const epBadge = header.querySelector('#feed-episodes-badge');
    if (epBadge) {
      epBadge.addEventListener('click', () => {
        const currentMeta = state.feedMetadata[cleanUrl] || state.feedMetadata[feedUrl] || {};
        const currentEps = state.allEpisodes.filter(e => e.feedUrl === cleanUrl || e.feedUrl === feedUrl);
        const currentExpected = currentMeta.episodesCount || 0;
        const pId = currentMeta.playlistId || (feedUrl.includes('list=') ? feedUrl.split('list=')[1].split('&')[0] : null);
        const currentlyPaging = pId && _activeYtPaginations.has(pId);

        if (currentExpected && currentEps.length < currentExpected && !currentlyPaging) {
          if (pId) {
            showToast(typeof t === 'function' ? t('toast.resuming_sync') : 'Resuming episode sync...');
            startYouTubeBackgroundPaging(pId, feedUrl, currentMeta.nextToken || null);
            renderFeedDetail(feedUrl);
          } else {
            showToast(typeof t === 'function' ? t('toast.syncing_latest') : 'Syncing latest episodes...');
            const refreshBtn = header.querySelector('#btn-refresh-feed-detail');
            if (refreshBtn) refreshBtn.click();
          }
        }
      });
    }
  } else {
    header._currentEpisodes = episodes;
    const btnShuffle = header.querySelector('#btn-feed-shuffle');
    if (btnShuffle) {
      btnShuffle.classList.toggle('is-active', state.isShuffle === true);
      btnShuffle.setAttribute('aria-pressed', String(state.isShuffle === true));
    }
    const chk = header.querySelector('#chk-feed-shuffle');
    if (chk) {
      chk.checked = state.isShuffle === true;
    }
    const badge = header.querySelector('#feed-episodes-badge');
    if (badge) {
      badge.textContent = badgeText;
      badge.style.cursor = isPartial && !isPaging ? 'pointer' : 'default';
      badge.title = isPartial && !isPaging ? 'Click to resume syncing remaining episodes' : isPaging ? 'Sync in progress' : '';
      if (isPartial && !isPaging) {
        badge.classList.add('feed-sync-resumable');
      } else {
        badge.classList.remove('feed-sync-resumable');
      }
    }
    const actionBtn = header.querySelector('#btn-feed-action');
    if (actionBtn) {
      actionBtn.className = `feed-btn-action btn-feed-action ${isSubbed ? 'is-subbed' : 'is-unsubbed'}`;
      actionBtn.innerHTML = isSubbed
        ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg><span class="sub-label-default">${typeof t === 'function' ? t('card.subscribed') : 'Subscribed'}</span><span class="sub-label-hover">${typeof t === 'function' ? t('card.unsubscribe') : 'Unsubscribe'}</span>`
        : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg><span>${typeof t === 'function' ? t('card.subscribe') : 'Subscribe'}</span>`;
    }
    const muteBtn = header.querySelector('#btn-feed-mute');
    if (muteBtn) {
      muteBtn.className = `feed-dropdown-item ${isMuted ? 'is-muted' : ''}`;
      muteBtn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${isMuted ? '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>' : '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path>'}</svg>
        <span>${isMuted ? 'Unmute in Timeline' : 'Mute in Timeline'}</span>
      `;
    }
    const existingMutedPill = header.querySelector('.feed-muted-pill');
    if (isSubbed && isMuted) {
      if (!existingMutedPill) {
        const actionBar = header.querySelector('.feed-detail-action-bar');
        if (actionBar) {
          const span = document.createElement('span');
          span.className = 'feed-muted-pill';
          span.textContent = 'Timeline Muted';
          actionBar.appendChild(span);
        }
      }
    } else if (existingMutedPill) {
      existingMutedPill.remove();
    }
  }

  const list = elements.feedDetailEpisodes;
  if (!list) return;
  if (_feedDetailObserver) {
    _feedDetailObserver.disconnect();
    _feedDetailObserver = null;
  }
  list.innerHTML = '';

  if (totalCount === 0) {
    if (!isSubbed && !previewLoadingSet.has(feedUrl)) {
      previewLoadingSet.add(feedUrl);
      list.innerHTML = `
        <div class="empty-state">
          <div class="spinner" style="margin: 0 auto 1.25rem auto; width: 32px; height: 32px; border: 3px solid var(--border-light); border-top-color: var(--text-primary); border-radius: 50%;"></div>
          <h3>${typeof t === 'function' ? t('preview.loading_episodes') : 'Loading episodes preview...'}</h3>
          <p>${typeof t === 'function' ? t('preview.fetching_episodes') : 'Fetching episodes so you can listen before adding.'}</p>
        </div>
      `;
      const renderPreviewError = () => {
        list.innerHTML = `
          <div class="empty-state">
            <h3>${typeof t === 'function' ? t('preview.error_title') : 'Unable to load preview'}</h3>
            <p>${typeof t === 'function' ? t('preview.error_rss') : 'Could not fetch RSS feed for this podcast.'}</p>
            <button type="button" class="btn btn-primary" id="btn-retry-preview" style="margin-top: 1rem; display: inline-flex; align-items: center; gap: 6px;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6"></path><path d="M1 20v-6h6"></path><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>
              <span>${typeof t === 'function' ? t('preview.retry') : 'Retry preview'}</span>
            </button>
          </div>
        `;
        const retryBtn = list.querySelector('#btn-retry-preview');
        if (retryBtn) {
          retryBtn.addEventListener('click', () => {
            previewLoadingSet.delete(feedUrl);
            renderFeedDetail(feedUrl);
          });
        }
      };

      const resolveFeedByTitleFallback = async (showTitle, failedUrl) => {
        if (!showTitle) return null;
        const endpoints = [
          `https://itunes.apple.com/search?media=podcast&entity=podcast&term=${encodeURIComponent(showTitle)}&limit=5`,
          `/api/search-directory?term=${encodeURIComponent(showTitle)}&limit=5`
        ];
        for (const epUrl of endpoints) {
          try {
            const r = await fetch(epUrl);
            if (!r.ok) continue;
            const d = await r.json();
            const results = Array.isArray(d?.results) ? d.results : [];
            const norm = showTitle.toLowerCase().trim();
            results.sort((a, b) => {
              const aEx = (a.collectionName || '').toLowerCase().trim() === norm ? 1 : 0;
              const bEx = (b.collectionName || '').toLowerCase().trim() === norm ? 1 : 0;
              return bEx - aEx;
            });
            const match = results.find(item => item.feedUrl && item.feedUrl !== failedUrl);
            if (match) return match;
          } catch (_) {}
        }
        return null;
      };

      const previewIncoming = [];
      fetchSingleFeed(feedUrl, previewIncoming, state.feedMetadata, { force: true }).then(async (res) => {
        if (res && res.episodes && res.episodes.length > 0) {
          _setLruCache(_feedDetailPreviewCache, cleanUrl, previewIncoming, 50);
          _setLruCache(_feedDetailPreviewCache, feedUrl, previewIncoming, 50);
          previewLoadingSet.delete(feedUrl);
          header.dataset.feedUrl = '';
          renderFeedDetail(feedUrl);
          return;
        }
        const resolved = await resolveFeedByTitleFallback(meta.title, feedUrl);
        if (resolved && resolved.feedUrl) {
          const newUrl = resolved.feedUrl;
          const previewIncoming2 = [];
          const res2 = await fetchSingleFeed(newUrl, previewIncoming2, state.feedMetadata, { force: true }).catch(() => null);
          previewLoadingSet.delete(feedUrl);
          if (res2 && res2.episodes && res2.episodes.length > 0) {
            const newCleanUrl = (typeof sanitizeFeedUrl === 'function' ? sanitizeFeedUrl(newUrl) : newUrl) || newUrl;
            _setLruCache(_feedDetailPreviewCache, newCleanUrl, previewIncoming2, 50);
            _setLruCache(_feedDetailPreviewCache, newUrl, previewIncoming2, 50);
            state.feedMetadata[newUrl] = {
              ...(state.feedMetadata[feedUrl] || {}),
              ...(state.feedMetadata[newUrl] || {}),
              title: state.feedMetadata[newUrl]?.title || meta.title || resolved.collectionName || '',
              artwork: state.feedMetadata[newUrl]?.artwork || meta.artwork || resolved.artworkUrl100 || resolved.artworkUrl60 || ''
            };
            state.activeFeedDetailUrl = newUrl;
            header.dataset.feedUrl = '';
            renderFeedDetail(newUrl);
            return;
          }
        }
        previewLoadingSet.delete(feedUrl);
        renderPreviewError();
      }).catch(() => {
        previewLoadingSet.delete(feedUrl);
        renderPreviewError();
      });
      return;
    }
    list.innerHTML = `<div class="empty-state"><h3>${typeof t === 'function' ? t('preview.no_episodes') : 'No episodes found for this podcast'}</h3></div>`;
    return;
  }

  if (episodes.length === 0) {
    list.innerHTML = `<div class="empty-state"><h3>No matching episodes</h3><p>No episodes in this podcast match "${escapeHtml(state.searchQuery)}".</p></div>`;
    return;
  }

  const feedContext = {
    type: 'feed',
    id: feedUrl,
    title: meta.title || 'Podcast Show',
    items: episodes
  };

  const BATCH_SIZE = 30;
  let renderedCount = 0;

  const appendFeedDetailBatch = () => {
    const oldSentinel = list.querySelector('.feed-detail-sentinel');
    if (oldSentinel) oldSentinel.remove();
    const end = Math.min(renderedCount + BATCH_SIZE, episodes.length);
    const frag = document.createDocumentFragment();
    for (let i = renderedCount; i < end; i++) {
      frag.appendChild(createEpisodeCard(episodes[i], feedContext, i));
    }
    list.appendChild(frag);
    renderedCount = end;

    if (renderedCount < episodes.length) {
      const sentinel = document.createElement('div');
      sentinel.className = 'feed-detail-sentinel timeline-sentinel';
      list.appendChild(sentinel);
      if ('IntersectionObserver' in window) {
        if (_feedDetailObserver) _feedDetailObserver.disconnect();
        _feedDetailObserver = new IntersectionObserver((entries) => {
          if (entries[0] && entries[0].isIntersecting) {
            _feedDetailObserver.disconnect();
            appendFeedDetailBatch();
          }
        }, { rootMargin: '400px' });
        _feedDetailObserver.observe(sentinel);
      } else {
        while (renderedCount < episodes.length) {
          appendFeedDetailBatch();
        }
      }
    } else if (!state.searchQuery && !meta._archiveExhausted && !feedUrl.includes('youtube.com/playlist') && episodes.length >= 40) {
      const existingLoadMore = list.querySelector('#btn-load-older-episodes-wrap');
      if (existingLoadMore) existingLoadMore.remove();
      const wrap = document.createElement('div');
      wrap.id = 'btn-load-older-episodes-wrap';
      wrap.style.cssText = 'display:flex;justify-content:center;padding:1rem 0 1.5rem 0;';
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.id = 'btn-load-older-episodes';
      loadBtn.className = 'btn btn-secondary';
      loadBtn.textContent = 'Load older episodes';
      loadBtn.addEventListener('click', async () => {
        loadBtn.disabled = true;
        loadBtn.textContent = 'Loading older episodes...';
        try {
          const allForFeed = state.allEpisodes.filter(e => e.feedUrl === cleanUrl || e.feedUrl === feedUrl);
          const offset = isSubbed ? allForFeed.length : episodes.length;
          const res = await fetch(`/api/feed?url=${encodeURIComponent(feedUrl)}&offset=${offset}&limit=100`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          const incoming = Array.isArray(data.episodes) ? data.episodes : [];
          const existingKeys = new Set(
            (isSubbed ? state.allEpisodes : episodes).map(e => `${e.feedUrl || ''}::${e.guid || e.audioUrl || e.title}`)
          );
          let addedCount = 0;
          const targetMeta = state.feedMetadata[cleanUrl] || state.feedMetadata[feedUrl] || meta;
          for (const rawEp of incoming) {
            const ep = {
              ...rawEp,
              feedUrl: isSubbed ? cleanUrl : feedUrl,
              podcastTitle: rawEp.podcastTitle || targetMeta.title || 'Podcast',
              artwork: rawEp.artwork || targetMeta.artwork || ''
            };
            const k = `${ep.feedUrl || ''}::${ep.guid || ep.audioUrl || ep.title}`;
            if (!existingKeys.has(k)) {
              existingKeys.add(k);
              if (isSubbed) {
                state.allEpisodes.push(ep);
              } else {
                episodes.push(ep);
              }
              addedCount++;
            }
          }
          if (!data.hasMore || addedCount === 0) {
            targetMeta._archiveExhausted = true;
          }
          if (isSubbed && addedCount > 0 && typeof idbStore !== 'undefined' && idbStore && typeof idbStore.set === 'function') {
            idbStore.set(STORAGE_KEYS.CACHED_EPISODES, state.allEpisodes).catch(() => {});
          }
          if (!isSubbed && addedCount > 0) {
            _setLruCache(_feedDetailPreviewCache, cleanUrl, episodes, 50);
            _setLruCache(_feedDetailPreviewCache, feedUrl, episodes, 50);
          }
          if (addedCount > 0 && typeof showToast === 'function') {
            showToast(`Loaded ${addedCount} older episodes`);
          } else if (typeof showToast === 'function') {
            showToast('All available episodes loaded');
          }
          renderFeedDetail(feedUrl);
        } catch (err) {
          loadBtn.disabled = false;
          loadBtn.textContent = 'Load older episodes';
          if (typeof showToast === 'function') showToast('Could not load older episodes');
        }
      });
      wrap.appendChild(loadBtn);
      list.appendChild(wrap);
    }
  };

  appendFeedDetailBatch();
}

