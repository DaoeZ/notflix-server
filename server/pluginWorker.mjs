/**
 * Runs ONE Nuvio plugin and ends. The plugin lives inside QuickJS (WebAssembly): it has no files, no Node, no
 * environment and no network of its own. All it can reach is the list of functions below, and `__native_fetch`
 * goes through safeFetchPublic, which refuses this computer and the home network.
 */
import crypto from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { load } from 'cheerio/slim';
import { parse } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';
import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { PLUGIN_ENVIRONMENT } from './pluginEnvironment.js';
import { safeFetchPublic } from './urlSafety.js';

const MEMORY_LIMIT = 128 * 1024 * 1024;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Everything one plugin may download: it stays out of the limits of both engines. */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_CHARS = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const { code, call, scraperId, debug = false } = workerData;

const fromHex = (value) => Buffer.from(String(value || ''), 'hex');
const hashName = (name) => String(name).toLowerCase();

function aes(encrypt, mode, keyHex, ivHex, dataHex) {
  const key = fromHex(keyHex);
  const kind = /GCM/.test(mode) ? 'gcm' : /ECB/.test(mode) ? 'ecb' : 'cbc';
  const name = `aes-${key.length * 8}-${kind}`;
  let data = fromHex(dataHex);
  const cipher = (encrypt ? crypto.createCipheriv : crypto.createDecipheriv)(name, key, kind === 'ecb' ? null : fromHex(ivHex));
  if (kind === 'gcm') {
    if (encrypt) return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('hex');
    cipher.setAuthTag(data.subarray(-16));
    data = data.subarray(0, -16);
  } else {
    cipher.setAutoPadding(!/NoPadding/.test(mode));
  }
  return Buffer.concat([cipher.update(data), cipher.final()]).toString('hex');
}

// Pages. The rules are those of jsoup, which is what the apps use, where they differ from cheerio.
const pages = new Map();
const elements = new Map();
let nextId = 0;
const remember = (el) => {
  const id = `e${nextId++}`;
  elements.set(id, el);
  return id;
};
const select = ($, root, selector) => {
  if (!selector) return '[]';
  try {
    const wanted = String(selector).replace(/:contains\(/g, ':icontains(');
    const from = root ? $(root) : $.root();
    // In jsoup an element also finds itself
    return JSON.stringify([...(root && from.is(wanted) ? [root] : []), ...from.find(wanted)].map(remember));
  } catch {
    return '[]';
  }
};
const BLOCK = /^(address|article|aside|blockquote|br|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|option|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)$/;
const textOf = (node) => {
  if (node.type === 'text') return node.data;
  if (!node.children || node.type === 'script' || node.type === 'style') return '';
  const inner = node.children.map(textOf).join('');
  return BLOCK.test(node.name) ? ` ${inner} ` : inner;
};
const pageOf = (id) => pages.get(id);

const bodies = new Map();
let downloaded = 0;
const sleep = (ms) => new Promise((done) => setTimeout(done, Math.min(Math.max(Number(ms) || 0, 0), 60_000)));

async function pluginFetch(url, method, headersJson, bodyKind, body, followRedirects) {
  try {
    const headers = {};
    for (const [name, value] of Object.entries(JSON.parse(headersJson))) {
      // Answers are not decompressed here, and the length is that of what is really sent
      if (!/^(accept-encoding|content-length|connection|host)$/i.test(name)) headers[name] = String(value);
    }
    if (!Object.keys(headers).some((name) => /^user-agent$/i.test(name))) headers['User-Agent'] = DEFAULT_USER_AGENT;
    const res = await safeFetchPublic(url, {
      method,
      headers,
      body: bodyKind === 'none' || /^(GET|HEAD)$/.test(method) ? undefined : Buffer.from(body, bodyKind === 'base64' ? 'base64' : 'utf8'),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }, { maxRedirects: followRedirects === false ? 0 : 10 });
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body || []) {
      size += chunk.byteLength;
      downloaded += chunk.byteLength;
      if (size > MAX_BODY_BYTES || downloaded > MAX_TOTAL_BYTES) throw new Error('Response too large');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const id = nextId++;
    bodies.set(id, bytes);
    const found = {};
    for (const [name, value] of res.headers) found[name] = found[name] ? `${found[name]}, ${value}` : value;
    return JSON.stringify({
      id, ok: res.ok, status: res.status, statusText: res.statusText, url: res.finalUrl || url, headers: found, body: bytes.toString('utf8'),
    });
  } catch (error) {
    return JSON.stringify({ id: -1, ok: false, status: 0, statusText: String(error?.message || 'Fetch failed'), url, headers: {}, body: '' });
  }
}

const log = (level) => (...args) => { if (debug) parentPort.postMessage({ log: `${level} ${args.join(' ')}` }); };

const syncFunctions = {
  __get_scraper_id: () => scraperId,
  __console_log: log('log'),
  __console_error: log('error'),
  __capture_result: (json) => parentPort.postMessage(String(json).length > MAX_RESULT_CHARS ? { error: 'Too many results' } : { result: String(json) }),
  __capture_error: (message) => parentPort.postMessage({ error: String(message).slice(0, 300) }),
  __fetch_body_base64: (id) => bodies.get(id)?.toString('base64') ?? '',
  __parse_url: (raw) => {
    const u = URL.canParse(raw) ? new URL(raw) : { pathname: '/' };
    const { protocol = '', host = '', hostname = '', port = '', pathname, search = '', hash = '' } = u;
    return JSON.stringify({ protocol, host, hostname, port, pathname, search, hash });
  },
  __crypto_get_random_values_hex: (length) => crypto.randomBytes(Math.min(length, 65_536)).toString('hex'),
  __crypto_digest_hex_raw: (hash, data) => crypto.createHash(hashName(hash)).update(fromHex(data)).digest('hex'),
  __crypto_hmac_hex_raw: (hash, key, data) => crypto.createHmac(hashName(hash), fromHex(key)).update(fromHex(data)).digest('hex'),
  __crypto_pbkdf2_hex: (password, salt, iterations, bits, hash) =>
    crypto.pbkdf2Sync(fromHex(password), fromHex(salt), Math.min(iterations, 1_000_000), Math.min(bits / 8, 1024), hashName(hash)).toString('hex'),
  __crypto_aes_encrypt_hex: (...args) => aes(true, ...args),
  __crypto_aes_decrypt_hex: (...args) => aes(false, ...args),
  __crypto_sign_hex: (_name, key, data) =>
    crypto.sign('sha256', fromHex(data), { key: fromHex(key), format: 'der', type: 'pkcs8' }).toString('hex'),
  __crypto_verify_hex: (_name, key, signature, data) =>
    crypto.verify('sha256', fromHex(data), { key: fromHex(key), format: 'der', type: 'spki' }, fromHex(signature)),
  __crypto_utf8_to_hex: (text) => Buffer.from(String(text), 'utf8').toString('hex'),
  __crypto_hex_to_utf8: (hex) => fromHex(hex).toString('utf8'),
  __cheerio_load: (html) => {
    const id = `d${nextId++}`;
    pages.set(id, load(parse(String(html), { treeAdapter: adapter })));
    return id;
  },
  __cheerio_select: (page, selector) => (pageOf(page) ? select(pageOf(page), null, selector) : '[]'),
  __cheerio_find: (page, id, selector) => (pageOf(page) && elements.has(id) ? select(pageOf(page), elements.get(id), selector) : '[]'),
  __cheerio_text: (_page, ids) => ids.split(',').map((id) => elements.get(id)).filter(Boolean)
    .map((el) => textOf(el).replace(/\s+/g, ' ').trim()).join(' '),
  __cheerio_html: (page, id) => (id ? pageOf(page)?.(elements.get(id)).html() : pageOf(page)?.html()) ?? '',
  __cheerio_inner_html: (page, id) => pageOf(page)?.(elements.get(id)).html() ?? '',
  __cheerio_attr: (_page, id, name) => elements.get(id)?.attribs?.[String(name).toLowerCase()] || '__UNDEFINED__',
  __cheerio_next: (page, id) => { const el = pageOf(page)?.(elements.get(id)).next()[0]; return el ? remember(el) : '__NONE__'; },
  __cheerio_prev: (page, id) => { const el = pageOf(page)?.(elements.get(id)).prev()[0]; return el ? remember(el) : '__NONE__'; },
};
const asyncFunctions = { __native_fetch: pluginFetch, __plugin_sleep: sleep };

const START = `
(function (sync, later) {
  ${JSON.stringify(Object.keys(syncFunctions))}.forEach(function (name) {
    globalThis[name] = function () {
      var out = JSON.parse(sync(name, JSON.stringify(Array.prototype.slice.call(arguments))));
      if (out.error) throw new Error(out.error);
      return out.value;
    };
  });
  ${JSON.stringify(Object.keys(asyncFunctions))}.forEach(function (name) {
    globalThis[name] = function () { return later(name, JSON.stringify(Array.prototype.slice.call(arguments))); };
  });
  delete globalThis.__sync;
  delete globalThis.__later;
  function text(value) {
    if (value instanceof Error) return value.message + ' ' + (value.stack || '');
    if (typeof value === 'object') { try { return JSON.stringify(value); } catch (e) {} }
    return String(value);
  }
  function print(target) { return function () { target(Array.prototype.map.call(arguments, text).join(' ')); }; }
  globalThis.console = { log: print(__console_log), info: print(__console_log), debug: print(__console_log), warn: print(__console_error), error: print(__console_error) };
})(__sync, __later);
`;

const CALL = `
(async function () {
  try {
    var getStreams = module.exports.getStreams || globalThis.getStreams;
    if (!getStreams) throw new Error('getStreams not found');
    var args = ${JSON.stringify(call)};
    var result = await getStreams(args.tmdbId, args.mediaType, args.season == null ? undefined : args.season, args.episode == null ? undefined : args.episode);
    __capture_result(JSON.stringify(result || []));
  } catch (e) {
    __capture_error(e && e.message ? e.message : e);
  }
})();
`;

const quickjs = await newQuickJSWASMModuleFromVariant(variant);
const runtime = quickjs.newRuntime();
runtime.setMemoryLimit(MEMORY_LIMIT);
const vm = runtime.newContext();

// Nothing is released by hand: the whole worker ends with the plugin
const turn = () => {
  const done = runtime.executePendingJobs();
  if (done.error) parentPort.postMessage({ error: 'The plugin stopped' });
};
vm.setProp(vm.global, '__sync', vm.newFunction('__sync', (nameHandle, argsHandle) => {
  let out;
  try {
    const name = vm.getString(nameHandle);
    if (!Object.hasOwn(syncFunctions, name)) throw new Error('Unknown function');
    out = { value: syncFunctions[name](...JSON.parse(vm.getString(argsHandle))) ?? null };
  } catch (error) {
    out = { error: String(error?.message || error) };
  }
  return vm.newString(JSON.stringify(out));
}));
vm.setProp(vm.global, '__later', vm.newFunction('__later', (nameHandle, argsHandle) => {
  const promise = vm.newPromise();
  const name = vm.getString(nameHandle);
  const args = JSON.parse(vm.getString(argsHandle));
  if (Object.hasOwn(asyncFunctions, name)) {
    void asyncFunctions[name](...args).then((value) => {
      promise.resolve(value === undefined ? vm.undefined : vm.newString(value));
      turn();
    });
  }
  return promise.handle;
}));

const run = (source, name) => {
  const done = vm.evalCode(source, name);
  if (!done.error) return true;
  parentPort.postMessage({ error: String(vm.dump(done.error)?.message || 'The plugin could not start').slice(0, 300) });
  return false;
};
if (run(START, 'start.js') && run(PLUGIN_ENVIRONMENT, 'environment.js')
  && run(`var module = { exports: {} };\nvar exports = module.exports;\n(function () {\n${code}\n})();`, 'plugin.js')
  && run(CALL, 'call.js')) turn();
