import { proxied } from '@/addons/media';
import type { ResolvedAddonStream } from '@/addons/resolve';
import { analyzer } from '@/playback/automix/analysis/analyzer';
import { fetchTrackAudio } from '@/playback/automix/fetchAudio';
import { fetchManifestAudio, readResponseBytesWithMeta } from '@/playback/manifestFile';
import { ENVELOPE_RATE, envelopeOf, monoHead } from './envelope';

/**
 * The loudness curves of the beginnings of a song's two sounds, fetched and
 * decoded apart from what plays. Null means not known: the sound could not be
 * had, or not be decoded from its beginning alone (ALAC; an MP4 whose index is
 * at its end), and nothing else is tried then. Both reject only once [signal]
 * is aborted.
 *
 * Sound stays in memory, and only its curve outlives a call. Nothing here
 * decides when to compare.
 */

const MB = 1024 * 1024;
const SPARE_BYTES = 1.5 * MB;
const MIN_BYTES = 2 * MB;
const MAX_BYTES = 12 * MB;
/** 28 s of YouTube's best sound, and more of the others. */
const YOUTUBE_BYTES = MB;
/** What more would be fetched beside the beginning grows with each. */
const SEGMENTS_AT_ONCE = 3;
const MIN_HEAD_SEC = 10;

/** How much of a file holds its first 30 s, with its pictures and tags: as much as is ever fetched when the bitrate is unknown. */
export function headBytes(kbps: number | null): number {
  if (!kbps || !(kbps > 0)) return MAX_BYTES;
  return Math.round(Math.min(MAX_BYTES, Math.max(MIN_BYTES, ((kbps * 1000) / 8) * 30 + SPARE_BYTES)));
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

/** Null for whatever goes wrong with [work] but an abort. */
async function orNothing<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
  signal.throwIfAborted();
  try {
    return await orAborted(work(), signal);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/** The curve of what [bytes], which decoding takes away, hold of a sound. A function of its own so that the sound is collectable at once. */
async function curveOf(bytes: ArrayBuffer): Promise<Float64Array | null> {
  const context = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: ENVELOPE_RATE });
  const buffer = await context.decodeAudioData(bytes);
  return buffer.duration >= MIN_HEAD_SEC ? envelopeOf(monoHead(buffer), buffer.sampleRate) : null;
}

/** The first [limit] bytes of a file, whether the server keeps to the range or sends all of it. */
async function fileHead(url: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(proxied(url), { headers: { Range: `bytes=0-${limit - 1}` }, credentials: 'omit', signal });
  if (!response.ok) throw new Error(`audio fetch HTTP ${response.status}`);
  return (await readResponseBytesWithMeta(response, limit, true)).bytes;
}

export type LosslessStream = Pick<ResolvedAddonStream, 'url' | 'mirrors' | 'transport' | 'format'>;

async function losslessBytes({ url, mirrors = [], transport, format }: LosslessStream, signal: AbortSignal): Promise<Uint8Array | null> {
  const limit = headBytes(format.kbps);
  // Whatever is still on its way once this is over is wanted by nobody: other segments, or the body of a refusal.
  const over = new AbortController();
  const until = AbortSignal.any([signal, over.signal]);
  try {
    if (transport) {
      const work = () => fetchManifestAudio(url, transport, format.codec, () => {}, until, limit, SEGMENTS_AT_ONCE);
      return (await orNothing(work, signal))?.bytes ?? null;
    }
    for (const address of [url, ...mirrors]) {
      const bytes = await orNothing(() => fileHead(address, limit, until), signal);
      if (bytes) return bytes;
    }
    return null;
  } finally {
    over.abort();
  }
}

export async function losslessHead(stream: LosslessStream, signal: AbortSignal): Promise<Float64Array | null> {
  const bytes = await losslessBytes(stream, signal);
  if (!bytes) return null;
  const whole = bytes.byteLength === bytes.buffer.byteLength;
  return orNothing(() => curveOf((whole ? bytes : bytes.slice()).buffer as ArrayBuffer), signal);
}

/** Of YouTube's own sound only: what the analyzer holds if it is that, else a download. A downloaded lossless file would be compared with itself. */
export async function youtubeHead(videoId: string, signal: AbortSignal): Promise<Float64Array | null> {
  const held = await orNothing(() => Promise.resolve(analyzer.bytes.get(videoId)), signal);
  const audio =
    held?.origin === 'youtube' ? held : await orNothing(() => fetchTrackAudio(videoId, signal, { allowLocal: false, maxBytes: YOUTUBE_BYTES }), signal);
  if (audio?.origin !== 'youtube') return null;
  // A copy: the analyzer's have to stay whole.
  return orNothing(() => curveOf(audio.bytes.slice(0, YOUTUBE_BYTES)), signal);
}
