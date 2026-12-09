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

    res.json({
      totalMovies: movies.length,
      withFile,
      readyCount,
      waitCount,
      watchedCount: watched.length,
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
  const { radarrId, imdbId, title, watched } = req.body || {};
  if (!radarrId) return res.status(400).json({ error: 'radarrId required' });
  db.setWatched(Number(radarrId), imdbId, title, Boolean(watched));
  res.json({ ok: true });
});

app.post('/api/watched/import-imdb', async (req, res) => {
  try {
    const text = String(req.body?.content || '');
    const ids = new Set((text.match(/tt\d{6,10}/g) || []).map((id) => id.toLowerCase()));
    if (ids.size === 0) {
      return res.status(400).json({ error: 'No IMDb IDs (tt...) found in uploaded text/CSV.' });
    }
    const s = db.getSettings();
    const movies = await radarr.getMovies(s.radarr_url, s.radarr_api_key, false);
    let matched = 0;
    for (const m of movies) {
      if (m.imdbId && ids.has(m.imdbId.toLowerCase())) {
        db.setWatched(m.id, m.imdbId, m.title, true);
        matched++;
      }
    }
    res.json({ ok: true, imdbIdsFound: ids.size, matchedInRadarr: matched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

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
