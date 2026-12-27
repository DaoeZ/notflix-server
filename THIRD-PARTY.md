# Third-party software

Notflix Server runs these programs, which are included in the downloads unmodified.

## FFmpeg (ffmpeg and ffprobe)

FFmpeg is licensed under the GNU General Public License, version 3 or later, in the builds used here. The full text is in [GPL-3.0.txt](GPL-3.0.txt). FFmpeg is a project of the [FFmpeg developers](https://ffmpeg.org/), who don't endorse Notflix.

| Files | Build | Source code |
| --- | --- | --- |
| Windows, Linux 64-bit, Linux ARM64 | [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), `N-130956-g65a7c554fe-20261226` | [FFmpeg at commit 65a7c554fe](https://github.com/FFmpeg/FFmpeg/commit/65a7c554fe) and the [build scripts](https://github.com/BtbN/FFmpeg-Builds), which list every library and its source |
| Mac, Intel | [evermeet.cx](https://evermeet.cx/ffmpeg/), `6.1.1-tessus`, taken from [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1) | [ffmpeg-6.1.1.tar.xz](https://ffmpeg.org/releases/ffmpeg-6.1.1.tar.xz) |

If you can't get the source code from one of these links, open an issue here and we will help you get it.

## Node.js

[Node.js](https://github.com/nodejs/node) is under the MIT license. Its [LICENSE file](https://github.com/nodejs/node/blob/main/LICENSE) also covers the libraries inside it.

## WebTorrent and other packages

[WebTorrent](https://github.com/webtorrent/webtorrent) is under the MIT license. It and the packages it needs are in the `node_modules` folder of each download, with their own license files.
