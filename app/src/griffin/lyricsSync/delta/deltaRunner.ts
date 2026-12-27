import { isPortable } from '@bitchord/shared/connect';
import { create } from 'zustand';
import type { ResolvedAddonStream } from '@/addons/resolve';
import { useConnect } from '@/connect/session';
import { desktop } from '@/desktop';
import { useKaraoke } from '@/playback/karaoke/store';
import { trackLog } from '@/playback/trackLog';
import type { LoadedTrack } from '@/playback/youtube/engine';
import { isRemote, usePlayer } from '@/state/player';
import { soundInFront, streamOfSound, useAudioIdentity, youtubeKey, youtubeSeconds } from '../audioIdentity';
import { lyricsIdOf } from '../lyricsId';
import { modelGate } from '../modelGate';
import { sameAudioKey, songOffset, type AudioDelta } from '../offsets';
import { askBattery, countBegun, lyricsOpen, shownLyrics, withinLimit } from '../runner';
import { songRecord, updateDeltas, useAutoSync } from '../store';
import { compareHeads } from './correlate';

/**
 * When a lossless sound is compared with YouTube's own, and what becomes of the
 * answer: the words follow it, and where the song plays never does. This only
 * listens to which sound is in front. Whoever changes that waits for nothing
 * here and hears of nothing that goes wrong here.
 */

/** The number of this method: curve, tests and thresholds. Any change to them raises it. */
export const DELTA_ALGO = 1;

const TICK_MS = 500;
const LISTENED_MS = 30_000;
/** How long an automatic value stays in force without the difference being known. */
const HOLD_MS = 20_000;
const HOLD_WITHIN_SEC = 1;
const GIVE_UP_MS = 60_000;
/** Once a playing, and once more if it was interrupted. */
const MAX_TRIES = 2;
const AGREE_MS = 20;
const KEPT_DELTAS = 3;

/** The sound to compare with YouTube's of the same song. */
export interface DeltaJob {
  trackId: string;
  audioKey: string;
  addon: NonNullable<LoadedTrack['addon']>;
  playedSec: number | undefined;
}

/** Null when it cannot be told. Is to end soon after its signal is aborted; nobody waits for that. */
export type MeasureDelta = (job: DeltaJob, signal: AbortSignal) => Promise<{ ms: number; confidence: number } | null>;

/** The song whose automatic value holds while its difference is being measured. */
export const useDeltaHold = create<{ trackId: string | null }>()(() => ({ trackId: null }));

/**
 * What is known of a song's sounds once [found] is taken in, which another
 * playing must have measured than what is there. One that agrees with it settles
 * the matter; one that does not takes its place; a second in a row leaves nothing.
 */
export function takeIn(deltas: readonly AudioDelta[] = [], found: Omit<AudioDelta, 'verified'>): AudioDelta[] {
  const known = deltas.find((d) => sameAudioKey(d.toAudio, found.toAudio));
  const others = deltas.filter((d) => d !== known);
  let next: AudioDelta = { ...found, verified: false };
  if (known?.algo === found.algo) {
    const { disputed, ...before } = known;
    if (Math.abs(known.ms - found.ms) <= AGREE_MS) next = { ...before, verified: true, at: found.at };
    else if (disputed) return others;
    else next.disputed = true;
  }
  return [next, ...others].sort((a, b) => b.at - a.at).slice(0, KEPT_DELTAS);
}

/**
 * The stream of a sound whose engine did not hand it over: exclusive output does
 * not. The same song of the same source, asked for again. Nothing is asked once
 * [signal] is aborted; an answer already on its way is for the caller to leave.
 */
async function askForStream({ trackId, addon: { configId, trackId: id } }: DeltaJob, signal: AbortSignal): Promise<ResolvedAddonStream | null> {
  if (!id) return null; // known by its length only
  const [{ streamForKey, trackKey }, { isLosslessKey, streamLosslessForKey }, { ensureLosslessLoaded }, { addonById }, { isAllowedHttpsUrl, isMuzoUrl }] =
    await Promise.all([
      import('@/addons/resolve'),
      import('@/griffin/lossless/losslessResolve'),
      import('@/griffin/lossless/losslessStore'),
      import('@/addons/store'),
      import('@bitchord/shared/griffin/muzo'),
    ]);
  signal.throwIfAborted();
  if (isMuzoUrl(addonById(configId)?.baseUrl ?? '')) {
    // Straight from the app: resolveMuzoStream would tell the listener of a failure that is none of theirs.
    const answer = await desktop?.griffinLossless?.muzoResolveStream?.(configId, trackId);
    if (!answer?.ok || !isAllowedHttpsUrl(answer.stream.url)) return null;
    const mirrors = (answer.stream.mirrors ?? []).filter((url) => isAllowedHttpsUrl(url));
    return { ...answer.stream, mirrors, transport: null } as ResolvedAddonStream;
  }
  const builtIn = `${configId}:${id}`;
  if (!isLosslessKey(builtIn)) return streamForKey(trackKey(configId, id));
  await ensureLosslessLoaded();
  // Nobody waits for this one: it fails at once where a song to be played would sit out a cooldown.
  return streamLosslessForKey(builtIn, { call: { foreground: false, signal } });
}

/** [work], or the signal's reason as soon as it is aborted. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export const measureDelta: MeasureDelta = async (job, signal) => {
  const { trackId, audioKey } = job;
  const stream = streamOfSound(trackId, audioKey) ?? (await orAborted(askForStream(job, signal), signal));
  if (!stream) return null;
  signal.throwIfAborted();
  const { losslessHead, youtubeHead } = await import('./headDecode');
  /** One without the other is of no use, and may be 12 MB. */
  const pointless = new AbortController();
  const until = AbortSignal.any([signal, pointless.signal]);
  const orStop = async (head: Promise<Float64Array | null>) => {
    const curve = await head;
    if (!curve) pointless.abort();
    return curve;
  };
  try {
    const [youtube, lossless] = await Promise.all([orStop(youtubeHead(trackId, until)), orStop(losslessHead(stream, until))]);
    if (!youtube || !lossless) return null;
    const { ms, likeness, unknown } = compareHeads(youtube, lossless);
    trackLog.d(`lossless sound against YouTube's: ${ms === null ? `not known (${unknown})` : `${ms} ms`}`, trackId);
    return ms === null ? null : { ms, confidence: Number(likeness!.toFixed(3)) };
  } catch (error) {
    if (pointless.signal.aborted && !signal.aborted) return null;
    throw error;
  }
};

/** Whether the analyzer has YouTube's own sound of the song, so that only the other one is fetched. */
async function youtubeHeld(trackId: string): Promise<boolean> {
  const { analyzer } = await import('@/playback/automix/analysis/analyzer');
  return (await analyzer.bytes.get(trackId))?.origin === 'youtube';
}

/** Nothing else has to have the computer or the servers to itself. */
const isFree = () => !isRemote() && !useKaraoke.getState().on;

/** Starts watching which sound is in front; returns what ends it, and any measurement with it. */
export function startDeltas(measure: MeasureDelta = measureDelta): () => void {
  askBattery();
  /** One playing of one song. A song played twice in a row counts as one: what is said to agree has to come from two. */
  const playing = (trackId: string) => ({ trackId, listenedMs: 0, tries: [] as { audioKey: string; count: number }[], held: false, asking: false });
  let play = playing('');
  let running: { job: DeltaJob; end: () => void } | null = null;
  let lastTick = Date.now();

  /** [atOnce]: the sound changed this very moment, so the words have not moved yet. */
  const begin = (job: DeltaJob, atOnce: boolean) => {
    const { trackId, audioKey } = job;
    let tried = play.tries.find((t) => sameAudioKey(t.audioKey, audioKey));
    if (!tried) play.tries.push((tried = { audioKey, count: 0 }));
    const attempt = tried;
    attempt.count += 1;
    countBegun();

    const stopping = new AbortController();
    const letGo = () => useDeltaHold.getState().trackId !== null && useDeltaHold.setState({ trackId: null });
    const holdOver = setTimeout(letGo, HOLD_MS);
    const mine = {
      job,
      end: () => {
        if (running !== mine) return;
        running = null;
        clearTimeout(holdOver);
        clearTimeout(givenUp);
        letGo();
        stopping.abort(); // nothing is left to stop once it has answered
      },
    };
    const givenUp = setTimeout(() => {
      attempt.count = MAX_TRIES;
      mine.end();
    }, GIVE_UP_MS);
    running = mine;
    if (atOnce && mayHold(job)) useDeltaHold.setState({ trackId });

    void (async () => measure(job, stopping.signal))()
      .then(
        (found) => {
          if (running !== mine) return;
          if (found) updateDeltas(trackId, (deltas) => takeIn(deltas, { toAudio: audioKey, ...found, algo: DELTA_ALGO, at: Date.now() }));
          attempt.count = MAX_TRIES;
        },
        (error: unknown) => {
          if (running !== mine) return;
          attempt.count = MAX_TRIES;
          // The kind of error only: its message may hold an address.
          trackLog.d(`comparing sounds failed: ${error instanceof Error ? error.name : 'unknown'}`, trackId);
        },
      )
      .finally(mine.end);
  };

  /** Only for a value measured over YouTube's sound, and beside a sound that is as long as that one really is. */
  const mayHold = ({ trackId, playedSec }: DeltaJob) => {
    const auto = songRecord(trackId)?.auto;
    const originalSec = youtubeSeconds(trackId);
    if (!auto || !sameAudioKey(auto.audioKey, youtubeKey(trackId)) || !playedSec || originalSec === null) return false;
    return Math.abs(playedSec - originalSec) <= HOLD_WITHIN_SEC + 1e-6;
  };

  /** Begins a measurement if there is one to make. */
  const consider = (atOnce: boolean) => {
    const { trackId, audioKey, addon, playedSec } = soundInFront();
    if (running || !trackId || trackId !== play.trackId || !audioKey || !addon || !isPortable(trackId)) return;
    if (!isFree() || !lyricsOpen() || modelGate.resting() || !withinLimit(Date.now())) return;
    if ((play.tries.find((t) => sameAudioKey(t.audioKey, audioKey))?.count ?? 0) >= MAX_TRIES) return;
    const lyrics = shownLyrics(trackId);
    const lyricsId = lyrics?.synced ? lyricsIdOf(lyrics.lines) : null;
    if (!lyricsId) return;

    const record = songRecord(trackId);
    if (record?.autoOff && !record.manual) return;
    // As over the sound it was set on: whether there is one to carry over.
    const hasValue = songOffset(record, { audioKey: record?.auto?.audioKey ?? null, lyricsId, autoEnabled: useAutoSync.getState().on }).source !== 'none';
    const known = record?.deltas?.find((d) => d.algo === DELTA_ALGO && sameAudioKey(d.toAudio, audioKey));
    if (known && (known.verified || !hasValue)) return;
    if (hasValue || play.held || play.listenedMs > LISTENED_MS) return begin({ trackId, audioKey, addon, playedSec }, atOnce);
    if (play.asking) return;
    const asked = play;
    asked.asking = true;
    void youtubeHeld(trackId)
      .catch(() => false)
      .then((held) => {
        Object.assign(asked, { held, asking: false });
        if (held && asked === play) safely(() => consider(false))();
      });
  };

  /** Follows the song, and ends a measurement once its sound is left or something came up that it must not run beside. */
  const watch = () => {
    const trackId = usePlayer.getState().nowPlaying?.videoId ?? '';
    if (trackId !== play.trackId) play = playing(trackId);
    if (!running) return;
    const { job, end } = running;
    const sound = soundInFront();
    const isSame = trackId === job.trackId && sound.trackId === trackId && !!sound.audioKey && sameAudioKey(sound.audioKey, job.audioKey);
    if (!isSame || !isFree()) end();
  };

  /** Called from within the player's own changes: nothing may come back to it. */
  const safely = (work: () => void) => () => {
    try {
      work();
    } catch (error) {
      trackLog.d(`comparing sounds failed: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  };

  const tick = safely(() => {
    const now = Date.now();
    const passed = Math.min(Math.max(0, now - lastTick), 2 * TICK_MS); // the computer may have slept
    lastTick = now;
    watch();
    if (usePlayer.getState().status === 'playing' && !isRemote()) play.listenedMs += passed;
    consider(false);
  });
  const soundChanged = safely(() => {
    watch();
    consider(true);
  });

  const timer = setInterval(tick, TICK_MS);
  const unsubscribe = [useAudioIdentity.subscribe(soundChanged), ...[usePlayer, useKaraoke, useConnect].map((store) => store.subscribe(safely(watch)))];
  soundChanged();
  return () => {
    clearInterval(timer);
    for (const off of unsubscribe) off();
    running?.end();
  };
}
