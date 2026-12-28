import { readFile } from 'node:fs/promises';

// FFmpeg writes complete segments atomically. EXTINF durations vary, especially
// for remuxed streams, so a segment number is not a timestamp.
export function segmentAt(playlist, relativeTime) {
  if (!Number.isFinite(relativeTime) || relativeTime < 0) return null;
  let start = 0;
  let duration = 0;
  for (const line of playlist.split(/\r?\n/)) {
    if (line.startsWith('#EXTINF:')) {
      duration = Number(line.slice(8).split(',')[0]);
    } else if (line && !line.startsWith('#')) {
      if (!/^seg_\d+\.ts$/.test(line) || !(duration > 0) || !Number.isFinite(duration)) return null;
      if (relativeTime < start + duration) return { file: line, offset: relativeTime - start };
      start += duration;
      duration = 0;
    }
  }
  return null;
}

export async function previewSegment(manager, id, second) {
  if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) return null;
  const session = manager.getActiveSessions().find(s => s.id === id);
  if (!session || second < session.startTime) return null;
  try {
    const playlist = await readFile(manager.getSessionFilePath(id, 'index.m3u8'), 'utf8');
    const match = segmentAt(playlist, second - session.startTime);
    if (!match) return null;
    const path = manager.getSessionFilePath(id, match.file);
    return path ? { path, offset: match.offset } : null;
  } catch { return null; }
}
