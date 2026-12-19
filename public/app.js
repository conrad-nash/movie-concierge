const state = {
  settings: null,
  radarrOptions: { rootFolders: [], qualityProfiles: [] },
  tasteItems: [],
  ratingsScope: 'all',
  ratingsSearchQuery: '',
  ratingsSearchResults: [],
  ratingsSearchTimer: null,
  ratingsBrowseUnrated: false,
  ratingsDbFilterText: '',
  ratingsDbTier: 'all',
  ratingsDbSort: 'recent',
  ratingsDbLimit: 100,
  selectedGenres: new Set(),
  scope: 'library',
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
function switchTab(tabName) {
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
  if (tabName === 'tracker') loadTracker();
  if (tabName === 'ratings') {
    loadTasteHistory();
    $('#ratings-search-input')?.focus();
  }
  if (tabName === 'settings') {
    loadTasteHistory();
    loadRadarrOptions();
  }
}

$$('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('#btn-goto-ratings')?.addEventListener('click', () => switchTab('ratings'));

// --- Init ---
async function init() {
  await loadSettings();
  await Promise.all([loadLibraryMeta(), loadTracker(), loadRadarrOptions(), loadTasteHistory()]);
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
    $('#set-radarr_search_on_add').checked = String(s.radarr_search_on_add ?? 'true') === 'true';
    toggleProviderBox();
    await loadOllamaModels(s.ollama_url, s.ollama_model);
  } catch (err) {
    showToast(`Failed to load settings: ${err.message}`);
  }
}

async function loadRadarrOptions() {
  try {
    const res = await api('/api/radarr/options');
    state.radarrOptions = {
      rootFolders: res.rootFolders || [],
      qualityProfiles: res.qualityProfiles || []
    };
    const rfSel = $('#set-radarr_root_folder');
    const qpSel = $('#set-radarr_quality_profile_id');
    const savedRf = state.settings?.radarr_root_folder || '';
    const savedQp = String(state.settings?.radarr_quality_profile_id || '');

    if (rfSel) {
      rfSel.innerHTML =
        `<option value="">Auto (first movies folder)</option>` +
        state.radarrOptions.rootFolders
          .map(
            (r) =>
              `<option value="${escapeHtml(r.path)}" ${r.path === savedRf ? 'selected' : ''}>${escapeHtml(r.path)}${r.freeSpaceGB ? ` (${r.freeSpaceGB} GB free)` : ''}</option>`
          )
          .join('');
    }
    if (qpSel) {
      qpSel.innerHTML =
        `<option value="">Auto (default profile)</option>` +
        state.radarrOptions.qualityProfiles
          .map(
            (q) =>
              `<option value="${q.id}" ${String(q.id) === savedQp ? 'selected' : ''}>${escapeHtml(q.name)}</option>`
          )
          .join('');
    }
  } catch {
    // Radarr offline or not configured yet
  }
}

$('#btn-load-radarr-opts').addEventListener('click', loadRadarrOptions);

function normalizeTitleKeyClient(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function findTasteEntryForMovie(movie) {
  if (!movie || !state.tasteItems.length) return null;
  const rId = Number(movie.radarrId || movie.radarr_id || movie.id || 0);
  const tmdbId = Number(movie.tmdbId || movie.tmdb_id || 0);
  const imdbId = String(movie.imdbId || movie.imdb_id || '').toLowerCase();
  const tk = normalizeTitleKeyClient(movie.title);
  const yr = Number(movie.year || 0);

  for (const item of state.tasteItems) {
    if (rId && Number(item.radarr_id) === rId) return item;
    if (tmdbId && Number(item.tmdb_id) === tmdbId) return item;
    if (imdbId && String(item.imdb_id || '').toLowerCase() === imdbId) return item;
    if (tk && normalizeTitleKeyClient(item.title) === tk && (!yr || !item.year || Number(item.year) === yr)) {
      return item;
    }
  }
  return null;
}

async function loadTasteHistory() {
  try {
    const res = await api('/api/taste');
    state.tasteItems = res.items || [];
    const ratedCount = res.ratedCount || 0;
    const total = res.total || 0;

    const toggleLbl = $('#taste-toggle-label');
    if (toggleLbl) {
      toggleLbl.textContent = ratedCount > 0
        ? `★ Use my ratings (${ratedCount} rated)`
        : total > 0
          ? `★ Use my history (${total} watched)`
          : '★ Use my ratings';
    }

    const ratingsBadge = $('#ratings-badge');
    if (ratingsBadge) {
      if (total > 0) {
        ratingsBadge.textContent = String(ratedCount > 0 ? ratedCount : total);
        ratingsBadge.classList.remove('hidden');
      } else {
        ratingsBadge.classList.add('hidden');
      }
    }

    renderRatingsStats();
    renderRatingsDbList();
    syncRatingsSearchStateWithTaste();

    // Also refresh Settings compact list
    const countEl = $('#taste-list-count');
    if (countEl) {
      countEl.textContent = total ? `(${total} total · ${ratedCount} rated)` : '';
    }

    const listEl = $('#taste-list');
    if (listEl) {
      if (!state.tasteItems.length) {
        listEl.innerHTML = '<p class="muted small">No watched or rated movies yet. Add ratings in the ⭐ My Ratings tab or upload a CSV above.</p>';
      } else {
        listEl.innerHTML = state.tasteItems
          .slice(0, 50)
          .map((item) => {
            const opts = ['<option value="">No rating</option>']
              .concat(
                Array.from({ length: 10 }, (_, idx) => {
                  const v = 10 - idx;
                  return `<option value="${v}" ${Number(item.user_rating) === v ? 'selected' : ''}>${v}/10</option>`;
                })
              )
              .join('');
            return `
              <div class="taste-row" data-id="${item.id}">
                <div>
                  <strong>${escapeHtml(item.title)}</strong>
                  ${item.year ? `<span class="muted">(${item.year})</span>` : ''}
                </div>
                <div class="taste-row-controls">
                  <select class="taste-rating-select" data-id="${item.id}" aria-label="Rating">${opts}</select>
                  <button type="button" class="btn btn-secondary btn-sm btn-del-taste" data-id="${item.id}" title="Remove">✕</button>
                </div>
              </div>
            `;
          })
          .join('');

        $$('#taste-list .taste-rating-select').forEach((sel) => {
          sel.addEventListener('change', async () => {
            try {
              await api(`/api/taste/${sel.dataset.id}`, {
                method: 'PUT',
                body: { userRating: sel.value ? Number(sel.value) : null }
              });
              showToast(sel.value ? `Updated rating to ${sel.value}/10` : 'Cleared rating');
              await loadTasteHistory();
            } catch (err) {
              showToast(`Error: ${err.message}`);
            }
          });
        });

        $$('#taste-list .btn-del-taste').forEach((btn) => {
          btn.addEventListener('click', async () => {
            try {
              await api(`/api/taste/${btn.dataset.id}`, { method: 'DELETE' });
              showToast('Removed from ratings database');
              await loadTasteHistory();
            } catch (err) {
              showToast(`Error: ${err.message}`);
            }
          });
        });
      }
    }

    // Keep Tracker tab rate pills fresh if Tracker has rendered items
    if (state.verdicts.length > 0 || (state.trackerSearchQuery && state.trackerSearchResults)) {
      renderVerdicts();
    }
  } catch {
    // ignore
  }
}

function renderRatingsStats() {
  const items = state.tasteItems || [];
  const rated = items.filter((i) => Number(i.user_rating || 0) > 0);
  const favs = rated.filter((i) => Number(i.user_rating) >= 8);
  const avg = rated.length
    ? (rated.reduce((sum, i) => sum + Number(i.user_rating), 0) / rated.length).toFixed(1)
    : '—';

  const setTxt = (id, val) => {
    const el = $(id);
    if (el) el.textContent = String(val);
  };
  setTxt('#stat-ratings-total', items.length);
  setTxt('#stat-ratings-rated', rated.length);
  setTxt('#stat-ratings-favs', favs.length);
  setTxt('#stat-ratings-avg', rated.length ? `${avg} / 10` : '—');
}

function syncRatingsSearchStateWithTaste() {
  if (!state.ratingsSearchResults.length) return;
  for (const item of state.ratingsSearchResults) {
    const match = findTasteEntryForMovie(item);
    item.tasteId = match?.id || null;
    item.userRating = match?.user_rating ?? null;
    item.watched = Boolean(match);
    item.watchedAt = match?.watched_at || null;
  }
  renderRatingsSearchResults();
}

function renderRatingsDbList() {
  const listEl = $('#ratings-db-list');
  const countEl = $('#ratings-db-count');
  const moreWrap = $('#ratings-show-more-wrap');
  if (!listEl) return;

  const q = state.ratingsDbFilterText.trim().toLowerCase();
  const tier = state.ratingsDbTier;
  const sort = state.ratingsDbSort;

  const filtered = (state.tasteItems || []).filter((item) => {
    const score = Number(item.user_rating || 0);
    if (tier === 'favs' && score < 8) return false;
    if (tier === 'mid' && (score < 5 || score > 7)) return false;
    if (tier === 'low' && (score < 1 || score > 4)) return false;
    if (tier === 'unrated' && score > 0) return false;
    if (tier === 'library' && !item.radarr_id) return false;
    if (tier === 'outside' && item.radarr_id) return false;

    if (q) {
      const hay = `${item.title || ''} ${item.year || ''} ${item.genres || ''} ${item.imdb_id || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const ra = Number(a.user_rating || 0);
    const rb = Number(b.user_rating || 0);
    if (sort === 'recent') {
      return (Date.parse(b.watched_at || '') || 0) - (Date.parse(a.watched_at || '') || 0) || b.id - a.id;
    }
    if (sort === 'rating-desc') {
      return rb - ra || (Date.parse(b.watched_at || '') || 0) - (Date.parse(a.watched_at || '') || 0);
    }
    if (sort === 'rating-asc') {
      const aVal = ra || 99;
      const bVal = rb || 99;
      return aVal - bVal || String(a.title).localeCompare(String(b.title));
    }
    if (sort === 'title-asc') {
      return String(a.title || '').localeCompare(String(b.title || ''));
    }
    if (sort === 'year-desc') {
      return (Number(b.year) || 0) - (Number(a.year) || 0) || String(a.title || '').localeCompare(String(b.title || ''));
    }
    return 0;
  });

  if (countEl) {
    countEl.textContent =
      filtered.length === state.tasteItems.length
        ? `(${filtered.length} saved)`
        : `(showing ${filtered.length} of ${state.tasteItems.length})`;
  }

  if (!filtered.length) {
    listEl.innerHTML = `<div class="empty-state">${
      state.tasteItems.length
        ? 'No saved movies match your current filter.'
        : 'No movies rated yet. Search for any movie above to add your first rating!'
    }</div>`;
    moreWrap?.classList.add('hidden');
    return;
  }

  const visible = filtered.slice(0, state.ratingsDbLimit);
  if (moreWrap) {
    const remaining = filtered.length - visible.length;
    moreWrap.classList.toggle('hidden', remaining <= 0);
    const btn = $('#btn-ratings-show-more');
    if (btn && remaining > 0) {
      btn.textContent = `Show ${Math.min(remaining, 100)} more (${remaining} remaining)`;
    }
  }

  listEl.innerHTML = visible
    .map((item) => {
      const opts = ['<option value="">Watched (no score)</option>']
        .concat(
          Array.from({ length: 10 }, (_, idx) => {
            const v = 10 - idx;
            return `<option value="${v}" ${Number(item.user_rating) === v ? 'selected' : ''}>★ ${v} / 10</option>`;
          })
        )
        .join('');
      const inLib = Boolean(item.radarr_id);
      const radarrUrl = inLib ? getRadarrMovieUrl(item) : null;
      const imdbUrl = getImdbUrl(item);
      const dateStr = item.watched_at ? String(item.watched_at).slice(0, 10) : '';
      const metaParts = [item.genres || null, dateStr ? `Saved ${dateStr}` : null, item.source === 'csv' ? 'CSV' : null].filter(Boolean);

      return `
        <div class="ratings-db-row" data-id="${item.id}">
          <div class="ratings-db-main">
            <div class="ratings-db-titleline">
              ${
                radarrUrl
                  ? `<a class="radarr-link" href="${escapeHtml(radarrUrl)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(item.title)}</strong></a>`
                  : `<a class="radarr-link" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(item.title)}</strong></a>`
              }
              ${item.year ? `<span class="muted">(${item.year})</span>` : ''}
              ${inLib ? '<span class="badge-library">In Library</span>' : '<span class="badge-outside">Outside Library</span>'}
            </div>
            ${metaParts.length ? `<div class="ratings-db-meta">${escapeHtml(metaParts.join(' · '))}</div>` : ''}
          </div>
          <div class="taste-row-controls">
            <a class="btn btn-imdb btn-sm" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer">IMDb ↗</a>
            <select class="db-rating-select" data-id="${item.id}" aria-label="Rating">${opts}</select>
            <button type="button" class="btn btn-secondary btn-sm btn-db-del-taste" data-id="${item.id}" title="Remove from ratings DB">✕</button>
          </div>
        </div>
      `;
    })
    .join('');

  $$('#ratings-db-list .db-rating-select').forEach((sel) => {
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/taste/${sel.dataset.id}`, {
          method: 'PUT',
          body: { userRating: sel.value ? Number(sel.value) : null }
        });
        showToast(sel.value ? `Updated rating to ${sel.value}/10` : 'Marked as watched (no score)');
        await loadTasteHistory();
      } catch (err) {
        showToast(`Error: ${err.message}`);
      }
    });
  });

  $$('#ratings-db-list .btn-db-del-taste').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/taste/${btn.dataset.id}`, { method: 'DELETE' });
        showToast('Removed from ratings database');
        await loadTasteHistory();
      } catch (err) {
        showToast(`Error: ${err.message}`);
      }
    });
  });
}

async function runRatingsSearch(queryOverride = null, { browseUnrated = false } = {}) {
  const input = $('#ratings-search-input');
  const q = queryOverride !== null ? String(queryOverride).trim() : String(input?.value || '').trim();
  state.ratingsSearchQuery = q;
  state.ratingsBrowseUnrated = Boolean(browseUnrated);

  $('#btn-ratings-clear')?.classList.toggle('hidden', !q && !browseUnrated);
  const statusEl = $('#ratings-search-status');
  const resultsEl = $('#ratings-search-results');

  if (!q && !browseUnrated) {
    state.ratingsSearchResults = [];
    statusEl?.classList.add('hidden');
    resultsEl?.classList.add('hidden');
    if (resultsEl) resultsEl.innerHTML = '';
    return;
  }

  if (statusEl) {
    statusEl.classList.remove('hidden');
    statusEl.textContent = browseUnrated
      ? 'Loading unrated movies from your Radarr library…'
      : state.ratingsScope === 'library'
        ? `Searching your Radarr library for "${q}"…`
        : `Searching Radarr library & TMDB for "${q}"…`;
  }

  try {
    const scope = browseUnrated ? 'library' : state.ratingsScope;
    const params = new URLSearchParams({
      q,
      scope,
      unratedOnly: browseUnrated ? 'true' : 'false'
    });
    const res = await api(`/api/taste/search?${params.toString()}`);
    if (state.ratingsSearchQuery !== q || state.ratingsBrowseUnrated !== Boolean(browseUnrated)) return;

    state.ratingsSearchResults = res.items || [];
    if (statusEl) {
      const warnSuffix = res.lookupWarning ? ` · ⚠️ ${res.lookupWarning}` : '';
      statusEl.textContent = browseUnrated
        ? `Showing ${res.items.length} of ${res.total} unrated movies in your library (newest first)${warnSuffix}`
        : res.total > res.items.length
          ? `Showing top ${res.items.length} of ${res.total} matches${warnSuffix}`
          : `${res.total} match${res.total === 1 ? '' : 'es'}${warnSuffix}`;
    }
    renderRatingsSearchResults();
  } catch (err) {
    if (statusEl) statusEl.textContent = `Search failed: ${err.message}`;
  }
}

function renderRatingsSearchResults() {
  const resultsEl = $('#ratings-search-results');
  if (!resultsEl) return;

  if (!state.ratingsSearchQuery && !state.ratingsBrowseUnrated) {
    resultsEl.classList.add('hidden');
    resultsEl.innerHTML = '';
    return;
  }

  resultsEl.classList.remove('hidden');
  if (!state.ratingsSearchResults.length) {
    resultsEl.innerHTML = `<div class="empty-state">No movies found. Try another title or click <strong>✏️ Add Manually</strong> above to save it directly.</div>`;
    return;
  }

  resultsEl.innerHTML = state.ratingsSearchResults
    .map((m, idx) => {
      const imdbUrl = getImdbUrl(m);
      const radarrUrl = m.inRadarr ? getRadarrMovieUrl(m) : null;
      const titleUrl = radarrUrl || imdbUrl;
      const imdbScore = m.imdbRating ? `★ IMDb ${Number(m.imdbRating).toFixed(1)}` : m.rating ? `★ ${Number(m.rating).toFixed(1)}` : '';
      const subParts = [m.year || null, m.runtime ? formatRuntime(m.runtime) : null, imdbScore || null].filter(Boolean);
      const locBadge = m.inLibrary
        ? '<span class="badge-library">In Library</span>'
        : m.inRadarr
          ? '<span class="mini-tag">In Radarr</span>'
          : '<span class="badge-outside">Not in Library</span>';
      const userBadge = m.userRating
        ? `<span class="badge-user-rating">★ ${m.userRating}/10</span>`
        : m.watched
          ? '<span class="badge-user-rating">✓ Watched</span>'
          : '';

      const scoreBtns = Array.from({ length: 10 }, (_, i) => {
        const s = i + 1;
        const activeCls = Number(m.userRating) === s ? 'active' : '';
        return `<button type="button" class="rate-btn btn-search-rate ${activeCls}" data-idx="${idx}" data-score="${s}">${s}</button>`;
      }).join('');

      const watchedActive = m.watched && !m.userRating ? 'active' : '';

      return `
        <article class="rate-card ${m.watched ? 'is-rated' : ''}" data-idx="${idx}">
          <div class="rate-card-top">
            ${m.posterUrl ? `<img class="rate-poster" src="${escapeHtml(m.posterUrl)}" alt="" loading="lazy" />` : `<div class="rate-poster"></div>`}
            <div class="rate-card-info">
              <h3 class="rate-card-title">
                <a class="radarr-link" href="${escapeHtml(titleUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(m.title)}</a>
                ${locBadge}
                ${userBadge}
              </h3>
              <div class="movie-sub">${escapeHtml(subParts.join(' · '))}</div>
              ${m.genres?.length ? `<div class="movie-sub">${escapeHtml(m.genres.join(', '))}</div>` : ''}
              ${m.overview ? `<p class="rate-card-overview">${escapeHtml(m.overview)}</p>` : ''}
            </div>
          </div>
          <div class="rate-strip">
            ${scoreBtns}
            <div class="rate-strip-actions">
              <button type="button" class="rate-btn btn-search-rate ${watchedActive}" data-idx="${idx}" data-score="" title="Mark watched without a score">Watched</button>
              ${m.tasteId ? `<button type="button" class="rate-btn rate-btn-clear btn-search-unrate" data-idx="${idx}" data-taste-id="${m.tasteId}" title="Remove from ratings DB">✕</button>` : ''}
              <a class="btn btn-imdb btn-sm" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer">IMDb ↗</a>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  $$('#ratings-search-results .btn-search-rate').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.idx);
      const m = state.ratingsSearchResults[idx];
      if (!m) return;
      const score = btn.dataset.score ? Number(btn.dataset.score) : null;
      btn.disabled = true;
      try {
        const res = await api('/api/taste', {
          method: 'POST',
          body: {
            radarrId: m.radarrId || null,
            tmdbId: m.tmdbId || null,
            imdbId: m.imdbId || null,
            title: m.title,
            year: m.year || null,
            genres: (m.genres || []).join(', '),
            userRating: score,
            explicitRating: true
          }
        });
        m.tasteId = res.item?.id || m.tasteId;
        m.userRating = score;
        m.watched = true;
        showToast(score ? `Saved "${m.title}" — ${score}/10` : `Marked "${m.title}" as watched`);
        await loadTasteHistory();
      } catch (err) {
        showToast(`Failed to save rating: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  $$('#ratings-search-results .btn-search-unrate').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.idx);
      const m = state.ratingsSearchResults[idx];
      const tasteId = btn.dataset.tasteId;
      if (!tasteId) return;
      btn.disabled = true;
      try {
        await api(`/api/taste/${tasteId}`, { method: 'DELETE' });
        if (m) {
          m.tasteId = null;
          m.userRating = null;
          m.watched = false;
        }
        showToast(`Removed "${m?.title || 'movie'}" from ratings DB`);
        await loadTasteHistory();
      } catch (err) {
        showToast(`Error: ${err.message}`);
        btn.disabled = false;
      }
    });
  });
}

// My Ratings tab event bindings
$('#ratings-search-input')?.addEventListener('input', (e) => {
  clearTimeout(state.ratingsSearchTimer);
  const val = e.target.value;
  if (!val.trim()) {
    runRatingsSearch('', { browseUnrated: false });
    return;
  }
  const delay = state.ratingsScope === 'library' ? 200 : 380;
  state.ratingsSearchTimer = setTimeout(() => runRatingsSearch(val, { browseUnrated: false }), delay);
});

$('#ratings-search-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(state.ratingsSearchTimer);
    runRatingsSearch(e.target.value, { browseUnrated: false });
  }
});

$('#btn-ratings-search')?.addEventListener('click', () => {
  clearTimeout(state.ratingsSearchTimer);
  runRatingsSearch($('#ratings-search-input')?.value || '', { browseUnrated: false });
});

$('#btn-ratings-clear')?.addEventListener('click', () => {
  const input = $('#ratings-search-input');
  if (input) input.value = '';
  runRatingsSearch('', { browseUnrated: false });
});

$$('#ratings-scope-chips .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#ratings-scope-chips .chip').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    state.ratingsScope = btn.dataset.scope;
    const q = $('#ratings-search-input')?.value?.trim() || '';
    if (q) {
      runRatingsSearch(q, { browseUnrated: false });
    } else if (state.ratingsScope === 'library' && state.ratingsBrowseUnrated) {
      runRatingsSearch('', { browseUnrated: true });
    }
  });
});

$('#btn-browse-unrated')?.addEventListener('click', () => {
  state.ratingsScope = 'library';
  $$('#ratings-scope-chips .chip').forEach((c) => c.classList.toggle('active', c.dataset.scope === 'library'));
  const input = $('#ratings-search-input');
  if (input) input.value = '';
  runRatingsSearch('', { browseUnrated: true });
});

$('#btn-toggle-manual-rate')?.addEventListener('click', () => {
  const box = $('#manual-rate-box');
  box?.classList.toggle('hidden');
  if (box && !box.classList.contains('hidden')) {
    const q = $('#ratings-search-input')?.value?.trim();
    const titleEl = $('#manual-title');
    if (titleEl && q && !titleEl.value) titleEl.value = q;
    titleEl?.focus();
  }
});

$('#btn-close-manual-rate')?.addEventListener('click', () => {
  $('#manual-rate-box')?.classList.add('hidden');
});

$('#manual-rate-box')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('#manual-title')?.value.trim();
  if (!title) return;
  const yearVal = $('#manual-year')?.value.trim();
  const genres = $('#manual-genres')?.value.trim() || '';
  const ratingVal = $('#manual-rating')?.value;
  const score = ratingVal ? Number(ratingVal) : null;

  try {
    await api('/api/taste', {
      method: 'POST',
      body: {
        title,
        year: yearVal ? Number(yearVal) : null,
        genres,
        userRating: score,
        explicitRating: true,
        source: 'manual'
      }
    });
    showToast(score ? `Saved "${title}" (${score}/10) to ratings DB` : `Saved "${title}" as watched`);
    $('#manual-title').value = '';
    $('#manual-year').value = '';
    $('#manual-genres').value = '';
    await loadTasteHistory();
  } catch (err) {
    showToast(`Failed to save: ${err.message}`);
  }
});

$('#ratings-db-filter')?.addEventListener('input', (e) => {
  state.ratingsDbFilterText = e.target.value;
  state.ratingsDbLimit = 100;
  renderRatingsDbList();
});

$('#ratings-db-sort')?.addEventListener('change', (e) => {
  state.ratingsDbSort = e.target.value;
  renderRatingsDbList();
});

$$('#ratings-db-chips .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#ratings-db-chips .chip').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    state.ratingsDbTier = btn.dataset.filter;
    state.ratingsDbLimit = 100;
    renderRatingsDbList();
  });
});

$('#btn-ratings-show-more')?.addEventListener('click', () => {
  state.ratingsDbLimit += 100;
  renderRatingsDbList();
});

$('#btn-toggle-ratings-csv')?.addEventListener('click', () => {
  $('#ratings-csv-box')?.classList.toggle('hidden');
});

$('#btn-ratings-import-csv')?.addEventListener('click', async () => {
  const file = $('#ratings-csv-file')?.files[0];
  const out = $('#ratings-csv-status');
  if (!file) {
    if (out) out.textContent = 'Choose a CSV file first.';
    return;
  }
  if (out) out.textContent = 'Importing…';
  try {
    const content = await file.text();
    const res = await api('/api/taste/import-csv', { method: 'POST', body: { content } });
    if (out) out.textContent = `Imported ${res.imported} movies (${res.ratedImported} with ratings, ${res.matchedInRadarr} matched in Radarr).`;
    showToast(`Imported ${res.imported} movies into your Ratings DB`);
    await loadTasteHistory();
  } catch (err) {
    if (out) out.textContent = `Import failed: ${err.message}`;
  }
});

$('#btn-export-ratings-csv')?.addEventListener('click', () => {
  if (!state.tasteItems.length) {
    showToast('No ratings to export yet');
    return;
  }
  const csvEsc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Title', 'Year', 'Rating', 'IMDb ID', 'Genres', 'Date Rated', 'In Radarr'];
  const rows = state.tasteItems.map((i) => [
    i.title,
    i.year || '',
    i.user_rating || '',
    i.imdb_id || '',
    i.genres || '',
    i.watched_at ? String(i.watched_at).slice(0, 10) : '',
    i.radarr_id ? 'Yes' : 'No'
  ]);
  const csv = [header, ...rows].map((r) => r.map(csvEsc).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `movie-concierge-ratings-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`Exported ${state.tasteItems.length} movies to CSV`);
});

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
      radarr_root_folder: $('#set-radarr_root_folder').value,
      radarr_quality_profile_id: $('#set-radarr_quality_profile_id').value,
      radarr_search_on_add: $('#set-radarr_search_on_add').checked ? 'true' : 'false',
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
    out.textContent = 'Choose a CSV file first.';
    return;
  }
  out.textContent = 'Importing…';
  try {
    const content = await file.text();
    const res = await api('/api/taste/import-csv', { method: 'POST', body: { content } });
    out.textContent = `Imported ${res.imported} movies (${res.ratedImported} with ratings, ${res.matchedInRadarr} matched in Radarr).`;
    showToast(`Imported ${res.imported} movies into your Taste Profile`);
    await loadTasteHistory();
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

function setScope(nextScope) {
  state.scope = ['library', 'mixed', 'discover'].includes(nextScope) ? nextScope : 'library';
  $$('#scope-chips .chip').forEach((c) => c.classList.toggle('active', c.dataset.scope === state.scope));
  const hints = {
    library: 'Recommends movies ready in your Radarr library',
    mixed: 'Combines matches in your library + new movies you can add to Radarr',
    discover: 'Finds new movies outside your Radarr library that you can add in 1 click'
  };
  const hintEl = $('#scope-hint');
  if (hintEl) hintEl.textContent = hints[state.scope];
  const availEl = $('#picker-availability');
  if (availEl) availEl.disabled = state.scope === 'discover';
  const shuffleBtn = $('#btn-shuffle');
  if (shuffleBtn) shuffleBtn.classList.toggle('hidden', state.scope === 'discover');
}

$$('#scope-chips .chip').forEach((btn) => {
  btn.addEventListener('click', () => setScope(btn.dataset.scope));
});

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
          <button type="button" class="chip starter-chip" data-scope="mixed" data-prompt="Gritty westerns like Hostiles, 3:10 to Yuma, and Bone Tomahawk">Westerns like Hostiles &amp; 3:10 to Yuma</button>
          <button type="button" class="chip starter-chip" data-prompt="Blockbuster sci-fi with great visuals">Blockbuster sci-fi</button>
          <button type="button" class="chip starter-chip" data-prompt="Demo-worthy home theater sound design">Demo-worthy sound design</button>
          <button type="button" class="chip starter-chip" data-prompt="What are the best 90s classics in my library?">Best 90s classics</button>
        </div>
      </div>
    `;
    $$('.starter-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.scope) setScope(btn.dataset.scope);
        sendChatMessage(btn.dataset.prompt);
      });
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
  const libCount = state.currentPicks.filter((p) => p.source !== 'discover').length;
  const discCount = state.currentPicks.filter((p) => p.source === 'discover').length;
  const countDetail =
    discCount > 0 && libCount > 0
      ? `Showing <strong>${shownCount}</strong> picks (<strong>${libCount}</strong> in library · <strong>${discCount}</strong> discover)`
      : discCount > 0
        ? `Showing <strong>${discCount}</strong> new discoveries outside your library`
        : `Showing <strong>${shownCount}</strong> picks from <strong>${totalMatching}</strong> matching movies`;
  const hiddenHint =
    hiddenByFilters && hiddenByFilters.length
      ? `<div style="width:100%; margin-top:4px; color:#fcd34d;">⚠️ Also matched outside your active filters: <strong>${hiddenByFilters.map((m) => `${escapeHtml(m.title)} (${m.year || '?'})`).join(', ')}</strong> — <button class="link-btn" id="btn-rerun-unfiltered">Reset filters &amp; re-run</button></div>`
      : '';
  metaBar.innerHTML = `
    <span>${countDetail}</span>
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

function buildAddOverrideOptionsHtml() {
  const defaultRf = state.settings?.radarr_root_folder || '';
  const defaultQp = String(state.settings?.radarr_quality_profile_id || '');
  const rfOpts = (state.radarrOptions.rootFolders || [])
    .map(
      (r) =>
        `<option value="${escapeHtml(r.path)}" ${r.path === defaultRf ? 'selected' : ''}>${escapeHtml(r.path)}</option>`
    )
    .join('');
  const qpOpts = (state.radarrOptions.qualityProfiles || [])
    .map(
      (q) =>
        `<option value="${q.id}" ${String(q.id) === defaultQp ? 'selected' : ''}>${escapeHtml(q.name)}</option>`
    )
    .join('');
  return { rfOpts, qpOpts };
}

function renderMoviePicks(picks) {
  const results = $('#picker-results');
  state.currentPicks = picks || [];

  if (!state.currentPicks.length) {
    results.innerHTML = `<div class="empty-state">No movies matched those filters. Try widening the genre, era, or duration!</div>`;
    return;
  }

  const hasMixed = state.currentPicks.some((p) => p.source === 'discover') && state.currentPicks.some((p) => p.source !== 'discover');
  const { rfOpts, qpOpts } = buildAddOverrideOptionsHtml();

  results.innerHTML = state.currentPicks
    .map((pick, idx) => {
      const { movie, pitch } = pick;
      const isDiscover = pick.source === 'discover' && !movie.inRadarr;
      const poster = movie.posterUrl || '';
      const rating = movie.imdbRating
        ? `★ IMDb ${movie.imdbRating.toFixed(1)}`
        : movie.rating
          ? `★ ${movie.rating.toFixed(1)}`
          : '';
      const dlDate = movie.fileDateAdded ? String(movie.fileDateAdded).slice(0, 10) : '';
      const radarrUrl = getRadarrMovieUrl(movie);
      const imdbUrl = getImdbUrl(movie);
      const cardUrl = isDiscover ? imdbUrl : radarrUrl;
      const cardTooltip = isDiscover ? 'Click to view on IMDb (or click + Add to Radarr)' : 'Click to open in Radarr';

      const sourceBadge = isDiscover
        ? '<span class="badge-discover">Discover</span>'
        : hasMixed || state.scope === 'mixed'
          ? '<span class="badge-library">In Library</span>'
          : '';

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
        !isDiscover && (fileName || sizeStr)
          ? `<div class="file-meta" title="${escapeHtml(fileName || sizeStr)}"><span class="file-name">📄 ${escapeHtml(fileName || 'File')}</span>${sizeStr ? `<span class="file-size">${escapeHtml(sizeStr)}</span>` : ''}</div>`
          : '';

      const ratingBtnsHtml = Array.from({ length: 10 }, (_, i) => {
        const score = i + 1;
        return `<button type="button" class="rate-btn" data-idx="${idx}" data-score="${score}">${score}</button>`;
      }).join('');

      const actionsRightHtml = isDiscover
        ? `
          <button type="button" class="btn btn-discover-add btn-sm btn-add-radarr" data-idx="${idx}" data-tmdb="${movie.tmdbId || ''}">+ Add to Radarr</button>
          <button type="button" class="btn btn-secondary btn-sm btn-toggle-override" data-idx="${idx}" title="Choose custom Root Folder or Quality Profile">⚙</button>
          <button type="button" class="btn btn-secondary btn-sm btn-open-rate" data-idx="${idx}">✓ Seen / Rate</button>
        `
        : `
          <button type="button" class="btn btn-secondary btn-sm btn-skip" data-idx="${idx}" data-id="${movie.id}">Not tonight</button>
          <button type="button" class="btn btn-secondary btn-sm btn-open-rate" data-idx="${idx}">✓ Watched / Rate</button>
        `;

      const overrideBoxHtml = isDiscover
        ? `
          <div class="add-override-box hidden" data-override-idx="${idx}">
            <div class="add-override-row">
              <select class="override-rf" data-idx="${idx}" title="Root Folder">${rfOpts || '<option value="">Default folder</option>'}</select>
              <select class="override-qp" data-idx="${idx}" title="Quality Profile">${qpOpts || '<option value="">Default profile</option>'}</select>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <label class="checkbox-inline small">
                <input type="checkbox" class="override-search" data-idx="${idx}" ${String(state.settings?.radarr_search_on_add ?? 'true') === 'true' ? 'checked' : ''} /> Search immediately
              </label>
              <button type="button" class="btn btn-primary btn-sm btn-add-radarr-custom" data-idx="${idx}">Add with these options</button>
            </div>
          </div>
        `
        : '';

      return `
        <article class="movie-card ${isDiscover ? 'is-discover' : ''}" data-idx="${idx}" data-id="${movie.id || ''}" data-card-url="${escapeHtml(cardUrl)}" title="${escapeHtml(cardTooltip)}">
          <div class="movie-top">
            ${poster ? `<img class="poster" src="${escapeHtml(poster)}" alt="" loading="lazy" />` : `<div class="poster"></div>`}
            <div class="movie-info">
              <h3 class="movie-title">
                <span class="movie-rank">#${idx + 1}</span>
                ${sourceBadge}
                <a class="radarr-link" href="${escapeHtml(cardUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(movie.title)}</a>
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
          ${overrideBoxHtml}
          <div class="rate-popover hidden" data-rate-idx="${idx}">
            <span class="small muted" style="margin-right:4px;">Rate 1–10:</span>
            ${ratingBtnsHtml}
            <button type="button" class="rate-btn" data-idx="${idx}" data-score="">Just watched</button>
          </div>
          <div class="movie-actions">
            <a class="btn btn-imdb btn-sm" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer">IMDb ↗</a>
            <div class="movie-actions-right">
              ${actionsRightHtml}
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  $$('#picker-results .movie-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, select, label, .add-override-box, .rate-popover')) return;
      const url = card.dataset.cardUrl;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    });
  });

  $$('.btn-skip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.id);
      if (id) state.excludedIds.push(id);
      state.currentPicks = state.currentPicks.filter((p) => p.movie.id !== id);
      btn.closest('.movie-card').remove();
      showToast('Skipped for tonight');
    });
  });

  $$('.btn-open-rate').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = document.querySelector(`.rate-popover[data-rate-idx="${btn.dataset.idx}"]`);
      if (box) box.classList.toggle('hidden');
    });
  });

  $$('.rate-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.idx);
      const pick = state.currentPicks[idx];
      if (!pick) return;
      const score = btn.dataset.score ? Number(btn.dataset.score) : null;
      const m = pick.movie;
      try {
        await api('/api/taste', {
          method: 'POST',
          body: {
            radarrId: m.id || null,
            tmdbId: m.tmdbId || null,
            imdbId: m.imdbId || null,
            title: m.title,
            year: m.year || null,
            genres: (m.genres || []).join(', '),
            userRating: score
          }
        });
        btn.closest('.movie-card')?.remove();
        showToast(score ? `Rated "${m.title}" ${score}/10 & marked watched` : `Marked "${m.title}" as watched`);
        await loadTasteHistory();
      } catch (err) {
        showToast(`Failed to save rating: ${err.message}`);
      }
    });
  });

  $$('.btn-toggle-override').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = document.querySelector(`.add-override-box[data-override-idx="${btn.dataset.idx}"]`);
      if (box) box.classList.toggle('hidden');
    });
  });

  async function addDiscoveredMovie(idx, customOpts = null) {
    const pick = state.currentPicks[idx];
    if (!pick || !pick.movie?.tmdbId) {
      showToast('Missing TMDB ID for this movie');
      return;
    }
    const card = document.querySelector(`.movie-card[data-idx="${idx}"]`);
    const mainBtn = card?.querySelector('.btn-add-radarr');
    const customBtn = card?.querySelector('.btn-add-radarr-custom');
    if (mainBtn) {
      mainBtn.disabled = true;
      mainBtn.textContent = 'Adding…';
    }
    if (customBtn) customBtn.disabled = true;

    try {
      const res = await api('/api/radarr/add', {
        method: 'POST',
        body: {
          tmdbId: pick.movie.tmdbId,
          ...(customOpts || {})
        }
      });
      const added = res.movie;
      pick.source = 'library';
      pick.movie = { ...pick.movie, ...added, inRadarr: true };
      const newRadarrUrl = getRadarrMovieUrl(pick.movie);
      if (card) {
        card.classList.remove('is-discover');
        card.dataset.cardUrl = newRadarrUrl;
        card.title = 'Click to open in Radarr';
        const titleLink = card.querySelector('.radarr-link');
        if (titleLink) titleLink.href = newRadarrUrl;
        const badge = card.querySelector('.badge-discover');
        if (badge) {
          badge.className = 'badge-library';
          badge.textContent = 'In Radarr ✓';
        }
        card.querySelector('.add-override-box')?.classList.add('hidden');
        card.querySelector('.btn-toggle-override')?.remove();
      }
      if (mainBtn) {
        mainBtn.className = 'btn btn-accent btn-sm';
        mainBtn.textContent = '✓ Open in Radarr';
        mainBtn.disabled = false;
        mainBtn.onclick = (e) => {
          e.stopPropagation();
          window.open(newRadarrUrl, '_blank', 'noopener,noreferrer');
        };
      }
      showToast(`Added "${pick.movie.title}" to Radarr!`);
      loadLibraryMeta();
    } catch (err) {
      showToast(`Add to Radarr failed: ${err.message}`);
      if (mainBtn) {
        mainBtn.disabled = false;
        mainBtn.textContent = '+ Add to Radarr';
      }
      if (customBtn) customBtn.disabled = false;
    }
  }

  $$('.btn-add-radarr').forEach((btn) => {
    btn.addEventListener('click', () => addDiscoveredMovie(Number(btn.dataset.idx)));
  });

  $$('.btn-add-radarr-custom').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      const rf = document.querySelector(`.override-rf[data-idx="${idx}"]`)?.value || undefined;
      const qp = document.querySelector(`.override-qp[data-idx="${idx}"]`)?.value || undefined;
      const searchForMovie = document.querySelector(`.override-search[data-idx="${idx}"]`)?.checked;
      addDiscoveredMovie(idx, {
        rootFolderPath: rf,
        qualityProfileId: qp ? Number(qp) : undefined,
        searchForMovie
      });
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
        scope: state.scope,
        useTasteProfile: $('#chk-use-taste')?.checked !== false,
        availability: $('#picker-availability').value,
        genres: Array.from(state.selectedGenres),
        minRuntime: state.minRuntime,
        maxRuntime: state.maxRuntime,
        minYear: era.minYear,
        maxYear: era.maxYear,
        excludeIds: state.excludedIds,
        count: state.pickCount,
        currentPickIds: state.currentPicks.map((p) => p.movie.id).filter(Boolean),
        currentPicks: state.currentPicks.map((p) => ({
          id: p.movie.id || null,
          title: p.movie.title,
          year: p.movie.year,
          source: p.source || 'library'
        }))
      }
    });

    const compactPicks = data.updatePicks
      ? (data.picks || []).map((p) => ({
          id: p.movie.id || null,
          title: p.movie.title,
          year: p.movie.year,
          source: p.source || 'library'
        }))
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
      const tasteMatch = findTasteEntryForMovie(v);
      const rateBtnLabel = tasteMatch?.user_rating
        ? `★ ${tasteMatch.user_rating}/10`
        : tasteMatch
          ? '✓ Watched'
          : '★ Rate';
      const rateBtnCls = tasteMatch ? 'btn-rated-pill' : 'btn-secondary';
      const trackerScoreBtns = Array.from({ length: 10 }, (_, i) => {
        const s = i + 1;
        const activeCls = Number(tasteMatch?.user_rating) === s ? 'active' : '';
        return `<button type="button" class="rate-btn btn-tracker-rate-score ${activeCls}" data-id="${v.radarr_id}" data-score="${s}">${s}</button>`;
      }).join('');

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
              <button type="button" class="btn ${rateBtnCls} btn-sm btn-tracker-open-rate" data-id="${v.radarr_id}" title="Add or update your 1–10 rating">${rateBtnLabel}</button>
              <a class="btn btn-imdb btn-sm" href="${escapeHtml(imdbUrl)}" target="_blank" rel="noopener noreferrer">IMDb ↗</a>
              <button type="button" class="btn btn-secondary btn-sm btn-override" data-id="${v.radarr_id}" data-verdict="${otherVerdict}">${otherLabel}</button>
              <button type="button" class="btn btn-secondary btn-sm btn-recheck" data-id="${v.radarr_id}">↻ ${isUntracked ? 'Scan' : 'Re-check'}</button>
            </div>
          </div>
          <div class="verdict-rate-popover hidden" data-tracker-rate-id="${v.radarr_id}">
            <span class="small muted" style="margin-right:4px;">Your rating:</span>
            ${trackerScoreBtns}
            <button type="button" class="rate-btn btn-tracker-rate-score ${tasteMatch && !tasteMatch.user_rating ? 'active' : ''}" data-id="${v.radarr_id}" data-score="">Watched (no score)</button>
            ${tasteMatch ? `<button type="button" class="rate-btn rate-btn-clear btn-tracker-unrate" data-taste-id="${tasteMatch.id}">✕ Remove</button>` : ''}
          </div>
          <p class="verdict-reason">${escapeHtml(v.reason)}</p>
          ${linksHtml ? `<div class="evidence-links">${linksHtml}</div>` : ''}
        </div>
      `;
    })
    .join('');

  $$('#tracker-list .verdict-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, label, .select-wrap, .verdict-rate-popover')) return;
      const url = card.dataset.radarrUrl;
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    });
  });

  const trackerItemById = new Map(filtered.map((item) => [Number(item.radarr_id), item]));

  $$('.btn-tracker-open-rate').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = document.querySelector(`.verdict-rate-popover[data-tracker-rate-id="${btn.dataset.id}"]`);
      if (box) box.classList.toggle('hidden');
    });
  });

  $$('.btn-tracker-rate-score').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = trackerItemById.get(Number(btn.dataset.id));
      if (!item) return;
      const score = btn.dataset.score ? Number(btn.dataset.score) : null;
      btn.disabled = true;
      try {
        await api('/api/taste', {
          method: 'POST',
          body: {
            radarrId: item.radarr_id,
            tmdbId: item.tmdb_id || null,
            imdbId: item.imdb_id || null,
            title: item.title,
            year: item.year || null,
            userRating: score,
            explicitRating: true
          }
        });
        showToast(score ? `Rated "${item.title}" ${score}/10` : `Marked "${item.title}" as watched`);
        await loadTasteHistory();
      } catch (err) {
        showToast(`Failed to save rating: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  $$('.btn-tracker-unrate').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/taste/${btn.dataset.tasteId}`, { method: 'DELETE' });
        showToast('Removed from ratings database');
        await loadTasteHistory();
      } catch (err) {
        showToast(`Error: ${err.message}`);
        btn.disabled = false;
      }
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
