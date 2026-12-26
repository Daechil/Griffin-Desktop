import { bell, HOP_SEC, spreadSecOf, type LyricsKind, type Target } from './target';

/**
 * How well a stretch of vocals fits the lyrics when they are moved by a number
 * of frames. The vocals stay where they are and the lyrics slide: a move of
 * [d] frames says the sound is d frames later than the lyrics.
 *
 * A move that cannot be judged has no score (null). It is never given a 0,
 * which would count as an answer.
 */

/** The vocal model's curve over one stretch of the song. */
export interface VocalWindow {
  /** Frames from the start of the song to the first one here. */
  startFrame: number;
  /** Per frame, how much of the sound is a voice, 0 to 1. */
  vocals: ArrayLike<number>;
  /** Per frame, how loud the whole sound is, in dBFS. */
  levelDb: ArrayLike<number>;
  /** Frames, counted here, where a second run of the model takes over. */
  seams: readonly number[];
}

/** A window made ready to compare. */
export interface Voice {
  startFrame: number;
  length: number;
  /** The curve stretched to its own range, 0 to 1. */
  level: Float64Array;
  /** How strongly the voice sets in. */
  onset: Float64Array;
  /** Whether there is singing with pauses in it: without, nothing can be matched. */
  hasVoice: boolean;
}

const QUIET_DB = -45;
const VOICE_PEAK = 0.3;
const VOICE_RANGE = 0.15;
const VOICED = 0.35;
const VOICED_SHARE_MIN = 0.08;
const VOICED_SHARE_MAX = 0.92;

/** The onset compares the 7 frames from here on with the 19 that end 4 frames back. */
const AFTER = 6;
const BEFORE_FAR = 22;
const BEFORE_NEAR = 4;

/** The value [q] of the way through [sorted], between two frames where it falls between them. */
function quantile(sorted: ArrayLike<number>, q: number): number {
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const a = sorted[low]!;
  return a + ((sorted[Math.min(low + 1, sorted.length - 1)] ?? a) - a) * (at - low);
}

const sumsOf = (values: ArrayLike<number>) => {
  const sums = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) sums[i + 1] = sums[i]! + values[i]!;
  return sums;
};

export function prepareVoice(window: VocalWindow, kind: LyricsKind): Voice {
  const n = window.vocals.length;
  const { startFrame } = window;
  if (!n) return { startFrame, length: 0, level: new Float64Array(0), onset: new Float64Array(0), hasVoice: false };
  // The model gives the voice's share of the sound, which is high in an echo dying away too.
  const heard = Float64Array.from({ length: n }, (_, f) => {
    const v = window.vocals[f]!;
    return window.levelDb[f]! >= QUIET_DB && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  });
  const smooth = heard.map((v, f) => {
    const a = heard[Math.max(0, f - 1)]!;
    const b = heard[Math.min(n - 1, f + 1)]!;
    return Math.max(Math.min(a, v), Math.min(Math.max(a, v), b));
  });

  const sorted = Float64Array.from(smooth).sort();
  const p20 = quantile(sorted, 0.2);
  const p90 = quantile(sorted, 0.9);
  const voiced = smooth.reduce((count, v) => count + (v > VOICED ? 1 : 0), 0) / n;
  // Decided before the curve is stretched, which would make a voice of any noise.
  const hasVoice = p90 >= VOICE_PEAK && p90 - p20 >= VOICE_RANGE && voiced >= VOICED_SHARE_MIN && voiced <= VOICED_SHARE_MAX;
  const range = p90 - p20;
  const level = range > 1e-9 ? smooth.map((v) => Math.min(1, Math.max(0, (v - p20) / range))) : new Float64Array(n);

  const sums = sumsOf(level);
  const mean = (from: number, to: number) => (sums[to + 1]! - sums[from]!) / (to - from + 1);
  const raw = new Float64Array(n);
  for (let f = BEFORE_FAR; f <= n - 1 - AFTER; f++) {
    // Where it would look across a seam it could take the step between two runs for a voice setting in.
    if (window.seams.some((s) => f >= s - AFTER && f <= s + BEFORE_FAR)) continue;
    raw[f] = Math.max(0, mean(f, f + AFTER) - mean(f - BEFORE_FAR, f - BEFORE_NEAR));
  }
  const shape = bell(spreadSecOf(kind));
  const total = shape.reduce((a, b) => a + b, 0);
  const reach = (shape.length - 1) / 2;
  const onset = raw.map((_, f) => {
    let sum = 0;
    for (let i = 0; i < shape.length; i++) sum += (raw[f + i - reach] ?? 0) * shape[i]!;
    return sum / total;
  });
  return { startFrame, length: n, level, onset, hasVoice };
}

/** One move's sums, kept apart so that several windows can be added up before anything is divided. */
export interface Parts {
  envTop: number;
  envLyrics: number;
  envVoice: number;
  onTop: number;
  onLyrics: number;
  onVoice: number;
}

/** What every move in a range adds up to: `parts[i]` is for a move of `from + i` frames. */
export interface Sweep {
  from: number;
  parts: (Parts | null)[];
}

const MIN_OVERLAP = 0.6;
const MIN_WEIGHT_SHARE = 0.25;
const MIN_WEIGHT_SEC = 10;
const MIN_VARIANCE = 1e-4;
const MIN_ONSET_VARIANCE = 1e-6;

/** How much of a score is where singing is, and not where it sets in. */
export const mixOf = (kind: LyricsKind) => (kind === 'lineStart' ? 0.3 : 0.6);

/** The score of a move, or null for one without: also when there is nothing to divide by. */
export function scoreOf(parts: Parts | null, kind: LyricsKind): number | null {
  if (!parts) return null;
  const env = parts.envLyrics * parts.envVoice;
  const on = parts.onLyrics * parts.onVoice;
  if (!(env > 1e-18) || !(on > 1e-18)) return null;
  const a = mixOf(kind);
  return a * (parts.envTop / Math.sqrt(env)) + (1 - a) * (parts.onTop / Math.sqrt(on));
}

/** Ranges from here on are worked out through a Fourier transform, all moves at once. */
const FFT_FROM_MOVES = 1000;

/** The sums of every move of [from] to [to] frames. */
export function sweep(target: Target, voice: Voice, from: number, to: number): Sweep {
  const moves = to - from + 1;
  const n = voice.length;
  if (moves < 1 || !n) return { from, parts: Array.from({ length: Math.max(0, moves) }, () => null) };
  // The lyrics under the window at the largest move come first; frames before 0 or after the end hold nothing.
  const first = voice.startFrame - to;
  const cut = (value: (f: number) => number) =>
    Float64Array.from({ length: n + moves - 1 }, (_, i) => (first + i >= 0 && first + i < target.frames ? value(first + i) : 0));
  const w = cut((f) => target.weight[f]!);
  const wl = cut((f) => target.weight[f]! * target.sung[f]!);
  const ol = cut((f) => target.starts[f]!);
  const sums = { w: sumsOf(w), wl: sumsOf(wl), ol: sumsOf(ol), ol2: sumsOf(ol.map((x) => x * x)) };
  const { level, onset } = voice;
  const slide = moves >= FFT_FROM_MOVES ? correlateFast : correlate;
  const [wlv, wv, wv2, olov] = slide([[wl, level], [w, level], [w, level.map((v) => v * v)], [ol, onset]], n, moves);
  const ovSum = onset.reduce((a, b) => a + b, 0);
  const onVoice = onset.reduce((a, b) => a + b * b, 0) - (ovSum * ovSum) / n;
  const enoughWeight = Math.max(MIN_WEIGHT_SHARE * n * HOP_SEC, MIN_WEIGHT_SEC);

  const parts = Array.from({ length: moves }, (_, i): Parts | null => {
    const k = moves - 1 - i; // where this move's lyrics start in the cut
    const start = first + k;
    const overlap = Math.min(start + n, target.frames) - Math.max(start, 0);
    if (overlap < MIN_OVERLAP * n) return null;
    const over = (s: Float64Array) => s[k + n]! - s[k]!;
    const W = over(sums.w);
    if (W * HOP_SEC < enoughWeight) return null;
    const L = over(sums.wl); // [sung] is 0 or 1, so this is the sum of its squares too
    const O = over(sums.ol);
    const envLyrics = L - (L * L) / W;
    const envVoice = wv2![k]! - (wv![k]! * wv![k]!) / W;
    const onLyrics = over(sums.ol2) - (O * O) / n;
    if (envLyrics / W < MIN_VARIANCE || envVoice / W < MIN_VARIANCE || onLyrics / n < MIN_VARIANCE || onVoice / n < MIN_ONSET_VARIANCE) return null;
    return { envTop: wlv![k]! - (L * wv![k]!) / W, envLyrics, envVoice, onTop: olov![k]! - (O * ovSum) / n, onLyrics, onVoice };
  });
  return { from, parts };
}

type Pair = readonly [lyrics: Float64Array, voice: Float64Array];

/** For each pair, the sum of products at every place [voice] fits along [lyrics]. */
export function correlate(pairs: readonly Pair[], n: number, places: number): Float64Array[] {
  return pairs.map(([lyrics, voice]) =>
    Float64Array.from({ length: places }, (_, k) => {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += lyrics[k + i]! * voice[i]!;
      return sum;
    }),
  );
}

/** [correlate] through a Fourier transform. */
export function correlateFast(pairs: readonly Pair[], _n: number, places: number): Float64Array[] {
  let size = 1;
  while (size < pairs[0]![0].length) size *= 2;
  const transformed = (x: Float64Array) => {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    re.set(x);
    fft(re, im);
    return { re, im };
  };
  return pairs.map(([lyrics, voice]) => {
    const a = transformed(lyrics);
    const b = transformed(voice);
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    // a · conj(b), conjugated once more: a forward transform of that is the inverse one, and what comes out is real.
    for (let i = 0; i < size; i++) {
      re[i] = a.re[i]! * b.re[i]! + a.im[i]! * b.im[i]!;
      im[i] = a.re[i]! * b.im[i]! - a.im[i]! * b.re[i]!;
    }
    fft(re, im);
    return re.slice(0, places).map((x) => x / size);
  });
}

/** In place, forward; the length is a power of two. */
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let half = 1; half < n; half *= 2) {
    for (let k = 0; k < half; k++) {
      const c = Math.cos((-Math.PI * k) / half);
      const s = Math.sin((-Math.PI * k) / half);
      for (let i = k; i < n; i += 2 * half) {
        const j = i + half;
        const x = re[j]! * c - im[j]! * s;
        const y = re[j]! * s + im[j]! * c;
        re[j] = re[i]! - x;
        im[j] = im[i]! - y;
        re[i]! += x;
        im[i]! += y;
      }
    }
  }
}

/** Where between frames the top at index [at] lies, -0.5 to 0.5, by a parabola through it and its neighbours. */
export function refined(scores: readonly (number | null)[], at: number): number {
  const a = scores[at - 1] ?? null;
  const b = scores[at] ?? null;
  const c = scores[at + 1] ?? null;
  if (a === null || b === null || c === null) return 0;
  const bend = a - 2 * b + c;
  return bend > -1e-9 ? 0 : Math.min(0.5, Math.max(-0.5, (0.5 * (a - c)) / bend));
}
