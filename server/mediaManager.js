/**
 * Bloque 6 — Media Session Ownership, Deduplicated Resolve/Probe,
 * Ephemeral Header Tokens, Fast/Isolated HLS Startup, and Thumbnail Queue.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn as defaultSpawn } from 'node:child_process';
import {
  getFfmpegUrlArgs,
  isSafeRfc1918TvHost,
  headersForHost,
  pinUrlForFfmpeg,
  sanitizeFfmpegHeaders,
} from './urlSafety.js';

export const HDR_TONEMAP_FILTER =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

export const SUPPORTED_HW_ENCODERS = ['nvenc', 'qsv', 'amf', 'videotoolbox', 'vaapi'];

export const HW_ENCODER_CODEC_MAP = {
  nvenc: 'h264_nvenc',
  qsv: 'h264_qsv',
  amf: 'h264_amf',
  videotoolbox: 'h264_videotoolbox',
  vaapi: 'h264_vaapi',
};

export function resolveVaapiDevice(platform = process.platform, overrideDevice = process.env.NOTFLIX_VAAPI_DEVICE) {
  if (overrideDevice && String(overrideDevice).trim()) {
    return String(overrideDevice).trim();
  }
  if (platform !== 'linux') return null;
  const candidate = '/dev/dri/renderD128';
  try {
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** 10-bit or deeper video. Browsers cannot decode it as H.264, whether it is HDR or not. */
export function isHighBitDepth(pixFmt) {
  return /p01[026]|p1[0246](?:le|be)?$/i.test(String(pixFmt || ''));
}

/**
 * Detect whether a video stream (ffprobe stream object or camelCase metadata) is HDR (PQ/HLG/Dolby Vision).
 * Bit depth alone does not mean HDR: most 10-bit HEVC and anime is SDR.
 */
export function detectHdrVideo(meta = {}) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.isHdr === true) return true;
  const pixFmt = String(meta.pixFmt ?? meta.pix_fmt ?? '').trim().toLowerCase();
  const colorTransfer = String(meta.colorTransfer ?? meta.color_transfer ?? '').trim().toLowerCase();
  if (colorTransfer === 'smpte2084' || colorTransfer === 'arib-std-b67') return true;
  if (meta.doviProfile) return true;
  // Some HDR rips lose the transfer tag but keep the wide gamut one.
  const primaries = String(meta.colorPrimaries ?? meta.color_primaries ?? '').trim().toLowerCase();
  const untagged = !colorTransfer || colorTransfer === 'unknown';
  return untagged && primaries === 'bt2020' && isHighBitDepth(pixFmt);
}

/**
 * Build FFmpeg video filter chain: applies HDR10/HLG -> SDR Hable tonemapping when requested,
 * or falls back to clean 8-bit yuv420p scaling.
 */
export function buildVideoFilter({ isHdr = false, useTonemap = true } = {}) {
  if (isHdr && useTonemap) {
    return `scale=min(1920\\,iw):-2,${HDR_TONEMAP_FILTER}`;
  }
  return 'scale=min(1920\\,iw):-2,format=yuv420p';
}

/**
 * Parse `ffmpeg -encoders` output and return available HW encoder keys in platform priority order.
 */
export function parseAvailableHwEncoders(encodersOutput = '', platform = process.platform) {
  const text = String(encodersOutput || '');
  const order = platform === 'darwin'
    ? ['videotoolbox', 'nvenc', 'qsv', 'amf']
    : platform === 'linux'
      ? ['nvenc', 'vaapi', 'qsv', 'amf']
      : ['nvenc', 'qsv', 'amf', 'videotoolbox'];
  return order.filter((key) => new RegExp(`\\b${HW_ENCODER_CODEC_MAP[key]}\\b`).test(text));
}

/**
 * Detect the best working H.264 hardware encoder ('nvenc' | 'qsv' | 'amf' | 'videotoolbox' | 'vaapi' | null).
 * First parses `ffmpeg -encoders`, then probes each compiled candidate with a 1-frame null encode
 * so static FFmpeg builds that list all encoders don't pick a GPU vendor absent on this machine.
 */
export async function detectWorkingHwEncoder({
  spawnImpl = defaultSpawn,
  platform = process.platform,
  verifyWithLavfi = true,
  probeTimeoutMs = 3500,
  vaapiDevice,
  logger = console.warn,
  onProbeFailure,
} = {}) {
  const reportFailure = (hw, codec, reason) => {
    try {
      if (typeof onProbeFailure === 'function') onProbeFailure({ hw, codec, reason });
    } catch {}
    try {
      if (typeof logger === 'function') {
        logger(`[Notflix Web] Hardware encoder probe failed (${codec}): ${reason}`);
      }
    } catch {}
  };

  const encodersProbe = await new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const done = (val, reason = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ out: val, reason });
    };
    let proc;
    try {
      proc = spawnImpl('ffmpeg', ['-hide_banner', '-encoders'], { windowsHide: true });
    } catch (e) {
      return resolve({ out: '', reason: `spawn error: ${e?.message || e}` });
    }
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      done('', 'timeout (5000ms)');
    }, 5000);
    proc.stdout?.on('data', (c) => { out += c.toString('utf8'); });
    proc.stderr?.on('data', (c) => { err += c.toString('utf8'); });
    proc.on('error', (e) => done('', `spawn error: ${e?.message || e}`));
    proc.on('close', (code) => {
      if (out) return done(out, null);
      const msg = String(err || '').trim().split(/\r?\n/).find(Boolean) || '';
      done('', `exit ${code ?? 'unknown'}${msg ? `: ${msg.slice(0, 180)}` : ''}`);
    });
  });

  if (encodersProbe.reason) {
    reportFailure('ffmpeg', 'ffmpeg -encoders', encodersProbe.reason);
  }
  const candidates = parseAvailableHwEncoders(encodersProbe.out, platform);
  if (candidates.length === 0) return null;
  if (!verifyWithLavfi) return candidates[0];

  const resolvedVaapi = vaapiDevice !== undefined ? vaapiDevice : resolveVaapiDevice(platform);

  for (const hw of candidates) {
    if (hw === 'vaapi' && !resolvedVaapi) continue;
    const codec = HW_ENCODER_CODEC_MAP[hw];
    const probeArgs = hw === 'vaapi'
      ? [
          '-hide_banner',
          '-loglevel', 'error',
          '-vaapi_device', resolvedVaapi,
          '-f', 'lavfi',
          '-i', 'color=c=black:s=320x240:d=0.1',
          '-vf', 'format=nv12,hwupload',
          '-frames:v', '1',
          '-c:v', codec,
          '-f', 'null',
          '-',
        ]
      : [
          '-hide_banner',
          '-loglevel', 'error',
          '-f', 'lavfi',
          '-i', 'color=c=black:s=320x240:d=0.1',
          '-pix_fmt', 'yuv420p',
          '-frames:v', '1',
          '-c:v', codec,
          '-f', 'null',
          '-',
        ];
    const probe = await new Promise((resolve) => {
      let err = '';
      let settled = false;
      const done = (ok, lavfiMissing = false, reason = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, lavfiMissing, reason });
      };
      let proc;
      try {
        proc = spawnImpl('ffmpeg', probeArgs, { windowsHide: true });
      } catch (e) {
        return resolve({ ok: false, lavfiMissing: false, reason: `spawn error: ${e?.message || e}` });
      }
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        done(false, false, `timeout (${probeTimeoutMs}ms)`);
      }, probeTimeoutMs);
      proc.stderr?.on('data', (c) => { err += c.toString('utf8'); });
      proc.on('error', (e) => done(false, false, `spawn error: ${e?.message || e}`));
      proc.on('close', (code) => {
        const lavfiMissing = /unknown input format:\s*'lavfi'|no such filter:\s*'color'/i.test(err);
        if (code === 0 || lavfiMissing) {
          return done(code === 0, lavfiMissing, null);
        }
        const firstLine = String(err || '').trim().split(/\r?\n/).find(Boolean) || '';
        const reason = `ffmpeg exit ${code ?? 'unknown'}${firstLine ? `: ${firstLine.slice(0, 180)}` : ''}`;
        done(false, false, reason);
      });
    });
    if (probe.ok) return hw;
    if (probe.lavfiMissing) return candidates[0];
    if (probe.reason) {
      reportFailure(hw, codec, probe.reason);
    }
  }

  return null;
}

/**
 * Runs startup GPU encoder detection and, if no hardware encoder passes on the first check
 * (e.g. cold GPU driver initialization timeout), schedules exactly one delayed retry and updates
 * the caller via `onUpdate(enc)`.
 */
export function initHwEncoderWithRetry({
  detectImpl = detectWorkingHwEncoder,
  retryDelayMs = 4000,
  onUpdate = () => {},
  logger = console.log,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let retryTimer = null;
  let cancelled = false;
  let resolveRetry = null;
  const retryPromise = new Promise((resolve) => {
    resolveRetry = resolve;
  });

  const initialPromise = Promise.resolve()
    .then(() => detectImpl())
    .catch((err) => {
      try {
        if (typeof logger === 'function') {
          logger(`[Notflix Web] Hardware encoder initial check error: ${err?.message || err}`);
        }
      } catch {}
      return null;
    })
    .then((enc) => {
      onUpdate(enc || null);
      if (enc) {
        try {
          if (typeof logger === 'function') logger(`[Notflix Web] Hardware encoder: ${enc}`);
        } catch {}
        resolveRetry(enc);
        return enc;
      }

      if (cancelled) {
        resolveRetry(null);
        return null;
      }

      try {
        if (typeof logger === 'function') {
          logger(`[Notflix Web] Hardware encoder: none (libx264 CPU) — retrying once in ${retryDelayMs}ms`);
        }
      } catch {}

      retryTimer = setTimeoutImpl(() => {
        retryTimer = null;
        if (cancelled) {
          resolveRetry(null);
          return;
        }
        Promise.resolve()
          .then(() => detectImpl())
          .catch((err) => {
            try {
              if (typeof logger === 'function') {
                logger(`[Notflix Web] Hardware encoder retry error: ${err?.message || err}`);
              }
            } catch {}
            return null;
          })
          .then((retryEnc) => {
            if (cancelled) {
              resolveRetry(null);
              return;
            }
            if (retryEnc) {
              onUpdate(retryEnc);
              try {
                if (typeof logger === 'function') {
                  logger(`[Notflix Web] Hardware encoder recovered on retry: ${retryEnc}`);
                }
              } catch {}
            } else {
              try {
                if (typeof logger === 'function') {
                  logger('[Notflix Web] Hardware encoder retry confirmed: none (libx264 CPU)');
                }
              } catch {}
            }
            resolveRetry(retryEnc || null);
          });
      }, retryDelayMs);
      retryTimer?.unref?.();
      return null;
    });

  return {
    initialPromise,
    retryPromise,
    cancel() {
      cancelled = true;
      if (retryTimer !== null) {
        clearTimeoutImpl(retryTimer);
        retryTimer = null;
      }
      resolveRetry(null);
    },
  };
}

/**
 * Build optimal FFmpeg video encoder arguments for copy, NVENC, QSV, AMF, VideoToolbox, VAAPI, or CPU libx264.
 */
export function buildVideoEncoderArgs({
  videoCodec = 'unknown',
  hwEncoder = null,
  isHdr = false,
  highBitDepth = false,
  useTonemap = true,
  vaapiDevice,
} = {}) {
  if (videoCodec === 'h264' && !isHdr && !highBitDepth) {
    return { args: ['-c:v', 'copy'], encoderUsed: 'copy' };
  }

  const vf = buildVideoFilter({ isHdr, useTonemap });

  if (hwEncoder === 'vaapi') {
    const dev = vaapiDevice || resolveVaapiDevice('linux') || '/dev/dri/renderD128';
    return {
      preInputArgs: ['-vaapi_device', dev],
      args: [
        '-c:v', 'h264_vaapi',
        '-qp', '20',
        '-vf', `${vf},format=nv12,hwupload`,
        '-g', '48',
      ],
      encoderUsed: 'h264_vaapi',
    };
  }

  if (hwEncoder === 'nvenc') {
    return {
      args: [
        '-c:v', 'h264_nvenc',
        '-forced-idr', '1',
        '-bf', '0', // B-frames delay the first picture past the first short segment
        '-preset', 'p4',
        '-tune', 'hq',
        '-rc', 'vbr',
        '-cq', '18',
        '-b:v', '0',
        '-maxrate', '20M',
        '-bufsize', '30M',
        '-spatial-aq', '1',
        '-vf', vf,
        '-g', '48',
      ],
      encoderUsed: 'h264_nvenc',
    };
  }

  if (hwEncoder === 'qsv') {
    return {
      args: [
        '-c:v', 'h264_qsv',
        '-forced_idr', '1',
        '-bf', '0',
        '-preset', 'fast',
        '-look_ahead', '0',
        '-global_quality', '19',
        '-maxrate', '20M',
        '-bufsize', '30M',
        '-vf', vf,
        '-g', '48',
      ],
      encoderUsed: 'h264_qsv',
    };
  }

  if (hwEncoder === 'amf') {
    return {
      args: [
        '-c:v', 'h264_amf',
        '-quality', 'balanced',
        '-usage', 'lowlatency',
        '-rc', 'vbr_peak',
        '-b:v', '14M',
        '-maxrate', '20M',
        '-bufsize', '30M',
        '-vf', vf,
        '-g', '48',
      ],
      encoderUsed: 'h264_amf',
    };
  }

  if (hwEncoder === 'videotoolbox') {
    return {
      args: [
        '-c:v', 'h264_videotoolbox',
        '-realtime', '1',
        '-allow_sw', '1',
        '-b:v', '14M',
        '-maxrate', '20M',
        '-bufsize', '30M',
        '-vf', vf,
        '-g', '48',
      ],
      encoderUsed: 'h264_videotoolbox',
    };
  }

  return {
    args: [
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '20',
      '-threads', '4',
      '-vf', vf,
      '-g', '48',
    ],
    encoderUsed: 'libx264',
  };
}

/**
 * Compute an internal, non-logged SHA-256 fingerprint of effective request headers.
 * Never persisted or returned to clients.
 */
export function normalizeHeaders(headers = {}) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null || v === '') continue;
    const key = String(k).trim();
    if (!key) continue;
    out[key.toLowerCase()] = String(v);
  }
  return out;
}

export function hashHeaders(headers = {}) {
  const norm = normalizeHeaders(headers);
  const keys = Object.keys(norm).sort();
  if (keys.length === 0) return 'nohdr';
  const h = crypto.createHash('sha256');
  for (const k of keys) {
    h.update(k);
    h.update('\0');
    h.update(norm[k]);
    h.update('\0');
  }
  return h.digest('hex').slice(0, 24);
}

/**
 * Ephemeral opaque token store so /api/media/direct, /api/media/thumb, and
 * /api/media/subtitle can reuse custom headers server-side without ever
 * exposing secrets in URLs, HTML, telemetry, or error messages.
 */
export function createDirectTokenStore({ ttlMs = 60 * 60 * 1000, maxEntries = 200 } = {}) {
  const map = new Map();

  function prune() {
    const now = Date.now();
    for (const [k, v] of map) {
      if (now - v.createdAt > ttlMs) map.delete(k);
    }
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
      else break;
    }
  }

  return {
    issue(url, headers = {}) {
      const token = crypto.randomBytes(16).toString('hex');
      map.set(token, {
        url: String(url),
        headers: { ...(headers || {}) },
        createdAt: Date.now(),
      });
      prune();
      return token;
    },
    get(token) {
      if (!token || typeof token !== 'string') return null;
      const entry = map.get(token);
      if (!entry) return null;
      if (Date.now() - entry.createdAt > ttlMs) {
        map.delete(token);
        return null;
      }
      return entry;
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

/**
 * Two-layer URL redirect resolver cache (inFlight + valid).
 * Keyed by full URL (preserving query order) + internal header hash.
 * Caches redirects for 10 min and unchanged URLs for 60s to avoid redundant GETs
 * across probe -> direct/hls -> thumb, while supporting explicit invalidation.
 */
export function createResolveCache({
  redirectTtlMs = 10 * 60 * 1000,
  sameUrlTtlMs = 60 * 1000,
  maxEntries = 120,
  fetchImpl = fetch,
  validateUrl = null,
} = {}) {
  const valid = new Map();
  const inFlight = new Map();
  const origins = new Map(); // final URL + headers -> what to ask again when it expires

  function cacheKey(rawUrl, headers) {
    return `${rawUrl}\0${hashHeaders(headers)}`;
  }

  function setValid(key, url, ttl) {
    valid.delete(key);
    valid.set(key, { url, expiresAt: Date.now() + ttl });
    while (valid.size > maxEntries) {
      const oldest = valid.keys().next().value;
      if (oldest) valid.delete(oldest);
      else break;
    }
  }

  async function resolve(rawUrl, headers = {}) {
    if (!rawUrl || typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) {
      const err = new Error('Disallowed URL scheme');
      err.statusCode = 400;
      throw err;
    }
    const trimmed = rawUrl.trim();
    if (typeof validateUrl === 'function') {
      await validateUrl(trimmed);
    }
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/api\/p2p\/stream(?:[/?]|$)/i.test(trimmed)) {
      return trimmed;
    }

    const key = cacheKey(trimmed, headers);
    const cached = valid.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.url;
    }

    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      let currentUrl = trimmed;
      const deadline = Date.now() + 4000;
      let verified = false;
      for (let hop = 0; hop < 5; hop++) {
        if (!/^https?:\/\//i.test(currentUrl)) {
          const err = new Error('Disallowed redirect URL scheme');
          err.statusCode = 400;
          throw err;
        }
        if (typeof validateUrl === 'function') {
          await validateUrl(currentUrl);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        try {
          const res = await fetchImpl(currentUrl, {
            method: 'GET',
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
              Range: 'bytes=0-1',
              ...headersForHost(headers, trimmed, currentUrl),
            },
            redirect: 'manual',
            signal: controller.signal,
          });
          try {
            res.body?.cancel();
          } catch {}

          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location');
            if (!loc) break;
            currentUrl = new URL(loc, currentUrl).toString();
            continue;
          }
          if (res.ok || res.status === 206) {
            verified = true;
          }
          break;
        } catch (err) {
          if (err?.statusCode === 400) throw err;
          break;
        } finally {
          clearTimeout(timer);
        }
      }

      if (typeof validateUrl === 'function') {
        await validateUrl(currentUrl);
      }

      if (verified) {
        const ttl = currentUrl !== trimmed ? redirectTtlMs : sameUrlTtlMs;
        setValid(key, currentUrl, ttl);
        // HLS uses the final URL returned by probe. It was already checked above.
        if (currentUrl !== trimmed) {
          // Whoever opens the final URL sends only these
          const finalKey = cacheKey(currentUrl, headersForHost(headers, trimmed, currentUrl));
          setValid(finalKey, currentUrl, sameUrlTtlMs);
          origins.delete(finalKey);
          origins.set(finalKey, { url: trimmed, headers });
          if (origins.size > maxEntries) origins.delete(origins.keys().next().value);
        }
      }
      return currentUrl;
    })();

    inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    }
  }

  function invalidate(rawUrl, headers = {}) {
    valid.delete(cacheKey(rawUrl, headers));
  }

  /** New final URL and its headers for one that no longer works, or null when there is no other. */
  async function refresh(expiredUrl, headers = {}) {
    const origin = origins.get(cacheKey(expiredUrl, headers));
    if (!origin) return null;
    if (valid.get(cacheKey(origin.url, origin.headers))?.url === expiredUrl) invalidate(origin.url, origin.headers);
    const fresh = await resolve(origin.url, origin.headers);
    return fresh === expiredUrl ? null : { url: fresh, headers: headersForHost(origin.headers, origin.url, fresh) };
  }

  return { resolve, refresh, invalidate, clear: () => { valid.clear(); inFlight.clear(); origins.clear(); } };
}

/**
 * Case-insensitive stream tag lookup + language inference from title / handler_name / Matroska tags.
 * Fixes tracks showing up as "und" when language is in uppercase (LANGUAGE), in title ("Castellano 5.1"),
 * or in Matroska suffixed tags (DURATION-spa / BPS-spa).
 */
export function extractStreamTrackMeta(stream, ordinal, kind = 'audio') {
  const rawTags = stream?.tags && typeof stream.tags === 'object' ? stream.tags : {};
  const lowerTags = {};
  for (const [k, v] of Object.entries(rawTags)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      lowerTags[k.toLowerCase()] = String(v).trim();
    }
  }

  let lang = (lowerTags.language || lowerTags.lang || '').toLowerCase();
  if (lang === 'und' || lang === 'unk' || lang === 'unknown') lang = '';

  // Check Matroska language-suffixed tags like DURATION-spa, BPS-eng, NUMBER_OF_FRAMES-spa
  if (!lang) {
    for (const k of Object.keys(lowerTags)) {
      const m = /^(?:duration|bps|number_of_bytes|number_of_frames)[-_]([a-z]{2,3})$/i.exec(k);
      if (m && m[1].toLowerCase() !== 'und') {
        lang = m[1].toLowerCase();
        break;
      }
    }
  }

  const rawTitle = lowerTags.title || '';
  const handler = lowerTags.handler_name || '';
  const cleanHandler = /^(soundhandler|videohandler|subtitlehandler|gpac|iso media|core media)/i.test(handler)
    ? ''
    : handler;
  const title = rawTitle || cleanHandler;
  const probeText = `${lang} ${title}`.trim();

  // Infer canonical language from title when container tag is missing/und
  const isLatino = /(?:^|[^a-zA-ZÀ-ÿ0-9])(latino|es-419|es-mx|latam|latin\s*american|hispano|espa[nñ]ol\s*latino|lat)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(probeText);
  const isCastellano = /(?:^|[^a-zA-ZÀ-ÿ0-9])(castellano|es-es|espa[nñ]ol\s*(?:de\s*)?espa[nñ]a|esp\b|cas\b|spain|iberian)/i.test(probeText);

  if (isLatino && !isCastellano) {
    lang = 'es-419';
  } else if (isCastellano) {
    lang = 'es-es';
  } else if (!lang) {
    if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(espa[nñ]ol|spanish|spa|es)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'spa';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(english|ingl[eé]s|eng|en-us|en-gb)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'eng';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(french|fran[cç]ais|franc[eé]s|fre|fra|vff|vfq)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'fra';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(german|deutsch|alem[aá]n|ger|deu)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'deu';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(italian|italiano|ita)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'ita';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(portuguese|portugu[eê]s|por|pt-br|pt-pt)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'por';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(japanese|japon[eé]s|jpn|jap)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'jpn';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(korean|coreano|kor)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'kor';
    else if (/(?:^|[^a-zA-ZÀ-ÿ0-9])(catal[aà]n?|cat)(?:$|[^a-zA-ZÀ-ÿ0-9])/i.test(title)) lang = 'cat';
    else lang = 'und';
  }

  const codec = (stream?.codec_name || 'unknown').toLowerCase();
  const channels = Number(stream?.channels || 0) || 2;
  const fallbackLabel = kind === 'subtitle' ? `Subtítulo ${ordinal + 1}` : `Audio ${ordinal + 1}`;

  return {
    index: ordinal,
    streamIndex: stream.index,
    lang,
    title: title || fallbackLabel,
    codec,
    channels,
    isDefault: Boolean(stream?.disposition?.default),
    isForced: Boolean(stream?.disposition?.forced),
  };
}

/**
 * Two-layer ffprobe cache (inFlight + valid).
 * Keyed by resolved URL + internal header hash.
 * Deduplicates concurrent probes and widens incomplete reads so
 * multi-audio MKV/MP4 containers discover ALL audio & subtitle tracks cleanly.
 */
export function createProbeCache({
  ttlMs = 10 * 60 * 1000,
  maxEntries = 60,
  maxConcurrent = 4,
  maxQueued = 16,
  spawnImpl = defaultSpawn,
} = {}) {
  const valid = new Map();
  const inFlight = new Map();
  let runningProbes = 0;
  const probeWaiters = [];

  async function acquireProbeSlot() {
    if (runningProbes < maxConcurrent) {
      runningProbes++;
      return;
    }
    if (probeWaiters.length >= maxQueued) {
      const err = new Error('PROBE_BUSY');
      err.statusCode = 503;
      throw err;
    }
    await new Promise((resolve) => probeWaiters.push(resolve));
    runningProbes++;
  }

  function releaseProbeSlot() {
    runningProbes = Math.max(0, runningProbes - 1);
    const next = probeWaiters.shift();
    if (next) next();
  }

  function runFfprobe(url, headers, analyzeDuration, probeSize, timeoutMs) {
    return new Promise((resolve, reject) => {
      const args = [
        '-v', 'quiet',
        '-analyzeduration', String(analyzeDuration),
        '-probesize', String(probeSize),
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        '-show_chapters',
      ];
      if (/^https?:\/\//i.test(url)) {
        args.push(...getFfmpegUrlArgs(url));
      }
      const mergedProbeHeaders = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        ...(headers || {}),
      };
      const headerLines = sanitizeFfmpegHeaders(mergedProbeHeaders);
      if (headerLines && /^https?:\/\//i.test(url)) {
        args.push('-headers', `${headerLines}\r\n`);
      }
      args.push(url);

      const proc = spawnImpl('ffprobe', args, { windowsHide: true });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        reject(new Error('PROBE_TIMEOUT'));
      }, timeoutMs);

      proc.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
      proc.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
      proc.on('error', () => {
        clearTimeout(timer);
        reject(new Error('PROBE_SPAWN_ERROR'));
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 || !out.trim()) {
          return reject(new Error(code === 0 ? 'PROBE_EMPTY' : `PROBE_EXIT_${code}`));
        }
        try {
          const parsed = JSON.parse(out);
          const streams = parsed.streams || [];
          const videoStream = streams.find(
            (s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic),
          ) || streams.find((s) => s.codec_type === 'video');
          const audioTracks = [];
          const subtitleTracks = [];
          let audioIdx = 0;
          let subIdx = 0;

          for (const s of streams) {
            if (s.codec_type === 'audio') {
              audioTracks.push(extractStreamTrackMeta(s, audioIdx++, 'audio'));
            } else if (s.codec_type === 'subtitle') {
              const codec = (s.codec_name || '').toLowerCase();
              const supported = ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'].includes(codec);
              if (supported) {
                subtitleTracks.push(extractStreamTrackMeta(s, subIdx, 'subtitle'));
              }
              subIdx++;
            }
          }

          const duration = Number(parsed.format?.duration || 0) || 0;
          const formatName = (parsed.format?.format_name || '').toLowerCase();
          const videoCodec = (videoStream?.codec_name || '').toLowerCase();
          const pixFmt = (videoStream?.pix_fmt || '').toLowerCase();
          const colorTransfer = (videoStream?.color_transfer || '').toLowerCase();
          const doviProfile = Number(
            (videoStream?.side_data_list || []).find((d) => d?.dv_profile !== undefined)?.dv_profile,
          ) || 0;
          const isHdr = detectHdrVideo({
            pixFmt, colorTransfer, doviProfile, colorPrimaries: videoStream?.color_primaries,
          });
          const primaryAudioCodec = (audioTracks[0]?.codec || '').toLowerCase();
          const chapters = Array.isArray(parsed.chapters)
            ? parsed.chapters
                .map((c) => {
                  const startTime = Number(c?.start_time ?? 0);
                  const endTime = Number(c?.end_time ?? 0);
                  const tags = c?.tags && typeof c.tags === 'object' ? c.tags : {};
                  const title = String(tags.title ?? tags.TITLE ?? '').trim();
                  return {
                    startTime: Number.isFinite(startTime) ? startTime : 0,
                    endTime: Number.isFinite(endTime) ? endTime : 0,
                    title,
                  };
                })
                .filter((c) => c.endTime > c.startTime || c.startTime > 0)
            : [];

          const isBrowserDirect =
            (formatName.includes('mp4') || formatName.includes('webm') || formatName.includes('matroska')) &&
            ['h264', 'vp8', 'vp9', 'av1'].includes(videoCodec) &&
            !(videoCodec === 'h264' && (isHdr || isHighBitDepth(pixFmt))) &&
            ['aac', 'mp3', 'opus', 'vorbis', ''].includes(primaryAudioCodec);

          const canDirectPlayHevc =
            (formatName.includes('mp4') || formatName.includes('matroska')) &&
            ['hevc', 'h265'].includes(videoCodec) &&
            ['aac', 'mp3', 'opus', 'vorbis', 'flac', ''].includes(primaryAudioCodec);

          resolve({
            duration,
            formatName,
            videoCodec,
            pixFmt,
            colorTransfer,
            isHdr,
            doviProfile,
            sizeBytes: Number(parsed.format?.size) || 0,
            width: videoStream?.width || 0,
            height: videoStream?.height || 0,
            audioTracks,
            subtitleTracks,
            chapters,
            canDirectPlay: isBrowserDirect,
            canDirectPlayHevc,
          });
        } catch {
          reject(new Error('PROBE_PARSE_ERROR'));
        }
      });
    });
  }

  /** `input` is what FFprobe opens (pinned or relayed URL); the cache stays keyed by the real one. */
  async function probe(url, headers = {}, input = { url, headers }) {
    const key = `${url}\0${hashHeaders(headers)}`;
    const cached = valid.get(key);
    if (cached && Date.now() - cached.ts < ttlMs) {
      return cached.info;
    }

    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async () => {
      await acquireProbeSlot();
      try {
        // Torrents can still be fetching their first pieces. Keep their original budget.
        const p2p = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/api\/p2p\//i.test(url);
        const incomplete = info => !info.duration || !info.videoCodec || !info.width || !info.height ||
          !info.audioTracks.length || info.audioTracks.some(track => !track.codec);
        let info = p2p ? await runFfprobe(input.url, input.headers, 5000000, 8000000, 28000)
          : await runFfprobe(input.url, input.headers, 1000000, 1200000, 8500);
        if (incomplete(info)) {
          try {
            const wider = await runFfprobe(input.url, input.headers, 10000000, 16000000, p2p ? 28000 : 6000);
            if (!incomplete(wider) || wider.duration > info.duration || wider.audioTracks.length > info.audioTracks.length) {
              info = wider;
            }
          } catch {
            // Keep initial valid result
          }
        }
        valid.delete(key);
        valid.set(key, { ts: Date.now(), info });
        while (valid.size > maxEntries) {
          const oldest = valid.keys().next().value;
          if (oldest) valid.delete(oldest);
          else break;
        }
        return info;
      } finally {
        releaseProbeSlot();
      }
    })();

    inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    }
  }

  function getCached(url, headers = {}) {
    if (!url) return null;
    const key = `${url}\0${hashHeaders(headers)}`;
    const cached = valid.get(key);
    if (cached && Date.now() - cached.ts < ttlMs) {
      return cached.info;
    }
    return null;
  }

  return { probe, getCached, clear: () => { valid.clear(); inFlight.clear(); } };
}

/**
 * Classify raw FFmpeg stderr into safe, privacy-preserving diagnostic codes.
 * NEVER returns raw URLs, headers, query params, or stderr text.
 */
export function classifyFfmpegFailure(stderrLog = '', timedOut = false) {
  if (timedOut) {
    return { code: 'HLS_TIMEOUT', status: 504, message: 'Tiempo de espera agotado al preparar el vídeo', retryCpu: false, retryNoTonemap: false };
  }
  const s = String(stderrLog || '').toLowerCase();
  if (/401 unauthorized|403 forbidden|server returned 401|server returned 403/.test(s)) {
    return { code: 'HLS_AUTH_FAILED', status: 502, message: 'La fuente rechazó el acceso al vídeo', retryCpu: false, retryNoTonemap: false };
  }
  if (/404 not found|server returned 404|410 gone|no such file|connection refused|failed to resolve hostname/.test(s)) {
    return { code: 'HLS_INPUT_NOT_FOUND', status: 502, message: 'No se pudo acceder a esta fuente de vídeo', retryCpu: false, retryNoTonemap: false };
  }
  if (/no such filter:\s*'?(?:zscale|tonemap)'?|libzimg|parsed_zscale|parsed_tonemap|error initializing filter '(?:zscale|tonemap)'|zscale|no path between colorspaces/.test(s)) {
    return { code: 'HLS_TONEMAP_FAILED', status: 500, message: 'El filtro HDR no es compatible con esta compilación', retryCpu: false, retryNoTonemap: true };
  }
  if (/nvenc|cuda|cannot load nvcuda|no capable devices found|unsupported device|incompatible client key|10 bit|yuv420p10/.test(s)) {
    return { code: 'HLS_NVENC_FAILED', status: 500, message: 'El codificador de hardware no admitió esta fuente', retryCpu: true, retryNoTonemap: false };
  }
  if (/h264_qsv|qsv|libmfx|mfx|h264_amf|amf|videotoolbox|vt_h264|h264_vaapi|vaapi|libva|renderd128/.test(s)) {
    return { code: 'HLS_HW_ENCODER_FAILED', status: 500, message: 'El codificador de hardware no admitió esta fuente', retryCpu: true, retryNoTonemap: false };
  }
  return { code: 'HLS_START_FAILED', status: 500, message: 'FFmpeg no pudo abrir este enlace de vídeo', retryCpu: true, retryNoTonemap: false };
}

/**
 * Windows-safe bounded recursive directory removal (handles transient EBUSY/EPERM).
 */
export function removeDirSafe(targetDir, rootGuard, retries = 4, delayMs = 350) {
  if (!targetDir || !rootGuard) return;
  const resolvedRoot = path.resolve(rootGuard);
  const resolvedTarget = path.resolve(targetDir);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) return;

  const attempt = (left) => {
    try {
      if (!fs.existsSync(resolvedTarget)) return;
      fs.rmSync(resolvedTarget, { recursive: true, force: true });
    } catch {
      if (left > 0) {
        setTimeout(() => attempt(left - 1), delayMs);
      }
    }
  };
  setTimeout(() => attempt(retries), delayMs);
}

/** Source time (seconds) where a fragmented MP4 segment written with -copyts starts: its earliest track. */
export function fragmentStartSec(init, segment) {
  const moof = segment.indexOf('moof');
  if (moof < 4) return null;
  const header = segment.subarray(moof - 4, moof - 4 + segment.readUInt32BE(moof - 4));
  const starts = [];
  let mdhd = init.indexOf('mdhd');
  let tfdt = header.indexOf('tfdt');
  while (mdhd > 0 && tfdt > 0) {
    const timescale = init.readUInt32BE(mdhd + (init[mdhd + 4] === 1 ? 24 : 16));
    const ticks = header[tfdt + 4] === 1 ? Number(header.readBigUInt64BE(tfdt + 8)) : header.readUInt32BE(tfdt + 8);
    if (timescale > 0) starts.push(ticks / timescale);
    mdhd = init.indexOf('mdhd', mdhd + 4);
    tfdt = header.indexOf('tfdt', tfdt + 4);
  }
  return starts.length ? Math.min(...starts) : null;
}

/**
 * Owner-scoped HLS Session Manager (Bloque 6.1 + 6.3).
 * - Separates player instance (`ownerId`), generation (`generation`), and concrete HLS `sessionId`.
 * - Replaces ONLY sessions belonging to the same `ownerId`, never other tabs.
 * - Rejects stale/superseded generations at every async boundary.
 * - Uses isolated attempt subdirectories for NVENC -> CPU fallback.
 * - Uses fs.watch + 25ms backup poll + temp_file atomic rename to minimize HLS startup latency.
 * - Reaps truly abandoned sessions only after idleTtlMs (default 45 min) to preserve long pauses.
 */
export function createHlsSessionManager({
  hlsRoot,
  resolveUrl,
  validateUrl = null,
  getHasNvenc = () => false,
  getHwEncoder = null,
  getCachedProbe = null,
  relay = null,
  spawnImpl = defaultSpawn,
  maxConcurrentSessions = 6,
  idleTtlMs = 45 * 60 * 1000,
  startTimeoutMs = 20000,
} = {}) {
  const activeSessions = new Map(); // sessionId -> session
  const ownerLatestGen = new Map(); // ownerId -> number
  let zscaleKnownMissing = false;

  fs.mkdirSync(hlsRoot, { recursive: true });

  /** Copied HEVC keeps its full size on disk while it plays; very large files are transcoded instead. */
  function fitsOnDisk(sizeBytes) {
    try {
      const { bavail, bsize } = fs.statfsSync(hlsRoot);
      return sizeBytes > 0 && sizeBytes < (bavail * bsize) / 2;
    } catch {
      return false;
    }
  }

  function resolveActiveHwEncoder() {
    if (typeof getHwEncoder === 'function') {
      const enc = getHwEncoder();
      if (SUPPORTED_HW_ENCODERS.includes(enc)) return enc;
      return null;
    }
    return getHasNvenc() ? 'nvenc' : null;
  }

  function stopSession(sessionId, removeDir = true, { sync = false } = {}) {
    const session = activeSessions.get(sessionId);
    if (!session) return false;
    activeSessions.delete(sessionId);
    session.stopped = true;
    try {
      session.proc?.kill('SIGKILL');
    } catch {}
    if (removeDir && session.dir) {
      if (sync) {
        const resolvedRoot = path.resolve(hlsRoot);
        const resolvedTarget = path.resolve(session.dir);
        if (resolvedTarget.startsWith(resolvedRoot + path.sep)) {
          try { fs.rmSync(resolvedTarget, { recursive: true, force: true }); } catch {}
        }
      } else {
        removeDirSafe(session.dir, hlsRoot);
      }
    }
    return true;
  }

  function stopOwnerSessions(ownerId, keepSessionId = null) {
    if (!ownerId) return;
    for (const [id, s] of activeSessions) {
      if (s.ownerId === ownerId && id !== keepSessionId) {
        stopSession(id, true);
      }
    }
  }

  function stopAllSessions(opts = {}) {
    for (const [id] of activeSessions) {
      stopSession(id, true, opts);
    }
  }

  function reapIdleSessions() {
    const now = Date.now();
    for (const [id, s] of activeSessions) {
      if (now - s.lastAccessAt > idleTtlMs) {
        stopSession(id, true);
      }
    }
  }

  function touchSession(sessionId) {
    const s = activeSessions.get(sessionId);
    if (s) s.lastAccessAt = Date.now();
    return s || null;
  }

  function getSessionFilePath(sessionId, file) {
    const s = touchSession(sessionId);
    if (!s) return null;
    const baseDir = s.serveDir || s.dir;
    const segment = /^seg_(\d+)\./.exec(file);
    if (segment) s.lastServed = Number(segment[1]);
    const candidate = path.resolve(baseDir, file);
    if (!candidate.startsWith(path.resolve(baseDir) + path.sep)) return null;
    return candidate;
  }

  /** True once FFmpeg is about two minutes ahead of the viewer, so it stops filling the disk. */
  function isFarAhead(sessionId) {
    const s = activeSessions.get(sessionId);
    if (!s) return false;
    const next = String((s.lastServed || 0) + (s.fragmented ? 240 : 60)).padStart(4, '0');
    return fs.existsSync(path.join(s.serveDir, `seg_${next}.${s.fragmented ? 'm4s' : 'ts'}`));
  }

  function isCurrentGeneration(ownerId, generation) {
    return ownerLatestGen.get(ownerId) === generation;
  }

  function buildFfmpegArgs({
    resolvedUrl,
    seekSeconds,
    audioTrack,
    videoCodec,
    headers,
    hwEncoder,
    isHdr = false,
    highBitDepth = false,
    useTonemap = true,
    fragmented = false,
    surround = false,
    playlistPath,
    segmentPattern,
  }) {
    const args = ['-hide_banner', '-loglevel', 'warning'];

    const mergedHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      ...(headers || {}),
    };
    const headerLines = sanitizeFfmpegHeaders(mergedHeaders);
    if (headerLines && /^https?:\/\//i.test(resolvedUrl)) {
      args.push('-headers', `${headerLines}\r\n`);
    }

    // Restrict FFmpeg input protocols strictly to HTTP(S)/TCP/TLS/HLS (blocks file://, concat:, etc.)
    // VOD reconnect policy: reconnect transient stream drops, NEVER reconnect_at_eof (fixes VOD EOF loop)
    if (/^https?:\/\//i.test(resolvedUrl)) {
      args.push(
        ...getFfmpegUrlArgs(resolvedUrl),
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
      );
    }

    if (seekSeconds > 0) {
      // Copied video can only start on a keyframe: start the audio there too and keep source times.
      if (fragmented) args.push('-noaccurate_seek', '-copyts');
      args.push('-ss', seekSeconds.toFixed(2));
    }

    const { args: videoArgs, preInputArgs = [], encoderUsed } = fragmented
      ? { args: ['-c:v', 'copy', ...(videoCodec === 'h264' ? [] : ['-tag:v', 'hvc1'])], encoderUsed: 'copy' }
      : buildVideoEncoderArgs({ videoCodec, hwEncoder, isHdr, highBitDepth, useTonemap });
    if (preInputArgs.length > 0) {
      args.push(...preInputArgs);
    }

    // On mid-stream seeks (seekSeconds > 0), the stream was already probed so smaller probe/analyze windows
    // and immediate packet flushing cut seek restart latency noticeably on Debrid/MKV sources.
    const isSeekStart = seekSeconds > 0;
    args.push(
      '-fflags', '+genpts+discardcorrupt',
      '-analyzeduration', isSeekStart ? '220000' : '500000',
      '-probesize', isSeekStart ? '380000' : '850000',
    );
    args.push('-i', resolvedUrl);
    // Uppercase V ignores attached cover art / MJPEG thumbnails embedded in MKVs (P1-18c)
    args.push('-map', '0:V:0');
    args.push('-map', `0:a:${Math.max(0, Number(audioTrack) || 0)}?`);
    args.push('-sn');
    args.push(...videoArgs);

    // Publish the first transcoded segments early instead of waiting a full 2s GOP.
    // Copy mode must keep the original file's keyframes.
    const earlySegment = encoderUsed !== 'copy';
    if (earlySegment) args.push('-force_key_frames', '0.24,0.75,1.25,2,3,4,5,6');
    args.push(
      '-flush_packets', '1',
      '-c:a', 'aac',
      // aformat keeps mono and stereo sources as they are and folds 7.1 into 5.1
      ...(surround
        ? ['-af', 'aformat=channel_layouts=5.1|stereo|mono', '-b:a', '384k']
        : ['-ac', '2', '-b:a', '192k']),
      '-ar', '48000',
      '-max_muxing_queue_size', '1024',
      '-f', 'hls',
      // FFmpeg ignores hls_init_time when hls_list_size is 0
      ...(earlySegment ? ['-hls_init_time', '0.2', '-hls_time', '2', '-hls_list_size', '999999'] : []),
      ...(fragmented ? ['-hls_segment_type', 'fmp4', '-hls_time', '0.5', '-hls_list_size', '0'] : []),
      // Keeps the source time inside each fragment, read back by fragmentStartSec
      ...(fragmented && isSeekStart ? ['-hls_segment_options', 'movflags=+frag_discont'] : []),
      ...(!earlySegment && !fragmented ? ['-hls_time', '2', '-hls_list_size', '0'] : []),
      '-hls_flags', fragmented ? 'split_by_time+temp_file' : 'independent_segments+temp_file',
      '-hls_segment_filename', segmentPattern,
      playlistPath,
    );
    // With backslashes FFmpeg writes init.mp4 to its working directory instead of here
    if (fragmented) args.push(...args.splice(-2).map((p) => p.replaceAll('\\', '/')));
    return { args, encoderUsed };
  }

  /**
   * Check whether index.m3u8 exists, references a valid .ts segment inside attemptDir,
   * and that first referenced segment exists with size > 0.
   */
  function isPlaylistReady(attemptDir, playlistPath) {
    try {
      if (!fs.existsSync(playlistPath)) return false;
      const content = fs.readFileSync(playlistPath, 'utf8');
      const lines = content.split(/\r?\n/);
      const segments = lines.filter((l) => l && !l.startsWith('#') && /\.(ts|m4s)$/i.test(l.trim()));
      const firstSeg = segments[0];
      if (!firstSeg) return false;
      // Half-second fragments: with only one, playback would run dry before the next playlist reload
      if (/\.m4s$/i.test(firstSeg) && segments.length < 2 && !content.includes('#EXT-X-ENDLIST')) return false;
      const segName = path.basename(firstSeg.trim());
      if (segName !== firstSeg.trim()) return false;
      const segPath = path.join(attemptDir, segName);
      const st = fs.statSync(segPath);
      if (segName.endsWith('.m4s') && !fs.statSync(path.join(attemptDir, 'init.mp4')).size) return false;
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  async function startSession({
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
    fastCopy = false, // the player can start H.264 copies from fragments cut by time
    copyHevc = false, // the player decodes this HEVC in hardware
    surround = false, // the player's sound output has 5.1 or more
    signal,
  }) {
    reapIdleSessions();

    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
      return { ok: false, status: 400, code: 'HLS_INVALID_URL', error: 'URL de vídeo no válida' };
    }
    if (typeof validateUrl === 'function') {
      try {
        await validateUrl(url.trim());
      } catch (err) {
        return {
          ok: false,
          status: err?.statusCode === 502 ? 502 : 400,
          code: 'HLS_INVALID_URL',
          error: 'URL de vídeo no permitida',
        };
      }
    }

    const effectiveOwner = ownerId && String(ownerId).trim()
      ? String(ownerId).trim().slice(0, 64)
      : `anon-${crypto.randomBytes(6).toString('hex')}`;
    const prevGen = ownerLatestGen.get(effectiveOwner) || 0;
    const effectiveGen =
      Number.isFinite(Number(generation)) && Number(generation) > 0
        ? Number(generation)
        : prevGen + 1;

    // Reject obsolete generation immediately BEFORE touching any active session
    if (effectiveGen < prevGen) {
      return { ok: false, obsolete: true, status: 409, code: 'HLS_OBSOLETE', error: 'Solicitud obsoleta' };
    }

    // Register accepted generation before the first await
    ownerLatestGen.set(effectiveOwner, effectiveGen);

    // Count active sessions belonging to OTHER owners
    let otherActive = 0;
    for (const s of activeSessions.values()) {
      if (s.ownerId !== effectiveOwner) otherActive++;
    }
    if (otherActive >= maxConcurrentSessions) {
      return {
        ok: false,
        status: 503,
        code: 'HLS_CAPACITY',
        error: 'Demasiadas sesiones de vídeo activas en este servidor',
      };
    }

    // Stop ONLY previous sessions of THIS owner (never other tabs!)
    stopOwnerSessions(effectiveOwner);

    const tResolve0 = Date.now();
    let resolvedUrl;
    let ffmpegUrl;
    let ffmpegHeaders;
    let finalHeaders;
    try {
      resolvedUrl = await resolveUrl(url, headers || {});
      if (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl)) {
        return { ok: false, status: 400, code: 'HLS_INVALID_URL', error: 'URL resuelta no permitida' };
      }
      ffmpegHeaders = finalHeaders = headersForHost(headers || {}, url, resolvedUrl);
      if (typeof validateUrl === 'function') {
        const validated = await validateUrl(resolvedUrl);
        const pinned = pinUrlForFfmpeg(resolvedUrl, validated);
        ffmpegUrl = pinned.url;
        ffmpegHeaders = { ...pinned.extraHeaders, ...finalHeaders };
      } else {
        ffmpegUrl = resolvedUrl;
      }
    } catch (err) {
      return {
        ok: false,
        status: err?.statusCode === 502 ? 502 : 400,
        code: 'HLS_INVALID_URL',
        error: 'URL de vídeo no permitida',
      };
    }
    const resolveMs = Date.now() - tResolve0;

    if (signal?.aborted || !isCurrentGeneration(effectiveOwner, effectiveGen)) {
      return { ok: false, obsolete: true, status: 409, code: 'HLS_OBSOLETE', error: 'Solicitud cancelada' };
    }

    const sessionId = crypto.randomBytes(8).toString('hex');
    const sessionDir = path.join(hlsRoot, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    try {
      fs.writeFileSync(path.join(sessionDir, '.notflix-pid'), String(process.pid), 'utf8');
    } catch {}
    const seekSeconds = Math.max(0, Number(startTime) || 0);

    const cachedProbe = typeof getCachedProbe === 'function'
      ? getCachedProbe(resolvedUrl, finalHeaders) || getCachedProbe(url, headers || {})
      : null;
    const highBitDepth = isHighBitDepth(pixFmt || cachedProbe?.pixFmt);
    let effectiveIsHdr = false;
    if (typeof isHdr === 'boolean') {
      effectiveIsHdr = isHdr;
    } else if (pixFmt || colorTransfer) {
      effectiveIsHdr = detectHdrVideo({ pixFmt, colorTransfer });
    } else {
      effectiveIsHdr = Boolean(cachedProbe?.isHdr);
    }

    const canCopy = videoCodec === 'h264'
      ? fastCopy && !effectiveIsHdr && !highBitDepth
      : copyHevc && ['hevc', 'h265'].includes(videoCodec) &&
        Boolean(cachedProbe) && cachedProbe.doviProfile !== 5 && fitsOnDisk(cachedProbe.sizeBytes);

    const launchAttempt = (attemptIndex, hwEnc, hdrFlag, tonemapFlag, inputUrl, fragmented) => {
      return new Promise((resolve) => {
        if (signal?.aborted || !isCurrentGeneration(effectiveOwner, effectiveGen)) {
          return resolve({ ok: false, obsolete: true });
        }

        const attemptDir = path.join(sessionDir, `a${attemptIndex}`);
        fs.mkdirSync(attemptDir, { recursive: true });
        const playlistPath = path.join(attemptDir, 'index.m3u8');
        const segmentPattern = path.join(attemptDir, `seg_%04d.${fragmented ? 'm4s' : 'ts'}`);

        const { args, encoderUsed } = buildFfmpegArgs({
          resolvedUrl: inputUrl || ffmpegUrl,
          seekSeconds,
          audioTrack,
          videoCodec,
          headers: ffmpegHeaders,
          hwEncoder: hwEnc,
          isHdr: hdrFlag,
          highBitDepth,
          useTonemap: tonemapFlag,
          fragmented,
          surround,
          playlistPath,
          segmentPattern,
        });

        const tSpawn0 = Date.now();
        const proc = spawnImpl('ffmpeg', args, { windowsHide: true });
        let stderrLog = '';
        let settled = false;
        let watcher = null;
        let pollTimer = null;
        let timeoutTimer = null;

        const session = {
          id: sessionId,
          startTime: seekSeconds,
          ownerId: effectiveOwner,
          generation: effectiveGen,
          dir: sessionDir,
          serveDir: attemptDir,
          fragmented,
          proc,
          encoderUsed,
          createdAt: Date.now(),
          lastAccessAt: Date.now(),
          exited: false,
          exitCode: null,
          stopped: false,
        };
        activeSessions.set(sessionId, session);

        const cleanupWaiters = () => {
          if (watcher) {
            try { watcher.close(); } catch {}
            watcher = null;
          }
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
        };

        const finish = (result) => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          resolve(result);
        };

        const onAbort = () => {
          stopSession(sessionId, true);
          finish({ ok: false, obsolete: true });
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        const checkReady = () => {
          if (settled) return;
          if (session.stopped || !isCurrentGeneration(effectiveOwner, effectiveGen)) {
            stopSession(sessionId, true);
            finish({ ok: false, obsolete: true });
            return;
          }
          if (isPlaylistReady(attemptDir, playlistPath)) {
            if (fragmented && seekSeconds > 0) {
              try {
                const at = fragmentStartSec(
                  fs.readFileSync(path.join(attemptDir, 'init.mp4')),
                  fs.readFileSync(path.join(attemptDir, 'seg_0000.m4s')),
                );
                if (at !== null) session.startTime = at;
              } catch {}
            }
            finish({ ok: true, encoderUsed, startTime: session.startTime, hlsReadyMs: Date.now() - tSpawn0 });
            return;
          }
          if (session.exited && session.exitCode !== 0) {
            finish({ ok: false, stderrLog, encoderUsed });
          }
        };

        proc.stderr?.on('data', (chunk) => {
          stderrLog = (stderrLog + chunk.toString('utf8')).slice(-2500);
        });
        proc.on('error', () => {
          session.exited = true;
          session.exitCode = -1;
          finish({ ok: false, stderrLog: 'spawn_error', encoderUsed });
        });
        proc.on('close', (code) => {
          session.exited = true;
          session.exitCode = code;
          checkReady();
        });

        // Fast event-driven watcher + 25ms backup poll (replaces 200ms blind sleep)
        try {
          watcher = fs.watch(attemptDir, () => checkReady());
          watcher.on('error', () => {});
        } catch {}
        pollTimer = setInterval(checkReady, 25);
        timeoutTimer = setTimeout(() => {
          finish({ ok: false, timeout: true, stderrLog, encoderUsed });
        }, startTimeoutMs);

        checkReady();
      });
    };

    let currentHw = resolveActiveHwEncoder();
    let currentTonemap = effectiveIsHdr && !zscaleKnownMissing;
    let attemptIndex = 0;

    let inputUrl = relay ? await relay.url(resolvedUrl, finalHeaders, sessionId) : null;
    let fragmented = canCopy;

    let attempt = await launchAttempt(attemptIndex++, currentHw, effectiveIsHdr, currentTonemap, inputUrl, fragmented);
    if (attempt.obsolete) {
      stopSession(sessionId, true);
      return { ok: false, obsolete: true, status: 409, code: 'HLS_OBSOLETE', error: 'Solicitud obsoleta' };
    }

    // Controlled fallbacks in ISOLATED subdirectories:
    //  1) If zscale/tonemap fails (e.g. FFmpeg build without libzimg), retry with plain format=yuv420p.
    //  2) If HW encoder fails (nvenc/qsv/amf/videotoolbox), retry on CPU libx264.
    //  3) If the relay cannot serve this source, read it directly; if copying fails, transcode.
    while (!attempt.ok && !attempt.obsolete && !attempt.timeout && attemptIndex < 5) {
      const cls = classifyFfmpegFailure(attempt.stderrLog, false);
      // Reading it showed what it is: a playlist, or something the relay cannot serve (null)
      const nextInput = inputUrl ? await relay.url(resolvedUrl, finalHeaders, sessionId) : null;
      if (nextInput !== inputUrl) {
        inputUrl = nextInput;
        stopSession(sessionId, false);
        attempt = await launchAttempt(attemptIndex++, currentHw, effectiveIsHdr, currentTonemap, inputUrl, fragmented);
      } else if (fragmented) {
        fragmented = false;
        stopSession(sessionId, false);
        attempt = await launchAttempt(attemptIndex++, currentHw, effectiveIsHdr, currentTonemap, inputUrl, false);
      } else if (cls.retryNoTonemap && currentTonemap) {
        if (/no such filter:\s*'?(?:zscale|tonemap)'?|libzimg/i.test(attempt.stderrLog || '')) {
          zscaleKnownMissing = true;
        }
        console.warn(`[Notflix Web] HLS HDR tonemap fallback (${cls.code}) -> format=yuv420p`);
        currentTonemap = false;
        stopSession(sessionId, false); // kill failed proc, keep sessionDir for isolated next attempt
        attempt = await launchAttempt(attemptIndex++, currentHw, effectiveIsHdr, false, inputUrl, false);
      } else if (cls.retryCpu && currentHw && !(videoCodec === 'h264' && !effectiveIsHdr && !highBitDepth)) {
        console.warn(`[Notflix Web] HLS encoder fallback (${cls.code}) -> libx264`);
        currentHw = null;
        stopSession(sessionId, false); // kill failed proc, keep sessionDir for isolated next attempt
        attempt = await launchAttempt(attemptIndex++, null, effectiveIsHdr, currentTonemap, inputUrl, false);
      } else {
        break;
      }
    }

    if (attempt.obsolete || signal?.aborted || !isCurrentGeneration(effectiveOwner, effectiveGen)) {
      stopSession(sessionId, true);
      return { ok: false, obsolete: true, status: 409, code: 'HLS_OBSOLETE', error: 'Solicitud obsoleta' };
    }

    if (attempt.ok) {
      return {
        ok: true,
        sessionId,
        playlistUrl: `/api/media/hls/${sessionId}/index.m3u8`,
        startTime: attempt.startTime,
        fragmented,
        encoder: attempt.encoderUsed,
        tonemapped: Boolean(effectiveIsHdr && currentTonemap && attempt.encoderUsed !== 'copy'),
        resolveMs,
        hlsReadyMs: attempt.hlsReadyMs,
      };
    }

    const cls = classifyFfmpegFailure(attempt.stderrLog, Boolean(attempt.timeout));
    console.error(`[Notflix Web] HLS start failed (${cls.code})`);
    stopSession(sessionId, true);
    return {
      ok: false,
      status: cls.status,
      code: cls.code,
      error: cls.message,
    };
  }

  return {
    startSession,
    stopSession,
    stopOwnerSessions,
    stopAllSessions,
    touchSession,
    getSessionFilePath,
    isFarAhead,
    reapIdleSessions,
    getActiveCount: () => activeSessions.size,
    getActiveSessions: () => Array.from(activeSessions.values()),
    getActiveSessionDirs: () => new Set(Array.from(activeSessions.values()).map((s) => path.resolve(s.dir))),
  };
}

/**
 * Concurrency-limited queue for thumbnail FFmpeg extractions (Bloque 6.4 §9.3).
 * Ensures hovering across 30 buckets never spawns 30 FFmpeg processes at once.
 */
export function createThumbQueue({ maxConcurrent = 2, maxQueued = 6 } = {}) {
  let running = 0;
  const highQueue = [];
  const lowQueue = [];

  function next() {
    while (running < maxConcurrent && (highQueue.length > 0 || lowQueue.length > 0)) {
      // Urgent hover requests (LIFO) ALWAYS preempt background read-ahead (FIFO)
      const item = highQueue.length > 0 ? highQueue.pop() : lowQueue.shift();
      running++;
      item
        .fn()
        .then(item.resolve, item.reject)
        .finally(() => {
          running--;
          next();
        });
    }
  }

  return {
    enqueue(fn, { priority = 'high' } = {}) {
      return new Promise((resolve, reject) => {
        const totalQueued = highQueue.length + lowQueue.length;
        if (totalQueued >= maxQueued) {
          // Drop oldest low-priority item first; otherwise drop oldest high-priority hover item
          const dropped = lowQueue.length > 0 ? lowQueue.shift() : highQueue.shift();
          dropped?.reject(new Error('THUMB_SUPERSEDED'));
        }
        if (priority === 'low') {
          lowQueue.push({ fn, resolve, reject });
        } else {
          highQueue.push({ fn, resolve, reject });
        }
        next();
      });
    },
    stats() {
      return { running, queued: highQueue.length + lowQueue.length };
    },
  };
}

/**
 * In-memory LRU + TTL cache for FFmpeg embedded MKV/video subtitle extractions (P1-18).
 * Caps at 24 VTT tracks for 20 minutes, deduplicates concurrent extractions with waiter tracking,
 * uses `-analyzeduration 5M -probesize 5M` for faster startup, and enforces a 25s timeout.
 */
export function createSubtitleCache({
  maxEntries = 24,
  ttlMs = 20 * 60 * 1000,
  timeoutMs = 25 * 1000,
  maxBytes = 8 * 1024 * 1024,
  spawnImpl = defaultSpawn,
  now = Date.now,
} = {}) {
  const valid = new Map(); // key -> { vtt, ts }
  const inFlight = new Map(); // key -> { promise, waiters, abortProc }

  function pruneExpired() {
    const t = now();
    for (const [k, v] of valid) {
      if (t - v.ts >= ttlMs) valid.delete(k);
    }
  }

  function cacheSet(key, vtt) {
    valid.delete(key);
    valid.set(key, { vtt, ts: now() });
    while (valid.size > maxEntries) {
      const oldest = valid.keys().next().value;
      if (oldest !== undefined) valid.delete(oldest);
      else break;
    }
  }

  async function extract({ url, headers = {}, trackIndex = 0, signal } = {}) {
    pruneExpired();
    const safeTrack = Math.max(0, Math.floor(Number(trackIndex) || 0));
    const key = `${url}\0${hashHeaders(headers)}\0${safeTrack}`;

    const cached = valid.get(key);
    if (cached && now() - cached.ts < ttlMs) {
      // Refresh LRU position
      valid.delete(key);
      valid.set(key, cached);
      return { vtt: cached.vtt, cache: 'HIT' };
    }

    let flight = inFlight.get(key);
    const shared = Boolean(flight);
    if (!flight) {
      let proc = null;
      let settled = false;
      let timer = null;
      const chunks = [];
      let totalBytes = 0;

      const mergedSubHeaders = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        ...(headers || {}),
      };
      const headerLines = sanitizeFfmpegHeaders(mergedSubHeaders);

      const args = [
        '-hide_banner',
        '-loglevel', 'error',
        '-analyzeduration', '5M',
        '-probesize', '5M',
        ...(/^https?:\/\//i.test(url) ? getFfmpegUrlArgs(url) : []),
        ...(headerLines && /^https?:\/\//i.test(url) ? ['-headers', `${headerLines}\r\n`] : []),
        '-i', url,
        '-map', `0:s:${safeTrack}`,
        '-f', 'webvtt',
        'pipe:1',
      ];

      let finishResolve;
      let finishReject;
      const promise = new Promise((res, rej) => {
        finishResolve = res;
        finishReject = rej;
      });

      const settle = (err, vtt) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        inFlight.delete(key);
        if (err) {
          finishReject(err);
        } else {
          cacheSet(key, vtt);
          finishResolve(vtt);
        }
      };

      const abortProc = (reason = 'SUBTITLE_ABORTED') => {
        const err = new Error(reason);
        err.code = reason;
        settle(err);
        try { proc?.kill('SIGKILL'); } catch {}
      };

      try {
        proc = spawnImpl('ffmpeg', args, { windowsHide: true });
      } catch {
        const err = new Error('SUBTITLE_SPAWN_ERROR');
        err.code = 'SUBTITLE_SPAWN_ERROR';
        throw err;
      }

      timer = setTimeout(() => {
        abortProc('SUBTITLE_TIMEOUT');
      }, timeoutMs);

      proc.stderr?.resume?.();
      proc.stdout?.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          abortProc('SUBTITLE_TOO_LARGE');
          return;
        }
        chunks.push(buf);
      });
      proc.on('error', () => {
        const err = new Error('SUBTITLE_SPAWN_ERROR');
        err.code = 'SUBTITLE_SPAWN_ERROR';
        settle(err);
      });
      proc.on('close', (code) => {
        if (settled) return;
        if (code !== 0) {
          const err = new Error(`SUBTITLE_EXIT_${code}`);
          err.code = 'SUBTITLE_FAILED';
          return settle(err);
        }
        const vtt = Buffer.concat(chunks).toString('utf8');
        if (!vtt.trim()) {
          const err = new Error('SUBTITLE_EMPTY');
          err.code = 'SUBTITLE_EMPTY';
          return settle(err);
        }
        settle(null, vtt);
      });

      flight = { promise, waiters: 0, abortProc };
      inFlight.set(key, flight);
    }

    flight.waiters++;
    let onAbort = null;
    try {
      if (signal?.aborted) {
        const err = new Error('SUBTITLE_ABORTED');
        err.code = 'SUBTITLE_ABORTED';
        throw err;
      }
      const vtt = await new Promise((resolve, reject) => {
        onAbort = () => {
          const err = new Error('SUBTITLE_ABORTED');
          err.code = 'SUBTITLE_ABORTED';
          reject(err);
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        flight.promise.then(resolve, reject);
      });
      return { vtt, cache: shared ? 'SHARED' : 'MISS' };
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      flight.waiters--;
      if (flight.waiters <= 0 && inFlight.get(key) === flight) {
        flight.abortProc('SUBTITLE_ABORTED');
      }
    }
  }

  return {
    extract,
    size: () => {
      pruneExpired();
      return valid.size;
    },
    clear: () => {
      for (const f of inFlight.values()) {
        f.abortProc('SUBTITLE_CLEARED');
      }
      inFlight.clear();
      valid.clear();
    },
  };
}

/**
 * Multi-tab P2P session registry (P1-18).
 * - Isolates sessions by `ownerId` (`clientSessionId`) so opening a torrent in Tab B
 *   never kills Tab A's active P2P session.
 * - Replaces an existing torrent ONLY if it belongs exclusively to the same `ownerId`,
 *   or if concurrent sessions reach `maxSessions` (default 3), evicting the oldest inactive one.
 */
export function createP2pSessionRegistry({
  maxSessions = 3,
  onDestroy = () => {},
  now = Date.now,
} = {}) {
  const sessions = new Map(); // infoHash -> entry

  function normalizeOwner(ownerId) {
    if (ownerId === undefined || ownerId === null) return null;
    const clean = String(ownerId).trim().slice(0, 64);
    return clean || null;
  }

  function destroyHash(rawHash, opts = {}) {
    const hash = String(rawHash || '').toLowerCase();
    const entry = sessions.get(hash);
    if (!entry) return false;
    sessions.delete(hash);
    try {
      onDestroy(entry, opts);
    } catch {}
    return true;
  }

  function detachOwnerFromOthers(owner, keepHash) {
    if (!owner) return;
    for (const [h, entry] of Array.from(sessions.entries())) {
      if (h === keepHash) continue;
      if (entry.owners.has(owner)) {
        entry.owners.delete(owner);
        if (entry.owners.size === 0) {
          destroyHash(h);
        }
      }
    }
  }

  function evictIfNeeded(excludeHash) {
    while (sessions.size >= maxSessions) {
      let oldestInactive = null;
      let oldestAny = null;
      for (const entry of sessions.values()) {
        if (entry.infoHash === excludeHash) continue;
        if (!oldestAny || entry.lastAccessAt < oldestAny.lastAccessAt) {
          oldestAny = entry;
        }
        if (entry.activeStreams <= 0) {
          if (!oldestInactive || entry.lastAccessAt < oldestInactive.lastAccessAt) {
            oldestInactive = entry;
          }
        }
      }
      const victim = oldestInactive || oldestAny;
      if (!victim) break;
      destroyHash(victim.infoHash);
    }
  }

  function claim(rawHash, rawOwnerId, factory) {
    const hash = String(rawHash || '').toLowerCase();
    const owner = normalizeOwner(rawOwnerId);

    detachOwnerFromOthers(owner, hash);

    const existing = sessions.get(hash);
    if (existing) {
      existing.lastAccessAt = now();
      if (owner) existing.owners.add(owner);
      return { entry: existing, reused: true };
    }

    evictIfNeeded(hash);

    const t = now();
    const base = {
      infoHash: hash,
      owners: new Set(owner ? [owner] : []),
      activeStreams: 0,
      createdAt: t,
      lastAccessAt: t,
    };
    const entry = typeof factory === 'function' ? Object.assign(base, factory(base)) : base;
    sessions.set(hash, entry);
    return { entry, reused: false };
  }

  function release({ infoHash = null, ownerId = null } = {}, opts = {}) {
    const hash = infoHash ? String(infoHash).toLowerCase() : null;
    const owner = normalizeOwner(ownerId);

    if (hash && owner) {
      const entry = sessions.get(hash);
      if (!entry) return false;
      entry.owners.delete(owner);
      if (entry.owners.size === 0) {
        return destroyHash(hash, opts);
      }
      return false;
    }
    if (hash) {
      return destroyHash(hash, opts);
    }
    if (owner) {
      let stopped = false;
      for (const [h, entry] of Array.from(sessions.entries())) {
        if (entry.owners.has(owner)) {
          entry.owners.delete(owner);
          if (entry.owners.size === 0) {
            if (destroyHash(h, opts)) stopped = true;
          }
        }
      }
      return stopped;
    }
    destroyAll(opts);
    return true;
  }

  function destroyAll(opts = {}) {
    for (const h of Array.from(sessions.keys())) {
      destroyHash(h, opts);
    }
  }

  function touch(rawHash) {
    const entry = sessions.get(String(rawHash || '').toLowerCase());
    if (entry) entry.lastAccessAt = now();
    return entry || null;
  }

  function beginStream(rawHash) {
    const entry = sessions.get(String(rawHash || '').toLowerCase());
    if (!entry) return null;
    entry.activeStreams++;
    entry.lastAccessAt = now();
    return entry;
  }

  function endStream(rawHash) {
    const entry = sessions.get(String(rawHash || '').toLowerCase());
    if (!entry) return null;
    entry.activeStreams = Math.max(0, entry.activeStreams - 1);
    entry.lastAccessAt = now();
    return entry;
  }

  return {
    claim,
    release,
    destroyHash,
    destroyAll,
    touch,
    beginStream,
    endStream,
    get: (rawHash) => sessions.get(String(rawHash || '').toLowerCase()) || null,
    values: () => Array.from(sessions.values()),
    size: () => sessions.size,
  };
}

/**
 * Check whether an OS PID is currently alive (best-effort across Windows/POSIX).
 */
export function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Sweep orphaned temporary directories inside HLS_ROOT / P2P_ROOT (P1-18).
 * Removes entries older than `maxAgeMs` (default 30 min) OR belonging to a dead `.notflix-pid` process,
 * while strictly staying inside `rootDir` and preserving `activeDirs`.
 */
export function sweepOrphanDirs(
  rootDir,
  {
    maxAgeMs = 30 * 60 * 1000,
    activeDirs = new Set(),
    isPidAlive = defaultIsPidAlive,
    now = Date.now(),
  } = {},
) {
  const removed = [];
  const kept = [];
  if (!rootDir) return { removed, kept };

  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) return { removed, kept };

  const activeSet = new Set(Array.from(activeDirs || []).map((d) => path.resolve(d)));
  let entries = [];
  try {
    entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    return { removed, kept };
  }

  for (const entry of entries) {
    const fullPath = path.resolve(resolvedRoot, entry.name);
    if (!fullPath.startsWith(resolvedRoot + path.sep)) continue;
    if (activeSet.has(fullPath)) {
      kept.push(fullPath);
      continue;
    }

    let shouldRemove = false;
    if (entry.isDirectory()) {
      const pidFile = path.join(fullPath, '.notflix-pid');
      try {
        if (fs.existsSync(pidFile)) {
          const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
          if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
            shouldRemove = true;
          }
        }
      } catch {}
    }

    if (!shouldRemove) {
      try {
        const st = fs.statSync(fullPath);
        if (now - st.mtimeMs > maxAgeMs) {
          shouldRemove = true;
        }
      } catch {}
    }

    if (shouldRemove) {
      try {
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed.push(fullPath);
      } catch {
        kept.push(fullPath);
      }
    } else {
      kept.push(fullPath);
    }
  }

  return { removed, kept };
}

/**
 * Strict loopback check for local-only administrative endpoints (POST /api/shutdown).
 */
export function isLoopbackRemoteAddress(rawAddr) {
  const addr = String(rawAddr || '').trim().toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export const ALLOWED_TV_REMOTE_ACTIONS = new Set([
  'up',
  'down',
  'left',
  'right',
  'select',
  'enter',
  'ok',
  'back',
  'play_pause',
  'play',
  'pause',
  'rewind',
  'seek_back',
  'forward',
  'seek_fwd',
  'home',
]);

/**
 * Strictly validate Notflix TV Companion LAN target (Ola 4):
 * - host MUST be canonical dotted IPv4 inside RFC1918 (10/8, 172.16/12, 192.168/16)
 * - port MUST be integer in 8097..8106
 * - code MUST be 6 alphanumeric characters
 */
export function validateTvBridgeTarget({ host, port, code } = {}) {
  const cleanHost = String(host ?? '').trim();
  const isCanonicalIpv4 = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){3}$/.test(cleanHost);
  if (!isCanonicalIpv4 || !isSafeRfc1918TvHost(cleanHost)) {
    return {
      ok: false,
      status: 400,
      error: 'Host de TV inválido: solo se permiten direcciones privadas RFC1918',
    };
  }

  const rawPort = typeof port === 'number' ? port : Number(String(port ?? '').trim());
  if (!Number.isInteger(rawPort) || rawPort < 8097 || rawPort > 8106) {
    return {
      ok: false,
      status: 400,
      error: 'Puerto de TV inválido: solo se permiten puertos entre 8097 y 8106',
    };
  }

  const cleanCode = String(code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(cleanCode)) {
    return {
      ok: false,
      status: 400,
      error: 'Código de TV inválido: debe tener exactamente 6 caracteres alfanuméricos',
    };
  }

  return {
    ok: true,
    host: cleanHost,
    port: rawPort,
    code: cleanCode,
  };
}

/**
 * Forward a validated request to Notflix TV Companion on LAN (5s timeout, no redirects, X-Notflix-Code header).
 */
export async function forwardTvBridgeRequest({
  endpoint,
  method = 'POST',
  host,
  port,
  code,
  body = null,
  timeoutMs = 5000,
  fetchImpl = fetch,
} = {}) {
  const allowedEndpoints = new Set(['ping', 'cast', 'remote', 'search']);
  if (!allowedEndpoints.has(endpoint)) {
    return { status: 400, body: { ok: false, error: 'Endpoint de TV no permitido' } };
  }

  const target = validateTvBridgeTarget({ host, port, code });
  if (!target.ok) {
    return { status: 400, body: { ok: false, error: target.error } };
  }

  const url = `http://${target.host}:${target.port}/api/${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      'X-Notflix-Code': target.code,
      Accept: 'application/json',
    };
    const init = {
      method,
      headers,
      redirect: 'manual',
      signal: controller.signal,
    };
    if (method !== 'GET' && body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const upstream = await fetchImpl(url, init);
    if (upstream.status >= 300 && upstream.status < 400) {
      try { upstream.body?.cancel?.(); } catch {}
      return { status: 502, body: { ok: false, error: 'Redirección no permitida desde el destino TV' } };
    }

    const text = await upstream.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (parsed && typeof parsed === 'object') {
      return { status: upstream.status, body: parsed };
    }
    return {
      status: upstream.ok ? 200 : upstream.status || 502,
      body: { ok: upstream.ok, ...(upstream.ok ? {} : { error: `HTTP ${upstream.status}` }) },
    };
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError') {
      return { status: 504, body: { ok: false, error: 'Tiempo de espera agotado al conectar con Notflix TV' } };
    }
    return { status: 502, body: { ok: false, error: 'No se pudo conectar con Notflix TV en la red local' } };
  } finally {
    clearTimeout(timer);
  }
}
