import { normalizeLyricsOffsetMs } from '@/lyrics/settings';
import type { Evidence } from './measure';

/**
 * How far one song's lyrics are moved, and why. The Android app keeps the same
 * rules; syncOffsets12Cells.fixture.json holds both to the same answers.
 *
 *   lyric time  = playback position − applied value   (positive: words come later)
 *   seek target = line time + applied value
 *   applied     = global + device + song
 *
 * Pure: nothing here reads a store, a clock or a setting.
 */

/** Set by hand. Its worth is `ms` + `baseMs`, plus what was carried over from the global value. */
export interface ManualSync {
  /** What the slider was moved by: 0.1 s steps, ±10 s. */
  ms: number;
  /** The accepted large proposal the slider was moved on top of; 0 otherwise. Belongs to [lyricsId]. */
  baseMs: number;
  /** Older than [CarriedOver.epoch]: the carried amount is still to be added. */
  epoch: number;
  /** The lyrics on screen when it was set; null when none were known. */
  lyricsId: string | null;
  /** The sound playing when it was set; absent until sounds are told apart. */
  audioKey?: string;
  setAt: number;
}

/** The last measurement of the song. */
export interface AutoSync {
  ms: number;
  audioKey: string;
  lyricsId: string;
  /** The method's number: formula, thresholds and platform. */
  algo: number;
  kind: 'constant' | 'verified' | 'inconsistent' | 'unsure';
  state: 'recorded' | 'applied' | 'proposed' | 'accepted' | 'rejected';
  confidence: number;
  at: number;
  /** What it went by, to be judged again by other thresholds. No value is worked out from it here. */
  evidence?: Evidence;
}

/** A measurement the user threw away: not to come back under the same three. */
export type RejectedSync = Pick<AutoSync, 'algo' | 'audioKey' | 'lyricsId'>;

/** The same sound is at `p` in the YouTube original and at `p + ms` in [toAudio]. */
export interface AudioDelta {
  toAudio: string;
  ms: number;
  confidence: number;
  algo: number;
  at: number;
  /** Two playings of the song agreed on it. */
  verified: boolean;
  /** The playing before this one had found another. Absent otherwise. */
  disputed?: true;
}

/** All that is kept of a song: numbers and ids, never sound or words. */
export interface SongSyncRecord {
  v: 1;
  /** The queue's id for the song. */
  trackKey: string;
  manual?: ManualSync;
  autoOff?: boolean;
  auto?: AutoSync;
  rejects?: RejectedSync[];
  deltas?: AudioDelta[];
}

/** A former global value moved into every manual value set before [epoch]. */
export interface CarriedOver {
  epoch: number;
  ms: number;
}

/** What is playing and shown right now. */
export interface SyncNow {
  /** Null when unknown: then no difference is claimed for a manual value, and an automatic one rests. */
  audioKey: string | null;
  lyricsId: string | null;
  autoEnabled: boolean;
  carry?: CarriedOver | null;
  /** The difference between the two sounds is being measured this moment: the automatic value holds meanwhile. */
  measuring?: boolean;
}

export interface SongOffset {
  songMs: number;
  source: 'manual' | 'auto' | 'none';
  /** The row of the design's table that applied; null when there was no value to place. */
  cell: number | null;
  /** The manual value was set against something else than what is here now. */
  notice: 'otherLyrics' | 'otherAudio' | null;
}

export const SONG_OFFSET_STEP_MS = 100;
export const MAX_MANUAL_MS = 10_000;
const MAX_APPLIED_AUTO_MS = 6_000;
const MAX_ACCEPTED_AUTO_MS = 45_000;

// `|| 0` keeps −0 out of stored values and comparisons.
const roundTo = (value: number, step: number) => Math.round(value / step) * step || 0;
const within = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/** Each layer is held to its own range before it gets here or on the way in; their sum is not. */
export function appliedOffsetMs({ globalMs, deviceMs = 0, songMs }: { globalMs: number; deviceMs?: number; songMs: number }): number {
  return normalizeLyricsOffsetMs(globalMs) + deviceMs + songMs;
}

const DURATION_KEY = /^(addon:.+):d(\d+)$/;

/** An addon's sound whose track number is unknown, by the length the player really found. */
export const addonDurationKey = (configId: string, durationSec: number) => `addon:${configId}:d${Math.floor(durationSec + 0.5)}`;

/**
 * Whether two keys name the same sound: the only comparison there is, so use
 * nothing else. Lengths may be a second apart, and only within one source: that
 * recognises the same file again, never two sources with similar lengths.
 */
export function sameAudioKey(a: string, b: string): boolean {
  if (a === b) return true;
  const [left, right] = [DURATION_KEY.exec(a), DURATION_KEY.exec(b)];
  return !!left && !!right && left[1] === right[1] && Math.abs(Number(left[2]) - Number(right[2])) <= 1;
}

/** δ(YouTube original → [audioKey]), or null when nobody measured it. */
function fromOriginal(record: SongSyncRecord, audioKey: string): number | null {
  if (sameAudioKey(audioKey, `yt:${record.trackKey}`)) return 0;
  return record.deltas?.find((d) => sameAudioKey(d.toAudio, audioKey))?.ms ?? null;
}

/** δ([from] → [to]): 0 for the same sound, null when unknown. */
function audioDelta(record: SongSyncRecord, from: string, to: string): number | null {
  if (sameAudioKey(from, to)) return 0;
  const [a, b] = [fromOriginal(record, from), fromOriginal(record, to)];
  return a === null || b === null ? null : b - a;
}

/** Applied or accepted, one value for the whole song, not switched off, and not something the user threw away. */
function isActive(record: SongSyncRecord, auto: AutoSync, now: SyncNow): boolean {
  if (!now.autoEnabled || record.autoOff) return false;
  if (auto.kind !== 'constant' && auto.kind !== 'verified') return false;
  if (auto.state !== 'applied' && auto.state !== 'accepted') return false;
  return !record.rejects?.some(
    (r) => r.algo === auto.algo && r.lyricsId === auto.lyricsId && audioDelta(record, r.audioKey, auto.audioKey) !== null,
  );
}

const carriedMs = (epoch: number, carry: CarriedOver | null | undefined) => (carry && epoch < carry.epoch ? carry.ms : 0);

const NONE: SongOffset = { songMs: 0, source: 'none', cell: null, notice: null };

/** The song's own part of the applied value: the manual row of the table if there is one, else the automatic row. */
export function songOffset(record: SongSyncRecord | undefined, now: SyncNow): SongOffset {
  if (!record) return NONE;
  const { manual, auto } = record;

  if (manual) {
    const otherLyrics = manual.lyricsId !== null && now.lyricsId !== null && manual.lyricsId !== now.lyricsId;
    // A value from before sounds were told apart counts as set on this one.
    const compared = manual.audioKey !== undefined && now.audioKey !== null;
    const sameSound = !compared || sameAudioKey(manual.audioKey!, now.audioKey!);
    const delta = compared ? audioDelta(record, manual.audioKey!, now.audioKey!) : 0;
    const moved = within(roundTo(manual.ms, SONG_OFFSET_STEP_MS), MAX_MANUAL_MS) + carriedMs(manual.epoch, now.carry);
    return {
      songMs: moved + (otherLyrics ? 0 : manual.baseMs) + (delta ?? 0),
      source: 'manual',
      cell: (sameSound ? 1 : delta !== null ? 3 : 5) + (otherLyrics ? 1 : 0),
      notice: otherLyrics ? 'otherLyrics' : delta === null ? 'otherAudio' : null,
    };
  }

  if (!auto || !isActive(record, auto, now)) return NONE;
  const sameLyrics = auto.lyricsId === now.lyricsId;
  const sameSound = now.audioKey !== null && sameAudioKey(auto.audioKey, now.audioKey);
  const delta = now.audioKey === null ? null : audioDelta(record, auto.audioKey, now.audioKey);
  const cell = (sameSound ? 7 : delta !== null ? 9 : 11) + (sameLyrics ? 0 : 1);
  if (!sameLyrics || (delta === null && !now.measuring)) return { ...NONE, cell };
  const limit = auto.state === 'accepted' ? MAX_ACCEPTED_AUTO_MS : MAX_APPLIED_AUTO_MS;
  const measured = auto.kind === 'verified' ? 0 : within(roundTo(auto.ms, 10), limit);
  return { songMs: measured + (delta ?? 0), source: 'auto', cell, notice: null };
}

/**
 * The manual value to keep once the slider is put at [songMs], the song's whole
 * value as shown. A base belongs to the lyrics it was accepted for, so saving
 * for others starts again from 0.
 */
export function editedManual(
  previous: ManualSync | undefined,
  songMs: number,
  now: { audioKey: string | null; lyricsId: string | null; setAt: number; carry?: CarriedOver | null },
): ManualSync {
  const otherLyrics = !!previous && previous.lyricsId !== null && now.lyricsId !== null && previous.lyricsId !== now.lyricsId;
  const baseMs = previous && !otherLyrics ? previous.baseMs : 0;
  const epoch = previous?.epoch ?? now.carry?.epoch ?? 0;
  const audioKey = now.audioKey ?? previous?.audioKey;
  return {
    ms: within(roundTo(songMs - baseMs - carriedMs(epoch, now.carry), SONG_OFFSET_STEP_MS), MAX_MANUAL_MS),
    baseMs,
    epoch,
    lyricsId: now.lyricsId ?? previous?.lyricsId ?? null,
    ...(audioKey !== undefined && { audioKey }),
    setAt: now.setAt,
  };
}
