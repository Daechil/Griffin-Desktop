import { isPortable } from '@bitchord/shared/connect';
import { useConnect } from '@/connect/session';
import { queryClient } from '@/lib/queryClient';
import type { LyricLine } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { useKaraoke } from '@/playback/karaoke/store';
import { trackLog } from '@/playback/trackLog';
import { getAudio, isRemote, usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { roomFor } from './align/spans';
import { buildTarget } from './align/target';
import { MAX_SONG_SEC } from './align/whole';
import { useAudioIdentity, youtubeKey } from './audioIdentity';
import { lyricsIdOf } from './lyricsId';
import { modelGate } from './modelGate';
import { sameAudioKey, type SongSyncRecord } from './offsets';
import { songRecord } from './store';
import { videoPair } from './videoPair';

/**
 * When a song's lyrics are measured against its sound, and when that stops.
 * It has to go unnoticed: one song at a time, never beside AutoMix's analyzer
 * or Karaoke, and gone as soon as the song is. How to measure, and what
 * becomes of it, is up to whoever starts this.
 */

/** The number of this method on this platform: formula, thresholds and biases. Any change to them raises it. Android counts its own. */
export const ALGO = 3;

const TICK_MS = 500;
const LISTENED_MS = 30_000;
const HOUR_MS = 60 * 60_000;
/** Songs begun in any hour: each may cost a download of 4 to 5 MB. */
const PER_HOUR = 30;
const PER_HOUR_ON_BATTERY = 10;
/** Once, and once more if it was interrupted. */
const MAX_TRIES = 2;

/** One song to measure. What is measured is always YouTube's sound, also while an addon's plays. */
export interface Job {
  trackId: string;
  durationSec: number;
  /** The key of the sound that plays; null when it is unknown. */
  playing: string | null;
  /** The lyrics as looked up, before any value is applied to them. */
  lines: readonly LyricLine[];
  lyricsId: string;
  /** The lyrics may be far off: times in doubt, or a song's own under its music video. */
  wide: boolean;
}

export interface RunnerOptions<T> {
  enabled: () => boolean;
  /** Measures songs that were set by hand too: that value is what the result is held against. */
  observing: boolean;
  /** Has to reject soon after [signal] is aborted, with its worker gone. */
  measure: (job: Job, signal: AbortSignal) => Promise<T>;
  /** Only called with a whole result, of the song still playing. */
  keep: (job: Job, result: T) => void;
}

/** Whether measuring YouTube's sound of a song against [lyricsId] could say anything that is not known, or not wanted. */
export function isDue(record: SongSyncRecord | undefined, trackKey: string, lyricsId: string, observing: boolean): boolean {
  if (!record) return true;
  if (record.autoOff || (record.manual && !observing)) return false;
  /** YouTube's sound, or one whose difference from it is known. */
  const same = (audioKey: string) => sameAudioKey(audioKey, youtubeKey(trackKey)) || !!record.deltas?.some((d) => sameAudioKey(d.toAudio, audioKey));
  return ![record.auto, ...(record.rejects ?? [])].some((r) => r && r.algo === ALGO && r.lyricsId === lyricsId && same(r.audioKey));
}

/** Whether a lyrics view is on screen. */
export function lyricsOpen(): boolean {
  const { fullScreen, fullScreenPanel, sidePanel } = useUi.getState();
  return (fullScreen ? fullScreenPanel : sidePanel) === 'lyrics';
}

/** The lyrics that views of the song are drawing right now. */
export const shownLyrics = (trackId: string) =>
  queryClient.getQueryCache().findAll({ queryKey: ['lyrics', trackId], type: 'active' })[0]?.state.data as LyricsResult | null | undefined;

/** The song that plays on this computer, as something to measure. Null when it is not one, or not yet. */
function currentJob(): Job | null {
  const { nowPlaying, queue, index } = usePlayer.getState();
  const mode = nowPlaying?.stream?.mode;
  // A file on this computer would have to be measured itself, which nothing here can do yet.
  if (!nowPlaying || !mode || mode === 'local' || !isPortable(nowPlaying.videoId)) return null;
  const trackId = nowPlaying.videoId;
  const lyrics = shownLyrics(trackId);
  const lyricsId = lyrics?.synced ? lyricsIdOf(lyrics.lines) : null;
  if (!lyrics || !lyricsId) return null;
  const identity = useAudioIdentity.getState();
  const playing = identity.trackId === trackId ? identity.audioKey : null;
  // The queue's length is YouTube's, in whole seconds; the element's is exact, but its own sound's.
  const exact = playing === youtubeKey(trackId) ? (getAudio()?.duration ?? NaN) : NaN;
  const durationSec = Number.isFinite(exact) && exact > 0 ? exact : nowPlaying.durationSec;
  const only = lyrics.source === 'local' ? undefined : lyrics.source;
  const mayBeVideo = !!videoPair(queue[index]?.track ?? null, trackId, durationSec, { only, songAudio: mode === 'addon' }).throughSong;
  return { trackId, durationSec, playing, lines: lyrics.lines, lyricsId, wide: !!lyrics.timingSuspect || (mayBeVideo && !lyrics.retimed) };
}

/** Live, as the browser gives it: asking again leaves it until there is another answer. Null while unknown, which counts as running on it. */
let battery: { charging: boolean } | null = null;
export function askBattery(): void {
  const asked = (navigator as { getBattery?: () => Promise<{ charging: boolean }> }).getBattery?.();
  void Promise.resolve(asked ?? null).then(
    (b) => (battery = b),
    () => (battery = null),
  );
}

/** When the measurements of the last hour were begun, those of delta/deltaRunner.ts too. */
let begun: number[] = [];
export const countBegun = () => void begun.push(Date.now());

export function withinLimit(now: number): boolean {
  begun = begun.filter((at) => now - at < HOUR_MS);
  return begun.length < (battery?.charging ? PER_HOUR : PER_HOUR_ON_BATTERY);
}

/** Starts watching what plays; returns what ends it, and any measurement with it. */
export function startRunner<T>({ enabled, observing, measure, keep }: RunnerOptions<T>): () => void {
  askBattery();
  /** One playing of one song; [tries] by the lyrics they were made with. */
  let play = { trackId: '', listenedMs: 0, tries: new Map<string, number>() };
  let running: { job: Job; stopping: AbortController } | null = null;
  let lastTick = Date.now();

  /** Ends the measurement once its song is left, or something came up that it must not run beside. */
  const watch = () => {
    if (!running) return;
    const isSame = usePlayer.getState().nowPlaying?.videoId === running.job.trackId;
    if (!isSame || !enabled() || isRemote() || useKaraoke.getState().on) running.stopping.abort();
  };

  const run = async (job: Job) => {
    const stopping = new AbortController();
    const release = modelGate.enter(() => stopping.abort());
    if (!release) return;
    const { tries } = play;
    tries.set(job.lyricsId, (tries.get(job.lyricsId) ?? 0) + 1);
    countBegun();
    running = { job, stopping };
    try {
      const result = await measure(job, stopping.signal);
      if (stopping.signal.aborted) return;
      tries.set(job.lyricsId, MAX_TRIES);
      keep(job, result);
    } catch (error) {
      if (stopping.signal.aborted) return;
      tries.set(job.lyricsId, MAX_TRIES);
      // The kind of error only: its message may hold an address.
      trackLog.d(`lyrics measurement failed: ${error instanceof Error ? error.name : 'unknown'}`, job.trackId);
    } finally {
      running = null;
      release();
    }
  };

  const tick = () => {
    const now = Date.now();
    const passed = Math.min(Math.max(0, now - lastTick), 2 * TICK_MS); // the computer may have slept
    lastTick = now;
    const { nowPlaying, status } = usePlayer.getState();
    const trackId = nowPlaying?.videoId ?? '';
    const isPlaying = status === 'playing' && !isRemote();
    if (trackId !== play.trackId) play = { trackId, listenedMs: 0, tries: new Map() };
    else if (isPlaying) play.listenedMs += passed;

    watch();
    if (running) {
      // Other lyrics are another question. None at all only means that no view is open any more.
      const lines = shownLyrics(trackId)?.lines;
      if (lines && lines !== running.job.lines && lyricsIdOf(lines) !== running.job.lyricsId) running.stopping.abort();
      return;
    }
    if (!isPlaying || play.listenedMs <= LISTENED_MS || !enabled() || !lyricsOpen() || useKaraoke.getState().on || !withinLimit(now)) return;
    const job = currentJob();
    if (!job || !(job.durationSec > 0) || (play.tries.get(job.lyricsId) ?? 0) >= MAX_TRIES) return;
    if (!isDue(songRecord(trackId), trackId, job.lyricsId, observing)) return;
    const target = buildTarget(job.lines, job.durationSec);
    if (!target || !roomFor(target, job.durationSec) || job.durationSec > MAX_SONG_SEC) {
      play.tries.set(job.lyricsId, MAX_TRIES); // too short, too long, or too few lines: that will not change
      return;
    }
    void run(job);
  };

  const timer = setInterval(tick, TICK_MS);
  const unsubscribe = [usePlayer, useKaraoke, useConnect].map((store) => store.subscribe(watch));
  return () => {
    clearInterval(timer);
    for (const off of unsubscribe) off();
    running?.stopping.abort();
  };
}
