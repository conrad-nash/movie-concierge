function decodeEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml, sourceLabel) {
  const items = [];
  const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    const block = m[1];
    const title = decodeEntities((block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const link = decodeEntities((block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || '');
    const pubDate = decodeEntities((block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i) || [])[1] || '');
    const desc = decodeEntities((block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i) || [])[1] || '');
    const source = decodeEntities((block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || sourceLabel);
    if (!title) continue;
    items.push({
      title,
      url: link,
      source: source || sourceLabel,
      published: pubDate ? pubDate.slice(0, 16) : '',
      snippet: desc && desc !== title ? desc.slice(0, 220) : ''
    });
  }
  return items;
}

async function fetchText(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'MovieConcierge/1.0 (+personal-home-media-server)'
      },
      signal: controller.signal
    });
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoogleNews(query) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  const xml = await fetchText(url, 8000);
  if (!xml) return [];
  return parseRssItems(xml, 'Google News');
}

async function fetchBingNews(query) {
  const url = `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss`;
  const xml = await fetchText(url, 8000);
  if (!xml) return [];
  return parseRssItems(xml, 'Bing News');
}

async function fetchWikipediaFilmInfo(title, year) {
  try {
    const searchQuery = `${title} ${year || ''} film`.trim();
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchQuery)}&srlimit=3&format=json`;
    const searchRaw = await fetchText(searchUrl, 8000);
    if (!searchRaw) return null;
    const searchData = JSON.parse(searchRaw);
    const hits = searchData?.query?.search || [];
    if (hits.length === 0) return null;

    const titleLower = title.toLowerCase();
    const best =
      hits.find((h) => h.title.toLowerCase().includes(titleLower) && h.title.toLowerCase().includes('film')) ||
      hits.find((h) => h.title.toLowerCase().includes(titleLower)) ||
      hits[0];

    const pageUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=plain&titles=${encodeURIComponent(best.title)}&format=json`;
    const pageRaw = await fetchText(pageUrl, 8000);
    if (!pageRaw) return null;
    const pageData = JSON.parse(pageRaw);
    const pages = pageData?.query?.pages || {};
    const page = Object.values(pages)[0];
    if (!page || !page.extract) return null;

    const fullText = page.extract;
    const lead = fullText.slice(0, 900);
    // Grab Release / Home media section if present
    const releaseMatch = fullText.match(/(?:^|\n)(Release|Home media|Distribution)[\s\S]{0,1200}/i);
    const homeMediaMatch = fullText.match(/(?:^|\n)(Home media)[\s\S]{0,900}/i);

    let summary = lead;
    if (releaseMatch) summary += '\n\n' + releaseMatch[0].trim();
    if (homeMediaMatch && (!releaseMatch || !releaseMatch[0].includes(homeMediaMatch[0].slice(0, 40)))) {
      summary += '\n\n' + homeMediaMatch[0].trim();
    }

    return {
      title: `Wikipedia: ${best.title}`,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(best.title.replace(/ /g, '_'))}`,
      source: 'Wikipedia',
      published: '',
      snippet: summary.slice(0, 1800)
    };
  } catch {
    return null;
  }
}

function relevanceScore(item, movieTitle) {
  const hay = `${item.title} ${item.snippet} ${item.source}`.toLowerCase();
  const titleWords = movieTitle
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 2);

  let score = 0;
  if (hay.includes(movieTitle.toLowerCase())) score += 8;
  else {
    const matched = titleWords.filter((w) => hay.includes(w)).length;
    if (titleWords.length > 0 && matched === 0) return -10;
    score += matched * 2;
  }

  const discKeywords = [
    '4k', 'uhd', 'blu-ray', 'bluray', 'physical', 'disc', 'disk',
    'criterion', 'steelbook', 'arrow video', 'shout factory', 'vinegar syndrome',
    'home media', 'home video', 'dvd', 'collector', 'boutique', 'blu-ray.com'
  ];
  for (const kw of discKeywords) {
    if (hay.includes(kw)) score += 4;
  }
  const streamingKeywords = ['netflix', 'prime video', 'apple tv', 'disney+', 'hulu', 'streaming', 'theatrical'];
  for (const kw of streamingKeywords) {
    if (hay.includes(kw)) score += 2;
  }
  return score;
}

async function searchPhysicalRelease(movie) {
  const title = movie.title;
  const year = movie.year || '';
  const q1 = `"${title}" ${year} (4K OR "blu-ray" OR "physical release" OR Criterion OR steelbook)`;
  const q2 = `"${title}" ${year} (blu-ray.com OR "physical media" OR "home video" OR "4K release" OR disc)`;
  const q3 = `"${title}" ${year} 4K blu-ray release`;

  const [gn1, gn2, bing, wiki] = await Promise.all([
    fetchGoogleNews(q1),
    fetchGoogleNews(q2),
    fetchBingNews(q3),
    fetchWikipediaFilmInfo(title, year)
  ]);

  const seen = new Set();
  const combined = [];
  const minPubYear = year ? Number(year) - 1 : 0;
  for (const item of [...gn1, ...gn2, ...bing]) {
    const key = item.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    if (minPubYear && item.published) {
      const mYear = item.published.match(/\b(20\d\d)\b/);
      if (mYear && Number(mYear[1]) < minPubYear) continue;
    }
    const score = relevanceScore(item, title);
    if (score >= 4) {
      combined.push({ ...item, _score: score });
    }
  }

  combined.sort((a, b) => b._score - a._score);
  const topNews = combined.slice(0, 10).map(({ _score, ...rest }) => rest);

  return {
    wikipedia: wiki,
    news: topNews
  };
}

module.exports = {
  searchPhysicalRelease
};
