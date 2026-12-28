/** One stretch of a song at a time: how much of it is a voice, and how loud it is, frame by frame. */
import { collectGarbage } from '@/lib/gc';
import { vocalCurve } from '@/playback/automix/analysis/models';

/** Both sides at 44.1 kHz, no longer than one run of the model. */
export interface VocalRunRequest {
  left: Float32Array;
  right: Float32Array;
}

export type VocalRunResponse = { vocals: Float32Array; levelDb: Float32Array } | { error: string };

const HOP = 1024;
const SILENCE_DB = -120;

/** The level in dBFS of the hop of sound around each frame of the model. */
function levels(left: Float32Array, right: Float32Array, frames: number): Float32Array {
  return Float32Array.from({ length: frames }, (_, f) => {
    const from = Math.max(0, f * HOP - HOP / 2);
    const to = Math.min(left.length, f * HOP + HOP / 2);
    let power = 0;
    for (let i = from; i < to; i++) power += left[i]! * left[i]! + right[i]! * right[i]!;
    return Math.max(SILENCE_DB, 10 * Math.log10(power / (2 * Math.max(1, to - from))));
  });
}

self.onmessage = async (e: MessageEvent<VocalRunRequest>) => {
  const { left, right } = e.data;
  try {
    const vocals = await vocalCurve(left, right);
    if (!vocals) {
      postMessage({ error: 'the vocal model could not run' } satisfies VocalRunResponse);
      return;
    }
    const levelDb = levels(left, right, vocals.length);
    postMessage({ vocals, levelDb } satisfies VocalRunResponse, { transfer: [vocals.buffer as ArrayBuffer, levelDb.buffer as ArrayBuffer] });
    // A run leaves ~60 MB of spectra behind, and the next one of a whole song would add its own to them.
    setTimeout(collectGarbage);
  } catch (error) {
    postMessage({ error: String(error) } satisfies VocalRunResponse);
  }
};
