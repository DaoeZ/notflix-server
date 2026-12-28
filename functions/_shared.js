/**
 * Shared hardened SSRF guard, redirect validator, proxy sanitizers & helpers
 * for Cloudflare Pages Functions (Notflix Web Cloud Mode).
 */

function isPrivateIpv4Octets(a, b, c = 0) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseDottedIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function expandIpv6ToWords(rawIpv6) {
  let str = String(rawIpv6 || '').trim().toLowerCase();
  if (str.startsWith('[') && str.endsWith(']')) str = str.slice(1, -1);
  if (!str || str.includes('%')) return null; // reject zone identifiers fail-closed

  // Convert embedded IPv4 tail (e.g. ::ffff:127.0.0.1, ::ffff:0:127.0.0.1, 64:ff9b::127.0.0.1)
  if (str.includes('.')) {
    const lastColon = str.lastIndexOf(':');
    if (lastColon === -1) return null;
    const oct = parseDottedIpv4(str.slice(lastColon + 1));
    if (!oct) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    str = `${str.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dbl = str.split('::');
  if (dbl.length > 2) return null;
  let groups;
  if (dbl.length === 2) {
    const left = dbl[0] ? dbl[0].split(':') : [];
    const right = dbl[1] ? dbl[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = str.split(':');
    if (groups.length !== 8) return null;
  }

  const words = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function isPrivateOrReservedIpv6(rawIpv6) {
  const w = expandIpv6ToWords(rawIpv6);
  if (!w) return true; // malformed IPv6 -> fail-closed
  const [w0, w1, w2, w3, w4, w5, w6, w7] = w;
  const embeddedIpv4Private = () =>
    isPrivateIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff, (w7 >> 8) & 0xff);

  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::7f00:1 / ::127.0.0.1)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
    return embeddedIpv4Private();
  }
  // ::ffff:0:0:0/96 (IPv4-translated / SIIT, e.g. ::ffff:0:127.0.0.1)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known) & 64:ff9b:1::/48 (NAT64 local-use)
  if (w0 === 0x0064 && w1 === 0xff9b) {
    if (w2 === 0x0001) return true;
    if (w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return embeddedIpv4Private();
  }
  // 100::/64 (discard-only)
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true;
  // 2002::/16 (6to4 embedding IPv4 in w1:w2)
  if (w0 === 0x2002) {
    return isPrivateIpv4Octets((w1 >> 8) & 0xff, w1 & 0xff, (w2 >> 8) & 0xff);
  }
  // 2001::/32 (Teredo), 2001:db8::/32 (Docs), 2001:2::/48 (Bench), 2001:10::/28 & 2001:20::/28 (ORCHID)
  if (w0 === 0x2001) {
    if (w1 === 0x0000 || w1 === 0x0db8) return true;
    if (w1 === 0x0002 && w2 === 0x0000) return true;
    if ((w1 & 0xfff0) === 0x0010 || (w1 & 0xfff0) === 0x0020) return true;
  }
  // fc00::/7 (Unique Local), fe80::/10 (Link-Local), fec0::/10 (Site-Local), ff00::/8 (Multicast)
  if ((w0 & 0xfe00) === 0xfc00) return true;
  if ((w0 & 0xffc0) === 0xfe80) return true;
  if ((w0 & 0xffc0) === 0xfec0) return true;
  if ((w0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isSafePublicHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (
      !host ||
      host === 'localhost' ||
      host === 'ip6-localhost' ||
      host === 'metadata.google.internal' ||
      host === 'metadata' ||
      host.endsWith('.local') ||
      host.endsWith('.localhost') ||
      host.endsWith('.internal') ||
      host.endsWith('.arpa')
    ) {
      return false;
    }
    if (/^(0x[0-9a-f]+|\d+|0[0-7]+)$/i.test(host)) return false;
    if (host.includes('.') && host.split('.').every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
      const oct = parseDottedIpv4(host);
      return Boolean(oct) && !isPrivateIpv4Octets(oct[0], oct[1], oct[2]);
    }
    const ipv6 = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (ipv6.includes(':')) {
      return !isPrivateOrReservedIpv6(ipv6);
    }
    return true;
  } catch {
    return false;
  }
}

const DISALLOWED_NAV_DESTS = new Set([
  'document',
  'iframe',
  'frame',
  'fencedframe',
  'object',
  'embed',
  'script',
  'style',
]);

/**
 * Requires positive same-origin proof and rejects direct document navigations,
 * iframes, cross-site requests, and headerless open-proxy clients (curl/bots).
 */
export function isSameOriginOrAllowedRequest(request) {
  let reqOrigin;
  try {
    reqOrigin = new URL(request.url).origin.toLowerCase();
  } catch {
    return false;
  }
  const origin = (request.headers.get('origin') || '').trim().toLowerCase();
  const referer = (request.headers.get('referer') || '').trim().toLowerCase();
  const fetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase();
  const fetchMode = (request.headers.get('sec-fetch-mode') || '').trim().toLowerCase();
  const fetchDest = (request.headers.get('sec-fetch-dest') || '').trim().toLowerCase();

  // Block top-level/embedded document navigations to prevent same-origin XSS rendering
  if (fetchMode === 'navigate' || DISALLOWED_NAV_DESTS.has(fetchDest)) {
    return false;
  }
  // Only same-origin browser fetches allowed (rejects cross-site, same-site, and direct "none")
  if (fetchSite && fetchSite !== 'same-origin') {
    return false;
  }
  if (origin && origin !== reqOrigin) return false;
  if (referer && !referer.startsWith(reqOrigin + '/') && referer !== reqOrigin) return false;

  const hasSameOriginProof =
    origin === reqOrigin ||
    referer === reqOrigin ||
    referer.startsWith(reqOrigin + '/') ||
    fetchSite === 'same-origin';

  return hasSameOriginProof;
}

export const isSameOriginBrowserRequest = isSameOriginOrAllowedRequest;

const SAFE_PROXY_MIME_MAP = new Map([
  ['application/json', 'application/json; charset=utf-8'],
  ['application/problem+json', 'application/json; charset=utf-8'],
  ['application/vnd.api+json', 'application/json; charset=utf-8'],
  ['application/sparql-results+json', 'application/sparql-results+json; charset=utf-8'],
  ['text/plain', 'text/plain; charset=utf-8'],
  ['text/vtt', 'text/vtt; charset=utf-8'],
  ['application/x-subrip', 'text/plain; charset=utf-8'],
  ['application/octet-stream', 'application/octet-stream'],
]);

/**
 * Forces non-executable Content-Type on proxied payloads (neutralizes text/html, SVG, JS XSS).
 */
export function sanitizeProxyContentType(rawContentType) {
  const mime = String(rawContentType || '').split(';')[0].trim().toLowerCase();
  return SAFE_PROXY_MIME_MAP.get(mime) || 'text/plain; charset=utf-8';
}

export const SECURITY_PROXY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Frame-Options': 'DENY',
});

export async function readBoundedArrayBuffer(response, maxBytes = 8 * 1024 * 1024) {
  const cl = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { response.body?.cancel?.(); } catch {}
    const err = new Error('PAYLOAD_TOO_LARGE');
    err.statusCode = 413;
    throw err;
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      err.statusCode = 413;
      throw err;
    }
    return new Uint8Array(ab);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function safeFetchPublic(rawUrl, init = {}, maxRedirects = 3) {
  let current = String(rawUrl || '').trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isSafePublicHttpUrl(current)) {
      throw new Error('Disallowed URL');
    }
    const res = await fetch(current, { ...init, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const loc = res.headers.get('location');
    if (!loc || hop === maxRedirects) return res;
    try {
      res.body?.cancel?.();
    } catch {}
    current = new URL(loc, current).toString();
  }
  throw new Error('Too many redirects');
}

export const NO_CDN_ORIGIN_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  Vary: 'Origin, Sec-Fetch-Site, Referer',
});

const RATE_LIMIT_STORE = new Map();
const MAX_RATE_LIMIT_KEYS = 2000;

function extractTrustedClientIp(request) {
  if (!request?.headers) return 'unknown';
  const cfIp = String(request.headers.get('cf-connecting-ip') || '').trim();
  if (cfIp) return cfIp;
  const vercelFwd = String(request.headers.get('x-vercel-forwarded-for') || '').trim();
  if (vercelFwd) return vercelFwd.split(',')[0].trim();
  const realIp = String(request.headers.get('x-real-ip') || '').trim();
  if (realIp) return realIp;
  const xff = String(request.headers.get('x-forwarded-for') || '').trim();
  if (xff) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return 'unknown';
}

/**
 * Lightweight per-IP sliding-window rate limiter for Serverless/Pages Functions.
 * Emits standard X-RateLimit-* headers and fails cleanly with HTTP 429 + Retry-After on bursts.
 */
export function checkRateLimit(request, bucket, maxPerWindow = 120, windowMs = 60_000) {
  const now = Date.now();
  const ip = extractTrustedClientIp(request);
  const key = `${bucket}:${ip}`;
  let rec = RATE_LIMIT_STORE.get(key);
  if (!rec || now >= rec.resetAt) {
    rec = { count: 0, resetAt: now + windowMs };
  }
  rec.count += 1;
  RATE_LIMIT_STORE.delete(key);
  RATE_LIMIT_STORE.set(key, rec);
  while (RATE_LIMIT_STORE.size > MAX_RATE_LIMIT_KEYS) {
    const oldest = RATE_LIMIT_STORE.keys().next().value;
    if (oldest) RATE_LIMIT_STORE.delete(oldest);
    else break;
  }

  const remaining = Math.max(0, maxPerWindow - rec.count);
  const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
  const headers = {
    'X-RateLimit-Limit': String(maxPerWindow),
    'X-RateLimit-Remaining': String(remaining),
    'X-RateLimit-Reset': String(Math.ceil(rec.resetAt / 1000)),
  };

  if (rec.count > maxPerWindow) {
    return {
      allowed: false,
      headers,
      response: jsonResponse(
        { error: 'Rate limit exceeded. Please retry later.' },
        429,
        {
          ...NO_CDN_ORIGIN_HEADERS,
          ...headers,
          'Retry-After': String(retryAfterSec),
        },
      ),
    };
  }
  return { allowed: true, headers, response: null };
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}
