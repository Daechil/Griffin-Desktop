import type { LyricLine } from '@/lyrics/model';
import type { LyricsResult, LyricsResultSource } from '@/lyrics/repository';

/**
 * Some providers never say which cut their words are timed to, so a length
 * cannot show that it is another one (lyricsFit.ts). What the others answered
 * can: words that all come many seconds before or after theirs are doubted.
 * Anything short of that leaves the words alone. LyricsCrossCheck.kt on the
 * phone goes by the same numbers.
 */

/** From here on the same lines are another cut's. Right answers were seen up to 5.8 s apart. */
const FAR_MS = 8000;
/** No further apart than this, two answers are timed to one cut. */
const NEAR_MS = 3000;

/** Lines the two must have in common to be compared: this many, and this share of the shorter one's. */
const MIN_COMMON = 5;
const MIN_COMMON_SHARE = 0.25;
/** They are moved alike if this share of them is this near the middle one. */
const ALIKE_MS = 2500;
const ALIKE_SHARE = 0.7;
/** Within this of each other nearly everywhere, two answers are one document from two hosts. */
const SAME_MS = 20;
const SAME_SHARE = 0.9;
/** More lines than any song has: a long video's captions, which would hold up the page. */
const MAX_LINES = 500;

/** Asked by the id of the video that plays. */
const BY_VIDEO: readonly LyricsResultSource[] = ['youtube-captions', 'youtube-music'];
/** A length further off than this can be another cut's, even under the same names (lyricsFit.ts lets those pass up to 6 s). */
const RIGHT_LENGTH_MS = 3000;

/** The times of [r] are this song's: its video's own, or of a cut as long as it. */
const isTimedRight = (r: LyricsResult, durationMs: number) =>
  BY_VIDEO.includes(r.source) || (!!r.matchedDurationSec && Math.abs(durationMs - r.matchedDurationSec * 1000) <= RIGHT_LENGTH_MS);

/** Letters and digits alone: providers differ in spaces, capitals and marks. */
const plain = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const sungLines = (lines: readonly LyricLine[]) => lines.map((l) => ({ ms: l.timeMs, text: plain(l.text) })).filter((l) => l.text);

/** How much later each line of [b] is than the same line of [a], over the most lines both have in one order. */
function differences(a: ReturnType<typeof sungLines>, b: ReturnType<typeof sungLines>): number[] {
  /** By place in each, how many lines the rest of the two have in common. */
  const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i]![j] = a[i]!.text === b[j]!.text ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const out: number[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i]!.text === b[j]!.text) out.push(b[j++]!.ms - a[i++]!.ms);
    else if (common[i + 1]![j]! >= common[i]![j + 1]!) i++;
    else j++;
  }
  return out;
}

/** How much later one answer has the lines both have. */
interface Shift {
  /** By the middle one. */
  ms: number;
  isCopy: boolean;
}

/** Null where too few lines are common to both, or they are not moved alike. */
function shiftOf(a: LyricsResult, b: LyricsResult): Shift | null {
  const [mine, theirs] = [sungLines(a.lines), sungLines(b.lines)];
  if (Math.max(mine.length, theirs.length) > MAX_LINES) return null;
  const off = differences(mine, theirs).sort((x, y) => x - y);
  if (off.length < MIN_COMMON || off.length < MIN_COMMON_SHARE * Math.min(mine.length, theirs.length)) return null;
  const middle = off[off.length >> 1]!;
  if (off.filter((ms) => Math.abs(ms - middle) <= ALIKE_MS).length < ALIKE_SHARE * off.length) return null;
  return { ms: middle, isCopy: off.filter((ms) => Math.abs(ms) <= SAME_MS).length >= SAME_SHARE * off.length };
}

/** Another answer, and how it lies to the words in question. */
interface Other {
  result: LyricsResult;
  shift: Shift;
  isRight: boolean;
}

/** Speaks for the words: one that is right and not far from them, or anyone else who has their times and did not merely copy them. */
const agrees = ({ shift, isRight }: Other) => (isRight ? Math.abs(shift.ms) < FAR_MS : Math.abs(shift.ms) <= NEAR_MS && !shift.isCopy);

/** Another cut's: nobody speaks for them, and either words known to be right or two that agree, and are not one document, are far from them. */
function isAnotherCut(others: readonly Other[]): boolean {
  if (others.some(agrees)) return false;
  const far = others.filter(({ shift }) => Math.abs(shift.ms) >= FAR_MS);
  const agree = (a: Other, b: Other) => {
    const shift = shiftOf(a.result, b.result);
    return !!shift && Math.abs(shift.ms) <= NEAR_MS && !shift.isCopy;
  };
  return far.some((o) => o.isRight) || far.some((a, i) => far.slice(i + 1).some((b) => agree(a, b)));
}

/** How long the others may hold up a lookup, for all of its words together. */
const WAIT_MS = 3000;

/**
 * For one lookup, whose answers are [racing]: gives back what was found once
 * the others under way have been heard, marked where they show it to be
 * another cut's. One that speaks for it ends the wait.
 */
export function crossCheck(racing: readonly { job: Promise<LyricsResult | null> | null }[], durationMs: number) {
  const jobs = racing.flatMap((r) => r.job ?? []);
  /** When the waiting is over, once it has begun. */
  let until: number | null = null;
  return (found: LyricsResult | null): Promise<LyricsResult | null> => {
    const statesNothing = !!found?.synced && !found.timingSuspect && !found.matchedDurationSec && !BY_VIDEO.includes(found.source);
    if (!statesNothing || !(durationMs > 0) || !jobs.length) return Promise.resolve(found);
    until ??= performance.now() + WAIT_MS;
    const leftMs = Math.max(0, until - performance.now());
    return new Promise((resolve) => {
      const others: Other[] = [];
      const decide = () => {
        clearTimeout(timer);
        resolve(isAnotherCut(others) ? { ...found, timingSuspect: true } : found);
      };
      // Even with no time left, those that have answered already are heard first.
      const timer = setTimeout(decide, leftMs);
      let left = jobs.length;
      for (const job of jobs) {
        void job.then((result) => {
          const shift = result?.synced && !result.timingSuspect && result.source !== found.source ? shiftOf(found, result) : null;
          const other = result && shift && { result, shift, isRight: isTimedRight(result, durationMs) };
          if (other) others.push(other);
          if (--left === 0 || (other && agrees(other))) decide();
        });
      }
    });
  };
}
