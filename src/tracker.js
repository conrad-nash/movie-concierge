const db = require('./db');
const radarr = require('./radarr');
const websearch = require('./websearch');
const llm = require('./llm');

const scanState = {
  running: false,
  runId: null,
  startedAt: null,
  total: 0,
  processed: 0,
  currentTitle: '',
  phase: 'idle',
  lastError: null
};

function getScanStatus() {
  return { ...scanState };
}

function parseDateMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function shortDate(iso) {
  return iso ? String(iso).slice(0, 10) : null;
}

function hasTag(movie, label) {
  const target = String(label || '').toLowerCase();
  return (movie.tags || []).some((t) => String(t).toLowerCase() === target);
}

function isSyncedWithRadarr(movie, verdict, settings) {
  const readyLabel = (settings.tag_ready || 'ready-physical').toLowerCase();
  const waitLabel = (settings.tag_wait || 'wait-for-disk').toLowerCase();
  const checkLabel = (settings.tag_check || 'check-physical').toLowerCase();
  if (verdict === 'ready-physical' || verdict === readyLabel) {
    return hasTag(movie, readyLabel) && !hasTag(movie, waitLabel) && !hasTag(movie, checkLabel);
  }
  if (verdict === 'wait-for-disk' || verdict === waitLabel) {
    return hasTag(movie, waitLabel) && !hasTag(movie, readyLabel) && !hasTag(movie, checkLabel);
  }
  return false;
}

function isDiscQuality(quality, regexStr) {
  if (!quality) return false;
  try {
    const re = new RegExp(regexStr || 'bluray|remux|br-disk|bdmv', 'i');
    return re.test(quality);
  } catch {
    return /bluray|remux|br-disk|bdmv/i.test(quality);
  }
}

function selectTrackedMovies(movies, settings) {
  const now = Date.now();
  const lookbackMonths = Number(settings.lookback_months || 9);
  const lookbackMs = lookbackMonths * 30.44 * 86400 * 1000;
  const futureLeewayMs = 30 * 86400 * 1000;
  const waitLabel = settings.tag_wait || 'wait-for-disk';
  const checkLabel = settings.tag_check || 'check-physical';

  return movies.filter((m) => {
    if (!m.hasFile) return false;
    if (hasTag(m, waitLabel) || hasTag(m, checkLabel)) return true;
    const rel = parseDateMs(m.digitalRelease) || parseDateMs(m.physicalRelease) || parseDateMs(m.inCinemas);
    if (!rel) return false;
    return rel >= now - lookbackMs && rel <= now + futureLeewayMs;
  });
}

async function evaluateWithLLM(movie, settings) {
  const today = new Date().toISOString().slice(0, 10);
  const provider = (settings.llm_provider || 'ollama').toLowerCase();
  const useGeminiGrounding =
    provider === 'gemini' && String(settings.gemini_search_grounding || 'true') === 'true';

  // Always gather free public RSS + Wikipedia evidence so local Ollama has rich up-to-date facts
  // (and Gemini gets a head start too)
  const searchData = await websearch.searchPhysicalRelease(movie);

  const evidenceLines = [];
  if (searchData.wikipedia) {
    evidenceLines.push(`[Wikipedia: ${searchData.wikipedia.title}]\n${searchData.wikipedia.snippet}`);
  }
  for (const item of searchData.news) {
    evidenceLines.push(
      `- (${item.published || 'recent'} | ${item.source}) ${item.title}${item.snippet ? ` — ${item.snippet}` : ''}`
    );
  }

  const systemPrompt = `You are a physical media (4K UHD / Blu-ray) release researcher for a home theater enthusiast.
Today's date is ${today}.
Decide whether the user should WAIT for an upcoming physical disc release ("wait-for-disk") or watch their current digital/streaming copy now ("ready-physical").

Rules:
1. Choose "wait-for-disk" if ANY of these apply:
   - A 4K UHD or Blu-ray release is announced, pre-orderable, listed on Blu-ray.com, or reported as upcoming.
   - Public news, interviews, or rumors indicate the director, studio, or a boutique label (Criterion, Arrow, Shout, A24, Second Sight, etc.) plans or expects a physical disc release — even without a firm date yet (example: Guillermo del Toro saying in interviews he expects a 4K disc release for a streaming film).
   - It is a recent major-studio / theatrical film released digitally less than 3 months ago where a standard Blu-ray/4K disc release is normally expected and nothing confirms streaming-only.
2. Choose "ready-physical" if:
   - It is a streaming-exclusive original (Netflix, Amazon Prime, Apple TV+, Disney+, Hulu, Paramount+, Peacock), stand-up special, or TV movie AND there is NO credible news, interview, or boutique-label rumor expecting a physical disc.
   - Reliable sources indicate no physical disc is planned.
   - The current copy is already the best quality expected to exist.

Return ONLY valid JSON with this exact schema:
{
  "verdict": "wait-for-disk" or "ready-physical",
  "confidence": "high" or "medium" or "low",
  "expected_date": "YYYY-MM-DD" or "Q2 2027" or null,
  "reason": "1-2 concise sentences explaining why, citing studio/distributor/interview/news evidence."
}`;

  const userPrompt = `Movie metadata from Radarr:
- Title: ${movie.title} (${movie.year || 'unknown year'})
- Studio/Distributor: ${movie.studio || 'Unknown'}
- Genres: ${(movie.genres || []).join(', ') || 'Unknown'}
- Current file quality: ${movie.quality || 'Unknown'}
- In cinemas: ${shortDate(movie.inCinemas) || 'None / Unknown'}
- Digital release: ${shortDate(movie.digitalRelease) || 'None / Unknown'}
- Radarr physical release date: ${shortDate(movie.physicalRelease) || 'None listed'}
- Synopsis: ${(movie.overview || '').slice(0, 300)}

Public internet evidence gathered today (${today}):
${evidenceLines.length > 0 ? evidenceLines.join('\n') : '(No specific physical release articles found in RSS/Wikipedia search.)'}

Provide your JSON verdict.`;

  const res = await llm.callLLM({
    settings,
    systemPrompt,
    userPrompt,
    useGeminiSearchGrounding: useGeminiGrounding,
    expectJson: true
  });

  const parsed = res.parsed || {};
  const rawVerdict = String(parsed.verdict || '').toLowerCase();
  const verdict = rawVerdict.includes('wait') ? 'wait-for-disk' : 'ready-physical';
  const confidence = ['high', 'medium', 'low'].includes(String(parsed.confidence || '').toLowerCase())
    ? String(parsed.confidence).toLowerCase()
    : 'medium';

  const evidence = [];
  if (searchData.wikipedia) {
    evidence.push({
      title: searchData.wikipedia.title,
      url: searchData.wikipedia.url,
      source: 'Wikipedia',
      published: ''
    });
  }
  for (const item of searchData.news.slice(0, 6)) {
    evidence.push({
      title: item.title,
      url: item.url,
      source: item.source,
      published: item.published
    });
  }
  for (const g of res.groundingUrls || []) {
    if (!evidence.some((e) => e.url === g.url)) {
      evidence.push(g);
    }
  }

  return {
    verdict,
    source: res.provider,
    confidence,
    reason: String(parsed.reason || 'Evaluated using public internet sources.').slice(0, 500),
    expected_date: parsed.expected_date ? String(parsed.expected_date).slice(0, 40) : null,
    evidence
  };
}

async function evaluateMovie(movie, settings, { force = false, forceWeb = false } = {}) {
  const now = Date.now();
  const existing = db.getVerdict(movie.id);
  const giveupMonths = Number(settings.giveup_months || 6);
  const giveupMs = giveupMonths * 30.44 * 86400 * 1000;
  const cacheTtlMs = Number(settings.cache_ttl_days || 7) * 86400 * 1000;
  const readyLabel = settings.tag_ready || 'ready-physical';
  const waitLabel = settings.tag_wait || 'wait-for-disk';
  const checkLabel = settings.tag_check || 'check-physical';

  const baseRecord = {
    radarr_id: movie.id,
    tmdb_id: movie.tmdbId,
    imdb_id: movie.imdbId,
    title: movie.title,
    year: movie.year,
    studio: movie.studio,
    current_quality: movie.quality,
    file_name: movie.fileName || '',
    size_on_disk: movie.sizeOnDisk || 0,
    digital_release: shortDate(movie.digitalRelease),
    physical_release: shortDate(movie.physicalRelease),
    in_cinemas: shortDate(movie.inCinemas),
    radarr_tags: movie.tags || []
  };

  // 1. Respect manual override unless explicitly forced on single-movie check
  if (existing && existing.manual_override && !force) {
    const synced = isSyncedWithRadarr(movie, existing.verdict, settings);
    const saved = db.upsertVerdict({
      ...baseRecord,
      verdict: existing.verdict,
      source: 'manual',
      confidence: 'high',
      reason: existing.reason,
      expected_date: existing.expected_date,
      evidence: existing.evidence,
      manual_override: true,
      synced_to_radarr: synced,
      checked_at: existing.checked_at
    });
    return { record: saved, bucket: 'cached' };
  }

  // 2. Deterministic: Already have disc quality (BR-DISK / Bluray / Remux)
  if (isDiscQuality(movie.quality, settings.disc_quality_regex)) {
    const verdict = 'ready-physical';
    const saved = db.upsertVerdict({
      ...baseRecord,
      verdict,
      source: 'deterministic',
      confidence: 'high',
      reason: `Already have disc-grade quality (${movie.quality}).`,
      expected_date: null,
      evidence: [],
      manual_override: false,
      synced_to_radarr: isSyncedWithRadarr(movie, verdict, settings)
    });
    return { record: saved, bucket: 'deterministic' };
  }

  // 3. Deterministic: Past the 6-month give-up cutoff since digital (or cinema) release
  // (Bypassed if user explicitly requested a forced fresh web check)
  const refReleaseMs =
    parseDateMs(movie.digitalRelease) || parseDateMs(movie.inCinemas) || parseDateMs(movie.physicalRelease);
  if (!forceWeb && refReleaseMs && now - refReleaseMs > giveupMs) {
    const monthsAgo = ((now - refReleaseMs) / (30.44 * 86400 * 1000)).toFixed(1);
    const verdict = 'ready-physical';
    const saved = db.upsertVerdict({
      ...baseRecord,
      verdict,
      source: 'deterministic',
      confidence: 'high',
      reason: `Released ${monthsAgo} months ago (past your ${giveupMonths}-month cutoff) — giving up on waiting for disc.`,
      expected_date: null,
      evidence: [],
      manual_override: false,
      synced_to_radarr: isSyncedWithRadarr(movie, verdict, settings)
    });
    return { record: saved, bucket: 'deterministic' };
  }

  // 4. Deterministic: Radarr already knows a future physical disc release date
  const physMs = parseDateMs(movie.physicalRelease);
  if (physMs && physMs > now) {
    const verdict = 'wait-for-disk';
    const saved = db.upsertVerdict({
      ...baseRecord,
      verdict,
      source: 'deterministic',
      confidence: 'high',
      reason: `Radarr lists an upcoming physical disc release on ${shortDate(movie.physicalRelease)}.`,
      expected_date: shortDate(movie.physicalRelease),
      evidence: [],
      manual_override: false,
      synced_to_radarr: isSyncedWithRadarr(movie, verdict, settings)
    });
    return { record: saved, bucket: 'deterministic' };
  }

  // 5. Deterministic: Already tagged ready-physical in Radarr (and not flagged wait/check), unless forced
  if (
    !force &&
    !existing &&
    hasTag(movie, readyLabel) &&
    !hasTag(movie, waitLabel) &&
    !hasTag(movie, checkLabel)
  ) {
    const verdict = 'ready-physical';
    const saved = db.upsertVerdict({
      ...baseRecord,
      verdict,
      source: 'deterministic',
      confidence: 'high',
      reason: `Already tagged "${readyLabel}" in Radarr (click Re-check to research online anyway).`,
      expected_date: null,
      evidence: [],
      manual_override: false,
      synced_to_radarr: true
    });
    return { record: saved, bucket: 'deterministic' };
  }

  // 6. Cache hit: Recent LLM verdict within TTL
  if (!force && existing && existing.checked_at && existing.source !== 'deterministic') {
    const checkedMs = parseDateMs(existing.checked_at);
    if (checkedMs && now - checkedMs < cacheTtlMs) {
      const saved = db.upsertVerdict({
        ...baseRecord,
        verdict: existing.verdict,
        source: existing.source,
        confidence: existing.confidence,
        reason: existing.reason,
        expected_date: existing.expected_date,
        evidence: existing.evidence,
        manual_override: false,
        synced_to_radarr: isSyncedWithRadarr(movie, existing.verdict, settings),
        checked_at: existing.checked_at
      });
      return { record: saved, bucket: 'cached' };
    }
  }

  // 7. Public internet research + LLM reasoning (only for the ~10-15 ambiguous recent titles!)
  const llmResult = await evaluateWithLLM(movie, settings);
  const saved = db.upsertVerdict({
    ...baseRecord,
    verdict: llmResult.verdict,
    source: llmResult.source,
    confidence: llmResult.confidence,
    reason: llmResult.reason,
    expected_date: llmResult.expected_date,
    evidence: llmResult.evidence,
    manual_override: false,
    synced_to_radarr: isSyncedWithRadarr(movie, llmResult.verdict, settings)
  });
  return { record: saved, bucket: 'llm' };
}

async function runScan({ triggerType = 'manual', force = false, applyTags = null } = {}) {
  if (scanState.running) {
    throw new Error('A disc release scan is already running.');
  }
  const settings = db.getSettings();
  const provider = settings.llm_provider || 'ollama';
  const model = provider === 'gemini' ? settings.gemini_model : settings.ollama_model;
  const shouldSync = applyTags !== null ? Boolean(applyTags) : String(settings.auto_sync_radarr) === 'true';

  const runId = db.createScanRun(triggerType, provider, model);
  scanState.running = true;
  scanState.runId = runId;
  scanState.startedAt = new Date().toISOString();
  scanState.total = 0;
  scanState.processed = 0;
  scanState.currentTitle = 'Fetching movies from Radarr...';
  scanState.phase = 'fetching';
  scanState.lastError = null;

  const stats = {
    total_evaluated: 0,
    deterministic_count: 0,
    cached_count: 0,
    llm_count: 0,
    ready_count: 0,
    wait_count: 0,
    synced_count: 0,
    status: 'completed',
    summary: ''
  };

  try {
    const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, true);
    const tracked = selectTrackedMovies(movies, settings);
    scanState.total = tracked.length;
    scanState.phase = 'evaluating';

    const results = [];
    const errors = [];

    for (const movie of tracked) {
      scanState.currentTitle = `${movie.title} (${movie.year || ''})`;
      try {
        const { record, bucket } = await evaluateMovie(movie, settings, { force });
        results.push(record);
        stats.total_evaluated++;
        if (bucket === 'deterministic') stats.deterministic_count++;
        else if (bucket === 'cached') stats.cached_count++;
        else if (bucket === 'llm') stats.llm_count++;

        if (record.verdict === 'ready-physical') stats.ready_count++;
        else stats.wait_count++;

        // Gentle spacing between external web searches
        if (bucket === 'llm') {
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch (err) {
        errors.push(`${movie.title}: ${err.message}`);
      }
      scanState.processed++;
    }

    if (shouldSync) {
      scanState.phase = 'syncing';
      scanState.currentTitle = 'Syncing tags to Radarr...';
      const pending = results.filter((r) => !r.synced_to_radarr);
      if (pending.length > 0) {
        const syncRes = await radarr.syncVerdictTags(settings.radarr_url, settings.radarr_api_key, pending, settings);
        stats.synced_count = syncRes.totalSynced;
        for (const item of pending) {
          const targetTag = item.verdict === 'wait-for-disk' ? settings.tag_wait : settings.tag_ready;
          db.markVerdictSynced(item.radarr_id, true, [targetTag]);
        }
      }
    }

    stats.summary =
      `Checked ${stats.total_evaluated} movies (${stats.deterministic_count} free rules, ` +
      `${stats.cached_count} cached, ${stats.llm_count} web+LLM). ` +
      `Ready: ${stats.ready_count}, Wait: ${stats.wait_count}` +
      (shouldSync ? `, Synced: ${stats.synced_count}` : ' (dry-run, not synced yet)') +
      (errors.length > 0 ? `. Errors (${errors.length}): ${errors.slice(0, 3).join('; ')}` : '.');

    db.finishScanRun(runId, stats);
    return { runId, stats, errors };
  } catch (err) {
    stats.status = 'failed';
    stats.summary = err.message;
    scanState.lastError = err.message;
    db.finishScanRun(runId, stats);
    throw err;
  } finally {
    scanState.running = false;
    scanState.phase = 'idle';
    scanState.currentTitle = '';
  }
}

async function checkSingleMovie(radarrId, { forceWeb = false, applyTags = false } = {}) {
  const settings = db.getSettings();
  const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, true);
  const movie = movies.find((m) => m.id === Number(radarrId));
  if (!movie) throw new Error(`Movie ID ${radarrId} not found in Radarr.`);
  let { record } = await evaluateMovie(movie, settings, { force: true, forceWeb: Boolean(forceWeb) });
  if (applyTags && !record.synced_to_radarr) {
    await radarr.syncVerdictTags(settings.radarr_url, settings.radarr_api_key, [record], settings);
    const targetTag = record.verdict === 'wait-for-disk' ? settings.tag_wait : settings.tag_ready;
    db.markVerdictSynced(record.radarr_id, true, [targetTag]);
    record = db.getVerdict(record.radarr_id);
  }
  return record;
}

async function runSelectedScan({ radarrIds = [], applyTags = false, forceWeb = false } = {}) {
  if (scanState.running) {
    throw new Error('A disc release scan is already running.');
  }
  const uniqueIds = Array.from(new Set(radarrIds.map(Number).filter(Boolean)));
  if (uniqueIds.length === 0) {
    throw new Error('No movies selected for rescan.');
  }

  const settings = db.getSettings();
  const provider = settings.llm_provider || 'ollama';
  const model = provider === 'gemini' ? settings.gemini_model : settings.ollama_model;
  const shouldSync = Boolean(applyTags);

  const runId = db.createScanRun('selected', provider, model);
  scanState.running = true;
  scanState.runId = runId;
  scanState.startedAt = new Date().toISOString();
  scanState.total = uniqueIds.length;
  scanState.processed = 0;
  scanState.currentTitle = 'Fetching selected movies from Radarr...';
  scanState.phase = 'fetching';
  scanState.lastError = null;

  const stats = {
    total_evaluated: 0,
    deterministic_count: 0,
    cached_count: 0,
    llm_count: 0,
    ready_count: 0,
    wait_count: 0,
    synced_count: 0,
    status: 'completed',
    summary: ''
  };

  try {
    const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, true);
    const movieMap = new Map(movies.map((m) => [m.id, m]));
    const selected = uniqueIds.map((id) => movieMap.get(id)).filter(Boolean);
    scanState.total = selected.length;
    scanState.phase = 'evaluating';

    const results = [];
    const errors = [];

    for (const movie of selected) {
      scanState.currentTitle = `${movie.title} (${movie.year || ''})`;
      try {
        const { record, bucket } = await evaluateMovie(movie, settings, {
          force: true,
          forceWeb: Boolean(forceWeb)
        });
        results.push(record);
        stats.total_evaluated++;
        if (bucket === 'deterministic') stats.deterministic_count++;
        else if (bucket === 'cached') stats.cached_count++;
        else if (bucket === 'llm') stats.llm_count++;

        if (record.verdict === 'ready-physical') stats.ready_count++;
        else stats.wait_count++;

        if (bucket === 'llm') {
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch (err) {
        errors.push(`${movie.title}: ${err.message}`);
      }
      scanState.processed++;
    }

    if (shouldSync && results.length > 0) {
      scanState.phase = 'syncing';
      scanState.currentTitle = 'Syncing selected tags to Radarr...';
      const pending = results.filter((r) => !r.synced_to_radarr);
      if (pending.length > 0) {
        const syncRes = await radarr.syncVerdictTags(settings.radarr_url, settings.radarr_api_key, pending, settings);
        stats.synced_count = syncRes.totalSynced;
        for (const item of pending) {
          const targetTag = item.verdict === 'wait-for-disk' ? settings.tag_wait : settings.tag_ready;
          db.markVerdictSynced(item.radarr_id, true, [targetTag]);
        }
      }
    }

    stats.summary =
      `Rescanned ${stats.total_evaluated} selected movie${stats.total_evaluated === 1 ? '' : 's'} ` +
      `(${stats.deterministic_count} rules, ${stats.llm_count} web+LLM). ` +
      `Ready: ${stats.ready_count}, Wait: ${stats.wait_count}` +
      (shouldSync ? `, Synced: ${stats.synced_count}` : ' (not synced yet)') +
      (errors.length > 0 ? `. Errors (${errors.length}): ${errors.slice(0, 3).join('; ')}` : '.');

    db.finishScanRun(runId, stats);
    return { runId, stats, errors };
  } catch (err) {
    stats.status = 'failed';
    stats.summary = err.message;
    scanState.lastError = err.message;
    db.finishScanRun(runId, stats);
    throw err;
  } finally {
    scanState.running = false;
    scanState.phase = 'idle';
    scanState.currentTitle = '';
  }
}

async function searchMovies(query) {
  const q = String(query || '').trim().toLowerCase();
  const settings = db.getSettings();
  const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, false);
  const verdicts = db.getAllVerdicts();
  const verdictMap = new Map(verdicts.map((v) => [v.radarr_id, v]));

  const readyLabel = (settings.tag_ready || 'ready-physical').toLowerCase();
  const waitLabel = (settings.tag_wait || 'wait-for-disk').toLowerCase();

  const matches = [];
  for (const m of movies) {
    if (!m.hasFile) continue;
    const v = verdictMap.get(m.id) || null;
    if (q) {
      const hay = [
        m.title,
        m.originalTitle,
        m.year,
        m.studio,
        m.quality,
        m.fileName,
        m.imdbId,
        ...(m.tags || []),
        v?.verdict,
        v?.reason
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }

    if (v) {
      matches.push({
        ...v,
        title_slug: m.titleSlug || (m.tmdbId ? String(m.tmdbId) : null),
        file_name: m.fileName || v.file_name || '',
        size_on_disk: m.sizeOnDisk || v.size_on_disk || 0,
        size_gb: m.sizeGB || v.size_gb || 0,
        tracked: true
      });
    } else {
      const tagsLower = (m.tags || []).map((t) => String(t).toLowerCase());
      const inferredState = tagsLower.includes(waitLabel)
        ? 'wait-for-disk'
        : tagsLower.includes(readyLabel)
          ? 'ready-physical'
          : 'untracked';
      matches.push({
        radarr_id: m.id,
        tmdb_id: m.tmdbId,
        title_slug: m.titleSlug || (m.tmdbId ? String(m.tmdbId) : null),
        imdb_id: m.imdbId,
        title: m.title,
        year: m.year,
        studio: m.studio || '',
        current_quality: m.quality || null,
        file_name: m.fileName || '',
        size_on_disk: m.sizeOnDisk || 0,
        size_gb: m.sizeGB || 0,
        digital_release: shortDate(m.digitalRelease),
        physical_release: shortDate(m.physicalRelease),
        in_cinemas: shortDate(m.inCinemas),
        verdict: inferredState,
        source: 'radarr-only',
        confidence: null,
        reason:
          inferredState === 'untracked'
            ? 'Not scanned by Disc Release Tracker yet — select and click Rescan to evaluate.'
            : `Not scanned yet (currently tagged "${inferredState}" in Radarr). Select and click Rescan to evaluate.`,
        expected_date: null,
        evidence: [],
        manual_override: false,
        synced_to_radarr: true,
        radarr_tags: m.tags || [],
        checked_at: null,
        tracked: false
      });
    }
  }

  // Sort exact/prefix title matches first, then tracked items, then newest year
  matches.sort((a, b) => {
    if (q) {
      const aTitle = String(a.title || '').toLowerCase();
      const bTitle = String(b.title || '').toLowerCase();
      const aStarts = aTitle.startsWith(q) ? 1 : 0;
      const bStarts = bTitle.startsWith(q) ? 1 : 0;
      if (aStarts !== bStarts) return bStarts - aStarts;
      const aInc = aTitle.includes(q) ? 1 : 0;
      const bInc = bTitle.includes(q) ? 1 : 0;
      if (aInc !== bInc) return bInc - aInc;
    }
    if (a.tracked !== b.tracked) return a.tracked ? -1 : 1;
    return (b.year || 0) - (a.year || 0) || String(a.title).localeCompare(String(b.title));
  });

  return {
    total: matches.length,
    items: matches.slice(0, 60)
  };
}

async function setManualOverride(radarrId, verdict, reason) {
  const settings = db.getSettings();
  const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, false);
  const movie = movies.find((m) => m.id === Number(radarrId));
  const existing = db.getVerdict(Number(radarrId));
  if (!movie && !existing) throw new Error(`Movie ID ${radarrId} not found.`);

  const normalized = verdict === 'wait-for-disk' ? 'wait-for-disk' : 'ready-physical';
  const saved = db.upsertVerdict({
    radarr_id: Number(radarrId),
    tmdb_id: movie?.tmdbId || existing?.tmdb_id || null,
    imdb_id: movie?.imdbId || existing?.imdb_id || null,
    title: movie?.title || existing?.title || 'Unknown',
    year: movie?.year || existing?.year || null,
    studio: movie?.studio || existing?.studio || '',
    current_quality: movie?.quality || existing?.current_quality || null,
    file_name: movie?.fileName || existing?.file_name || '',
    size_on_disk: movie?.sizeOnDisk || existing?.size_on_disk || 0,
    digital_release: shortDate(movie?.digitalRelease) || existing?.digital_release || null,
    physical_release: shortDate(movie?.physicalRelease) || existing?.physical_release || null,
    in_cinemas: shortDate(movie?.inCinemas) || existing?.in_cinemas || null,
    verdict: normalized,
    source: 'manual',
    confidence: 'high',
    reason: reason || `Manually set to ${normalized}.`,
    expected_date: existing?.expected_date || null,
    evidence: existing?.evidence || [],
    manual_override: true,
    synced_to_radarr: movie ? isSyncedWithRadarr(movie, normalized, settings) : false,
    radarr_tags: movie?.tags || existing?.radarr_tags || []
  });
  return saved;
}

async function syncPendingToRadarr(onlyIds = null) {
  const settings = db.getSettings();
  const verdicts = db.getAllVerdicts();
  const pending = verdicts.filter((v) => {
    if (onlyIds && !onlyIds.includes(v.radarr_id)) return false;
    return !v.synced_to_radarr || (onlyIds && onlyIds.includes(v.radarr_id));
  });
  if (pending.length === 0) {
    return { readyCount: 0, waitCount: 0, totalSynced: 0 };
  }
  const res = await radarr.syncVerdictTags(settings.radarr_url, settings.radarr_api_key, pending, settings);
  for (const item of pending) {
    const targetTag = item.verdict === 'wait-for-disk' ? settings.tag_wait : settings.tag_ready;
    db.markVerdictSynced(item.radarr_id, true, [targetTag]);
  }
  return res;
}

module.exports = {
  getScanStatus,
  runScan,
  runSelectedScan,
  searchMovies,
  checkSingleMovie,
  setManualOverride,
  syncPendingToRadarr
};
