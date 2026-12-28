import crypto from 'node:crypto';
import { checkRateLimit, isSameOriginOrAllowedRequest, jsonResponse } from '../_shared.js';

const ROOM_TTL_SEC = 900; // 15 minutes ephemeral room lifetime
const MAX_BODY_BYTES = 64 * 1024;
const MAX_GUESTS = 12;
const ROOM_TOKEN_RE = /^[A-Z0-9]{4,12}(?::[a-z0-9]{6,24})?$/;
const CLIENT_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  Vary: 'Origin, Sec-Fetch-Site, Referer',
};

// Local/test ephemeral TTL Map fallback when not running inside Vercel Runtime Cache
const memoryStore = new Map();

function sweepMemoryStore() {
  if (memoryStore.size < 200) return;
  const now = Date.now();
  for (const [k, v] of memoryStore) {
    if (v.expiresAt <= now) memoryStore.delete(k);
  }
}

let vercelCachePromise = null;
async function getKvStore(customStore) {
  if (customStore) return customStore;
  if (process.env.VERCEL || process.env.VERCEL_ENV) {
    if (!vercelCachePromise) {
      vercelCachePromise = import('@vercel/functions')
        .then((mod) => (typeof mod.getCache === 'function' ? mod.getCache({ namespace: 'notflix-match' }) : null))
        .catch(() => null);
    }
    const vc = await vercelCachePromise;
    if (vc) {
      return {
        get: (key) => vc.get(key),
        set: (key, val, ttlSec) => vc.set(key, val, { ttl: ttlSec }),
        delete: (key) => vc.delete(key),
      };
    }
  }
  return {
    get: async (key) => {
      const entry = memoryStore.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        memoryStore.delete(key);
        return null;
      }
      return entry.value;
    },
    set: async (key, val, ttlSec) => {
      sweepMemoryStore();
      memoryStore.set(key, { value: val, expiresAt: Date.now() + ttlSec * 1000 });
    },
    delete: async (key) => {
      memoryStore.delete(key);
    },
  };
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function normalizeRoomToken(raw) {
  const s = String(raw || '').trim();
  if (!ROOM_TOKEN_RE.test(s)) return null;
  return s;
}

export async function onRequestGet({ request, store: customStore }) {
  if (!isSameOriginOrAllowedRequest(request)) {
    return jsonResponse({ error: 'Cross-origin access forbidden' }, 403, NO_STORE_HEADERS);
  }
  const rl = checkRateLimit(request, 'match-read', 360);
  if (!rl.allowed) return rl.response;

  const url = new URL(request.url);
  const room = normalizeRoomToken(url.searchParams.get('room'));
  const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
  if (!room) {
    return jsonResponse({ error: 'Invalid match room token' }, 400, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  const kv = await getKvStore(customStore);
  const prefix = `m1:${sha256Hex(room).slice(0, 32)}`;

  if (role === 'host') {
    const idx = (await kv.get(`${prefix}:guests`)) || [];
    const guestHashes = Array.isArray(idx) ? idx.slice(0, MAX_GUESTS) : [];
    const ballots = (
      await Promise.all(guestHashes.map((gh) => kv.get(`${prefix}:b:${gh}`).catch(() => null)))
    ).filter((b) => b && typeof b === 'object');
    return jsonResponse({ ok: true, ballots }, 200, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  const record = await kv.get(`${prefix}:room`);
  if (!record || typeof record !== 'object') {
    return jsonResponse({ ok: true, state: null, closed: false }, 200, { ...rl.headers, ...NO_STORE_HEADERS });
  }
  return jsonResponse(
    {
      ok: true,
      state: record.state || null,
      closed: Boolean(record.closed),
      updatedAt: record.updatedAt || 0,
    },
    200,
    { ...rl.headers, ...NO_STORE_HEADERS },
  );
}

export async function onRequestPost({ request, store: customStore }) {
  if (!isSameOriginOrAllowedRequest(request)) {
    return jsonResponse({ error: 'Cross-origin access forbidden' }, 403, NO_STORE_HEADERS);
  }
  const rl = checkRateLimit(request, 'match-write', 240);
  if (!rl.allowed) return rl.response;

  const rawText = await request.text().catch(() => '');
  if (!rawText || Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
    return jsonResponse({ error: 'Invalid or oversized payload' }, 413, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return jsonResponse({ error: 'Malformed JSON' }, 400, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  const room = normalizeRoomToken(body?.room);
  const action = String(body?.action || '');
  if (!room || !['room_v2', 'ballot_v2', 'leave_v2'].includes(action)) {
    return jsonResponse({ error: 'Invalid match action or room' }, 400, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  const kv = await getKvStore(customStore);
  const prefix = `m1:${sha256Hex(room).slice(0, 32)}`;

  if (action === 'room_v2') {
    const hostWriteToken = String(body?.hostWriteToken || '').trim();
    const state = body?.payload;
    if (hostWriteToken.length < 12 || !state || typeof state !== 'object' || typeof state.host !== 'string') {
      return jsonResponse({ error: 'Missing host write token or state' }, 400, { ...rl.headers, ...NO_STORE_HEADERS });
    }
    const writeHash = sha256Hex(hostWriteToken);
    const existing = await kv.get(`${prefix}:room`);
    if (existing?.hostWriteHash && existing.hostWriteHash !== writeHash) {
      return jsonResponse({ error: 'Forbidden: host token mismatch' }, 403, { ...rl.headers, ...NO_STORE_HEADERS });
    }
    await kv.set(
      `${prefix}:room`,
      { state, hostWriteHash: writeHash, closed: false, updatedAt: Date.now() },
      ROOM_TTL_SEC,
    );
    return jsonResponse({ ok: true }, 200, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  if (action === 'ballot_v2') {
    const clientId = String(body?.clientId || '').trim();
    const ballot = body?.payload;
    if (!CLIENT_ID_RE.test(clientId) || !ballot || typeof ballot !== 'object' || ballot.id !== clientId) {
      return jsonResponse({ error: 'Invalid guest ballot' }, 400, { ...rl.headers, ...NO_STORE_HEADERS });
    }
    const clientHash = sha256Hex(clientId).slice(0, 20);
    await kv.set(`${prefix}:b:${clientHash}`, { ...ballot, _seenAt: Date.now() }, ROOM_TTL_SEC);
    const prevIdx = (await kv.get(`${prefix}:guests`)) || [];
    const list = Array.isArray(prevIdx) ? prevIdx.filter((x) => typeof x === 'string') : [];
    if (!list.includes(clientHash) && list.length < MAX_GUESTS) {
      list.push(clientHash);
      await kv.set(`${prefix}:guests`, list, ROOM_TTL_SEC);
    }
    return jsonResponse({ ok: true }, 200, { ...rl.headers, ...NO_STORE_HEADERS });
  }

  // leave_v2
  const hostWriteToken = String(body?.hostWriteToken || '').trim();
  const clientId = String(body?.clientId || '').trim();
  if (hostWriteToken.length >= 12) {
    const existing = await kv.get(`${prefix}:room`);
    if (existing && existing.hostWriteHash === sha256Hex(hostWriteToken)) {
      await kv.set(
        `${prefix}:room`,
        { state: existing.state || null, hostWriteHash: existing.hostWriteHash, closed: true, updatedAt: Date.now() },
        120,
      );
      return jsonResponse({ ok: true, closed: true }, 200, { ...rl.headers, ...NO_STORE_HEADERS });
    }
  }
  if (CLIENT_ID_RE.test(clientId)) {
    const clientHash = sha256Hex(clientId).slice(0, 20);
    await kv.delete(`${prefix}:b:${clientHash}`).catch(() => {});
  }
  return jsonResponse({ ok: true }, 200, { ...rl.headers, ...NO_STORE_HEADERS });
}
