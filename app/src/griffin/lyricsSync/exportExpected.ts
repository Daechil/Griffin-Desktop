import { appliedOffsetMs, songOffset, type CarriedOver, type SongSyncRecord } from './offsets';

/** Everything the words may have been moved by when the listener said "now it fits". */
export interface HandSetOffsets {
  globalMs: number;
  record: SongSyncRecord | undefined;
  carry?: CarriedOver | null;
  /** The floating lyrics window's own extra (Android). Named here to be left out: it says nothing about the song. */
  floatingMs?: number;
}

/** What a benchmark song's lyrics really have to be moved by. Positive: words come later. */
export interface ExpectedOffset {
  globalMs: number;
  songMs: number;
  /** [globalMs] + [songMs]. */
  expectedMs: number;
}

/**
 * The right answer for one benchmark song, from what was set by hand. It holds
 * for the sound and the lyrics it was set on. The automatic value is never part
 * of it, since it is what the answer is to judge. ExpectedOffsetExport.kt gives
 * the same.
 */
export function exportExpected({ globalMs, record, carry }: HandSetOffsets): ExpectedOffset {
  const manual: SongSyncRecord | undefined = record?.manual && { v: 1, trackKey: record.trackKey, manual: record.manual };
  // No sound and no lyrics named: the value as it was set, with no difference claimed.
  const { songMs } = songOffset(manual, { audioKey: null, lyricsId: null, autoEnabled: false, carry });
  const global = appliedOffsetMs({ globalMs, songMs: 0 });
  return { globalMs: global, songMs, expectedMs: global + songMs };
}
