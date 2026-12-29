#!/usr/bin/env node
/**
 * Cross-platform Notflix Server builder sharing 100% of `server/` core engine.
 *
 * Targets:
 *   --target=win-x64       Delegates to scripts/build-service.mjs (single-file Notflix Server.exe)
 *   --target=macos-arm64   Builds Notflix Server.app bundle + LaunchAgent installer for Apple Silicon
 *   --target=macos-x64     Builds Notflix Server.app bundle + LaunchAgent installer for Intel Mac
 *   --target=linux-x64     Builds portable NotflixServer-linux-x64/ + .desktop + systemd user unit
 *   --target=linux-arm64   Builds portable NotflixServer-linux-arm64/ + .desktop + systemd user unit
 *
 * Optional flags:
 *   --stage                Skips downloading/installing native binaries/webtorrent (validates layout & engine bundle)
 *   --out=<dir>            Custom output root directory (default: dist-service)
 *   --node-bin=<path>      Path to target OS `node` binary to bundle inside the package
 *   --ffmpeg-bin=<path>    Path to target OS `ffmpeg` binary to bundle
 *   --ffprobe-bin=<path>   Path to target OS `ffprobe` binary to bundle
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { addFfmpegLicenses, addPackageLicenses } from './ffmpeg-license.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    target: '',
    stage: false,
    out: path.join(ROOT, 'dist-service'),
    nodeBin: '',
    ffmpegBin: '',
    ffprobeBin: '',
  };
  for (const arg of argv) {
    if (arg === '--stage') opts.stage = true;
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length).trim().toLowerCase();
    else if (arg.startsWith('--out=')) opts.out = path.resolve(arg.slice('--out='.length).trim());
    else if (arg.startsWith('--node-bin=')) opts.nodeBin = arg.slice('--node-bin='.length).trim();
    else if (arg.startsWith('--ffmpeg-bin=')) opts.ffmpegBin = arg.slice('--ffmpeg-bin='.length).trim();
    else if (arg.startsWith('--ffprobe-bin=')) opts.ffprobeBin = arg.slice('--ffprobe-bin='.length).trim();
  }
  if (!opts.target) {
    if (process.platform === 'win32') opts.target = 'win-x64';
    else if (process.platform === 'darwin') opts.target = process.arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
    else opts.target = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
  }
  return opts;
}

const VALID_TARGETS = new Set(['win-x64', 'macos-arm64', 'macos-x64', 'linux-x64', 'linux-arm64']);

async function bundleEngine(outdir, licensesDir) {
  fs.mkdirSync(outdir, { recursive: true });
  const { metafile } = await esbuild.build({
    absWorkingDir: ROOT,
    metafile: true,
    entryPoints: { 'notflix-engine': path.join(ROOT, 'server', 'index.js'), pluginWorker: path.join(ROOT, 'server', 'pluginWorker.mjs') },
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outdir,
    outExtension: { '.js': '.mjs' },
    external: ['webtorrent', '@vercel/functions'],
    banner: {
      js: 'import { createRequire as __notflixCreateRequire } from "node:module"; const require = __notflixCreateRequire(import.meta.url);',
    },
    logLevel: 'warning',
  });
  addPackageLicenses(metafile, ROOT, licensesDir);
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content.replace(/\r\n/g, '\n'), 'utf8');
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {}
}

function copyOptionalBinary(srcPath, destPath) {
  if (!srcPath || !fs.existsSync(srcPath)) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
  try {
    fs.chmodSync(destPath, 0o755);
  } catch {}
  return true;
}

function installWebtorrentRuntime(runtimeDir, stage) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const wtVer = rootPkg.dependencies?.webtorrent || '^3.0.21';
  fs.writeFileSync(
    path.join(runtimeDir, 'package.json'),
    JSON.stringify(
      { name: 'notflix-server-runtime', private: true, type: 'module', dependencies: { webtorrent: wtVer } },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  if (stage) return;
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
    cwd: runtimeDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    throw new Error(`Failed to install standalone webtorrent runtime: ${res.stderr || res.stdout}`);
  }
}

async function buildMacosBundle(opts) {
  const archLabel = opts.target === 'macos-arm64' ? 'arm64' : 'x64';
  const pkgRoot = path.join(opts.out, `NotflixServer-${opts.target}`);
  const appDir = path.join(pkgRoot, 'Notflix Server.app');
  const contentsDir = path.join(appDir, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const engineDir = path.join(resourcesDir, 'engine');
  const binDir = path.join(resourcesDir, 'bin');

  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(engineDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  await bundleEngine(engineDir, path.join(resourcesDir, 'licenses'));
  installWebtorrentRuntime(engineDir, opts.stage);

  copyOptionalBinary(opts.nodeBin, path.join(binDir, 'node'));
  copyOptionalBinary(opts.ffmpegBin, path.join(binDir, 'ffmpeg'));
  copyOptionalBinary(opts.ffprobeBin, path.join(binDir, 'ffprobe'));
  addFfmpegLicenses([opts.ffmpegBin, opts.ffprobeBin], path.join(resourcesDir, 'licenses'));

  const logoSrc = path.join(ROOT, 'service', 'notflix.png');
  if (fs.existsSync(logoSrc)) {
    fs.copyFileSync(logoSrc, path.join(resourcesDir, 'notflix.png'));
  }

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Notflix Server</string>
  <key>CFBundleDisplayName</key>
  <string>Notflix Server</string>
  <key>CFBundleIdentifier</key>
  <string>app.daoez.notflix.server</string>
  <key>CFBundleVersion</key>
  <string>1.2.6</string>
  <key>CFBundleShortVersionString</key>
  <string>1.2.6</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>NotflixServer</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf8');

  const launcherScript = `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
RES_DIR="$(cd "$SCRIPT_DIR/../Resources" && pwd)"
ENGINE_DIR="$RES_DIR/engine"
BIN_DIR="$RES_DIR/bin"
DATA_DIR="$HOME/Library/Application Support/NotflixServer"
LOG_FILE="$DATA_DIR/notflix-server.log"
PID_FILE="$DATA_DIR/notflix-server.pid"
PORT="\${PORT:-3100}"
WEB_URL="\${NOTFLIX_WEB_URL:-https://daoez-stream.vercel.app}"

mkdir -p "$DATA_DIR"
export PATH="$BIN_DIR:/opt/homebrew/bin:/usr/local/bin:$PATH"

NODE_BIN="$BIN_DIR/node"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
if [ -z "$NODE_BIN" ]; then
  osascript -e 'display alert "Notflix Server" message "Node.js runtime not found. Reinstall the full Notflix Server package or install Node.js 20+." as critical' 2>/dev/null || true
  exit 1
fi

# Single-instance check via health endpoint
if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
  open "$WEB_URL" >/dev/null 2>&1 || true
  exit 0
fi

export PORT
export NOTFLIX_WEB_URL="$WEB_URL"
export NOTFLIX_UPDATE_TARGET="${opts.target}"
export NOTFLIX_UPDATE_DIR="$DATA_DIR/update"
cd "$ENGINE_DIR"
nohup "$NODE_BIN" "$ENGINE_DIR/notflix-engine.mjs" >>"$LOG_FILE" 2>&1 &
ENGINE_PID=$!
echo "$ENGINE_PID" > "$PID_FILE"

for _ in $(seq 1 30); do
  if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    open "$WEB_URL" >/dev/null 2>&1 || true
    exit 0
  fi
  sleep 0.2
done
`;
  writeExecutable(path.join(macosDir, 'NotflixServer'), launcherScript);

  const stopScript = `#!/usr/bin/env bash
set -euo pipefail
PORT="\${PORT:-3100}"
PID_FILE="$HOME/Library/Application Support/NotflixServer/notflix-server.pid"
curl -fsS -X POST "http://127.0.0.1:$PORT/api/shutdown" >/dev/null 2>&1 || true
if [ -f "$PID_FILE" ]; then
  PID="$(cat "$PID_FILE" || true)"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi
`;
  writeExecutable(path.join(pkgRoot, 'Stop-Notflix-Server.command'), stopScript);

  const launchAgentInstaller = `#!/usr/bin/env bash
set -euo pipefail
APP_DIR="$(cd "$(dirname "$0")" && pwd)/Notflix Server.app"
PLIST="$HOME/Library/LaunchAgents/app.daoez.notflix.server.plist"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>app.daoez.notflix.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>$APP_DIR/Contents/MacOS/NotflixServer</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
EOF
launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "Notflix Server LaunchAgent installed."
`;
  writeExecutable(path.join(pkgRoot, 'Install-Autostart.command'), launchAgentInstaller);

  const readme = [
    `Notflix Server — macOS (${archLabel})`,
    '======================================',
    '',
    '1. Drag "Notflix Server.app" to /Applications (or keep it in this folder).',
    '2. First launch (unsigned build / Gatekeeper): Right-click "Notflix Server.app" -> Open,',
    '   or run in Terminal: xattr -dr com.apple.quarantine "/Applications/Notflix Server.app"',
    '3. Hardware acceleration uses Apple VideoToolbox (h264_videotoolbox) automatically.',
    '4. Browser note: Use Chrome, Brave, or Firefox for https://daoez-stream.vercel.app.',
    '   Safari blocks HTTPS -> http://127.0.0.1 loopback connections due to WebKit mixed-content rules.',
    '5. To stop Notflix Server completely, run Stop-Notflix-Server.command.',
    '6. Licenses (FFmpeg and others): Notflix Server.app/Contents/Resources/licenses',
    '7. New versions install themselves when nothing is playing, once the app is in a folder you can write to.',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(pkgRoot, 'README-macOS.txt'), readme, 'utf8');

  return { pkgRoot, appDir, enginePath: path.join(engineDir, 'notflix-engine.mjs') };
}

async function buildLinuxBundle(opts) {
  const archLabel = opts.target === 'linux-arm64' ? 'arm64' : 'x64';
  const pkgRoot = path.join(opts.out, `NotflixServer-${opts.target}`);
  const engineDir = path.join(pkgRoot, 'engine');
  const binDir = path.join(pkgRoot, 'bin');

  fs.mkdirSync(engineDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  await bundleEngine(engineDir, path.join(pkgRoot, 'licenses'));
  installWebtorrentRuntime(engineDir, opts.stage);

  copyOptionalBinary(opts.nodeBin, path.join(binDir, 'node'));
  copyOptionalBinary(opts.ffmpegBin, path.join(binDir, 'ffmpeg'));
  copyOptionalBinary(opts.ffprobeBin, path.join(binDir, 'ffprobe'));
  addFfmpegLicenses([opts.ffmpegBin, opts.ffprobeBin], path.join(pkgRoot, 'licenses'));

  const logoSrc = path.join(ROOT, 'service', 'notflix.png');
  if (fs.existsSync(logoSrc)) {
    fs.copyFileSync(logoSrc, path.join(pkgRoot, 'notflix.png'));
  }

  const startScript = `#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENGINE_DIR="$ROOT_DIR/engine"
BIN_DIR="$ROOT_DIR/bin"
STATE_DIR="\${XDG_STATE_HOME:-$HOME/.local/state}/notflix-server"
LOG_FILE="$STATE_DIR/notflix-server.log"
PID_FILE="$STATE_DIR/notflix-server.pid"
PORT="\${PORT:-3100}"
WEB_URL="\${NOTFLIX_WEB_URL:-https://daoez-stream.vercel.app}"

mkdir -p "$STATE_DIR"
export PATH="$BIN_DIR:$PATH"
export NOTFLIX_UPDATE_TARGET="${opts.target}"
export NOTFLIX_UPDATE_DIR="$STATE_DIR/update"

NODE_BIN="$BIN_DIR/node"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
if [ -z "$NODE_BIN" ]; then
  echo "[Notflix Server] Node.js 20+ not found." >&2
  exit 1
fi

if [ "\${1:-}" = "--stop" ]; then
  curl -fsS -X POST "http://127.0.0.1:$PORT/api/shutdown" >/dev/null 2>&1 || true
  if [ -f "$PID_FILE" ]; then
    PID="$(cat "$PID_FILE" || true)"
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
  fi
  exit 0
fi

if [ "\${1:-}" = "--foreground" ]; then
  export PORT
  export NOTFLIX_WEB_URL="$WEB_URL"
  cd "$ENGINE_DIR"
  exec "$NODE_BIN" "$ENGINE_DIR/notflix-engine.mjs"
fi

if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
  command -v xdg-open >/dev/null 2>&1 && xdg-open "$WEB_URL" >/dev/null 2>&1 &
  exit 0
fi

export PORT
export NOTFLIX_WEB_URL="$WEB_URL"
cd "$ENGINE_DIR"
nohup "$NODE_BIN" "$ENGINE_DIR/notflix-engine.mjs" >>"$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"

for _ in $(seq 1 30); do
  if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    command -v xdg-open >/dev/null 2>&1 && xdg-open "$WEB_URL" >/dev/null 2>&1 &
    exit 0
  fi
  sleep 0.2
done
`;
  writeExecutable(path.join(pkgRoot, 'notflix-server.sh'), startScript);

  const desktopEntry = `[Desktop Entry]
Type=Application
Name=Notflix Server
Comment=Local P2P and FFmpeg companion engine for Notflix Web
Exec=sh -c 'DIR="$(dirname "%k")"; "$DIR/notflix-server.sh"'
Icon=notflix
Terminal=false
Categories=AudioVideo;Network;
`;
  fs.writeFileSync(path.join(pkgRoot, 'notflix-server.desktop'), desktopEntry, 'utf8');

  const systemdInstaller = `#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
UNIT_DIR="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/notflix-server.service" <<EOF
[Unit]
Description=Notflix Server Local Companion Engine
After=network-online.target

[Service]
Type=simple
ExecStart=$ROOT_DIR/notflix-server.sh --foreground
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now notflix-server.service
echo "Installed and started systemd user service: notflix-server.service"
`;
  writeExecutable(path.join(pkgRoot, 'install-systemd-user.sh'), systemdInstaller);

  const systemdUninstaller = `#!/usr/bin/env bash
set -euo pipefail
UNIT_FILE="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/notflix-server.service"
systemctl --user disable --now notflix-server.service 2>/dev/null || true
rm -f "$UNIT_FILE"
systemctl --user daemon-reload 2>/dev/null || true
echo "Removed systemd user service: notflix-server.service"
`;
  writeExecutable(path.join(pkgRoot, 'uninstall-systemd-user.sh'), systemdUninstaller);

  const readme = [
    `Notflix Server — Linux (${archLabel})`,
    '======================================',
    '',
    '1. Extract this archive anywhere (e.g. ~/.local/opt/notflix-server).',
    '2. Run ./notflix-server.sh to start the local engine in the background and open Notflix Web.',
    '   Run ./notflix-server.sh --stop to stop it completely.',
    '3. Optional autostart (systemd): run ./install-systemd-user.sh',
    '4. Hardware acceleration uses NVENC, VAAPI (/dev/dri/renderD128), QSV, or CPU fallback automatically.',
    '   For VAAPI on Intel/AMD GPUs, ensure your user belongs to the "render" or "video" group.',
    '5. New versions install themselves when nothing is playing, if you can write to this folder.',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(pkgRoot, 'README-Linux.txt'), readme, 'utf8');

  return { pkgRoot, enginePath: path.join(engineDir, 'notflix-engine.mjs') };
}

export async function buildCrossServer(opts) {
  if (!VALID_TARGETS.has(opts.target)) {
    throw new Error(`Unsupported target "${opts.target}". Expected one of: ${Array.from(VALID_TARGETS).join(', ')}`);
  }
  if (opts.target === 'win-x64') {
    const args = [path.join(__dirname, 'build-service.mjs')];
    if (opts.stage) args.push('--stage');
    const res = spawnSync(process.execPath, args, { stdio: 'inherit' });
    if (res.status !== 0) {
      throw new Error(`Windows service build failed with exit code ${res.status}`);
    }
    return { target: opts.target, delegated: true };
  }
  if (opts.target.startsWith('macos-')) {
    return buildMacosBundle(opts);
  }
  return buildLinuxBundle(opts);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  buildCrossServer(opts)
    .then((res) => {
      console.log(`[build-server-cross] Built ${opts.target}:`, res);
    })
    .catch((err) => {
      console.error('[build-server-cross] Error:', err?.message || err);
      process.exit(1);
    });
}
