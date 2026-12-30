import type { LyricLine } from '@/lyrics/model';
import type { Flaw, SongResult, WindowReading } from './decide';
import type { VocalWindow } from './score';
import { MIN_LINES, MIN_SONG_SEC, windowSecOf } from './spans';
import { bell, buildTarget, frameOf, guessedEndSec, HOP_SEC, spreadSecOf, writtenLines, type LyricsKind } from './target';

/**
 * How far a song's sound is behind its lyrics, from the whole song at once.
 *
 * One stretch of 43 s seldom holds enough pauses to be sure of. All of them put
 * together do, down to the breaths between two words, and a chorus that comes
 * again can be told from the one meant. The lyrics slide up to 30 s either way
 * although only what is within 6 s is an answer: words that fit better
 * further off are another cut's, and are left alone.
 */

const NEAR_SEC = 6;
/** How far off a better place is looked for. */
const RIVAL_WITHIN_SEC = 30;
/** Closer than this to the best, another peak is the same answer. */
const RIVAL_FROM_SEC = 0.6;
const TOP_WITHIN_SEC = 1;

/** The best has to be this far above every other place. Loosened by a fifth, this and the two below still let no other song's lyrics pass. */
const MIN_LEAD = 0.1;
/** Each half of the song by itself has to stand out this much at the song's answer, and to find it this near. */
const MIN_HALF_PROMINENCE = 2.5;
const HALVES_WITHIN_SEC = 0.15;
const MIN_HEARD = 0.75;

/**
 * Better no answer than a wrong one: what passes the tests above has to pass these too, each made for a way in which
 * songs were moved wrongly. Moving asks for more than leaving the lyrics where they are.
 */
const MOVES_FROM_MS = 150;
const MIN_MOVE_SCORE: Record<LyricsKind, number> = { word: 0.25, lineEnd: 0.2, lineStart: 0.2 };
const BIG_MOVE_FROM_MS = 1000;
const MIN_BIG_MOVE_SCORE = 0.25;
/** Another peak from here to RIVAL_FROM_SEC off is a rival too, if it is less than this behind. */
const NEAR_RIVAL_FROM_SEC = 0.2;
const MIN_NEAR_LEAD = 0.05;
const MIN_GAIN = 0.05;
/** Of the song's thirds that hold this much singing, one may choose another answer. */
const THIRDS = 3;
const MIN_SUNG_SEC = 10;
const MAY_DIFFER = 1;
/** The starts alone and the singing alone may be this far apart, both looked for within TOP_WITHIN_SEC of the answer. */
const SIGNALS_WITHIN_SEC = 0.4;
/** With what is louder or softer than usual brought this much nearer to that, the answer has to stay within HALVES_WITHIN_SEC. */
const KEPT_LOUDNESS = 0.5;

/**
 * How late this method hears a voice set in on this platform: the median over the
 * tuning songs that were right already, to 10 ms.
 */
export const WHOLE_BIAS_SEC: Record<LyricsKind, number> = { word: 0.12, lineEnd: 0.14, lineStart: 0.15 };

/** Nobody notices words this little early or late; late ones grate sooner. */
const isAlreadyRight = (offsetSec: number) => offsetSec < 0.25 && offsetSec > -0.15;

export interface WholeRequest {
  lines: readonly LyricLine[];
  /** The length of the sound that plays. */
  durationSec: number;
  /** The vocals of one of [stretches]; null when they cannot be had. */
  vocalsAt: (centerSec: number) => Promise<VocalWindow | null>;
  /** What this method reads too late for these lyrics: WHOLE_BIAS_SEC, unless given. */
  biasSec?: number;
}

// ---- What is heard --------------------------------------------------------------------------

/**
 * Decoding a longer song takes over 400 MB for a moment, and a computer that plays music should not have to give that.
 * A wide search decodes all of the song as well, so runner.ts begins neither past this.
 */
export const MAX_SONG_SEC = 420;

/** The middles of the stretches a song is heard in, from its start to its end. */
export function stretches(durationSec: number): number[] {
  const length = windowSecOf(durationSec);
  const count = Math.max(1, Math.ceil(durationSec / length - 1e-9));
  return Array.from({ length: count }, (_, i) => length / 2 + (count > 1 ? (i * (durationSec - length)) / (count - 1) : 0));
}

export interface Joined {
  vocals: Float64Array;
  levelDb: Float64Array;
  /** 1 where the song was heard. */
  heard: Uint8Array;
  /** Frames where one run of the model takes over from another. */
  seams: number[];
}

/** The level of what was not heard, or is no number. */
const SILENCE_DB = -120;

/** One curve for the song from its stretches in order. Where two overlap, the later takes over in the middle. */
export function joined(windows: readonly (VocalWindow | null)[], durationSec: number): Joined {
  const frames = frameOf(durationSec);
  const out: Joined = { vocals: new Float64Array(frames), levelDb: new Float64Array(frames).fill(SILENCE_DB), heard: new Uint8Array(frames), seams: [] };
  let end = 0;
  for (const w of windows) {
    if (!w?.vocals.length) continue;
    const from = w.startFrame < end ? Math.floor((w.startFrame + end) / 2) : w.startFrame;
    if (from > 0) out.seams.push(from);
    for (const seam of w.seams) if (w.startFrame + seam > from) out.seams.push(w.startFrame + seam);
    end = w.startFrame + w.vocals.length;
    for (let f = from; f < Math.min(end, frames); f++) {
      const vocal = w.vocals[f - w.startFrame]!;
      out.vocals[f] = Number.isFinite(vocal) ? Math.min(1, Math.max(0, vocal)) : 0;
      const level = w.levelDb[f - w.startFrame]!;
      out.levelDb[f] = Number.isFinite(level) ? level : SILENCE_DB;
      out.heard[f] = 1;
    }
  }
  return out;
}

const QUIET_DB = -45;
const FLOOR_DB = -60;
const LEAST_VOCAL = 0.001;
/** The voice's own range: what is softer or louder than this share of the song is cut off. */
const SOFTEST = 0.1;
const LOUDEST = 0.95;
/** The voice is held against its mean this far to each side, so that a loud chorus does not drown the verses. */
const AROUND_SEC = 8;
/** An onset compares the 7 frames from here on with the 19 that end 4 frames back. */
const AFTER = 6;
const BEFORE_FAR = 22;
const BEFORE_NEAR = 4;
const ONSET_SPREAD_SEC = 0.06;

/** What each frame has before it, for the sum of any stretch. */
function sumsOf(values: Float64Array): Float64Array {
  const sums = new Float64Array(values.length + 1);
  for (let f = 0; f < values.length; f++) sums[f + 1] = sums[f]! + values[f]!;
  return sums;
}

interface Sound {
  /** How strong the voice is against the seconds around it. */
  voice: Float64Array;
  /** How strongly it sets in. */
  onset: Float64Array;
}

/** The power of the voice, in dB: how much of the sound it is and how loud that sound is. */
function soundOf({ vocals, levelDb, heard, seams }: Joined): Sound {
  const n = vocals.length;
  const power = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    const [a, b, c] = [vocals[Math.max(0, f - 1)]!, vocals[f]!, vocals[Math.min(n - 1, f + 1)]!];
    const middle = levelDb[f]! >= QUIET_DB ? Math.max(Math.min(a, b), Math.min(Math.max(a, b), c)) : 0;
    power[f] = Math.max(FLOOR_DB, 20 * Math.log10(Math.max(LEAST_VOCAL, middle)) + Math.max(FLOOR_DB, levelDb[f]!));
  }
  const sorted = power.filter((_, f) => heard[f]).sort();
  const at = (q: number) => sorted[Math.floor((sorted.length - 1) * q)] ?? 0;
  const [soft, loud] = [at(SOFTEST), at(LOUDEST)];
  const level = power.map((p) => Math.min(1, Math.max(0, (p - soft) / Math.max(1e-6, loud - soft))));

  const levels = sumsOf(level);
  const around = frameOf(AROUND_SEC);
  const voice = level.map((v, f) => {
    const [from, to] = [Math.max(0, f - around), Math.min(n, f + around)];
    return v - (levels[to]! - levels[from]!) / (to - from);
  });

  const voices = sumsOf(voice);
  const mean = (from: number, to: number) => (voices[to + 1]! - voices[from]!) / (to - from + 1);
  const rise = new Float64Array(n);
  for (let f = BEFORE_FAR; f < n - AFTER - 1; f++) rise[f] = Math.max(0, mean(f, f + AFTER) - mean(f - BEFORE_FAR, f - BEFORE_NEAR));
  // Two runs of the model differ in level: no onset is read across the place they meet.
  for (const seam of seams) rise.fill(0, Math.max(0, seam - AFTER - 1), Math.min(n, seam + BEFORE_FAR + 1));
  const shape = bell(ONSET_SPREAD_SEC);
  const total = shape.reduce((a, b) => a + b, 0);
  const reach = (shape.length - 1) / 2;
  const onset = rise.map((_, f) => shape.reduce((sum, weight, i) => sum + weight * (rise[f + i - reach] ?? 0), 0) / total);
  return { voice, onset };
}

// ---- What is written ------------------------------------------------------------------------

/** A pause this long between two words is a breath: the voice is expected to drop. */
const BREATH_SEC = 0.12;
/** A start after this much silence counts in full, one after less by its share. */
const FULL_PAUSE_SEC = 0.6;
/** What a word that follows on without a breath counts as a start. */
const FOLLOWING = 0.3;
/** How far lines that say only when they start are trusted away from there. */
const GUESSED = 0.3;
const SURE_FROM_SEC = -0.3;
const SURE_TO_SEC = 1;

interface Written {
  kind: LyricsKind;
  sung: Float64Array;
  weight: Float64Array;
  starts: Float64Array;
  phraseStartsSec: number[];
}

function writtenOf(lines: readonly LyricLine[], durationSec: number): Written | null {
  const target = buildTarget(lines, durationSec);
  if (!target || target.lineCount < MIN_LINES) return null;
  const { kind, phraseStartsSec } = target;
  const frames = Math.max(target.frames, frameOf(durationSec));
  const { written, isSung } = writtenLines(lines, durationSec);
  const sungLines = written.filter(isSung);

  const spans: [from: number, to: number][] = [];
  const add = (l: LyricLine, nextSec: number | null) => {
    if (l.words.length) for (const w of l.words) spans.push([w.startMs / 1000, w.endMs / 1000]);
    else spans.push([l.timeMs / 1000, l.sungUntilMs === null ? guessedEndSec(l, nextSec) : l.sungUntilMs / 1000]);
  };
  sungLines.forEach((l, i) => {
    const next = sungLines[i + 1];
    add(l, next ? next.timeMs / 1000 : null);
    if (l.background) add(l.background, null);
  });

  const sung = new Float64Array(frames);
  const starts = new Float64Array(frames);
  const shape = bell(spreadSecOf(kind));
  const reach = (shape.length - 1) / 2;
  const startAt = (sec: number, height: number) => {
    const first = frameOf(sec) - reach;
    shape.forEach((h, i) => {
      const f = first + i;
      if (f >= 0 && f < frames) starts[f] = Math.max(starts[f]!, height * h);
    });
  };
  let end = 0;
  let any = false;
  for (const [a, b] of spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    startAt(a, any && a - end < BREATH_SEC ? FOLLOWING : Math.min(1, (a - end) / FULL_PAUSE_SEC));
    // A gap shorter than a breath is sung through.
    sung.fill(1, Math.max(0, frameOf(any && a - end < BREATH_SEC ? Math.min(a, end) : a)), Math.max(0, Math.min(frames, frameOf(b))));
    end = Math.max(end, b);
    any = true;
  }

  const weight = new Float64Array(frames).fill(kind === 'lineStart' ? GUESSED : 1);
  if (kind === 'lineStart') {
    for (const l of sungLines) {
      const at = frameOf(l.timeMs / 1000);
      weight.fill(1, Math.max(0, at + frameOf(SURE_FROM_SEC)), Math.max(0, at + frameOf(SURE_TO_SEC)));
    }
  }
  return { kind, sung, weight, starts, phraseStartsSec };
}

// ---- One against the other, for every move at once --------------------------------------------

/** In place; the length is a power of 2. */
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
    const [stepRe, stepIm] = [Math.cos(-Math.PI / half), Math.sin(-Math.PI / half)];
    for (let from = 0; from < n; from += 2 * half) {
      let c = 1;
      let s = 0;
      for (let a = from; a < from + half; a++) {
        const b = a + half;
        const x = re[b]! * c - im[b]! * s;
        const y = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - x;
        im[b] = im[a]! - y;
        re[a] = re[a]! + x;
        im[a] = im[a]! + y;
        const turned = c * stepRe - s * stepIm;
        s = c * stepIm + s * stepRe;
        c = turned;
      }
    }
  }
}

interface Spectrum {
  re: Float64Array;
  im: Float64Array;
}

function spectrumOf(values: Float64Array, size: number): Spectrum {
  const re = new Float64Array(size);
  re.set(values);
  const im = new Float64Array(size);
  fft(re, im);
  return { re, im };
}

/** For every move from -[reach] to [reach] frames, the sum of lyrics(t - move) · sound(t). */
function products(lyrics: Spectrum, sound: Spectrum, reach: number): Float64Array {
  const size = lyrics.re.length;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    re[i] = lyrics.re[i]! * sound.re[i]! + lyrics.im[i]! * sound.im[i]!;
    im[i] = lyrics.im[i]! * sound.re[i]! - lyrics.re[i]! * sound.im[i]!;
  }
  fft(re, im);
  return Float64Array.from({ length: 2 * reach + 1 }, (_, i) => re[(i - reach + size) % size]! / size);
}

const centred = (values: Float64Array) => {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return values.map((v) => v - mean);
};
const energy = (values: Float64Array) => values.reduce((sum, v) => sum + v * v, 0);

/** How much the singing itself counts; where it starts makes up the rest. */
const VOICE_SHARE = 0.3;

/** How well the lyrics fit at every move: from -1 to 1, 0 where nothing can be said. */
interface Fit {
  /** Whether there is a voice while something is sung. */
  singing: Float64Array;
  /** Whether it sets in where something starts. */
  starts: Float64Array;
}

const mixed = ({ singing, starts }: Fit) => singing.map((s, i) => VOICE_SHARE * s + (1 - VOICE_SHARE) * starts[i]!);

/** The fit by the frames of a part of the song alone. */
function scorer(written: Written, heard: Uint8Array, reach: number) {
  let size = 1;
  while (size < Math.max(written.sung.length, heard.length) + reach) size *= 2;
  const spectrum = (values: Float64Array) => spectrumOf(values, size);
  const lyricStarts = centred(written.starts);
  const [weight, sung, starts] = [spectrum(written.weight), spectrum(written.weight.map((w, f) => w * written.sung[f]!)), spectrum(lyricStarts)];
  const startsEnergy = energy(lyricStarts);
  return (sound: Sound, [from, to]: readonly [number, number]): Fit => {
    const inPart = (value: (f: number) => number) => Float64Array.from(heard, (h, f) => (h && f >= from && f < to ? value(f) : 0));
    const onsets = centred(sound.onset.map((v, f) => (f >= from && f < to ? v : 0)));
    const [there, voice, squares, onset] = [spectrum(inPart(() => 1)), spectrum(inPart((f) => sound.voice[f]!)), spectrum(inPart((f) => sound.voice[f]! ** 2)), spectrum(onsets)];
    const [w, l, v, vv, lv, s] = [products(weight, there, reach), products(sung, there, reach), products(weight, voice, reach), products(weight, squares, reach), products(sung, voice, reach), products(starts, onset, reach)];
    const onsetScale = Math.sqrt(startsEnergy * energy(onsets));
    const singing = w.map((sum, i) => {
      const lyricsVary = sum > 1 ? l[i]! - l[i]! ** 2 / sum : 0;
      const voiceVaries = sum > 1 ? vv[i]! - v[i]! ** 2 / sum : 0;
      return lyricsVary > 1 && voiceVaries > 1e-3 ? (lv[i]! - (l[i]! * v[i]!) / sum) / Math.sqrt(lyricsVary * voiceVaries) : 0;
    });
    return { singing, starts: s.map((sum) => (onsetScale > 1e-6 ? sum / onsetScale : 0)) };
  };
}

// ---- What it comes to -------------------------------------------------------------------------

const median = (values: Float64Array) => {
  const sorted = values.slice().sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const MIN_SPREAD = 0.001;

/** The best move within 6 s, and how it compares with all others. [scores] run from -30 s to 30 s. */
function peakOf(scores: Float64Array) {
  const still = (scores.length - 1) / 2;
  const near = frameOf(NEAR_SEC);
  let top = still - near;
  for (let i = top; i <= still + near; i++) if (scores[i]! > scores[top]!) top = i;
  let rival = -Infinity;
  for (let i = 1; i < scores.length - 1; i++) {
    if (Math.abs(i - top) * HOP_SEC > RIVAL_FROM_SEC && scores[i]! >= scores[i - 1]! && scores[i]! >= scores[i + 1]!) rival = Math.max(rival, scores[i]!);
  }
  const [before, best, after] = [scores[top - 1]!, scores[top]!, scores[top + 1]!];
  const bend = before - 2 * best + after;
  const between = bend > -1e-9 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (before - after)) / bend));
  return { top, still, score: best, rival: Number.isFinite(rival) ? rival : 0, sec: (top - still + between) * HOP_SEC, atEdge: top <= still - near + 1 || top >= still + near - 1 };
}

/** How far [value] is above what a part of the song scores away from [top], in spreads of that. */
function prominenceAt(scores: Float64Array, top: number, value: number): number {
  const rest = scores.filter((_, i) => Math.abs(i - top) * HOP_SEC > TOP_WITHIN_SEC);
  const middle = median(rest);
  return (value - middle) / Math.max(1.4826 * median(rest.map((s) => Math.abs(s - middle))), MIN_SPREAD);
}

// ---- What it is given up for all the same ------------------------------------------------------

const isApart = (a: number, b: number, sec: number) => Math.abs(a - b) * HOP_SEC > sec + 1e-9;

/** What the song's own scores say against its answer: [gain] is how much better [top] is than not moving. */
export function doubtOf({ kind, ms, top, gain }: { kind: LyricsKind; ms: number; top: number; gain: number }, scores: Float64Array): Flaw | null {
  const moves = Math.abs(ms) >= MOVES_FROM_MS;
  const score = scores[top]!;
  if (moves && score < MIN_MOVE_SCORE[kind]) return 'lowScore';
  if (Math.abs(ms) >= BIG_MOVE_FROM_MS && score < MIN_BIG_MOVE_SCORE) return 'bigMove';
  for (let i = 1; i < scores.length - 1; i++) {
    const away = Math.abs(i - top) * HOP_SEC;
    if (away < NEAR_RIVAL_FROM_SEC || away > RIVAL_FROM_SEC) continue;
    if (scores[i]! >= scores[i - 1]! && scores[i]! >= scores[i + 1]! && score - scores[i]! < MIN_NEAR_LEAD) return 'nearRival';
  }
  return moves && gain < MIN_GAIN ? 'notBetter' : null;
}

/** Whether too many parts of a song choose another answer than [top]. Null for a part that cannot be asked. */
export function partsDisagree(tops: readonly (number | null)[], top: number): boolean {
  const asked = tops.filter((t) => t !== null);
  return asked.length >= 2 && asked.filter((t) => isApart(t, top, HALVES_WITHIN_SEC)).length > MAY_DIFFER;
}

/** The best move within TOP_WITHIN_SEC of [top]. */
function bestNear(scores: Float64Array, top: number): number {
  const reach = frameOf(TOP_WITHIN_SEC);
  let best = Math.max(0, top - reach);
  for (let i = best; i <= Math.min(scores.length - 1, top + reach); i++) if (scores[i]! > scores[best]!) best = i;
  return best;
}

/** The same sound with its loudness evened out, so that a loud band taken for a little voice counts for less. */
function evened(curve: Joined): Joined {
  const usual = median(curve.levelDb.filter((db, f) => curve.heard[f] && db >= QUIET_DB));
  return { ...curve, levelDb: curve.levelDb.map((db) => (db >= QUIET_DB ? usual + KEPT_LOUDNESS * (db - usual) : db)) };
}

/** Lets the page draw in between: working out a long song takes 0.1 s or more in all. */
const otherTasks = () => new Promise<void>((resolve) => setTimeout(resolve));

/** The readings are of the whole song, its first half and its second, in this order. */
export async function alignWhole({ lines, durationSec, vocalsAt, biasSec }: WholeRequest): Promise<SongResult> {
  const unsure: SongResult = { kind: 'unsure', ms: null, action: null, confidence: 0, windowsAsked: 0, readings: [] };
  const written = durationSec >= MIN_SONG_SEC && durationSec <= MAX_SONG_SEC ? writtenOf(lines, durationSec) : null;
  if (!written) return unsure;
  const windows: (VocalWindow | null)[] = [];
  for (const center of stretches(durationSec)) windows.push(await vocalsAt(center));

  const curve = joined(windows, durationSec);
  const frames = curve.heard.length;
  const middle = frames >> 1;
  const parts = [[0, frames], [0, middle], [middle, frames]] as const;
  const sound = soundOf(curve);
  await otherTasks();
  const fitOf = scorer(written, curve.heard, frameOf(RIVAL_WITHIN_SEC));
  const fits: Fit[] = [];
  for (const part of parts) {
    await otherTasks();
    fits.push(fitOf(sound, part));
  }
  const scores = fits.map(mixed);
  const song = peakOf(scores[0]!);
  const bias = biasSec ?? WHOLE_BIAS_SEC[written.kind];

  const readings = parts.map(([from, to], i): WindowReading => {
    const own = scores[i]!;
    const peak = i ? peakOf(own) : song;
    // A half is asked about the song's answer, not its own.
    const there = i ? Math.max(...own.subarray(Math.max(0, song.top - AFTER), song.top + AFTER + 1)) : song.score;
    const prominence = prominenceAt(own, song.top, there);
    const flaws: Flaw[] = [];
    let heard = 0;
    for (let f = from; f < to; f++) heard += curve.heard[f]!;
    if (heard < MIN_HEARD * (to - from)) flaws.push('voice');
    if (!(peak.score > 0)) flaws.push('unscored');
    if (i ? Math.abs(peak.top - song.top) * HOP_SEC > HALVES_WITHIN_SEC : song.score - song.rival < MIN_LEAD) flaws.push('rival');
    if (i && prominence < MIN_HALF_PROMINENCE) flaws.push('prominence');
    if (!i && song.atEdge) flaws.push('edge');
    return {
      centerSec: durationSec * [0.5, 0.25, 0.75][i]!,
      measuredSec: peak.score > 0 ? peak.sec : null,
      score: peak.score,
      rival: peak.rival,
      ratio: peak.score / Math.max(peak.rival, 0.05),
      prominence,
      phrases: written.phraseStartsSec.filter((s) => frameOf(s) >= from && frameOf(s) < to).length,
      gain: peak.score - Math.max(own[peak.still + frameOf(bias)]!, 0),
      flaws,
      sums: { from: 0, parts: [] },
    };
  });
  const asked = { ...unsure, windowsAsked: readings.length, readings };
  if (readings.some((r) => r.flaws.length)) return asked;
  const ms = Math.round((song.sec - bias) * 100) * 10 + 0; // + 0: never -0

  /** The first that speaks against the answer. Those that have to score the song again come last. */
  const doubt = async (): Promise<Flaw | null> => {
    const early = doubtOf({ kind: written.kind, ms, top: song.top, gain: readings[0]!.gain }, scores[0]!);
    if (early) return early;
    const tops: (number | null)[] = [];
    for (let i = 0; i < THIRDS; i++) {
      const [from, to] = [Math.floor((frames * i) / THIRDS), Math.floor((frames * (i + 1)) / THIRDS)];
      const sum = (values: ArrayLike<number>) => {
        let total = 0;
        for (let f = from; f < to; f++) total += values[f]!;
        return total;
      };
      const canSay = sum(written.sung) * HOP_SEC >= MIN_SUNG_SEC && sum(curve.heard) >= MIN_HEARD * (to - from);
      await otherTasks();
      tops.push(canSay ? peakOf(mixed(fitOf(sound, [from, to]))).top : null);
    }
    if (partsDisagree(tops, song.top)) return 'parts';
    const { singing, starts } = fits[0]!;
    if (isApart(bestNear(starts, song.top), bestNear(singing, song.top), SIGNALS_WITHIN_SEC)) return 'signals';
    await otherTasks();
    const even = soundOf(evened(curve));
    await otherTasks();
    return isApart(peakOf(mixed(fitOf(even, [0, frames]))).top, song.top, HALVES_WITHIN_SEC) ? 'loudness' : null;
  };
  const why = await doubt();
  if (why) {
    readings[0]!.flaws.push(why);
    return asked;
  }
  if (isAlreadyRight(ms / 1000)) return { ...asked, kind: 'verified', ms, confidence: song.score };
  return { ...asked, kind: 'constant', ms, action: 'apply', confidence: song.score };
}
