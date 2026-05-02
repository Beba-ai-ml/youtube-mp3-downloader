/* ==========================================================================
   Pobieranie YT - Application Logic
   ========================================================================== */

(function () {
  'use strict';

  // ===== State =====
  const state = {
    queue: [],           // Array of { id, url, title, status, retries, error }
    isRunning: false,
    isPaused: false,
    currentIndex: -1,
    outputDirHandle: null, // File System Access API directory handle
    downloadTimes: [],     // For ETA calculation
  };

  // Status constants
  const STATUS = {
    PENDING: 'pending',
    DOWNLOADING: 'downloading',
    DONE: 'done',
    ERROR: 'error',
    SKIPPED: 'skipped',
    INVALID: 'invalid',
    DUPLICATE: 'duplicate',
  };

  // ===== DOM References =====
  const dom = {
    dropZone: document.getElementById('drop-zone'),
    fileInput: document.getElementById('file-input'),
    fileInfo: document.getElementById('file-info'),
    queueTbody: document.getElementById('queue-tbody'),
    queueCount: document.getElementById('queue-count'),
    emptyState: document.getElementById('empty-state'),
    tableWrapper: document.querySelector('.table-wrapper'),
    btnStart: document.getElementById('btn-start'),
    btnPause: document.getElementById('btn-pause'),
    btnSkip: document.getElementById('btn-skip'),
    btnRetry: document.getElementById('btn-retry'),
    btnCancel: document.getElementById('btn-cancel'),
    speedSlider: document.getElementById('speed-slider'),
    speedValue: document.getElementById('speed-value'),
    formatSelect: document.getElementById('format-select'),
    folderPickerBtn: document.getElementById('folder-picker-btn'),
    folderPath: document.getElementById('folder-path'),
    progressLabel: document.getElementById('progress-label'),
    progressStats: document.getElementById('progress-stats'),
    progressBarFill: document.getElementById('progress-bar-fill'),
    progressEta: document.getElementById('progress-eta'),
    progressPercent: document.getElementById('progress-percent'),
  };

  // ===== CSV Parser =====
  const csvParser = {
    YOUTUBE_REGEX: /(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/)|youtu\.be\/)([\w-]{11})/i,

    HEADER_KEYWORDS: ['url', 'link', 'linki', 'links', 'youtube', 'yt'],

    parse(text) {
      const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      if (lines.length === 0) return [];

      // Check if first line is a header
      const firstLine = lines[0].toLowerCase().replace(/["',]/g, '');
      const isHeader = this.HEADER_KEYWORDS.some(kw => firstLine.includes(kw));
      const dataLines = isHeader ? lines.slice(1) : lines;

      const results = [];
      for (const line of dataLines) {
        // Take first column (handle comma/semicolon/tab delimiters)
        const columns = line.split(/[,;\t]/);
        const raw = columns[0].replace(/^["']+|["']+$/g, '').trim();
        if (!raw) continue;

        const match = raw.match(this.YOUTUBE_REGEX);
        results.push({
          id: crypto.randomUUID(),
          url: raw,
          videoId: match ? match[1] : null,
          title: '',
          status: match ? STATUS.PENDING : STATUS.INVALID,
          retries: 0,
          error: match ? '' : 'Invalid YouTube URL',
        });
      }

      return results;
    },

    extractVideoId(url) {
      const match = url.match(this.YOUTUBE_REGEX);
      return match ? match[1] : null;
    },
  };

  // ===== Title Fetcher =====
  const titleFetcher = {
    async fetchTitle(url) {
      try {
        const encoded = encodeURIComponent(url);
        const resp = await fetch(`https://noembed.com/embed?url=${encoded}`);
        if (!resp.ok) return null;
        const data = await resp.json();
        return data.title || null;
      } catch {
        return null;
      }
    },

    async fetchAllTitles(queue) {
      const validItems = queue.filter(item => item.status !== STATUS.INVALID);
      // Fetch in parallel batches of 5 to not overwhelm the API
      const batchSize = 5;
      for (let i = 0; i < validItems.length; i += batchSize) {
        const batch = validItems.slice(i, i + batchSize);
        const promises = batch.map(async (item) => {
          const title = await this.fetchTitle(item.url);
          if (title) {
            item.title = title;
            uiController.updateRow(item);
          }
        });
        await Promise.all(promises);
      }
    },
  };

  // ===== Rate Limiter (Token Bucket) =====
  const rateLimiter = {
    tokens: 10,
    maxTokens: 10,
    lastRefill: Date.now(),
    refillRate: 10, // tokens per minute

    setRate(perMinute) {
      this.refillRate = perMinute;
      this.maxTokens = perMinute;
    },

    refill() {
      const now = Date.now();
      const elapsed = (now - this.lastRefill) / 60000; // minutes
      this.tokens = Math.min(this.maxTokens, this.tokens + elapsed * this.refillRate);
      this.lastRefill = now;
    },

    async acquire() {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return true;
      }
      // Wait until a token is available
      const waitMs = ((1 - this.tokens) / this.refillRate) * 60000;
      await new Promise(resolve => setTimeout(resolve, waitMs + 50));
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return true;
      }
      return false;
    },
  };

  // ===== Duplicate Detection =====
  const dedupManager = {
    STORAGE_KEY: 'yt-downloaded-hashes',

    getHashes() {
      try {
        const raw = localStorage.getItem(this.STORAGE_KEY);
        return raw ? JSON.parse(raw) : [];
      } catch {
        return [];
      }
    },

    saveHash(url) {
      try {
        const hashes = this.getHashes();
        const hash = this.hashUrl(url);
        if (!hashes.includes(hash)) {
          hashes.push(hash);
          localStorage.setItem(this.STORAGE_KEY, JSON.stringify(hashes));
        }
      } catch { /* localStorage unavailable */ }
    },

    isDuplicate(url) {
      const hash = this.hashUrl(url);
      return this.getHashes().includes(hash);
    },

    hashUrl(url) {
      // Simple hash: normalize URL and use it as-is (or extract video ID)
      const id = csvParser.extractVideoId(url);
      return id || url.trim().toLowerCase();
    },

    markDuplicates(queue) {
      queue.forEach(item => {
        if (item.status === STATUS.PENDING && this.isDuplicate(item.url)) {
          item.status = STATUS.DUPLICATE;
        }
      });
    },
  };

  // ===== Cobalt Auth Manager (Turnstile + JWT) =====
  const cobaltAuth = {
    instances: [
      { api: 'https://cobalt-backend.canine.tools/' },
      { api: 'https://cobalt-api.meowing.de/' },
      { api: 'https://capi.3kh0.net/' },
    ],
    activeInstance: null,
    turnstileSitekey: null,
    jwtToken: null,
    jwtExpiry: 0,
    turnstileWidgetId: null,
    _resolveToken: null,

    async init() {
      // Try each instance until one responds
      for (const inst of this.instances) {
        try {
          const resp = await fetch(inst.api, {
            headers: { 'Accept': 'application/json' },
            signal: AbortSignal.timeout(5000),
          });
          const data = await resp.json();
          if (data.cobalt?.turnstileSitekey && data.cobalt?.services?.includes('youtube')) {
            this.activeInstance = inst.api;
            this.turnstileSitekey = data.cobalt.turnstileSitekey;
            console.log(`[cobalt] Using instance: ${inst.api}`);
            return true;
          }
        } catch { /* try next */ }
      }
      console.error('[cobalt] No working instance found');
      return false;
    },

    async getToken() {
      // Return cached JWT if still valid (with 30s buffer)
      if (this.jwtToken && Date.now() < this.jwtExpiry - 30000) {
        return this.jwtToken;
      }

      // Solve Turnstile challenge
      const turnstileResponse = await this._solveTurnstile();
      if (!turnstileResponse) throw new Error('Turnstile challenge failed');

      // Exchange for JWT
      const resp = await fetch(this.activeInstance + 'session', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'cf-turnstile-response': turnstileResponse,
        },
      });

      if (!resp.ok) {
        throw new Error(`Session error (${resp.status})`);
      }

      const data = await resp.json();
      this.jwtToken = data.token;
      // JWT typically valid for 120s, we'll refresh at 90s
      this.jwtExpiry = Date.now() + 90000;
      console.log('[cobalt] JWT obtained');
      return this.jwtToken;
    },

    _solveTurnstile() {
      return new Promise((resolve) => {
        // Wait for Turnstile script to load
        const waitForTurnstile = () => {
          if (typeof turnstile === 'undefined') {
            setTimeout(waitForTurnstile, 200);
            return;
          }

          // Remove old widget if exists
          if (this.turnstileWidgetId !== null) {
            try { turnstile.remove(this.turnstileWidgetId); } catch {}
            this.turnstileWidgetId = null;
          }

          this.turnstileWidgetId = turnstile.render('#turnstile-container', {
            sitekey: this.turnstileSitekey,
            callback: (token) => {
              resolve(token);
            },
            'error-callback': () => {
              resolve(null);
            },
            'expired-callback': () => {
              resolve(null);
            },
            appearance: 'interaction-only',
            retry: 'auto',
          });
        };
        waitForTurnstile();
      });
    },
  };

  // ===== Download Engine (cobalt.tools API) =====
  const downloadEngine = {
    MAX_RETRIES: 2,
    RETRY_DELAY: 3000, // 3 seconds
    abortController: null,
    initialized: false,

    getSelectedBitrate() {
      return dom.formatSelect.value;
    },

    async ensureInit() {
      if (this.initialized) return;
      const ok = await cobaltAuth.init();
      if (!ok) throw new Error('No cobalt instance available. Try refreshing the page.');
      this.initialized = true;
    },

    async downloadItem(item) {
      item.status = STATUS.DOWNLOADING;
      uiController.updateRow(item);

      const startTime = Date.now();
      let lastError = '';

      try {
        await this.ensureInit();
      } catch (err) {
        item.status = STATUS.ERROR;
        item.error = err.message;
        uiController.updateRow(item);
        queueManager.saveState();
        return;
      }

      for (let attempt = 0; attempt <= this.MAX_RETRIES; attempt++) {
        if (item.status === STATUS.SKIPPED) return;

        if (attempt > 0) {
          await new Promise(r => setTimeout(r, this.RETRY_DELAY));
          if (item.status === STATUS.SKIPPED) return;
          item.retries = attempt;
          uiController.updateRow(item);
        }

        try {
          this.abortController = new AbortController();
          const signal = this.abortController.signal;

          // Get JWT token (auto-refreshes via Turnstile)
          const jwt = await cobaltAuth.getToken();

          // Request audio URL from cobalt
          const cobaltResp = await fetch(cobaltAuth.activeInstance, {
            method: 'POST',
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${jwt}`,
            },
            body: JSON.stringify({
              url: item.url,
              audioFormat: 'mp3',
              audioBitrate: this.getSelectedBitrate(),
              downloadMode: 'audio',
            }),
            signal,
          });

          if (!cobaltResp.ok) {
            if (cobaltResp.status === 429) {
              lastError = 'Rate limited - try again later';
              continue;
            }
            if (cobaltResp.status === 401 || cobaltResp.status === 403) {
              // JWT expired or invalid - force refresh
              cobaltAuth.jwtToken = null;
              cobaltAuth.jwtExpiry = 0;
              lastError = 'Auth expired - retrying...';
              continue;
            }
            try {
              const errData = await cobaltResp.json();
              lastError = errData.error?.code
                ? this.mapErrorCode(errData.error.code) || `Error: ${errData.error.code}`
                : `API error (${cobaltResp.status})`;
            } catch {
              lastError = `API error (${cobaltResp.status})`;
            }
            continue;
          }

          const data = await cobaltResp.json();

          if (data.status === 'error') {
            lastError = this.mapErrorCode(data.error?.code) || 'Download failed';
            continue;
          }

          if (data.status === 'picker') {
            const audioUrl = data.audio;
            if (!audioUrl) {
              lastError = 'No audio URL in picker response';
              continue;
            }
            await this.saveFile(audioUrl, data.audioFilename || this.makeFilename(item), signal);
            item.status = STATUS.DONE;
            state.downloadTimes.push(Date.now() - startTime);
            dedupManager.saveHash(item.url);
            uiController.updateRow(item);
            queueManager.saveState();
            return;
          }

          if (data.status === 'tunnel' || data.status === 'redirect') {
            const downloadUrl = data.url;
            if (!downloadUrl) {
              lastError = 'No download URL returned';
              continue;
            }

            await this.saveFile(downloadUrl, data.filename || this.makeFilename(item), signal);
            item.status = STATUS.DONE;
            state.downloadTimes.push(Date.now() - startTime);
            dedupManager.saveHash(item.url);
            uiController.updateRow(item);
            queueManager.saveState();
            return;
          }

          lastError = `Unsupported response: ${data.status}`;
          continue;

        } catch (err) {
          if (err.name === 'AbortError') {
            if (item.status !== STATUS.SKIPPED) {
              item.status = STATUS.SKIPPED;
            }
            uiController.updateRow(item);
            queueManager.saveState();
            return;
          }
          lastError = err.message || 'Network error';
        }
      }

      // All retries exhausted
      item.status = STATUS.ERROR;
      item.error = lastError;
      uiController.updateRow(item);
      queueManager.saveState();
    },

    async saveFile(url, filename, signal) {
      // If we have a directory handle (File System Access API), write there
      if (state.outputDirHandle) {
        try {
          const resp = await fetch(url, { signal });
          if (!resp.ok) throw new Error(`Download failed (${resp.status})`);
          const blob = await resp.blob();

          const fileHandle = await state.outputDirHandle.getFileHandle(filename, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(blob);
          await writable.close();
          return;
        } catch (err) {
          if (err.name === 'AbortError') throw err;
          // Fall through to standard download
        }
      }

      // Fallback: trigger browser download via hidden anchor
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      // Small delay before cleanup to ensure download starts
      await new Promise(r => setTimeout(r, 200));
      a.remove();
    },

    makeFilename(item) {
      const title = item.title || item.videoId || 'audio';
      // Sanitize filename
      const safe = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
      return `${safe}.mp3`;
    },

    mapErrorCode(code) {
      const errors = {
        'error.api.link.invalid': 'Invalid URL',
        'error.api.link.unsupported': 'Unsupported URL',
        'error.api.fetch.fail': 'Video unavailable',
        'error.api.fetch.critical': 'Video unavailable',
        'error.api.fetch.empty': 'No audio found',
        'error.api.content.video.unavailable': 'Video unavailable',
        'error.api.content.video.live': 'Cannot download livestreams',
        'error.api.content.video.private': 'Video is private',
        'error.api.content.video.age': 'Age-restricted video',
        'error.api.content.video.region': 'Region locked',
        'error.api.content.post.unavailable': 'Content unavailable',
        'error.api.rate_exceeded': 'Rate limited - try later',
        'error.api.auth.jwt.missing': 'Auth token missing - refreshing...',
        'error.api.auth.jwt.invalid': 'Auth token expired - refreshing...',
        'error.api.generic': 'Download failed',
      };
      return errors[code] || null;
    },

    abort() {
      if (this.abortController) {
        this.abortController.abort();
        this.abortController = null;
      }
    },
  };

  // ===== Queue Manager =====
  const queueManager = {
    async start() {
      if (state.queue.length === 0) return;
      state.isRunning = true;
      state.isPaused = false;
      uiController.updateControls();
      uiController.updateProgress();

      // Find first pending item
      const startIdx = state.queue.findIndex(item =>
        item.status === STATUS.PENDING
      );

      if (startIdx === -1) {
        this.finish();
        return;
      }

      for (let i = startIdx; i < state.queue.length; i++) {
        if (!state.isRunning) break;

        const item = state.queue[i];
        if (item.status !== STATUS.PENDING) continue;

        // Wait while paused
        while (state.isPaused && state.isRunning) {
          await new Promise(r => setTimeout(r, 200));
        }
        if (!state.isRunning) break;

        state.currentIndex = i;
        await rateLimiter.acquire();
        await downloadEngine.downloadItem(item);
        uiController.updateProgress();
        this.saveState();
      }

      this.finish();
    },

    finish() {
      state.isRunning = false;
      state.isPaused = false;
      state.currentIndex = -1;
      uiController.updateControls();
      uiController.updateProgress();
    },

    pause() {
      state.isPaused = true;
      uiController.updateControls();
    },

    resume() {
      state.isPaused = false;
      uiController.updateControls();
    },

    skip() {
      if (state.currentIndex >= 0 && state.currentIndex < state.queue.length) {
        const item = state.queue[state.currentIndex];
        if (item.status === STATUS.DOWNLOADING) {
          downloadEngine.abort();
          item.status = STATUS.SKIPPED;
          uiController.updateRow(item);
        }
      }
    },

    retryFailed() {
      state.queue.forEach(item => {
        if (item.status === STATUS.ERROR) {
          item.status = STATUS.PENDING;
          item.retries = 0;
          item.error = '';
          uiController.updateRow(item);
        }
      });
      this.start();
    },

    cancelAll() {
      if (!confirm('Na pewno?')) return;
      state.isRunning = false;
      state.isPaused = false;
      downloadEngine.abort();
      state.queue.forEach(item => {
        if (item.status === STATUS.DOWNLOADING || item.status === STATUS.PENDING) {
          item.status = STATUS.SKIPPED;
          uiController.updateRow(item);
        }
      });
      this.finish();
    },

    saveState() {
      try {
        localStorage.setItem('yt-queue-state', JSON.stringify({
          queue: state.queue,
          timestamp: Date.now(),
        }));
      } catch { /* localStorage might be full or unavailable */ }
    },

    loadState() {
      try {
        const saved = localStorage.getItem('yt-queue-state');
        if (!saved) return null;
        return JSON.parse(saved);
      } catch {
        return null;
      }
    },

    clearState() {
      try {
        localStorage.removeItem('yt-queue-state');
      } catch { /* ignore */ }
    },
  };

  // ===== UI Controller =====
  const uiController = {
    init() {
      // Clear placeholder rows
      dom.queueTbody.innerHTML = '';
      this.showEmptyState(true);
      this.updateControls();
      this.updateProgress();
    },

    showEmptyState(show) {
      dom.emptyState.style.display = show ? '' : 'none';
      dom.tableWrapper.style.display = show ? 'none' : '';
    },

    populateQueue(items) {
      state.queue = items;
      dom.queueTbody.innerHTML = '';

      if (items.length === 0) {
        this.showEmptyState(true);
        dom.queueCount.textContent = '0 items';
        return;
      }

      this.showEmptyState(false);
      dom.queueCount.textContent = `${items.length} item${items.length !== 1 ? 's' : ''}`;

      items.forEach((item, idx) => {
        const row = this.createRow(item, idx + 1);
        dom.queueTbody.appendChild(row);
      });

      dom.btnStart.disabled = false;
      this.updateProgress();
    },

    createRow(item, num) {
      const tr = document.createElement('tr');
      tr.dataset.id = item.id;

      // # column
      const tdNum = document.createElement('td');
      tdNum.className = 'col-num';
      tdNum.textContent = num;
      tr.appendChild(tdNum);

      // Link column
      const tdLink = document.createElement('td');
      tdLink.className = 'col-link';
      const linkSpan = document.createElement('span');
      linkSpan.className = 'link-text';
      linkSpan.textContent = item.url.replace(/^https?:\/\/(www\.)?/, '');
      tdLink.appendChild(linkSpan);
      tr.appendChild(tdLink);

      // Title column
      const tdTitle = document.createElement('td');
      tdTitle.className = 'col-title';
      tdTitle.textContent = item.title || (item.status === STATUS.INVALID ? '' : 'Loading...');
      tr.appendChild(tdTitle);

      // Status column
      const tdStatus = document.createElement('td');
      tdStatus.className = 'col-status';
      tdStatus.appendChild(this.createBadge(item));
      tr.appendChild(tdStatus);

      // Actions column
      const tdActions = document.createElement('td');
      tdActions.className = 'col-actions';
      tdActions.innerHTML = this.getActionsHTML(item);
      this.bindRowActions(tdActions, item);
      tr.appendChild(tdActions);

      return tr;
    },

    createBadge(item) {
      const badge = document.createElement('span');
      badge.className = `badge badge-${item.status}`;
      const labels = {
        [STATUS.PENDING]: 'Pending',
        [STATUS.DOWNLOADING]: 'Downloading...',
        [STATUS.DONE]: 'Done',
        [STATUS.ERROR]: item.error || 'Error',
        [STATUS.SKIPPED]: 'Skipped',
        [STATUS.INVALID]: 'Invalid',
        [STATUS.DUPLICATE]: 'Duplicate',
      };
      badge.textContent = labels[item.status] || item.status;
      return badge;
    },

    getActionsHTML(item) {
      const retryIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>';
      const removeIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';

      let html = '';
      if (item.status === STATUS.ERROR || item.status === STATUS.SKIPPED) {
        html += `<button class="btn-icon-only btn-table" data-action="retry" title="Retry">${retryIcon}</button>`;
      }
      html += `<button class="btn-icon-only btn-table" data-action="remove" title="Remove">${removeIcon}</button>`;
      return html;
    },

    bindRowActions(td, item) {
      td.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === 'retry') {
          item.status = STATUS.PENDING;
          item.retries = 0;
          item.error = '';
          this.updateRow(item);
        } else if (action === 'remove') {
          const idx = state.queue.findIndex(q => q.id === item.id);
          if (idx !== -1) {
            state.queue.splice(idx, 1);
            this.rebuildTable();
          }
        }
      });
    },

    updateRow(item) {
      const row = dom.queueTbody.querySelector(`tr[data-id="${item.id}"]`);
      if (!row) return;

      // Update title
      const titleCell = row.querySelector('.col-title');
      if (titleCell) {
        titleCell.textContent = item.title || (item.status === STATUS.INVALID ? '' : '');
      }

      // Update status badge
      const statusCell = row.querySelector('.col-status');
      if (statusCell) {
        statusCell.innerHTML = '';
        statusCell.appendChild(this.createBadge(item));
      }

      // Update actions
      const actionsCell = row.querySelector('.col-actions');
      if (actionsCell) {
        actionsCell.innerHTML = this.getActionsHTML(item);
        this.bindRowActions(actionsCell, item);
      }
    },

    rebuildTable() {
      dom.queueTbody.innerHTML = '';
      if (state.queue.length === 0) {
        this.showEmptyState(true);
        dom.queueCount.textContent = '0 items';
        dom.btnStart.disabled = true;
        return;
      }
      dom.queueCount.textContent = `${state.queue.length} item${state.queue.length !== 1 ? 's' : ''}`;
      state.queue.forEach((item, idx) => {
        dom.queueTbody.appendChild(this.createRow(item, idx + 1));
      });
    },

    updateControls() {
      const hasPending = state.queue.some(i => i.status === STATUS.PENDING);
      const hasErrors = state.queue.some(i => i.status === STATUS.ERROR);

      dom.btnStart.disabled = state.isRunning || !hasPending;
      dom.btnPause.disabled = !state.isRunning;
      dom.btnSkip.disabled = !state.isRunning;
      dom.btnRetry.disabled = state.isRunning || !hasErrors;
      dom.btnCancel.disabled = !state.isRunning;

      // Toggle pause/resume text
      const pauseText = dom.btnPause.childNodes[dom.btnPause.childNodes.length - 1];
      if (pauseText && pauseText.nodeType === Node.TEXT_NODE) {
        pauseText.textContent = state.isPaused ? 'Resume' : 'Pause';
      }
    },

    formatTime(ms) {
      const totalSec = Math.ceil(ms / 1000);
      if (totalSec < 60) return `${totalSec}s`;
      const min = Math.floor(totalSec / 60);
      const sec = totalSec % 60;
      if (min < 60) return `${min}m ${sec}s`;
      const hr = Math.floor(min / 60);
      const rm = min % 60;
      return `${hr}h ${rm}m`;
    },

    updateProgress() {
      const total = state.queue.length;
      const done = state.queue.filter(i =>
        i.status === STATUS.DONE || i.status === STATUS.SKIPPED || i.status === STATUS.ERROR || i.status === STATUS.DUPLICATE
      ).length;

      const percent = total > 0 ? Math.round((done / total) * 100) : 0;

      dom.progressStats.textContent = `${done} / ${total}`;
      dom.progressBarFill.style.width = `${percent}%`;
      dom.progressPercent.textContent = `${percent}%`;

      if (!state.isRunning && total === 0) {
        dom.progressLabel.textContent = 'Ready';
        dom.progressEta.textContent = '';
      } else if (!state.isRunning && done === total && total > 0) {
        dom.progressLabel.textContent = 'Complete';
        dom.progressEta.textContent = '';
      } else if (state.isPaused) {
        dom.progressLabel.textContent = 'Paused';
      } else if (state.isRunning) {
        dom.progressLabel.textContent = 'Downloading...';
        // ETA calculation based on average download time
        if (state.downloadTimes.length > 0) {
          const avgMs = state.downloadTimes.reduce((a, b) => a + b, 0) / state.downloadTimes.length;
          const remaining = total - done;
          const etaMs = avgMs * remaining;
          dom.progressEta.textContent = `~${this.formatTime(etaMs)} remaining`;
        }
      }
    },
  };

  // ===== File Upload Handlers =====
  function handleFileUpload(file) {
    if (!file) return;

    const validTypes = ['text/csv', 'text/plain', 'application/vnd.ms-excel'];
    const validExtensions = ['.csv', '.txt'];
    const ext = '.' + file.name.split('.').pop().toLowerCase();

    if (!validTypes.includes(file.type) && !validExtensions.includes(ext)) {
      dom.fileInfo.textContent = 'Please upload a CSV or TXT file.';
      return;
    }

    dom.fileInfo.textContent = `Loaded: ${file.name} (${(file.size / 1024).toFixed(1)} KB)`;

    const reader = new FileReader();
    reader.onload = function (e) {
      const text = e.target.result;
      const items = csvParser.parse(text);

      if (items.length === 0) {
        dom.fileInfo.textContent = 'No YouTube links found in the file.';
        return;
      }

      const validCount = items.filter(i => i.status === STATUS.PENDING).length;
      const invalidCount = items.filter(i => i.status === STATUS.INVALID).length;
      const dupCount = items.filter(i => i.status === STATUS.DUPLICATE).length;
      let info = `Loaded: ${file.name} - ${validCount} new link${validCount !== 1 ? 's' : ''}`;
      if (dupCount > 0) {
        info += `, ${dupCount} already downloaded`;
      }
      if (invalidCount > 0) {
        info += `, ${invalidCount} invalid`;
      }
      dom.fileInfo.textContent = info;

      // Check for duplicates before populating
      dedupManager.markDuplicates(items);

      uiController.populateQueue(items);
      queueManager.saveState();

      // Fetch titles asynchronously
      titleFetcher.fetchAllTitles(items);
    };
    reader.readAsText(file);
  }

  function initDragAndDrop() {
    const dz = dom.dropZone;

    dz.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });

    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });

    dz.addEventListener('dragleave', (e) => {
      e.preventDefault();
      // Only remove if we actually left the drop zone
      if (!dz.contains(e.relatedTarget)) {
        dz.classList.remove('dragover');
      }
    });

    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      const file = e.dataTransfer.files[0];
      handleFileUpload(file);
    });

    // Also make drop zone clickable to open file picker
    dz.addEventListener('click', (e) => {
      // Don't trigger if clicking the file picker button itself
      if (e.target.closest('.btn-file') || e.target === dom.fileInput) return;
      dom.fileInput.click();
    });

    dom.fileInput.addEventListener('change', (e) => {
      handleFileUpload(e.target.files[0]);
      // Reset so the same file can be re-uploaded
      e.target.value = '';
    });
  }

  // ===== Event Bindings =====
  function initControls() {
    dom.btnStart.addEventListener('click', () => queueManager.start());
    dom.btnPause.addEventListener('click', () => {
      if (state.isPaused) {
        queueManager.resume();
      } else {
        queueManager.pause();
      }
    });
    dom.btnSkip.addEventListener('click', () => queueManager.skip());
    dom.btnRetry.addEventListener('click', () => queueManager.retryFailed());
    dom.btnCancel.addEventListener('click', () => queueManager.cancelAll());

    // Speed slider
    dom.speedSlider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      dom.speedValue.textContent = val;
      rateLimiter.setRate(val);
    });

    // Folder picker (File System Access API)
    dom.folderPickerBtn.addEventListener('click', async () => {
      if (!('showDirectoryPicker' in window)) {
        dom.folderPath.textContent = 'Not supported in this browser';
        return;
      }
      try {
        state.outputDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        dom.folderPath.textContent = state.outputDirHandle.name;
      } catch (err) {
        if (err.name !== 'AbortError') {
          dom.folderPath.textContent = 'Failed to pick folder';
        }
      }
    });
  }

  // ===== Keyboard Shortcuts =====
  function initKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      // Don't trigger when typing in inputs
      if (e.target.matches('input, textarea, select')) return;

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          if (state.isRunning) {
            if (state.isPaused) queueManager.resume();
            else queueManager.pause();
          }
          break;
        case 'KeyS':
          if (state.isRunning) queueManager.skip();
          break;
        case 'KeyR':
          if (!state.isRunning && state.queue.some(i => i.status === STATUS.ERROR)) {
            queueManager.retryFailed();
          }
          break;
        case 'Escape':
          if (state.isRunning) queueManager.cancelAll();
          break;
      }
    });
  }

  // ===== Session Recovery =====
  function checkSavedSession() {
    const saved = queueManager.loadState();
    if (!saved || !saved.queue || saved.queue.length === 0) return;

    const pending = saved.queue.filter(i =>
      i.status === STATUS.PENDING || i.status === STATUS.DOWNLOADING
    ).length;
    const total = saved.queue.length;

    if (pending === 0) {
      queueManager.clearState();
      return;
    }

    // Show recovery modal
    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:1000;';
    modal.innerHTML = `
      <div style="background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--radius-lg);padding:32px;max-width:420px;text-align:center;">
        <h3 style="color:var(--text-primary);margin-bottom:12px;">Unfinished session</h3>
        <p style="color:var(--text-secondary);margin-bottom:24px;font-size:0.9rem;">
          You have an unfinished session (${total - pending} of ${total} files completed). Resume?
        </p>
        <div style="display:flex;gap:12px;justify-content:center;">
          <button id="modal-resume" class="btn btn-primary">Resume</button>
          <button id="modal-dismiss" class="btn btn-secondary">Dismiss</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.querySelector('#modal-resume').addEventListener('click', () => {
      // Restore queue - reset any "downloading" items back to pending
      saved.queue.forEach(item => {
        if (item.status === STATUS.DOWNLOADING) {
          item.status = STATUS.PENDING;
        }
      });
      uiController.populateQueue(saved.queue);
      modal.remove();
    });

    modal.querySelector('#modal-dismiss').addEventListener('click', () => {
      queueManager.clearState();
      modal.remove();
    });
  }

  // ===== Init =====
  function init() {
    uiController.init();
    initDragAndDrop();
    initControls();
    initKeyboardShortcuts();
    checkSavedSession();
  }

  // Run when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Expose for later tasks to extend
  window.appState = state;
  window.appModules = {
    csvParser,
    titleFetcher,
    rateLimiter,
    dedupManager,
    downloadEngine,
    queueManager,
    uiController,
    STATUS,
    dom,
  };

})();
