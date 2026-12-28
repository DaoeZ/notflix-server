/**
 * Loopback-only byte relay between FFmpeg/FFprobe and the remote video.
 * It remembers the start of each read (container header, seek index, clusters), so opening or
 * seeking a file already seen costs one remote request instead of four.
 * HLS playlists are rewritten so every segment is also read through here: FFmpeg sends one Host for all of them,
 * and refuses playlists and segments whose name or type is not the usual one.
 * Anything else it cannot serve by ranges is handed back: `url` returns null and callers use the original URL.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { hashHeaders } from './mediaManager.js';
import { headersForHost } from './urlSafety.js';

const MB = 1024 * 1024;
const MAX_PLAYLIST_BYTES = 4 * MB;
const MAX_PARTS = 20_000;
const HLS_IDLE_MS = 2 * 60 * 1000;
const PLAYLIST_NAME = 'index.m3u8';
const SEGMENT_EXT = /\.(ts|aac|ac3|eac3|mp3|mp4|m4s|m4a|m4v|cmfv|cmfa|vtt|webvtt)$/i;

const isPlaylist = (bytes) => /^\uFEFF?\s*#EXTM3U/.test(bytes.subarray(0, 64).toString('utf8'));

const PLAIN_TAG = /^#(EXTINF|EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY|DISCONTINUITY-SEQUENCE|ENDLIST|PLAYLIST-TYPE|BYTERANGE|PROGRAM-DATE-TIME|START|INDEPENDENT-SEGMENTS|ALLOW-CACHE))(:|\s*$)/;
const LINK_TAG = /^(#EXT-X-(?:STREAM-INF|MEDIA|KEY|MAP):)(.*)$/;
const LINK_EXT = { '#EXT-X-MEDIA:': '.m3u8', '#EXT-X-KEY:': '.key', '#EXT-X-MAP:': '.mp4' };

/**
 * Writes the playlist again with every address pointing to `link(absoluteUrl, extension)`.
 * Only the tags FFmpeg needs are kept, and those with addresses are rebuilt attribute by attribute:
 * an address left as it came would be opened by FFmpeg without our checks.
 */
export function rewritePlaylist(text, baseUrl, link) {
  const fragmented = /^#EXT-X-MAP:/m.test(text);
  let nextIsPlaylist = false;
  let links = 0;
  const to = (raw, ext) => {
    const url = raw.trim() && URL.canParse(raw.trim(), baseUrl) ? new URL(raw.trim(), baseUrl) : null;
    if (!url || !/^https?:$/.test(url.protocol)) return '';
    if (++links > MAX_PARTS) throw new Error('Playlist too long');
    return link(url.href, ext ?? (SEGMENT_EXT.exec(url.pathname)?.[0].toLowerCase() || (fragmented ? '.m4s' : '.ts')));
  };
  const out = [];
  for (const line of text.split(/[\r\n\0]/)) {
    if (!line.trim()) continue;
    if (!line.startsWith('#')) {
      out.push(to(line, nextIsPlaylist ? '.m3u8' : undefined));
      nextIsPlaylist = false;
    } else if (line.startsWith('#EXTM3U')) {
      out.push('#EXTM3U');
    } else if (PLAIN_TAG.test(line)) {
      out.push(line);
    } else {
      const [, tag, rest] = LINK_TAG.exec(line) || [];
      if (!tag) continue;
      if (tag === '#EXT-X-STREAM-INF:') nextIsPlaylist = true;
      // Sticky: stops at the first thing that is not an attribute
      const attrs = [...rest.matchAll(/[ \t\f\v,]*([\w-]+)=("(?:\\.|[^"\\])*"|(?!")[^ \t\f\v,]*)/gy)].map(([, key, value]) =>
        key === 'URI' ? `URI="${to(value.replace(/^"|"$/g, ''), LINK_EXT[tag])}"` : `${key}=${value}`);
      out.push(tag + attrs.join(','));
    }
  }
  return `${out.join('\n')}\n`;
}

/** Absolute byte offset of the Matroska seek index, read from the SeekHead in the file header. */
export function findMatroskaCues(head) {
  const segment = head.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67]));
  if (segment < 0 || head.readUInt32BE(0) !== 0x1a45dfa3) return null;
  const vintLength = (at) => Math.clz32(head[at]) - 23;
  const dataStart = segment + 4 + vintLength(segment + 4);
  // SeekID (53AB) = Cues (1C53BB6B), followed by SeekPosition (53AC)
  const at = head.indexOf(Buffer.from([0x53, 0xab, 0x84, 0x1c, 0x53, 0xbb, 0x6b, 0x53, 0xac]));
  if (at < 0) return null;
  const length = head[at + 9] & 0x7f;
  if (length < 1 || length > 6 || at + 10 + length > head.length) return null;
  return dataStart + head.readUIntBE(at + 10, length);
}

export function createMediaRelay({
  openUpstream, // (url, headers, startByte | null for the whole file | 'a-b', signal) => Promise<Response>
  isPaused = () => false,
  headBytes = 4 * MB,
  runBytes = 2 * MB,
  maxRuns = 5,
  maxSources = 6,
  pauseCheckMs = 250,
} = {}) {
  const sources = new Map(); // token -> source, least recently used first
  let listening = null;

  function findSource(url, headers) {
    const key = `${url}\0${hashHeaders(headers)}`;
    for (const src of sources.values()) if (src.key === key) return src;
    return null;
  }

  const server = http.createServer((req, res) => {
    const [, token, sessionId, name] = String(req.url).split('/');
    const src = sources.get(token);
    if (!src || req.method !== 'GET') return void res.writeHead(404).end();
    src.readers++;
    src.usedAt = Date.now();
    (name ? serveHls(src, name, sessionId, req, res) : serve(src, sessionId, req, res)).catch(() => res.destroy()).finally(() => { src.readers--; });
  });

  /** Reads the remote file from `start`, caching its first bytes. `sink` returns false to stop. */
  async function pull(src, start, signal, sink) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal?.addEventListener('abort', stop, { once: true });
    const run = { start, end: start, chunks: [], filling: true, wake: [] };
    const wakeAll = () => run.wake.splice(0).forEach((fn) => fn());
    const limit = start === 0 ? headBytes : runBytes;
    try {
      if (signal?.aborted) return;
      const upstream = await openUpstream(src.url, src.headers, start, abort.signal);
      const total = /^bytes (\d+)-\d+\/(\d+)$/.exec(upstream.headers.get('content-range') || '');
      const type = upstream.headers.get('content-type') || '';
      if (upstream.status !== 206 || !total || Number(total[1]) !== start || /mpegurl|dash/i.test(type)) {
        if (/mpegurl/i.test(type)) src.hls = true;
        else if (upstream.ok && start === 0) {
          for await (const value of upstream.body) {
            src.hls = isPlaylist(Buffer.from(value));
            break;
          }
        }
        src.direct = !src.hls;
        abort.abort();
        return;
      }
      src.size = Number(total[2]);
      src.type = type;
      src.runs.push(run);
      // The header stays: every open and every seek reads it again.
      while (src.runs.length > maxRuns) src.runs.splice(src.runs[0].start === 0 ? 1 : 0, 1);
      let wanted = true;
      for await (const value of upstream.body) {
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (start === 0 && run.end === 0 && isPlaylist(chunk)) {
          src.hls = true;
          break;
        }
        if (run.end - start < limit) {
          run.chunks.push(chunk);
          run.end += chunk.length;
          wakeAll();
        } else if (run.filling) {
          run.filling = false;
          wakeAll();
        }
        if (wanted) wanted = await sink(chunk);
        // FFprobe closes early; finishing the header now saves a request when playback starts.
        if (!wanted && (start !== 0 || !run.filling)) break;
      }
    } finally {
      signal?.removeEventListener('abort', stop);
      run.filling = false;
      wakeAll();
      abort.abort();
    }
  }

  function cachedAt(src, pos) {
    return src.runs.find((r) => pos >= r.start && (pos < r.end || (pos === r.end && r.filling)));
  }

  async function serve(src, sessionId, req, res) {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || 'bytes=0-');
    if (!range) return void res.writeHead(416).end();
    let pos = Number(range[1]);
    const last = range[2] ? Number(range[2]) + 1 : Infinity;
    let failures = 0;

    const closed = once(res, 'close').catch(() => {});
    const send = async (chunk) => {
      if (res.destroyed) return false;
      if (!res.headersSent) {
        const end = Math.min(last, src.size);
        res.writeHead(206, {
          'Content-Type': src.type || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Content-Length': end - pos,
          'Content-Range': `bytes ${pos}-${end - 1}/${src.size}`,
        });
      }
      const part = pos + chunk.length > last ? chunk.subarray(0, last - pos) : chunk;
      pos += part.length;
      if (!res.write(part)) await Promise.race([once(res, 'drain').catch(() => {}), closed]);
      while (!res.destroyed && isPaused(sessionId)) await new Promise((r) => setTimeout(r, pauseCheckMs));
      return !res.destroyed && pos < last;
    };

    while (!res.destroyed && pos < last && !(src.size && pos >= src.size)) {
      const run = cachedAt(src, pos);
      if (run) {
        // Reused reads (the seek index) outlive one-off ones
        if (run.start !== 0) src.runs.push(src.runs.splice(src.runs.indexOf(run), 1)[0]);
        if (pos === run.end) {
          await new Promise((r) => run.wake.push(r));
          continue;
        }
        let at = run.start;
        for (const chunk of run.chunks.slice()) {
          if (pos < at + chunk.length && !(await send(chunk.subarray(pos - at)))) break;
          at += chunk.length;
        }
        continue;
      }
      const before = pos;
      const abort = new AbortController();
      // A closed reader still lets the header finish downloading, see pull().
      const onClose = () => { if (before !== 0) abort.abort(); };
      res.once('close', onClose);
      try {
        await pull(src, pos, abort.signal, send);
      } catch {
        // Dropped connection: resume below from the last byte sent.
      }
      res.off('close', onClose);
      if (src.direct || src.hls) break;
      failures = pos > before ? 0 : failures + 1;
      if (failures >= 3) {
        if (!res.headersSent) src.direct = true;
        break;
      }
    }
    if (res.destroyed) return;
    if (!res.headersSent) return void res.writeHead(src.size && pos >= src.size ? 416 : 502).end();
    if (pos >= Math.min(last, src.size)) res.end();
    else res.destroy();
  }

  function linkPart(src, sessionId, url, ext) {
    const name = crypto.createHash('sha256').update(url).digest('hex').slice(0, 24) + ext;
    src.parts.delete(name);
    src.parts.set(name, url);
    if (src.parts.size > MAX_PARTS) src.parts.delete(src.parts.keys().next().value);
    return `/${src.token}/${sessionId}/${name}`;
  }

  /** One playlist, segment or key, with the headers of the source and a second try if the connection fails. */
  async function serveHls(src, name, sessionId, req, res) {
    const url = name === PLAYLIST_NAME ? src.url : src.parts.get(name);
    if (!url) return void res.writeHead(404).end();
    const playlist = name.endsWith('.m3u8');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    while (!playlist && !res.destroyed && isPaused(sessionId)) await new Promise((r) => setTimeout(r, pauseCheckMs));
    const range = playlist ? null : /^bytes=(\d+-\d*)$/.exec(req.headers.range || '')?.[1] ?? null;
    let upstream;
    for (let tries = 2; tries > 0 && !res.destroyed; tries--) {
      upstream = await openUpstream(url, headersForHost(src.headers, src.url, url), range, abort.signal).catch(() => null);
      if (upstream && upstream.status < 500) break;
    }
    if (res.destroyed) return;
    if (!upstream?.ok) return void res.writeHead(upstream?.status || 502).end();
    if (playlist) {
      const chunks = [];
      let size = 0;
      for await (const value of upstream.body) {
        size += value.byteLength;
        if (size > MAX_PLAYLIST_BYTES) return void res.writeHead(502).end();
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF?\s*/, '');
      const body = rewritePlaylist(text, upstream.finalUrl || url, (part, ext) => linkPart(src, sessionId, part, ext));
      return void res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(body);
    }
    const out = { 'Content-Type': 'application/octet-stream' };
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(h);
      if (value) out[h] = value;
    }
    res.writeHead(upstream.status, out);
    if (!upstream.body) return void res.end();
    await pipeline(Readable.fromWeb(upstream.body), res);
  }

  return {
    /** Loopback URL for FFmpeg, or null when this source must be read directly. Ask again after a failed read. */
    async url(url, headers = {}, sessionId = '') {
      if (/\.mpd(?:$|[?#])/i.test(url) || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/api\/p2p\//i.test(url)) {
        return null;
      }
      let src = findSource(url, headers);
      if (src?.direct) return null;
      if (!src) {
        src = {
          token: crypto.randomBytes(16).toString('hex'),
          key: `${url}\0${hashHeaders(headers)}`,
          url, headers, runs: [], size: 0, type: '', direct: false, readers: 0, usedAt: 0,
          hls: /\.m3u8(?:$|[?#])/i.test(url), parts: new Map(),
        };
      }
      sources.delete(src.token);
      sources.set(src.token, src);
      for (const old of [...sources.values()]) {
        if (sources.size <= maxSources) break;
        // Between two segments nobody is reading a playlist that is still playing
        if (old.hls && Date.now() - old.usedAt < HLS_IDLE_MS) continue;
        if (old !== src && old.readers === 0) sources.delete(old.token);
      }
      listening ||= new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
        server.unref();
      });
      try {
        await listening;
      } catch {
        return null;
      }
      return `http://127.0.0.1:${server.address().port}/${src.token}/${sessionId}${src.hls ? `/${PLAYLIST_NAME}` : ''}`;
    },
    isHls: (url, headers = {}) => Boolean(findSource(url, headers)?.hls),
    /** Downloads the seek index ahead of time, so the first seek does not have to wait for it. */
    async warmIndex(url, headers = {}) {
      const src = findSource(url, headers);
      const head = src?.runs.find((r) => r.start === 0);
      if (!head || src.direct || src.hls) return;
      const cues = findMatroskaCues(Buffer.concat(head.chunks));
      if (cues === null || cues >= src.size || cachedAt(src, cues)) return;
      let left = runBytes;
      await pull(src, cues, null, async (chunk) => (left -= chunk.length) > 0).catch(() => {});
    },
    close: () => server.close(),
  };
}
