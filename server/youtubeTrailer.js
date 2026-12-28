/**
 * Pure-HTTP YouTube InnerTube Trailer Extractor — Direct port of Notflix TV `InAppYouTubeExtractor.kt`.
 * Extracts playable native MP4 / HLS streams in ~200–450ms with ZERO `yt-dlp` dependency
 * and ZERO YouTube iframe branding.
 */

const FALLBACK_API_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 12; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const API_KEY_RE = /"INNERTUBE_API_KEY":"([^"]+)"/;
const VISITOR_DATA_RE = /"VISITOR_DATA":"([^"]+)"/;

const CONFIG_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours
const FALLBACK_CONFIG_TTL_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_BASE_MS = 60 * 1000;

const CLIENTS = [
  {
    key: 'visionos',
    id: '101',
    version: '1.02',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    context: {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    key: 'android',
    id: '3',
    version: '20.10.35',
    userAgent: 'com.google.android.youtube/20.10.35 (Linux; U; Android 14; en_US) gzip',
    context: {
      clientName: 'ANDROID',
      clientVersion: '20.10.35',
      osName: 'Android',
      osVersion: '14',
      platform: 'MOBILE',
      androidSdkVersion: 34,
      hl: 'en',
      gl: 'US',
    },
  },
  {
    key: 'ios',
    id: '5',
    version: '20.10.1',
    userAgent: 'com.google.ios.youtube/20.10.1 (iPhone16,2; U; CPU iOS 17_4 like Mac OS X)',
    context: {
      clientName: 'IOS',
      clientVersion: '20.10.1',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '17.4.0.21E219',
      platform: 'MOBILE',
      hl: 'en',
      gl: 'US',
    },
  },
];

let cachedConfig = null; // { apiKey, visitorData, fetchedAt, ttlMs }
let configInFlight = null;
let rateLimitedUntil = 0;
let consecutiveRateLimits = 0;

function isRateLimited() {
  return Date.now() < rateLimitedUntil;
}

function recordRateLimit() {
  consecutiveRateLimits = Math.min(consecutiveRateLimits + 1, 4);
  rateLimitedUntil = Date.now() + RATE_LIMIT_BASE_MS * consecutiveRateLimits;
}

function clearRateLimit() {
  consecutiveRateLimits = 0;
  rateLimitedUntil = 0;
}

async function ensureWatchConfig(forceRefresh = false, fetchImpl = fetch) {
  const now = Date.now();
  if (!forceRefresh && cachedConfig && now - cachedConfig.fetchedAt < cachedConfig.ttlMs) {
    return cachedConfig;
  }
  if (!forceRefresh && configInFlight) return configInFlight;

  configInFlight = (async () => {
    try {
      const res = await fetchImpl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&hl=en', {
        headers: {
          'accept-language': 'en-US,en;q=0.9',
          'user-agent': DEFAULT_UA,
        },
        signal: AbortSignal.timeout(7500),
      });
      if (res.status === 429) {
        recordRateLimit();
        return cachedConfig || { apiKey: FALLBACK_API_KEY, visitorData: null, fetchedAt: now, ttlMs: FALLBACK_CONFIG_TTL_MS };
      }
      if (!res.ok) {
        const fb = cachedConfig || {
          apiKey: FALLBACK_API_KEY,
          visitorData: null,
          fetchedAt: now,
          ttlMs: FALLBACK_CONFIG_TTL_MS,
        };
        cachedConfig = fb;
        return fb;
      }
      const html = await res.text();
      const apiKey = API_KEY_RE.exec(html)?.[1] || FALLBACK_API_KEY;
      const visitorData = VISITOR_DATA_RE.exec(html)?.[1] || null;
      cachedConfig = {
        apiKey,
        visitorData,
        fetchedAt: Date.now(),
        ttlMs: visitorData ? CONFIG_TTL_MS : FALLBACK_CONFIG_TTL_MS,
      };
      return cachedConfig;
    } catch {
      const fb = cachedConfig || {
        apiKey: FALLBACK_API_KEY,
        visitorData: null,
        fetchedAt: Date.now(),
        ttlMs: FALLBACK_CONFIG_TTL_MS,
      };
      cachedConfig = fb;
      return fb;
    } finally {
      configInFlight = null;
    }
  })();

  return configInFlight;
}

export async function warmYoutubeConfig(fetchImpl = fetch) {
  try {
    await ensureWatchConfig(false, fetchImpl);
  } catch {}
}

async function queryInnerTubeClient(videoId, client, config, fetchImpl = fetch) {
  const endpoint = `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(config.apiKey)}`;
  const headers = {
    'accept-language': 'en-US,en;q=0.9',
    'content-type': 'application/json',
    origin: 'https://www.youtube.com',
    'x-youtube-client-name': client.id,
    'x-youtube-client-version': client.version,
    'user-agent': client.userAgent,
  };
  if (config.visitorData) headers['x-goog-visitor-id'] = config.visitorData;

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
      context: { client: client.context },
      playbackContext: {
        contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' },
      },
    }),
    signal: AbortSignal.timeout(7500),
  });

  if (res.status === 429) {
    const err = new Error('RATE_LIMITED');
    err.code = 'RATE_LIMITED';
    throw err;
  }
  if (!res.ok) return { status: 'HTTP_ERROR' };
  const data = await res.json();
  const playStatus = data?.playabilityStatus?.status || 'UNKNOWN';
  const reason = String(data?.playabilityStatus?.reason || '');
  if (playStatus !== 'OK') {
    return { status: playStatus, reason };
  }
  const sd = data?.streamingData;
  if (!sd) return { status: 'NO_STREAMING_DATA' };

  const hlsManifestUrl = typeof sd.hlsManifestUrl === 'string' && sd.hlsManifestUrl.startsWith('http')
    ? sd.hlsManifestUrl
    : null;

  const progressive = [];
  for (const fmt of Array.isArray(sd.formats) ? sd.formats : []) {
    if (typeof fmt?.url !== 'string' || !fmt.url.startsWith('http')) continue;
    const mime = String(fmt.mimeType || '').toLowerCase();
    if (mime && !mime.includes('video/')) continue;
    const height = Number(fmt.height) || parseInt(String(fmt.qualityLabel || ''), 10) || 0;
    const bitrate = Number(fmt.bitrate || fmt.averageBitrate || 0);
    const isMp4 = mime.includes('mp4') || !mime.includes('webm');
    progressive.push({
      url: fmt.url,
      height,
      bitrate,
      isMp4,
      client: client.key,
      userAgent: client.userAgent,
    });
  }

  // Sort progressive: prefer MP4 <= 1080p, highest resolution & bitrate first
  progressive.sort((a, b) => {
    const aCap = a.height <= 1080 ? 1 : 0;
    const bCap = b.height <= 1080 ? 1 : 0;
    if (aCap !== bCap) return bCap - aCap;
    if (a.isMp4 !== b.isMp4) return Number(b.isMp4) - Number(a.isMp4);
    if (a.height !== b.height) return b.height - a.height;
    return b.bitrate - a.bitrate;
  });

  // Also collect adaptive MP4 video (muted preview fallback if HLS & progressive are absent)
  const adaptiveVideo = [];
  for (const fmt of Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : []) {
    if (typeof fmt?.url !== 'string' || !fmt.url.startsWith('http')) continue;
    const mime = String(fmt.mimeType || '').toLowerCase();
    if (!mime.includes('video/mp4') || !mime.includes('avc1')) continue;
    const height = Number(fmt.height) || parseInt(String(fmt.qualityLabel || ''), 10) || 0;
    const bitrate = Number(fmt.bitrate || fmt.averageBitrate || 0);
    if (height > 0 && height <= 1080) {
      adaptiveVideo.push({ url: fmt.url, height, bitrate, client: client.key, userAgent: client.userAgent });
    }
  }
  adaptiveVideo.sort((a, b) => (b.height !== a.height ? b.height - a.height : b.bitrate - a.bitrate));

  return {
    status: 'OK',
    hlsManifestUrl,
    progressive,
    adaptiveVideo,
    userAgent: client.userAgent,
    client: client.key,
  };
}

/**
 * Extracts a direct native playable trailer source (HLS 1080p with audio OR progressive MP4)
 * for a YouTube video ID without needing yt-dlp or an embedded YouTube iframe.
 * Returns `{ directUrl, hlsUrl, userAgent, client } | null`.
 */
export async function extractYoutubeTrailerNative(videoId, { fetchImpl = fetch } = {}) {
  const cleanId = String(videoId || '').trim();
  if (!VIDEO_ID_RE.test(cleanId)) return null;
  if (isRateLimited()) return null;

  const attempt = async (forceRefresh) => {
    const config = await ensureWatchConfig(forceRefresh, fetchImpl);
    let loginRequired = 0;
    let botCheck = 0;
    let bestProgressive = null;
    let bestHls = null;
    let bestAdaptiveVideo = null;

    const diag = [];
    for (const client of CLIENTS) {
      let res;
      try {
        res = await queryInnerTubeClient(cleanId, client, config, fetchImpl);
      } catch (err) {
        diag.push(`${client.key}:ERR(${err?.code || err?.name || err?.message || 'fail'})`);
        if (err?.code === 'RATE_LIMITED') {
          recordRateLimit();
          return { rateLimited: true, diag };
        }
        continue;
      }
      if (res.status === 'LOGIN_REQUIRED') {
        diag.push(`${client.key}:LOGIN_REQUIRED(${(res.reason || '').slice(0, 40)})`);
        if (/\bbot\b/i.test(res.reason || '')) botCheck++;
        else if (!/\bage\b/i.test(res.reason || '')) loginRequired++;
        continue;
      }
      if (res.status !== 'OK') {
        diag.push(`${client.key}:${res.status}(${(res.reason || '').slice(0, 40)})`);
        continue;
      }

      if (!bestHls && res.hlsManifestUrl) {
        bestHls = { url: res.hlsManifestUrl, userAgent: res.userAgent, client: res.client };
      }
      if (res.progressive?.length) {
        const top = res.progressive[0];
        if (!bestProgressive || top.height > bestProgressive.height) {
          bestProgressive = top;
        }
      }
      if (res.adaptiveVideo?.length) {
        const top = res.adaptiveVideo[0];
        if (!bestAdaptiveVideo || top.height > bestAdaptiveVideo.height) {
          bestAdaptiveVideo = top;
        }
      }
      // Prefer 1080p HLS (with audio) or 720p+ progressive MP4 immediately without hitting extra clients!
      if (bestHls || (bestProgressive && bestProgressive.height >= 720)) {
        break;
      }
    }

    if (bestHls || bestProgressive || bestAdaptiveVideo) {
      clearRateLimit();
      return {
        directUrl: bestProgressive?.url || bestAdaptiveVideo?.url || null,
        directHeight: bestProgressive?.height || bestAdaptiveVideo?.height || 0,
        hlsUrl: bestHls?.url || null,
        userAgent: bestHls?.userAgent || bestProgressive?.userAgent || bestAdaptiveVideo?.userAgent || DEFAULT_UA,
        streamUserAgent: DEFAULT_UA,
        client: bestHls?.client || bestProgressive?.client || bestAdaptiveVideo?.client || 'visionos',
      };
    }

    // Exact TV InAppYouTubeExtractor.kt policy:
    // - Bot-check means YouTube is temporarily throttling this IP -> respect cooldown cleanly, don't hammer /watch.
    // - Non-bot LOGIN_REQUIRED across all clients means visitorData went stale -> refresh once cleanly.
    if (botCheck > 0) {
      recordRateLimit();
      if (diag.length) {
        console.warn(`[Notflix Web] InnerTube cooldown (${cleanId}): ${diag.join(' | ')}`);
      }
      return { rateLimited: true, diag };
    }
    if (loginRequired === CLIENTS.length && !forceRefresh) {
      cachedConfig = null;
      return { staleConfig: true, diag };
    }
    if (diag.length) {
      console.warn(`[Notflix Web] InnerTube miss for ${cleanId} (vis=${Boolean(config.visitorData)}): ${diag.join(' | ')}`);
    }
    return null;
  };

  let result = await attempt(false);
  if (result?.staleConfig) {
    result = await attempt(true);
  }
  if (!result || result.rateLimited || result.staleConfig) return null;
  return result;
}
