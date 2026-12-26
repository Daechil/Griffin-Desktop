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
const MIN_SONG_SEC = 30;
const MIN_LINES = 6;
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

/** The same, or 0 where the lyrics around it are too few or too full to be told apart. */
function usefulPhrases(target: Target, centerSec: number, windowSec: number): number {
  const phrases = phrasesAround(target, centerSec, windowSec);
  if (phrases < MIN_PHRASES) return 0;
  const from = frameOf(centerSec - windowSec / 2);
  const length = frameOf(windowSec);
  let sung = 0;
  for (let f = Math.max(0, from); f < Math.min(target.frames, from + length); f++) sung += target.sung[f]!;
  const share = sung / length;
  return share >= SUNG_SHARE_MIN && share <= SUNG_SHARE_MAX ? phrases : 0;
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

/** One place from each zone or none, far enough apart: as many as can be, then the most phrases, then the earliest. */
function bestSet(zones: readonly (readonly Place[])[], apart: number): Place[] {
  let best: Place[] = [];
  let bestPhrases = 0;
  const pick = (zone: number, chosen: Place[], phrases: number) => {
    if (zone === zones.length) {
      if (chosen.length > best.length || (chosen.length === best.length && phrases > bestPhrases)) {
        best = chosen;
        bestPhrases = phrases;
      }
      return;
    }
    for (const place of zones[zone]!) {
      if (chosen.every((c) => Math.abs(c.at - place.at) >= apart - EPS)) pick(zone + 1, [...chosen, place], phrases + place.phrases);
    }
    pick(zone + 1, chosen, phrases);
  };
  pick(0, [], 0);
  return best;
}

/** The middles of the windows to hear. Their number is what the song is judged by (K). */
export function placeWindows(target: Target, durationSec: number, atMost?: number): number[] {
  const room = roomFor(target, durationSec, atMost);
  const windowSec = windowSecOf(durationSec);
  const zones = (ZONES[room] ?? []).map(([from, to]) =>
    placesIn(Math.max(from * durationSec, windowSec / 2), Math.min(to * durationSec, durationSec - windowSec / 2), [durationSec / 2])
      .map((at) => ({ at, phrases: usefulPhrases(target, at, windowSec) }))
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
  const usable = (at: number) => at >= first - EPS && at <= last + EPS && Math.abs(at - middleSec) >= apart - EPS;
  const places = ([from, to]: Zone): Place[] =>
    placesIn(from * durationSec, to * durationSec, [first, last, middleSec - apart, middleSec + apart].map((at) => at - offsetSec))
      .map((lyricsAt) => ({ at: lyricsAt + offsetSec, phrases: usefulPhrases(target, lyricsAt, windowSec) }))
      .filter((p) => usable(p.at) && p.phrases > 0);
  const again = ([from, to]: Zone): Place[] =>
    heard
      .map((at) => ({ at, lyricsAt: at - offsetSec }))
      .filter(({ at, lyricsAt }) => usable(at) && lyricsAt >= from * durationSec - EPS && lyricsAt <= to * durationSec + EPS)
      .map(({ at, lyricsAt }) => ({ at, phrases: usefulPhrases(target, lyricsAt, windowSec) }))
      .filter((p) => p.phrases > 0)
      .sort((a, b) => a.at - b.at);
  const zones = [ZONES[room]![0]!, ZONES[room]!.at(-1)!].map((zone) => {
    const known = again(zone);
    return known.length ? known : places(zone);
  });
  return bestSet(zones, apart).map((p) => p.at);
}
