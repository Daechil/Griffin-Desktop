import { PER_SEC, WINDOW_SEC } from './envelope';

/**
 * How much later the lossless sound of a song starts than YouTube's, from the
 * loudness curves of both beginnings (envelope.ts).
 *
 * The sign, here, in deltaGolden.fixture.json and on Android alike:
 * δ(YouTube → lossless) is positive when the same sound comes LATER in the
 * lossless one. What YouTube plays at p is at p + δ there.
 *
 * A wrong answer moves words that were right, so all eight tests below have to
 * agree on one; otherwise the difference is not known. Pure arithmetic: Android
 * keeps the same rules.
 */

const MIN_HEAD_SEC = 10;
const MAX_MOVE_SEC = 6;
const MIN_OVERLAP_SEC = 8;
const QUIET_DB = -45;
const MIN_SWING = 0.3;
const MIN_LIKENESS = 0.8;
/** Asked of the whole where only one half can be checked. */
const MIN_LIKENESS_ON_ONE_HALF = 0.85;
const MIN_LEAD = 0.1;
const RIVAL_FROM_SEC = 0.3;
/** Where both are louder than this the halves are taken from. */
const AUDIBLE_DB = -50;
const HALF_REACH_SEC = 0.5;
const HALVES_WITHIN_SEC = 0.02;
/** A likeness over less than this would be nothing over nothing. */
const MIN_DENOMINATOR = 1e-9;

/** The first of the eight tests, in their order, that was failed. The second only bounds the search. */
export type Unknown =
  /** 1: under 10 s of either sound. */
  | 'short'
  /** 3: next to silence. */
  | 'quiet'
  /** 4: a sound that hardly changes, or a click in one that does not. */
  | 'flat'
  /** 5: not the same sound. */
  | 'unlike'
  /** 6: another place fits nearly as well, as on every beat of a loop. */
  | 'rival'
  /** 7: best where the search ends; the answer may lie beyond. */
  | 'edge'
  /** 8: too little of it is audible to be halved. */
  | 'faint'
  /** 8: the halves disagree or cannot be checked: another edit, or another speed. */
  | 'halves';

export interface Comparison {
  /** δ(YouTube → lossless) in ms, in steps of 10. Null when it is not known. */
  ms: number | null;
  /** Why it is not; null when it is. */
  unknown: Unknown | null;
  /** Of the move that fits best, believed or not: its size and how alike the two are there, -1 to 1. */
  bestMs: number | null;
  likeness: number | null;
  /** The likeness of the best other peak. */
  rival: number | null;
  /** Where each half fits best by itself. Null for one that says nothing, or was not asked. */
  halvesMs: [number | null, number | null];
}

type Curve = ArrayLike<number>;
/** Points [from, to) of YouTube's curve. */
type Stretch = readonly [from: number, to: number];

const points = (sec: number) => Math.round(sec * PER_SEC);
const levelOf = (db: number) => 10 ** (db / 20);
const msOf = (move: number) => (move * 1000) / PER_SEC + 0; // + 0: never -0

/** The points of YouTube's curve that have a partner once the lossless one is taken [move] points later. */
const overlapAt = (youtube: Curve, lossless: Curve, move: number): Stretch => [Math.max(0, -move), Math.min(youtube.length, lossless.length - move)];

/** Pearson's correlation of [from, to) with the same stretch [move] points later. Null where there is nothing to correlate. */
function likenessAt(youtube: Curve, lossless: Curve, move: number, [from, to]: Stretch): number | null {
  const n = to - from;
  if (n <= 0) return null;
  let [a, b, aa, bb, ab] = [0, 0, 0, 0, 0];
  for (let i = from; i < to; i++) {
    const y = youtube[i]!;
    const l = lossless[i + move]!;
    a += y;
    b += l;
    aa += y * y;
    bb += l * l;
    ab += y * l;
  }
  const denominator = Math.sqrt(Math.max(0, aa - (a * a) / n) * Math.max(0, bb - (b * b) / n));
  return denominator <= MIN_DENOMINATOR ? null : (ab - (a * b) / n) / denominator;
}

/** The index of the highest, the first of equals; -1 without one. */
function highest(values: readonly (number | null)[]): number {
  let top = -1;
  values.forEach((v, i) => {
    if (v !== null && (top < 0 || v > values[top]!)) top = i;
  });
  return top;
}

const part = (curve: Curve, from: number, to: number) => Array.prototype.slice.call(curve, from, to) as number[];
const mean = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** How far apart the loud and the quiet tenth are, over the mean. Only asked of what is not silent. */
function swing(values: readonly number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const at = (q: number) => {
    const place = (sorted.length - 1) * q;
    const low = Math.floor(place);
    const value = sorted[low]!;
    return value + (sorted[Math.min(low + 1, sorted.length - 1)]! - value) * (place - low);
  };
  return (at(0.9) - at(0.1)) / mean(values);
}

/** Why a stretch says nothing about where it fits. Loudness comes first: in silence the swing would be 0 over 0. */
function dullness(youtube: Curve, lossless: Curve, move: number, [from, to]: Stretch): 'quiet' | 'flat' | null {
  const both = [part(youtube, from, to), part(lossless, from + move, to + move)];
  if (both.some((v) => !(mean(v) >= levelOf(QUIET_DB)))) return 'quiet';
  return both.some((v) => swing(v) < MIN_SWING) ? 'flat' : null;
}

/** The best of the peaks that are not the one at [top]: past the first dip to each side of it, and 0.3 s away. A curve still rising where the search ends is one. */
function rivalOf(likeness: readonly (number | null)[], top: number): number | null {
  const dip = (step: 1 | -1) => {
    let i = top;
    while ((likeness[i + step] ?? null) !== null && likeness[i + step]! <= likeness[i]!) i += step;
    return i;
  };
  const [left, right] = [dip(-1), dip(1)];
  const at = (i: number) => likeness[i] ?? -Infinity;
  let rival: number | null = null;
  likeness.forEach((v, i) => {
    if (v === null || (i >= left && i <= right) || Math.abs(i - top) < points(RIVAL_FROM_SEC)) return;
    if (v >= at(i - 1) && v >= at(i + 1) && (rival === null || v > rival)) rival = v;
  });
  return rival;
}

/** From the first to the last moment both are audible. */
function audible(youtube: Curve, lossless: Curve, move: number, [from, to]: Stretch): Stretch {
  const heard = (i: number) => youtube[i]! > levelOf(AUDIBLE_DB) && lossless[i + move]! > levelOf(AUDIBLE_DB);
  let [first, end] = [from, to];
  while (first < end && !heard(first)) first++;
  while (end > first && !heard(end - 1)) end--;
  return [first, end];
}

/** The move within 0.5 s of [near] that fits a half best. Null when the half says nothing. */
function moveOfHalf(youtube: Curve, lossless: Curve, near: number, half: Stretch): number | null {
  if (dullness(youtube, lossless, near, half)) return null;
  const reach = points(HALF_REACH_SEC);
  const top = highest(
    Array.from({ length: 2 * reach + 1 }, (_, i) => {
      const move = near - reach + i;
      const [from, to] = overlapAt(youtube, lossless, move);
      return likenessAt(youtube, lossless, move, [Math.max(from, half[0]), Math.min(to, half[1])]);
    }),
  );
  return top < 0 ? null : near - reach + top;
}

/** Lays the beginnings of the two sounds over each other. */
export function compareHeads(youtube: Curve, lossless: Curve): Comparison {
  const found: Comparison = { ms: null, unknown: null, bestMs: null, likeness: null, rival: null, halvesMs: [null, null] };
  // The last window reaches past its point: a sound is that much longer than its curve.
  const shorter = Math.min(youtube.length, lossless.length) + points(WINDOW_SEC) - 1;
  if (shorter < points(MIN_HEAD_SEC)) return { ...found, unknown: 'short' };

  const reach = Math.min(points(MAX_MOVE_SEC), shorter - points(MIN_OVERLAP_SEC));
  const likeness = Array.from({ length: 2 * reach + 1 }, (_, i) => likenessAt(youtube, lossless, i - reach, overlapAt(youtube, lossless, i - reach)));
  const top = highest(likeness);
  const move = top < 0 ? 0 : top - reach;
  const overlap = overlapAt(youtube, lossless, move);
  if (top >= 0) {
    found.bestMs = msOf(move);
    found.likeness = likeness[top]!;
    found.rival = rivalOf(likeness, top);
  }

  const dull = dullness(youtube, lossless, move, overlap);
  if (dull) return { ...found, unknown: dull };
  if (found.likeness === null || found.likeness < MIN_LIKENESS) return { ...found, unknown: 'unlike' };
  if (found.rival !== null && found.likeness - found.rival < MIN_LEAD) return { ...found, unknown: 'rival' };
  if (top === 0 || top === likeness.length - 1) return { ...found, unknown: 'edge' };

  const [from, to] = audible(youtube, lossless, move, overlap);
  if (to - from < points(MIN_OVERLAP_SEC)) return { ...found, unknown: 'faint' };
  const middle = from + Math.floor((to - from) / 2);
  const first = moveOfHalf(youtube, lossless, move, [from, middle]);
  const second = moveOfHalf(youtube, lossless, move, [middle, to]);
  found.halvesMs = [first === null ? null : msOf(first), second === null ? null : msOf(second)];
  const near = (a: number, b: number) => Math.abs(a - b) <= points(HALVES_WITHIN_SEC);
  const only = first ?? second;
  const agree =
    first !== null && second !== null ? near(first, second) : only !== null && near(only, move) && found.likeness >= MIN_LIKENESS_ON_ONE_HALF;
  return agree ? { ...found, ms: msOf(move) } : { ...found, unknown: 'halves' };
}
