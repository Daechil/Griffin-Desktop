/**
 * Whether found lyrics are timed to the recording that is playing. Both apps
 * hold a provider's stated length against the song's by the same steps.
 */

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
