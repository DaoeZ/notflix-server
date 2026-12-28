# Third-party software

Notflix Server runs these programs, which are included in the downloads unmodified.

## FFmpeg (ffmpeg and ffprobe)

FFmpeg is licensed under the GNU General Public License, version 3 or later, in the builds used here. The full text is in [GPL-3.0.txt](GPL-3.0.txt). FFmpeg is a project of the [FFmpeg developers](https://ffmpeg.org/), who don't endorse Notflix.

Each download has a `licenses` folder with the exact FFmpeg version inside it and the links to its source code. (On Mac: `Notflix Server.app/Contents/Resources/licenses`.)

| Files | Build | Source code |
| --- | --- | --- |
| Windows, Linux 64-bit, Linux ARM64 | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), `N-131011-gd65878e7c9-20261228` | [FFmpeg at commit d65878e7c9](https://github.com/FFmpeg/FFmpeg/commit/d65878e7c9) and the [build scripts](https://github.com/BtbN/FFmpeg-Builds), which list every library and its source |
| Mac, Apple chip and Intel | [Martin Riedl's builds](https://ffmpeg.martin-riedl.de/), `9.1` | [ffmpeg-9.1.tar.xz](https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz) and the [build scripts](https://git.martin-riedl.de/ffmpeg/build-script) |

Version 1.2.0 for Mac with an Intel processor used `6.1.1-tessus` from [evermeet.cx](https://evermeet.cx/ffmpeg/). Its source code is [ffmpeg-6.1.1.tar.xz](https://ffmpeg.org/releases/ffmpeg-6.1.1.tar.xz). The other 1.2.0 files, and the 1.2.1 files for Windows and Linux, used [FFmpeg at commit 65a7c554fe](https://github.com/FFmpeg/FFmpeg/commit/65a7c554fe). The 1.2.2 files for Windows and Linux used [FFmpeg at commit 4bb3912254](https://github.com/FFmpeg/FFmpeg/commit/4bb3912254).

If you can't get the source code from one of these links, open an issue here and we will help you get it.

## Node.js

[Node.js](https://github.com/nodejs/node) is under the MIT license. Its [LICENSE file](https://github.com/nodejs/node/blob/main/LICENSE) also covers the libraries inside it.

## WebTorrent and other packages

[WebTorrent](https://github.com/webtorrent/webtorrent) is under the MIT license. It and the packages it needs are in the `node_modules` folder of each download, with their own license files.

## QuickJS and the packages inside the program

Since version 1.2.4, plugins run inside [QuickJS](https://bellard.org/quickjs/), under the MIT license. Its license, and those of the packages built into the program, are in `PACKAGES.txt`, in the `licenses` folder of each download.
