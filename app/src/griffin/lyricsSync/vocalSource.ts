import { collectGarbage } from '@/lib/gc';
import { analyzer } from '@/playback/automix/analysis/analyzer';
import { VOCAL_FRAMES, VOCAL_SR } from '@/playback/automix/analysis/models';
import { ANALYSIS_VERSION } from '@/playback/automix/analysis/types';
import { getAnalysis } from '@/playback/automix/db';
import { fetchTrackAudio, type TrackAudio } from '@/playback/automix/fetchAudio';
import { premiumRouteActive } from '@/playback/youtube/premium';
import type { VocalWindow } from './align/score';
import { windowSecOf } from './align/spans';
import { frameOf, HOP_SEC } from './align/target';
import { analysisOrigin, youtubeKey } from './audioIdentity';
import type { VocalRunRequest, VocalRunResponse } from './vocal.worker';

/**
 * Where a song's vocal curve comes from: AutoMix's analysis where one can be
 * trusted, the vocal model over YouTube's own sound otherwise. What is named
 * yt:<video> is never made of a downloaded file.
 *
 * Sound stays in memory and is let go once it is read. Nothing here decides
 * when to measure, or whether something may be downloaded for it.
 */

/** Samples from one frame to the next. Frame f of a song is around its sample f · HOP. */
const HOP = 1024;
/** What one run of the model takes in, a frame short of its width as in AutoMix's analysis: 22.2 s. */
const RUN_FRAMES = VOCAL_FRAMES - 1;
/** Frames at the end of a run that saw sound which is not there. */
const EDGE_FRAMES = 4;
/** Lengths are often stated in whole seconds: a window past the end by less moves back into the song. */
const SLACK_FRAMES = frameOf(1);
const MAX_LENGTH_GAP_SEC = 0.5;
/** A phrase under this share of the loudest one's level may be silent for a good part of it. */
const QUIET_PHRASE = 0.25;

/** One run of the model, on the song's frames. */
interface Run {
  startFrame: number;
  vocals: ArrayLike<number>;
  /** Null where nobody kept how loud it was. */
  levelDb: ArrayLike<number> | null;
}

/** The frames of a window, [from, to), and what has to be read for it, [first, end). */
interface Span {
  from: number;
  to: number;
  first: number;
  end: number;
}

/** The window around [centerSec] in a sound of [frames] frames; null when it does not lie within. [cutShort]: the song goes on after them. */
function spanAt(centerSec: number, durationSec: number, frames: number, cutShort: boolean): Span | null {
  const windowSec = windowSecOf(durationSec);
  const length = Math.floor(windowSec / HOP_SEC + 1e-9);
  let from = Math.max(0, frameOf(centerSec - windowSec / 2));
  const over = from + length + (cutShort ? EDGE_FRAMES : 0) - frames;
  if (over > (cutShort ? 0 : SLACK_FRAMES)) return null;
  from = Math.max(0, from - Math.max(0, over));
  const to = Math.min(frames, from + length);
  // The song's own start and end are no cuts: there is nothing beyond them to leave out.
  return { from, to, first: Math.max(0, from - EDGE_FRAMES), end: Math.min(frames, to + EDGE_FRAMES) };
}

/** The window over [span], from [runs] in order. Where two overlap, the later takes over in the middle. Null when they leave a gap. */
function joined(runs: readonly Run[], span: Span): VocalWindow | null {
  const vocals: number[] = [];
  const levelDb: number[] = [];
  const seams: number[] = [];
  let at = span.first;
  runs.forEach((run, i) => {
    const runEnd = run.startFrame + run.vocals.length;
    const next = runs[i + 1];
    const until = Math.min(span.end, next && next.startFrame <= runEnd ? Math.floor((next.startFrame + runEnd) / 2) : runEnd);
    if (run.startFrame > at || until <= at) return;
    if (at > span.first) seams.push(at - span.from);
    for (; at < until; at++) {
      vocals.push(run.vocals[at - run.startFrame]!);
      levelDb.push(run.levelDb?.[at - run.startFrame] ?? 0);
    }
  });
  if (at < span.end) return null;
  const [a, b] = [span.from - span.first, span.to - span.first];
  return { startFrame: span.from, vocals: vocals.slice(a, b), levelDb: levelDb.slice(a, b), seams: seams.filter((s) => s > 0 && s < b - a) };
}

/** What AutoMix's analysis kept of a song of [frames] frames: its runs, in the order they are heard. */
interface StoredVocals {
  runs: Run[];
  frames: number;
  /** Whether [from, to) may hold sound too quiet to count, which only the loudness of each frame could tell. */
  mayBeQuiet: (from: number, to: number) => boolean;
}

/**
 * From the level of each phrase, the one trace of loudness an analysis keeps.
 * How long a phrase is it does not say, only how many the song fell into, the
 * last cut short: each is looked for everywhere it can be.
 */
function quietIn(levels: readonly number[] | undefined, durationSec: number): StoredVocals['mayBeQuiet'] {
  if (!levels?.length) return () => true;
  const shortest = frameOf(durationSec) / levels.length;
  const longest = levels.length > 1 ? frameOf(durationSec) / (levels.length - 1) : Infinity;
  const loudest = Math.max(...levels);
  return (from, to) => levels.some((level, i) => !(level >= QUIET_PHRASE * loudest) && i * shortest < to && (i + 1) * longest > from);
}

/**
 * The vocals in AutoMix's analysis of [videoId].
 * Null unless it was made of YouTube's sound, by this version, and of a song as
 * long as the one playing. How loud each frame was is not known.
 */
export async function storedVocals(videoId: string, durationSec: number): Promise<StoredVocals | null> {
  const analysis = analyzer.get(videoId) ?? (await getAnalysis(videoId).catch(() => undefined));
  if (!analysis?.vocals?.length || analysis.analysisVersion !== ANALYSIS_VERSION) return null;
  if (!(Math.abs(analysis.durationSec - durationSec) <= MAX_LENGTH_GAP_SEC)) return null;
  if ((await analysisOrigin(analysis)) !== 'youtube') return null;
  const runs = analysis.vocals
    .map((w) => ({ startFrame: frameOf(w.startSec), vocals: w.curve, levelDb: null }))
    .sort((a, b) => a.startFrame - b.startFrame);
  const frames = Math.floor(analysis.durationSec / HOP_SEC + 1e-9) + 1;
  // Whole frames can leave the last run one off the end of the song it reaches.
  const last = runs.at(-1)!;
  const end = last.startFrame + last.vocals.length;
  return { runs, frames: Math.abs(end - frames) <= 1 ? end : frames, mayBeQuiet: quietIn(analysis.energyCurve, analysis.durationSec) };
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve));

/** [work], or the signal's reason as soon as it is aborted. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** YouTube's own sound: what the analyzer holds if it is that, else a download, if there may be one. */
async function youtubeAudio(videoId: string, mayDownload: boolean, signal: AbortSignal): Promise<TrackAudio | null> {
  const held = await orAborted(Promise.resolve(analyzer.bytes.get(videoId)).catch(() => undefined), signal);
  if (held?.origin === 'youtube') return held;
  if (!mayDownload) return null;
  const audio = await orAborted(fetchTrackAudio(videoId, signal, { allowLocal: false, premium: premiumRouteActive() }), signal);
  if (audio.origin !== 'youtube') throw new Error("not YouTube's sound");
  return audio;
}

/** Steps from 0 to full scale, with room for sound up to four times as loud. */
const STEPS = 8192;
/** Sound in half the memory, for the minutes of it that wait for the model: off by 0.00012 at most, 78 dB below full scale. */
function packed(sound: Float32Array): Int16Array {
  const out = new Int16Array(sound.length);
  for (let i = 0; i < out.length; i++) {
    const v = sound[i]! * STEPS;
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; // cut off after the point, which is quicker than rounding
  }
  return out;
}
function unpacked(sound: Int16Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(sound.length);
  for (let i = 0; i < out.length; i++) out[i] = sound[i]! / STEPS;
  return out;
}

/**
 * The stretches of sound the model reads for each window. A function of its
 * own so that the whole decoded song (~85 MB) is out of scope, and collectable,
 * before the model runs. Decoding cannot be stopped, but nothing is done with
 * the song once [signal] is aborted.
 */
async function cutOut(audio: TrackAudio, centersSec: readonly number[], durationSec: number, signal: AbortSignal) {
  const context = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: VOCAL_SR });
  const buffer = await context.decodeAudioData(audio.bytes.slice(0)); // decoding takes the bytes away, and they may be the analyzer's
  signal.throwIfAborted();
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  const frames = Math.floor(buffer.length / HOP) + 1;
  const cutAt = (centerSec: number) => {
    const span = spanAt(centerSec, durationSec, frames, !!audio.truncated);
    if (!span) return null;
    const starts = [...new Set([span.first, Math.max(span.first, span.end - RUN_FRAMES)])];
    const sounds = starts.map((startFrame) => {
      const [a, b] = [startFrame * HOP, (Math.min(span.end, startFrame + RUN_FRAMES) - 1) * HOP];
      return { startFrame, left: packed(left.subarray(a, b)), right: packed(right.subarray(a, b)) };
    });
    return { span, sounds };
  };
  const cuts: ReturnType<typeof cutAt>[] = [];
  for (const centerSec of centersSec) {
    cuts.push(cutAt(centerSec));
    await nextTask(); // a whole song's cuts in one go would hold up the page
    signal.throwIfAborted();
  }
  return cuts;
}

/** The windows of [centersSec] heard in [audio]: one worker for all, gone with the last of them, a failure or an abort. */
async function heard(audio: TrackAudio, centersSec: readonly number[], durationSec: number, signal: AbortSignal): Promise<(VocalWindow | null)[]> {
  signal.throwIfAborted(); // before ~85 MB are decoded for nobody
  const cuts = await orAborted(cutOut(audio, centersSec, durationSec, signal), signal);
  // The task that decoded the song still holds on to it: only from the next one on can its ~85 MB be collected.
  await orAborted(nextTask(), signal);
  collectGarbage();
  if (!cuts.some(Boolean)) return cuts.map(() => null);
  signal.throwIfAborted();
  const worker = new Worker(new URL('./vocal.worker.ts', import.meta.url), { type: 'module' });
  const run = (sound: { left: Int16Array; right: Int16Array }) =>
    new Promise<Exclude<VocalRunResponse, { error: string }>>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<VocalRunResponse>) => ('error' in data ? reject(new Error(data.error)) : resolve(data));
      worker.onerror = (e) => reject(new Error(e.message || 'worker error'));
      worker.onmessageerror = () => reject(new Error('the answer could not be read'));
      const [left, right] = [unpacked(sound.left), unpacked(sound.right)];
      worker.postMessage({ left, right } satisfies VocalRunRequest, [left.buffer, right.buffer]);
    });
  try {
    const windows: (VocalWindow | null)[] = [];
    for (const cut of cuts) {
      const runs: Run[] = [];
      // Taken out of the list as they are heard: a whole song's are ~45 MB.
      for (let sound; (sound = cut?.sounds.shift()); ) runs.push({ startFrame: sound.startFrame, ...(await orAborted(run(sound), signal)) });
      windows.push(cut && joined(runs, cut.span));
    }
    return windows;
  } finally {
    worker.terminate();
  }
}

export interface VocalRequest {
  videoId: string;
  /** Of the sound that plays, as the player measures it: the queue's is in whole seconds, too coarse for a kept analysis to match. */
  durationSec: number;
  /** The key of the sound that plays. An analysis is only held against the length of the sound it is of. */
  playing: string | null;
  /** The middles of the windows to hear (align/spans.ts). */
  centersSec: readonly number[];
  mayDownload: boolean;
}

/** Where a window came from: AutoMix's kept analysis, which has no loudness, or the model run anew. */
export type VocalSource = 'reused' | 'fresh';

export interface YouTubeVocals {
  /** What these are the vocals of: always YouTube's sound, whatever plays. */
  audioKey: string;
  /** One for each middle, null where its sound could not be had. */
  windows: (VocalWindow | null)[];
  sources: (VocalSource | null)[];
}

/** The vocals of YouTube's sound around each middle. Rejects when they cannot be worked out, or on [signal]. [kept] holds on to the sound between calls. */
export async function youtubeVocals({ videoId, durationSec, playing, centersSec, mayDownload }: VocalRequest, signal: AbortSignal, kept: { audio?: TrackAudio | null } = {}): Promise<YouTubeVocals> {
  const audioKey = youtubeKey(videoId);
  const stored = playing === audioKey ? await orAborted(storedVocals(videoId, durationSec), signal) : null;
  const windows = centersSec.map((centerSec) => {
    const span = stored && spanAt(centerSec, durationSec, stored.frames, false);
    // Without its loudness a quiet stretch would count as singing: that is worked out anew.
    return span && !stored.mayBeQuiet(span.from, span.to) ? joined(stored.runs, span) : null;
  });
  const missing = centersSec.filter((_, i) => !windows[i]);
  const audio = missing.length ? (kept.audio ??= await youtubeAudio(videoId, mayDownload, signal)) : null;
  const sources = windows.map((w) => (w ? ('reused' as const) : null));
  if (!audio) return { audioKey, windows, sources };
  const fresh = await heard(audio, missing, durationSec, signal);
  const all = windows.map((w) => w ?? fresh.shift()!);
  return { audioKey, windows: all, sources: all.map((w, i) => sources[i] ?? (w && 'fresh')) };
}
