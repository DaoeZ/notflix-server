import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import { createTmdbCache, tmdbCacheKey } from './tmdbCache.js';
import { createMediaRelay } from './mediaRelay.js';
import { createPluginHost } from './pluginHost.js';
import { previewSegment } from './previewSegment.js';
import { startSelfUpdate } from './selfUpdate.js';
import { onRequestGet as matchRelayGet, onRequestPost as matchRelayPost } from '../functions/api/match.js';
import { onRequestPost as simklPost } from '../functions/api/simkl/[[action]].js';
import { extractYoutubeTrailerNative, warmYoutubeConfig } from './youtubeTrailer.js';
import { fetchRegionalTop10 } from './top10Ranker.js';
import {
  assertPublicDnsAndUrl,
  getFfmpegUrlArgs,
  isAllowedCorsOrigin as checkAllowedCorsOrigin,
  isAllowedHostHeader,
  isSafePublicHttpUrl,
  headersForHost,
  pinUrlForFfmpeg,
  pinnedSingleHopFetch,
  readBoundedBuffer,
  safeFetchPublic,
  sanitizeDirectMediaContentType,
  sanitizeFfmpegHeaders,
  sanitizeProxyContentType,
} from './urlSafety.js';
import {
  ALLOWED_TV_REMOTE_ACTIONS,
  createDirectTokenStore,
  createHlsSessionManager,
  createP2pSessionRegistry,
  createProbeCache,
  createResolveCache,
  createSubtitleCache,
  createThumbQueue,
  detectWorkingHwEncoder,
  forwardTvBridgeRequest,
  hashHeaders,
  initHwEncoderWithRetry,
  isLoopbackRemoteAddress,
  sweepOrphanDirs,
} from './mediaManager.js';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

function resolveWritableWorkDir(subName) {
  const candidates = [
    path.join(os.tmpdir(), subName),
    path.join(os.tmpdir(), `${subName}-local`),
    path.join(ROOT_DIR, '.notflix-cache', subName),
    path.join(process.cwd(), '.notflix-cache', subName),
  ];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probeDir = path.join(dir, `.probe-${process.pid}-${Date.now()}`);
      fs.mkdirSync(probeDir, { recursive: true });
      fs.rmSync(probeDir, { recursive: true, force: true });
      return dir;
    } catch {}
  }
  return path.join(os.tmpdir(), subName);
}

const HLS_ROOT = resolveWritableWorkDir('notflix-web-hls');
const P2P_ROOT = resolveWritableWorkDir('notflix-web-p2p');
const THUMBS_ROOT = resolveWritableWorkDir('notflix-web-thumbs');
const PORT = Number(process.env.PORT || 3100);
const SERVER_VERSION = '1.2.6';
const SERVER_START_MS = Date.now();
const APP_CSP_HEADER =
  "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; script-src 'self' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data: blob:; media-src 'self' https: http: blob: data:; font-src 'self' data:; frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com https://player.vimeo.com; connect-src 'self' https: http: wss: ws: blob:;";
const PROXY_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Frame-Options': 'DENY',
};
const DISALLOWED_PROXY_DESTS = new Set([
  'document',
  'iframe',
  'frame',
  'fencedframe',
  'object',
  'embed',
  'script',
  'style',
]);

// Load public Nuvio/Supabase client config from local.properties if present (never logged)
function readPropertiesFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    result[key] = val;
  }
  return result;
}

const tvWorkProps = readPropertiesFile(
  path.resolve(ROOT_DIR, '..', 'NotflixTV-work', 'local.properties'),
);
const mobileWorkProps = readPropertiesFile(
  path.resolve(ROOT_DIR, '..', 'Notflix-mobile-work', 'mobile', 'local.properties'),
);
const tvProps = readPropertiesFile(
  path.resolve(ROOT_DIR, '..', 'NuvioTV', 'local.properties'),
);
const desktopProps = readPropertiesFile(
  path.resolve(ROOT_DIR, '..', 'Notflix-desktop-work', 'local.properties'),
);
const localProps = readPropertiesFile(path.join(ROOT_DIR, 'local.properties'));
const props = { ...tvProps, ...mobileWorkProps, ...tvWorkProps, ...desktopProps, ...localProps };

// Also read official public Nuvio Supabase URL + publishable anon key from generated runtime-config if present
function readGeneratedSupabaseConfig() {
  const candidates = [
    path.resolve(
      ROOT_DIR,
      '..',
      'Notflix-desktop-work',
      'composeApp',
      'build',
      'generated',
      'runtime-config',
      'kotlin',
      'com',
      'nuvio',
      'app',
      'core',
      'network',
      'SupabaseConfig.kt',
    ),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    const urlMatch = text.match(/const\s+val\s+URL\s*=\s*"([^"]+)"/);
    const keyMatch = text.match(/const\s+val\s+ANON_KEY\s*=\s*"([^"]+)"/);
    return {
      url: urlMatch ? urlMatch[1].trim() : '',
      anonKey: keyMatch ? keyMatch[1].trim() : '',
    };
  }
  return { url: '', anonKey: '' };
}

const genSupabase = readGeneratedSupabaseConfig();

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  props.SUPABASE_URL ||
  props.NUVIO_SUPABASE_URL ||
  props['nuvio.supabase.url'] ||
  genSupabase.url ||
  'https://api.nuvio.tv';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  props.SUPABASE_ANON_KEY ||
  props.NUVIO_SUPABASE_ANON_KEY ||
  props['nuvio.supabase.anonKey'] ||
  genSupabase.anonKey ||
  '';
const TMDB_API_KEY =
  process.env.TMDB_API_KEY ||
  props.TMDB_API_KEY ||
  props['tmdb.api.key'] ||
  '';
const TRAKT_CLIENT_ID =
  process.env.TRAKT_CLIENT_ID ||
  props.TRAKT_CLIENT_ID ||
  '';
const TRAKT_CLIENT_SECRET =
  process.env.TRAKT_CLIENT_SECRET ||
  props.TRAKT_CLIENT_SECRET ||
  '';
const MDBLIST_CLIENT_ID =
  process.env.MDBLIST_CLIENT_ID ||
  props.MDBLIST_CLIENT_ID ||
  '';
const SIMKL_CLIENT_ID =
  process.env.SIMKL_CLIENT_ID ||
  props.SIMKL_CLIENT_ID ||
  '';

const EXTRA_ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function isAllowedCorsOrigin(origin) {
  return checkAllowedCorsOrigin(origin, EXTRA_ALLOWED_ORIGINS, PORT);
}

const app = express();
// 1. Strict Host-header DNS rebinding guard + baseline security headers + cross-site mutation guard
app.use((req, res, next) => {
  if (!isAllowedHostHeader(req.headers.host, PORT)) {
    return res.status(403).json({ error: 'Forbidden host header' });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const origin = String(req.headers.origin || '').trim();
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (origin && !isAllowedCorsOrigin(origin)) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }
    if (fetchSite === 'cross-site' && (!origin || !isAllowedCorsOrigin(origin))) {
      return res.status(403).json({ error: 'Forbidden cross-site mutation' });
    }
  }
  if (req.headers['access-control-request-private-network'] === 'true') {
    const origin = String(req.headers.origin || '').trim();
    if (!origin || isAllowedCorsOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
  }
  next();
});
// When the engine was last used, so an update never cuts a video. The tray and the web poll /api/health all the time.
let requestsInFlight = 0;
let lastUsedAt = Date.now();
app.use((req, res, next) => {
  if (req.path !== '/api/health') {
    requestsInFlight++;
    res.once('close', () => {
      requestsInFlight--;
      lastUsedAt = Date.now();
    });
  }
  next();
});
app.use(
  cors({
    origin: (origin, cb) => cb(null, isAllowedCorsOrigin(origin)),
    exposedHeaders: ['Content-Range','Accept-Ranges'],
  }),
);
app.use(express.json({ limit: '2mb' }));

// Detect H.264 hardware encoder (NVENC / QSV / AMF / VideoToolbox) once at startup
let detectedHwEncoder = null;
function toolCheck(name) {
  return new Promise(resolve => {
    const proc = spawn(name, ['-version'], {windowsHide:true,stdio:'ignore',timeout:5000});
    proc.once('error', () => resolve(false));
    proc.once('close', code => resolve(code === 0));
  });
}
const mediaTools = Promise.all([toolCheck('ffmpeg'),toolCheck('ffprobe')]);
void warmYoutubeConfig();
const torrentModule = import('webtorrent').then(mod=>mod.default || mod).catch(()=>null);
const hwEncoderInit = initHwEncoderWithRetry({
  retryDelayMs: 4000,
  onUpdate: (enc) => {
    detectedHwEncoder = enc;
  },
});
const hwEncoderReady = hwEncoderInit.initialPromise;

// Bloque 6 + Ola 3: Deduplicated URL resolver, ffprobe cache, opaque direct tokens,
// owner-scoped HLS (universal HW + HDR tonemap), subtitle LRU cache & thumb queue
const validateMediaUrl = (u) => assertPublicDnsAndUrl(u, { allowLocalP2pPort: PORT });
const directTokenStore = createDirectTokenStore({ maxEntries: 2500 });
const resolveCache = createResolveCache({
  validateUrl: validateMediaUrl,
  fetchImpl: (u, init) => pinnedSingleHopFetch(u, init, { allowLocalP2pPort: PORT }),
});
/** Reads a source; when its final link has expired, asks the original one for another. */
async function fetchMedia(url, sourceHeaders, init, opts) {
  const res = await safeFetchPublic(url, init, opts);
  if (![401, 403, 404, 410].includes(res.status)) return res;
  const fresh = await resolveCache.refresh(url, sourceHeaders).catch(() => null);
  if (!fresh) return res;
  try { await res.body?.cancel(); } catch {}
  return safeFetchPublic(fresh.url, { ...init, headers: { ...headersForHost(init.headers, url, fresh.url), ...fresh.headers } }, opts);
}
const mediaRelay = createMediaRelay({
  openUpstream: (url, headers, start, signal) => fetchMedia(url, headers, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      ...headers,
      ...(start === null ? {} : { Range: `bytes=${typeof start === 'number' ? `${start}-` : start}` }),
    },
    signal,
  }),
  isPaused: (sessionId) => hlsManager.isFarAhead(sessionId),
});
/** What FFmpeg opens for one image or subtitle track: playlists go through the relay, files directly. */
async function ffmpegInput(url, headers) {
  const validated = await validateMediaUrl(url);
  const playlist = mediaRelay.isHls(url, headers) ? await mediaRelay.url(url, headers) : null;
  if (playlist) return { url: playlist, headers: {} };
  const pinned = pinUrlForFfmpeg(url, validated);
  return { url: pinned.url, headers: { ...pinned.extraHeaders, ...headers } };
}
const probeCacheManager = createProbeCache({ maxConcurrent: 4, maxQueued: 16 });
const subtitleCache = createSubtitleCache({
  maxEntries: 24,
  ttlMs: 20 * 60 * 1000,
  timeoutMs: 25 * 1000,
});
const thumbQueue = createThumbQueue({ maxConcurrent: 4, maxQueued: 20 });

function sendCompressed(req, res, payload, contentType) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  if (contentType) res.setHeader('Content-Type', contentType);
  if (buf.byteLength >= 4096 && req.acceptsEncodings('gzip', 'identity') === 'gzip') {
    res.vary('Accept-Encoding');
    zlib.gzip(buf, { level: 4 }, (err, gz) => {
      if (res.writableEnded) return;
      if (err || !gz || gz.byteLength >= buf.byteLength) {
        res.send(buf);
      } else {
        res.setHeader('Content-Encoding', 'gzip');
        res.send(gz);
      }
    });
    return;
  }
  res.send(buf);
}
const hlsManager = createHlsSessionManager({
  hlsRoot: HLS_ROOT,
  resolveUrl: (u, hdrs) => resolveCache.resolve(u, hdrs),
  validateUrl: validateMediaUrl,
  getHwEncoder: () => detectedHwEncoder,
  getHasNvenc: () => detectedHwEncoder === 'nvenc',
  getCachedProbe: (u, hdrs) => probeCacheManager.getCached(u, hdrs),
  relay: mediaRelay,
});

function resolveTokenOrUrl(query) {
  const token = String(query?.token || '').trim();
  if (token) {
    const entry = directTokenStore.get(token);
    if (entry) return { url: entry.url, headers: entry.headers || {}, fromToken: true };
    return { url: '', headers: {}, fromToken: true, invalidToken: true };
  }
  const url = String(query?.url || '').trim();
  return { url, headers: {}, fromToken: false };
}

// 0. Health / Local Companion discovery endpoint (used by Cloudflare Pages hybrid mode & Notflix Server tray)
app.get('/api/health', async (_req, res) => {
  const [ffmpeg, ffprobe] = await mediaTools;
  const hwEncoder = detectedHwEncoder || await Promise.race([
    hwEncoderReady,
    new Promise((resolve) => setTimeout(() => resolve(detectedHwEncoder), 800)),
  ]);
  const p2p = typeof await torrentModule === 'function';
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    appName: 'Notflix Server',
    version: SERVER_VERSION,
    updateBlocked: selfUpdate.blocked(),
    engine: 'notflix-local',
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    port: PORT,
    uptimeSec: Math.max(0, Math.floor((Date.now() - SERVER_START_MS) / 1000)),
    ffmpeg: ffmpeg && ffprobe,
    ffprobe,
    hwEncoder,
    nvenc: hwEncoder === 'nvenc',
    p2p,
    activeHlsSessions: hlsManager.getActiveCount(),
    activeP2pTorrents: p2pRegistry.size(),
    serviceVersion: 4,
    pid: process.pid,
  });
});

// 0b. Local-only graceful shutdown endpoint for NotflixService.exe (strict loopback + exact-port origin guard)
app.post('/api/shutdown', (req, res) => {
  const remoteAddr = req.socket?.remoteAddress || '';
  const origin = String(req.headers.origin || '').trim().toLowerCase();
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const hasForwarded = Boolean(req.headers['x-forwarded-for']);
  const allowedExactOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
  const foreignOrigin = Boolean(origin && !allowedExactOrigins.has(origin));
  const isBrowserSimpleForm =
    Boolean(origin || fetchSite) &&
    (contentType === 'application/x-www-form-urlencoded' ||
      contentType === 'multipart/form-data' ||
      contentType === 'text/plain');
  if (!isLoopbackRemoteAddress(remoteAddr) || hasForwarded || foreignOrigin || isBrowserSimpleForm) {
    return res.status(403).json({ ok: false, error: 'Forbidden: loopback exact-origin only' });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, shuttingDown: true });
  setImmediate(() => {
    gracefulShutdown(0);
  });
});

// 0c. Safe LAN Bridge for Notflix TV Companion (Ola 4 — strict RFC1918 + ports 8097..8106 + 6-char code)
app.post('/api/tv/ping', async (req, res) => {
  const { host, port, code } = req.body || {};
  const result = await forwardTvBridgeRequest({
    endpoint: 'ping',
    method: 'GET',
    host,
    port,
    code,
    timeoutMs: 5000,
  });
  res.set('Cache-Control', 'no-store');
  return res.status(result.status).json(result.body);
});

app.post('/api/tv/cast', async (req, res) => {
  const {
    host,
    port,
    code,
    itemId,
    id,
    itemType,
    type,
    title,
    season,
    episode,
    positionMs,
    autoPlay,
  } = req.body || {};

  const resolvedItemId = String(itemId ?? id ?? '').trim();
  if (!resolvedItemId || resolvedItemId.length > 128) {
    return res.status(400).json({ ok: false, error: 'Falta itemId válido para enviar a TV' });
  }
  const resolvedItemType = String(itemType ?? type ?? 'movie').trim().slice(0, 32) || 'movie';
  const payload = {
    id: resolvedItemId,
    itemId: resolvedItemId,
    type: resolvedItemType,
    itemType: resolvedItemType,
  };
  if (typeof title === 'string' && title.trim()) {
    payload.title = title.trim().slice(0, 240);
  }
  if (season !== undefined && season !== null && Number.isInteger(Number(season)) && Number(season) >= 0) {
    payload.season = Number(season);
  }
  if (episode !== undefined && episode !== null && Number.isInteger(Number(episode)) && Number(episode) >= 0) {
    payload.episode = Number(episode);
  }
  if (positionMs !== undefined && positionMs !== null && Number.isFinite(Number(positionMs)) && Number(positionMs) >= 0) {
    payload.positionMs = Math.floor(Number(positionMs));
  }
  if (typeof autoPlay === 'boolean') {
    payload.autoPlay = autoPlay;
  }

  const result = await forwardTvBridgeRequest({
    endpoint: 'cast',
    method: 'POST',
    host,
    port,
    code,
    body: payload,
    timeoutMs: 5000,
  });
  res.set('Cache-Control', 'no-store');
  return res.status(result.status).json(result.body);
});

app.post('/api/tv/remote', async (req, res) => {
  const { host, port, code, action } = req.body || {};
  const cleanAction = String(action ?? '').trim().toLowerCase();
  if (!ALLOWED_TV_REMOTE_ACTIONS.has(cleanAction)) {
    return res.status(400).json({ ok: false, error: 'Acción de mando TV no permitida' });
  }
  const result = await forwardTvBridgeRequest({
    endpoint: 'remote',
    method: 'POST',
    host,
    port,
    code,
    body: { action: cleanAction },
    timeoutMs: 5000,
  });
  res.set('Cache-Control', 'no-store');
  return res.status(result.status).json(result.body);
});

app.post('/api/tv/search', async (req, res) => {
  const { host, port, code, query } = req.body || {};
  const cleanQuery = String(query ?? '').trim().slice(0, 200);
  if (!cleanQuery) {
    return res.status(400).json({ ok: false, error: 'Falta texto de búsqueda para TV' });
  }
  const result = await forwardTvBridgeRequest({
    endpoint: 'search',
    method: 'POST',
    host,
    port,
    code,
    body: { query: cleanQuery },
    timeoutMs: 5000,
  });
  res.set('Cache-Control', 'no-store');
  return res.status(result.status).json(result.body);
});

// 1. Public client config (NEVER exposes secrets like TRAKT_CLIENT_SECRET or TMDB_API_KEY)
app.get('/api/config', (_req, res) => {
  res.json({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    hasSupabase: Boolean(SUPABASE_URL && SUPABASE_ANON_KEY),
    hasTmdb: Boolean(TMDB_API_KEY),
    hasTrakt: Boolean(TRAKT_CLIENT_ID),
    hasMdbList: Boolean(MDBLIST_CLIENT_ID),
    hasSimkl: Boolean(SIMKL_CLIENT_ID),
    deploymentMode: 'local',
  });
});

// 1b. Trakt OAuth Device Code & Scrobble backend bridge (keeps TRAKT_CLIENT_SECRET server-side & avoids browser CORS)
app.post('/api/trakt/device/code', async (req, res) => {
  const clientId = String(req.body?.clientId || '').trim() || TRAKT_CLIENT_ID;
  if (!clientId) {
    return res.status(400).json({ error: 'TRAKT_CLIENT_ID no está configurado en local.properties ni en Ajustes.' });
  }
  try {
    const upstream = await fetch('https://api.trakt.tv/oauth/device/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId }),
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

app.post('/api/trakt/device/token', async (req, res) => {
  const deviceCode = String(req.body?.deviceCode || '').trim();
  const userClientId = String(req.body?.clientId || '').trim();
  const usingServerApp = !userClientId && Boolean(TRAKT_CLIENT_ID);
  const clientId = userClientId || TRAKT_CLIENT_ID;
  if (!deviceCode || !clientId) {
    return res.status(400).json({ error: 'Missing deviceCode or clientId' });
  }
  try {
    const payload = { code: deviceCode, client_id: clientId };
    if (usingServerApp && TRAKT_CLIENT_SECRET) {
      payload.client_secret = TRAKT_CLIENT_SECRET;
    }
    const upstream = await fetch('https://api.trakt.tv/oauth/device/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      return res.status(upstream.status).type('application/json').send(text);
    }
    const tok = JSON.parse(text);
    let username;
    if (tok.access_token) {
      try {
        const uRes = await fetch('https://api.trakt.tv/users/settings', {
          headers: {
            'Content-Type': 'application/json',
            'trakt-api-version': '2',
            'trakt-api-key': clientId,
            Authorization: `Bearer ${tok.access_token}`,
          },
        });
        if (uRes.ok) {
          const uData = await uRes.json();
          username = uData?.user?.username;
        }
      } catch {}
    }
    res.json({
      access_token: tok.access_token,
      refresh_token: tok.refresh_token,
      expires_in: tok.expires_in,
      created_at: tok.created_at,
      username,
      usedServerClient: usingServerApp,
    });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

app.post('/api/trakt/token/refresh', async (req, res) => {
  const refreshToken = String(req.body?.refreshToken || '').trim();
  const userClientId = String(req.body?.clientId || '').trim();
  const usingServerApp = !userClientId && Boolean(TRAKT_CLIENT_ID);
  const clientId = userClientId || TRAKT_CLIENT_ID;
  if (!refreshToken || !clientId) {
    return res.status(400).json({ error: 'Missing refreshToken or clientId' });
  }
  try {
    const payload = {
      refresh_token: refreshToken,
      client_id: clientId,
      grant_type: 'refresh_token',
      redirect_uri: 'urn:ietf:wg:oauth:2.0:oob',
    };
    if (usingServerApp && TRAKT_CLIENT_SECRET) {
      payload.client_secret = TRAKT_CLIENT_SECRET;
    }
    const upstream = await fetch('https://api.trakt.tv/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

app.post('/api/trakt/scrobble', async (req, res) => {
  const rawAction = String(req.body?.action || '').trim().toLowerCase();
  const action = rawAction === 'start' || rawAction === 'pause' || rawAction === 'stop' ? rawAction : 'stop';
  const accessToken = String(req.body?.accessToken || '').trim();
  const clientId = String(req.body?.clientId || '').trim() || TRAKT_CLIENT_ID;
  const body = req.body?.payload;
  if (!accessToken || !clientId || !body) {
    return res.status(400).json({ error: 'Missing Trakt scrobble fields' });
  }
  try {
    const upstream = await fetch(`https://api.trakt.tv/scrobble/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'trakt-api-version': '2',
        'trakt-api-key': clientId,
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    });
    res.status(upstream.status === 409 ? 200 : upstream.status).json({ ok: upstream.ok || upstream.status === 409 });
  } catch (e) {
    res.status(502).json({ error: String(e?.message || e) });
  }
});

// 1b-bis. Simkl PIN & scrobble bridge (same handler as Vercel api/simkl.js)
app.post(['/api/simkl/pin', '/api/simkl/pin/poll', '/api/simkl/scrobble'], async (req, res) => {
  try {
    const webReq = new Request(`http://${req.headers.host || `127.0.0.1:${PORT}`}${req.originalUrl}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: String(req.headers.origin || `http://127.0.0.1:${PORT}`),
      },
      body: JSON.stringify(req.body || {}),
    });
    const webRes = await simklPost({
      request: webReq,
      env: { SIMKL_CLIENT_ID },
      params: { action: req.path.slice('/api/simkl/'.length) },
    });
    res.status(webRes.status);
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.send(await webRes.text());
  } catch {
    res.status(502).json({ error: 'Simkl request failed' });
  }
});

// 1c. Dedicated MDBList endpoint (avoids leaking API keys in generic /api/proxy query logs)
app.post('/api/mdblist', async (req, res) => {
  const provider = req.body?.provider === 'imdb' || req.body?.provider === 'tmdb' ? req.body.provider : null;
  const mediaType = req.body?.mediaType === 'show' || req.body?.mediaType === 'movie' ? req.body.mediaType : null;
  const mediaId = String(req.body?.mediaId || '').trim();
  const apiKey = String(req.body?.apiKey || '').trim();
  if (!provider || !mediaType || !/^[a-zA-Z0-9_-]{2,32}$/.test(mediaId) || !apiKey) {
    return res.status(400).json({ error: 'Invalid MDBList parameters' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const target = `https://api.mdblist.com/${provider}/${mediaType}/${encodeURIComponent(mediaId)}?apikey=${encodeURIComponent(apiKey)}&append_to_response=keyword`;
    const upstream = await fetch(target, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await upstream.text();
    res.status(upstream.status).setHeader('Cache-Control', 'private, max-age=300').type('application/json').send(text);
  } catch {
    res.status(502).json({ error: 'MDBList request failed' });
  } finally {
    clearTimeout(timer);
  }
});

// 1d. Dedicated IntroDB segment submit proxy (keeps API key out of URL query logs, parity with Mobile SubmitIntroDialog)
app.post('/api/introdb', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  const imdbId = typeof req.body?.imdb_id === 'string' ? req.body.imdb_id.trim() : '';
  const segmentType = typeof req.body?.segment_type === 'string' ? req.body.segment_type.trim().toLowerCase() : '';
  const season = Number(req.body?.season);
  const episode = Number(req.body?.episode);
  const startSec = Number(req.body?.start_sec);
  const endSec = Number(req.body?.end_sec);

  if (!apiKey || apiKey.length > 256) {
    return res.status(400).json({ ok: false, error: 'Missing IntroDB API key' });
  }
  if (!/^tt\d{5,12}$/i.test(imdbId)) {
    return res.status(400).json({ ok: false, error: 'Invalid imdb_id' });
  }
  if (!['intro', 'recap', 'outro'].includes(segmentType)) {
    return res.status(400).json({ ok: false, error: 'Invalid segment_type' });
  }
  if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) {
    return res.status(400).json({ ok: false, error: 'Invalid season or episode' });
  }
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) {
    return res.status(400).json({ ok: false, error: 'Invalid start_sec / end_sec range' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const upstream = await fetch('https://api.introdb.app/submit', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        imdb_id: imdbId,
        season,
        episode,
        start_sec: Math.round(startSec * 100) / 100,
        end_sec: Math.round(endSec * 100) / 100,
        segment_type: segmentType,
      }),
      signal: controller.signal,
    });
    if (upstream.status === 200 || upstream.status === 201) {
      return res.json({ ok: true });
    }
    if (upstream.status === 401 || upstream.status === 403) {
      return res.status(upstream.status).json({ ok: false, error: 'Clave API de IntroDB inválida o sin permisos.' });
    }
    return res.status(upstream.status).json({ ok: false, error: `IntroDB respondió HTTP ${upstream.status}` });
  } catch {
    return res.status(502).json({ ok: false, error: 'No se pudo conectar con IntroDB.' });
  } finally {
    clearTimeout(timer);
  }
});

// 2. CORS proxy for Stremio addons (manifest, catalog, meta, stream, subtitles) — hardened SSRF, dedup, micro-cache, gzip & circuit breaker
const proxyHostHealth = new Map(); // host -> { failures, openUntil }
const proxyInFlight = new Map(); // targetUrl -> Promise<{ status, contentType, bodyBuf }>
const proxyStreamCache = new Map(); // targetUrl -> { ts, status, contentType, bodyBuf }
const proxyStaticCache = new Map(); // targetUrl -> { ts, status, contentType, bodyBuf }
const PROXY_CIRCUIT_COOLDOWN_MS = 90 * 1000;
const PROXY_STREAM_TIMEOUT_MS = 60 * 1000; // same as the phone and TV apps
const PROXY_STREAM_TTL_MS = 30 * 1000;
const PROXY_STATIC_TTL_MS = 180 * 1000;

function recordProxyFailure(hostKey, instantTrip = false) {
  const prev = proxyHostHealth.get(hostKey) || { failures: 0, openUntil: 0 };
  const failures = instantTrip ? 2 : prev.failures + 1;
  proxyHostHealth.set(hostKey, {
    failures,
    openUntil: failures >= 2 ? Date.now() + PROXY_CIRCUIT_COOLDOWN_MS : 0,
  });
}

app.get('/api/proxy', async (req, res) => {
  const origin = String(req.headers.origin || '').trim();
  const fetchMode = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
  const fetchDest = String(req.headers['sec-fetch-dest'] || '').trim().toLowerCase();
  if (fetchMode === 'navigate' || DISALLOWED_PROXY_DESTS.has(fetchDest)) {
    return res.status(403).json({ error: 'Direct navigation to proxy is forbidden' });
  }
  if (origin && !isAllowedCorsOrigin(origin)) {
    return res.status(403).json({ error: 'Cross-origin proxy access forbidden' });
  }

  const targetUrl = String(req.query.url || '').trim();
  if (!isSafePublicHttpUrl(targetUrl)) {
    return res.status(400).json({ error: 'Invalid or disallowed url parameter' });
  }
  const parsedTarget = new URL(targetUrl);
  const hostKey = parsedTarget.host.toLowerCase();
  const isStreamReq = parsedTarget.pathname.includes('/stream/');
  const isCacheableStatic =
    !isStreamReq &&
    (parsedTarget.pathname.includes('/catalog/') ||
      parsedTarget.pathname.includes('/meta/') ||
      parsedTarget.pathname.endsWith('/manifest.json'));

  const applyProxySecurityHeaders = () => {
    for (const [k, v] of Object.entries(PROXY_SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }
  };

  if (isStreamReq) {
    const cachedStream = proxyStreamCache.get(targetUrl);
    if (cachedStream && Date.now() - cachedStream.ts < PROXY_STREAM_TTL_MS) {
      applyProxySecurityHeaders();
      res.status(cachedStream.status);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Proxy-Cache', 'HIT');
      return sendCompressed(req, res, cachedStream.bodyBuf, cachedStream.contentType);
    }
    const health = proxyHostHealth.get(hostKey);
    if (health && health.openUntil > Date.now() && req.query.retry !== '1') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Proxy-Circuit', 'open');
      return res.status(503).json({ error: 'Addon host temporarily cooling down' });
    }
  } else if (isCacheableStatic) {
    const cachedStatic = proxyStaticCache.get(targetUrl);
    if (cachedStatic && Date.now() - cachedStatic.ts < PROXY_STATIC_TTL_MS) {
      applyProxySecurityHeaders();
      res.status(cachedStatic.status);
      res.setHeader('Cache-Control', 'public, max-age=120');
      res.setHeader('X-Proxy-Cache', 'HIT');
      return sendCompressed(req, res, cachedStatic.bodyBuf, cachedStatic.contentType);
    }
  }

  let work = proxyInFlight.get(targetUrl);
  if (!work) {
    work = (async () => {
      const controller = new AbortController();
      const timeoutMs = isStreamReq ? PROXY_STREAM_TIMEOUT_MS : 10000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const isWikimedia =
          parsedTarget.hostname === 'query.wikidata.org' ||
          parsedTarget.hostname.endsWith('.wikipedia.org');
        const upstream = await safeFetchPublic(targetUrl, {
          headers: {
            'User-Agent': isWikimedia
              ? 'NotflixWeb/1.0 (https://github.com/DaoeZ/notflix; personal-desktop-client)'
              : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: isWikimedia
              ? 'application/sparql-results+json, application/json;q=0.9'
              : 'application/json, text/plain, */*',
            'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
          },
          signal: controller.signal,
        });
        const contentType = sanitizeProxyContentType(upstream.headers.get('content-type'));
        const bodyBuf = await readBoundedBuffer(upstream, 10 * 1024 * 1024);
        const host = parsedTarget.host || 'unknown';
        if (!upstream.ok) {
          if (isStreamReq && (upstream.status >= 502 || upstream.status === 429) && ![504, 524].includes(upstream.status)) {
            // 504 and 524 mean the addon is slow, not down.
            // Cloudflare 520..530 means the addon tunnel/origin is offline -> open circuit immediately!
            recordProxyFailure(hostKey, upstream.status >= 520 && upstream.status <= 530);
          }
          console.warn(`[Notflix Web] Proxy upstream ${upstream.status} from ${host}`);
        } else {
          if (isStreamReq) {
            proxyHostHealth.delete(hostKey);
            console.log(`[Notflix Web] Stream proxy OK: ${host} (${bodyBuf.byteLength} bytes)`);
            if (bodyBuf.byteLength > 0 && bodyBuf.byteLength <= 1024 * 1024) {
              proxyStreamCache.set(targetUrl, { ts: Date.now(), status: upstream.status, contentType, bodyBuf });
              while (proxyStreamCache.size > 40) {
                const oldest = proxyStreamCache.keys().next().value;
                if (oldest) proxyStreamCache.delete(oldest);
                else break;
              }
            }
          } else if (isCacheableStatic && bodyBuf.byteLength > 0 && bodyBuf.byteLength <= 1024 * 1024) {
            proxyStaticCache.set(targetUrl, { ts: Date.now(), status: upstream.status, contentType, bodyBuf });
            while (proxyStaticCache.size > 80) {
              const oldest = proxyStaticCache.keys().next().value;
              if (oldest) proxyStaticCache.delete(oldest);
              else break;
            }
          }
        }
        return { ok: upstream.ok, status: upstream.status, contentType, bodyBuf };
      } catch (err) {
        const host = parsedTarget.host || 'unknown';
        const timedOut = controller.signal.aborted;
        if (isStreamReq && !timedOut && err?.statusCode !== 400 && err?.statusCode !== 413) {
          recordProxyFailure(hostKey, false);
        }
        console.warn(`[Notflix Web] Proxy error for ${host}: ${timedOut ? 'timeout' : err?.code || err?.name || 'failed'}`);
        if (timedOut) throw Object.assign(new Error('Addon took too long'), { statusCode: 504 });
        throw err;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      if (proxyInFlight.get(targetUrl) === work) proxyInFlight.delete(targetUrl);
    });
    proxyInFlight.set(targetUrl, work);
  }

  try {
    const out = await work;
    applyProxySecurityHeaders();
    res.status(out.status);
    res.setHeader('Cache-Control', !out.ok || isStreamReq ? 'no-store' : 'public, max-age=120');
    sendCompressed(req, res, out.bodyBuf, out.contentType);
  } catch (err) {
    if (!res.headersSent) {
      const code = [400, 413, 504].includes(err?.statusCode) ? err.statusCode : 502;
      res.status(code).json({ error: code === 413 ? 'Upstream response too large' : err?.message || 'Proxy fetch failed' });
    }
  }
});

// 3. Public TMDB metadata (shared within this local server only).
const readTmdb = createTmdbCache();
// Nuvio plugins. One answer for all of them, a line as each one ends: the browser only opens six connections here
const pluginHost = createPluginHost({
  fetchText: async (url) => {
    const upstream = await safeFetchPublic(url, { signal: AbortSignal.timeout(15_000) });
    if (!upstream.ok) throw new Error(`HTTP ${upstream.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of upstream.body) {
      size += chunk.byteLength;
      if (size > 5 * 1024 * 1024) throw new Error('File too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  },
});
const areRepositories = (list) => Array.isArray(list) && list.length > 0 && list.length <= 50 && list.every((r) => typeof r === 'string');
app.post('/api/plugins/list', async (req, res) => {
  const { repositories } = req.body || {};
  if (!areRepositories(repositories)) return res.status(400).json({ error: 'Invalid plugin list' });
  res.setHeader('Cache-Control', 'no-store');
  res.json(await pluginHost.list(repositories));
});
app.post('/api/plugins/streams', async (req, res) => {
  const { repositories, skip = [], type, tmdbId, season, episode } = req.body || {};
  const number = (value) => value == null || Number.isInteger(value);
  if (!areRepositories(repositories) || !Array.isArray(skip)
    || !/^(movie|series|tv)$/.test(type) || !/^\d{1,10}$/.test(String(tmdbId)) || !number(season) || !number(episode)) {
    return res.status(400).json({ error: 'Invalid plugin search' });
  }
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-store');
  res.flushHeaders();
  await pluginHost.search({ repositories, skip, type, tmdbId, season, episode }, (line) => {
    if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`);
  }, abort.signal);
  res.end();
});

app.get('/api/tmdb/{*tmdbPath}', async (req, res) => {
  if (!TMDB_API_KEY) return res.status(404).json({ error: 'TMDB key not configured' });
  const rawPath = req.params.tmdbPath;
  const tmdbPath = Array.isArray(rawPath) ? rawPath.join('/') : String(rawPath || '');
  const query = new URLSearchParams(req.query);
  query.delete('api_key');
  if (!query.has('language')) query.set('language', 'es-ES');
  const key = tmdbCacheKey(tmdbPath, query);
  query.set('api_key', TMDB_API_KEY);
  res.set('Cache-Control', 'no-store');
  try {
    const result = await readTmdb(key, async () => {
      const url = 'https://api.themoviedb.org/3/' + tmdbPath + '?' + query;
      const upstream = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      return { status: upstream.status, data: await upstream.text() };
    });
    res.set('X-TMDB-Cache', result.cache);
    if (result.status === 200 && ['HIT', 'MISS', 'SHARED'].includes(result.cache)) {
      res.set('Cache-Control', 'private, max-age=60');
    }
    res.status(result.status);
    sendCompressed(req, res, result.data, 'application/json; charset=utf-8');
  } catch {
    res.status(502).json({ error: 'TMDB request failed' });
  }
});

// 3b. Regional Multi-Platform Top 10 Engine — 1:1 port of NotflixTop10Ranker.kt (Mobile & TV 1.0.10)
// Crosses JustWatch regional TRENDING + Trakt global trending + Netflix Tudum official weekly Top 10
const top10Cache = new Map();
const top10InFlight = new Map();
const TOP10_CACHE_TTL_MS = 60 * 60 * 1000; // 60 min
const MAX_TOP10_CACHE_ENTRIES = 40;

app.get('/api/top10', async (req, res) => {
  const isTv = req.query.type === 'tv' || req.query.type === 'series';
  const region = String(req.query.region || 'ES').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'ES';
  const rawLang = String(req.query.lang || 'es-ES').trim();
  const lang = /^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i.test(rawLang) ? rawLang : 'es-ES';
  const cacheKey = `${isTv ? 'tv' : 'movie'}|${region}|${lang}`;

  const cached = top10Cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < TOP10_CACHE_TTL_MS) {
    return res.json({ results: cached.results });
  }

  try {
    let work = top10InFlight.get(cacheKey);
    if (!work) {
      work = fetchRegionalTop10({
        isTv,
        region,
        lang,
        tmdbApiKey: TMDB_API_KEY,
        traktClientId: TRAKT_CLIENT_ID,
      })
        .then((results) => {
          if (results.length >= 5) {
            top10Cache.delete(cacheKey);
            top10Cache.set(cacheKey, { ts: Date.now(), results });
            while (top10Cache.size > MAX_TOP10_CACHE_ENTRIES) {
              const oldest = top10Cache.keys().next().value;
              if (oldest) top10Cache.delete(oldest);
              else break;
            }
          }
          return results;
        })
        .finally(() => {
          if (top10InFlight.get(cacheKey) === work) top10InFlight.delete(cacheKey);
        });
      top10InFlight.set(cacheKey, work);
    }
    const results = await work;
    res.json({ results });
  } catch {
    res.json({ results: [] });
  }
});

// 4. Probe media streams with ffprobe (deduplicated in-flight + 10 min cache + opaque header token)
app.post('/api/media/probe', async (req, res) => {
  const { url, headers, ownerId, clientSessionId } = req.body || {};
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'Missing url' });
  try {
    await validateMediaUrl(url);
  } catch (err) {
    return res.status(err?.statusCode === 502 ? 502 : 400).json({ error: 'Invalid or disallowed url' });
  }
  const givenHeaders = headers && typeof headers === 'object' ? headers : {};
  try {
    const start = performance.now();
    const resolvedUrl = await resolveCache.resolve(url, givenHeaders);
    const reqHeaders = headersForHost(givenHeaders, url, resolvedUrl);
    const target = new URL(resolvedUrl);
    const hash = target.searchParams.get('infoHash')?.toLowerCase();
    const p2p = target.origin === 'http://127.0.0.1:' + PORT && target.pathname === '/api/p2p/stream'
      && /^[a-f0-9]{40}$/.test(hash || '');
    // Acquire metadata before the FFprobe byte-reading budget starts.
    if (p2p) {
      const p2pOwner =
        ownerId ||
        clientSessionId ||
        target.searchParams.get('ownerId') ||
        target.searchParams.get('clientSessionId') ||
        null;
      await ensureP2pTorrent(hash, (target.searchParams.get('tr') || '').split(',').filter(Boolean), p2pOwner);
      if (res.destroyed) return;
    }
    const resolved = performance.now();
    const resolvedValidated = await validateMediaUrl(resolvedUrl);
    const pinnedProbe = pinUrlForFfmpeg(resolvedUrl, resolvedValidated);
    const probeHeaders = { ...pinnedProbe.extraHeaders, ...reqHeaders };
    const direct = { url: pinnedProbe.url, headers: probeHeaders };
    const relayUrl = await mediaRelay.url(resolvedUrl, reqHeaders);
    const relayed = relayUrl ? { url: relayUrl, headers: {} } : direct;
    const info = await probeCacheManager.probe(resolvedUrl, reqHeaders, relayed).catch(async error => {
      // Reading it showed what it is: a playlist, or something the relay cannot serve (null)
      const nextUrl = relayUrl ? await mediaRelay.url(resolvedUrl, reqHeaders) : null;
      if (nextUrl === relayUrl) throw error;
      return probeCacheManager.probe(resolvedUrl, reqHeaders, nextUrl ? { url: nextUrl, headers: {} } : direct);
    }).catch(error => {
      if (p2p && error.message === 'PROBE_TIMEOUT') throw new Error('PROBE_P2P_TIMEOUT');
      throw error;
    });
    if (relayUrl) void mediaRelay.warmIndex(resolvedUrl, reqHeaders);
    const directToken = directTokenStore.issue(resolvedUrl, reqHeaders);
    // The web sends this address back with all the headers: if some are not for the final one, it keeps the first
    res.json({ ...info, resolvedUrl: reqHeaders === givenHeaders ? resolvedUrl : url, directToken, timing: {
      resolveMs: Math.round(resolved - start), probeMs: Math.round(performance.now() - resolved),
    } });
  } catch (err) {
    if (err?.statusCode === 400) {
      return res.status(400).json({ error: 'Invalid or disallowed media url' });
    }
    if (err?.statusCode === 503 || err?.message === 'PROBE_BUSY') {
      return res.status(503).json({ error: 'Too many concurrent probe requests', probeError: 'PROBE_BUSY' });
    }
    // Never leak raw URLs or stderr in probeError
    const safeCode = typeof err?.message === 'string' && /^PROBE_[A-Z0-9_]+$/.test(err.message)
      ? err.message
      : 'PROBE_FAILED';
    res.status(200).json({
      duration: 0,
      videoCodec: 'unknown',
      audioTracks: [],
      subtitleTracks: [],
      canDirectPlay: false,
      probeError: safeCode,
    });
  }
});

// 5b. Fast Thumbnail Preview Extractor for player seekbar hover (5s buckets + disk LRU + keyframe-only decode + priority queue — Mobile SeekThumbnailLoader parity)
const thumbCache = new Map();
const thumbInFlight = new Map();
const MAX_DISK_THUMB_TITLES = 20;

function thumbDiskDir(resolvedUrl) {
  const hash = crypto.createHash('sha256').update(resolvedUrl).digest('hex').slice(0, 20);
  return path.join(THUMBS_ROOT, hash);
}

function pruneThumbDiskDirs() {
  try {
    const entries = fs.readdirSync(THUMBS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(THUMBS_ROOT, d.name);
        try {
          return { full, mtime: fs.statSync(full).mtimeMs };
        } catch {
          return { full, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of entries.slice(MAX_DISK_THUMB_TITLES)) {
      try { fs.rmSync(stale.full, { recursive: true, force: true }); } catch {}
    }
  } catch {}
}

app.get('/api/media/thumb', async (req, res) => {
  const target = resolveTokenOrUrl(req.query);
  if (target.invalidToken) return res.status(404).end();
  const rawUrl = target.url;
  const reqHeaders = target.headers;
  const sec = Math.max(0, Math.round((Number(req.query.t) || 0) / 5) * 5);
  const priority = req.query.priority === 'low' ? 'low' : 'high';
  if (!isSafePublicHttpUrl(rawUrl, { allowLocalP2pPort: PORT })) {
    return res.status(400).end();
  }
  try {
    const local = await previewSegment(hlsManager, req.query.sid, sec);
    if (!local && req.query.local === '1') return res.status(204).end();
    res.set('X-Preview-Source', local ? 'segment' : 'remote');
    const resolvedUrl = local ? null : await resolveCache.resolve(rawUrl, reqHeaders);
    const resolvedThumbPinned = local
      ? null
      : await ffmpegInput(resolvedUrl, headersForHost(reqHeaders, rawUrl, resolvedUrl));
    const key = local ? 'session:' + req.query.sid + '|' + sec
      : resolvedUrl + '\0' + hashHeaders(reqHeaders) + '|' + sec;
    const cached = thumbCache.get(key);
    if (cached) {
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'public, max-age=3600');
      return res.send(cached);
    }

    // Persistent disk cache check (parity with Mobile SeekThumbnailLoader keptFolder)
    const diskDir = resolvedUrl ? thumbDiskDir(resolvedUrl) : null;
    const diskFile = diskDir ? path.join(diskDir, `t_${sec}.jpg`) : null;
    if (diskFile && fs.existsSync(diskFile)) {
      try {
        const diskBuf = fs.readFileSync(diskFile);
        if (diskBuf.length > 0) {
          thumbCache.set(key, diskBuf);
          res.set('X-Preview-Source', 'disk');
          res.set('Content-Type', 'image/jpeg');
          res.set('Cache-Control', 'public, max-age=3600');
          return res.send(diskBuf);
        }
      } catch {}
    }

    let promise = thumbInFlight.get(key);
    if (!promise) {
      promise = thumbQueue.enqueue(
        () => {
          const mergedHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
            ...(resolvedThumbPinned?.headers || {}),
          };
          const headerLines = sanitizeFfmpegHeaders(mergedHeaders);

          const runFfmpegThumb = (accurateFallback) =>
            new Promise((resolve, reject) => {
              const args = [
                '-hide_banner',
                '-loglevel', 'error',
                '-threads', '2',
                ...(local ? [
                  '-f', 'mpegts', '-i', local.path, '-ss', String(local.offset),
                ] : [
                  ...getFfmpegUrlArgs(resolvedThumbPinned?.url || resolvedUrl),
                  ...(headerLines ? ['-headers', `${headerLines}\r\n`] : []),
                  '-fflags', '+fastseek+discardcorrupt',
                  ...(accurateFallback ? [] : ['-skip_loop_filter', 'all', '-noaccurate_seek']),
                  '-ss', String(sec),
                  '-analyzeduration', accurateFallback ? '2000000' : '1000000',
                  '-probesize', accurateFallback ? '8000000' : '3000000',
                  '-i', resolvedThumbPinned?.url || resolvedUrl,
                ]),
                '-map', '0:V:0',
                '-an',
                '-sn',
                '-frames:v', '1',
                '-vf', 'scale=240:-2:flags=fast_bilinear',
                '-c:v', 'mjpeg',
                '-q:v', '6',
                '-f', 'image2pipe',
                'pipe:1',
              ];
              const proc = spawn('ffmpeg', args, { windowsHide: true });
              const chunks = [];
              proc.stderr.resume();
              const timer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch {}
                reject(new Error('THUMB_TIMEOUT'));
              }, 11000);
              proc.stdout.on('data', (c) => chunks.push(c));
              proc.on('error', () => { clearTimeout(timer); reject(new Error('THUMB_SPAWN_ERROR')); });
              proc.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0 && chunks.length > 0) {
                  resolve(Buffer.concat(chunks));
                } else {
                  reject(new Error('THUMB_FAILED'));
                }
              });
            });

          return runFfmpegThumb(false)
            .catch(() => (local ? Promise.reject(new Error('THUMB_FAILED')) : runFfmpegThumb(true)))
            .then((buf) => {
              thumbCache.set(key, buf);
              if (thumbCache.size > 320) {
                const first = thumbCache.keys().next().value;
                if (first) thumbCache.delete(first);
              }
              if (diskDir && diskFile) {
                try {
                  const isNewDir = !fs.existsSync(diskDir);
                  fs.mkdirSync(diskDir, { recursive: true });
                  fs.writeFileSync(diskFile, buf);
                  if (isNewDir) pruneThumbDiskDirs();
                } catch {}
              }
              return buf;
            });
        },
        { priority },
      ).finally(() => thumbInFlight.delete(key));
      thumbInFlight.set(key, promise);
    }

    const buf = await promise;
    if (res.writableEnded) return;
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(buf);
  } catch (err) {
    if (!res.headersSent) res.status(err?.statusCode === 400 ? 400 : 404).end();
  }
});

// 5. Start live FFmpeg HLS remux/transcode session (owner-scoped, isolated retries, sanitized errors)
app.post('/api/media/hls/start', async (req, res) => {
  const {
    url,
    startTime = 0,
    audioTrack = 0,
    videoCodec = 'unknown',
    isHdr,
    pixFmt,
    colorTransfer,
    headers = {},
    ownerId,
    generation,
    fastCopy,
    copyHevc,
    surround,
  } = req.body || {};

  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'Missing url' });
  try {
    await validateMediaUrl(url);
  } catch (err) {
    return res.status(err?.statusCode === 502 ? 502 : 400).json({
      error: 'Invalid or disallowed media url',
      code: 'HLS_INVALID_URL',
    });
  }

  const abortCtrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortCtrl.abort();
    }
  });

  const result = await hlsManager.startSession({
    url,
    startTime,
    audioTrack,
    videoCodec,
    isHdr,
    pixFmt,
    colorTransfer,
    headers: headers && typeof headers === 'object' ? headers : {},
    ownerId,
    generation,
    fastCopy: fastCopy === true,
    copyHevc: copyHevc === true,
    surround: surround === true,
    signal: abortCtrl.signal,
  });

  if (res.writableEnded) return;
  if (result.ok) {
    return res.json({
      sessionId: result.sessionId,
      playlistUrl: result.playlistUrl,
      startTime: result.startTime,
      fragmented: result.fragmented,
      encoder: result.encoder,
    });
  }
  return res.status(result.status || 500).json({
    error: result.error,
    code: result.code,
  });
});

app.post('/api/media/hls/stop', (req, res) => {
  const { sessionId, ownerId } = req.body || {};
  if (sessionId) hlsManager.stopSession(sessionId);
  else if (ownerId) hlsManager.stopOwnerSessions(ownerId);
  res.json({ ok: true });
});

app.get('/api/media/hls/:sessionId/:file', (req, res) => {
  const { sessionId, file } = req.params;
  if (!/^[a-f0-9]+$/i.test(sessionId) || !/^[a-zA-Z0-9._-]+$/.test(file)) {
    return res.status(400).end();
  }
  const filePath = hlsManager.getSessionFilePath(sessionId, file);
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).end();
  if (file.endsWith('.m3u8')) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
  } else if (/\.(ts|m4s|mp4)$/.test(file)) {
    res.setHeader('Content-Type', file.endsWith('.ts') ? 'video/mp2t' : 'video/mp4');
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
  fs.createReadStream(filePath).pipe(res);
});

// 6. Direct stream proxy with Range support, server-side header token & proper backpressure
app.get('/api/media/direct', async (req, res) => {
  const target = resolveTokenOrUrl(req.query);
  if (target.invalidToken) {
    return res.status(404).json({ error: 'Media token expired' });
  }
  const targetUrl = target.url;
  if (!isSafePublicHttpUrl(targetUrl, { allowLocalP2pPort: PORT })) {
    return res.status(400).json({ error: 'Invalid or disallowed media url' });
  }

  const upstreamAbort = new AbortController();
  let nodeStream = null;
  req.on('close', () => {
    upstreamAbort.abort();
    if (nodeStream) {
      try { nodeStream.destroy(); } catch {}
    }
  });

  try {
    const headers = { ...(target.headers || {}) };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetchMedia(targetUrl, target.headers, {
      headers,
      signal: upstreamAbort.signal,
    }, { allowLocalP2pPort: PORT });
    if (res.writableEnded || upstreamAbort.signal.aborted) {
      try { upstream.body?.cancel(); } catch {}
      return;
    }
    res.status(upstream.status);
    for (const [k, v] of Object.entries(PROXY_SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }
    res.setHeader('content-type', sanitizeDirectMediaContentType(upstream.headers.get('content-type')));
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (req.query.download === '1') {
      const safeName = String(req.query.filename || 'notflix-video.mp4')
        .replace(/[^a-zA-Z0-9._ -]/g, '_')
        .slice(0, 120);
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }
    if (!upstream.body) return res.end();
    nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => { if (!res.writableEnded) res.end(); });
    nodeStream.pipe(res);
  } catch (err) {
    if (!res.headersSent && !upstreamAbort.signal.aborted) {
      res.status(err?.statusCode === 400 ? 400 : 502).json({ error: 'Stream proxy error' });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

// 6b. Stream Speed Tester (downloads up to 4 MB / 3s to measure real Mbps — StreamSpeedTester.kt parity)
app.post('/api/media/speedtest', async (req, res) => {
  const targetUrl = String(req.body?.url || '').trim();
  if (!isSafePublicHttpUrl(targetUrl)) {
    return res.status(400).json({ error: 'Invalid or disallowed url' });
  }
  const sourceHeaders = req.body?.headers && typeof req.body.headers === 'object' ? req.body.headers : {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const start = Date.now();
    const upstream = await safeFetchPublic(targetUrl, {
      headers: { ...sourceHeaders, Range: 'bytes=0-4194303' },
      signal: controller.signal,
    });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: `HTTP ${upstream.status}` });
    }
    const reader = upstream.body?.getReader();
    let bytes = 0;
    const tFirst = Date.now();
    if (reader) {
      while (bytes < 4 * 1024 * 1024) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (Date.now() - start >= 3000) {
          reader.cancel().catch(() => {});
          break;
        }
      }
    }
    const elapsedSec = Math.max(0.15, (Date.now() - tFirst) / 1000);
    const mbps = Number(((bytes * 8) / (elapsedSec * 1_000_000)).toFixed(1));
    return res.json({ mbps, bytes, latencyMs: tFirst - start });
  } catch (err) {
    return res.status(502).json({ error: err?.message || 'Speed test failed' });
  } finally {
    clearTimeout(timer);
  }
});

// 7. Subtitle extractor / SRT-to-WebVTT converter
function srtToVtt(srtText) {
  const clean = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (clean.trimStart().startsWith('WEBVTT')) return clean;
  const converted = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${converted}`;
}

app.get('/api/media/subtitle', async (req, res) => {
  const target = resolveTokenOrUrl(req.query);
  if (target.invalidToken) return res.status(404).end();
  const url = target.url;
  const reqHeaders = target.headers || {};
  const track = req.query.track;
  if (!isSafePublicHttpUrl(url, { allowLocalP2pPort: PORT })) return res.status(400).end();

  // Embedded subtitle extraction from MKV/video via FFmpeg (LRU cache 24 tracks / 20 min TTL, 25s timeout)
  if (track !== undefined && track !== '') {
    const abortCtrl = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) abortCtrl.abort();
    });
    try {
      const resolvedSubUrl = await resolveCache.resolve(url, reqHeaders);
      if (abortCtrl.signal.aborted || res.writableEnded) return;
      const subPinned = await ffmpegInput(resolvedSubUrl, headersForHost(reqHeaders, url, resolvedSubUrl));
      const { vtt, cache } = await subtitleCache.extract({
        url: subPinned.url,
        headers: subPinned.headers,
        trackIndex: Number(track) || 0,
        signal: abortCtrl.signal,
      });
      if (res.writableEnded) return;
      for (const [k, v] of Object.entries(PROXY_SECURITY_HEADERS)) {
        res.setHeader(k, v);
      }
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('X-Subtitle-Cache', cache);
      res.setHeader('Cache-Control', 'private, max-age=1200');
      res.send(vtt);
    } catch (err) {
      if (res.writableEnded || err?.code === 'SUBTITLE_ABORTED') return;
      const status = err?.statusCode === 400 ? 400 : err?.code === 'SUBTITLE_TIMEOUT' ? 504 : 502;
      if (!res.headersSent) res.status(status).end();
    }
    return;
  }

  // External SRT / VTT URL
  try {
    const upstream = await safeFetchPublic(url, { signal: AbortSignal.timeout(12000) });
    const rawBuf = await readBoundedBuffer(upstream, 4 * 1024 * 1024);
    const text = rawBuf.toString('utf8');
    for (const [k, v] of Object.entries(PROXY_SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.send(srtToVtt(text));
  } catch (err) {
    const status = err?.statusCode === 400 ? 400 : err?.statusCode === 413 ? 413 : 502;
    res.status(status).end();
  }
});

// 7b. Native Trailer Resolver (TV InAppYouTubeExtractor InnerTube parity — ZERO yt-dlp needed, ZERO YouTube branding!)
const trailerUrlCache = new Map();
const TRAILER_TTL_MS = 25 * 60 * 1000;
const MAX_TRAILER_CACHE_ENTRIES = 120;

app.get('/api/media/trailer', async (req, res) => {
  const key = String(req.query.key || '').trim();
  if (!/^[a-zA-Z0-9_-]{6,20}$/.test(key)) {
    return res.status(400).json({ error: 'Invalid trailer key' });
  }
  const cached = trailerUrlCache.get(key);
  if (cached && Date.now() - cached.ts < TRAILER_TTL_MS) {
    return res.json(cached.data);
  }

  let directUrl = null;
  let hlsUrl = null;
  let clientUa =
    'Mozilla/5.0 (Linux; Android 12; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

  // 1. Primary: pure-HTTP InnerTube extraction (exact TV InAppYouTubeExtractor.kt parity, ~250ms)
  try {
    const native = await extractYoutubeTrailerNative(key);
    if (native) {
      directUrl = native.directUrl || null;
      hlsUrl = native.hlsUrl || null;
      if (native.streamUserAgent) clientUa = native.streamUserAgent;
    }
  } catch (err) {
    console.warn(`[Notflix Web] Trailer ${key} extractor error:`, err?.message || err);
  }

  // 2. Secondary fallback: yt-dlp if installed on the PC
  if (!directUrl && !hlsUrl) {
    const ytUrl = `https://www.youtube.com/watch?v=${key}`;
    directUrl = await new Promise((resolve) => {
      const proc = spawn(
        'yt-dlp',
        ['-f', 'best[ext=mp4][height<=1080]/best[ext=mp4]/best', '-g', '--no-warnings', ytUrl],
        { windowsHide: true },
      );
      let out = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve(null);
      }, 6000);
      proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
      proc.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        const firstLine = out.split(/\r?\n/).map((l) => l.trim()).find((l) => /^https?:\/\//i.test(l));
        resolve(code === 0 && firstLine ? firstLine : null);
      });
    });
  }

  const trailerHeaders = { 'User-Agent': clientUa };
  const directToken = directUrl ? directTokenStore.issue(directUrl, trailerHeaders) : null;
  const hlsToken = hlsUrl ? directTokenStore.issue(hlsUrl, trailerHeaders) : null;

  const payload = {
    key,
    directUrl: directUrl || null,
    streamUrl: directToken ? `/api/media/direct?token=${encodeURIComponent(directToken)}` : null,
    hlsUrl: hlsToken ? `/api/media/trailer-hls?token=${encodeURIComponent(hlsToken)}` : null,
    embedUrl: `https://www.youtube-nocookie.com/embed/${key}?autoplay=1&controls=0&modestbranding=1&iv_load_policy=3&rel=0&playsinline=1`,
  };
  console.log(`[Notflix Web] Trailer ${key}: hls=${Boolean(hlsToken)} mp4=${Boolean(directToken)}`);
  if (directToken || hlsToken) {
    trailerUrlCache.delete(key);
    trailerUrlCache.set(key, { ts: Date.now(), data: payload });
    while (trailerUrlCache.size > MAX_TRAILER_CACHE_ENTRIES) {
      const oldest = trailerUrlCache.keys().next().value;
      if (oldest) trailerUrlCache.delete(oldest);
      else break;
    }
  }
  // Never HTTP-cache payloads containing ephemeral in-memory directTokenStore tokens across server restarts
  res.setHeader('Cache-Control', 'no-store');
  res.json(payload);
});

// 7c. YouTube HLS Manifest Rewriter so native <video> + hls.js plays crisp 1080p trailers with audio & zero CORS/403
app.get('/api/media/trailer-hls', async (req, res) => {
  const target = resolveTokenOrUrl(req.query);
  if (target.invalidToken || !target.url || !isSafePublicHttpUrl(target.url)) {
    return res.status(404).end();
  }
  try {
    const upstream = await safeFetchPublic(target.url, {
      headers: target.headers || {},
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) return res.status(upstream.status).end();
    const manifestBuf = await readBoundedBuffer(upstream, 2 * 1024 * 1024);
    const manifest = manifestBuf.toString('utf8');
    const base = new URL(target.url);

    const rewriteUri = (rawUri) => {
      const abs = new URL(rawUri, base).toString();
      if (!isSafePublicHttpUrl(abs)) return rawUri;
      const tok = directTokenStore.issue(abs, target.headers || {});
      const isPlaylist =
        /\.m3u8(\?|$)/i.test(abs) &&
        !/\/file\/seg\./i.test(abs) &&
        !abs.includes('/videoplayback/');
      return isPlaylist
        ? `/api/media/trailer-hls?token=${encodeURIComponent(tok)}`
        : `/api/media/direct?token=${encodeURIComponent(tok)}`;
    };

    const rewritten = manifest
      .split(/\r?\n/)
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewriteUri(uri)}"`);
        }
        return rewriteUri(trimmed);
      })
      .join('\n');

    for (const [k, v] of Object.entries(PROXY_SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(rewritten);
  } catch (err) {
    if (!res.headersSent) res.status(err?.statusCode === 413 ? 413 : 502).end();
  }
});

// 7c. Zero-login HTTP Match Relay (exact parity with Vercel api/match.js)
app.get('/api/match', async (req, res) => {
  try {
    const fullUrl = `http://${req.headers.host || `127.0.0.1:${PORT}`}${req.originalUrl}`;
    const webReq = new Request(fullUrl, {
      method: 'GET',
      headers: {
        origin: String(req.headers.origin || `http://127.0.0.1:${PORT}`),
        referer: String(req.headers.referer || `http://127.0.0.1:${PORT}/`),
        'sec-fetch-site': String(req.headers['sec-fetch-site'] || 'same-origin'),
      },
    });
    const webRes = await matchRelayGet({ request: webReq });
    res.status(webRes.status);
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.send(await webRes.text());
  } catch {
    res.status(500).json({ error: 'Match relay read failed' });
  }
});

app.post('/api/match', async (req, res) => {
  try {
    const fullUrl = `http://${req.headers.host || `127.0.0.1:${PORT}`}${req.originalUrl}`;
    const webReq = new Request(fullUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: String(req.headers.origin || `http://127.0.0.1:${PORT}`),
        referer: String(req.headers.referer || `http://127.0.0.1:${PORT}/`),
        'sec-fetch-site': String(req.headers['sec-fetch-site'] || 'same-origin'),
      },
      body: JSON.stringify(req.body || {}),
    });
    const webRes = await matchRelayPost({ request: webReq });
    res.status(webRes.status);
    webRes.headers.forEach((v, k) => res.setHeader(k, v));
    res.send(await webRes.text());
  } catch {
    res.status(500).json({ error: 'Match relay write failed' });
  }
});

// 7d. Local Notflix Match Room Relay (SSE + POST, parity with TV NotflixMatchHttp.kt)
// Provides instant, zero-error local/LAN room sync whenever cloud Realtime channels are restricted or offline.
const matchRelayRooms = new Map(); // code -> { updatedAt, listeners: Map<clientId, res> }
const MATCH_CODE_RE = /^[A-Z0-9]{6}$/;
const ALLOWED_MATCH_EVENTS = new Set(['room_v2', 'ballot_v2', 'leave_v2']);

function pruneMatchRelayRooms() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [code, room] of matchRelayRooms) {
    if (room.listeners.size === 0 && room.updatedAt < cutoff) {
      matchRelayRooms.delete(code);
    }
  }
  while (matchRelayRooms.size > 32) {
    const oldest = matchRelayRooms.keys().next().value;
    if (!oldest) break;
    matchRelayRooms.delete(oldest);
  }
}

app.get('/api/match/:code/events', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const clientId = String(req.query.clientId || '').trim().slice(0, 64);
  if (!MATCH_CODE_RE.test(code) || !clientId) {
    return res.status(400).json({ error: 'Invalid match code or clientId' });
  }
  pruneMatchRelayRooms();
  let room = matchRelayRooms.get(code);
  if (!room) {
    room = { updatedAt: Date.now(), listeners: new Map() };
    matchRelayRooms.set(code, room);
  }
  if (room.listeners.size >= 24 && !room.listeners.has(clientId)) {
    return res.status(429).json({ error: 'Room full' });
  }
  room.updatedAt = Date.now();
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  room.listeners.set(clientId, res);
  res.write(`event: ready\ndata: {"ok":true}\n\n`);

  const keepAlive = setInterval(() => {
    if (!res.writableEnded) {
      try { res.write(': ping\n\n'); } catch {}
    }
  }, 15000);
  keepAlive.unref?.();

  req.on('close', () => {
    clearInterval(keepAlive);
    if (room.listeners.get(clientId) === res) {
      room.listeners.delete(clientId);
      room.updatedAt = Date.now();
    }
  });
});

app.post('/api/match/:code/send', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const { clientId, event, payload } = req.body || {};
  const cleanId = typeof clientId === 'string' ? clientId.trim().slice(0, 64) : '';
  if (!MATCH_CODE_RE.test(code) || !cleanId || !ALLOWED_MATCH_EVENTS.has(event) || !payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'Invalid match frame' });
  }
  const serialized = JSON.stringify({ event, payload });
  if (serialized.length > 32768) {
    return res.status(413).json({ error: 'Payload too large' });
  }
  const room = matchRelayRooms.get(code);
  if (room) {
    room.updatedAt = Date.now();
    for (const [listenerId, listenerRes] of room.listeners) {
      if (listenerId === cleanId || listenerRes.writableEnded) continue;
      try {
        listenerRes.write(`event: msg\ndata: ${serialized}\n\n`);
      } catch {}
    }
  }
  res.json({ ok: true });
});

// =========================================================================
// 8. Local P2P BitTorrent Engine (WebTorrent) — works WITHOUT Real-Debrid!
// =========================================================================
const DEFAULT_P2P_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker1.bt.moack.co.kr:80/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'udp://tracker.theoks.net:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://opentracker.i2p.rocks:6969/announce',
  'udp://movies.zsw.ca:6969/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://tracker.dump.cl:6969/announce',
  'udp://p4p.arenabg.com:1337/announce',
  'udp://retracker01-msk-virt.corbina.net:80/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'https://tracker.tamersunion.org:443/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
];

let wtClient = null;
async function getWebTorrentClient() {
  const WebTorrentCtor = await torrentModule;
  if (!WebTorrentCtor) throw new Error('PROBE_P2P_UNAVAILABLE');
  if (!wtClient) {
    wtClient = new WebTorrentCtor({
      maxConns: 200,
      utp: false,
      dht: true,
      lsd: true,
      webSeeds: true,
    });
    wtClient.on('error', (err) => {
      console.warn('[Notflix Web P2P] Client error:', err?.message || err);
    });
  }
  return wtClient;
}

// Multi-tab owner-isolated P2P session pool (P1-18: max 3 concurrent sessions, never kills other active tabs)
const p2pRegistry = createP2pSessionRegistry({
  maxSessions: 3,
  onDestroy: (entry, opts = {}) => {
    clearTimeout(entry.timeout);
    try { entry.cancel?.(); } catch {}
    try {
      entry.torrent?.destroy({ destroyStore: true });
    } catch {}
    if (!entry.dir) return;
    if (opts.sync) {
      try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch {}
    } else {
      setTimeout(() => {
        try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch {}
      }, 500);
    }
  },
});

async function ensureP2pTorrent(infoHash, extraTrackers = [], ownerId = null) {
  const hash = infoHash.toLowerCase();
  const client = await getWebTorrentClient();

  const { entry, reused } = p2pRegistry.claim(hash, ownerId, () => {
    const dir = fs.mkdtempSync(path.join(P2P_ROOT, hash + '-'));
    try {
      fs.writeFileSync(path.join(dir, '.notflix-pid'), String(process.pid), 'utf8');
    } catch {}
    const trackers = Array.from(new Set([...extraTrackers, ...DEFAULT_P2P_TRACKERS]));
    const magnet =
      `magnet:?xt=urn:btih:${hash}` +
      trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('');

    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    // Prevent unhandledRejection when cancelled before caller awaits
    readyPromise.catch(() => {});

    const torrent = client.add(magnet, { path: dir });
    return {
      torrent,
      dir,
      readyPromise,
      resolveReady,
      rejectReady,
      timeout: null,
      cancel: () => rejectReady(new Error('PROBE_P2P_CANCELLED')),
      selected: new Set(),
    };
  });

  if (reused) return entry.readyPromise;

  const { torrent, resolveReady, rejectReady, readyPromise } = entry;

  const timeout = (entry.timeout = setTimeout(() => {
    if (p2pRegistry.get(hash) !== entry) return;
    rejectReady(new Error('PROBE_P2P_NO_PEERS'));
    p2pRegistry.destroyHash(hash);
  }, 18000));

  torrent.once('ready', () => {
    if (p2pRegistry.get(hash) !== entry) return;
    clearTimeout(timeout);
    // Deselect all files initially so we only download the requested video file
    torrent.files.forEach((f) => f.deselect());
    console.log(`[Notflix Web P2P] Torrent ready: ${torrent.name} (${torrent.files.length} files, ${torrent.numPeers} peers)`);
    resolveReady(torrent);
  });

  torrent.on('error', (err) => {
    if (p2pRegistry.get(hash) !== entry) return;
    clearTimeout(timeout);
    rejectReady(err);
    p2pRegistry.destroyHash(hash);
  });

  return readyPromise;
}

function pickTorrentVideoFile(torrent, fileIdx, filename) {
  const files = torrent.files || [];
  if (fileIdx !== undefined && fileIdx !== '' && !Number.isNaN(Number(fileIdx))) {
    const idx = Number(fileIdx);
    if (files[idx]) return files[idx];
  }
  if (filename) {
    const lower = filename.toLowerCase();
    const match = files.find((f) => f.name.toLowerCase() === lower || f.path.toLowerCase().endsWith(lower));
    if (match) return match;
  }
  const videoRe = /\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i;
  const videos = files.filter((f) => videoRe.test(f.name)).sort((a, b) => b.length - a.length);
  if (videos.length > 0) return videos[0];
  return [...files].sort((a, b) => b.length - a.length)[0];
}

app.get('/api/p2p/status', (req, res) => {
  const hash = String(req.query.infoHash || '').toLowerCase();
  const entry = p2pRegistry.touch(hash);
  if (!entry || !entry.torrent) {
    return res.json({ active: false });
  }
  const t = entry.torrent;
  res.json({
    active: true,
    name: t.name || '',
    numPeers: t.numPeers || 0,
    downloadSpeed: t.downloadSpeed || 0,
    progress: t.progress || 0,
  });
});

app.post('/api/p2p/stop', (req, res) => {
  const rawHash = typeof req.body?.infoHash === 'string' ? req.body.infoHash.trim().toLowerCase() : '';
  const infoHash = /^[a-f0-9]{40}$/.test(rawHash) ? rawHash : null;
  const rawOwner = req.body?.ownerId || req.body?.clientSessionId || '';
  const ownerId = typeof rawOwner === 'string' && rawOwner.trim() ? rawOwner.trim().slice(0, 64) : null;
  if (!infoHash && !ownerId) {
    return res.status(400).json({ ok: false, error: 'Missing infoHash or ownerId' });
  }
  p2pRegistry.release({ infoHash, ownerId });
  res.json({ ok: true });
});

app.get('/api/p2p/stream', async (req, res) => {
  const infoHash = String(req.query.infoHash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/i.test(infoHash)) {
    return res.status(400).json({ error: 'Invalid infoHash' });
  }
  const fileIdx = req.query.fileIdx;
  const filename = String(req.query.filename || '');
  const ownerId =
    String(req.query.ownerId || req.query.clientSessionId || req.headers['x-notflix-owner'] || '').trim() || null;
  const extraTrackers = String(req.query.tr || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    const torrent = await ensureP2pTorrent(infoHash, extraTrackers, ownerId);
    const file = pickTorrentVideoFile(torrent, fileIdx, filename);
    if (!file) return res.status(404).json({ error: 'No video file found in torrent' });

    const session = p2pRegistry.get(infoHash);
    if (!session || session.torrent !== torrent) return res.status(410).end();
    if (!session.selected.has(file)) {
      file.select();
      session.selected.add(file);
    }
    // Prioritize first 12 MB + last 2 MB (MKV Cues / MP4 moov atom) for fast probe & startup
    if (torrent.pieceLength > 0 && file.length > 0) {
      const startPiece = Math.floor(file.offset / torrent.pieceLength);
      const endPiece = Math.floor((file.offset + file.length - 1) / torrent.pieceLength);
      const headPieces = Math.min(endPiece, startPiece + Math.ceil((12 * 1024 * 1024) / torrent.pieceLength));
      const tailPieces = Math.max(startPiece, endPiece - Math.ceil((2 * 1024 * 1024) / torrent.pieceLength));
      try {
        torrent.critical(startPiece, headPieces);
        if (tailPieces > headPieces) torrent.critical(tailPieces, endPiece);
      } catch {}
    }
    const total = file.length;
    const ext = path.extname(file.name).toLowerCase();
    const mime =
      ext === '.mp4' || ext === '.m4v'
        ? 'video/mp4'
        : ext === '.webm'
          ? 'video/webm'
          : 'video/x-matroska';
    const isAttachment = req.query.download === '1';
    const safeFileName = (file.name || 'notflix-video.mkv').replace(/[^a-zA-Z0-9._ -]/g, '_');

    let streamClosed = false;
    p2pRegistry.beginStream(infoHash);
    const finishStream = () => {
      if (streamClosed) return;
      streamClosed = true;
      p2pRegistry.endStream(infoHash);
    };

    const range = req.headers.range;
    if (range && !isAttachment) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? Math.min(parseInt(parts[1], 10), total - 1) : total - 1;
      if (Number.isNaN(start) || start < 0 || start >= total) {
        finishStream();
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      // Prioritize pieces around the requested seek window (next ~16 MB) for fast P2P seeking
      if (torrent.pieceLength > 0 && start > 0) {
        try {
          const reqStartPiece = Math.floor((file.offset + start) / torrent.pieceLength);
          const reqEndByte = Math.min(total - 1, start + 16 * 1024 * 1024);
          const reqEndPiece = Math.floor((file.offset + reqEndByte) / torrent.pieceLength);
          torrent.critical(reqStartPiece, Math.max(reqStartPiece, reqEndPiece));
        } catch {}
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': mime,
        'Cache-Control': 'no-store',
      });
      const stream = file.createReadStream({ start, end });
      req.on('close', () => {
        finishStream();
        try { stream.destroy(); } catch {}
      });
      stream.on('end', finishStream);
      stream.on('close', finishStream);
      stream.on('error', () => {
        finishStream();
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
    } else {
      const headersOut = {
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Content-Type': mime,
      };
      if (isAttachment) {
        headersOut['Content-Disposition'] = `attachment; filename="${safeFileName}"`;
      }
      res.writeHead(200, headersOut);
      const stream = file.createReadStream();
      req.on('close', () => {
        finishStream();
        try { stream.destroy(); } catch {}
      });
      stream.on('end', finishStream);
      stream.on('close', finishStream);
      stream.on('error', () => {
        finishStream();
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
    }
  } catch (err) {
    if (!res.headersSent) {
      res.status(502).json({ error: err?.message || 'P2P stream failed' });
    }
  }
});

// Serve built frontend in production
if (fs.existsSync(DIST_DIR)) {
  // Only Vite's content-hashed files are immutable. SPA routes must revalidate.
  app.use('/assets', (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) ||
        !/^\/[\w.-]+-[\w-]{8}\.(js|css)$/.test(req.path)) return next();
    const file = path.join(DIST_DIR, 'assets', req.path.slice(1));
    res.vary('Accept-Encoding');
    const gzip = req.acceptsEncodings('gzip', 'identity') === 'gzip' && fs.existsSync(file + '.gz');
    if (!gzip && !fs.existsSync(file)) return res.sendStatus(404);
    res.type(path.extname(file));
    if (gzip) res.set('Content-Encoding', 'gzip');
    res.sendFile(gzip ? file + '.gz' : file, { maxAge: '1y', immutable: true });
  });
  app.use(express.static(DIST_DIR, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) {
        res.setHeader('Content-Security-Policy', APP_CSP_HEADER);
        res.setHeader('X-Frame-Options', 'DENY');
      }
    },
  }));
  app.get('/{*splat}', (_req, res) => {
    res.setHeader('Content-Security-Policy', APP_CSP_HEADER);
    res.setHeader('X-Frame-Options', 'DENY');
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

// Periodic orphan cleanup (every 15 min, preserves active HLS & P2P directories)
const orphanSweepInterval = setInterval(() => {
  try {
    hlsManager.reapIdleSessions();
    sweepOrphanDirs(HLS_ROOT, { activeDirs: hlsManager.getActiveSessionDirs() });
    const activeP2pDirs = new Set(
      p2pRegistry.values().map((e) => e.dir).filter(Boolean).map((d) => path.resolve(d)),
    );
    sweepOrphanDirs(P2P_ROOT, { activeDirs: activeP2pDirs });
  } catch {}
}, 15 * 60 * 1000);
orphanSweepInterval.unref();

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`[Notflix Web] Server listening on http://127.0.0.1:${PORT}`);
  // P1-18: Sweep orphaned temp directories (>30 min or from dead processes) right after binding port
  setImmediate(() => {
    try {
      const hlsSweep = sweepOrphanDirs(HLS_ROOT, { activeDirs: hlsManager.getActiveSessionDirs() });
      const activeP2pDirs = new Set(
        p2pRegistry.values().map((e) => e.dir).filter(Boolean).map((d) => path.resolve(d)),
      );
      const p2pSweep = sweepOrphanDirs(P2P_ROOT, { activeDirs: activeP2pDirs });
      const totalRemoved = hlsSweep.removed.length + p2pSweep.removed.length;
      if (totalRemoved > 0) {
        console.log(
          `[Notflix Web] Swept ${totalRemoved} orphan temp director${totalRemoved === 1 ? 'y' : 'ies'} (HLS=${hlsSweep.removed.length}, P2P=${p2pSweep.removed.length})`,
        );
      }
    } catch {}
  });
});

let isShuttingDown = false;
function gracefulShutdown(exitCode = 0, restart = null) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  clearInterval(orphanSweepInterval);
  try { subtitleCache.clear(); } catch {}
  try { hlsManager.stopAllSessions({ sync: true }); } catch {}
  try { p2pRegistry.destroyAll({ sync: true }); } catch {}
  try { wtClient?.destroy(); } catch {}
  try { sweepOrphanDirs(HLS_ROOT); } catch {}
  try { sweepOrphanDirs(P2P_ROOT); } catch {}
  // An update that already replaced the files starts them in this same process
  try { restart?.(); } catch {}
  const forceExit = setTimeout(() => {
    process.exit(exitCode);
  }, 800);
  forceExit.unref();
  try {
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(exitCode);
    });
  } catch {
    process.exit(exitCode);
  }
}

const selfUpdate = startSelfUpdate({
  version: SERVER_VERSION,
  isIdle: () =>
    requestsInFlight === 0 &&
    hlsManager.getActiveCount() === 0 &&
    p2pRegistry.size() === 0 &&
    Date.now() - lastUsedAt > 30 * 60 * 1000,
  stop: gracefulShutdown,
});

process.on('SIGINT', () => gracefulShutdown(0));
process.on('SIGTERM', () => gracefulShutdown(0));
