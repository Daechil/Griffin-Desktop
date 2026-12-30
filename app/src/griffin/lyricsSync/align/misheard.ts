import type { LyricLine } from '@/lyrics/model';
import type { VocalWindow } from './score';
import { lyricsOf, random, sing, windowOf, type Curve, type Sung } from './synth';
import { HOP_SEC, type LyricsKind } from './target';
import { WHOLE_BIAS_SEC } from './whole';

/**
 * Made-up songs that mislead: in each the lyrics are right as they are, and what
 * else is heard speaks for moving them. Method 3 did, by 0.44 to 3.09 s; only
 * breathBefore, 0.21 s off, it took for right already.
 */

export const MISHEARD_SEC = 400;
type Spans = readonly (readonly [number, number])[];
export interface Misheard {
  lines: LyricLine[];
  curve: Curve;
  vocalsAt: (centerSec: number) => Promise<VocalWindow>;
}

function quietSong(seed: number, levelDb = -20): Curve {
  const next = random(seed);
  const frames = Math.ceil(MISHEARD_SEC / HOP_SEC);
  return { vocals: Array.from({ length: frames }, () => 0.02 + 0.08 * next()), levelDb: new Array<number>(frames).fill(levelDb) };
}

/** Lays [spans] over it, [lateSec] after they are written. One with a level of its own replaces what was there; others only add to it. */
function lay({ vocals, levelDb }: Curve, spans: Spans, lateSec: number, voice: { share: number; levelDb?: number; riseSec?: number }) {
  const rise = Math.max(1, (voice.riseSec ?? 0.05) / HOP_SEC);
  for (const [from, to] of spans) {
    const [a, b] = [(from + lateSec) / HOP_SEC, (to + lateSec) / HOP_SEC];
    for (let f = Math.max(0, Math.ceil(a)); f < Math.min(vocals.length, b); f++) {
      const share = voice.share * Math.min(1, (f - a + 1) / rise);
      if (voice.levelDb === undefined && share < vocals[f]!) continue;
      vocals[f] = share;
      if (voice.levelDb !== undefined) levelDb[f] = voice.levelDb;
    }
  }
}

const made = (kind: LyricsKind, song: readonly Sung[], curve: Curve): Misheard => ({ lines: lyricsOf(song, kind), curve, vocalsAt: async (at) => windowOf(curve, MISHEARD_SEC, at) });
const wholeLine = (sung: Sung): [number, number] => [sung[0]![0], sung.at(-1)![1]];
/** The method hears every voice this late, so a voice that is right is laid that much later. */
const { word: WORD_LATE, lineEnd: LINE_LATE } = WHOLE_BIAS_SEC;

/** The voice is all but drowned by other singing; every third line comes again, clearly, [echoSec] late. */
function drowned(seed: number, kind: LyricsKind, echoSec: number, otherShare: number): Misheard {
  const song = sing({ seed, from: 10, to: MISHEARD_SEC - 15 });
  const curve = quietSong(seed + 1);
  const late = WHOLE_BIAS_SEC[kind];
  lay(curve, song.flat(), late, { share: 0.11 });
  lay(curve, sing({ seed: seed + 5000, from: 6, to: MISHEARD_SEC - 10 }).flat(), late, { share: otherShare });
  lay(curve, song.filter((_, i) => i % 3 === 0).flat(), late + echoSec, { share: 0.9 });
  return made(kind, song, curve);
}

export const MISHEARD = {
  drownedVoice: (seed: number, kind: LyricsKind = 'word') => drowned(seed, kind, 0.8, 0.55),
  /** The same, 3 s late and with a little more to go by. */
  farEcho: (seed: number, kind: LyricsKind = 'word') => drowned(seed, kind, 3, 0.45),

  /** Short words that come again 0.42 s later, a little louder. */
  nearEcho(seed: number) {
    const song = sing({ seed, from: 10, to: MISHEARD_SEC - 15, word: [0.14, 0.24], words: [1, 2], pause: [1.4, 3.2] }).map((l): Sung => [l[0]!]);
    const curve = quietSong(seed + 1);
    lay(curve, song.flat(), WORD_LATE, { share: 0.38 });
    lay(curve, song.flat(), WORD_LATE + 0.42, { share: 0.9 });
    return made('word', song, curve);
  },

  /** A faint breath 0.16 s ahead of every line, whose voice then swells: 0.21 s later fits best, but hardly better than not moving. */
  breathBefore(seed: number) {
    const song = sing({ seed, from: 10, to: MISHEARD_SEC - 15, pause: [1.6, 3.4] });
    const curve = quietSong(seed + 1);
    lay(curve, song.map(wholeLine), LINE_LATE, { share: 0.75, riseSec: 0.6 });
    lay(curve, song.map(([first]) => [first![0], first![0] + 0.22] as const), LINE_LATE - 0.16, { share: 0.18 });
    return made('lineEnd', song, curve);
  },

  /** The middle half is another cut's, 0.9 s late, and holds most of the lines. */
  otherMiddle(seed: number) {
    const inMiddle = (l: Sung) => l[0]![0] > MISHEARD_SEC / 4 && l[0]![0] < (3 * MISHEARD_SEC) / 4;
    const song = sing({ seed, from: 8, to: MISHEARD_SEC - 12, pause: [0.6, 2] }).filter((l, i) => inMiddle(l) || i % 2 === 0);
    const curve = quietSong(seed + 1);
    lay(curve, song.filter((l) => !inMiddle(l)).flat(), LINE_LATE, { share: 0.85 });
    lay(curve, song.filter(inMiddle).flat(), LINE_LATE + 0.9, { share: 0.85 });
    return made('lineEnd', song, curve);
  },

  /** An instrument stabs 0.6 s ahead of every line, whose voice then swells slowly. */
  earlyStabs(seed: number) {
    const song = sing({ seed, from: 10, to: MISHEARD_SEC - 15, pause: [1.6, 3.4] });
    const curve = quietSong(seed + 1);
    lay(curve, song.map(wholeLine), LINE_LATE, { share: 0.75, riseSec: 1.6 });
    lay(curve, song.map(([first]) => [first![0], first![0] + 0.22] as const), LINE_LATE - 0.6, { share: 0.95 });
    return made('lineEnd', song, curve);
  },

  /** A riff 22 dB louder than the voice, 1.5 s after each line begins, which the model takes for half a voice. */
  loudRiff(seed: number) {
    const song = sing({ seed, from: 10, to: MISHEARD_SEC - 15, pause: [1.2, 3] });
    const curve = quietSong(seed + 1, -34);
    lay(curve, song.map(wholeLine), LINE_LATE, { share: 0.9, levelDb: -30 });
    lay(curve, song.map(([first, ...rest]) => [first![0], Math.max(first![0] + 0.8, rest.at(-1)?.[1] ?? 0)] as const), LINE_LATE + 1.5, { share: 0.5, levelDb: -8 });
    return made('lineEnd', song, curve);
  },
};
