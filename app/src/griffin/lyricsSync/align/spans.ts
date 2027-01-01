import { frameOf, type Target } from './target';

/**
 * Which stretches of a song to listen to. This is settled from its length and
 * its lyrics before anything is heard, and a poor reading never lowers the
 * number of windows a song is held to.
 *
 * A window is named by its middle, in seconds.
 */

const WINDOW_SEC = 43.3;
/** Windows sharing more than a quarter of their sound do not count as two. */
const APART = 0.75;
export const MIN_SONG_SEC = 30;
export const MIN_LINES = 6;
const MAX_WINDOWS = 3;
export const MIN_PHRASES = 4;
const SUNG_SHARE_MIN = 0.15;
const SUNG_SHARE_MAX = 0.85;
const STEP_SEC = 1;
const EPS = 1e-9;

type Zone = readonly [from: number, to: number];
/** Where the middle of each window may be, as shares of the song, by how many windows it has room for. */
const ZONES: Record<number, readonly Zone[]> = {
  1: [[0, 1]],
  2: [[0, 0.5], [0.5, 1]],
  3: [[0, 0.4], [0.35, 0.65], [0.6, 1]],
};

export const windowSecOf = (durationSec: number) => Math.min(WINDOW_SEC, durationSec);
const apartSecOf = (durationSec: number) => APART * windowSecOf(durationSec);

/** How many windows a song of this length and lyrics has room for; 0 leaves it alone. */
export function roomFor(target: Target, durationSec: number, atMost = MAX_WINDOWS): number {
  if (!(durationSec >= MIN_SONG_SEC) || target.lineCount < MIN_LINES) return 0;
  const room = 1 + Math.floor((durationSec - windowSecOf(durationSec)) / apartSecOf(durationSec) + EPS);
  return Math.min(room, atMost, MAX_WINDOWS);
}

/** How many phrases start in the lyrics around [centerSec]. */
export function phrasesAround(target: Target, centerSec: number, windowSec: number): number {
  const from = centerSec - windowSec / 2;
  return target.phraseStartsSec.filter((s) => s >= from && s < from + windowSec).length;
}

/** How many phrases start before a moment, without going through them all each time: asked for every second of the song. */
function startsBefore({ phraseStartsSec }: Target): (sec: number) => number {
  /** By whole second, how many start before it. */
  const bySecond: number[] = [];
  phraseStartsSec.forEach((s, i) => {
    while (bySecond.length <= s) bySecond.push(i);
  });
  return (sec) => {
    let before = sec < 0 ? 0 : (bySecond[Math.floor(sec)] ?? phraseStartsSec.length);
    while (phraseStartsSec[before]! < sec) before++;
    return before;
  };
}

/** The same for one place after another, or 0 where the lyrics around it are too few or too full to be told apart. */
function usefulPhrases(target: Target, windowSec: number): (centerSec: number) => number {
  /** How many frames are sung before each. */
  const sungBefore = new Uint32Array(target.frames + 1);
  for (let f = 0; f < target.frames; f++) sungBefore[f + 1] = sungBefore[f]! + target.sung[f]!;
  const inSong = (frame: number) => Math.min(target.frames, Math.max(0, frame));
  const length = frameOf(windowSec);
  const phrasesBefore = startsBefore(target);
  return (centerSec) => {
    const fromSec = centerSec - windowSec / 2;
    const from = frameOf(fromSec);
    const share = (sungBefore[inSong(from + length)]! - sungBefore[inSong(from)]!) / length;
    if (share < SUNG_SHARE_MIN || share > SUNG_SHARE_MAX) return 0;
    const phrases = phrasesBefore(fromSec + windowSec) - phrasesBefore(fromSec);
    return phrases < MIN_PHRASES ? 0 : phrases;
  };
}

/** Every second from one end to the other, both ends and [extra] included, in order. */
function placesIn(from: number, to: number, extra: readonly number[] = []): number[] {
  if (to < from - EPS) return [];
  const out = [to, ...extra.filter((x) => x >= from && x <= to)];
  for (let i = 0; from + i * STEP_SEC < to; i++) out.push(from + i * STEP_SEC);
  return [...new Set(out)].sort((a, b) => a - b);
}

interface Place {
  /** The middle of the window in the sound. */
  at: number;
  phrases: number;
}

/** The first place with the most phrases of those before each index, and of those from it on. */
function bestSides(places: readonly Place[]) {
  const before: (number | null)[] = [null];
  const from: (number | null)[] = Array.from({ length: places.length + 1 }, () => null);
  const phrases = (i: number | null) => (i === null ? 0 : places[i]!.phrases);
  places.forEach((p, i) => before.push(p.phrases > phrases(before[i]!) ? i : before[i]!));
  for (let i = places.length - 1; i >= 0; i--) from[i] = places[i]!.phrases >= phrases(from[i + 1]!) ? i : from[i + 1]!;
  return { before, from };
}

/** For each of [places], the best of [others] far enough from it on either side; both are in order, so one pass finds them all. */
function partners(places: readonly Place[], others: readonly Place[], apart: number): (number | null)[] {
  const { before, from } = bestSides(others);
  let left = 0;
  let right = 0;
  return places.map(({ at }) => {
    while (left < others.length && at - others[left]!.at >= apart - EPS) left++;
    while (right < others.length && others[right]!.at - at < apart - EPS) right++;
    const [a, b] = [before[left]!, from[right]!];
    return a === null || (b !== null && others[b]!.phrases > others[a]!.phrases) ? b : a;
  });
}

/**
 * One place from each zone or none, far enough apart: as many as can be, then
 * the most phrases, then the earliest. Each zone's places are in order, and
 * there are three zones at most, laid out as in [ZONES]: the first and the last
 * are then never too near each other once both are far enough from the middle.
 */
export function bestSet(zones: readonly (readonly Place[])[], apart: number): Place[] {
  /** By zone, the index of the place; null leaves the zone out, which comes after all its places. */
  type Choice = (number | null)[];
  let best: Choice = zones.map(() => null);
  let bestCount = 0;
  let bestPhrases = 0;
  const offer = (choice: Choice) => {
    let count = 0;
    let phrases = 0;
    choice.forEach((i, zone) => {
      if (i === null) return;
      count++;
      phrases += zones[zone]![i]!.phrases;
    });
    let order = bestCount - count || bestPhrases - phrases;
    for (let zone = 0; !order && zone < zones.length; zone++) {
      if (choice[zone] !== best[zone]) order = (choice[zone] ?? Infinity) - (best[zone] ?? Infinity);
    }
    if (order < 0) [best, bestCount, bestPhrases] = [choice, count, phrases];
  };
  const only = (chosen: Record<number, number | null>): Choice => zones.map((_, zone) => chosen[zone] ?? null);

  zones.forEach((places, zone) => {
    offer(only({ [zone]: bestSides(places).from[0]! }));
    for (let later = zone + 1; later < zones.length; later++) {
      partners(places, zones[later]!, apart).forEach((partner, i) => offer(only({ [zone]: i, [later]: partner })));
    }
  });
  if (zones.length === 3) {
    const [first, middle, last] = zones as [readonly Place[], readonly Place[], readonly Place[]];
    const [before, after] = [partners(middle, first, apart), partners(middle, last, apart)];
    middle.forEach((_, i) => offer([before[i]!, i, after[i]!]));
  }
  return best.flatMap((i, zone) => (i === null ? [] : [zones[zone]![i]!]));
}

/** The middles of the windows to hear. Their number is what the song is judged by (K). */
export function placeWindows(target: Target, durationSec: number, atMost?: number): number[] {
  const room = roomFor(target, durationSec, atMost);
  const windowSec = windowSecOf(durationSec);
  const useful = usefulPhrases(target, windowSec);
  const zones = (ZONES[room] ?? []).map(([from, to]) =>
    placesIn(Math.max(from * durationSec, windowSec / 2), Math.min(to * durationSec, durationSec - windowSec / 2), [durationSec / 2])
      .map((at) => ({ at, phrases: useful(at) }))
      .filter((p) => p.phrases > 0),
  );
  return bestSet(zones, apartSecOf(durationSec)).map((p) => p.at);
}

/** Where a wide search listens first, and where next if nobody sings there. */
export function middlePlaces(durationSec: number): number[] {
  const half = windowSecOf(durationSec) / 2;
  return [0.5, 0.4, 0.6].map((share) => Math.min(durationSec - half, Math.max(half, share * durationSec)));
}

/**
 * The windows that test whether the sound is [offsetSec] late, besides the one
 * around [middleSec]: lyrics worth hearing near the start and the end, listened
 * to where they would be sung. Places whose sound is outside the song or too
 * near the middle window are left out first and the richest is chosen after, so
 * a stretch with one usable place left keeps it. A window in [heard] that
 * serves is taken again before a new one.
 */
export function testWindows(target: Target, durationSec: number, offsetSec: number, middleSec: number, heard: readonly number[] = [], atMost?: number): number[] {
  const room = roomFor(target, durationSec, atMost);
  if (room < 2) return [];
  const windowSec = windowSecOf(durationSec);
  const apart = apartSecOf(durationSec);
  const first = windowSec / 2;
  const last = durationSec - windowSec / 2;
  const useful = usefulPhrases(target, windowSec);
  const usable = (at: number) => at >= first - EPS && at <= last + EPS && Math.abs(at - middleSec) >= apart - EPS;
  const places = ([from, to]: Zone): Place[] =>
    placesIn(from * durationSec, to * durationSec, [first, last, middleSec - apart, middleSec + apart].map((at) => at - offsetSec))
      .map((lyricsAt) => ({ at: lyricsAt + offsetSec, phrases: useful(lyricsAt) }))
      .filter((p) => usable(p.at) && p.phrases > 0);
  const again = ([from, to]: Zone): Place[] =>
    heard
      .map((at) => ({ at, lyricsAt: at - offsetSec }))
      .filter(({ at, lyricsAt }) => usable(at) && lyricsAt >= from * durationSec - EPS && lyricsAt <= to * durationSec + EPS)
      .map(({ at, lyricsAt }) => ({ at, phrases: useful(lyricsAt) }))
      .filter((p) => p.phrases > 0)
      .sort((a, b) => a.at - b.at);
  const zones = [ZONES[room]![0]!, ZONES[room]!.at(-1)!].map((zone) => {
    const known = again(zone);
    return known.length ? known : places(zone);
  });
  return bestSet(zones, apart).map((p) => p.at);
}
