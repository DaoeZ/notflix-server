// Only public catalog endpoints. Never share searches, account data or session parameters.
const publicPath = /^(?:(?:movie|tv)\/(?:\d+(?:\/(?:images|external_ids|videos|keywords|release_dates|content_ratings|recommendations|season\/\d+))?|popular|top_rated|now_playing|upcoming|on_the_air|airing_today)|person\/\d+|find\/tt\d+|discover\/(?:movie|tv)|trending\/(?:movie|tv|all)\/(?:day|week))$/;
const publicAppend = new Set(['credits', 'combined_credits', 'images', 'recommendations', 'videos', 'release_dates', 'content_ratings']);

export function tmdbCacheKey(path, query) {
  if (!publicPath.test(path)) return null;
  for (const name of query.keys()) {
    if (!/^(language|region|page|include_image_language|include_adult|external_source|append_to_response|sort_by|watch_region|with_[a-z_]+|without_[a-z_]+|(?:air_date|first_air_date|primary_release_date|release_date|vote_count|vote_average|certification)(?:\.(?:gte|lte))?|certification_country|year|primary_release_year)$/.test(name)) return null;
  }
  if (query.getAll('append_to_response').some(v => v.split(',').some(k => !publicAppend.has(k)))) return null;
  const params = new URLSearchParams(query);
  params.sort();
  return path + '?' + params;
}

export function createTmdbCache({ maxEntries = 256, maxBytes = 24 * 1024 * 1024,
  ttl = 10 * 60_000, staleMs = 5 * 60_000, now = Date.now } = {}) {
  const values = new Map();
  const pending = new Map();
  let bytes = 0;

  function remove(key) {
    const entry = values.get(key);
    if (entry) {
      bytes -= entry.size;
      values.delete(key);
    }
  }

  function refresh(key, load) {
    const request = Promise.resolve().then(load).then(result => {
      if (result.status !== 200) return result;
      const body = JSON.parse(result.data);
      if (!body || typeof body !== 'object' || body.success === false) throw new Error('Invalid TMDB response');
      const size = Buffer.byteLength(result.data) + Buffer.byteLength(key);
      if (size > maxBytes) return result;
      remove(key);
      values.set(key, { result, size, expires: now() + ttl });
      bytes += size;
      while (values.size > maxEntries || bytes > maxBytes) remove(values.keys().next().value);
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  return async function read(key, load) {
    if (!key) return { ...await load(), cache: 'BYPASS' };
    const entry = values.get(key);
    const age = entry ? now() - entry.expires : Infinity;
    if (entry && age < staleMs) {
      values.delete(key);
      values.set(key, entry);
      if (age >= 0 && !pending.has(key) && now() >= (entry.retryAt ?? 0)) {
        entry.retryAt = now() + 30_000;
        refresh(key, load).catch(() => {});
      }
      return { ...entry.result, cache: age < 0 ? 'HIT' : 'STALE' };
    }
    remove(key);
    const active = pending.get(key);
    return { ...await (active || refresh(key, load)), cache: active ? 'SHARED' : 'MISS' };
  };
}
