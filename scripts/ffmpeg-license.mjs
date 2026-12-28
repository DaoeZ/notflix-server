import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LICENSES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'service', 'licenses');
const GPL_TEXT = path.join(LICENSES, 'GPL-3.0.txt');

/** Where the source of an FFmpeg build is, from the version string compiled into it. */
export function describeFfmpegBuild(binary) {
  const version =
    binary.toString('latin1').match(/\0(N-\d+-g[0-9a-f]+[\w.-]*|\d+\.\d+(?:\.\d+)?-[\w][\w.:/-]{2,60})\0/)?.[1] || '';
  const commit = version.match(/^N-\d+-g([0-9a-f]+)/)?.[1];
  const release = version.match(/^\d+\.\d+(?:\.\d+)?/)?.[0];
  return {
    version: version || 'unknown',
    source: commit
      ? `https://github.com/FFmpeg/FFmpeg/commit/${commit}`
      : release
        ? `https://ffmpeg.org/releases/ffmpeg-${release}.tar.xz`
        : 'https://ffmpeg.org/download.html',
    buildScripts: version.includes('martin-riedl.de')
      ? 'https://git.martin-riedl.de/ffmpeg/build-script'
      : /^N-.*-\d{8}$/.test(version)
        ? 'https://github.com/BtbN/FFmpeg-Builds'
        : '',
  };
}

/**
 * Writes the licenses that must travel with FFmpeg, and stops the build when a binary was
 * compiled with --enable-nonfree: those can't legally be redistributed. Reads the bytes instead
 * of running `-version`, so it also covers binaries for another OS or CPU.
 */
export function addFfmpegLicenses(binaryPaths, destDir) {
  const paths = binaryPaths.filter((p) => p && fs.existsSync(p));
  if (paths.length === 0) return;
  const builds = paths.map((p) => {
    const binary = fs.readFileSync(p);
    if (binary.includes('--enable-nonfree')) {
      throw new Error(`${p} was built with --enable-nonfree and can't be redistributed. Use a GPL build.`);
    }
    return { name: path.basename(p), ...describeFfmpegBuild(binary) };
  });
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(GPL_TEXT, path.join(destDir, 'GPL-3.0.txt'));
  fs.writeFileSync(
    path.join(destDir, 'THIRD-PARTY.txt'),
    [
      'Notflix Server includes these programs, unmodified.',
      '',
      'FFmpeg (https://ffmpeg.org/), GNU General Public License version 3 or later. Full text: GPL-3.0.txt',
      ...builds.flatMap((b) => [
        `- ${b.name}, version ${b.version}`,
        `  Source code: ${b.source}`,
        ...(b.buildScripts ? [`  Build scripts and libraries: ${b.buildScripts}`] : []),
      ]),
      '',
      'Node.js, MIT License: https://github.com/nodejs/node/blob/main/LICENSE',
      'WebTorrent and the packages it needs: license files inside each folder of node_modules.',
      'QuickJS and the packages inside the program: PACKAGES.txt',
      '',
      'If a source code link stops working, open an issue at https://github.com/DaoeZ/notflix-server/issues',
      '',
    ].join('\n'),
    'utf8',
  );
}

/** Writes the licenses of the npm packages that esbuild put inside the program, and of QuickJS, which one of them carries. */
export function addPackageLicenses(metafile, root, destDir) {
  const dirs = new Set();
  for (const input of Object.values(metafile.outputs).flatMap((out) => Object.keys(out.inputs))) {
    const dir = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
    if (dir) dirs.add(dir);
  }
  const packages = [...dirs].sort().map((dir) => {
    const { name, version, license } = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
    const file = fs.readdirSync(path.join(root, dir)).find((f) => /^licen[cs]e/i.test(f));
    const text = file ? fs.readFileSync(path.join(root, dir, file), 'utf8').trim() : `License: ${license}`;
    return `${name} ${version}\n\n${text}`;
  });
  packages.push(`QuickJS\n\n${fs.readFileSync(path.join(LICENSES, 'QuickJS.txt'), 'utf8').trim()}`);
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, 'PACKAGES.txt'), packages.join(`\n\n${'='.repeat(70)}\n\n`) + '\n', 'utf8');
}
