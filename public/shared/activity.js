/**
 * Anypod Central Activity Tracker & Global Progress Bar
 * Tracks active background tasks and maintains a 30-entry ring buffer log.
 */
(function (global) {
  'use strict';

  const MAX_LOG_ENTRIES = 30;
  const activeTasks = new Map();
  const activityLog = [];

  function _t(key, vars, fallback) {
    if (typeof global.t === 'function') return global.t(key, vars);
    return fallback || key;
  }

  function _formatTime(date) {
    return date.toTimeString().slice(0, 8);
  }

  function _formatDuration(ms) {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function render() {
    const doc = global.document;
    if (!doc) return;

    const bar = doc.getElementById('global-progress-bar');
    const fill = doc.getElementById('global-progress-fill');
    const pill = doc.getElementById('activity-pill');
    const pillText = doc.getElementById('activity-pill-text');
    const pillSpinner = doc.getElementById('activity-pill-spinner');

    const count = activeTasks.size;

    if (bar && fill) {
      if (count > 0) {
        bar.classList.remove('hidden');
        bar.setAttribute('aria-hidden', 'false');
        let hasDeterminate = false;
        let sum = 0;
        let detCount = 0;
        activeTasks.forEach((task) => {
          if (typeof task.progress === 'number' && !Number.isNaN(task.progress)) {
            hasDeterminate = true;
            sum += Math.max(0, Math.min(100, task.progress));
            detCount++;
          }
        });
        if (hasDeterminate && detCount > 0) {
          bar.classList.remove('is-indeterminate');
          fill.style.width = `${Math.round(sum / detCount)}%`;
        } else {
          bar.classList.add('is-indeterminate');
          fill.style.width = '35%';
        }
      } else {
        bar.classList.add('hidden');
        bar.classList.remove('is-indeterminate');
        bar.setAttribute('aria-hidden', 'true');
        fill.style.width = '0%';
      }
    }

    if (pill) {
      pill.classList.toggle('hidden', count === 0);
      pill.classList.toggle('is-busy', count > 0);
    }

    const drawer = doc.getElementById('activity-drawer');
    if (drawer && !drawer.classList.contains('hidden')) {
      renderDrawerContent();
    }
  }

  function renderDrawerContent() {
    const doc = global.document;
    if (!doc) return;
    const activeList = doc.getElementById('activity-active-list');
    const logList = doc.getElementById('activity-log-list');

    if (activeList) {
      if (activeTasks.size === 0) {
        activeList.innerHTML = `<div class="activity-empty">${_t('activity.none_active', null, 'No active background tasks.')}</div>`;
      } else {
        activeList.innerHTML = Array.from(activeTasks.values()).map((task) => {
          const pct = typeof task.progress === 'number' ? `${Math.round(task.progress)}%` : '';
          return `
            <div class="activity-task-item">
              <div class="activity-task-row">
                <span class="activity-spinner-dot"></span>
                <span class="activity-task-label">${task.label}</span>
                ${pct ? `<span class="activity-task-pct">${pct}</span>` : ''}
              </div>
              ${typeof task.progress === 'number'
                ? `<div class="activity-task-bar"><div class="activity-task-bar-fill" style="width:${Math.round(task.progress)}%"></div></div>`
                : ''}
            </div>
          `;
        }).join('');
      }
    }

    if (logList) {
      if (activityLog.length === 0) {
        logList.innerHTML = `<div class="activity-empty">${_t('activity.none_log', null, 'No recent activity recorded yet.')}</div>`;
      } else {
        logList.innerHTML = activityLog.map((entry) => {
          const icon = entry.status === 'error' ? '✕' : '✓';
          const cls = entry.status === 'error' ? 'is-error' : 'is-ok';
          const detailStr = entry.detail ? ` — ${entry.detail}` : '';
          return `
            <div class="activity-log-item ${cls}">
              <span class="activity-log-time">${entry.time}</span>
              <span class="activity-log-icon">${icon}</span>
              <span class="activity-log-text">${entry.label}${detailStr} <span class="activity-log-dur">(${entry.duration})</span></span>
            </div>
          `;
        }).join('');
      }
    }
  }

  function start(id, label) {
    if (!id) return;
    activeTasks.set(id, {
      id,
      label: label || id,
      progress: null,
      startedAt: Date.now()
    });
    render();
  }

  function update(id, progress, label) {
    const task = activeTasks.get(id);
    if (!task) return;
    if (typeof progress === 'number') task.progress = progress;
    if (label) task.label = label;
    render();
  }

  function finish(id, status = 'ok', detail = '') {
    const task = activeTasks.get(id);
    const elapsed = task ? Date.now() - task.startedAt : 0;
    const label = task ? task.label : id;
    activeTasks.delete(id);

    activityLog.unshift({
      time: _formatTime(new Date()),
      label,
      status,
      detail,
      duration: _formatDuration(elapsed)
    });
    if (activityLog.length > MAX_LOG_ENTRIES) {
      activityLog.length = MAX_LOG_ENTRIES;
    }
    render();
  }

  function clearLog() {
    activityLog.length = 0;
    render();
  }

  const tracker = {
    start,
    update,
    finish,
    clearLog,
    render,
    renderDrawerContent,
    get activeTasks() { return activeTasks; },
    get activityLog() { return activityLog; }
  };

  global.activityTracker = tracker;

  if (global.AnypodI18n && typeof global.AnypodI18n.onLanguageChange === 'function') {
    global.AnypodI18n.onLanguageChange(() => render());
  }
})(window);
