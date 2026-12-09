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

function setWatched(radarrId, imdbId, title, watched) {
  if (watched) {
    db.prepare(
      'INSERT OR REPLACE INTO watched_movies (radarr_id, imdb_id, title, watched_at) VALUES (?, ?, ?, ?)'
    ).run(radarrId, imdbId || null, title || null, new Date().toISOString());
  } else {
    db.prepare('DELETE FROM watched_movies WHERE radarr_id = ?').run(radarrId);
  }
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
  createScanRun,
  finishScanRun,
  getRecentScanRuns
};
