const path = require('path');
const express = require('express');
const cron = require('node-cron');
const db = require('./db');
const radarr = require('./radarr');
const llm = require('./llm');
const tracker = require('./tracker');
const picker = require('./picker');

const app = express();
const PORT = Number(process.env.PORT || 8787);

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

let activeCronTask = null;

function rescheduleCron() {
  if (activeCronTask) {
    activeCronTask.stop();
    activeCronTask = null;
  }
  const s = db.getSettings();
  const mode = s.schedule_mode || 'weekly';
  const hour = Math.min(Math.max(Number(s.schedule_hour || 3), 0), 23);
  const day = Math.min(Math.max(Number(s.schedule_day || 0), 0), 6);

  let expr = null;
  if (mode === 'daily') {
    expr = `0 ${hour} * * *`;
  } else if (mode === 'weekly') {
    expr = `0 ${hour} * * ${day}`;
  }

  if (expr) {
    activeCronTask = cron.schedule(expr, async () => {
      console.log(`[scheduler] Running ${mode} disc release scan...`);
      try {
        const res = await tracker.runScan({ triggerType: `scheduled-${mode}`, force: false });
        console.log(`[scheduler] Scan done: ${res.stats.summary}`);
      } catch (err) {
        console.error(`[scheduler] Scan failed:`, err.message);
      }
    });
    console.log(`[scheduler] Active (${mode}): cron "${expr}"`);
  } else {
    console.log('[scheduler] Disabled (manual only)');
  }
}

// --- Health & Meta ---
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get('/api/settings', (req, res) => {
  res.json(db.getSafeSettings());
});

app.put('/api/settings', (req, res) => {
  try {
    db.updateSettings(req.body || {});
    radarr.invalidateCache();
    rescheduleCron();
    res.json({ ok: true, settings: db.getSafeSettings() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/test/radarr', async (req, res) => {
  try {
    const s = db.getSettings();
    const url = req.body?.radarr_url || s.radarr_url;
    const rawKey = req.body?.radarr_api_key;
    const apiKey = rawKey && !rawKey.startsWith('••••') ? rawKey : s.radarr_api_key;
    const status = await radarr.testConnection(url, apiKey);
    res.json({ ok: true, appName: status.appName, version: status.version });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/radarr/options', async (req, res) => {
  try {
    const s = db.getSettings();
    const [rootFolders, qualityProfiles] = await Promise.all([
      radarr.getRootFolders(s.radarr_url, s.radarr_api_key),
      radarr.getQualityProfiles(s.radarr_url, s.radarr_api_key)
    ]);
    res.json({ ok: true, rootFolders, qualityProfiles });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message, rootFolders: [], qualityProfiles: [] });
  }
});

app.post('/api/radarr/add', async (req, res) => {
  try {
    const s = db.getSettings();
    const body = req.body || {};
    if (!body.tmdbId) {
      return res.status(400).json({ error: 'tmdbId is required' });
    }
    const added = await radarr.addMovie(s.radarr_url, s.radarr_api_key, {
      tmdbId: Number(body.tmdbId),
      rootFolderPath: body.rootFolderPath || s.radarr_root_folder || undefined,
      qualityProfileId: Number(body.qualityProfileId || s.radarr_quality_profile_id || 0) || undefined,
      searchForMovie:
        body.searchForMovie !== undefined
          ? Boolean(body.searchForMovie)
          : String(s.radarr_search_on_add || 'true') === 'true',
      monitored:
        body.monitored !== undefined
          ? Boolean(body.monitored)
          : String(s.radarr_monitored_on_add || 'true') === 'true'
    });
    res.json({ ok: true, movie: added });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ollama/models', async (req, res) => {
  try {
    const s = db.getSettings();
    const url = req.query.url || s.ollama_url;
    const models = await llm.listOllamaModels(url);
    res.json({ ok: true, models });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message, models: [] });
  }
});

// --- Library & Picker ---
app.get('/api/library/meta', async (req, res) => {
  try {
    const s = db.getSettings();
    const force = req.query.refresh === 'true';
    const movies = await radarr.getMovies(s.radarr_url, s.radarr_api_key, force);
    const watched = db.getWatchedIds();
    const genreCounts = {};
    let withFile = 0;
    let readyCount = 0;
    let waitCount = 0;
    const waitTag = (s.tag_wait || 'wait-for-disk').toLowerCase();
    const readyTag = (s.tag_ready || 'ready-physical').toLowerCase();

    for (const m of movies) {
      if (!m.hasFile) continue;
      withFile++;
      const tags = (m.tags || []).map((t) => t.toLowerCase());
      if (tags.includes(waitTag)) waitCount++;
      if (tags.includes(readyTag)) readyCount++;
      for (const g of m.genres || []) {
        genreCounts[g] = (genreCounts[g] || 0) + 1;
      }
    }

    const genres = Object.entries(genreCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));

    const taste = db.getTasteHistory();
    const ratedCount = taste.filter((t) => Number(t.user_rating || 0) > 0).length;

    res.json({
      totalMovies: movies.length,
      withFile,
      readyCount,
      waitCount,
      watchedCount: taste.length || watched.length,
      ratedCount,
      genres
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/picker/recommend', async (req, res) => {
  try {
    const result = await picker.getRecommendations(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/picker/chat', async (req, res) => {
  try {
    const result = await picker.chatWithConcierge(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/watched', (req, res) => {
  const { radarrId, tmdbId, imdbId, title, year, genres, userRating, watched } = req.body || {};
  if (!radarrId && !title) return res.status(400).json({ error: 'radarrId or title required' });
  if (radarrId) {
    db.setWatched(Number(radarrId), imdbId, title, Boolean(watched), {
      tmdbId,
      year,
      genres,
      userRating
    });
  } else if (watched) {
    db.upsertTasteEntry({
      radarr_id: null,
      tmdb_id: tmdbId || null,
      imdb_id: imdbId || null,
      title,
      year: year || null,
      genres: genres || '',
      user_rating: userRating ?? null,
      source: 'app'
    });
  }
  res.json({ ok: true });
});

function normalizeTitleKey(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function buildTasteLookup(items) {
  const byRadarr = new Map();
  const byTmdb = new Map();
  const byImdb = new Map();
  const byTitleYear = new Map();
  const byTitle = new Map();

  for (const item of items || []) {
    if (item.radarr_id) byRadarr.set(Number(item.radarr_id), item);
    if (item.tmdb_id) byTmdb.set(Number(item.tmdb_id), item);
    if (item.imdb_id) byImdb.set(String(item.imdb_id).toLowerCase(), item);
    const tk = normalizeTitleKey(item.title);
    if (tk) {
      if (item.year) byTitleYear.set(`${tk}|${item.year}`, item);
      else if (!byTitle.has(tk)) byTitle.set(tk, item);
    }
  }

  return function findMatch(movie) {
    if (!movie) return null;
    if (movie.radarrId && byRadarr.has(Number(movie.radarrId))) return byRadarr.get(Number(movie.radarrId));
    if (movie.id && byRadarr.has(Number(movie.id))) return byRadarr.get(Number(movie.id));
    if (movie.tmdbId && byTmdb.has(Number(movie.tmdbId))) return byTmdb.get(Number(movie.tmdbId));
    if (movie.imdbId && byImdb.has(String(movie.imdbId).toLowerCase())) {
      return byImdb.get(String(movie.imdbId).toLowerCase());
    }
    const tk = normalizeTitleKey(movie.title);
    if (tk && movie.year && byTitleYear.has(`${tk}|${movie.year}`)) return byTitleYear.get(`${tk}|${movie.year}`);
    if (tk && byTitle.has(tk)) return byTitle.get(tk);
    return null;
  };
}

app.get('/api/taste', (req, res) => {
  const items = db.getTasteHistory();
  const ratedCount = items.filter((i) => Number(i.user_rating || 0) > 0).length;
  res.json({ items, total: items.length, ratedCount });
});

app.get('/api/taste/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const rawScope = String(req.query.scope || 'all').toLowerCase();
    const scope = ['all', 'library', 'outside'].includes(rawScope) ? rawScope : 'all';
    const unratedOnly = String(req.query.unratedOnly || 'false') === 'true';

    const s = db.getSettings();
    const tasteItems = db.getTasteHistory();
    const findTaste = buildTasteLookup(tasteItems);

    let radarrMovies = [];
    let lookupWarning = null;
    try {
      radarrMovies = await radarr.getMovies(s.radarr_url, s.radarr_api_key, false);
    } catch (err) {
      lookupWarning = `Radarr library unavailable (${err.message})`;
    }

    const radarrByTmdb = new Map();
    const radarrByImdb = new Map();
    const radarrByTitleYear = new Map();
    for (const m of radarrMovies) {
      if (m.tmdbId) radarrByTmdb.set(Number(m.tmdbId), m);
      if (m.imdbId) radarrByImdb.set(String(m.imdbId).toLowerCase(), m);
      const tk = normalizeTitleKey(m.title);
      if (tk && m.year) radarrByTitleYear.set(`${tk}|${m.year}`, m);
    }

    const qLower = q.toLowerCase();
    const qNorm = normalizeTitleKey(q);
    const matchesQueryLocal = (m) => {
      if (!q) return true;
      const hay = [
        m.title,
        m.originalTitle,
        m.year,
        m.studio,
        m.imdbId,
        m.tmdbId ? `tmdb:${m.tmdbId}` : '',
        ...(m.genres || [])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(qLower) || (qNorm && normalizeTitleKey(m.title).includes(qNorm));
    };

    const formatCandidate = (m, inRadarrOverride = null) => {
      const owned =
        (m.tmdbId && radarrByTmdb.get(Number(m.tmdbId))) ||
        (m.imdbId && radarrByImdb.get(String(m.imdbId).toLowerCase())) ||
        (m.title && m.year && radarrByTitleYear.get(`${normalizeTitleKey(m.title)}|${m.year}`)) ||
        null;
      const src = owned || m;
      const taste = findTaste({
        radarrId: owned?.id || (m.inRadarr ? m.id : null),
        tmdbId: src.tmdbId || m.tmdbId,
        imdbId: src.imdbId || m.imdbId,
        title: src.title || m.title,
        year: src.year || m.year
      });
      const inRadarr = inRadarrOverride !== null ? Boolean(inRadarrOverride) : Boolean(owned || m.inRadarr);
      const hasFile = Boolean(owned ? owned.hasFile : m.hasFile);
      return {
        radarrId: owned?.id || (inRadarr ? m.id || null : null),
        tmdbId: src.tmdbId || m.tmdbId || null,
        imdbId: src.imdbId || m.imdbId || null,
        title: src.title || m.title || 'Unknown',
        titleSlug: src.titleSlug || m.titleSlug || (src.tmdbId ? String(src.tmdbId) : null),
        year: src.year || m.year || null,
        runtime: src.runtime || m.runtime || 0,
        genres: src.genres?.length ? src.genres : m.genres || [],
        overview: src.overview || m.overview || '',
        posterUrl: src.posterUrl || m.posterUrl || null,
        imdbRating: src.imdbRating || m.imdbRating || null,
        rating: src.rating || m.rating || null,
        imdbVotes: src.imdbVotes || m.imdbVotes || 0,
        tmdbVotes: src.tmdbVotes || m.tmdbVotes || 0,
        quality: owned?.quality || null,
        fileDateAdded: owned?.fileDateAdded || null,
        added: owned?.added || null,
        inRadarr,
        inLibrary: hasFile,
        tasteId: taste?.id || null,
        userRating: taste?.user_rating ?? null,
        watched: Boolean(taste),
        watchedAt: taste?.watched_at || null
      };
    };

    const dedup = new Map();
    const addCandidate = (cand) => {
      const key = cand.tmdbId
        ? `tmdb:${cand.tmdbId}`
        : cand.imdbId
          ? `imdb:${String(cand.imdbId).toLowerCase()}`
          : cand.radarrId
            ? `radarr:${cand.radarrId}`
            : `title:${normalizeTitleKey(cand.title)}|${cand.year || ''}`;
      const existing = dedup.get(key);
      if (!existing || (!existing.inLibrary && cand.inLibrary) || (!existing.inRadarr && cand.inRadarr)) {
        dedup.set(key, cand);
      }
    };

    // 1. Local Radarr library matches
    if (scope !== 'outside') {
      for (const m of radarrMovies) {
        if (!matchesQueryLocal(m)) continue;
        const cand = formatCandidate(m, true);
        if (unratedOnly && cand.watched) continue;
        addCandidate(cand);
      }
    }

    // 2. External TMDB lookup via Radarr (when query has >= 2 chars)
    if (scope !== 'library' && q.length >= 2) {
      try {
        const lookupTerm = /^tt\d{6,10}$/i.test(q) ? `imdb:${q.toLowerCase()}` : q;
        const externalRows = await radarr.lookupMovie(s.radarr_url, s.radarr_api_key, lookupTerm);
        for (const m of externalRows) {
          const cand = formatCandidate(m);
          if (scope === 'outside' && cand.inLibrary) continue;
          if (unratedOnly && cand.watched) continue;
          addCandidate(cand);
        }
      } catch (err) {
        lookupWarning = lookupWarning
          ? `${lookupWarning}; TMDB lookup failed (${err.message})`
          : `TMDB lookup unavailable (${err.message})`;
      }
    }

    const items = Array.from(dedup.values());

    if (!q && scope === 'library') {
      // Browse mode: show most recently downloaded / added movies first
      items.sort((a, b) => {
        if (a.inLibrary !== b.inLibrary) return a.inLibrary ? -1 : 1;
        const da = Date.parse(a.fileDateAdded || a.added || '') || 0;
        const dbDate = Date.parse(b.fileDateAdded || b.added || '') || 0;
        if (da !== dbDate) return dbDate - da;
        return (b.year || 0) - (a.year || 0) || String(a.title).localeCompare(String(b.title));
      });
    } else if (q) {
      const stripArticle = (s) => s.replace(/^(the|a|an)\s+/i, '').trim();
      const qNoArt = stripArticle(qNorm);
      const scoreItem = (item) => {
        const t = normalizeTitleKey(item.title);
        const tNoArt = stripArticle(t);
        let score = 0;
        if (item.imdbId && item.imdbId.toLowerCase() === qLower) score += 1000;
        if (t === qNorm || (qNoArt && tNoArt === qNoArt)) score += 450;
        else if (qNorm && (t.startsWith(qNorm) || (qNoArt && tNoArt.startsWith(qNoArt)))) score += 260;
        else if (qNorm && t.includes(qNorm)) score += 140;
        if (item.inLibrary) score += 55;
        else if (item.inRadarr) score += 25;
        const votes = Math.max(Number(item.imdbVotes || 0), Number(item.tmdbVotes || 0) * 10);
        if (votes > 0) score += Math.min(Math.log10(votes + 1) * 28, 180);
        if (item.rating) score += item.rating * 4;
        if (item.runtime > 0 && item.runtime < 40 && votes < 1000) score -= 80;
        if (item.posterUrl) score += 10;
        return score;
      };
      items.sort((a, b) => scoreItem(b) - scoreItem(a) || (b.year || 0) - (a.year || 0));
    }

    res.json({
      ok: true,
      query: q,
      scope,
      total: items.length,
      items: items.slice(0, 40),
      lookupWarning
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/taste', async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.title && !b.radarrId && !b.imdbId) {
      return res.status(400).json({ error: 'title, radarrId, or imdbId is required' });
    }

    let radarrId = b.radarrId || b.radarr_id || null;
    let tmdbId = b.tmdbId || b.tmdb_id || null;
    let imdbId = b.imdbId || b.imdb_id || null;
    let title = b.title || '';
    let year = b.year || null;
    let genres = b.genres || '';

    // Auto-enrich from cached Radarr library if radarrId wasn't provided
    if (!radarrId) {
      try {
        const s = db.getSettings();
        const movies = await radarr.getMovies(s.radarr_url, s.radarr_api_key, false);
        const tk = normalizeTitleKey(title);
        const match = movies.find((m) => {
          if (tmdbId && m.tmdbId && Number(m.tmdbId) === Number(tmdbId)) return true;
          if (imdbId && m.imdbId && m.imdbId.toLowerCase() === String(imdbId).toLowerCase()) return true;
          if (tk && normalizeTitleKey(m.title) === tk && (!year || Number(m.year) === Number(year))) return true;
          return false;
        });
        if (match) {
          radarrId = match.id;
          tmdbId = tmdbId || match.tmdbId || null;
          imdbId = imdbId || match.imdbId || null;
          title = title || match.title;
          year = year || match.year || null;
          genres = genres || (match.genres || []).join(', ');
        }
      } catch {
        // Radarr optional for saving ratings directly to DB
      }
    }

    const saved = db.upsertTasteEntry({
      radarr_id: radarrId,
      tmdb_id: tmdbId,
      imdb_id: imdbId,
      title: title || 'Unknown',
      year,
      genres,
      directors: b.directors || '',
      user_rating: b.userRating ?? b.user_rating ?? null,
      explicit_rating: Boolean(b.explicitRating ?? b.explicit_rating),
      source: b.source || 'app'
    });
    res.json({ ok: true, item: saved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/taste/:id', (req, res) => {
  try {
    const item = db.updateTasteRating(req.params.id, req.body?.userRating ?? req.body?.user_rating ?? null);
    if (!item) return res.status(404).json({ error: 'Entry not found' });
    res.json({ ok: true, item });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/taste/:id', (req, res) => {
  const deleted = db.deleteTasteEntry(req.params.id);
  res.json({ ok: true, deleted });
});

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}

async function handleCsvImport(req, res) {
  try {
    const text = String(req.body?.content || '');
    if (!text.trim()) {
      return res.status(400).json({ error: 'Uploaded file is empty.' });
    }
    const s = db.getSettings();
    let radarrMovies = [];
    try {
      radarrMovies = await radarr.getMovies(s.radarr_url, s.radarr_api_key, false);
    } catch {
      // Radarr optional for CSV import
    }
    const byImdb = new Map();
    const byTitleYear = new Map();
    for (const m of radarrMovies) {
      if (m.imdbId) byImdb.set(m.imdbId.toLowerCase(), m);
      const tk = String(m.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (tk && m.year) byTitleYear.set(`${tk}|${m.year}`, m);
      if (tk && !byTitleYear.has(`${tk}|*`)) byTitleYear.set(`${tk}|*`, m);
    }

    const rows = parseCsvRows(text);
    let imported = 0;
    let ratedImported = 0;
    let matchedInRadarr = 0;

    if (rows.length >= 2) {
      const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
      const idx = (names) => {
        for (const n of names) {
          const i = headers.indexOf(n);
          if (i !== -1) return i;
        }
        return -1;
      };
      const iTitle = idx(['title', 'name', 'movie', 'movietitle']);
      const iImdb = idx(['const', 'imdbid', 'imdb', 'tconst']);
      const iRating = idx(['yourrating', 'rating', 'myrating', 'score', 'userrating']);
      const iYear = idx(['year', 'releaseyear']);
      const iGenres = idx(['genres', 'genre']);
      const iDirectors = idx(['directors', 'director']);
      const iDate = idx(['daterated', 'watchedat', 'date', 'created']);
      const iType = idx(['titletype', 'type']);

      if (iTitle !== -1 || iImdb !== -1) {
        for (const cols of rows.slice(1)) {
          // Skip TV episodes/series if IMDb export includes Title Type
          if (iType !== -1 && cols[iType] && !/movie|film|video|special/i.test(cols[iType])) {
            continue;
          }
          const imdbId = iImdb !== -1 && /^tt\d+/i.test(cols[iImdb] || '') ? cols[iImdb].toLowerCase() : null;
          let title = iTitle !== -1 ? cols[iTitle] || '' : '';
          const year = iYear !== -1 && /^\d{4}$/.test(cols[iYear] || '') ? Number(cols[iYear]) : null;
          const rawRating = iRating !== -1 ? cols[iRating] : '';
          const parsedRating = rawRating !== '' && !Number.isNaN(Number(rawRating)) ? Number(rawRating) : null;
          const genres = iGenres !== -1 ? cols[iGenres] || '' : '';
          const directors = iDirectors !== -1 ? cols[iDirectors] || '' : '';
          const dateStr = iDate !== -1 && cols[iDate] ? cols[iDate] : null;

          const tk = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          const radarrMatch =
            (imdbId && byImdb.get(imdbId)) ||
            (tk && year && byTitleYear.get(`${tk}|${year}`)) ||
            (tk && byTitleYear.get(`${tk}|*`)) ||
            null;

          if (!title && radarrMatch) title = radarrMatch.title;
          if (!title && !imdbId) continue;

          db.upsertTasteEntry({
            radarr_id: radarrMatch?.id || null,
            tmdb_id: radarrMatch?.tmdbId || null,
            imdb_id: imdbId || radarrMatch?.imdbId || null,
            title: title || imdbId,
            year: year || radarrMatch?.year || null,
            genres: genres || (radarrMatch?.genres || []).join(', '),
            directors,
            user_rating: parsedRating,
            watched_at: dateStr && !Number.isNaN(Date.parse(dateStr)) ? new Date(dateStr).toISOString() : undefined,
            source: 'csv'
          });
          imported++;
          if (parsedRating) ratedImported++;
          if (radarrMatch) matchedInRadarr++;
        }
      }
    }

    // Fallback: extract raw tt... IMDb IDs if file wasn't a structured CSV
    if (imported === 0) {
      const ids = new Set((text.match(/tt\d{6,10}/g) || []).map((id) => id.toLowerCase()));
      if (ids.size === 0) {
        return res.status(400).json({
          error: 'Could not parse CSV. Include headers like Title, Year, Rating (or an IMDb Ratings CSV).'
        });
      }
      for (const imdbId of ids) {
        const radarrMatch = byImdb.get(imdbId) || null;
        db.upsertTasteEntry({
          radarr_id: radarrMatch?.id || null,
          tmdb_id: radarrMatch?.tmdbId || null,
          imdb_id: imdbId,
          title: radarrMatch?.title || imdbId,
          year: radarrMatch?.year || null,
          genres: (radarrMatch?.genres || []).join(', '),
          user_rating: null,
          source: 'csv'
        });
        imported++;
        if (radarrMatch) matchedInRadarr++;
      }
    }

    res.json({ ok: true, imported, ratedImported, matchedInRadarr });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.post('/api/watched/import-imdb', handleCsvImport);
app.post('/api/taste/import-csv', handleCsvImport);

// --- Disc Release Tracker ---
app.get('/api/tracker/verdicts', async (req, res) => {
  let verdicts = db.getAllVerdicts();
  try {
    const s = db.getSettings();
    const movies = await radarr.getMovies(s.radarr_url, s.radarr_api_key, false);
    const byId = new Map(movies.map((m) => [m.id, m]));
    verdicts = verdicts.map((v) => {
      const m = byId.get(v.radarr_id);
      if (!m) return v;
      return {
        ...v,
        title_slug: m.titleSlug || (m.tmdbId ? String(m.tmdbId) : null),
        file_name: m.fileName || v.file_name || '',
        size_on_disk: m.sizeOnDisk || v.size_on_disk || 0,
        size_gb: m.sizeGB || v.size_gb || 0
      };
    });
  } catch {
    // Radarr offline — serve DB verdicts as-is
  }
  const runs = db.getRecentScanRuns(10);
  const status = tracker.getScanStatus();
  res.json({ verdicts, runs, status });
});

app.get('/api/tracker/status', (req, res) => {
  res.json(tracker.getScanStatus());
});

app.get('/api/tracker/search', async (req, res) => {
  try {
    const result = await tracker.searchMovies(req.query.q || '');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tracker/scan', (req, res) => {
  const { force = false, applyTags = false } = req.body || {};
  if (tracker.getScanStatus().running) {
    return res.status(409).json({ error: 'A scan is already running.' });
  }
  // Launch asynchronously so UI can poll live progress
  tracker
    .runScan({ triggerType: 'manual', force: Boolean(force), applyTags: Boolean(applyTags) })
    .catch((err) => console.error('[tracker] Manual scan error:', err.message));
  res.json({ ok: true, started: true });
});

app.post('/api/tracker/scan-selected', (req, res) => {
  const { radarrIds = [], applyTags = false, forceWeb = false } = req.body || {};
  if (!Array.isArray(radarrIds) || radarrIds.length === 0) {
    return res.status(400).json({ error: 'Select at least one movie to rescan.' });
  }
  if (tracker.getScanStatus().running) {
    return res.status(409).json({ error: 'A scan is already running.' });
  }
  tracker
    .runSelectedScan({
      radarrIds,
      applyTags: Boolean(applyTags),
      forceWeb: Boolean(forceWeb)
    })
    .catch((err) => console.error('[tracker] Selected scan error:', err.message));
  res.json({ ok: true, started: true, count: radarrIds.length });
});

app.post('/api/tracker/check/:radarrId', async (req, res) => {
  try {
    const { forceWeb = false, applyTags = false } = req.body || {};
    const record = await tracker.checkSingleMovie(req.params.radarrId, {
      forceWeb: Boolean(forceWeb),
      applyTags: Boolean(applyTags)
    });
    res.json({ ok: true, record });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tracker/override/:radarrId', async (req, res) => {
  try {
    const { verdict, reason } = req.body || {};
    const record = await tracker.setManualOverride(req.params.radarrId, verdict, reason);
    res.json({ ok: true, record });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tracker/sync', async (req, res) => {
  try {
    const onlyIds = Array.isArray(req.body?.radarrIds) ? req.body.radarrIds.map(Number) : null;
    const result = await tracker.syncPendingToRadarr(onlyIds);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Movie Concierge listening on http://0.0.0.0:${PORT}`);
  rescheduleCron();
});
