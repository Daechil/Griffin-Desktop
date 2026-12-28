import type { LyricLine } from '@/lyrics/model';
import type { LyricsResult, LyricsResultSource } from '@/lyrics/repository';

/**
 * Some providers never say which cut their words are timed to, so a length
 * cannot show that it is another one (lyricsFit.ts). What the others answered
 * can: words that all come many seconds before or after theirs are doubted.
 * Anything short of that leaves the words alone. The Android app is to keep the
 * same numbers.
 */

/** Timed to this very song: by its video's id, or asked for by its length. */
const FITS_BY_ITSELF: readonly LyricsResultSource[] = ['youtube-captions', 'youtube-music', 'lrclib'];
const fits = (r: LyricsResult) => !!r.matchedDurationSec || FITS_BY_ITSELF.includes(r.source);

/** Lines the two must have in common to be compared: this many, and this share of the shorter one's. */
const MIN_COMMON = 6;
const MIN_COMMON_SHARE = 0.3;
/** Middle differences up to here are the same cut, timed by another hand. */
const NEAR_MS = 3000;
/** From here on it is another cut, once most lines are off the same way. */
const FAR_MS = 6000;
const OFF_SHARE = 0.75;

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

/** Whether two answers are timed to one cut, or to two; null when they do not tell. */
function sameCut(a: LyricsResult, b: LyricsResult): boolean | null {
  const [mine, theirs] = [sungLines(a.lines), sungLines(b.lines)];
  const off = differences(mine, theirs).sort((x, y) => x - y);
  if (off.length < MIN_COMMON || off.length < MIN_COMMON_SHARE * Math.min(mine.length, theirs.length)) return null;
  const middle = off[off.length >> 1]!;
  if (Math.abs(middle) <= NEAR_MS) return true;
  const sameWay = off.filter((ms) => ms * Math.sign(middle) > NEAR_MS).length;
  return Math.abs(middle) >= FAR_MS && sameWay >= OFF_SHARE * off.length ? false : null;
}

/** Another cut's: nobody's times are like these, and either words known to fit or two that agree are far from them. */
function isAnotherCut(found: LyricsResult, others: readonly LyricsResult[]): boolean {
  const verdicts = others.map((other) => sameCut(found, other));
  if (verdicts.includes(true)) return false;
  const far = others.filter((_, i) => verdicts[i] === false);
  return far.some(fits) || far.some((a, i) => far.slice(i + 1).some((b) => sameCut(a, b)));
}

/** How long the others may hold up the words. */
const WAIT_MS = 2500;

/**
 * [found] once the [racing] lookups that are under way have been heard, marked
 * where they show it to be another cut's. One that agrees ends the wait.
 */
export function crossChecked(
  found: LyricsResult | null,
  racing: readonly { job: Promise<LyricsResult | null> | null }[],
  durationMs: number,
): Promise<LyricsResult | null> {
  if (!found?.synced || found.timingSuspect || fits(found) || !(durationMs > 0)) return Promise.resolve(found);
  return new Promise((resolve) => {
    const others: LyricsResult[] = [];
    const decide = () => {
      clearTimeout(timer);
      resolve(isAnotherCut(found, others) ? { ...found, timingSuspect: true } : found);
    };
    const timer = setTimeout(decide, WAIT_MS);
    const jobs = racing.flatMap((r) => r.job ?? []);
    let left = jobs.length;
    for (const job of jobs) {
      void job.then((other) => {
        const counts = !!other?.synced && !other.timingSuspect && other.source !== found.source;
        if (counts) others.push(other);
        if (--left === 0 || (counts && sameCut(found, other))) decide();
      });
    }
  });
}
