import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { useConnect } from '@/connect/session';
import type { LyricLine } from '@/lyrics/model';
import { useLyricsSettings } from '@/lyrics/settings';
import { isRemote } from '@/state/player';
import { useAudioIdentity } from './audioIdentity';
import { useDeltaHold } from './delta/deltaRunner';
import { lyricsIdOf } from './lyricsId';
import { appliedOffsetMs, songOffset, type SongOffset, type SyncNow } from './offsets';
import { songRecord, useAutoSync, useSyncRecords } from './store';

/** The lyrics last drawn and the song they are for: what a manual value is set against. */
export const useShownLyrics = create<{ trackId: string | null; lyricsId: string | null }>()(() => ({ trackId: null, lyricsId: null }));

export interface AppliedOffset {
  /** What the words are moved by. */
  ms: number;
  globalMs: number;
  song: SongOffset;
  now: SyncNow;
}

/** The value in force at this instant, straight from the stores in memory. */
export function readAppliedOffset(trackId: string, lyricsId: string | null): AppliedOffset {
  const globalMs = useLyricsSettings.getState().offsetMs;
  // A phone's sound comes out of the phone: what was set for this computer's does not apply.
  const sound = useAudioIdentity.getState();
  const audioKey = sound.trackId === trackId && !isRemote() ? sound.audioKey : null;
  const now: SyncNow = {
    audioKey,
    lyricsId,
    autoEnabled: useAutoSync.getState().on,
    measuring: audioKey !== null && useDeltaHold.getState().trackId === trackId,
  };
  const record = songRecord(trackId);
  const song = songOffset(record && !isRemote() ? record : undefined, now);
  return { ms: appliedOffsetMs({ globalMs, songMs: song.songMs }), globalMs, song, now };
}

/** Renders again when a part of [readAppliedOffset] changes, which held words get no frame to notice. */
function useWhatApplies(trackId: string) {
  useLyricsSettings((s) => s.offsetMs);
  useSyncRecords((s) => s.records.get(trackId));
  useAudioIdentity((s) => (s.trackId === trackId ? s.audioKey : null));
  useDeltaHold((s) => s.trackId === trackId);
  useAutoSync((s) => s.on);
  useConnect((s) => s.remote); // what isRemote() goes by
}

/** [readAppliedOffset] for components. */
export function useAppliedOffset(trackId: string): AppliedOffset {
  useWhatApplies(trackId);
  const lyricsId = useShownLyrics((s) => (s.trackId === trackId ? s.lyricsId : null));
  return readAppliedOffset(trackId, lyricsId);
}

/**
 * The applied value for a lyrics view, as refs its frame loop can read.
 * `offsetRef.current` is read from the stores each time, never from the last
 * render, so it belongs to the same frame as the playhead read beside it. The
 * read that finds a new value also moves `offsetEpochRef` on: add that to the
 * clock's `discontinuity`, reading it after the offset, and the clock takes
 * the change as a jump on that very frame instead of steering slowly to it.
 * [lines] are the ones looked up, not what presentLyrics left of them.
 */
export function useEffectiveOffset(trackId: string, lines: readonly LyricLine[]) {
  const lyricsId = useMemo(() => lyricsIdOf(lines), [lines]);
  const shown = useRef({ trackId, lyricsId });
  shown.current = { trackId, lyricsId };

  const [refs] = useState(() => {
    const read = () => readAppliedOffset(shown.current.trackId, shown.current.lyricsId).ms;
    let last = read();
    let epoch = 0;
    return {
      offsetRef: {
        get current() {
          const ms = read();
          if (ms !== last) {
            last = ms;
            epoch += 1;
          }
          return ms;
        },
      },
      offsetEpochRef: {
        get current() {
          return epoch;
        },
      },
    };
  });

  useEffect(() => useShownLyrics.setState({ trackId, lyricsId }), [trackId, lyricsId]);

  useWhatApplies(trackId);
  return { ...refs, offsetMs: readAppliedOffset(trackId, lyricsId).ms };
}
