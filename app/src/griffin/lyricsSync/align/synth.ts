import { line, type LyricLine } from '@/lyrics/model';
import type { VocalWindow } from './score';
import { windowSecOf } from './spans';
import { HOP_SEC, type LyricsKind } from './target';

/**
 * Made-up songs for the tests: when somebody sings, what the vocal model would
 * hear of it, and the lyrics of it in each form. The words are placeholders.
 */

/** mulberry32: the same numbers on every machine. */
export function random(seed: number) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** One sung line: its words as [start, end] in seconds. */
export type Sung = [number, number][];

interface SongShape {
  seed: number;
  from?: number;
  to: number;
  /** Seconds a word lasts, at least and at most. */
  word?: [number, number];
  words?: [number, number];
  /** Seconds between two lines. */
  pause?: [number, number];
  /** Stretches nobody sings in. */
  breaks?: [number, number][];
}

export function sing({ seed, from = 12, to, word = [0.18, 0.55], words = [4, 8], pause = [0.25, 1.9], breaks = [] }: SongShape): Sung[] {
  const next = random(seed);
  const between = ([a, b]: [number, number]) => a + (b - a) * next();
  const song: Sung[] = [];
  let t = from;
  for (;;) {
    const sung: Sung = [];
    for (let i = Math.round(between(words)); i > 0; i--) {
      const end = t + between(word);
      sung.push([t, end]);
      t = end + 0.03 + 0.09 * next();
    }
    const scene = breaks.find(([a, b]) => t > a && sung[0]![0] < b);
    if (scene) {
      t = scene[1];
      continue;
    }
    if (t > to) return song;
    song.push(sung);
    t += between(pause);
  }
}

export interface Curve {
  vocals: number[];
  levelDb: number[];
}

/** What is heard, [lateSec] after it is written. */
export function curveOf(song: readonly Sung[], durationSec: number, lateSec: number, seed: number): Curve {
  const next = random(seed);
  const frames = Math.ceil(durationSec / HOP_SEC);
  const vocals = Array.from({ length: frames }, () => 0.02 + 0.12 * next());
  for (const sung of song) {
    for (const [from, to] of sung) {
      const loud = 0.6 + 0.35 * next();
      const [a, b] = [(from + lateSec) / HOP_SEC, (to + lateSec) / HOP_SEC];
      for (let f = Math.max(0, Math.ceil(a)); f < Math.min(frames, b); f++) {
        vocals[f] = Math.max(vocals[f]!, loud * Math.min(1, (f - a + 1) / 3) - 0.1 * next());
      }
    }
  }
  return { vocals, levelDb: vocals.map(() => -20) };
}

/** The lyrics of a song. Lines set by hand waver by [waverSec]. */
export function lyricsOf(song: readonly Sung[], kind: LyricsKind, { shiftSec = 0, waverSec = 0, seed = 1 } = {}): LyricLine[] {
  const next = random(seed);
  const ms = (sec: number) => Math.max(0, Math.round((sec + shiftSec) * 1000));
  return song.map((sung) => {
    const start = sung[0]![0] + waverSec * (next() + next() - 1);
    const end = sung.at(-1)![1];
    // About as many syllables as the line is long: what guessing its length goes by.
    const text = '가'.repeat(Math.max(1, Math.round((end - start) / 0.28)));
    if (kind === 'lineStart') return line(ms(start), text);
    if (kind === 'lineEnd') return line(ms(start), text, { sungUntilMs: ms(end) });
    return line(ms(sung[0]![0]), text, { words: sung.map(([a, b]) => ({ startMs: ms(a), endMs: ms(b), text: '가', syllables: [] })) });
  });
}

/** The window of [curve] around a moment, joined in its middle as two runs of the model are. */
export function windowOf(curve: Curve, durationSec: number, centerSec: number): VocalWindow {
  const windowSec = windowSecOf(durationSec);
  const startFrame = Math.max(0, Math.round((centerSec - windowSec / 2) / HOP_SEC));
  const end = Math.min(curve.vocals.length, startFrame + Math.floor(windowSec / HOP_SEC));
  return { startFrame, vocals: curve.vocals.slice(startFrame, end), levelDb: curve.levelDb.slice(startFrame, end), seams: [(end - startFrame) >> 1] };
}
