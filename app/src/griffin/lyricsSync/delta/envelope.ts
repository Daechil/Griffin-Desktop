/**
 * How loud a sound is, moment by moment: what two versions of a song are laid
 * over each other by. deltaGolden.fixture.json holds this app and Android's to
 * the same numbers. The points are exactly 0.01 s apart, also where that is no
 * whole number of samples: rounding the step itself would be 0.07 s off by 30 s.
 */

/** Samples a second the sound is decoded to. */
export const ENVELOPE_RATE = 11025;
/** Points of a curve in a second: one every 0.01 s. */
export const PER_SEC = 100;
/** Each point is the root mean square of the 0.04 s from it on. */
export const WINDOW_SEC = 0.04;
/** Only the beginning is compared. */
export const HEAD_SEC = 30;

/**
 * The loudness curve of one channel's first 30 s, 0 to 1. Point i covers the
 * samples from round(i · rate / 100) on, and a window past the end is left out,
 * so the curve is 0.03 s shorter than its sound.
 */
export function envelopeOf(samples: ArrayLike<number>, rate = ENVELOPE_RATE): Float64Array {
  const window = Math.round(WINDOW_SEC * rate);
  const end = Math.min(samples.length, HEAD_SEC * rate);
  const points = end < window ? 0 : Math.floor(((end - window) * PER_SEC) / rate) + 1;
  return Float64Array.from({ length: points }, (_, i) => {
    const from = Math.min(Math.round((i * rate) / PER_SEC), end - window);
    let sum = 0;
    for (let s = from; s < from + window; s++) sum += samples[s]! * samples[s]!;
    return Math.sqrt(sum / window);
  });
}

/** The first 30 s of a decoded sound as one channel, the mean of all it has. The rest of it is not touched. */
export function monoHead(buffer: Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'sampleRate' | 'getChannelData'>): Float32Array {
  const mono = new Float32Array(Math.min(buffer.length, HEAD_SEC * buffer.sampleRate));
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const channel = buffer.getChannelData(c);
    for (let s = 0; s < mono.length; s++) mono[s]! += channel[s]! / buffer.numberOfChannels;
  }
  return mono;
}
