const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'concierge.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS verdicts (
    radarr_id INTEGER PRIMARY KEY,
    tmdb_id INTEGER,
    imdb_id TEXT,
    title TEXT NOT NULL,
    year INTEGER,
    studio TEXT,
    current_quality TEXT,
    digital_release TEXT,
    physical_release TEXT,
    in_cinemas TEXT,
    verdict TEXT NOT NULL,
    source TEXT NOT NULL,
    confidence TEXT DEFAULT 'medium',
    reason TEXT,
    expected_date TEXT,
    evidence_json TEXT DEFAULT '[]',
    manual_override INTEGER DEFAULT 0,
    synced_to_radarr INTEGER DEFAULT 0,
    radarr_tags_json TEXT DEFAULT '[]',
    file_name TEXT DEFAULT '',
    size_on_disk INTEGER DEFAULT 0,
    checked_at TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS watched_movies (
    radarr_id INTEGER PRIMARY KEY,
    imdb_id TEXT,
    title TEXT,
    watched_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS taste_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    radarr_id INTEGER,
    tmdb_id INTEGER,
    imdb_id TEXT,
    title TEXT NOT NULL,
    year INTEGER,
    genres TEXT DEFAULT '',
    directors TEXT DEFAULT '',
    user_rating INTEGER,
    watched_at TEXT NOT NULL,
    source TEXT DEFAULT 'app'
  );

  CREATE TABLE IF NOT EXISTS scan_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    trigger_type TEXT NOT NULL,
    provider TEXT,
    model TEXT,
    total_evaluated INTEGER DEFAULT 0,
    deterministic_count INTEGER DEFAULT 0,
    cached_count INTEGER DEFAULT 0,
    llm_count INTEGER DEFAULT 0,
    ready_count INTEGER DEFAULT 0,
    wait_count INTEGER DEFAULT 0,
    synced_count INTEGER DEFAULT 0,
    status TEXT NOT NULL,
    summary TEXT
  );
`);

const verdictCols = new Set(db.prepare('PRAGMA table_info(verdicts)').all().map((c) => c.name));
if (!verdictCols.has('file_name')) {
  db.exec("ALTER TABLE verdicts ADD COLUMN file_name TEXT DEFAULT ''");
}
if (!verdictCols.has('size_on_disk')) {
  db.exec('ALTER TABLE verdicts ADD COLUMN size_on_disk INTEGER DEFAULT 0');
}

const DEFAULTS = {
  radarr_url: process.env.RADARR_URL || 'http://localhost:7878',
  radarr_api_key: process.env.RADARR_API_KEY || '',
  radarr_root_folder: '',
  radarr_quality_profile_id: '',
  radarr_search_on_add: 'true',
  radarr_monitored_on_add: 'true',
  llm_provider: process.env.LLM_PROVIDER || 'ollama',
  ollama_url: process.env.OLLAMA_URL || 'http://localhost:11434',
  ollama_model: process.env.OLLAMA_MODEL || 'mistral:latest',
  gemini_api_key: process.env.GEMINI_API_KEY || '',
  gemini_model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  gemini_search_grounding: 'true',
  tag_ready: 'ready-physical',
  tag_wait: 'wait-for-disk',
  tag_check: 'check-physical',
  lookback_months: '9',
  giveup_months: '6',
  cache_ttl_days: '7',
  schedule_mode: 'weekly', // 'off' | 'daily' | 'weekly'
  schedule_hour: '3',
  schedule_day: '0', // 0 = Sunday
  auto_sync_radarr: 'false',
  disc_quality_regex: 'bluray|remux|br-disk|bdmv'
};

function initDefaults() {
  const insert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULTS)) {
    insert.run(k, String(v));
  }
  // One-time backfill from legacy watched_movies into taste_history
  const legacyRows = db.prepare('SELECT radarr_id, imdb_id, title, watched_at FROM watched_movies').all();
  for (const r of legacyRows) {
    const exists = db
      .prepare('SELECT id FROM taste_history WHERE radarr_id = ? OR (imdb_id IS NOT NULL AND imdb_id = ?)')
      .get(r.radarr_id, r.imdb_id || null);
    if (!exists) {
      db.prepare(
        'INSERT INTO taste_history (radarr_id, imdb_id, title, watched_at, source) VALUES (?, ?, ?, ?, ?)'
      ).run(r.radarr_id, r.imdb_id || null, r.title || 'Unknown', r.watched_at, 'app');
    }
  }
}

initDefaults();

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULTS };
  for (const r of rows) {
    out[r.key] = r.value;
  }
  return out;
}

function getSafeSettings() {
  const s = getSettings();
  return {
    ...s,
    radarr_api_key_set: Boolean(s.radarr_api_key),
    radarr_api_key: s.radarr_api_key ? '••••' + s.radarr_api_key.slice(-4) : '',
    gemini_api_key_set: Boolean(s.gemini_api_key),
    gemini_api_key: s.gemini_api_key ? '••••' + s.gemini_api_key.slice(-4) : ''
  };
}

function updateSettings(updates) {
  const upsert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  for (const [k, v] of Object.entries(updates)) {
    if (!(k in DEFAULTS)) continue;
    if ((k === 'radarr_api_key' || k === 'gemini_api_key') && typeof v === 'string' && v.startsWith('••••')) {
      continue; // keep existing secret if masked placeholder was submitted back
    }
    upsert.run(k, v === null || v === undefined ? '' : String(v));
  }
  return getSettings();
}

function getAllVerdicts() {
  const rows = db.prepare('SELECT * FROM verdicts ORDER BY digital_release DESC, in_cinemas DESC, title ASC').all();
  return rows.map(parseVerdictRow);
}

function getVerdict(radarrId) {
  const row = db.prepare('SELECT * FROM verdicts WHERE radarr_id = ?').get(radarrId);
  return row ? parseVerdictRow(row) : null;
}

function parseVerdictRow(row) {
  const sizeBytes = Number(row.size_on_disk || 0);
  return {
    ...row,
    file_name: row.file_name || '',
    size_on_disk: sizeBytes,
    size_gb: sizeBytes > 0 ? Number((sizeBytes / (1024 ** 3)).toFixed(1)) : 0,
    evidence: safeJsonParse(row.evidence_json, []),
    radarr_tags: safeJsonParse(row.radarr_tags_json, []),
    manual_override: Boolean(row.manual_override),
    synced_to_radarr: Boolean(row.synced_to_radarr)
  };
}

function upsertVerdict(v) {
  const stmt = db.prepare(`
    INSERT INTO verdicts (
      radarr_id, tmdb_id, imdb_id, title, year, studio, current_quality,
      digital_release, physical_release, in_cinemas,
      verdict, source, confidence, reason, expected_date,
      evidence_json, manual_override, synced_to_radarr, radarr_tags_json,
      file_name, size_on_disk,
      checked_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?
    )
    ON CONFLICT(radarr_id) DO UPDATE SET
      tmdb_id = excluded.tmdb_id,
      imdb_id = excluded.imdb_id,
      title = excluded.title,
      year = excluded.year,
      studio = excluded.studio,
      current_quality = excluded.current_quality,
      digital_release = excluded.digital_release,
      physical_release = excluded.physical_release,
      in_cinemas = excluded.in_cinemas,
      verdict = excluded.verdict,
      source = excluded.source,
      confidence = excluded.confidence,
      reason = excluded.reason,
      expected_date = excluded.expected_date,
      evidence_json = excluded.evidence_json,
      manual_override = excluded.manual_override,
      synced_to_radarr = excluded.synced_to_radarr,
      radarr_tags_json = excluded.radarr_tags_json,
      file_name = excluded.file_name,
      size_on_disk = excluded.size_on_disk,
      checked_at = excluded.checked_at,
      updated_at = excluded.updated_at
  `);
  const now = new Date().toISOString();
  stmt.run(
    v.radarr_id,
    v.tmdb_id || null,
    v.imdb_id || null,
    v.title,
    v.year || null,
    v.studio || null,
    v.current_quality || null,
    v.digital_release || null,
    v.physical_release || null,
    v.in_cinemas || null,
    v.verdict,
    v.source,
    v.confidence || 'medium',
    v.reason || '',
    v.expected_date || null,
    JSON.stringify(v.evidence || []),
    v.manual_override ? 1 : 0,
    v.synced_to_radarr ? 1 : 0,
    JSON.stringify(v.radarr_tags || []),
    v.file_name || '',
    Number(v.size_on_disk || 0),
    v.checked_at || now,
    now
  );
  return getVerdict(v.radarr_id);
}

function markVerdictSynced(radarrId, synced, radarrTags) {
  const stmt = db.prepare(
    'UPDATE verdicts SET synced_to_radarr = ?, radarr_tags_json = ?, updated_at = ? WHERE radarr_id = ?'
  );
  stmt.run(synced ? 1 : 0, JSON.stringify(radarrTags || []), new Date().toISOString(), radarrId);
}

function getWatchedIds() {
  const rows = db.prepare('SELECT radarr_id, imdb_id, title, watched_at FROM watched_movies').all();
  return rows;
}

function setWatched(radarrId, imdbId, title, watched, extra = {}) {
  if (watched) {
    const now = new Date().toISOString();
    db.prepare(
      'INSERT OR REPLACE INTO watched_movies (radarr_id, imdb_id, title, watched_at) VALUES (?, ?, ?, ?)'
    ).run(radarrId, imdbId || null, title || null, now);
    upsertTasteEntry({
      radarr_id: radarrId,
      tmdb_id: extra.tmdbId || null,
      imdb_id: imdbId || null,
      title: title || 'Unknown',
      year: extra.year || null,
      genres: extra.genres || '',
      directors: extra.directors || '',
      user_rating: extra.userRating ?? null,
      source: extra.source || 'app'
    });
  } else {
    db.prepare('DELETE FROM watched_movies WHERE radarr_id = ?').run(radarrId);
    db.prepare('DELETE FROM taste_history WHERE radarr_id = ?').run(radarrId);
  }
}

function getTasteHistory() {
  return db
    .prepare(
      'SELECT * FROM taste_history ORDER BY CASE WHEN user_rating IS NOT NULL THEN 0 ELSE 1 END, user_rating DESC, watched_at DESC'
    )
    .all();
}

function upsertTasteEntry(entry) {
  const radarrId = entry.radarr_id ? Number(entry.radarr_id) : null;
  const tmdbId = entry.tmdb_id ? Number(entry.tmdb_id) : null;
  const imdbId = entry.imdb_id ? String(entry.imdb_id).trim().toLowerCase() : null;
  const title = String(entry.title || 'Unknown').trim();
  const year = entry.year ? Number(entry.year) : null;
  const genres = Array.isArray(entry.genres) ? entry.genres.join(', ') : String(entry.genres || '');
  const directors = Array.isArray(entry.directors) ? entry.directors.join(', ') : String(entry.directors || '');
  const rawRating = entry.user_rating !== undefined && entry.user_rating !== null && entry.user_rating !== ''
    ? Math.min(Math.max(Math.round(Number(entry.user_rating)), 1), 10)
    : null;
  const userRating = Number.isNaN(rawRating) ? null : rawRating;
  const watchedAt = entry.watched_at || new Date().toISOString();
  const source = entry.source || 'app';

  let existing = null;
  if (imdbId) {
    existing = db.prepare('SELECT * FROM taste_history WHERE LOWER(imdb_id) = ?').get(imdbId);
  }
  if (!existing && tmdbId) {
    existing = db.prepare('SELECT * FROM taste_history WHERE tmdb_id = ?').get(tmdbId);
  }
  if (!existing && radarrId) {
    existing = db.prepare('SELECT * FROM taste_history WHERE radarr_id = ?').get(radarrId);
  }
  if (!existing && title) {
    existing = year
      ? db.prepare('SELECT * FROM taste_history WHERE LOWER(title) = LOWER(?) AND year = ?').get(title, year)
      : db.prepare('SELECT * FROM taste_history WHERE LOWER(title) = LOWER(?)').get(title);
  }

  let rowId;
  if (existing) {
    const keepExistingRating = !entry.explicit_rating && userRating === null;
    db.prepare(`
      UPDATE taste_history SET
        radarr_id = COALESCE(?, radarr_id),
        tmdb_id = COALESCE(?, tmdb_id),
        imdb_id = COALESCE(?, imdb_id),
        title = ?,
        year = COALESCE(?, year),
        genres = CASE WHEN ? != '' THEN ? ELSE genres END,
        directors = CASE WHEN ? != '' THEN ? ELSE directors END,
        user_rating = CASE WHEN ? = 1 THEN user_rating ELSE ? END,
        watched_at = ?,
        source = ?
      WHERE id = ?
    `).run(
      radarrId,
      tmdbId,
      imdbId,
      title || existing.title,
      year,
      genres,
      genres,
      directors,
      directors,
      keepExistingRating ? 1 : 0,
      userRating,
      watchedAt,
      source,
      existing.id
    );
    rowId = existing.id;
  } else {
    const res = db
      .prepare(`
        INSERT INTO taste_history (
          radarr_id, tmdb_id, imdb_id, title, year, genres, directors, user_rating, watched_at, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(radarrId, tmdbId, imdbId, title, year, genres, directors, userRating, watchedAt, source);
    rowId = Number(res.lastInsertRowid);
  }

  if (radarrId) {
    db.prepare(
      'INSERT OR REPLACE INTO watched_movies (radarr_id, imdb_id, title, watched_at) VALUES (?, ?, ?, ?)'
    ).run(radarrId, imdbId, title, watchedAt);
  }

  return db.prepare('SELECT * FROM taste_history WHERE id = ?').get(rowId);
}

function updateTasteRating(id, rating) {
  const val = rating !== null && rating !== undefined && rating !== ''
    ? Math.min(Math.max(Math.round(Number(rating)), 1), 10)
    : null;
  db.prepare('UPDATE taste_history SET user_rating = ? WHERE id = ?').run(Number.isNaN(val) ? null : val, Number(id));
  return db.prepare('SELECT * FROM taste_history WHERE id = ?').get(Number(id));
}

function deleteTasteEntry(id) {
  const row = db.prepare('SELECT * FROM taste_history WHERE id = ?').get(Number(id));
  if (row) {
    db.prepare('DELETE FROM taste_history WHERE id = ?').run(Number(id));
    if (row.radarr_id) {
      db.prepare('DELETE FROM watched_movies WHERE radarr_id = ?').run(row.radarr_id);
    }
  }
  return Boolean(row);
}

function createScanRun(triggerType, provider, model) {
  const res = db.prepare(
    'INSERT INTO scan_runs (started_at, trigger_type, provider, model, status) VALUES (?, ?, ?, ?, ?)'
  ).run(new Date().toISOString(), triggerType, provider, model, 'running');
  return Number(res.lastInsertRowid);
}

function finishScanRun(id, stats) {
  db.prepare(`
    UPDATE scan_runs SET
      finished_at = ?,
      total_evaluated = ?,
      deterministic_count = ?,
      cached_count = ?,
      llm_count = ?,
      ready_count = ?,
      wait_count = ?,
      synced_count = ?,
      status = ?,
      summary = ?
    WHERE id = ?
  `).run(
    new Date().toISOString(),
    stats.total_evaluated || 0,
    stats.deterministic_count || 0,
    stats.cached_count || 0,
    stats.llm_count || 0,
    stats.ready_count || 0,
    stats.wait_count || 0,
    stats.synced_count || 0,
    stats.status || 'completed',
    stats.summary || '',
    id
  );
}

function getRecentScanRuns(limit = 15) {
  return db.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT ?').all(limit);
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

module.exports = {
  db,
  DB_PATH,
  getSettings,
  getSafeSettings,
  updateSettings,
  getAllVerdicts,
  getVerdict,
  upsertVerdict,
  markVerdictSynced,
  getWatchedIds,
  setWatched,
  getTasteHistory,
  upsertTasteEntry,
  updateTasteRating,
  deleteTasteEntry,
  createScanRun,
  finishScanRun,
  getRecentScanRuns
};
