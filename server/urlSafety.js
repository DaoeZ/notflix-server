/**
 * Hardened CORS allowlist, Host-header DNS rebinding guard, DNS-resolving SSRF guard,
 * proxy Content-Type sanitizers & bounded stream reader for Notflix Web local server.
 * Blocks loopback, RFC1918 LAN, link-local/metadata, CGNAT, IPv6 private/mapped/compatible/translated,
 * DNS wildcard loopback (e.g. 127.0.0.1.nip.io / localtest.me), and decimal/hex/octal IPs,
 * plus validates every HTTP redirect hop manually.
 */

import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync as defaultSpawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import tls from 'node:tls';

const EXACT_PUBLIC_ORIGINS = new Set([
  'https://daoez.github.io',
  'https://notflix-web.pages.dev',
  'https://daoez-stream.pages.dev',
  'https://daoez-stream.vercel.app',
]);

const DEFAULT_LOCAL_CORS_PORTS = new Set([3100, 5173, 4173]);

export function isAllowedCorsOrigin(origin, extraAllowed = [], serverPort = 3100) {
  if (!origin) return true;
  const norm = String(origin).trim().toLowerCase();
  const localMatch = norm.match(/^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/i);
  if (localMatch) {
    const p = Number(localMatch[2]);
    if (DEFAULT_LOCAL_CORS_PORTS.has(p) || (Number.isInteger(serverPort) && p === serverPort)) {
      return true;
    }
    return false;
  }
  if (EXACT_PUBLIC_ORIGINS.has(norm)) return true;
  if (extraAllowed.includes(norm)) return true;
  return false;
}

/**
 * Prevents DNS rebinding attacks against the loopback HTTP server by rejecting any Host header
 * that is not the exact loopback host + bound port.
 */
export function isAllowedHostHeader(rawHost, port = 3100) {
  const host = String(rawHost || '').trim().toLowerCase();
  if (!host) return false;
  const p = Number(port) || 3100;
  if (host === `127.0.0.1:${p}` || host === `localhost:${p}` || host === `[::1]:${p}`) {
    return true;
  }
  if (p === 80 && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]')) {
    return true;
  }
  return false;
}

function isPrivateIpv4Octets(a, b, c = 0) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseDottedIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function expandIpv6ToWords(rawIpv6) {
  let str = String(rawIpv6 || '').trim().toLowerCase();
  if (str.startsWith('[') && str.endsWith(']')) str = str.slice(1, -1);
  if (!str || str.includes('%')) return null;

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
  if (!w) return true; // fail-closed on malformed IPv6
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
  // 2001::/32 (Teredo), 2001:db8::/32 (Docs), 2001:2::/48 (Bench), ORCHID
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

export function isPrivateOrReservedHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;

  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.local') ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return true;
  }

  // Block integer / hex / octal single-label or dotted IPv4 obfuscations
  if (/^(0x[0-9a-f]+|\d+|0[0-7]+)$/i.test(host)) return true;
  if (host.includes('.') && host.split('.').every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
    const dotted = parseDottedIpv4(host);
    if (!dotted) return true; // octal/hex/shortened IPv4 rejected fail-closed
    return isPrivateIpv4Octets(dotted[0], dotted[1], dotted[2]);
  }

  const ipv6 = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (ipv6.includes(':')) {
    return isPrivateOrReservedIpv6(ipv6);
  }

  return false;
}

function isAllowedLocalP2pUrl(u, allowLocalP2pPort) {
  return Boolean(
    allowLocalP2pPort &&
      u.protocol === 'http:' &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      String(u.port) === String(allowLocalP2pPort) &&
      (u.pathname === '/api/p2p/stream' || u.pathname.startsWith('/api/p2p/stream/')),
  );
}

export function isSafePublicHttpUrl(rawUrl, opts = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (isAllowedLocalP2pUrl(u, opts.allowLocalP2pPort)) {
      return true;
    }
    if (isPrivateOrReservedHost(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Full syntax + DNS resolution SSRF check: resolves hostname with dns.lookup({ all: true })
 * and rejects if ANY resolved A/AAAA address falls in loopback, RFC1918, CGNAT, link-local or reserved space.
 * Blocks wildcard DNS tricks such as 127.0.0.1.nip.io, 127.0.0.1.sslip.io, and localtest.me.
 */
const PUBLIC_DNS_CACHE_TTL_MS = 30_000;
const PUBLIC_DNS_CACHE_MAX = 256;
const publicDnsCache = new Map();

export async function assertPublicDnsAndUrl(rawUrl, opts = {}) {
  if (!isSafePublicHttpUrl(rawUrl, opts)) {
    const err = new Error('Disallowed URL or private network target');
    err.statusCode = 400;
    throw err;
  }
  const u = new URL(rawUrl.trim());
  if (isAllowedLocalP2pUrl(u, opts.allowLocalP2pPort)) {
    return { url: u.toString(), addresses: ['127.0.0.1'], isLocalP2p: true };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateOrReservedHost(host)) {
      const err = new Error('Disallowed URL or private network target');
      err.statusCode = 400;
      throw err;
    }
    return { url: u.toString(), addresses: [host], isLocalP2p: false };
  }

  const useCache = !opts.lookupImpl;
  const cacheKey = host.toLowerCase();
  if (useCache) {
    const cached = publicDnsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { url: u.toString(), addresses: cached.addresses, isLocalP2p: false };
    }
  }

  const lookupFn = opts.lookupImpl || dns.lookup;
  let records;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch {
    const err = new Error('Hostname DNS resolution failed');
    err.statusCode = 502;
    throw err;
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    const err = new Error('Hostname resolved to no addresses');
    err.statusCode = 502;
    throw err;
  }
  const addresses = [];
  for (const rec of list) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    if (!addr || isPrivateOrReservedHost(addr)) {
      const err = new Error('Disallowed URL: hostname resolves to private or loopback address');
      err.statusCode = 400;
      throw err;
    }
    addresses.push(addr);
  }
  if (useCache) {
    publicDnsCache.delete(cacheKey);
    publicDnsCache.set(cacheKey, { addresses, expiresAt: Date.now() + PUBLIC_DNS_CACHE_TTL_MS });
    while (publicDnsCache.size > PUBLIC_DNS_CACHE_MAX) {
      const oldest = publicDnsCache.keys().next().value;
      if (oldest) publicDnsCache.delete(oldest);
      else break;
    }
  }
  return { url: u.toString(), addresses, isLocalP2p: false };
}

export function isSafeRfc1918TvHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  const oct = parseDottedIpv4(host);
  if (!oct) return false;
  const [a, b] = oct;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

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

export function sanitizeProxyContentType(rawContentType) {
  const mime = String(rawContentType || '').split(';')[0].trim().toLowerCase();
  return SAFE_PROXY_MIME_MAP.get(mime) || 'text/plain; charset=utf-8';
}

const SAFE_DIRECT_MEDIA_PREFIXES = ['video/', 'audio/'];
const SAFE_DIRECT_MEDIA_EXACT = new Set([
  'application/octet-stream',
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'application/dash+xml',
  'application/mp4',
  'application/x-matroska',
]);

export function sanitizeDirectMediaContentType(rawContentType) {
  const mime = String(rawContentType || '').split(';')[0].trim().toLowerCase();
  if (SAFE_DIRECT_MEDIA_EXACT.has(mime)) return mime;
  if (SAFE_DIRECT_MEDIA_PREFIXES.some((p) => mime.startsWith(p))) return mime;
  return 'application/octet-stream';
}

/**
 * Strips CRLF/NUL injection from custom HTTP headers passed to FFmpeg/FFprobe `-headers`.
 */
export function sanitizeFfmpegHeaders(headers) {
  if (!headers || typeof headers !== 'object') return '';
  const lines = [];
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const k = String(rawKey || '').trim();
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(k)) continue;
    const v = String(rawVal ?? '').replace(/[\r\n\0]+/g, ' ').trim();
    if (!v) continue;
    lines.push(`${k}: ${v}`);
  }
  return lines.join('\r\n');
}

export async function readBoundedBuffer(response, maxBytes = 10 * 1024 * 1024) {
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
    return Buffer.from(ab);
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
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Performs a single-hop HTTP/HTTPS request pinned directly to an already-validated IP address
 * (eliminates DNS rebinding TOCTOU between dns.lookup validation and socket connection while
 * preserving exact Host header and HTTPS TLS SNI / certificate verification).
 */
export function pinnedHttpFetch(rawUrl, validated, init = {}) {
  return new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      return reject(err);
    }

    const u = new URL(rawUrl);
    const pinnedAddress = validated?.addresses?.[0];
    if (!pinnedAddress) {
      const err = new Error('Missing validated IP address');
      err.statusCode = 400;
      return reject(err);
    }
    const pinnedFamily = net.isIP(pinnedAddress) || (pinnedAddress.includes(':') ? 6 : 4);
    const isHttps = u.protocol === 'https:';
    const transport = isHttps ? https : http;
    const method = String(init.method || 'GET').toUpperCase();

    const reqHeaders = {};
    if (init.headers) {
      if (typeof init.headers.forEach === 'function') {
        init.headers.forEach((v, k) => {
          reqHeaders[k] = v;
        });
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          if (v !== undefined && v !== null) reqHeaders[k] = String(v);
        }
      }
    }

    const cleanHost = u.hostname.replace(/^\[|\]$/g, '');
    const reqOpts = {
      protocol: u.protocol,
      hostname: cleanHost,
      port: u.port ? Number(u.port) : isHttps ? 443 : 80,
      path: `${u.pathname || '/'}${u.search || ''}`,
      method,
      headers: reqHeaders,
      lookup: (_host, lookupOpts, cb) => {
        if (typeof lookupOpts === 'function') {
          cb = lookupOpts;
          lookupOpts = {};
        }
        if (lookupOpts && lookupOpts.all) {
          return cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
        }
        return cb(null, pinnedAddress, pinnedFamily);
      },
      ...(isHttps && !net.isIP(cleanHost) ? { servername: cleanHost } : {}),
    };

    let settled = false;
    let activeRes = null;
    const cleanupSignal = () => {
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    const onAbort = () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      try { req.destroy(err); } catch {}
      try { activeRes?.destroy(err); } catch {}
      if (!settled) {
        settled = true;
        cleanupSignal();
        reject(err);
      }
    };

    const req = transport.request(reqOpts, (res) => {
      activeRes = res;
      if (settled) {
        res.resume();
        return;
      }
      settled = true;
      const status = res.statusCode || 502;
      const headers = new Headers();
      for (const [k, val] of Object.entries(res.headers)) {
        if (val === undefined) continue;
        if (Array.isArray(val)) {
          for (const item of val) headers.append(k, item);
        } else {
          headers.set(k, String(val));
        }
      }
      res.once('end', cleanupSignal);
      res.once('close', cleanupSignal);
      res.once('error', cleanupSignal);

      if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
        res.resume();
        resolve(new Response(null, { status, statusText: res.statusMessage || '', headers }));
        return;
      }
      const webBody = Readable.toWeb(res);
      resolve(new Response(webBody, { status, statusText: res.statusMessage || '', headers }));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string' || Buffer.isBuffer(init.body)) {
        req.write(init.body);
      } else if (init.body instanceof Uint8Array) {
        req.write(Buffer.from(init.body));
      }
    }
    req.end();
  });
}

/**
 * Single-hop DNS-validated + IP-pinned fetch (used by resolveCache to avoid TOCTOU).
 */
export async function pinnedSingleHopFetch(rawUrl, init = {}, opts = {}) {
  const validated = await assertPublicDnsAndUrl(rawUrl, opts);
  if (opts.fetchImpl) {
    return opts.fetchImpl(validated.url, { ...init, redirect: 'manual' });
  }
  return pinnedHttpFetch(validated.url, validated, init);
}

let cachedCaBundlePath = null;
let cachedFfmpegCaFileSupport = null;

/**
 * Probes whether the installed FFmpeg/FFprobe TLS backend accepts `-ca_file`.
 * - Windows static builds (--enable-gnutls) ALWAYS require `-ca_file` because they lack a system CA path.
 * - macOS Homebrew/static builds compiled with SecureTransport do NOT recognize `-ca_file` and use the macOS Keychain natively.
 * - Linux static builds may use GnuTLS/OpenSSL (supports `-ca_file`) or system certificates.
 */
export function probeFfmpegCaFileSupport({
  platform = process.platform,
  spawnSyncImpl = defaultSpawnSync,
  bypassCache = false,
} = {}) {
  if (!bypassCache && platform === process.platform && cachedFfmpegCaFileSupport !== null) {
    return cachedFfmpegCaFileSupport;
  }
  if (platform === 'win32') {
    if (!bypassCache && platform === process.platform) cachedFfmpegCaFileSupport = true;
    return true;
  }
  let supported = false;
  try {
    const res = spawnSyncImpl('ffmpeg', ['-hide_banner', '-h', 'protocol=tls'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`;
    supported = /\bca_file\b/i.test(combined);
  } catch {
    supported = false;
  }
  if (!bypassCache && platform === process.platform) {
    cachedFfmpegCaFileSupport = supported;
  }
  return supported;
}

/**
 * Exports Node.js's built-in Mozilla Root CA bundle to a temporary PEM file once per process.
 * Static Windows FFmpeg/FFprobe builds compiled with --enable-gnutls default to tls_verify=1
 * against a nonexistent MSYS2 path (/etc/ssl/certs/ca-certificates.crt), failing every HTTPS
 * stream with "Peer certificate failed verification" (PROBE_EXIT_1) unless -ca_file is passed.
 */
export function ensureFfmpegCaBundlePath() {
  if (cachedCaBundlePath && fs.existsSync(cachedCaBundlePath)) {
    return cachedCaBundlePath;
  }
  try {
    const certs = Array.isArray(tls.rootCertificates) ? tls.rootCertificates : [];
    if (certs.length === 0) return null;
    const content = certs.join('\n') + '\n';
    const expectedBytes = Buffer.byteLength(content, 'utf8');
    const dirs = [os.tmpdir(), path.join(process.cwd(), '.notflix-cache')];
    for (const dir of dirs) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const bundlePath = path.join(dir, 'notflix-web-ca-bundle.pem');
        let needsWrite = true;
        try {
          if (fs.existsSync(bundlePath) && fs.statSync(bundlePath).size === expectedBytes) {
            needsWrite = false;
          }
        } catch {}
        if (needsWrite) {
          fs.writeFileSync(bundlePath, content, 'utf8');
        }
        cachedCaBundlePath = bundlePath;
        return cachedCaBundlePath;
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

export function getFfmpegTlsArgs(rawUrl, opts = {}) {
  if (!/^https?:\/\//i.test(String(rawUrl || ''))) return [];
  if (!/^https:\/\//i.test(String(rawUrl || ''))) return [];
  if (!probeFfmpegCaFileSupport(opts)) return [];
  const caPath = ensureFfmpegCaBundlePath();
  return caPath ? ['-ca_file', caPath] : [];
}

// Files only: a playlist makes FFmpeg open the addresses written in it without our checks
const FFMPEG_FILE_FORMATS =
  'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpegts,mpeg,mpegvideo,m4v,avi,flv,ogg,asf,asf_o,rm,mxf,nut,wtv,dv,ivf,obu,av1,h264,hevc,' +
  'mp3,aac,ac3,eac3,dts,truehd,flac,wav,srt,ass,webvtt';

/** Input options for every address FFmpeg/FFprobe opens. Only the playlists written by our relay may be opened as such. */
export function getFfmpegUrlArgs(url) {
  const args = ['-protocol_whitelist', 'http,https,tcp,tls,crypto,hls'];
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/[^/?#]*\/index\.m3u8$/.test(url)) {
    // shortcut: DASH addresses are not rewritten by the relay, add it there to check them too
    const dash = /\.mpd(?:$|[?#])/i.test(url) ? ',dash' : '';
    args.push('-format_whitelist', FFMPEG_FILE_FORMATS + dash);
  }
  return [...args, ...getFfmpegTlsArgs(url)];
}

/**
 * For plaintext HTTP URLs handed to external FFmpeg/FFprobe processes, rewrites the hostname
 * to the already-validated IP literal and returns the original Host header so FFmpeg cannot
 * perform a second DNS lookup (eliminates HTTP DNS rebinding TOCTOU).
 * HTTPS URLs preserve their hostname for TLS SNI / certificate validation.
 */
export function pinUrlForFfmpeg(rawUrl, validated) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' || validated?.isLocalP2p) {
      return { url: u.toString(), extraHeaders: {} };
    }
    const cleanHost = u.hostname.replace(/^\[|\]$/g, '');
    const ip = validated?.addresses?.[0];
    if (!ip || net.isIP(cleanHost)) {
      return { url: u.toString(), extraHeaders: {} };
    }
    const origHost = u.host;
    u.hostname = ip.includes(':') ? `[${ip}]` : ip;
    return { url: u.toString(), extraHeaders: { Host: origHost } };
  } catch {
    return { url: String(rawUrl || ''), extraHeaders: {} };
  }
}

/**
 * Headers to send to `to` when they were given for `from`: another site never gets the login ones.
 * Returns the same object when there is nothing to leave out.
 * Referer, User-Agent and Cookie stay, as in the apps: sources that check them also do it on their CDN.
 */
export function headersForHost(headers, from, to) {
  const a = new URL(from);
  const b = new URL(to);
  if (a.origin === b.origin || (a.hostname === b.hostname && !a.port && !b.port && b.protocol === 'https:')) return headers;
  const all = Object.entries(headers || {});
  const kept = all.filter(([k]) => !/auth|token|key|secret|session/i.test(k));
  return kept.length === all.length ? headers : Object.fromEntries(kept);
}

export async function safeFetchPublic(rawUrl, init = {}, opts = {}) {
  const maxRedirects = opts.maxRedirects ?? 4;
  let currentUrl = String(rawUrl || '').trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = await assertPublicDnsAndUrl(currentUrl, opts);
    const res = opts.fetchImpl
      ? await opts.fetchImpl(validated.url, { ...init, redirect: 'manual' })
      : await pinnedHttpFetch(validated.url, validated, init);
    if (!REDIRECT_STATUSES.has(res.status)) {
      // Playlists resolve their relative addresses against this one
      res.finalUrl = currentUrl;
      return res;
    }
    const loc = res.headers.get('location');
    if (!loc || hop === maxRedirects) {
      return res;
    }
    try {
      res.body?.cancel?.();
    } catch {}
    const nextUrl = new URL(loc, currentUrl).toString();
    init = { ...init, headers: headersForHost(init.headers, currentUrl, nextUrl) };
    // As browsers do: what was sent is not sent again to the new address
    if (res.status <= 303 && !/^(GET|HEAD)$/i.test(init.method || 'GET')) init = { ...init, method: 'GET', body: undefined };
    currentUrl = nextUrl;
  }
  throw new Error('Too many redirects');
}
