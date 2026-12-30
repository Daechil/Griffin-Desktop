import type { AutoSync } from '../offsets';
import { prepareVoice, refined, scoreOf, sweep, type Parts, type Sweep, type VocalWindow, type Voice } from './score';
import { middlePlaces, MIN_PHRASES, phrasesAround, placeWindows, roomFor, testWindows, windowSecOf } from './spans';
import { frameOf, HOP_SEC, type LyricsKind, type Target } from './target';

/**
 * Whether what was measured can be believed: first each window, then the song.
 * Offsets are how far the sound is behind the lyrics, so a positive one moves
 * the words later, as a value set by hand does.
 */

const NEAR_SEC = 6;
const WIDE_SEC = 45;
/** A wide search's guess is looked for again this near to it. */
const AROUND_GUESS_SEC = 2;

const MIN_SCORE: Record<LyricsKind, number> = { word: 0.45, lineEnd: 0.45, lineStart: 0.4 };
const MIN_PROMINENCE: Record<LyricsKind, number> = { word: 4, lineEnd: 5, lineStart: 5 };
const MIN_LEAD = 0.08;
const MIN_RATIO = 1.25;
const RIVAL_FROM_SEC = 1.2;
const TOP_WITHIN_SEC = 1;
const MIN_SPREAD = 0.001;
const MIN_GAIN = 0.08;
/** Where the song decision asks for more of every window. */
const STRONG_SCORE = 0.6;
const CLEAR_RATIO = 1.5;

/**
 * How late this method hears a voice set in on this platform, by what the lyrics
 * say: the median over the tuning songs of benchmark64.fixture.json that were
 * right already. Line starts alone gave too few answers for a value of their own.
 */
export const BIAS_SEC: Record<LyricsKind, number> = { word: 0.18, lineEnd: 0.19, lineStart: 0.19 };

/** Nobody notices words this little early or late; late ones grate sooner. */
const isAlreadyRight = (offsetSec: number) => offsetSec < 0.25 && offsetSec > -0.15;

/** What keeps a window from being believed. */
export type Flaw =
  /** No singing with pauses in it. */
  | 'voice'
  /** Too few moves could be judged. */
  | 'unscored'
  | 'score'
  /** Another move fits nearly as well. */
  | 'rival'
  /** The best does not stand out from the rest. */
  | 'prominence'
  /** The best is where the search stopped: the answer may be beyond. */
  | 'edge'
  | 'phrases'
  /** Hardly better than leaving the lyrics where they are. */
  | 'gain'
  /** The one reason why a song heard as a whole is given up although all of the above is well (whole.ts). */
  | 'lowScore'
  | 'bigMove'
  | 'nearRival'
  | 'notBetter'
  | 'parts'
  | 'signals'
  | 'loudness';

export interface WindowReading {
  centerSec: number;
  /** Null when no move had a score. */
  measuredSec: number | null;
  score: number;
  /** The best of the other peaks; 0 without one. */
  rival: number;
  /** [score] over [rival]. */
  ratio: number;
  prominence: number;
  phrases: number;
  /** How much better than not moving. */
  gain: number;
  flaws: Flaw[];
  sums: Sweep;
}

export interface Search {
  /** The moves scored, in frames: what the best one is compared with. */
  from: number;
  to: number;
  /** The moves the best one may be among. */
  pickFrom: number;
  pickTo: number;
  /** Prefer the smaller of two moves that fit alike. */
  pull: boolean;
}

/** What a window's scores alone say; [readWindow] measures them. */
export interface Measured {
  scores: readonly (number | null)[];
  search: Search;
  kind: LyricsKind;
  hasVoice: boolean;
  /** Phrases under the window once the lyrics are moved by so many seconds. */
  phrasesAt: (offsetSec: number) => number;
  /** The score of leaving the lyrics where they are; null without one. */
  unmoved: number | null;
  biasSec: number;
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const NOTHING = { measuredSec: null, score: 0, rival: 0, ratio: 0, prominence: 0, phrases: 0, gain: 0 };

export function judgeWindow({ scores, search, kind, hasVoice, phrasesAt, unmoved, biasSec }: Measured): Omit<WindowReading, 'centerSec' | 'sums'> {
  const flaws: Flaw[] = hasVoice ? [] : ['voice'];
  let top = -1;
  let best = -Infinity;
  scores.forEach((s, i) => {
    const move = search.from + i;
    if (s === null || move < search.pickFrom || move > search.pickTo) return;
    const pulled = s - (search.pull ? Math.min(0.03, 0.005 * Math.abs(move) * HOP_SEC) : 0);
    if (pulled > best || (pulled === best && Math.abs(move) < Math.abs(search.from + top))) {
      best = pulled;
      top = i;
    }
  });
  const scored = scores.filter((s) => s !== null).length;
  if (top < 0) return { ...NOTHING, flaws: [...flaws, 'unscored'] };
  if (scored * 2 < scores.length) flaws.push('unscored');

  const score = scores[top]!;
  const measuredSec = (search.from + top + refined(scores, top)) * HOP_SEC;
  if (score < MIN_SCORE[kind]) flaws.push('score');

  /** The first dip going one way, or the last move there is. */
  const dip = (step: 1 | -1) => {
    let i = top;
    while ((scores[i + step] ?? null) !== null && scores[i + step]! <= scores[i]!) i += step;
    return i;
  };
  const [left, right] = [dip(-1), dip(1)];
  const at = (i: number) => scores[i] ?? -Infinity;
  let rival = 0;
  scores.forEach((s, i) => {
    if (s === null || (i >= left && i <= right) || Math.abs(i - top) * HOP_SEC < RIVAL_FROM_SEC) return;
    if (s >= at(i - 1) && s >= at(i + 1)) rival = Math.max(rival, s);
  });
  const ratio = score / Math.max(rival, 0.05);
  if (score - rival < MIN_LEAD || ratio < MIN_RATIO) flaws.push('rival');

  const rest = scores.filter((s, i): s is number => s !== null && Math.abs(i - top) * HOP_SEC > TOP_WITHIN_SEC);
  const middle = rest.length ? median(rest) : 0;
  const spread = rest.length ? median(rest.map((s) => Math.abs(s - middle))) : 0;
  const prominence = (score - middle) / Math.max(1.4826 * spread, 0.01);
  if (spread < MIN_SPREAD || prominence < MIN_PROMINENCE[kind]) flaws.push('prominence');

  const move = search.from + top;
  if (move <= search.pickFrom || move >= search.pickTo || (scores[top - 1] ?? null) === null || (scores[top + 1] ?? null) === null) flaws.push('edge');

  const phrases = phrasesAt(measuredSec);
  if (phrases < MIN_PHRASES) flaws.push('phrases');

  const gain = score - Math.max(unmoved ?? 0, 0);
  if (gain < MIN_GAIN && !isAlreadyRight(measuredSec - biasSec)) flaws.push('gain');
  return { measuredSec, score, rival, ratio, prominence, phrases, gain, flaws };
}

export function readWindow(target: Target, voice: Voice, centerSec: number, windowSec: number, search: Search, biasSec = 0): WindowReading {
  const scoresOf = (s: Sweep) => s.parts.map((p) => scoreOf(p, target.kind));
  const sums = sweep(target, voice, search.from, search.to);
  // Leaving the lyrics alone is judged by itself: a wide search may not come near it.
  const still = frameOf(biasSec);
  const judged = judgeWindow({
    scores: scoresOf(sums),
    search,
    kind: target.kind,
    hasVoice: voice.hasVoice,
    phrasesAt: (offsetSec) => phrasesAround(target, centerSec - offsetSec, windowSec),
    unmoved: scoresOf(sweep(target, voice, still, still))[0]!,
    biasSec,
  });
  return { ...judged, centerSec, sums };
}

export interface SongResult {
  kind: AutoSync['kind'];
  /** The offset in ms, in steps of 10. Null when there is none to speak of. */
  ms: number | null;
  /** What may be done with it: moved without asking, only offered, or nothing. */
  action: 'apply' | 'propose' | null;
  /** The score of all believed windows together. */
  confidence: number;
  /** How windows that are sure of different offsets differ: only the end is off, or it grows all along. */
  drift?: 'end' | 'tempo';
  /** How many windows the song was held to. */
  windowsAsked: number;
  readings: WindowReading[];
}

/** How close windows have to be to have found one offset. */
const agreeWithinSec = (kind: LyricsKind) => (kind === 'lineStart' ? 0.18 : 0.12);
const END_OFF_SEC = 0.4;
const EPS = 1e-9;

/** The one table of how much proof an offset needs. */
export function actionFor(windowsAsked: number, ms: number, sure: readonly Pick<WindowReading, 'score' | 'ratio'>[]): SongResult['action'] {
  const far = Math.abs(ms);
  const clear = sure.every((r) => r.ratio >= CLEAR_RATIO);
  const strong = clear && sure.every((r) => r.score >= STRONG_SCORE);
  const size = far <= 1500 ? 0 : far <= NEAR_SEC * 1000 ? 1 : far <= WIDE_SEC * 1000 ? 2 : 3;
  if (size > 2) return null;
  switch (windowsAsked) {
    case 3:
      return size === 0 ? (sure.length >= 2 ? 'apply' : null) : size === 1 ? (sure.length >= 3 && clear ? 'apply' : null) : sure.length >= 2 && clear ? 'propose' : null;
    case 2:
      return sure.length < 2 ? null : size === 0 ? 'apply' : size === 1 ? (strong ? 'apply' : null) : clear ? 'propose' : null;
    case 1:
      return sure.length < 1 || !strong ? null : size === 0 ? 'apply' : size === 1 ? 'propose' : null;
    default:
      return null;
  }
}

function driftOf(sure: readonly WindowReading[], within: number): SongResult['drift'] {
  if (sure.length !== 3) return undefined;
  const [a, b, c] = [...sure].sort((x, y) => x.centerSec - y.centerSec) as [WindowReading, WindowReading, WindowReading];
  const first = b.measuredSec! - a.measuredSec!;
  const second = c.measuredSec! - b.measuredSec!;
  if (Math.abs(first) <= within + EPS && Math.abs(second) > END_OFF_SEC) return 'end';
  const expected = (first * (c.centerSec - b.centerSec)) / (b.centerSec - a.centerSec);
  return first * second > 0 && Math.abs(second - expected) <= within + EPS ? 'tempo' : undefined;
}

/** The offset all of [sure] agree on, from their sums added up. Null when that has no top of its own. */
function together(sure: readonly WindowReading[], kind: LyricsKind): { measuredSec: number; score: number } | null {
  if (sure.length === 1) return { measuredSec: sure[0]!.measuredSec!, score: sure[0]!.score };
  const found = sure.map((r) => r.measuredSec!);
  const within = agreeWithinSec(kind);
  const from = Math.ceil((Math.min(...found) - within) / HOP_SEC);
  const to = Math.floor((Math.max(...found) + within) / HOP_SEC);
  const scores = Array.from({ length: to - from + 1 }, (_, i) => {
    const parts = sure.map((r) => r.sums.parts[from + i - r.sums.from] ?? null);
    if (parts.some((p) => !p)) return null;
    const add = (key: keyof Parts) => parts.reduce((sum, p) => sum + p![key], 0);
    return scoreOf({ envTop: add('envTop'), envLyrics: add('envLyrics'), envVoice: add('envVoice'), onTop: add('onTop'), onLyrics: add('onLyrics'), onVoice: add('onVoice') }, kind);
  });
  let top = -1;
  scores.forEach((s, i) => {
    if (s !== null && (top < 0 || s > scores[top]!)) top = i;
  });
  if (top <= 0 || top >= scores.length - 1) return null;
  return { measuredSec: (from + top + refined(scores, top)) * HOP_SEC, score: scores[top]! };
}

/** What the readings of the [windowsAsked] windows a song was held to come to. */
export function decideSong(readings: WindowReading[], windowsAsked: number, kind: LyricsKind, biasSec = 0): SongResult {
  const unsure: SongResult = { kind: 'unsure', ms: null, action: null, confidence: 0, windowsAsked, readings };
  const sure = readings.filter((r) => r.measuredSec !== null && !r.flaws.length);
  if (!sure.length) return unsure;
  const found = sure.map((r) => r.measuredSec!);
  const within = agreeWithinSec(kind);
  // Windows sure of different things come before the table: nothing one offset could mend.
  if (Math.max(...found) - Math.min(...found) > within + EPS) {
    const drift = driftOf(sure, within);
    return { ...unsure, kind: 'inconsistent', ...(drift && { drift }) };
  }
  const all = together(sure, kind);
  if (!all) return unsure;
  const ms = Math.round((all.measuredSec - biasSec) * 100) * 10 + 0; // + 0: never -0
  const action = actionFor(windowsAsked, ms, sure);
  if (!action) return unsure;
  if (isAlreadyRight(ms / 1000)) return { ...unsure, kind: 'verified', ms, confidence: all.score };
  return { ...unsure, kind: 'constant', ms, action, confidence: all.score };
}

/** The first release moves words by itself only from here on; what is less is written down. */
const FIRST_RELEASE_MIN_MS = 1000;
/** A new measurement this close to the value in use does not replace it. */
const SAME_VALUE_MS = 150;

export function stateFor({ kind, action, ms }: Pick<SongResult, 'kind' | 'action' | 'ms'>, minApplyMs = FIRST_RELEASE_MIN_MS): AutoSync['state'] {
  if (kind === 'verified') return 'applied';
  if (action === 'propose') return 'proposed';
  return action === 'apply' && Math.abs(ms!) >= minApplyMs ? 'applied' : 'recorded';
}

export const replacesApplied = (appliedMs: number, ms: number) => Math.abs(ms - appliedMs) >= SAME_VALUE_MS;

export interface AlignRequest {
  target: Target;
  /** The length of the sound that plays. */
  durationSec: number;
  /** The vocals of the window around a moment; null when they cannot be had. Costs two runs of the model. */
  vocalsAt: (centerSec: number) => Promise<VocalWindow | null>;
  /** What placeWindows says for this song, where it was asked already. */
  centersSec?: readonly number[];
  /** Look up to 45 s away: a video without a map, or lyrics whose times are doubtful. */
  wide?: boolean;
  /** 1 for a sound of which only the beginning can be had. */
  maxWindows?: number;
  /** How often the model may run. */
  maxRuns?: number;
  /** What this method reads too late on this platform for these lyrics: BIAS_SEC, unless given. */
  biasSec?: number;
}

const RUNS_PER_WINDOW = 2;
const MAX_RUNS = 10;
const GUESSES = 3;
const GUESSES_APART_SEC = 2;

/**
 * Measures how far a song's sound is behind its lyrics, from a few windows. The app
 * only searches widely this way: whole.ts hears all of a song it need not search.
 */
export async function align(request: AlignRequest): Promise<SongResult> {
  const { target, durationSec, vocalsAt, wide = false, maxWindows, biasSec = BIAS_SEC[target.kind] } = request;
  if (wide) return alignWide(request);
  const centers = request.centersSec ?? placeWindows(target, durationSec, maxWindows);
  const windowSec = windowSecOf(durationSec);
  const reach = frameOf(NEAR_SEC);
  const readings: WindowReading[] = [];
  for (const center of centers) {
    const vocals = await vocalsAt(center);
    readings.push(readWindow(target, voiceOf(vocals, target.kind), center, windowSec, { from: -reach, to: reach, pickFrom: -reach, pickTo: reach, pull: true }, biasSec));
  }
  return decideSong(readings, centers.length, target.kind, biasSec);
}

const voiceOf = (vocals: VocalWindow | null, kind: LyricsKind) => prepareVoice(vocals ?? { startFrame: 0, vocals: [], levelDb: [], seams: [] }, kind);

/** The highest peaks at least 2 s apart, best first, in frames. */
export function guessesIn(scores: readonly (number | null)[], from: number): { move: number; score: number }[] {
  const peaks = scores.flatMap((s, i) => {
    const [before, after] = [scores[i - 1] ?? null, scores[i + 1] ?? null];
    return s !== null && before !== null && after !== null && s > before && s >= after ? [{ move: from + i, score: s }] : [];
  });
  const kept: typeof peaks = [];
  for (const peak of peaks.sort((a, b) => b.score - a.score || Math.abs(a.move) - Math.abs(b.move))) {
    if (kept.length < GUESSES && kept.every((k) => Math.abs(k.move - peak.move) * HOP_SEC >= GUESSES_APART_SEC)) kept.push(peak);
  }
  return kept;
}

/** From the middle of the song three guesses, and near its start and end the test of each. */
async function alignWide({ target, durationSec, vocalsAt, maxWindows, maxRuns = MAX_RUNS, biasSec = BIAS_SEC[target.kind] }: AlignRequest): Promise<SongResult> {
  const nothing = decideSong([], 0, target.kind, biasSec);
  if (!roomFor(target, durationSec, maxWindows)) return nothing;
  const windowSec = windowSecOf(durationSec);
  const heard = new Map<number, Voice>();
  let runs = 0;
  const canHear = (windows: number) => runs + windows * RUNS_PER_WINDOW <= maxRuns;
  const hear = async (center: number) => {
    let voice = heard.get(center);
    if (!voice) {
      runs += RUNS_PER_WINDOW;
      voice = voiceOf(await vocalsAt(center), target.kind);
      heard.set(center, voice);
    }
    return voice;
  };

  let middle: number | null = null;
  for (const place of new Set(middlePlaces(durationSec))) {
    if (!canHear(1)) break;
    if ((await hear(place)).hasVoice) {
      middle = place;
      break;
    }
  }
  if (middle === null) return nothing;

  const far = frameOf(WIDE_SEC);
  const first = sweep(target, await hear(middle), -far, far);
  const guesses = guessesIn(first.parts.map((p) => scoreOf(p, target.kind)), -far);
  const passed: { score: number; result: SongResult }[] = [];
  const unchecked: number[] = [];
  for (const { move, score } of guesses) {
    const others = testWindows(target, durationSec, move * HOP_SEC, middle, [...heard.keys()].filter((c) => c !== middle), maxWindows);
    if (!canHear(others.filter((c) => !heard.has(c)).length)) {
      unchecked.push(score);
      continue;
    }
    const near = frameOf(AROUND_GUESS_SEC);
    const search: Search = {
      from: move - frameOf(NEAR_SEC),
      to: move + frameOf(NEAR_SEC),
      pickFrom: Math.max(-far, move - near),
      pickTo: Math.min(far, move + near),
      pull: false,
    };
    const readings: WindowReading[] = [];
    for (const center of [middle, ...others].sort((a, b) => a - b)) {
      readings.push(readWindow(target, await hear(center), center, windowSec, search, biasSec));
    }
    const result = decideSong(readings, readings.length, target.kind, biasSec);
    if (result.kind === 'constant' || result.kind === 'verified') passed.push({ score, result });
  }
  return soleAnswer(passed, unchecked) ?? nothing;
}

/** The one guess that held up; none when two did, or a better one could not be tested: a first and a second verse alike. */
export function soleAnswer<T>(passed: readonly { score: number; result: T }[], unchecked: readonly number[]): T | null {
  const [only, another] = passed;
  return only && !another && !unchecked.some((score) => score > only.score) ? only.result : null;
}
