const state = {
  settings: null,
  selectedGenres: new Set(),
  pickCount: 5,
  minRuntime: 0,
  maxRuntime: 0,
  excludedIds: [],
  chatMessages: [],
  currentPicks: [],
  trackerFilter: 'all',
  trackerSearchQuery: '',
  trackerSearchResults: null,
  trackerSearchTotal: 0,
  trackerSearchTimer: null,
  selectedTrackerIds: new Set(),
  verdicts: [],
  scanPollTimer: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function showToast(msg, duration = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), duration);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatRuntime(mins) {
  const m = Number(mins || 0);
  if (!m) return '?';
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return h > 0 ? `${h}h ${String(rem).padStart(2, '0')}m` : `${rem}m`;
}

function formatFileSize(bytes, fallbackGb = 0) {
  const b = Number(bytes || 0);
  if (b > 0) {
    if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
    if (b >= 1024 ** 2) return `${Math.round(b / 1024 ** 2)} MB`;
    return `${Math.round(b / 1024)} KB`;
  }
  const gb = Number(fallbackGb || 0);
  return gb > 0 ? `${gb.toFixed(1)} GB` : '';
}

function getRadarrMovieUrl(item) {
  const base = String(state.settings?.radarr_url || 'http://localhost:7878').replace(/\/+$/, '');
  const slug = item?.titleSlug || item?.title_slug || item?.tmdbId || item?.tmdb_id;
  return slug ? `${base}/movie/${encodeURIComponent(slug)}` : base;
}

function getImdbUrl(item) {
  const imdbId = item?.imdbId || item?.imdb_id;
  if (imdbId) {
    return `https://www.imdb.com/title/${encodeURIComponent(imdbId)}/`;
  }
  const q = `${item?.title || ''}${item?.year ? ' ' + item.year : ''}`.trim();
  return `https://www.imdb.com/find/?q=${encodeURIComponent(q)}`;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// --- Tabs ---
$$('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.tab').forEach((b) => b.classList.remove('active'));
    $$('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`#tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'tracker') loadTracker();
  });
});

// --- Init ---
async function init() {
  await Promise.all([loadSettings(), loadLibraryMeta(), loadTracker()]);
}

async function loadSettings() {
  try {
    const s = await api('/api/settings');
    state.settings = s;
    const llmPill = $('#pill-llm');
    if (s.llm_provider === 'gemini') {
      llmPill.textContent = `Gemini · ${s.gemini_model}`;
      llmPill.className = 'pill pill-accent';
    } else {
      llmPill.textContent = `Ollama · ${s.ollama_model} ($0)`;
      llmPill.className = 'pill pill-ok';
    }

    // Populate form fields
    const fields = [
      'llm_provider', 'ollama_url', 'gemini_api_key', 'gemini_model',
      'radarr_url', 'radarr_api_key', 'tag_ready', 'tag_wait', 'tag_check',
      'lookback_months', 'giveup_months', 'cache_ttl_days',
      'schedule_mode', 'schedule_day', 'schedule_hour'
    ];
    for (const f of fields) {
      const el = $(`#set-${f}`);
      if (el) el.value = s[f] ?? '';
    }
    $('#set-gemini_search_grounding').checked = String(s.gemini_search_grounding) === 'true';
    $('#set-auto_sync_radarr').checked = String(s.auto_sync_radarr) === 'true';
    toggleProviderBox();
    await loadOllamaModels(s.ollama_url, s.ollama_model);
  } catch (err) {
    showToast(`Failed to load settings: ${err.message}`);
  }
}

function toggleProviderBox() {
  const isGemini = $('#set-llm_provider').value === 'gemini';
  $('#ollama-settings').classList.toggle('hidden', isGemini);
  $('#gemini-settings').classList.toggle('hidden', !isGemini);
}

$('#set-llm_provider').addEventListener('change', toggleProviderBox);

async function loadOllamaModels(url, selectedModel) {
  const sel = $('#set-ollama_model');
  const status = $('#ollama-status');
  try {
    const res = await api(`/api/ollama/models?url=${encodeURIComponent(url || $('#set-ollama_url').value)}`);
    sel.innerHTML = '';
    if (!res.models.length) {
      sel.innerHTML = `<option value="${escapeHtml(selectedModel || 'mistral:latest')}">${escapeHtml(selectedModel || 'mistral:latest')}</option>`;
      status.textContent = 'No models returned by Ollama.';
      return;
    }
    for (const m of res.models) {
      const opt = document.createElement('option');
      opt.value = m.name;
      const tag = m.isCloud ? 'cloud' : `local${m.parameterSize ? ' · ' + m.parameterSize : ''}`;
      opt.textContent = `${m.name} (${tag})`;
      if (m.name === selectedModel) opt.selected = true;
      sel.appendChild(opt);
    }
    status.textContent = `Connected — ${res.models.length} models found in Ollama.`;
  } catch (err) {
    sel.innerHTML = `<option value="${escapeHtml(selectedModel || 'mistral:latest')}">${escapeHtml(selectedModel || 'mistral:latest')}</option>`;
    status.textContent = `Could not reach Ollama: ${err.message}`;
  }
}

$('#btn-load-ollama').addEventListener('click', () => {
  loadOllamaModels($('#set-ollama_url').value, $('#set-ollama_model').value);
});

$('#btn-test-radarr').addEventListener('click', async () => {
  const out = $('#radarr-test-status');
  out.textContent = 'Testing…';
  try {
    const res = await api('/api/test/radarr', {
      method: 'POST',
      body: {
        radarr_url: $('#set-radarr_url').value,
        radarr_api_key: $('#set-radarr_api_key').value
      }
    });
    out.textContent = `Connected to ${res.appName} v${res.version}`;
  } catch (err) {
    out.textContent = `Failed: ${err.message}`;
  }
});

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('#settings-save-status');
  status.textContent = 'Saving…';
  try {
    const body = {
      llm_provider: $('#set-llm_provider').value,
      ollama_url: $('#set-ollama_url').value.trim(),
      ollama_model: $('#set-ollama_model').value,
      gemini_api_key: $('#set-gemini_api_key').value.trim(),
      gemini_model: $('#set-gemini_model').value,
      gemini_search_grounding: $('#set-gemini_search_grounding').checked ? 'true' : 'false',
      radarr_url: $('#set-radarr_url').value.trim(),
      radarr_api_key: $('#set-radarr_api_key').value.trim(),
      tag_ready: $('#set-tag_ready').value.trim(),
      tag_wait: $('#set-tag_wait').value.trim(),
      tag_check: $('#set-tag_check').value.trim(),
      lookback_months: $('#set-lookback_months').value,
      giveup_months: $('#set-giveup_months').value,
      cache_ttl_days: $('#set-cache_ttl_days').value,
      schedule_mode: $('#set-schedule_mode').value,
      schedule_day: $('#set-schedule_day').value,
      schedule_hour: $('#set-schedule_hour').value,
      auto_sync_radarr: $('#set-auto_sync_radarr').checked ? 'true' : 'false'
    };
    await api('/api/settings', { method: 'PUT', body });
    status.textContent = 'Saved!';
    showToast('Settings saved');
    await Promise.all([loadSettings(), loadLibraryMeta()]);
  } catch (err) {
    status.textContent = `Error: ${err.message}`;
  }
});

$('#btn-import-imdb').addEventListener('click', async () => {
  const file = $('#imdb-file').files[0];
  const out = $('#imdb-import-status');
  if (!file) {
    out.textContent = 'Choose a CSV or HTML file first.';
    return;
  }
  out.textContent = 'Importing…';
  try {
    const content = await file.text();
    const res = await api('/api/watched/import-imdb', { method: 'POST', body: { content } });
    out.textContent = `Found ${res.imdbIdsFound} IMDb IDs; marked ${res.matchedInRadarr} Radarr movies as watched.`;
    showToast(`Marked ${res.matchedInRadarr} movies as watched`);
  } catch (err) {
    out.textContent = `Import failed: ${err.message}`;
  }
});

// --- Library Meta & Picker ---
async function loadLibraryMeta() {
  const pill = $('#pill-radarr');
  try {
    const meta = await api('/api/library/meta');
    pill.textContent = `Radarr · ${meta.withFile} movies`;
    pill.className = 'pill pill-ok';

    const container = $('#genre-chips');
    container.innerHTML = '';
    for (const g of meta.genres) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip' + (state.selectedGenres.has(g.name) ? ' active' : '');
      btn.textContent = `${g.name} (${g.count})`;
      btn.addEventListener('click', () => {
        if (state.selectedGenres.has(g.name)) state.selectedGenres.delete(g.name);
        else state.selectedGenres.add(g.name);
        btn.classList.toggle('active');
        updateGenreCount();
      });
      container.appendChild(btn);
    }
  } catch (err) {
    pill.textContent = 'Radarr · disconnected';
    pill.className = 'pill pill-muted';
  }
}

function updateGenreCount() {
  const n = state.selectedGenres.size;
  $('#selected-genre-count').textContent = n ? `(${n} selected)` : '';
  $('#btn-clear-genres').classList.toggle('hidden', n === 0);
}

$('#btn-clear-genres').addEventListener('click', () => {
  state.selectedGenres.clear();
  $$('#genre-chips .chip').forEach((c) => c.classList.remove('active'));
  updateGenreCount();
});

function resetAllFilters() {
  state.selectedGenres.clear();
  $$('#genre-chips .chip').forEach((c) => c.classList.remove('active'));
  updateGenreCount();
  state.minRuntime = 0;
  state.maxRuntime = 0;
  $$('#duration-chips .chip').forEach((c, i) => c.classList.toggle('active', i === 0));
  $('#picker-availability').value = 'ready';
  $('#picker-era').value = 'all';
  state.excludedIds = [];
  showToast('All filters reset');
}

$('#btn-reset-filters').addEventListener('click', resetAllFilters);

function updatePickCountUI() {
  $('#btn-ai-pick').textContent = state.chatMessages.length > 0
    ? `✨ Send (${state.pickCount})`
    : `✨ Ask AI (${state.pickCount})`;
}

$$('#count-chips .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#count-chips .chip').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    state.pickCount = Number(btn.dataset.count || 5);
    updatePickCountUI();
  });
});

$$('#duration-chips .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#duration-chips .chip').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    state.minRuntime = Number(btn.dataset.min || 0);
    state.maxRuntime = Number(btn.dataset.max || 0);
  });
});

function getEraRange() {
  const era = $('#picker-era').value;
  if (era === 'recent') return { minYear: 2024, maxYear: 0 };
  if (era === '2020s') return { minYear: 2020, maxYear: 2029 };
  if (era === '2010s') return { minYear: 2010, maxYear: 2019 };
  if (era === 'classic') return { minYear: 0, maxYear: 2009 };
  return { minYear: 0, maxYear: 0 };
}

function renderChatThread() {
  const thread = $('#chat-thread');
  const hasChat = state.chatMessages.length > 0;
  $('#btn-new-chat').classList.toggle('hidden', !hasChat);
  updatePickCountUI();

  if (!hasChat) {
    thread.innerHTML = `
      <div class="chat-empty">
        <div class="muted small">Ask for recommendations, refine results in follow-ups (<em>"something shorter"</em>, <em>"which of those has the best sound?"</em>, <em>"keep #1 and swap the rest"</em>), or try a starter:</div>
        <div class="starter-chips">
          <button type="button" class="chip starter-chip" data-prompt="Blockbuster sci-fi with great visuals">Blockbuster sci-fi</button>
          <button type="button" class="chip starter-chip" data-prompt="Demo-worthy home theater sound design">Demo-worthy sound design</button>
          <button type="button" class="chip starter-chip" data-prompt="Tense, gripping thriller I won't want to pause">Tense thriller</button>
          <button type="button" class="chip starter-chip" data-prompt="What are the best 90s classics in my library?">Best 90s classics</button>
        </div>
      </div>
    `;
    $$('.starter-chip').forEach((btn) => {
      btn.addEventListener('click', () => sendChatMessage(btn.dataset.prompt));
    });
    return;
  }

  thread.innerHTML = state.chatMessages
    .map((m) => {
      const cls = m.role === 'user' ? 'chat-msg chat-msg-user' : 'chat-msg chat-msg-assistant';
      const pickBadge =
        m.role === 'assistant' && m.picks && m.picks.length > 0
          ? `<div class="chat-msg-meta"><span class="chat-pick-pill">Updated shortlist: ${m.picks.length} movies</span>${m.model ? `<span>${escapeHtml(m.model)}</span>` : ''}</div>`
          : m.role === 'assistant' && m.model
            ? `<div class="chat-msg-meta"><span>${escapeHtml(m.model)}</span></div>`
            : '';
      return `<div class="${cls}"><div>${escapeHtml(m.content)}</div>${pickBadge}</div>`;
    })
    .join('');

  thread.scrollTop = thread.scrollHeight;
}

function renderPickerMeta({ shownCount, totalMatching, modelLabel, hiddenByFilters, rerunFn }) {
  const metaBar = $('#picker-meta');
  metaBar.classList.remove('hidden');
  const hiddenHint =
    hiddenByFilters && hiddenByFilters.length
      ? `<div style="width:100%; margin-top:4px; color:#fcd34d;">⚠️ Also matched outside your active filters: <strong>${hiddenByFilters.map((m) => `${escapeHtml(m.title)} (${m.year || '?'})`).join(', ')}</strong> — <button class="link-btn" id="btn-rerun-unfiltered">Reset filters &amp; re-run</button></div>`
      : '';
  metaBar.innerHTML = `
    <span>Showing <strong>${shownCount}</strong> picks from <strong>${totalMatching}</strong> matching movies</span>
    <span>Powered by <strong>${escapeHtml(modelLabel || 'Concierge')}</strong>${state.excludedIds.length ? ` · <button class="link-btn" id="btn-reset-skipped">Reset ${state.excludedIds.length} skipped</button>` : ''}</span>
    ${hiddenHint}
  `;
  const rerunBtn = $('#btn-rerun-unfiltered');
  if (rerunBtn) {
    rerunBtn.addEventListener('click', () => {
      resetAllFilters();
      rerunFn();
    });
  }
  const resetBtn = $('#btn-reset-skipped');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      state.excludedIds = [];
      rerunFn();
    });
  }
}

function renderMoviePicks(picks) {
  const results = $('#picker-results');
  state.currentPicks = picks || [];

  if (!state.currentPicks.length) {
    results.innerHTML = `<div class="empty-state">No movies matched those filters. Try widening the genre, era, or duration!</div>`;
    return;
  }

  results.innerHTML = state.currentPicks
    .map(({ movie, pitch }, idx) => {
      const poster = movie.posterUrl || '';
      const rating = movie.imdbRating
        ? `★ IMDb ${movie.imdbRating.toFixed(1)}`
        : movie.rating
          ? `★ ${movie.rating.toFixed(1)}`
          : '';
      const dlDate = movie.fileDateAdded ? String(movie.fileDateAdded).slice(0, 10) : '';
      const radarrUrl = getRadarrMovieUrl(movie);
      const imdbUrl = getImdbUrl(movie);
      const tagsHtml = (movie.tags || [])
        .map((t) => {
          const cls = t === 'ready-physical' ? 'ready' : t === 'wait-for-disk' ? 'wait' : '';
          return `<span class="mini-tag ${cls}">${escapeHtml(t)}</span>`;
        })
        .join('');
      const avParts = [
        movie.videoDynamicRange || '',
        movie.audioCodec ? `${movie.audioCodec}${movie.audioChannels ? ' ' + movie.audioChannels : ''}` : ''
      ].filter(Boolean);
      const sizeStr = formatFileSize(movie.sizeOnDisk, movie.sizeGB);
      const fileName = movie.fileName || '';
      const fileMetaHtml =
        fileName || sizeStr
          ? `<div class="file-meta" title="${escapeHtml(fileName || sizeStr)}"><span class="file-name">📄 ${escapeHtml(fileName || 'File')}</span>${sizeStr ? `<span class="file-size">${escapeHtml(sizeStr)}</span>` : ''}</div>`
          : '';
      return `
        <article class="movie-card" data-id="${movie.id}" data-radarr-url="${escapeHtml(radarrUrl)}" title="Click to open in Radarr">
          <div class="movie-top">
            ${poster ? `<img class="poster" src="${escapeHtml(poster)}" alt="" loading="lazy" />` : `<div class="poster"></div>`}
            <div class="movie-info">
              <h3 class="movie-title">
                <span class="movie-rank">#${idx + 1}</span>
                <a class="radarr-link" href="${escapeHtml(radarrUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(movie.title)}</a>
              </h3>
              <div class="movie-sub">${movie.year || ''} · ${formatRuntime(movie.runtime)} ${rating ? '· ' + rating : ''}</div>
              <div class="movie-sub">${escapeHtml((movie.genres || []).join(', '))}${dlDate ? ` · DL ${escapeHtml(dlDate)}` : ''}</div>
              <div class="tag-row">
                ${movie.quality ? `<span class="mini-tag quality">${escapeHtml(movie.quality)}</span>` : ''}
                ${avParts.length ? `<span class="mini-tag">${escapeHtml(avParts.join(' · '))}</span>` : ''}
                ${tagsHtml}
              </div>
              ${fileMetaHtml}
            </div>
          </div>
          <p class="movie-pitch">${escapeHtml(pitch)}</p>
          <div class="movie-actions">
            <a class="btn btn-imdb btn-sm" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer">IMDb ↗</a>
            <div class="movie-actions-right">
              <button type="button" class="btn btn-secondary btn-sm btn-skip" data-id="${movie.id}">Not tonight</button>
              <button type="button" class="btn btn-secondary btn-sm btn-watched" data-id="${movie.id}" data-imdb="${escapeHtml(movie.imdbId || '')}" data-title="${escapeHtml(movie.title)}">✓ Mark Watched</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  $$('#picker-results .movie-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, label')) return;
      const url = card.dataset.radarrUrl;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    });
  });

  $$('.btn-skip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.id);
      state.excludedIds.push(id);
      state.currentPicks = state.currentPicks.filter((p) => p.movie.id !== id);
      btn.closest('.movie-card').remove();
      showToast('Skipped for tonight');
    });
  });

  $$('.btn-watched').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.id);
      await api('/api/watched', {
        method: 'POST',
        body: { radarrId: id, imdbId: btn.dataset.imdb, title: btn.dataset.title, watched: true }
      });
      state.currentPicks = state.currentPicks.filter((p) => p.movie.id !== id);
      btn.closest('.movie-card').remove();
      showToast(`Marked "${btn.dataset.title}" as watched`);
    });
  });
}

async function sendChatMessage(overridePrompt = null) {
  const input = $('#picker-mood');
  const rawText = overridePrompt !== null ? String(overridePrompt).trim() : input.value.trim();
  const promptText =
    rawText ||
    (state.chatMessages.length === 0
      ? `Give me ${state.pickCount} standout movies from my library matching my current filters.`
      : `Give me ${state.pickCount} fresh picks from my library matching my current filters.`);

  const loading = $('#picker-loading');
  const era = getEraRange();

  state.chatMessages.push({ role: 'user', content: promptText });
  if (overridePrompt === null) input.value = '';
  renderChatThread();

  loading.classList.remove('hidden');
  $('#picker-loading-text').textContent = `Chatting with ${
    state.settings?.llm_provider === 'gemini'
      ? state.settings.gemini_model
      : state.settings?.ollama_model || 'Ollama'
  }…`;
  $('#btn-ai-pick').disabled = true;
  $('#btn-shuffle').disabled = true;

  try {
    const data = await api('/api/picker/chat', {
      method: 'POST',
      body: {
        messages: state.chatMessages,
        availability: $('#picker-availability').value,
        genres: Array.from(state.selectedGenres),
        minRuntime: state.minRuntime,
        maxRuntime: state.maxRuntime,
        minYear: era.minYear,
        maxYear: era.maxYear,
        excludeIds: state.excludedIds,
        count: state.pickCount,
        currentPickIds: state.currentPicks.map((p) => p.movie.id)
      }
    });

    const compactPicks = data.updatePicks
      ? (data.picks || []).map((p) => ({ id: p.movie.id, title: p.movie.title, year: p.movie.year }))
      : [];

    state.chatMessages.push({
      role: 'assistant',
      content: data.reply || 'Here are my suggestions!',
      picks: compactPicks,
      model: data.model
    });
    renderChatThread();

    if (data.updatePicks) {
      renderMoviePicks(data.picks);
    }

    renderPickerMeta({
      shownCount: state.currentPicks.length,
      totalMatching: data.totalMatching,
      modelLabel: data.model || 'chat',
      hiddenByFilters: data.hiddenByFilters,
      rerunFn: () => sendChatMessage(promptText)
    });
  } catch (err) {
    state.chatMessages.push({
      role: 'assistant',
      content: `Sorry, something went wrong: ${err.message}`
    });
    renderChatThread();
  } finally {
    loading.classList.add('hidden');
    $('#btn-ai-pick').disabled = false;
    $('#btn-shuffle').disabled = false;
    input.focus();
  }
}

async function fetchQuickMatch() {
  const loading = $('#picker-loading');
  const results = $('#picker-results');
  const era = getEraRange();

  loading.classList.remove('hidden');
  $('#picker-loading-text').textContent = 'Filtering your Radarr library…';
  $('#btn-ai-pick').disabled = true;
  $('#btn-shuffle').disabled = true;

  try {
    const data = await api('/api/picker/recommend', {
      method: 'POST',
      body: {
        mode: 'shuffle',
        mood: $('#picker-mood').value.trim(),
        availability: $('#picker-availability').value,
        genres: Array.from(state.selectedGenres),
        minRuntime: state.minRuntime,
        maxRuntime: state.maxRuntime,
        minYear: era.minYear,
        maxYear: era.maxYear,
        excludeIds: state.excludedIds,
        count: state.pickCount
      }
    });

    renderPickerMeta({
      shownCount: data.picks.length,
      totalMatching: data.totalMatching,
      modelLabel: data.model || 'shuffle',
      hiddenByFilters: data.hiddenByFilters,
      rerunFn: () => fetchQuickMatch()
    });
    renderMoviePicks(data.picks);
  } catch (err) {
    results.innerHTML = `<div class="empty-state">Error: ${escapeHtml(err.message)}</div>`;
  } finally {
    loading.classList.add('hidden');
    $('#btn-ai-pick').disabled = false;
    $('#btn-shuffle').disabled = false;
  }
}

$('#btn-new-chat').addEventListener('click', () => {
  state.chatMessages = [];
  state.currentPicks = [];
  $('#picker-meta').classList.add('hidden');
  $('#picker-results').innerHTML = `
    <div class="empty-state">
      Start a chat above or set filters and hit <strong>Ask AI</strong> (or <strong>Quick Match / Shuffle</strong> for instant results).
    </div>
  `;
  renderChatThread();
  showToast('Started a fresh chat');
});

$('#btn-ai-pick').addEventListener('click', () => sendChatMessage());
$('#btn-shuffle').addEventListener('click', () => fetchQuickMatch());
$('#picker-mood').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendChatMessage();
});
renderChatThread();

// --- Disc Release Tracker ---
async function loadTracker() {
  try {
    const data = await api('/api/tracker/verdicts');
    state.verdicts = data.verdicts || [];
    renderTrackerStats();
    if (state.trackerSearchQuery) {
      await runTrackerSearch(state.trackerSearchQuery);
    } else {
      renderVerdicts();
    }
    renderHistory(data.runs || []);
    updateScanProgress(data.status);
    if (data.status?.running) startScanPolling();
  } catch (err) {
    showToast(`Failed to load tracker: ${err.message}`);
  }
}

async function runTrackerSearch(query) {
  const q = String(query || '').trim();
  state.trackerSearchQuery = q;
  $('#btn-clear-tracker-search').classList.toggle('hidden', !q);
  const statusEl = $('#tracker-search-status');

  if (!q) {
    state.trackerSearchResults = null;
    state.trackerSearchTotal = 0;
    statusEl.classList.add('hidden');
    renderVerdicts();
    return;
  }

  statusEl.classList.remove('hidden');
  statusEl.textContent = `Searching Radarr library for "${q}"…`;
  try {
    const res = await api(`/api/tracker/search?q=${encodeURIComponent(q)}`);
    // Guard against stale async responses
    if (state.trackerSearchQuery !== q) return;
    state.trackerSearchResults = res.items || [];
    state.trackerSearchTotal = res.total || 0;
    statusEl.textContent =
      res.total > res.items.length
        ? `Showing top ${res.items.length} of ${res.total} Radarr library matches`
        : `${res.total} Radarr library match${res.total === 1 ? '' : 'es'}`;
    renderVerdicts();
  } catch (err) {
    statusEl.textContent = `Search failed: ${err.message}`;
  }
}

function getVisibleTrackerItems() {
  if (state.trackerSearchQuery && Array.isArray(state.trackerSearchResults)) {
    return state.trackerSearchResults;
  }
  const f = state.trackerFilter;
  const discRe = /bluray|remux|br-disk|bdmv/i;
  return state.verdicts.filter((v) => {
    if (f === 'wait') return v.verdict === 'wait-for-disk';
    if (f === 'ready') return v.verdict === 'ready-physical';
    if (f === 'pending') return !v.synced_to_radarr;
    if (f === 'nondisc') return !discRe.test(v.current_quality || '');
    return true;
  });
}

function updateSelectionUI() {
  const count = state.selectedTrackerIds.size;
  const badge = $('#selected-tracker-count');
  badge.textContent = `${count} selected`;
  badge.className = count > 0 ? 'pill pill-accent' : 'pill pill-muted';

  const scanRunning = !$('#scan-progress').classList.contains('hidden');
  $('#btn-rescan-selected').disabled = count === 0 || scanRunning;
  $('#btn-rescan-sync-selected').disabled = count === 0 || scanRunning;
  $('#btn-sync-selected').disabled = count === 0 || scanRunning;
}

function renderTrackerStats() {
  const all = state.verdicts;
  const ready = all.filter((v) => v.verdict === 'ready-physical').length;
  const wait = all.filter((v) => v.verdict === 'wait-for-disk').length;
  const pending = all.filter((v) => !v.synced_to_radarr).length;

  $('#stat-total').textContent = all.length;
  $('#stat-ready').textContent = ready;
  $('#stat-wait').textContent = wait;
  $('#stat-pending').textContent = pending;

  const badge = $('#tracker-badge');
  if (wait > 0 || pending > 0) {
    badge.textContent = pending > 0 ? `${pending} pending` : `${wait} wait`;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  $('#btn-sync-pending').disabled = pending === 0;
  $('#btn-sync-pending').textContent = pending > 0
    ? `⬆️ Apply ${pending} Pending Tag${pending === 1 ? '' : 's'} to Radarr`
    : '✓ All Tags Synced';
}

function renderVerdicts() {
  const container = $('#tracker-list');
  const filtered = getVisibleTrackerItems();

  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state">${
      state.trackerSearchQuery
        ? `No movies in your Radarr library matched "${escapeHtml(state.trackerSearchQuery)}".`
        : state.verdicts.length
          ? 'No movies match this filter.'
          : 'No scan run yet. Click <strong>Run Scan (Preview)</strong> to evaluate recent Radarr releases.'
    }</div>`;
    updateSelectionUI();
    return;
  }

  container.innerHTML = filtered
    .map((v) => {
      const isWait = v.verdict === 'wait-for-disk';
      const isUntracked = v.tracked === false;
      const isSelected = state.selectedTrackerIds.has(Number(v.radarr_id));
      const cardTone = isUntracked && v.verdict === 'untracked' ? 'v-untracked' : isWait ? 'v-wait' : 'v-ready';

      const sourceLabel =
        v.source === 'deterministic'
          ? 'Free Rule ($0)'
          : v.source === 'manual'
            ? 'Manual Override'
            : v.source === 'ollama'
              ? 'Ollama + Web ($0)'
              : v.source === 'radarr-only'
                ? 'Not Scanned Yet'
                : 'Gemini + Web';

      const dates = [
        v.in_cinemas ? `Cinema: ${v.in_cinemas}` : null,
        v.digital_release ? `Digital: ${v.digital_release}` : null,
        v.physical_release ? `Radarr Disc: ${v.physical_release}` : null,
        v.expected_date && v.expected_date !== v.physical_release ? `Expected: ${v.expected_date}` : null
      ]
        .filter(Boolean)
        .join(' · ');

      const linksHtml = (v.evidence || [])
        .slice(0, 5)
        .map(
          (e) =>
            `<a class="evidence-link" href="${escapeHtml(e.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(e.title)}">🔗 ${escapeHtml(e.source ? e.source + ': ' : '')}${escapeHtml(e.title)}</a>`
        )
        .join('');

      const radarrUrl = getRadarrMovieUrl(v);
      const imdbUrl = getImdbUrl(v);
      const otherVerdict = isWait ? 'ready-physical' : 'wait-for-disk';
      const otherLabel = isWait ? 'Override → Ready' : 'Override → Wait';
      const verdictBadgeCls = v.verdict === 'wait-for-disk' ? 'wait' : v.verdict === 'ready-physical' ? 'ready' : '';
      const verdictText = v.verdict === 'untracked' ? 'not tagged' : v.verdict;
      const sizeStr = formatFileSize(v.size_on_disk, v.size_gb);
      const fileName = v.file_name || '';
      const fileMetaHtml =
        fileName || sizeStr
          ? `<div class="file-meta" title="${escapeHtml(fileName || sizeStr)}"><span class="file-name">📄 ${escapeHtml(fileName || 'File')}</span>${sizeStr ? `<span class="file-size">${escapeHtml(sizeStr)}</span>` : ''}</div>`
          : '';

      return `
        <div class="verdict-card ${cardTone} ${isSelected ? 'selected' : ''}" data-id="${v.radarr_id}" data-radarr-url="${escapeHtml(radarrUrl)}" title="Click to open in Radarr">
          <div class="verdict-head">
            <div class="verdict-head-left">
              <label class="select-wrap" title="Select movie for batch rescan/update">
                <input type="checkbox" class="chk-select-movie" data-id="${v.radarr_id}" ${isSelected ? 'checked' : ''} />
              </label>
              <div class="verdict-info">
                <div class="verdict-title">
                  <a class="radarr-link" href="${escapeHtml(radarrUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(v.title)}</a>
                  <span class="muted">(${v.year || '?'})</span>
                  ${v.current_quality ? `<span class="mini-tag quality" style="margin-left:6px;">${escapeHtml(v.current_quality)}</span>` : ''}
                  ${v.studio ? `<span class="mini-tag" style="margin-left:4px;">${escapeHtml(v.studio)}</span>` : ''}
                </div>
                <div class="verdict-dates">${escapeHtml(dates || 'No release dates listed')}</div>
                ${fileMetaHtml}
              </div>
            </div>
            <div class="verdict-controls">
              <span class="mini-tag ${verdictBadgeCls}">${escapeHtml(verdictText)}</span>
              <span class="mini-tag">${escapeHtml(sourceLabel)}</span>
              ${!isUntracked ? `<span class="mini-tag">${v.synced_to_radarr ? '✓ Synced' : '⏳ Pending sync'}</span>` : ''}
              <a class="btn btn-imdb btn-sm" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer">IMDb ↗</a>
              <button type="button" class="btn btn-secondary btn-sm btn-override" data-id="${v.radarr_id}" data-verdict="${otherVerdict}">${otherLabel}</button>
              <button type="button" class="btn btn-secondary btn-sm btn-recheck" data-id="${v.radarr_id}">↻ ${isUntracked ? 'Scan' : 'Re-check'}</button>
            </div>
          </div>
          <p class="verdict-reason">${escapeHtml(v.reason)}</p>
          ${linksHtml ? `<div class="evidence-links">${linksHtml}</div>` : ''}
        </div>
      `;
    })
    .join('');

  $$('#tracker-list .verdict-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, label, .select-wrap')) return;
      const url = card.dataset.radarrUrl;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    });
  });

  $$('.chk-select-movie').forEach((chk) => {
    chk.addEventListener('change', () => {
      const id = Number(chk.dataset.id);
      if (chk.checked) state.selectedTrackerIds.add(id);
      else state.selectedTrackerIds.delete(id);
      chk.closest('.verdict-card')?.classList.toggle('selected', chk.checked);
      updateSelectionUI();
    });
  });

  $$('.btn-override').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/tracker/override/${btn.dataset.id}`, {
          method: 'POST',
          body: { verdict: btn.dataset.verdict }
        });
        showToast(`Updated verdict to ${btn.dataset.verdict} (click Apply Pending Tags to sync to Radarr)`);
        await loadTracker();
      } catch (err) {
        showToast(`Error: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  $$('.btn-recheck').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const origText = btn.textContent;
      btn.textContent = 'Checking…';
      try {
        await api(`/api/tracker/check/${btn.dataset.id}`, {
          method: 'POST',
          body: { forceWeb: $('#chk-force-scan').checked }
        });
        showToast('Re-checked movie release status');
        await loadTracker();
      } catch (err) {
        showToast(`Re-check failed: ${err.message}`);
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  });

  updateSelectionUI();
}

function renderHistory(runs) {
  const el = $('#scan-history');
  if (!runs.length) {
    el.innerHTML = '<p class="muted">No scans recorded yet.</p>';
    return;
  }
  el.innerHTML = runs
    .map(
      (r) => `
      <div class="history-row">
        <strong>${escapeHtml(r.started_at?.slice(0, 16).replace('T', ' '))} UTC</strong>
        · ${escapeHtml(r.trigger_type)} · ${escapeHtml(r.provider || '')}/${escapeHtml(r.model || '')}
        · <em>${escapeHtml(r.status)}</em>
        <div class="muted">${escapeHtml(r.summary || '')}</div>
      </div>`
    )
    .join('');
}

$$('#tracker-filters .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#tracker-filters .chip').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    state.trackerFilter = btn.dataset.filter;
    if (state.trackerSearchQuery) {
      $('#tracker-search').value = '';
      runTrackerSearch('');
    } else {
      renderVerdicts();
    }
  });
});

$('#tracker-search').addEventListener('input', (e) => {
  clearTimeout(state.trackerSearchTimer);
  const val = e.target.value;
  state.trackerSearchTimer = setTimeout(() => runTrackerSearch(val), 220);
});

$('#btn-clear-tracker-search').addEventListener('click', () => {
  $('#tracker-search').value = '';
  runTrackerSearch('');
});

$('#btn-select-visible').addEventListener('click', () => {
  for (const item of getVisibleTrackerItems()) {
    state.selectedTrackerIds.add(Number(item.radarr_id));
  }
  renderVerdicts();
});

$('#btn-clear-selection').addEventListener('click', () => {
  state.selectedTrackerIds.clear();
  renderVerdicts();
});

async function triggerSelectedScan(applyTags) {
  const radarrIds = Array.from(state.selectedTrackerIds);
  if (!radarrIds.length) return;
  try {
    await api('/api/tracker/scan-selected', {
      method: 'POST',
      body: {
        radarrIds,
        applyTags,
        forceWeb: $('#chk-force-scan').checked
      }
    });
    updateScanProgress({
      running: true,
      phase: 'fetching',
      currentTitle: `Starting rescan of ${radarrIds.length} selected movie${radarrIds.length === 1 ? '' : 's'}…`,
      processed: 0,
      total: radarrIds.length
    });
    startScanPolling();
  } catch (err) {
    showToast(`Could not start selected rescan: ${err.message}`);
  }
}

$('#btn-rescan-selected').addEventListener('click', () => triggerSelectedScan(false));
$('#btn-rescan-sync-selected').addEventListener('click', () => triggerSelectedScan(true));

$('#btn-sync-selected').addEventListener('click', async () => {
  const radarrIds = Array.from(state.selectedTrackerIds);
  if (!radarrIds.length) return;
  const btn = $('#btn-sync-selected');
  btn.disabled = true;
  try {
    const res = await api('/api/tracker/sync', {
      method: 'POST',
      body: { radarrIds }
    });
    showToast(
      res.totalSynced > 0
        ? `Synced ${res.totalSynced} selected movie tag${res.totalSynced === 1 ? '' : 's'} to Radarr`
        : 'No scanned verdicts to sync for selected movies — click Rescan & Update Radarr first'
    );
    await Promise.all([loadTracker(), loadLibraryMeta()]);
  } catch (err) {
    showToast(`Sync failed: ${err.message}`);
    updateSelectionUI();
  }
});

function updateScanProgress(status) {
  const box = $('#scan-progress');
  if (!status || !status.running) {
    box.classList.add('hidden');
    $('#btn-scan-dry').disabled = false;
    $('#btn-scan-sync').disabled = false;
    updateSelectionUI();
    return;
  }
  box.classList.remove('hidden');
  $('#btn-scan-dry').disabled = true;
  $('#btn-scan-sync').disabled = true;
  const pct = status.total > 0 ? Math.round((status.processed / status.total) * 100) : 5;
  $('#progress-title').textContent = `${status.phase === 'syncing' ? 'Syncing' : 'Checking'}: ${status.currentTitle || '…'}`;
  $('#progress-count').textContent = `${status.processed} / ${status.total}`;
  $('#progress-bar').style.width = `${pct}%`;
  updateSelectionUI();
}

function startScanPolling() {
  if (state.scanPollTimer) return;
  state.scanPollTimer = setInterval(async () => {
    try {
      const status = await api('/api/tracker/status');
      updateScanProgress(status);
      if (!status.running) {
        clearInterval(state.scanPollTimer);
        state.scanPollTimer = null;
        await loadTracker();
        showToast(status.lastError ? `Scan error: ${status.lastError}` : 'Disc release scan complete!');
      }
    } catch {
      // ignore transient poll failure
    }
  }, 1500);
}

async function triggerScan(applyTags) {
  try {
    await api('/api/tracker/scan', {
      method: 'POST',
      body: {
        force: $('#chk-force-scan').checked,
        applyTags
      }
    });
    updateScanProgress({ running: true, phase: 'fetching', currentTitle: 'Starting…', processed: 0, total: 0 });
    startScanPolling();
  } catch (err) {
    showToast(`Could not start scan: ${err.message}`);
  }
}

$('#btn-scan-dry').addEventListener('click', () => triggerScan(false));
$('#btn-scan-sync').addEventListener('click', () => triggerScan(true));

$('#btn-sync-pending').addEventListener('click', async () => {
  const btn = $('#btn-sync-pending');
  btn.disabled = true;
  try {
    const res = await api('/api/tracker/sync', { method: 'POST' });
    showToast(`Synced ${res.totalSynced} movie tags to Radarr (${res.readyCount} ready, ${res.waitCount} wait)`);
    await Promise.all([loadTracker(), loadLibraryMeta()]);
  } catch (err) {
    showToast(`Sync failed: ${err.message}`);
    btn.disabled = false;
  }
});

init();
