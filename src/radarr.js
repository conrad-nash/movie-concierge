const cache = {
  movies: null,
  tags: null,
  fetchedAt: 0,
  ttlMs: 10 * 60 * 1000
};

function cleanUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

async function radarrFetch(baseUrl, apiKey, endpoint, options = {}) {
  const url = `${cleanUrl(baseUrl)}/api/v3${endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
  try {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Radarr HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      return await res.json();
    }
    return await res.text();
  } finally {
    clearTimeout(timeout);
  }
}

async function testConnection(baseUrl, apiKey) {
  return radarrFetch(baseUrl, apiKey, '/system/status', { timeoutMs: 8000 });
}

async function getTags(baseUrl, apiKey, force = false) {
  if (!force && cache.tags && Date.now() - cache.fetchedAt < cache.ttlMs) {
    return cache.tags;
  }
  const tags = await radarrFetch(baseUrl, apiKey, '/tag');
  cache.tags = tags;
  return tags;
}

async function ensureTag(baseUrl, apiKey, label) {
  const normalized = label.trim().toLowerCase();
  const tags = await getTags(baseUrl, apiKey, true);
  const existing = tags.find((t) => String(t.label).toLowerCase() === normalized);
  if (existing) return existing;
  const created = await radarrFetch(baseUrl, apiKey, '/tag', {
    method: 'POST',
    body: { label: normalized }
  });
  cache.tags = null;
  return created;
}

function normalizeMovie(m, tagMap) {
  const posterObj = (m.images || []).find((img) => img.coverType === 'poster');
  const fanartObj = (m.images || []).find((img) => img.coverType === 'fanart');
  const imdbRating = m.ratings?.imdb?.value || null;
  const imdbVotes = m.ratings?.imdb?.votes || 0;
  const tmdbRating = m.ratings?.tmdb?.value || null;
  const tmdbVotes = m.ratings?.tmdb?.votes || 0;
  const rtRating = m.ratings?.rottenTomatoes?.value || null;
  const metacritic = m.ratings?.metacritic?.value || null;
  const traktRating = m.ratings?.trakt?.value || null;
  const tagLabels = (m.tags || []).map((id) => tagMap[id] || String(id));
  const mf = m.movieFile || null;
  const mi = mf?.mediaInfo || null;
  const quality = mf?.quality?.quality?.name || null;
  const primaryAudio = Array.isArray(mi?.audioStreams) && mi.audioStreams.length > 0 ? mi.audioStreams[0] : null;
  const audioCodec = primaryAudio?.profile || mi?.audioCodec || '';
  const audioChannels = primaryAudio?.channels || mi?.audioChannels || null;
  const videoDynamicRange = mi?.videoDynamicRangeType || mi?.videoDynamicRange || '';
  const sizeOnDisk = m.sizeOnDisk || mf?.size || 0;
  const sizeGB = sizeOnDisk > 0 ? Number((sizeOnDisk / (1024 ** 3)).toFixed(1)) : 0;
  const fileName = mf?.relativePath || (mf?.path ? String(mf.path).split(/[\\/]/).pop() : '') || '';

  return {
    id: m.id,
    title: m.title,
    titleSlug: m.titleSlug || (m.tmdbId ? String(m.tmdbId) : null),
    originalTitle: m.originalTitle || m.title,
    year: m.year || null,
    runtime: m.runtime || 0,
    genres: m.genres || [],
    keywords: Array.isArray(m.keywords) ? m.keywords : [],
    collection: m.collection?.title || '',
    originalLanguage: m.originalLanguage?.name || '',
    overview: m.overview || '',
    studio: m.studio || '',
    certification: m.certification || '',
    imdbId: m.imdbId || null,
    tmdbId: m.tmdbId || null,
    imdbRating,
    imdbVotes,
    tmdbRating,
    tmdbVotes,
    rtRating,
    metacritic,
    traktRating,
    popularity: m.popularity || 0,
    rating: imdbRating || tmdbRating || null,
    posterUrl: posterObj?.remoteUrl || null,
    fanartUrl: fanartObj?.remoteUrl || null,
    hasFile: Boolean(m.hasFile),
    quality,
    fileName,
    sizeOnDisk,
    sizeGB,
    fileDateAdded: mf?.dateAdded || null,
    releaseGroup: mf?.releaseGroup || '',
    audioCodec,
    audioChannels,
    videoCodec: mi?.videoCodec || '',
    videoDynamicRange,
    resolution: mi?.resolution || '',
    digitalRelease: m.digitalRelease || null,
    physicalRelease: m.physicalRelease || null,
    inCinemas: m.inCinemas || null,
    added: m.added || null,
    monitored: Boolean(m.monitored),
    status: m.status || '',
    tagIds: m.tags || [],
    tags: tagLabels
  };
}

async function getMovies(baseUrl, apiKey, force = false) {
  if (!force && cache.movies && Date.now() - cache.fetchedAt < cache.ttlMs) {
    return cache.movies;
  }
  const [rawMovies, tags] = await Promise.all([
    radarrFetch(baseUrl, apiKey, '/movie', { timeoutMs: 25000 }),
    radarrFetch(baseUrl, apiKey, '/tag', { timeoutMs: 10000 })
  ]);
  const tagMap = Object.fromEntries(tags.map((t) => [t.id, t.label]));
  const normalized = rawMovies.map((m) => normalizeMovie(m, tagMap));
  cache.movies = normalized;
  cache.tags = tags;
  cache.fetchedAt = Date.now();
  return normalized;
}

function invalidateCache() {
  cache.movies = null;
  cache.tags = null;
  cache.fetchedAt = 0;
}

/**
 * Safely apply a verdict tag ('ready-physical' or 'wait-for-disk') to a batch of movies
 * using Radarr's /api/v3/movie/editor endpoint without overwriting any other fields.
 */
async function syncVerdictTags(baseUrl, apiKey, items, tagConfig) {
  const readyLabel = (tagConfig.tag_ready || 'ready-physical').toLowerCase();
  const waitLabel = (tagConfig.tag_wait || 'wait-for-disk').toLowerCase();
  const checkLabel = (tagConfig.tag_check || 'check-physical').toLowerCase();

  const readyTag = await ensureTag(baseUrl, apiKey, readyLabel);
  const waitTag = await ensureTag(baseUrl, apiKey, waitLabel);
  const allTags = await getTags(baseUrl, apiKey, true);
  const checkTag = allTags.find((t) => String(t.label).toLowerCase() === checkLabel);

  const toReady = [];
  const toWait = [];
  for (const item of items) {
    if (item.verdict === readyLabel || item.verdict === 'ready-physical') {
      toReady.push(item.radarr_id);
    } else if (item.verdict === waitLabel || item.verdict === 'wait-for-disk') {
      toWait.push(item.radarr_id);
    }
  }

  if (toReady.length > 0) {
    await radarrFetch(baseUrl, apiKey, '/movie/editor', {
      method: 'PUT',
      body: { movieIds: toReady, tags: [readyTag.id], applyTags: 'add' }
    });
    const removeIds = [waitTag.id, ...(checkTag ? [checkTag.id] : [])];
    await radarrFetch(baseUrl, apiKey, '/movie/editor', {
      method: 'PUT',
      body: { movieIds: toReady, tags: removeIds, applyTags: 'remove' }
    });
  }

  if (toWait.length > 0) {
    await radarrFetch(baseUrl, apiKey, '/movie/editor', {
      method: 'PUT',
      body: { movieIds: toWait, tags: [waitTag.id], applyTags: 'add' }
    });
    const removeIds = [readyTag.id, ...(checkTag ? [checkTag.id] : [])];
    await radarrFetch(baseUrl, apiKey, '/movie/editor', {
      method: 'PUT',
      body: { movieIds: toWait, tags: removeIds, applyTags: 'remove' }
    });
  }

  invalidateCache();
  return {
    readyCount: toReady.length,
    waitCount: toWait.length,
    totalSynced: toReady.length + toWait.length
  };
}

module.exports = {
  testConnection,
  getTags,
  ensureTag,
  getMovies,
  invalidateCache,
  syncVerdictTags
};
