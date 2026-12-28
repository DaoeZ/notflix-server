/**
 * Notflix International Multi-Platform Top 10 Engine — 1:1 port of
 * NotflixTop10Ranker.kt & TmdbMetadataService.loadTop10 (Mobile & TV 1.0.10).
 *
 * Crosses three real-time signals in parallel:
 *   1. JustWatch regional TRENDING (titles actively streaming in the user's country)
 *   2. Trakt global trending momentum (/movies/trending & /shows/trending)
 *   3. Netflix official weekly country Top 10 (Tudum country page, shared 60-min cache)
 *      including TMDB title resolution for up to 5 Netflix hits absent from JustWatch.
 *
 * Enforces max 1 title per franchise/saga and caps single-platform exclusivity
 * (max 4/10) so the Top 10 stays balanced across Netflix, Prime Video, HBO Max,
 * Disney+, Apple TV+, SkyShowtime, Movistar Plus+, etc.
 */

export const DEFAULT_TRAKT_PUBLIC_CLIENT_ID =
  '3Mlaij0SYIv2a7KpuLjMepaoyllTJk8ddQ56jaMOH-A';
export const JUSTWATCH_URL = 'https://apis.justwatch.com/graphql';
export const MAX_EXCLUSIVE_PER_PLATFORM = 4;
export const NETFLIX_WEIGHT = 1.2;
const SIGNAL_TIMEOUT_MS = 4500;
const TUDUM_CACHE_TTL_MS = 60 * 60 * 1000;
const TRAKT_CACHE_TTL_MS = 30 * 60 * 1000;

export const TUDUM_COUNTRY_SLUGS = {
  ES: 'spain', MX: 'mexico', AR: 'argentina', CO: 'colombia',
  CL: 'chile', PE: 'peru', EC: 'ecuador', UY: 'uruguay',
  VE: 'venezuela', CR: 'costa-rica', DO: 'dominican-republic',
  US: 'united-states', GB: 'united-kingdom', CA: 'canada',
  FR: 'france', DE: 'germany', IT: 'italy', PT: 'portugal',
  BR: 'brazil', NL: 'netherlands', BE: 'belgium', CH: 'switzerland',
  AT: 'austria', PL: 'poland', SE: 'sweden', NO: 'norway',
  DK: 'denmark', FI: 'finland', IE: 'ireland', GR: 'greece',
  TR: 'turkey', RO: 'romania', CZ: 'czech-republic', HU: 'hungary',
  UA: 'ukraine', JP: 'japan', KR: 'south-korea', IN: 'india', PH: 'philippines',
  AU: 'australia', NZ: 'new-zealand', ZA: 'south-africa',
  SA: 'saudi-arabia', AE: 'united-arab-emirates', EG: 'egypt',
  ID: 'indonesia', MY: 'malaysia', SG: 'singapore', TH: 'thailand', VN: 'vietnam',
  HK: 'hong-kong', TW: 'taiwan', MA: 'morocco', IL: 'israel', PK: 'pakistan',
  NG: 'nigeria', KE: 'kenya',
};

const TUDUM_ENTITY_START = 'PulseTop10ItemEntity:top10-';
const TUDUM_ENTITY_RE = /^"PulseTop10ItemEntity:top10-[^"]*":\{"__typename":"PulseTop10ItemEntity"/;
const TUDUM_META_RE = /"weekEndDate":"([^"]+)","category":"(\w+)","weeklyRank":(\d+)/;
const TUDUM_TITLE_RE = /"title":"([^"]+)"/;

export function sagaKey(title) {
  const base = String(title || '').trim().split(/\s*[:\-–—]\s+/)[0] || '';
  return base.replace(/\s+(?:part\s+)?(?:\d+|[ivx]{2,4})$/i, '').trim().toLowerCase();
}

export function cleanNetflixTitle(raw) {
  return String(raw || '')
    .replace(/\\u0027|\\u2019|&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .trim()
    .replace(/:\s*(?:Season \d+|Limited Series|Part \d+|Volume \d+)$/i, '')
    .trim();
}

export function normalizePlatform(rawName) {
  const clean = String(rawName || '').trim().replace(/\s*Amazon Channel/gi, '').trim();
  const lower = clean.toLowerCase();
  if (lower.includes('netflix')) return 'Netflix';
  if (lower.includes('hbo') || lower === 'max' || lower.startsWith('max ')) return 'HBO Max';
  if (lower.includes('disney')) return 'Disney+';
  if (lower.includes('prime video') || lower.includes('amazon prime')) return 'Prime Video';
  if (lower.includes('apple tv')) return 'Apple TV+';
  if (lower.includes('skyshowtime') || lower.includes('sky showtime')) return 'SkyShowtime';
  if (lower.includes('movistar')) return 'Movistar Plus+';
  if (lower.includes('paramount')) return 'Paramount+';
  if (lower.includes('filmin')) return 'Filmin';
  if (lower.includes('atresplayer')) return 'Atresplayer';
  if (lower.includes('rtve')) return 'RTVE Play';
  if (lower.includes('crunchyroll')) return 'Crunchyroll';
  return clean;
}

export function recencyMultiplier(releaseYear, isTv, currentYear = new Date().getFullYear()) {
  if (!releaseYear || releaseYear <= 0) return isTv ? 1.0 : 0.9;
  const age = Math.max(0, currentYear - releaseYear);
  if (isTv) {
    if (age <= 2) return 1.1;
    if (age <= 8) return 1.0;
    return 0.55;
  }
  if (age <= 2) return 1.15;
  if (age <= 5) return 0.8;
  return 0.22;
}

export function parseNetflixTudumHtml(html) {
  const text = String(html || '');
  const entries = [];
  let pos = text.indexOf(TUDUM_ENTITY_START, 0);
  while (pos >= 0) {
    const start = pos - 1;
    pos = text.indexOf(TUDUM_ENTITY_START, pos + 1);
    if (start < 0) continue;
    const keyEnd = text.indexOf('"', start + 1);
    if (keyEnd < 0 || !text.startsWith(':{', keyEnd + 1)) continue;
    const chunk = text.slice(start, Math.min(text.length, start + 12_000))
      .replace(/\\"/g, '"')
      .slice(0, 6000);
    if (!TUDUM_ENTITY_RE.test(chunk)) continue;
    const meta = TUDUM_META_RE.exec(chunk);
    if (!meta) continue;
    const top10Idx = chunk.indexOf('"top10"');
    if (top10Idx < 0) continue;
    const tm = TUDUM_TITLE_RE.exec(chunk.slice(top10Idx));
    if (!tm) continue;
    const title = cleanNetflixTitle(tm[1]);
    if (!title) continue;
    entries.push({
      week: meta[1],
      cat: meta[2].toUpperCase(),
      rank: Number(meta[3]),
      title,
    });
  }
  if (entries.length === 0) return { movies: [], series: [] };
  const latestWeek = entries.map((e) => e.week).sort().pop();
  const extract = (cat) => {
    const seen = new Set();
    const out = [];
    for (const e of entries
      .filter((x) => x.week === latestWeek && x.cat === cat)
      .sort((a, b) => a.rank - b.rank)) {
      const sk = sagaKey(e.title) || e.title.toLowerCase();
      if (seen.has(sk)) continue;
      seen.add(sk);
      out.push(e.title);
      if (out.length >= 10) break;
    }
    return out;
  };
  return { movies: extract('MOVIES'), series: extract('SERIES') };
}

export function selectBalancedTop10(
  candidates,
  limit = 10,
  maxExclusivePerPlatform = MAX_EXCLUSIVE_PER_PLATFORM,
) {
  const byId = new Map();
  for (const c of candidates) {
    if (!c || !c.tmdbId) continue;
    const prev = byId.get(c.tmdbId);
    if (!prev || c.score > prev.score) byId.set(c.tmdbId, c);
  }
  const sorted = Array.from(byId.values()).sort((a, b) => b.score - a.score);

  const uniqueSaga = [];
  const seenSagas = new Set();
  for (const c of sorted) {
    const sk = sagaKey(c.title) || String(c.tmdbId);
    if (seenSagas.has(sk)) continue;
    seenSagas.add(sk);
    uniqueSaga.push(c);
  }

  const selected = [];
  const deferred = [];
  const exclusiveCounts = new Map();

  for (const c of uniqueSaga) {
    if (selected.length >= limit) break;
    const plats = Array.isArray(c.platforms) ? c.platforms : [];
    const exclusivePlatform = plats.length === 1 ? plats[0] : null;
    if (exclusivePlatform) {
      const count = exclusiveCounts.get(exclusivePlatform) || 0;
      if (count >= maxExclusivePerPlatform) {
        deferred.push(c);
        continue;
      }
      exclusiveCounts.set(exclusivePlatform, count + 1);
    }
    selected.push(c);
  }

  if (selected.length < limit && deferred.length > 0) {
    for (const c of deferred) {
      if (selected.length >= limit) break;
      selected.push(c);
    }
  }
  return selected;
}

/**
 * Pure ranking core (100% unit-testable, exact Mobile & TV NotflixTop10Ranker formula).
 */
export async function computeRankedTop10Ids({
  jwItems = [],
  traktScores = new Map(),
  netflixTitles = [],
  isTv = false,
  currentYear = new Date().getFullYear(),
  resolveTmdbIdByTitle = async () => null,
}) {
  if (jwItems.length < 5 && netflixTitles.length === 0) return [];

  const byTmdb = new Map();
  const sagaToTmdb = new Map();
  const totalJw = Math.max(1, jwItems.length);

  jwItems.forEach((item, rank) => {
    const jwScore = (jwItems.length - rank) / totalJw;
    const traktBoost = traktScores.get(item.tmdbId) || 0;
    const recency = recencyMultiplier(item.releaseYear, isTv, currentYear);
    byTmdb.set(item.tmdbId, {
      ...item,
      platforms: Array.isArray(item.platforms) ? [...item.platforms] : [],
      score: (jwScore + traktBoost) * recency,
    });
    const sk = sagaKey(item.title);
    if (sk && !sagaToTmdb.has(sk)) sagaToTmdb.set(sk, item.tmdbId);
    const osk = sagaKey(item.originalTitle);
    if (osk && !sagaToTmdb.has(osk)) sagaToTmdb.set(osk, item.tmdbId);
  });

  // Fuse Netflix weekly country Top 10: boost matching JustWatch titles & queue up to 5 missing
  const unresolvedNetflix = [];
  netflixTitles.forEach((title, rank) => {
    const nfBoost = NETFLIX_WEIGHT * (Math.max(1, 10 - rank) / 10);
    const sk = sagaKey(title);
    const existingId = sk ? sagaToTmdb.get(sk) : undefined;
    if (existingId && byTmdb.has(existingId)) {
      const cur = byTmdb.get(existingId);
      const plats = cur.platforms.includes('Netflix')
        ? cur.platforms
        : [...cur.platforms, 'Netflix'];
      byTmdb.set(existingId, { ...cur, score: cur.score + nfBoost, platforms: plats });
    } else if (unresolvedNetflix.length < 5) {
      unresolvedNetflix.push({ rank, title });
    }
  });

  // Resolve up to 5 Netflix Tudum titles absent from JustWatch (concurrency 3)
  if (unresolvedNetflix.length > 0) {
    const resolved = [];
    for (let i = 0; i < unresolvedNetflix.length; i += 3) {
      const batch = unresolvedNetflix.slice(i, i + 3);
      const hits = await Promise.all(
        batch.map(async ({ rank, title }) => {
          try {
            const id = await resolveTmdbIdByTitle(title);
            return id && id > 0 ? { rank, title, id } : null;
          } catch {
            return null;
          }
        }),
      );
      for (const h of hits) if (h) resolved.push(h);
    }

    for (const { rank, title, id } of resolved) {
      const nfBoost = NETFLIX_WEIGHT * (Math.max(1, 10 - rank) / 10);
      if (byTmdb.has(id)) {
        const cur = byTmdb.get(id);
        const plats = cur.platforms.includes('Netflix')
          ? cur.platforms
          : [...cur.platforms, 'Netflix'];
        byTmdb.set(id, { ...cur, score: cur.score + nfBoost, platforms: plats });
      } else {
        byTmdb.set(id, {
          tmdbId: id,
          title,
          platforms: ['Netflix'],
          score: nfBoost + (traktScores.get(id) || 0),
        });
      }
    }
  }

  return selectBalancedTop10(Array.from(byTmdb.values()), 10, MAX_EXCLUSIVE_PER_PLATFORM).map(
    (c) => c.tmdbId,
  );
}

/**
 * Exact parity with Mobile TmdbMetadataService.completeTop10:
 * ranked items first, then regional popular fallback, deduplicated by id and sagaKey.
 */
export function completeTop10Results(ranked, popular, limit = 10) {
  const seenIds = new Set();
  const seenSagas = new Set();
  const out = [];
  for (const item of [...ranked, ...popular]) {
    if (!item || !item.id || !item.poster_path) continue;
    if (seenIds.has(item.id)) continue;
    const title = item.title || item.name || '';
    const sk = sagaKey(title) || String(item.id);
    if (seenSagas.has(sk)) continue;
    seenIds.add(item.id);
    seenSagas.add(sk);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

// ============================================================================
// Network fetchers with shared in-flight deduplication & caching
// ============================================================================

const tudumCache = new Map();
const tudumInFlight = new Map();
const traktCache = new Map();
const traktInFlight = new Map();

export async function fetchJustWatchTrending(region, lang2, objectType, fetchImpl = fetch) {
  const query = `query {
    popularTitles(country: ${region}, first: 35, sortBy: TRENDING, filter: {objectTypes: [${objectType}]}) {
      edges {
        node {
          content(country: ${region}, language: "${lang2}") {
            title
            originalTitle
            originalReleaseYear
            externalIds { tmdbId }
          }
          offers(country: ${region}, platform: WEB) {
            monetizationType
            package { clearName }
          }
        }
      }
    }
  }`;
  try {
    const r = await fetchImpl(JUSTWATCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Notflix-Web/1.0' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(SIGNAL_TIMEOUT_MS),
    });
    if (!r.ok) return [];
    const data = await r.json();
    const edges = data?.data?.popularTitles?.edges || [];
    const out = [];
    for (const e of edges) {
      const node = e?.node;
      const content = node?.content;
      const tmdbId = Number(content?.externalIds?.tmdbId);
      if (!tmdbId || !content?.title) continue;
      const plats = new Set();
      for (const o of node?.offers || []) {
        if (['FLATRATE', 'FREE', 'ADS'].includes(o?.monetizationType)) {
          const name = String(o?.package?.clearName || '').trim();
          if (name) plats.add(normalizePlatform(name));
        }
      }
      if (plats.size === 0) continue;
      out.push({
        tmdbId,
        title: String(content.title),
        originalTitle: content.originalTitle ? String(content.originalTitle) : '',
        releaseYear: Number(content.originalReleaseYear || 0) || null,
        platforms: Array.from(plats),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function fetchTraktTrendingScores(
  kind,
  traktClientId = DEFAULT_TRAKT_PUBLIC_CLIENT_ID,
  fetchImpl = fetch,
) {
  const key = kind === 'shows' ? 'shows' : 'movies';
  const cached = traktCache.get(key);
  if (cached && Date.now() - cached.ts < TRAKT_CACHE_TTL_MS) return cached.scores;

  if (traktInFlight.has(key)) return traktInFlight.get(key);

  const clientId = String(traktClientId || '').trim() || DEFAULT_TRAKT_PUBLIC_CLIENT_ID;
  const work = (async () => {
    try {
      const r = await fetchImpl(`https://api.trakt.tv/${key}/trending?limit=50`, {
        headers: {
          'trakt-api-version': '2',
          'trakt-api-key': clientId,
          'User-Agent': 'Notflix-Web/1.0',
        },
        signal: AbortSignal.timeout(SIGNAL_TIMEOUT_MS),
      });
      if (!r.ok) return new Map();
      const arr = await r.json();
      if (!Array.isArray(arr) || arr.length === 0) return new Map();
      const objKey = key === 'shows' ? 'show' : 'movie';
      const total = Math.max(1, arr.length);
      const scores = new Map();
      arr.forEach((el, idx) => {
        const tmdbId = Number(el?.[objKey]?.ids?.tmdb || 0);
        if (tmdbId > 0 && !scores.has(tmdbId)) {
          scores.set(tmdbId, (total - idx) / total);
        }
      });
      if (scores.size > 0) {
        traktCache.set(key, { ts: Date.now(), scores });
      }
      return scores;
    } catch {
      return new Map();
    } finally {
      traktInFlight.delete(key);
    }
  })();

  traktInFlight.set(key, work);
  return work;
}

export async function fetchNetflixWeeklyCountry(region, fetchImpl = fetch) {
  const slug = TUDUM_COUNTRY_SLUGS[region];
  if (!slug) return { movies: [], series: [] };

  const cached = tudumCache.get(region);
  if (cached && Date.now() - cached.ts < TUDUM_CACHE_TTL_MS) return cached.lists;

  if (tudumInFlight.has(region)) return tudumInFlight.get(region);

  const work = (async () => {
    try {
      const r = await fetchImpl(`https://www.netflix.com/tudum/top10/${slug}`, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Notflix/1.0',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(SIGNAL_TIMEOUT_MS),
      });
      if (!r.ok) return { movies: [], series: [] };
      const html = await r.text();
      const lists = parseNetflixTudumHtml(html);
      if (lists.movies.length > 0 || lists.series.length > 0) {
        tudumCache.set(region, { ts: Date.now(), lists });
        if (tudumCache.size > 24) {
          tudumCache.delete(tudumCache.keys().next().value);
        }
      }
      return lists;
    } catch {
      return { movies: [], series: [] };
    } finally {
      tudumInFlight.delete(region);
    }
  })();

  tudumInFlight.set(region, work);
  return work;
}

export async function fetchRegionalTop10({
  isTv,
  region,
  lang,
  tmdbApiKey,
  traktClientId,
  fetchImpl = fetch,
}) {
  if (!tmdbApiKey) return [];
  const lang2 = String(lang || 'es-ES').slice(0, 2).toLowerCase() || 'en';
  const endpoint = isTv ? 'tv' : 'movie';
  const searchEndpoint = isTv ? 'search/tv' : 'search/movie';

  const [jwItems, traktScores, tudum] = await Promise.all([
    fetchJustWatchTrending(region, lang2, isTv ? 'SHOW' : 'MOVIE', fetchImpl),
    fetchTraktTrendingScores(isTv ? 'shows' : 'movies', traktClientId, fetchImpl),
    fetchNetflixWeeklyCountry(region, fetchImpl),
  ]);
  const netflixTitles = isTv ? tudum.series : tudum.movies;

  const rankedIds = await computeRankedTop10Ids({
    jwItems,
    traktScores,
    netflixTitles,
    isTv,
    resolveTmdbIdByTitle: async (query) => {
      const r = await fetchImpl(
        `https://api.themoviedb.org/3/${searchEndpoint}?api_key=${encodeURIComponent(tmdbApiKey)}&query=${encodeURIComponent(query)}&language=en-US&page=1`,
        { signal: AbortSignal.timeout(3500) },
      );
      if (!r.ok) return null;
      const d = await r.json();
      const hit = Array.isArray(d?.results) ? d.results.find((x) => Number(x?.id) > 0) : null;
      return hit ? Number(hit.id) : null;
    },
  });

  // Hydrate ranked IDs in parallel (preserving exact ranked order)
  const hydrated =
    rankedIds.length >= 5
      ? (
          await Promise.all(
            rankedIds.map(async (id) => {
              try {
                const r = await fetchImpl(
                  `https://api.themoviedb.org/3/${endpoint}/${id}?api_key=${encodeURIComponent(tmdbApiKey)}&language=${encodeURIComponent(lang)}`,
                  { signal: AbortSignal.timeout(4500) },
                );
                if (!r.ok) return null;
                const d = await r.json();
                if (!d?.id || !d?.poster_path) return null;
                return {
                  id: d.id,
                  title: d.title,
                  name: d.name,
                  overview: d.overview,
                  poster_path: d.poster_path,
                  backdrop_path: d.backdrop_path,
                  release_date: d.release_date,
                  first_air_date: d.first_air_date,
                  vote_average: d.vote_average,
                  genre_ids: Array.isArray(d.genres) ? d.genres.map((g) => g.id) : [],
                  media_type: endpoint,
                };
              } catch {
                return null;
              }
            }),
          )
        ).filter(Boolean)
      : [];

  if (hydrated.length >= 10) return hydrated.slice(0, 10);

  // Regional popular completion (exact parity with Mobile TmdbMetadataService.loadTop10)
  let popular = [];
  try {
    const params = new URLSearchParams({
      api_key: tmdbApiKey,
      language: lang,
      page: '1',
      sort_by: 'popularity.desc',
      include_adult: 'false',
      watch_region: region,
      vote_count_gte: '35',
    });
    params.delete('vote_count_gte');
    params.set('vote_count.gte', '35');
    if (!isTv) {
      params.set('region', region);
      params.set('primary_release_date.gte', '2024-01-01');
    } else {
      params.set('without_genres', '10763,10764,10766,10767');
    }
    const r = await fetchImpl(
      `https://api.themoviedb.org/3/discover/${endpoint}?${params.toString()}`,
      { signal: AbortSignal.timeout(4500) },
    );
    if (r.ok) {
      const d = await r.json();
      popular = (Array.isArray(d?.results) ? d.results : [])
        .filter((x) => x?.id && x?.poster_path)
        .map((x) => ({ ...x, media_type: endpoint }));
    }
  } catch {}

  return completeTop10Results(hydrated, popular, 10);
}
