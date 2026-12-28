/** Nuvio plugins: reads the repositories of the account and runs their plugins, each one in its own isolated worker. */
import { Worker } from 'node:worker_threads';

const REPOSITORY_TTL_MS = 6 * 60 * 60 * 1000; // as the apps
const MAX_CACHED_FILES = 600;
const MAX_RESULTS = 300;
const PLATFORM = 'android'; // plugins say where they work; this one runs them as the phone app does

const text = (value, max = 1000) => (typeof value === 'string' || typeof value === 'number') && !String(value).includes('[object')
  ? String(value).trim().slice(0, max) : '';

export function normalizeRepositoryUrl(raw) {
  const url = new URL(String(raw || '').trim());
  if (!/^https?:$/.test(url.protocol)) throw new Error('Invalid repository address');
  url.hash = '';
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/manifest.json') ? path : `${path}/manifest.json`;
  return url.href;
}

/** Plugins of a repository that can run here, as the apps list them. */
export function readRepository(manifestUrl, manifest) {
  if (!manifest?.name || !Array.isArray(manifest.scrapers)) throw new Error('Invalid repository');
  const has = (list) => Array.isArray(list) && list.some((name) => String(name).toLowerCase() === PLATFORM);
  return manifest.scrapers
    .filter((s) => s?.id && s.name && s.filename && s.enabled !== false
      && (!s.supportedPlatforms?.length || has(s.supportedPlatforms)) && !has(s.disabledPlatforms))
    .map((s) => ({
      id: `${manifestUrl.toLowerCase()}:${s.id}`,
      name: text(s.name, 80),
      types: (Array.isArray(s.supportedTypes) ? s.supportedTypes : ['movie', 'tv']).map((type) => String(type).toLowerCase()),
      codeUrl: /^https?:\/\//.test(s.filename) ? s.filename
        : `${manifestUrl.split('?')[0].replace(/\/manifest\.json$/, '')}/${String(s.filename).replace(/^\/+/, '')}`,
    }));
}

const isSeries = (type) => /^(tv|series|show|other)$/.test(type);

/** The apps' toStreamItem, in the shape the web gives to add-on sources. */
export function toStreams(results) {
  if (!Array.isArray(results)) return [];
  return results.slice(0, MAX_RESULTS).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const url = text(item.url?.url ?? item.url, 16_384);
    const magnet = /^magnet:/i.test(url);
    const infoHash = (magnet ? /btih:([0-9a-f]{40})/i.exec(url)?.[1] : text(item.infoHash))?.toLowerCase();
    // Protected videos need the app's player
    if (item.behaviorHints?.clearKeys || (magnet ? !infoHash : !/^https?:\/\//i.test(url) && !infoHash)) return [];
    const headers = Object.fromEntries(Object.entries(item.headers && typeof item.headers === 'object' ? item.headers : {})
      .map(([name, value]) => [name.trim(), text(value, 8192)])
      .filter(([name, value]) => name && value && !/^range$/i.test(name)));
    const details = [item.quality, item.size, item.language].map((value) => text(value, 80)).filter(Boolean).join(' • ');
    const title = text(item.title);
    const name = text(item.name) || title;
    const subtitles = (Array.isArray(item.subtitles) ? item.subtitles : [])
      .filter((s) => /^https?:\/\//i.test(s?.url || ''))
      .map((s) => ({ url: String(s.url), lang: text(s.language, 40) || 'und' }));
    return [{
      name,
      // The web reads quality, size and languages from here
      title: [title !== name && title, details].filter(Boolean).join('\n') || name,
      ...(infoHash ? { infoHash } : { url }),
      ...(magnet ? { sources: new URL(url).searchParams.getAll('tr').map((t) => `tracker:${t}`) } : {}),
      ...(Object.keys(headers).length ? { behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } } } : {}),
      ...(subtitles.length ? { subtitles } : {}),
    }];
  });
}

function runPlugin(workerData, timeoutMs, signal, onLog) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./pluginWorker.mjs', import.meta.url), {
      workerData: { ...workerData, debug: Boolean(onLog) },
      env: {},
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    let ended = false;
    const finish = (action, value) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      // The place is free only when its thread is gone
      void worker.terminate().finally(() => action(value));
    };
    const stop = () => finish(reject, new Error('Cancelled'));
    const timer = setTimeout(() => finish(reject, new Error('Timeout')), timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    worker.on('message', ({ result, error, log }) => {
      if (log) return onLog(log);
      if (error !== undefined) return finish(reject, new Error(error));
      try { finish(resolve, JSON.parse(result)); } catch (e) { finish(reject, e); }
    });
    worker.on('error', (error) => finish(reject, error));
    worker.on('exit', () => finish(reject, new Error('The plugin stopped')));
    if (signal?.aborted) stop();
  });
}

export function createPluginHost({ fetchText, maxParallel = 6, timeoutMs = 60_000, onLog } = {}) {
  const files = new Map(); // url -> { at, text }
  let running = 0;
  const queue = [];

  function read(url) {
    const known = files.get(url);
    if (known && Date.now() - known.at < REPOSITORY_TTL_MS) return known.text;
    const entry = { at: Date.now(), text: fetchText(url) };
    files.delete(url);
    files.set(url, entry);
    if (files.size > MAX_CACHED_FILES) files.delete(files.keys().next().value);
    entry.text.catch(() => { if (files.get(url) === entry) files.delete(url); });
    return entry.text;
  }

  async function inTurn(task, signal) {
    if (running >= maxParallel) await new Promise((go) => queue.push(go));
    else running++;
    try {
      if (signal?.aborted) throw new Error('Cancelled');
      return await task();
    } finally {
      const next = queue.shift();
      if (next) next();
      else running--;
    }
  }

  async function open(raw) {
    const manifestUrl = normalizeRepositoryUrl(raw);
    const manifest = JSON.parse(await read(manifestUrl));
    return { manifestUrl, manifest, plugins: readRepository(manifestUrl, manifest) };
  }

  return {
    /** What each repository has, without running anything. */
    list: (repositories) => Promise.all(repositories.map(async (raw) => {
      try {
        const { manifestUrl, manifest, plugins } = await open(raw);
        return {
          repository: manifestUrl, name: text(manifest.name, 80), version: text(manifest.version, 20),
          plugins: plugins.map(({ id, name, types }) => ({ id, name, types })),
        };
      } catch (error) {
        return { repository: raw, plugins: [], error: String(error?.message || error).slice(0, 200) };
      }
    })),

    /**
     * Runs every plugin of `repositories`, except those in `skip`, and calls `emit` as each one ends:
     * `{ plugins: [{id, name}] }`, `{ id, streams }`, `{ id, error }` or `{ repository, error }`.
     */
    async search({ repositories, skip = [], type, tmdbId, season = null, episode = null }, emit, signal) {
      const series = isSeries(type);
      await Promise.all([...new Set(repositories)].map(async (raw) => {
        let plugins;
        try {
          plugins = (await open(raw)).plugins
            .filter((p) => p.types.some((t) => isSeries(t) === series && (series || t === type)) && !skip.includes(p.id));
        } catch (error) {
          return void emit({ repository: raw, error: String(error?.message || error) });
        }
        emit({ plugins: plugins.map(({ id, name }) => ({ id, name })) });
        await Promise.all(plugins.map((plugin) => inTurn(async () => {
          const code = await read(plugin.codeUrl);
          const mediaType = !series ? type : plugin.types.includes('series') && season != null && episode != null ? 'series' : 'tv';
          const call = { tmdbId: String(tmdbId), mediaType, season, episode };
          return toStreams(await runPlugin({ code, call, scraperId: plugin.id }, timeoutMs, signal, onLog && ((line) => onLog(plugin.name, line))));
        }, signal).then((streams) => emit({ id: plugin.id, streams }), (error) => emit({ id: plugin.id, error: String(error?.message || error).slice(0, 200) }))));
      }));
    },
  };
}
