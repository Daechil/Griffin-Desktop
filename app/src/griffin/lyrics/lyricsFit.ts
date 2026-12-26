import { endMs, isGap, type LyricLine } from '@/lyrics/model';
import type { LyricsResult, LyricsResultSource } from '@/lyrics/repository';

/**
 * Whether found lyrics are timed to the recording that is playing. Both apps
 * hold a provider's stated length against the song's by the same steps.
 */

declare module '@/lyrics/repository' {
  interface LyricsResult {
    /**
     * The words are probably timed to another cut. Their times are all still here:
     * presentLyrics takes them off for the screen, and nothing may be written to a
     * file or planned from them.
     */
    timingSuspect?: boolean;
    /** The length of the cut the provider timed them to, where it said. */
    matchedDurationSec?: number;
  }
}

export type Fit = 'right' | 'suspect' | 'wrong';

/** What a provider said about the cut its words are timed to. */
export interface StatedCut {
  /** That cut's own length. */
  matchedDurationSec?: number;
  /** Its title and artists are the song's, letter for letter. */
  matchedExactly?: boolean;
}

const RIGHT_MS = 3000;
const RIGHT_FOR_SAME_NAMES_MS = 6000;
const SUSPECT_MS = 10_000;

/**
 * A stated length held against the song's. Past 10 s a search by name found
 * another recording, while a document asked for by its recording is only
 * doubted. A length nobody knows says nothing against the words.
 */
export function lengthFit(
  durationMs: number,
  statedSec: number | null | undefined,
  { exactly = false, byRecording = false }: { exactly?: boolean; byRecording?: boolean } = {},
): Fit {
  if (!(durationMs > 0) || !statedSec || !(statedSec > 0)) return 'right';
  const gap = Math.round(Math.abs(durationMs - statedSec * 1000));
  if (gap <= RIGHT_MS || (exactly && gap <= RIGHT_FOR_SAME_NAMES_MS)) return 'right';
  return gap <= SUSPECT_MS || byRecording ? 'suspect' : 'wrong';
}

/** A last line that starts this long after the song ended was timed to a longer cut. */
const PAST_END_MS = 2000;

/** Whether a line starts after the song has ended. */
export const runsPast = (lines: readonly LyricLine[], durationMs: number) =>
  durationMs > 0 && lines.some((l) => !isGap(l) && l.timeMs > durationMs + PAST_END_MS);

/** A song this long, with no more lines than these, all sung by then, came with a document that broke off. */
const LONG_SONG_MS = 90_000;
const FEW_LINES = 3;
const BARELY_BEGUN_MS = 3000;

/** Whether the words stop as the song starts. A single line may be a word called out over an instrumental, so it is left alone. */
const breaksOff = (lines: readonly LyricLine[], durationMs: number) => {
  if (durationMs < LONG_SONG_MS) return false;
  const sung = lines.filter((l) => !isGap(l));
  return sung.length > 1 && sung.length <= FEW_LINES && sung.every((l) => endMs(l) <= BARELY_BEGUN_MS);
};

const cannotFit = (lines: readonly LyricLine[], durationMs: number) => runsPast(lines, durationMs) || breaksOff(lines, durationMs);

/** Asked by the id of the video that plays: whatever they answer is timed to it. */
const BY_VIDEO: readonly LyricsResultSource[] = ['youtube-captions', 'youtube-music'];
/** Asked by ISRC once it is known, not by name. */
const BY_RECORDING: readonly LyricsResultSource[] = ['lrc-red', 'bini'];

const suspectIf = (suspect: boolean, result: LyricsResult): LyricsResult => (suspect && result.synced ? { ...result, timingSuspect: true } : result);

/** A provider's words, marked where their times are doubtful; null when they are another recording's. */
export function judged(result: LyricsResult, cut: StatedCut, song: { durationMs: number; isrc: string | null }): LyricsResult | null {
  if (BY_VIDEO.includes(result.source)) return result;
  const seconds = cut.matchedDurationSec;
  const fit = lengthFit(song.durationMs, seconds, { exactly: cut.matchedExactly, byRecording: !!song.isrc && BY_RECORDING.includes(result.source) });
  if (fit === 'wrong') return null;
  return suspectIf(fit === 'suspect' || cannotFit(result.lines, song.durationMs), seconds ? { ...result, matchedDurationSec: seconds } : result);
}

/** Words no provider stated a length for, a saved file's or a phone's: only their own lines tell. */
export function heldToLength<T extends LyricsResult | null | undefined>(result: T, durationMs: number): T | LyricsResult {
  if (!result || BY_VIDEO.includes(result.source)) return result;
  return suspectIf(cannotFit(result.lines, durationMs), result);
}

export const isRight = (result: LyricsResult | null | undefined) => !!result && !result.timingSuspect;

/** The first answer, unless a later one is right where it was not. */
export const betterOf = (first: LyricsResult | null, later: LyricsResult | null) => (isRight(first) || !isRight(later) ? (first ?? later) : later);
