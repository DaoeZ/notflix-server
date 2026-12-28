import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { addFfmpegLicenses, addPackageLicenses } from './ffmpeg-license.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const staging = process.argv.includes('--stage');
const OUT_ROOT = path.join(ROOT, staging ? 'prueba-media-b6/service-stage' : 'dist-service');
const PKG_DIR = path.join(OUT_ROOT, 'NotflixServer-win-x64');
const RUNTIME_ZIP_PATH = path.join(OUT_ROOT, 'runtime-payload.zip');
const SINGLE_EXE_PATH = path.join(OUT_ROOT, 'Notflix Server.exe');
const EXE_NAME = 'Notflix Server.exe';

function findOnPath(exe) {
  const r = spawnSync('where.exe', [exe], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout) {
    const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function findCsc() {
  const netDir = 'C:\\Windows\\Microsoft.NET\\Framework64';
  if (!fs.existsSync(netDir)) return null;
  const dirs = fs.readdirSync(netDir).filter((d) => d.startsWith('v4.')).sort().reverse();
  for (const d of dirs) {
    const p = path.join(netDir, d, 'csc.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function main() {
  console.log('[build-service] Preparing Notflix Server output directory...');
  // Never delete a portable installation that might still be running.
  fs.mkdirSync(PKG_DIR, { recursive: true });

  // 1. Bundle the entire hardened Express + mediaManager + urlSafety + top10 + P2P backend into 1 ESM file
  console.log('[build-service] Bundling server/index.js -> notflix-engine.mjs...');
  const { metafile } = await esbuild.build({
    absWorkingDir: ROOT,
    metafile: true,
    entryPoints: { 'notflix-engine': path.join(ROOT, 'server', 'index.js'), pluginWorker: path.join(ROOT, 'server', 'pluginWorker.mjs') },
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outdir: PKG_DIR,
    outExtension: { '.js': '.mjs' },
    external: ['webtorrent', '@vercel/functions'],
    banner: {
      js: 'import { createRequire as __notflixCreateRequire } from "node:module"; const require = __notflixCreateRequire(import.meta.url);',
    },
    logLevel: 'info',
  });

  // 2. Generate crisp multi-size rounded Windows 11 .ico from official Notflix red N artwork
  const icoPath = path.join(OUT_ROOT, 'notflix-server.ico');
  console.log('[build-service] Generating Notflix Server .ico...');
  const logo = path.join(ROOT, 'service', 'notflix.png');
  const icoPs = `
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$source = [System.Drawing.Image]::FromFile('${logo.replace(/'/g, "''")}')
$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$pngs = @()
foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.Clear([System.Drawing.Color]::Transparent)
  $r = [Math]::Max(2, [int][Math]::Round($s * 0.22))
  $d = $r * 2
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(0, 0, $d, $d, 180, 90)
  $path.AddArc($s - $d, 0, $d, $d, 270, 90)
  $path.AddArc($s - $d, $s - $d, $d, $d, 0, 90)
  $path.AddArc(0, $s - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  $g.SetClip($path)
  $g.DrawImage($source, 0, 0, $s, $s)
  $path.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += ,@($s, $ms.ToArray())
  $ms.Dispose(); $g.Dispose(); $bmp.Dispose()
}
$source.Dispose()
$out = New-Object System.IO.MemoryStream
$bwOut = New-Object System.IO.BinaryWriter($out)
$bwOut.Write([UInt16]0)
$bwOut.Write([UInt16]1)
$bwOut.Write([UInt16]$pngs.Count)
$offset = 6 + (16 * $pngs.Count)
foreach ($p in $pngs) {
  $s = $p[0]; $bytes = $p[1]
  $bwOut.Write([Byte]$(if ($s -ge 256) { 0 } else { $s }))
  $bwOut.Write([Byte]$(if ($s -ge 256) { 0 } else { $s }))
  $bwOut.Write([Byte]0)
  $bwOut.Write([Byte]0)
  $bwOut.Write([UInt16]1)
  $bwOut.Write([UInt16]32)
  $bwOut.Write([UInt32]$bytes.Length)
  $bwOut.Write([UInt32]$offset)
  $offset += $bytes.Length
}
foreach ($p in $pngs) { $bwOut.Write($p[1]) }
[System.IO.File]::WriteAllBytes('${icoPath.replace(/'/g, "''")}', $out.ToArray())
$bwOut.Dispose(); $out.Dispose()
`;
  const icoRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', icoPs], { encoding: 'utf8' });
  if (icoRes.status !== 0 || !fs.existsSync(icoPath)) {
    console.error(icoRes.stdout, icoRes.stderr);
    throw new Error('Failed to generate notflix-server.ico');
  }

  // 3. Compile native Windows tray executable "Notflix Server.exe" with csc.exe + embedded icon & Win11 manifest
  const csc = findCsc();
  if (!csc) {
    throw new Error('csc.exe (.NET Framework 4.x) not found on this Windows machine');
  }
  const csPath = path.join(ROOT, 'service', 'NotflixServer.cs');
  const manifestPath = path.join(ROOT, 'service', 'NotflixServer.manifest');
  const exePath = path.join(PKG_DIR, EXE_NAME);
  console.log(`[build-service] Compiling ${EXE_NAME}...`);
  const cscArgs = [
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    `/win32icon:${icoPath}`,
    ...(fs.existsSync(manifestPath) ? [`/win32manifest:${manifestPath}`] : []),
    `/out:${exePath}`,
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.IO.Compression.dll',
    '/reference:System.IO.Compression.FileSystem.dll',
    csPath,
  ];
  const comp = spawnSync(csc, cscArgs, { encoding: 'utf8' });
  if (comp.status !== 0) {
    console.error(comp.stdout, comp.stderr);
    throw new Error(`Failed to compile ${EXE_NAME}`);
  }

  // 4. Add a clear, minimalist README for end users
  fs.writeFileSync(
    path.join(PKG_DIR, 'LEEME.txt'),
    [
      'Notflix Server — Motor Local para Windows',
      '==========================================',
      '',
      '1. Descomprime esta carpeta donde quieras (por ejemplo en Documentos\\NotflixServer).',
      '2. Haz doble clic en "Notflix Server.exe".',
      '3. Al minimizar o cerrar la ventana de estado, Notflix Server se queda activo en la bandeja del sistema (junto al reloj).',
      '4. Haz clic izquierdo en el icono de la bandeja para ver el estado, o clic derecho para abrir la web, activar "Iniciar con Windows" o salir por completo.',
      '5. Abre Notflix Web en tu navegador y acepta el permiso de acceso a la red local la primera vez.',
      '',
      'Que desbloquea Notflix Server:',
      '- Streaming P2P BitTorrent directo sin necesitar Debrid.',
      '- Enlaces HTTP (no HTTPS) y fuentes con cabeceras personalizadas desde la web HTTPS.',
      '- Reproduccion de MKV, HEVC, AC3, EAC3 y DTS con FFmpeg + aceleracion GPU (NVENC/QSV/AMF).',
      '- Pistas de audio reales, subtitulos embebidos y miniaturas rapidas al avanzar.',
      '',
      'Configuracion opcional (sin recompilar):',
      'Crea un archivo server-config.json junto a "Notflix Server.exe" con:',
      '{ "port": 3100, "webUrl": "https://daoez-stream.vercel.app", "allowedOrigins": "" }',
    ].join('\r\n'),
    'utf8',
  );

  if (staging) {
    console.log('[build-service] Staged launcher, engine and icon. Existing runtime untouched.');
    return;
  }

  // 5. Copy portable node.exe, ffmpeg.exe, ffprobe.exe so it works on ANY Windows PC with 0 installs!
  const nodeExe = process.execPath;
  console.log('[build-service] Copying portable node.exe...');
  fs.copyFileSync(nodeExe, path.join(PKG_DIR, 'node.exe'));

  const resolveRealBin = (envVar, exeName) => {
    const override = String(process.env[envVar] || '').trim();
    if (override && fs.existsSync(override)) return override;
    const found = findOnPath(exeName);
    if (!found) return null;
    // Reject tiny Chocolatey/Scoop shim executables (< 5 MB)
    const size = fs.statSync(found).size;
    if (size < 5 * 1024 * 1024) {
      throw new Error(`${exeName} resolved to a tiny shim (${size} bytes) at ${found}. Set ${envVar} to the real static binary.`);
    }
    return found;
  };

  const ffmpeg = resolveRealBin('FFMPEG_BIN', 'ffmpeg.exe');
  const ffprobe = resolveRealBin('FFPROBE_BIN', 'ffprobe.exe');
  if (ffmpeg) {
    console.log(`[build-service] Copying portable ffmpeg.exe from ${ffmpeg}...`);
    fs.copyFileSync(ffmpeg, path.join(PKG_DIR, 'ffmpeg.exe'));
  } else {
    console.warn('[build-service] WARNING: ffmpeg.exe not found on PATH');
  }
  if (ffprobe) {
    console.log(`[build-service] Copying portable ffprobe.exe from ${ffprobe}...`);
    fs.copyFileSync(ffprobe, path.join(PKG_DIR, 'ffprobe.exe'));
  } else {
    console.warn('[build-service] WARNING: ffprobe.exe not found on PATH');
  }
  addFfmpegLicenses([ffmpeg, ffprobe], path.join(PKG_DIR, 'licenses'));
  addPackageLicenses(metafile, ROOT, path.join(PKG_DIR, 'licenses'));

  // 6. Install production-only webtorrent inside PKG_DIR/node_modules so P2P works 100% standalone
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const wtVer = rootPkg.dependencies?.webtorrent || '^3.0.21';
  const pkgJsonPath = path.join(PKG_DIR, 'package.json');
  const prevPkgJson = fs.existsSync(pkgJsonPath) ? fs.readFileSync(pkgJsonPath, 'utf8') : '';
  const nextPkgJson = JSON.stringify(
    { name: 'notflix-server-runtime', private: true, type: 'module', dependencies: { webtorrent: wtVer } },
    null,
    2,
  );
  const needsWtInstall =
    prevPkgJson !== nextPkgJson || !fs.existsSync(path.join(PKG_DIR, 'node_modules', 'webtorrent', 'package.json'));

  fs.writeFileSync(pkgJsonPath, nextPkgJson, 'utf8');

  if (needsWtInstall) {
    // Reuse existing bundled webtorrent runtime from legacy NotflixService-win-x64 if matching version exists offline
    const legacyPkg = path.join(OUT_ROOT, 'NotflixService-win-x64');
    const legacyWtPkg = path.join(legacyPkg, 'node_modules', 'webtorrent', 'package.json');
    const legacyNm = path.join(legacyPkg, 'node_modules');
    let reusedOffline = false;
    if (fs.existsSync(legacyWtPkg) && !fs.existsSync(path.join(PKG_DIR, 'node_modules'))) {
      try {
        console.log('[build-service] Copying existing standalone webtorrent runtime...');
        fs.cpSync(legacyNm, path.join(PKG_DIR, 'node_modules'), { recursive: true });
        reusedOffline = fs.existsSync(path.join(PKG_DIR, 'node_modules', 'webtorrent', 'package.json'));
      } catch {}
    }
    if (!reusedOffline) {
      console.log('[build-service] Installing standalone webtorrent runtime for P2P...');
      const wtInstall = spawnSync(
        'npm.cmd',
        ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline'],
        { cwd: PKG_DIR, encoding: 'utf8', shell: true },
      );
      if (wtInstall.status !== 0) {
        console.error(wtInstall.stdout, wtInstall.stderr);
        throw new Error('Failed to install standalone webtorrent runtime');
      }
    }
  } else {
    console.log('[build-service] Reusing up-to-date standalone webtorrent runtime.');
  }

  // 7. Pack runtime payload (excluding the stub exe itself) and append to create ONE standalone "Notflix Server.exe"
  if (fs.existsSync(RUNTIME_ZIP_PATH)) fs.unlinkSync(RUNTIME_ZIP_PATH);
  console.log('[build-service] Packing compressed runtime payload for single-file EXE...');
  const packPs = `
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$ErrorActionPreference = 'Stop'
$src = '${PKG_DIR.replace(/'/g, "''")}'
$dst = '${RUNTIME_ZIP_PATH.replace(/'/g, "''")}'
$zip = [System.IO.Compression.ZipFile]::Open($dst, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  $srcFull = [System.IO.Path]::GetFullPath($src).TrimEnd('\\') + '\\'
  $files = Get-ChildItem -LiteralPath $src -Recurse -File
  foreach ($f in $files) {
    if ($f.Name -ieq 'Notflix Server.exe' -or $f.Name -ieq 'LEEME.txt') { continue }
    $rel = $f.FullName.Substring($srcFull.Length).Replace('\\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $zip.Dispose()
}
`;
  const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-Command', packPs], { encoding: 'utf8' });
  if (zipRes.status !== 0 || !fs.existsSync(RUNTIME_ZIP_PATH)) {
    console.error(zipRes.stdout, zipRes.stderr);
    throw new Error('Failed to create runtime payload archive');
  }

  // Compute deterministic 12-hex-char runtime fingerprint so updates auto-refresh cache cleanly
  const runtimeHash = await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(RUNTIME_ZIP_PATH);
    rs.on('data', (c) => h.update(c));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex').slice(0, 12)));
  });

  // Assemble single standalone "Notflix Server.exe": [PE stub][runtime.zip][32-byte NFX1 footer]
  console.log(`[build-service] Assembling single-file ${SINGLE_EXE_PATH} (runtime ${runtimeHash})...`);
  const stubBuf = fs.readFileSync(exePath);
  const zipStat = fs.statSync(RUNTIME_ZIP_PATH);
  const zipOffset = BigInt(stubBuf.length);
  const zipLength = BigInt(zipStat.size);
  const footer = Buffer.alloc(32, 0);
  footer.writeBigInt64LE(zipOffset, 0);
  footer.writeBigInt64LE(zipLength, 8);
  footer.write(runtimeHash, 16, 12, 'ascii');
  footer.write('NFX1', 28, 4, 'ascii');

  if (fs.existsSync(SINGLE_EXE_PATH)) fs.unlinkSync(SINGLE_EXE_PATH);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(SINGLE_EXE_PATH);
    out.on('error', reject);
    out.on('finish', resolve);
    out.write(stubBuf);
    const rs = fs.createReadStream(RUNTIME_ZIP_PATH);
    rs.on('error', reject);
    rs.on('end', () => {
      out.end(footer);
    });
    rs.pipe(out, { end: false });
  });

  // Clean temporary intermediate runtime-payload.zip
  try { fs.unlinkSync(RUNTIME_ZIP_PATH); } catch {}

  // Ensure built Windows executables have normal Medium Mandatory Integrity Level (M).
  // Otherwise, if built inside a folder inheriting Low Mandatory Level, Windows launches
  // them as Low Integrity (UIPI silently drops tray NotifyIcon and MIC denies AppData/Temp).
  for (const binPath of [
    SINGLE_EXE_PATH,
    exePath,
    path.join(PKG_DIR, 'node.exe'),
    path.join(PKG_DIR, 'ffmpeg.exe'),
    path.join(PKG_DIR, 'ffprobe.exe'),
  ]) {
    if (fs.existsSync(binPath)) {
      spawnSync('icacls.exe', [binPath, '/setintegritylevel', 'M'], { encoding: 'utf8', windowsHide: true });
    }
  }

  const singleStat = fs.statSync(SINGLE_EXE_PATH);
  console.log(
    `[build-service] DONE! Single standalone Notflix Server ready at:\n  SINGLE EXE: ${SINGLE_EXE_PATH} (${(singleStat.size / (1024 * 1024)).toFixed(1)} MB)\n  Staging:    ${PKG_DIR}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
