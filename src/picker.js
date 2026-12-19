const db = require('./db');
const radarr = require('./radarr');
const llm = require('./llm');

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could',
  'do', 'does', 'film', 'films', 'find', 'for', 'from', 'get', 'give', 'good',
  'great', 'has', 'have', 'i', 'id', 'im', 'in', 'into', 'involve', 'involves',
  'involving', 'is', 'it', 'its', 'just', 'like', 'looking', 'me', 'mood',
  'movie', 'movies', 'my', 'need', 'night', 'of', 'on', 'one', 'or', 'please',
  'really', 'recommend', 'see', 'show', 'some', 'something', 'suggest', 'that',
  'the', 'their', 'them', 'there', 'they', 'thing', 'things', 'this', 'to',
  'tonight', 'us', 'very', 'want', 'watch', 'watching', 'we', 'what', 'where',
  'which', 'who', 'with', 'would', 'about', 'around', 'featuring', 'features',
  'set', 'based', 'story', 'plot', 'nothing', 'too'
]);

const CONCEPT_SYNONYMS = {
  shark: ['jaws', 'ocean', 'sea', 'underwater', 'wreckage', 'waters', 'reef', 'marine'],
  ocean: ['sea', 'water', 'waters', 'ship', 'boat', 'submarine', 'island', 'shark', 'navy'],
  plane: ['flight', 'airplane', 'aircraft', 'pilot', 'crash', 'airline', 'sky', 'hijack'],
  heist: ['robbery', 'rob', 'bank', 'vault', 'thief', 'thieves', 'steal', 'crew', 'casino', 'con'],
  robbery: ['heist', 'bank', 'thief', 'steal', 'vault', 'crew'],
  zombie: ['undead', 'outbreak', 'infected', 'apocalypse', 'virus', 'plague'],
  vampire: ['blood', 'dracula', 'undead', 'immortal', 'bite'],
  ghost: ['haunt', 'haunted', 'spirit', 'supernatural', 'paranormal', 'poltergeist', 'demon'],
  haunted: ['ghost', 'spirit', 'supernatural', 'house', 'curse', 'demon'],
  alien: ['extraterrestrial', 'ufo', 'space', 'planet', 'spaceship', 'invasion', 'creature'],
  space: ['astronaut', 'spaceship', 'planet', 'mars', 'orbit', 'galaxy', 'alien', 'moon', 'cosmos'],
  spy: ['espionage', 'agent', 'cia', 'mi6', 'assassin', 'undercover', 'intelligence', 'mission'],
  assassin: ['hitman', 'killer', 'contract', 'spy', 'mercenary', 'revenge'],
  revenge: ['vengeance', 'avenge', 'retribution', 'payback', 'vendetta'],
  detective: ['investigat', 'murder', 'mystery', 'crime', 'killer', 'suspect', 'police', 'whodunit'],
  whodunit: ['detective', 'murder', 'suspect', 'mystery', 'investigat', 'clues'],
  survival: ['survive', 'survivor', 'stranded', 'wilderness', 'escape', 'trapped', 'disaster'],
  war: ['soldier', 'battle', 'military', 'army', 'combat', 'wwii', 'platoon', 'frontline'],
  prison: ['inmate', 'jail', 'escape', 'cell', 'convict', 'warden', 'prisoner', 'incarcerated', 'riot', 'penitentiary'],
  fight: ['fighter', 'boxing', 'boxer', 'combat', 'brawl', 'battle', 'riot', 'rebellion', 'martial', 'tournament', 'brutal', 'violence', 'violent', 'ring'],
  boxing: ['boxer', 'fight', 'fighter', 'ring', 'bout', 'champion', 'muay', 'thai'],
  time: ['timeline', 'loop', 'temporal', 'future', 'past', 'travel'],
  apocalypse: ['apocalyptic', 'wasteland', 'end', 'outbreak', 'collapse', 'dystopia', 'survival'],
  monster: ['creature', 'beast', 'giant', 'predator', 'kaiju', 'mutant'],
  slasher: ['killer', 'masked', 'stalk', 'murders', 'teens', 'camp', 'horror'],
  cult: ['ritual', 'sect', 'occult', 'fanatic', 'worship', 'commune'],
  conspiracy: ['coverup', 'government', 'corrupt', 'secret', 'whistleblower', 'paranoia'],
  funny: ['comedy', 'hilarious', 'laugh', 'comic', 'satire', 'parody', 'humour', 'humor'],
  scary: ['horror', 'terrify', 'terrifying', 'nightmare', 'creepy', 'dread', 'chilling'],
  romantic: ['romance', 'love', 'couple', 'relationship', 'affair', 'heart'],
  twist: ['mystery', 'mind', 'secret', 'deception', 'psychological', 'unravel']
};

function stemToken(raw) {
  let w = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (w.length <= 2) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('es') && w.length > 4 && /(sh|ch|x|z|s)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && w.length > 3 && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);
  const out = [];
  for (const w of words) {
    if (w.length < 2 || STOP_WORDS.has(w)) continue;
    const s = stemToken(w);
    if (s.length >= 2 && !STOP_WORDS.has(s)) out.push(s);
  }
  return out;
}

const POPULARITY_MODIFIERS = new Set([
  'blockbuster', 'blockbusters', 'mainstream', 'famous', 'popular',
  'crowdpleaser', 'bigbudget', 'megahit', 'tentpole'
]);

const QUERY_PHRASE_REPLACEMENTS = [
  [/\bsci[\s-]?fi\b/gi, 'science fiction'],
  [/\bscifi\b/gi, 'science fiction'],
  [/\brom[\s-]?com\b/gi, 'romance comedy'],
  [/\bromcom\b/gi, 'romance comedy'],
  [/\bpost[\s-]?apocalyp\w*\b/gi, 'post apocalyptic apocalypse'],
  [/\bww\s*(?:ii|2)\b/gi, 'world war ii war'],
  [/\bworld war\s*(?:ii|2)\b/gi, 'world war ii war'],
  [/\bww\s*(?:i|1)\b/gi, 'world war i war'],
  [/\bsuper[\s-]?hero(?:es)?\b/gi, 'superhero'],
  [/\bmartial[\s-]?arts?\b/gi, 'martial arts'],
  [/\btime[\s-]?travel\b/gi, 'time travel'],
  [/\bbiopic\b/gi, 'biography history'],
  [/\btrue\s+story\b/gi, 'biography history true story'],
  [/\bfeel[\s-]?good\b/gi, 'feel good comedy heartwarming'],
  [/\bbig[\s-]?budget\b/gi, 'bigbudget'],
  [/\bcrowd[\s-]?pleas\w*\b/gi, 'crowdpleaser'],
  [/\bwhodunnit\b/gi, 'whodunit']
];

const movieDocCache = new WeakMap();

function normalizeQueryText(text) {
  let out = String(text || '').toLowerCase();
  for (const [re, rep] of QUERY_PHRASE_REPLACEMENTS) {
    out = out.replace(re, rep);
  }
  return out;
}

function getMovieDoc(movie) {
  let doc = movieDocCache.get(movie);
  if (doc) return doc;
  const titleTokens = tokenize(`${movie.title} ${movie.originalTitle || ''} ${movie.collection || ''}`);
  const genreTokens = tokenize((movie.genres || []).join(' '));
  const keywordTokens = tokenize(
    `${(movie.keywords || []).join(' ')} ${movie.quality || ''} ${movie.audioCodec || ''} ${movie.videoDynamicRange || ''} ${movie.originalLanguage || ''} ${movie.certification || ''} ${(movie.tags || []).join(' ')}`
  );
  const overviewTokens = tokenize(`${movie.overview || ''} ${movie.studio || ''}`);
  const allUnique = new Set([...titleTokens, ...genreTokens, ...keywordTokens, ...overviewTokens]);
  doc = {
    movie,
    titleSet: new Set(titleTokens),
    genreSet: new Set(genreTokens),
    genreLower: new Set((movie.genres || []).map((g) => String(g).toLowerCase())),
    keywordSet: new Set(keywordTokens),
    overviewCounts: countTerms(overviewTokens),
    allUnique,
    rawHaystack: `${movie.title} ${(movie.genres || []).join(' ')} ${(movie.keywords || []).join(' ')} ${movie.quality || ''} ${movie.audioCodec || ''} ${movie.videoDynamicRange || ''} ${movie.originalLanguage || ''} ${movie.studio || ''} ${(movie.tags || []).join(' ')} ${movie.overview || ''}`.toLowerCase()
  };
  movieDocCache.set(movie, doc);
  return doc;
}

function popularitySignal(movie) {
  const votes = Number(movie.imdbVotes || 0);
  const tmdbVotes = Number(movie.tmdbVotes || 0);
  const pop = Number(movie.popularity || 0);
  const voteScore = votes > 0 ? Math.log10(votes + 10) : tmdbVotes > 0 ? Math.log10(tmdbVotes * 10 + 10) : 1;
  const popScore = pop > 0 ? Math.min(Math.log10(pop + 1), 2.5) : 0;
  return voteScore + popScore * 0.5;
}

function scorePoolByQuery(pool, queryText) {
  const normalizedQuery = normalizeQueryText(queryText);
  const rawTokens = tokenize(normalizedQuery);
  if (rawTokens.length === 0) return null;

  const wantsPopular =
    rawTokens.some((t) => POPULARITY_MODIFIERS.has(t)) ||
    /\b(epic|spectacle|iconic|hit|hits)\b/.test(normalizedQuery);

  const contentTokens = rawTokens.filter((t) => !POPULARITY_MODIFIERS.has(t));
  const uniqueQuery = Array.from(new Set(contentTokens.length > 0 ? contentTokens : rawTokens));

  // If the user ONLY asked for a popularity vibe (e.g. "blockbuster"), rank by popularity + rating
  if (contentTokens.length === 0 && wantsPopular) {
    return pool
      .map((movie) => {
        const score = popularitySignal(movie) * 3 + (movie.rating || 5) * 0.6;
        return { movie, score, directHits: 1, sortKey: score };
      })
      .sort((a, b) => b.sortKey - a.sortKey);
  }

  const synonymMap = new Map(); // synStem -> weight
  for (const qt of uniqueQuery) {
    const syns = CONCEPT_SYNONYMS[qt] || [];
    for (const syn of syns) {
      const s = stemToken(syn);
      if (!uniqueQuery.includes(s)) {
        synonymMap.set(s, Math.max(synonymMap.get(s) || 0, 0.32));
      }
    }
  }

  // Detect explicit genre phrases present in normalized query (e.g. "science fiction")
  const queryGenrePhrases = [];
  for (const gp of ['science fiction', 'tv movie']) {
    if (normalizedQuery.includes(gp)) queryGenrePhrases.push(gp);
  }

  // Reuse cached tokenized movie docs and compute document frequency (DF) for IDF weighting
  const N = pool.length || 1;
  const df = new Map();
  const docs = pool.map((movie) => {
    const doc = getMovieDoc(movie);
    for (const t of doc.allUnique) {
      df.set(t, (df.get(t) || 0) + 1);
    }
    return doc;
  });

  const idf = (term) => {
    const freq = df.get(term) || 0;
    return Math.log((N + 1) / (freq + 1)) + 1;
  };

  const scored = docs.map((doc) => {
    let score = 0;
    let directHits = 0;
    let rareHits = 0;

    for (const qt of uniqueQuery) {
      const termIdf = idf(qt);
      let termScore = 0;

      if (doc.titleSet.has(qt)) termScore += 4.0 * termIdf;
      if (doc.genreSet.has(qt)) termScore += 2.6 * termIdf;
      if (doc.keywordSet.has(qt)) termScore += 3.0 * termIdf;

      const ovCount = doc.overviewCounts.get(qt) || 0;
      if (ovCount > 0) {
        // Reward repeated mentions (e.g. "shark-infested" + "frenzy of sharks") with diminishing returns
        termScore += (2.8 + Math.min(ovCount - 1, 3) * 0.9) * termIdf;
      } else if (qt.length >= 4 && doc.rawHaystack.includes(qt)) {
        // Substring fallback for compound words (e.g. "shark-infested", "time-travel")
        termScore += 2.2 * termIdf;
      }

      if (termScore > 0) {
        score += termScore;
        directHits++;
        if (termIdf >= 2.5) rareHits++;
      }
    }

    // Bonus for exact multi-word genre matches (e.g. "science fiction")
    for (const gp of queryGenrePhrases) {
      if (doc.genreLower.has(gp)) {
        score += 8.0;
      }
    }

    // Bonus when a movie matches multiple distinct terms from the user's description
    if (directHits > 1) {
      score *= 1 + 0.35 * (directHits - 1);
    }
    if (rareHits > 0) {
      score += rareHits * 4.0;
    }

    // Add gentle synonym/concept signal for vibe queries
    for (const [syn, weight] of synonymMap.entries()) {
      const synIdf = Math.min(idf(syn), 3.5);
      if (doc.titleSet.has(syn)) score += 1.5 * weight * synIdf;
      if (doc.genreSet.has(syn)) score += 1.2 * weight * synIdf;
      if (doc.keywordSet.has(syn)) score += 1.4 * weight * synIdf;
      if (doc.overviewCounts.has(syn)) score += 1.2 * weight * synIdf;
    }

    // When the user explicitly asks for "blockbuster", "epic", "famous", etc., strongly reward scale & votes
    if (wantsPopular && score > 0) {
      const pop = popularitySignal(doc.movie);
      score *= 0.65 + pop * 0.22;
      if ((doc.movie.imdbVotes || 0) >= 250000) score += 6.0;
      if ((doc.movie.imdbVotes || 0) >= 800000) score += 6.0;
    }

    // Subtle rating + popularity tie-breaker (never overrides strong plot relevance)
    const tieBreaker =
      (doc.movie.rating || 5) * 0.08 + Math.min(popularitySignal(doc.movie), 7) * (wantsPopular ? 0.45 : 0.08);
    return {
      movie: doc.movie,
      score,
      directHits,
      sortKey: score + (score > 0 ? tieBreaker : 0)
    };
  });

  scored.sort((a, b) => b.sortKey - a.sortKey);
  return scored;
}

function countTerms(tokens) {
  const m = new Map();
  for (const t of tokens) {
    m.set(t, (m.get(t) || 0) + 1);
  }
  return m;
}

function filterMovies(movies, params, watchedSet, settings) {
  const availability = params.availability || 'ready'; // 'ready' | 'ready-physical' | 'all' | 'wait-for-disk'
  const genres = Array.isArray(params.genres) ? params.genres.map((g) => g.toLowerCase()) : [];
  const minRuntime = Number(params.minRuntime || 0);
  const maxRuntime = Number(params.maxRuntime || 0);
  const minYear = Number(params.minYear || 0);
  const maxYear = Number(params.maxYear || 0);
  const hideWatched = params.hideWatched !== false;
  const excludeIds = new Set((params.excludeIds || []).map(Number));
  const search = String(params.search || '').trim().toLowerCase();

  const readyTag = (settings.tag_ready || 'ready-physical').toLowerCase();
  const waitTag = (settings.tag_wait || 'wait-for-disk').toLowerCase();

  return movies.filter((m) => {
    if (!m.hasFile) return false;
    if (excludeIds.has(m.id)) return false;
    if (hideWatched && watchedSet.has(m.id)) return false;

    const mTags = (m.tags || []).map((t) => String(t).toLowerCase());
    if (availability === 'ready') {
      if (mTags.includes(waitTag)) return false;
    } else if (availability === 'ready-physical') {
      if (!mTags.includes(readyTag)) return false;
    } else if (availability === 'wait-for-disk') {
      if (!mTags.includes(waitTag)) return false;
    }

    if (genres.length > 0) {
      const mGenres = (m.genres || []).map((g) => g.toLowerCase());
      const matchesAll = params.matchAllGenres
        ? genres.every((g) => mGenres.includes(g))
        : genres.some((g) => mGenres.includes(g));
      if (!matchesAll) return false;
    }

    if (minRuntime > 0 && (m.runtime || 0) < minRuntime) return false;
    if (maxRuntime > 0 && (m.runtime || 0) > maxRuntime) return false;
    if (minYear > 0 && (m.year || 0) < minYear) return false;
    if (maxYear > 0 && (m.year || 0) > maxYear) return false;

    if (search) {
      const hay = `${m.title} ${m.overview} ${(m.genres || []).join(' ')} ${m.year || ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }

    return true;
  });
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function getRecommendations(params = {}) {
  const settings = db.getSettings();
  const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, false);
  const watchedRows = db.getWatchedIds();
  const tasteRows = db.getTasteHistory();
  const watchedMatcher = buildWatchedMatcher(watchedRows, tasteRows);
  const watchedSet = watchedMatcher.radarrIds;
  const hideWatched = params.hideWatched !== false;

  const pool = filterMovies(movies, params, watchedSet, settings).filter((m) =>
    hideWatched ? !watchedMatcher.isWatched(m) : true
  );
  const count = Math.min(Math.max(Number(params.count || 5), 1), 10);
  const mood = String(params.mood || '').trim();

  // Check if any strong query matches were hidden by active Genre / Duration / Era filters
  let hiddenByFilters = [];
  const hasNarrowFilters =
    (params.genres && params.genres.length > 0) ||
    Number(params.minRuntime || 0) > 0 ||
    Number(params.maxRuntime || 0) > 0 ||
    Number(params.minYear || 0) > 0 ||
    Number(params.maxYear || 0) > 0 ||
    params.availability === 'ready-physical' ||
    params.availability === 'wait-for-disk';

  if (mood && hasNarrowFilters) {
    const broaderPool = filterMovies(
      movies,
      { availability: 'ready', hideWatched: params.hideWatched, excludeIds: params.excludeIds },
      watchedSet,
      settings
    );
    const poolIds = new Set(pool.map((m) => m.id));
    const broadScored = scorePoolByQuery(broaderPool, mood) || [];
    hiddenByFilters = broadScored
      .filter((s) => !poolIds.has(s.movie.id) && s.directHits > 0 && s.score >= 8)
      .slice(0, 3)
      .map((s) => ({ id: s.movie.id, title: s.movie.title, year: s.movie.year }));
  }

  if (pool.length === 0) {
    return {
      mode: params.mode || 'ai',
      totalMatching: 0,
      hiddenByFilters,
      provider: null,
      model: null,
      picks: []
    };
  }

  const scored = mood ? scorePoolByQuery(pool, mood) : null;

  // Instant zero-LLM mode: relevance-ranked if user typed a search/mood, otherwise random shuffle
  if (params.mode === 'shuffle') {
    const chosen =
      scored && scored[0]?.score > 0
        ? scored.slice(0, count).map((s) => s.movie)
        : shuffleArray(pool).slice(0, count);
    const picks = chosen.map((movie) => ({
      movie,
      pitch: cleanSnippet(movie.overview, 240) || 'Matches your filters.'
    }));
    return {
      mode: 'shuffle',
      totalMatching: pool.length,
      hiddenByFilters,
      provider: 'local-filter',
      model: scored && scored[0]?.score > 0 ? 'instant-search' : 'instant-shuffle',
      picks
    };
  }

  const provider = (settings.llm_provider || 'ollama').toLowerCase();
  const isLargeContextProvider =
    provider === 'gemini' || /:cloud\b|gemini/i.test(settings.ollama_model || '');

  let candidateList;
  let systemPrompt;
  let userPrompt;

  if (isLargeContextProvider) {
    // Large-context models (Gemini / cloud) can inspect the entire matching library at once!
    // Combine full compact catalog (so the model uses its real-world film knowledge for vibes,
    // directors, actors, blockbuster scale, sound design, etc.) + detailed synopses for top local matches.
    const positiveMatches = scored ? scored.filter((s) => s.score > 0).map((s) => s.movie) : [];
    const positiveIds = new Set(positiveMatches.map((m) => m.id));
    const restSorted = pool
      .filter((m) => !positiveIds.has(m.id))
      .sort((a, b) => (b.imdbVotes || 0) - (a.imdbVotes || 0) || (b.rating || 0) - (a.rating || 0));

    candidateList = [...positiveMatches, ...restSorted].slice(0, 1500);
    const detailedTop = positiveMatches.slice(0, 20);
    const detailedIds = new Set(detailedTop.map((m) => m.id));

    const formatVotes = (v) => {
      if (!v) return '';
      if (v >= 1000000) return ` | ${(v / 1000000).toFixed(1)}M votes`;
      if (v >= 1000) return ` | ${Math.round(v / 1000)}k votes`;
      return '';
    };

    const detailedLines = detailedTop.map((m) => {
      const kw = (m.keywords || []).slice(0, 6).join(', ');
      return `ID:${m.id} | ${m.title} (${m.year || '?'}) | ${m.runtime || '?'}m | ${(m.genres || []).join('/')} | ★${m.rating ? m.rating.toFixed(1) : 'N/A'}${formatVotes(m.imdbVotes)}${kw ? ` | Tags: ${kw}` : ''} | ${(m.overview || '').replace(/\s+/g, ' ').slice(0, 220)}`;
    });

    const compactLines = candidateList
      .filter((m) => !detailedIds.has(m.id))
      .map(
        (m) =>
          `ID:${m.id} | ${m.title} (${m.year || '?'}) | ${m.runtime || '?'}m | ${(m.genres || []).join('/')} | ★${m.rating ? m.rating.toFixed(1) : 'N/A'}${formatVotes(m.imdbVotes)}`
      );

    systemPrompt = `You are an expert home-theater movie concierge with deep film knowledge.
Pick the best ${Math.min(count, candidateList.length)} movies ONLY from the user's available library list below.
Never invent movies or IDs that are not in the provided list.
RULES:
- Use BOTH your real-world knowledge of these films (directors, cast, blockbuster scale, visual/audio spectacle, critical acclaim, tone, vibe, cultural impact) AND the provided synopses/tags for specific plot requests.
- For broad vibe/style/scale requests (e.g. "blockbuster sci-fi", "demo-worthy sound design", "films like Sicario", "Christopher Nolan"), scan the ENTIRE catalog and choose the most iconic, spot-on films in the user's library — do not get distracted by incidental words in synopses.
- For specific plot/subject requests (e.g. "shark attack", "submarine", "heist"), prioritize movies whose actual plot matches that subject.
- Order picks strictly from BEST match (#1) to least.
- Always return the exact numeric ID from the list.
Return ONLY valid JSON with this exact schema:
{
  "picks": [
    {
      "id": 123,
      "pitch": "1-2 concise, engaging sentences explaining why this movie is a great match for tonight without spoiling it."
    }
  ]
}`;

    userPrompt = `User request for tonight:
- Search / Mood / Plot: ${mood || 'Give me a standout, varied shortlist of great movies from my library for tonight!'}
- Genres filter: ${params.genres?.length ? params.genres.join(', ') : 'Any'}
- Runtime filter: ${params.minRuntime || 0} to ${params.maxRuntime || 'any'} minutes

${detailedLines.length > 0 ? `Top keyword/genre matches (with synopses):\n${detailedLines.join('\n')}\n\n` : ''}Full available library (${candidateList.length} movies total — you may pick from ANY section):
${compactLines.join('\n')}

Return your top ${Math.min(count, candidateList.length)} picks in JSON, best match first.`;
  } else {
    // Local Ollama mode: keep candidate list compact for faster CPU inference, but large enough for count
    const ollamaLimit = Math.max(12, count + 4);
    const positiveMatches = scored ? scored.filter((s) => s.score > 0).map((s) => s.movie) : [];
    if (positiveMatches.length >= ollamaLimit) {
      candidateList = positiveMatches.slice(0, ollamaLimit);
    } else if (positiveMatches.length > 0) {
      const posIds = new Set(positiveMatches.map((m) => m.id));
      const pad = pool
        .filter((m) => !posIds.has(m.id))
        .sort((a, b) => (b.imdbVotes || 0) - (a.imdbVotes || 0) || (b.rating || 0) - (a.rating || 0))
        .slice(0, ollamaLimit - positiveMatches.length);
      candidateList = [...positiveMatches, ...pad];
    } else if (pool.length <= ollamaLimit) {
      candidateList = pool;
    } else {
      candidateList = [
        ...shuffleArray(pool.filter((m) => (m.rating || 0) >= 6.8)).slice(0, Math.ceil(ollamaLimit * 0.65)),
        ...shuffleArray(pool).slice(0, ollamaLimit)
      ]
        .filter((m, idx, arr) => arr.findIndex((x) => x.id === m.id) === idx)
        .slice(0, ollamaLimit);
    }

    const catalogLines = candidateList.map(
      (m, idx) =>
        `#${idx + 1} ID:${m.id} | ${m.title} (${m.year || '?'}) | ${m.runtime || '?'}m | ${(m.genres || []).join('/')} | ★${m.rating ? m.rating.toFixed(1) : 'N/A'} | ${(m.overview || '').replace(/\s+/g, ' ').slice(0, 220)}`
    );

    systemPrompt = `You are a sharp, accurate movie night curator.
Pick the best ${Math.min(count, candidateList.length)} movies ONLY from the provided candidate list.
Never invent movies or IDs that are not in the list.
STRICT RULES:
- Prioritize movies whose actual plot, genre, and scale match the user's request ABOVE everything else.
- Order your picks strictly from BEST match (#1) to least.
- Watch out for different movies with the same title — always check the year and plot description, and return the exact matching ID.
Return ONLY valid JSON with this exact schema:
{
  "picks": [
    {
      "id": 123,
      "pitch": "1 short engaging sentence explaining why this movie matches the request without spoiling it."
    }
  ]
}`;

    userPrompt = `User request for tonight:
- Search / Mood / Plot: ${mood || 'Just give me a great, varied shortlist of standout movies to pick from tonight!'}
- Genres filter: ${params.genres?.length ? params.genres.join(', ') : 'Any'}
- Runtime filter: ${params.minRuntime || 0} to ${params.maxRuntime || 'any'} minutes

Candidate movies available right now (pre-ranked by relevance to the user's request):
${catalogLines.join('\n')}

Return your top ${Math.min(count, candidateList.length)} picks in JSON, best match first.`;
  }

  const res = await llm.callLLM({
    settings,
    systemPrompt,
    userPrompt,
    useGeminiSearchGrounding: false,
    expectJson: true,
    disableThinking: true,
    maxTokens: isLargeContextProvider ? (count > 5 ? 1800 : 950) : (count > 5 ? 750 : 380)
  });

  const rawPicks = Array.isArray(res.parsed?.picks)
    ? res.parsed.picks
    : Array.isArray(res.parsed)
      ? res.parsed
      : [];

  const byId = new Map(candidateList.map((m) => [m.id, m]));
  const byTitle = new Map(candidateList.map((m) => [m.title.toLowerCase(), m]));
  const chosenIds = new Set();
  const picks = [];

  for (const p of rawPicks) {
    let movie = byId.get(Number(p.id));
    if (!movie && p.title) {
      movie = byTitle.get(String(p.title).toLowerCase());
    }
    if (!movie || chosenIds.has(movie.id)) continue;
    chosenIds.add(movie.id);
    const rawPitch = String(p.pitch || p.reason || cleanSnippet(movie.overview, 200))
      .replace(/^\s*\d+\s*[-.)]\s*/, '')
      .trim();
    picks.push({
      movie,
      pitch: rawPitch
    });
    if (picks.length >= count) break;
  }

  // Top up from relevance-sorted candidates if the model returned fewer than requested
  if (picks.length < Math.min(count, candidateList.length)) {
    for (const m of candidateList) {
      if (chosenIds.has(m.id)) continue;
      chosenIds.add(m.id);
      picks.push({
        movie: m,
        pitch: cleanSnippet(m.overview, 220) || 'Matches your selected filters.'
      });
      if (picks.length >= Math.min(count, candidateList.length)) break;
    }
  }

  return {
    mode: 'ai',
    totalMatching: pool.length,
    hiddenByFilters,
    provider: res.provider,
    model: res.model,
    picks
  };
}

function formatVotesCompact(v) {
  if (!v) return '';
  if (v >= 1000000) return `(${(v / 1000000).toFixed(1)}M)`;
  if (v >= 1000) return `(${Math.round(v / 1000)}k)`;
  return `(${v})`;
}

function formatRatingsCompact(m) {
  const parts = [];
  if (m.imdbRating) parts.push(`IMDb:${m.imdbRating.toFixed(1)}${formatVotesCompact(m.imdbVotes)}`);
  else if (m.tmdbRating) parts.push(`TMDB:${m.tmdbRating.toFixed(1)}`);
  if (m.metacritic) parts.push(`MC:${m.metacritic}`);
  if (m.rtRating) parts.push(`RT:${m.rtRating}%`);
  return parts.length ? parts.join(' ') : 'IMDb:N/A';
}

function formatAVCompact(m) {
  const av = [];
  if (m.videoDynamicRange) av.push(m.videoDynamicRange);
  if (m.audioCodec) {
    av.push(m.audioChannels ? `${m.audioCodec} ${m.audioChannels}` : m.audioCodec);
  }
  return av.join('/');
}

function shortIsoDate(iso) {
  return iso ? String(iso).slice(0, 10) : '';
}

function shortIsoDateTime(iso) {
  return iso ? String(iso).slice(0, 16).replace('T', ' ') : '';
}

function formatMovieDetailed(m) {
  const parts = [
    `ID:${m.id}`,
    `${m.title} (${m.year || '?'})`,
    `${m.runtime || '?'}m`,
    (m.genres || []).join('/') || 'Unknown',
    formatRatingsCompact(m)
  ];
  if (m.quality) parts.push(m.quality);
  if (m.sizeGB) parts.push(`${m.sizeGB}GB`);
  if (m.fileName) parts.push(`File:${m.fileName}`);
  const av = formatAVCompact(m);
  if (av) parts.push(`AV:${av}`);
  const dl = shortIsoDate(m.fileDateAdded);
  const added = shortIsoDate(m.added);
  if (dl) parts.push(`DL:${dl}`);
  if (added && added !== dl) parts.push(`Added:${added}`);
  if (m.certification) parts.push(m.certification);
  if (m.originalLanguage && m.originalLanguage.toLowerCase() !== 'english') {
    parts.push(`Lang:${m.originalLanguage}`);
  }
  if (m.studio) parts.push(m.studio);
  if (m.tags && m.tags.length) parts.push(`RadarrTags:${m.tags.join(',')}`);
  const kw = (m.keywords || []).slice(0, 6).join(', ');
  if (kw) parts.push(`Keywords:${kw}`);
  if (m.overview) parts.push((m.overview || '').replace(/\s+/g, ' ').slice(0, 220));
  return parts.join(' | ');
}

function formatMovieCompact(m) {
  const parts = [
    `ID:${m.id}`,
    `${m.title} (${m.year || '?'})`,
    `${m.runtime || '?'}m`,
    (m.genres || []).join('/') || '-',
    formatRatingsCompact(m)
  ];
  if (m.quality) parts.push(m.quality);
  if (m.sizeGB) parts.push(`${m.sizeGB}GB`);
  if (m.fileName) parts.push(`File:${m.fileName}`);
  const av = formatAVCompact(m);
  if (av) parts.push(av);
  const dl = shortIsoDate(m.fileDateAdded);
  if (dl) parts.push(`DL:${dl}`);
  const added = shortIsoDate(m.added);
  if (added && added !== dl) parts.push(`Added:${added}`);
  if (m.originalLanguage && m.originalLanguage.toLowerCase() !== 'english') {
    parts.push(`Lang:${m.originalLanguage}`);
  }
  if (m.certification) parts.push(m.certification);
  if (m.tags && m.tags.length) parts.push(`Tags:${m.tags.join(',')}`);
  return parts.join(' | ');
}

function buildLibraryInsights(pool) {
  const withFileDate = pool.filter((m) => m.fileDateAdded && !Number.isNaN(Date.parse(m.fileDateAdded)));
  const oldestDL = [...withFileDate]
    .sort((a, b) => Date.parse(a.fileDateAdded) - Date.parse(b.fileDateAdded))
    .slice(0, 10);
  const newestDL = [...withFileDate]
    .sort((a, b) => Date.parse(b.fileDateAdded) - Date.parse(a.fileDateAdded))
    .slice(0, 10);

  const withAdded = pool.filter((m) => m.added && !Number.isNaN(Date.parse(m.added)));
  const oldestAdded = [...withAdded]
    .sort((a, b) => Date.parse(a.added) - Date.parse(b.added))
    .slice(0, 5);

  const withImdb = pool.filter((m) => Number(m.imdbRating || 0) > 0);
  const highestImdb = [...withImdb]
    .sort((a, b) => b.imdbRating - a.imdbRating || (b.imdbVotes || 0) - (a.imdbVotes || 0))
    .slice(0, 10);
  const lowestImdb = [...withImdb]
    .sort((a, b) => a.imdbRating - b.imdbRating || (b.imdbVotes || 0) - (a.imdbVotes || 0))
    .slice(0, 5);

  const largestFiles = [...pool]
    .filter((m) => (m.sizeOnDisk || 0) > 0)
    .sort((a, b) => b.sizeOnDisk - a.sizeOnDisk)
    .slice(0, 5);

  const withRuntime = pool.filter((m) => (m.runtime || 0) > 0);
  const shortest = [...withRuntime].sort((a, b) => a.runtime - b.runtime).slice(0, 5);
  const longest = [...withRuntime].sort((a, b) => b.runtime - a.runtime).slice(0, 5);

  const fmtList = (arr, extraFn) =>
    arr.map((m, i) => `${i + 1}. ID:${m.id} ${m.title} (${m.year || '?'}) [${extraFn(m)}]`).join('; ');

  const lines = [
    `EXACT PRE-COMPUTED LIBRARY RANKINGS (computed across all ${pool.length} matching movies — ALWAYS trust these exact rankings for superlative/sorting questions!):`,
    `- Oldest downloaded files (by movieFile.dateAdded ascending): ${fmtList(oldestDL, (m) => `DL ${shortIsoDateTime(m.fileDateAdded)} UTC`)}`,
    `- Most recently downloaded files (by movieFile.dateAdded descending): ${fmtList(newestDL, (m) => `DL ${shortIsoDateTime(m.fileDateAdded)} UTC`)}`,
    `- Oldest added to Radarr (by movie.added ascending): ${fmtList(oldestAdded, (m) => `Added ${shortIsoDate(m.added)}, File DL ${shortIsoDate(m.fileDateAdded) || '?'}`)}`,
    `- Highest IMDb rated: ${fmtList(highestImdb, (m) => `IMDb ${m.imdbRating.toFixed(1)}${formatVotesCompact(m.imdbVotes)}`)}`,
    `- Lowest IMDb rated: ${fmtList(lowestImdb, (m) => `IMDb ${m.imdbRating.toFixed(1)}${formatVotesCompact(m.imdbVotes)}`)}`,
    `- Largest files on disk: ${fmtList(largestFiles, (m) => `${m.sizeGB}GB ${m.quality || ''}`.trim())}`,
    `- Shortest runtimes: ${fmtList(shortest, (m) => `${m.runtime}m`)}`,
    `- Longest runtimes: ${fmtList(longest, (m) => `${m.runtime}m`)}`
  ];
  return lines.join('\n');
}

function getIntentDrivenMovies(pool, queryText, limit = 15) {
  const q = String(queryText || '').toLowerCase();
  if (!q) return [];
  const results = [];
  const seen = new Set();
  const addTop = (arr, n) => {
    for (const m of arr.slice(0, n)) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        results.push(m);
      }
    }
  };

  if (/\b(oldest|first|earliest|file age)\b/.test(q) && /\b(download|file|age|added|had|got|grabbed|imported|library)\b/.test(q)) {
    addTop(
      [...pool].filter((m) => m.fileDateAdded).sort((a, b) => Date.parse(a.fileDateAdded) - Date.parse(b.fileDateAdded)),
      limit
    );
    addTop(
      [...pool].filter((m) => m.added).sort((a, b) => Date.parse(a.added) - Date.parse(b.added)),
      5
    );
  }
  if (/\b(newest|recent|latest|last)\b/.test(q) && /\b(download|file|added|grabbed|imported)\b/.test(q)) {
    addTop(
      [...pool].filter((m) => m.fileDateAdded).sort((a, b) => Date.parse(b.fileDateAdded) - Date.parse(a.fileDateAdded)),
      limit
    );
  }
  if (/\b(imdb|highest rated|top rated|best rated|score|rating|metacritic|rotten)\b/.test(q)) {
    const asc = /\b(lowest|worst|bad|bottom)\b/.test(q);
    addTop(
      [...pool]
        .filter((m) => Number(m.imdbRating || 0) > 0)
        .sort((a, b) => (asc ? a.imdbRating - b.imdbRating : b.imdbRating - a.imdbRating) || (b.imdbVotes || 0) - (a.imdbVotes || 0)),
      limit
    );
  }
  if (/\b(largest|biggest|huge|size|gigabyte|gb|remux)\b/.test(q)) {
    addTop([...pool].sort((a, b) => (b.sizeOnDisk || 0) - (a.sizeOnDisk || 0)), limit);
  }
  if (/\b(atmos|dts[\s:-]?x|truehd|dolby vision|hdr|4k|2160p)\b/.test(q)) {
    const wantsAtmos = /atmos/.test(q);
    const wantsDtsX = /dts[\s:-]?x/.test(q);
    const wantsDV = /dolby vision|\bdv\b/.test(q);
    const filtered = pool.filter((m) => {
      const av = `${m.quality || ''} ${m.audioCodec || ''} ${m.videoDynamicRange || ''}`.toLowerCase();
      if (wantsAtmos && !av.includes('atmos')) return false;
      if (wantsDtsX && !/dts[\s:-]?x/.test(av)) return false;
      if (wantsDV && !av.includes('dv') && !av.includes('dolby vision')) return false;
      return /2160|4k|atmos|dts|truehd|hdr|dv/.test(av);
    });
    addTop(filtered.sort((a, b) => (b.sizeOnDisk || 0) - (a.sizeOnDisk || 0)), limit);
  }
  if (/\b(shortest|quickest)\b/.test(q)) {
    addTop([...pool].filter((m) => m.runtime > 0).sort((a, b) => a.runtime - b.runtime), limit);
  }
  if (/\b(longest)\b/.test(q)) {
    addTop([...pool].filter((m) => m.runtime > 0).sort((a, b) => b.runtime - a.runtime), limit);
  }
  return results;
}

function normalizeTitleKey(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function buildWatchedMatcher(watchedRows, tasteRows) {
  const radarrIds = new Set();
  const tmdbIds = new Set();
  const imdbIds = new Set();
  const titleYears = new Set();
  const titlesOnly = new Set();

  for (const r of watchedRows || []) {
    if (r.radarr_id) radarrIds.add(Number(r.radarr_id));
    if (r.imdb_id) imdbIds.add(String(r.imdb_id).toLowerCase());
  }
  for (const t of tasteRows || []) {
    if (t.radarr_id) radarrIds.add(Number(t.radarr_id));
    if (t.tmdb_id) tmdbIds.add(Number(t.tmdb_id));
    if (t.imdb_id) imdbIds.add(String(t.imdb_id).toLowerCase());
    const tk = normalizeTitleKey(t.title);
    if (tk) {
      if (t.year) titleYears.add(`${tk}|${t.year}`);
      else titlesOnly.add(tk);
    }
  }

  return {
    radarrIds,
    isWatched(m) {
      if (!m) return false;
      if (m.id && radarrIds.has(Number(m.id))) return true;
      if (m.tmdbId && tmdbIds.has(Number(m.tmdbId))) return true;
      if (m.imdbId && imdbIds.has(String(m.imdbId).toLowerCase())) return true;
      const tk = normalizeTitleKey(m.title);
      if (tk && m.year && titleYears.has(`${tk}|${m.year}`)) return true;
      if (tk && titlesOnly.has(tk)) return true;
      return false;
    }
  };
}

function buildTasteProfileContext(tasteRows) {
  if (!Array.isArray(tasteRows) || tasteRows.length === 0) return '';
  const loved = tasteRows.filter((r) => Number(r.user_rating || 0) >= 8).slice(0, 40);
  const liked = tasteRows.filter((r) => {
    const v = Number(r.user_rating || 0);
    return v >= 6 && v <= 7;
  }).slice(0, 20);
  const disliked = tasteRows.filter((r) => {
    const v = Number(r.user_rating || 0);
    return v >= 1 && v <= 4;
  }).slice(0, 15);
  const watchedList = tasteRows.slice(0, 80);

  const fmt = (arr, withRating = true) =>
    arr
      .map((r) => `${r.title}${r.year ? ` (${r.year})` : ''}${withRating && r.user_rating ? ` [${r.user_rating}/10]` : ''}`)
      .join(', ');

  const lines = ['USER TASTE PROFILE & WATCHED HISTORY (use to tailor tone/style, and DO NOT recommend already-watched movies unless explicitly asked for rewatches):'];
  if (loved.length) lines.push(`- Favorites (8-10/10): ${fmt(loved, true)}`);
  if (liked.length) lines.push(`- Liked (6-7/10): ${fmt(liked, true)}`);
  if (disliked.length) lines.push(`- Disliked (1-4/10 — avoid similar style): ${fmt(disliked, true)}`);
  lines.push(`- Already watched (${tasteRows.length} total — exclude from new recommendations): ${fmt(watchedList, false)}`);
  return lines.join('\n');
}

async function resolveDiscoverPick(item, settings, radarrByTmdb, radarrByImdb, radarrByTitleYear, watchedMatcher, scope) {
  const rawTitle = String(item?.title || '').trim();
  const rawYear = item?.year ? Number(item.year) : null;
  if (!rawTitle) return null;

  const tk = normalizeTitleKey(rawTitle);
  const exactExisting =
    (rawYear && radarrByTitleYear.get(`${tk}|${rawYear}`)) ||
    radarrByTitleYear.get(`${tk}|*`);

  // If the LLM suggested a movie the user already owns as "discover", handle cleanly
  if (exactExisting) {
    if (scope === 'discover') return null; // Discover-only excludes owned movies
    if (watchedMatcher.isWatched(exactExisting)) return null;
    return {
      source: 'library',
      movie: { ...exactExisting, inLibrary: true, inRadarr: true },
      pitch: String(item.pitch || item.reason || cleanSnippet(exactExisting.overview, 200))
        .replace(/^\s*\d+\s*[-.)]\s*/, '')
        .trim()
    };
  }

  // Resolve metadata & poster via Radarr's built-in TMDB lookup API
  try {
    const query = rawYear ? `${rawTitle} ${rawYear}` : rawTitle;
    let results = await radarr.lookupMovie(settings.radarr_url, settings.radarr_api_key, query);
    if (!results.length && rawYear) {
      results = await radarr.lookupMovie(settings.radarr_url, settings.radarr_api_key, rawTitle);
    }
    if (!results.length) return null;

    // Pick best match by year + normalized title
    let match = results.find(
      (r) => normalizeTitleKey(r.title) === tk && (!rawYear || Math.abs((r.year || 0) - rawYear) <= 1)
    );
    if (!match && rawYear) {
      match = results.find((r) => Math.abs((r.year || 0) - rawYear) <= 1);
    }
    if (!match) match = results[0];

    // Check again against full Radarr library by verified TMDB / IMDb ID
    const owned =
      (match.tmdbId && radarrByTmdb.get(Number(match.tmdbId))) ||
      (match.imdbId && radarrByImdb.get(String(match.imdbId).toLowerCase()));

    if (owned) {
      if (scope === 'discover') return null;
      if (watchedMatcher.isWatched(owned)) return null;
      return {
        source: 'library',
        movie: { ...owned, inLibrary: Boolean(owned.hasFile), inRadarr: true },
        pitch: String(item.pitch || item.reason || cleanSnippet(owned.overview, 200))
          .replace(/^\s*\d+\s*[-.)]\s*/, '')
          .trim()
      };
    }

    if (watchedMatcher.isWatched(match)) return null;

    return {
      source: 'discover',
      movie: {
        ...match,
        inLibrary: false,
        inRadarr: false
      },
      pitch: String(item.pitch || item.reason || cleanSnippet(match.overview, 200))
        .replace(/^\s*\d+\s*[-.)]\s*/, '')
        .trim()
    };
  } catch {
    return null;
  }
}

async function chatWithConcierge(params = {}) {
  const settings = db.getSettings();
  const movies = await radarr.getMovies(settings.radarr_url, settings.radarr_api_key, false);
  const watchedRows = db.getWatchedIds();
  const tasteRows = db.getTasteHistory();
  const watchedMatcher = buildWatchedMatcher(watchedRows, tasteRows);
  const watchedSet = watchedMatcher.radarrIds;

  const scope = ['library', 'mixed', 'discover'].includes(String(params.scope || '').toLowerCase())
    ? String(params.scope).toLowerCase()
    : 'library';
  const useTasteProfile = params.useTasteProfile !== false;
  const hideWatched = params.hideWatched !== false;

  const rawMessages = Array.isArray(params.messages) ? params.messages : [];
  const cleanedMessages = rawMessages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
    .map((m) => ({
      role: m.role,
      content: String(m.content).trim(),
      picks: Array.isArray(m.picks) ? m.picks : null
    }));

  if (cleanedMessages.length === 0) {
    cleanedMessages.push({
      role: 'user',
      content: String(
        params.mood ||
          (scope === 'discover'
            ? 'Recommend standout movies I do not own yet based on my taste.'
            : 'Give me a standout, varied shortlist of great movies for tonight!')
      ).trim()
    });
  }

  const latestUserMsg =
    [...cleanedMessages].reverse().find((m) => m.role === 'user')?.content || '';

  const pool = filterMovies(movies, params, watchedSet, settings).filter((m) =>
    hideWatched ? !watchedMatcher.isWatched(m) : true
  );
  const count = Math.min(Math.max(Number(params.count || 5), 1), 10);
  const currentPickIds = new Set((params.currentPickIds || []).map(Number).filter(Boolean));
  const currentPicksMeta = Array.isArray(params.currentPicks) ? params.currentPicks : [];
  const moviesByIdAll = new Map(movies.map((m) => [m.id, m]));

  // Lookup maps for Radarr library deduplication during Discovery
  const radarrByTmdb = new Map();
  const radarrByImdb = new Map();
  const radarrByTitleYear = new Map();
  for (const m of movies) {
    if (m.tmdbId) radarrByTmdb.set(Number(m.tmdbId), m);
    if (m.imdbId) radarrByImdb.set(String(m.imdbId).toLowerCase(), m);
    const tk = normalizeTitleKey(m.title);
    if (tk) {
      if (m.year) radarrByTitleYear.set(`${tk}|${m.year}`, m);
      if (!radarrByTitleYear.has(`${tk}|*`)) radarrByTitleYear.set(`${tk}|*`, m);
    }
  }

  // Check if strong matches for the latest message are hidden by active filters (relevant in library/mixed)
  let hiddenByFilters = [];
  const hasNarrowFilters =
    (params.genres && params.genres.length > 0) ||
    Number(params.minRuntime || 0) > 0 ||
    Number(params.maxRuntime || 0) > 0 ||
    Number(params.minYear || 0) > 0 ||
    Number(params.maxYear || 0) > 0 ||
    params.availability === 'ready-physical' ||
    params.availability === 'wait-for-disk';

  if (scope !== 'discover' && latestUserMsg && hasNarrowFilters) {
    const broaderPool = filterMovies(
      movies,
      { availability: 'ready', hideWatched: params.hideWatched, excludeIds: params.excludeIds },
      watchedSet,
      settings
    );
    const poolIds = new Set(pool.map((m) => m.id));
    const broadScored = scorePoolByQuery(broaderPool, latestUserMsg) || [];
    hiddenByFilters = broadScored
      .filter((s) => !poolIds.has(s.movie.id) && s.directHits > 0 && s.score >= 8)
      .slice(0, 3)
      .map((s) => ({ id: s.movie.id, title: s.movie.title, year: s.movie.year }));
  }

  if (scope === 'library' && pool.length === 0) {
    const hint = hiddenByFilters.length
      ? ` I did spot matches outside your active filters: ${hiddenByFilters.map((m) => `${m.title} (${m.year || '?'})`).join(', ')}.`
      : '';
    return {
      mode: 'chat',
      scope,
      totalMatching: 0,
      hiddenByFilters,
      provider: null,
      model: null,
      reply: `No movies in your Radarr library match your current filters.${hint} Try widening your genre, duration, or era filter — or switch to "Library + Discover"!`,
      updatePicks: false,
      picks: []
    };
  }

  const scored = latestUserMsg && pool.length > 0 ? scorePoolByQuery(pool, latestUserMsg) : null;
  const provider = (settings.llm_provider || 'ollama').toLowerCase();
  const isLargeContextProvider =
    provider === 'gemini' || /:cloud\b|gemini/i.test(settings.ollama_model || '');

  const currentMovies = Array.from(currentPickIds)
    .map((id) => moviesByIdAll.get(id))
    .filter(Boolean);

  const filterSummary = [
    `Scope: ${scope === 'mixed' ? 'Library + Discover New' : scope === 'discover' ? 'Discover New Only (outside library)' : 'My Library Only'}`,
    `Availability: ${params.availability || 'ready'}`,
    `Genres: ${params.genres?.length ? params.genres.join(', ') : 'Any'}`,
    `Duration: ${params.minRuntime ? `${params.minRuntime}m+` : '0m'} to ${params.maxRuntime ? `${params.maxRuntime}m` : 'any'}`,
    `Era: ${params.minYear || params.maxYear ? `${params.minYear || 'any'}–${params.maxYear || 'present'}` : 'Any'}`,
    `Requested pick count: ${count}`
  ].join(' | ');

  const tasteContext = useTasteProfile ? buildTasteProfileContext(tasteRows) : '';

  let candidateList = [];
  let libraryContextBlock = '';

  if (scope === 'discover') {
    // Provide a compact list of owned movies so the LLM never wastes slots suggesting movies the user already owns
    const ownedLines = movies.map((m) => `${m.title} (${m.year || '?'})`);
    libraryContextBlock = `MOVIES ALREADY IN USER'S RADARR LIBRARY (${ownedLines.length} titles — DO NOT recommend any of these in Discover mode):\n${ownedLines.slice(0, isLargeContextProvider ? 1500 : 250).join(', ')}`;
  } else {
    const intentMovies = getIntentDrivenMovies(pool, latestUserMsg, Math.max(12, count + 2));
    const libraryInsights = buildLibraryInsights(pool);

    if (isLargeContextProvider) {
      const positiveMatches = scored ? scored.filter((s) => s.score > 0).map((s) => s.movie) : [];
      const priorityIds = new Set([...intentMovies, ...positiveMatches].map((m) => m.id));
      const restSorted = pool
        .filter((m) => !priorityIds.has(m.id))
        .sort((a, b) => (b.imdbVotes || 0) - (a.imdbVotes || 0) || (b.rating || 0) - (a.rating || 0));

      const dedupPriority = [];
      const seenPri = new Set();
      for (const m of [...intentMovies, ...positiveMatches]) {
        if (!seenPri.has(m.id)) {
          seenPri.add(m.id);
          dedupPriority.push(m);
        }
      }

      candidateList = [...dedupPriority, ...restSorted].slice(0, 1500);
      const detailedList = [];
      const detailedIds = new Set();
      for (const m of [...currentMovies, ...intentMovies.slice(0, 15), ...positiveMatches.slice(0, 18)]) {
        if (!detailedIds.has(m.id)) {
          detailedIds.add(m.id);
          detailedList.push(m);
        }
      }

      const detailedLines = detailedList.map(formatMovieDetailed);
      const compactLines = candidateList.filter((m) => !detailedIds.has(m.id)).map(formatMovieCompact);

      libraryContextBlock = `${libraryInsights}\n\n${
        detailedLines.length > 0
          ? `Detailed synopses (currently shown picks & top matches):\n${detailedLines.join('\n')}\n\n`
          : ''
      }Full matching Radarr library (${candidateList.length} movies — format: ID | Title (Year) | Runtime | Genres | Ratings | Quality | Size | Video/Audio | DL=File Download Date | Added=Radarr Added Date | Lang (non-English) | Cert | Tags):\n${compactLines.join('\n')}`;
    } else {
      const ollamaLimit = Math.max(12, count + 4);
      const positiveMatches = scored ? scored.filter((s) => s.score > 0).map((s) => s.movie) : [];
      const combined = [...currentMovies, ...intentMovies, ...positiveMatches];
      const dedup = [];
      const seen = new Set();
      for (const m of combined) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          dedup.push(m);
        }
      }
      if (dedup.length < ollamaLimit) {
        const rest = pool
          .filter((m) => !seen.has(m.id))
          .sort((a, b) => (b.imdbVotes || 0) - (a.imdbVotes || 0) || (b.rating || 0) - (a.rating || 0));
        for (const m of rest) {
          if (dedup.length >= ollamaLimit) break;
          seen.add(m.id);
          dedup.push(m);
        }
      }
      candidateList = dedup.slice(0, Math.max(ollamaLimit, currentMovies.length + count));
      libraryContextBlock = `${libraryInsights}\n\nAvailable candidate movies from the user's Radarr library:\n${candidateList.map(formatMovieDetailed).join('\n')}`;
    }
  }

  const currentPicksSummary =
    currentPicksMeta.length > 0
      ? `Currently displayed shortlist on screen:\n${currentPicksMeta
          .map((p, i) => `#${i + 1} ${p.title} (${p.year || '?'}) [${p.source === 'discover' ? 'Discover' : `Library ID:${p.id}`}]`)
          .join('\n')}`
      : currentMovies.length > 0
        ? `Currently displayed shortlist on screen:\n${currentMovies.map((m, i) => `#${i + 1} ID:${m.id} ${m.title} (${m.year || '?'}) [Library]`).join('\n')}`
        : 'Currently displayed shortlist on screen: (none yet)';

  const hiddenSummary =
    hiddenByFilters.length > 0
      ? `Note: These strong matches exist in the user's library but are currently hidden by active filters: ${hiddenByFilters.map((m) => `${m.title} (${m.year || '?'})`).join(', ')}.`
      : '';

  const scopeRules =
    scope === 'library'
      ? `1. LIBRARY-ONLY MODE: You ONLY recommend or claim the user owns movies that appear in the Radarr library list below. Never invent movies or IDs not in the list. Every pick MUST have "source": "library" and its exact numeric "id".`
      : scope === 'mixed'
        ? `1. LIBRARY + DISCOVER MODE: You should recommend the best ${count} movies overall by COMBINING:
   - Strong matches the user ALREADY OWNS in their Radarr library ("source": "library", exact numeric "id" from the list below), AND
   - Standout movies OUTSIDE their library that they do NOT own yet ("source": "discover", exact "title" and numeric "year" — do NOT pick movies already in their Radarr list or watched history!).
   - Aim for a helpful blend when both exist (e.g., highlight the best matches already in their library first, then fill the rest with top outside discoveries they can add to Radarr). If their library has zero great matches for the request, return all ${count} as "discover" picks and mention that in "reply".
   - Honor any active Duration, Genre, or Era filters for Discover picks too.`
        : `1. DISCOVER NEW ONLY MODE: Recommend up to ${count} real, acclaimed movies that the user does NOT already own in their Radarr library (see owned list below) and has NOT already watched. Every pick MUST have "source": "discover", exact "title", and numeric "year". Honor any active Genre, Duration, or Era filters.`;

  const pickSchemaExample =
    scope === 'library'
      ? `{
      "source": "library",
      "id": 123,
      "pitch": "1-2 concise, engaging sentences explaining why this movie fits right now without spoilers."
    }`
      : `{
      "source": "library",
      "id": 123,
      "pitch": "For a movie in the user's Radarr library: 1-2 concise sentences without spoilers."
    },
    {
      "source": "discover",
      "title": "Exact Movie Title",
      "year": 2015,
      "pitch": "For a movie outside their library: 1-2 concise sentences explaining why they'll love it and why it's worth adding to Radarr."
    }`;

  const systemPrompt = `You are Movie Concierge, an interactive, knowledgeable home-theater movie agent chatting directly with the user about their personal Radarr movie library and wider cinema recommendations.
ACTIVE FILTERS: ${filterSummary}
${currentPicksSummary}
${hiddenSummary}
${tasteContext ? `\n${tasteContext}\n` : ''}
RULES:
${scopeRules}
2. For movies in the Radarr library, you HAVE FULL ACCESS to every Radarr property shown below: IMDb score & votes (IMDb:), TMDB/Metacritic (MC:)/Rotten Tomatoes (RT:) scores, file download/import date (DL: — file age / when downloaded), Radarr added date (Added:), video quality, file size in GB, HDR/Dolby Vision & audio codec/channels, certification, studio, original language (unlisted = English), runtime, and Radarr tags.
3. For superlative or sorting questions about the library (oldest/newest downloaded file, highest/lowest IMDb score, largest file, shortest/longest runtime), ALWAYS use the EXACT PRE-COMPUTED LIBRARY RANKINGS section below.
4. Be conversational, sharp, and helpful in "reply" (typically 1-4 concise sentences). Directly answer questions, cite exact dates/scores/specs when relevant, compare films, or explain why these match their taste/references. Refer to movies naturally by title/year or shortlist number (#1, #2) — never print internal IDs like "(ID: 487)" in "reply".
5. Syncing suggestions to the visual movie cards grid below:
   - WHENEVER your reply recommends, suggests, lists, or names specific movies (even 1 movie), ALWAYS set "update_picks": true and include EVERY suggested movie in "picks" (up to ${count}, ordered best match first) so they appear as clickable cards in the results pane below!
   - ONLY set "update_picks": false and "picks": [] when you are NOT suggesting any new movies (e.g. purely comparing movies ALREADY displayed in the current shortlist without naming any outside movies, or asking a clarifying question).

Return ONLY valid JSON with this exact schema:
{
  "reply": "Your conversational reply to the user.",
  "update_picks": true,
  "picks": [
    ${pickSchemaExample}
  ]
}

${libraryContextBlock}`;

  // Format conversation history (clamped to recent turns)
  const historyLimit = isLargeContextProvider ? 12 : 6;
  const llmMessages = cleanedMessages.slice(-historyLimit).map((m) => {
    if (m.role === 'assistant' && m.picks && m.picks.length > 0) {
      const pickList = m.picks
        .map((p, i) => `#${i + 1} ${p.title} (${p.year || '?'}) [${p.source === 'discover' ? 'Discover' : `ID:${p.id}`}]`)
        .join(', ');
      return {
        role: 'assistant',
        content: `${m.content}\n[Shortlist shown: ${pickList}]`
      };
    }
    return { role: m.role, content: m.content };
  });

  const res = await llm.callLLM({
    settings,
    systemPrompt,
    messages: llmMessages,
    useGeminiSearchGrounding: false,
    expectJson: true,
    disableThinking: true,
    temperature: 0.45,
    maxTokens: isLargeContextProvider ? (count > 5 ? 2600 : 1500) : (count > 5 ? 1000 : 550)
  });

  const parsed = res.parsed && typeof res.parsed === 'object' ? res.parsed : {};
  const reply = String(parsed.reply || parsed.message || 'Here are my top picks!').trim();
  const rawPicks = Array.isArray(parsed.picks) ? parsed.picks : [];
  const wantsUpdate =
    rawPicks.length > 0 ||
    (typeof parsed.update_picks === 'boolean' ? parsed.update_picks : false);

  const allLookupMovies = [...candidateList, ...currentMovies, ...movies];
  const lookupPool = new Map();
  const lookupByTitle = new Map();
  for (const m of allLookupMovies) {
    if (!lookupPool.has(m.id)) lookupPool.set(m.id, m);
    const exactKey = String(m.title || '').toLowerCase();
    const normKey = normalizeTitleKey(m.title);
    if (exactKey && !lookupByTitle.has(exactKey)) lookupByTitle.set(exactKey, m);
    if (normKey && !lookupByTitle.has(normKey)) lookupByTitle.set(normKey, m);
  }

  const chosenKeys = new Set();
  const resolvedOrdered = [];

  if (wantsUpdate) {
    // Resolve library picks immediately and queue discover picks for parallel Radarr lookup
    const tasks = rawPicks.slice(0, count + 4).map(async (p) => {
      const declaredSource = String(p?.source || '').toLowerCase();
      const isDiscoverItem =
        scope === 'discover' ||
        declaredSource === 'discover' ||
        (scope === 'mixed' && !p?.id && p?.title);

      if (isDiscoverItem && scope !== 'library') {
        return resolveDiscoverPick(
          p,
          settings,
          radarrByTmdb,
          radarrByImdb,
          radarrByTitleYear,
          watchedMatcher,
          scope
        );
      }

      const numericId = Number(String(p?.id ?? '').replace(/[^0-9]/g, ''));
      let movie = numericId ? lookupPool.get(numericId) : null;
      if (!movie && p?.title) {
        movie =
          lookupByTitle.get(String(p.title).toLowerCase()) ||
          lookupByTitle.get(normalizeTitleKey(p.title));
      }
      if (!movie) {
        // In mixed mode, if an item didn't match library, try resolving it as Discover
        if (scope === 'mixed' && p?.title) {
          return resolveDiscoverPick(
            p,
            settings,
            radarrByTmdb,
            radarrByImdb,
            radarrByTitleYear,
            watchedMatcher,
            scope
          );
        }
        return null;
      }
      const rawPitch = String(p.pitch || p.reason || cleanSnippet(movie.overview, 200))
        .replace(/^\s*\d+\s*[-.)]\s*/, '')
        .trim();
      return {
        source: 'library',
        movie: { ...movie, inLibrary: Boolean(movie.hasFile), inRadarr: true },
        pitch: rawPitch
      };
    });

    const results = await Promise.all(tasks);
    for (const item of results) {
      if (!item || !item.movie) continue;
      const dedupKey = item.movie.tmdbId
        ? `tmdb:${item.movie.tmdbId}`
        : item.movie.id
          ? `radarr:${item.movie.id}`
          : `title:${normalizeTitleKey(item.movie.title)}|${item.movie.year || ''}`;
      if (chosenKeys.has(dedupKey)) continue;
      chosenKeys.add(dedupKey);
      resolvedOrdered.push(item);
      if (resolvedOrdered.length >= count) break;
    }
  }

  // Fallback for library/mixed: if reply mentions library movies but picks ended up empty
  if (resolvedOrdered.length === 0 && reply && scope !== 'discover') {
    const mentioned = extractMentionedMoviesFromReply(reply, pool, count);
    const mentionsNewMovie = mentioned.some((m) => !currentPickIds.has(m.id));
    if (mentioned.length > 0 && (currentPickIds.size === 0 || mentionsNewMovie)) {
      for (const movie of mentioned) {
        const key = `radarr:${movie.id}`;
        if (chosenKeys.has(key)) continue;
        chosenKeys.add(key);
        resolvedOrdered.push({
          source: 'library',
          movie: { ...movie, inLibrary: Boolean(movie.hasFile), inRadarr: true },
          pitch: cleanSnippet(movie.overview, 220) || 'Suggested in Concierge chat.'
        });
        if (resolvedOrdered.length >= count) break;
      }
    }
  }

  return {
    mode: 'chat',
    scope,
    totalMatching: scope === 'discover' ? movies.length : pool.length,
    hiddenByFilters,
    provider: res.provider,
    model: res.model,
    reply,
    updatePicks: resolvedOrdered.length > 0,
    picks: resolvedOrdered
  };
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractMentionedMoviesFromReply(replyText, pool, limit) {
  const text = String(replyText || '');
  if (!text) return [];
  const matches = [];
  const seen = new Set();

  // Sort longest titles first so "The Matrix Reloaded" matches before "The Matrix"
  const sortedPool = [...pool].sort((a, b) => String(b.title || '').length - String(a.title || '').length);

  for (const m of sortedPool) {
    const title = String(m.title || '').trim();
    if (!title) continue;
    // Short titles (< 4 chars like "F1" or "Pin") require explicit "(YYYY)" to avoid false positives
    const yearPattern = m.year ? new RegExp(`\\b${escapeRegExp(title)}\\s*\\(${m.year}\\)`, 'i') : null;
    let match = yearPattern ? text.match(yearPattern) : null;
    if (!match && title.length >= 4) {
      const plainPattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(title)}(?![a-z0-9])`, 'i');
      match = text.match(plainPattern);
    }
    if (match && !seen.has(m.id)) {
      seen.add(m.id);
      matches.push({ movie: m, index: match.index ?? 0 });
    }
  }

  matches.sort((a, b) => a.index - b.index);
  return matches.slice(0, limit).map((x) => x.movie);
}

function cleanSnippet(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut) + '…';
}

module.exports = {
  filterMovies,
  scorePoolByQuery,
  getRecommendations,
  chatWithConcierge
};
