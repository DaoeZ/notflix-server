/**
 * Keeps an installed Notflix Server up to date with its public releases.
 * Only the packaged launchers turn it on (NOTFLIX_UPDATE_TARGET + NOTFLIX_UPDATE_DIR), never a source checkout.
 *
 * The engine looks for a version, downloads it and checks it. On Mac and Linux it also swaps the files.
 * On Windows a running EXE is replaced by the tray program, which is told with UPDATE_EXIT_CODE.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const RELEASES = 'https://github.com/DaoeZ/notflix-server/releases/download/';
const LATEST_URL = 'https://api.github.com/repos/DaoeZ/notflix-server/releases/latest';
const ASSETS = {
  'win-x64': 'Notflix-Server-win-x64.exe',
  'macos-arm64': 'Notflix-Server-macos-arm64.zip',
  'macos-x64': 'Notflix-Server-macos-x64.zip',
  'linux-x64': 'Notflix-Server-linux-x64.tar.gz',
  'linux-arm64': 'Notflix-Server-linux-arm64.tar.gz',
};
const MAX_BYTES = 600 * 1024 * 1024;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 10 * 60 * 1000;
export const UPDATE_EXIT_CODE = 75;

const parseVersion = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v))?.slice(1).map(Number);

export function isNewerVersion(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}

/** The package of a newer release for this system, or null. */
export function pickUpdate(release, target, current) {
  if (!release || release.draft || release.prerelease || !isNewerVersion(release.tag_name, current)) return null;
  const asset = release.assets?.find((a) => a?.name === ASSETS[target]);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest || '')?.[1];
  const url = String(asset?.browser_download_url || '');
  if (!sha256 || !url.startsWith(RELEASES) || !(asset.size > 0 && asset.size <= MAX_BYTES)) return null;
  return { version: release.tag_name.replace(/^v/, ''), file: asset.name, url, sha256, size: asset.size };
}

const stagedInfo = (dir) => path.join(dir, 'update.json');
const failedInfo = (dir) => path.join(dir, 'failed.txt');

export function failedVersion(dir) {
  try {
    return fs.readFileSync(failedInfo(dir), 'utf8').trim();
  } catch {
    return '';
  }
}

export async function downloadUpdate(update, dir, { fetchImpl = fetch, isIdle = () => true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const part = path.join(dir, 'download.part');
  const res = await fetchImpl(update.url, { signal: AbortSignal.timeout(60 * 60 * 1000) });
  if (!res.ok) throw new Error(`download answered ${res.status}`);
  const hash = crypto.createHash('sha256');
  const out = await fs.promises.open(part, 'w');
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > update.size) throw new Error('download is larger than announced');
      hash.update(chunk);
      await out.writeFile(chunk);
      // About 1 MB/s while somebody may be watching, so the video keeps its bandwidth
      if (!isIdle()) await sleep(chunk.length / 1000);
    }
  } finally {
    await out.close();
  }
  if (size !== update.size || hash.digest('hex') !== update.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error('download does not match its SHA-256');
  }
  fs.renameSync(part, path.join(dir, update.file));
  const { version, file, sha256 } = update;
  fs.writeFileSync(stagedInfo(dir), JSON.stringify({ version, file, sha256 }));
}

/** The update already on disk, checked again. Leftovers from an installed or failed one are removed. */
export async function readStagedUpdate(dir, target, current) {
  let staged;
  try {
    staged = JSON.parse(fs.readFileSync(stagedInfo(dir), 'utf8'));
  } catch {
    return null;
  }
  const file = path.join(dir, ASSETS[target]);
  if (staged.file === ASSETS[target] && isNewerVersion(staged.version, current) && staged.version !== failedVersion(dir)) {
    try {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      if (hash.digest('hex') === staged.sha256) return { version: staged.version, file };
    } catch {}
  }
  fs.rmSync(stagedInfo(dir), { force: true });
  fs.rmSync(file, { force: true });
  return null;
}

/** Moves every [from, to]; what was in `to` waits in `backup` and comes back if any move fails. */
export function swapFiles(moves, backup) {
  const undo = [];
  try {
    for (const [from, to] of moves) {
      if (fs.existsSync(to)) {
        const kept = path.join(backup, path.basename(to));
        fs.renameSync(to, kept);
        undo.push([kept, to]);
      }
      fs.renameSync(from, to);
      undo.push([to, from]);
    }
  } catch (err) {
    for (const [from, to] of undo.reverse()) fs.renameSync(from, to);
    throw err;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Starts the new engine on a spare port before it replaces anything. */
async function assertStarts(resources, version) {
  const port = await freePort();
  const bin = path.join(resources, 'bin');
  const engine = path.join(resources, 'engine');
  const child = spawn(path.join(bin, 'node'), [path.join(engine, 'notflix-engine.mjs')], {
    cwd: engine,
    env: { ...process.env, PORT: String(port), PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`, NOTFLIX_UPDATE_TARGET: '' },
    stdio: 'ignore',
  });
  let ended = false;
  child.once('error', () => { ended = true; });
  child.once('exit', () => { ended = true; });
  try {
    for (let i = 0; i < 60 && !ended; i++) {
      await sleep(1000);
      const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) })
        .then((r) => r.json())
        .catch(() => null);
      if (health?.ok && health.version === version) return;
    }
    throw new Error('the new version does not start');
  } finally {
    child.kill('SIGKILL');
  }
}

async function installUnix({ version, file }, target) {
  const script = process.argv[1];
  const engineDir = path.dirname(script);
  const mac = target.startsWith('macos-');
  // Mac: <app>/Contents/Resources/engine. Linux: <folder>/engine.
  const installed = path.resolve(engineDir, mac ? '../../..' : '..');
  const work = fs.mkdtempSync(path.join(mac ? path.dirname(installed) : installed, '.notflix-update-'));
  try {
    if (mac) execFileSync('ditto', ['-x', '-k', file, work]);
    else execFileSync('tar', ['-xzf', file, '-C', work]);
    const fresh = path.join(work, `NotflixServer-${target}`);
    const app = path.join(fresh, 'Notflix Server.app');
    await assertStarts(mac ? path.join(app, 'Contents', 'Resources') : fresh, version);
    const backup = path.join(work, 'previous');
    fs.mkdirSync(backup);
    // Entry by entry on Linux, so anything else kept in that folder stays
    swapFiles(mac ? [[app, installed]] : fs.readdirSync(fresh).map((n) => [path.join(fresh, n), path.join(installed, n)]), backup);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  // Same process id, so systemd, launchd and the stop script keep working
  return () => {
    process.chdir(engineDir);
    process.execve(process.execPath, [process.execPath, script], process.env);
  };
}

/** @returns {{blocked: () => boolean}} blocked: a newer version could not be installed here */
export function startSelfUpdate({ version, isIdle, stop }) {
  const target = process.env.NOTFLIX_UPDATE_TARGET;
  const dir = process.env.NOTFLIX_UPDATE_DIR;
  const windows = target === 'win-x64';
  if (!ASSETS[target] || !dir || (!windows && typeof process.execve !== 'function')) return { blocked: () => false };

  let staged;
  let nextCheck = 0;
  let busy = false;
  const install = async () => {
    try {
      const restart = windows ? null : await installUnix(staged, target);
      console.log(`[Notflix Server] Updating ${version} -> ${staged.version}`);
      stop(UPDATE_EXIT_CODE, restart);
    } catch (err) {
      console.error(`[Notflix Server] Update to ${staged.version} not installed: ${err?.message || err}`);
      fs.writeFileSync(failedInfo(dir), staged.version);
      staged = null;
    }
  };
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (staged === undefined) {
        // Downloaded in an earlier run: install it now, before anybody starts watching
        staged = await readStagedUpdate(dir, target, version);
        if (staged) return await install();
      }
      if (staged) {
        if (isIdle()) await install();
        return;
      }
      if (Date.now() < nextCheck) return;
      nextCheck = Date.now() + RETRY_AFTER_MS;
      const res = await fetch(LATEST_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Notflix-Server' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`release list answered ${res.status}`);
      const update = pickUpdate(await res.json(), target, version);
      if (update && update.version !== failedVersion(dir)) {
        await downloadUpdate(update, dir, { isIdle });
        staged = await readStagedUpdate(dir, target, version);
      }
      nextCheck = Date.now() + CHECK_EVERY_MS;
    } catch (err) {
      console.error(`[Notflix Server] Update check failed: ${err?.message || err}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  setInterval(tick, 60_000).unref();
  return { blocked: () => isNewerVersion(failedVersion(dir), version) };
}
