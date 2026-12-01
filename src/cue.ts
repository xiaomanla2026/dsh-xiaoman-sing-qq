/**
 * Album images (整轨 FLAC + CUE): when a local library match is a whole-disc
 * FLAC with a matching .cue next to it, cut the wanted track out instead of
 * learning the whole disc as one song. Results are cached under the plugin's
 * data dir so a second ask is instant.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

export interface CueTrack {
  title: string;
  /** seconds from the start of the disc */
  start: number;
}

export interface CutResult {
  path: string;
  title: string;
}

function readText(file: string): string {
  try {
    const buf = readFileSync(file);
    let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    // cue sheets downloaded from Chinese trackers are usually GBK
    if (text.includes('\uFFFD')) text = new TextDecoder('gbk').decode(buf);
    return text;
  } catch {
    return '';
  }
}

/** Parse TRACK / TITLE / INDEX 01 lines into a track list (empty = not a usable cue). */
export function readCue(file: string): CueTrack[] {
  const text = readText(file);
  if (!text) return [];
  const tracks: CueTrack[] = [];
  let title = '';
  let start = -1;
  let inTrack = false;
  const push = () => {
    if (inTrack && title && start >= 0) tracks.push({ title, start });
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*TRACK\s+\d+\s+AUDIO/i.test(line)) {
      push();
      inTrack = true;
      title = '';
      start = -1;
      continue;
    }
    if (!inTrack) continue;
    if (!title) {
      const t = /^\s*TITLE\s+"?(.+?)"?\s*$/.exec(line);
      if (t) title = t[1].trim();
    }
    if (start < 0) {
      const i = /^\s*INDEX\s+01\s+(\d+):(\d+):(\d+)/.exec(line);
      if (i) start = Number(i[1]) * 60 + Number(i[2]) + Number(i[3]) / 75;
    }
  }
  push();
  return tracks;
}

function norm(s: string): string {
  return s
    .replace(/[\s\-_.,:;!?（）()【】[\]《》"'“”‘’·、，。！？]/g, '')
    .toLowerCase();
}

/** Strip the "UTF8" / hash suffixes some rips add, so disc.flac and discUTF8-1a2b3c.cue compare equal. */
function core(s: string): string {
  return norm(
    s
      .replace(/utf-?8[-_ ]?[0-9a-f]{6,}/gi, '')
      .replace(/[-_]?[0-9a-f]{10,}$/gi, '')
      .replace(/utf-?8/gi, ''),
  );
}

/** The .cue that belongs to this FLAC (same disc name), or null. */
export function cueFor(file: string): string | null {
  const dir = dirname(file);
  const stem = core(basename(file, extname(file)));
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.cue')) continue;
    if (core(basename(n, '.cue')) === stem) return join(dir, n);
  }
  return null;
}

function pickTrack(tracks: CueTrack[], want: string): number {
  const q = norm(want);
  if (!q) return -1;
  for (let i = 0; i < tracks.length; i++) {
    const t = norm(tracks[i].title);
    if (t === q) return i;
  }
  for (let i = 0; i < tracks.length; i++) {
    const t = norm(tracks[i].title);
    if (t.includes(q) || (t.length >= 2 && q.includes(t))) return i;
  }
  return -1;
}

/**
 * If `file` is a whole-disc FLAC with a matching cue, cut `want` out of it and
 * return the cut file. Returns null when the file is an ordinary single track,
 * the cue is missing, or the wanted title is not on the disc.
 */
export function splitFromCue(file: string, want: string, ffmpeg: string, cacheDir: string): CutResult | null {
  if (extname(file).toLowerCase() !== '.flac') return null;
  const cue = cueFor(file);
  if (!cue) return null;
  const tracks = readCue(cue);
  if (tracks.length < 2) return null;
  const hit = pickTrack(tracks, want);
  if (hit < 0) return null;
  const start = tracks[hit].start;
  const next = hit + 1 < tracks.length ? tracks[hit + 1].start : 0;
  const duration = next > start ? next - start - 0.05 : 0;
  mkdirSync(cacheDir, { recursive: true });
  const name = basename(file, '.flac') + '__' + tracks[hit].title.replace(/[\\/:*?"<>|]/g, '_') + '.flac';
  const out = join(cacheDir, name);
  try {
    if (existsSync(out) && statSync(out).size > 100_000) return { path: out, title: tracks[hit].title };
  } catch {
    /* fall through and re-cut */
  }
  const args = ['-y', '-ss', String(start)];
  if (duration > 0) args.push('-t', String(duration));
  args.push('-i', file, '-c:a', 'flac', '-map_metadata', '-1', out);
  const r = spawnSync(ffmpeg || 'ffmpeg', args, { windowsHide: true, timeout: 180_000 });
  if (r.status !== 0 || !existsSync(out)) {
    try {
      rmSync(out, { force: true });
    } catch {
      /* ignore */
    }
    return null;
  }
  return { path: out, title: tracks[hit].title };
}
