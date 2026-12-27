import { describe, expect, it } from 'vitest';
import { compareHeads } from './correlate';
import { ENVELOPE_RATE, envelopeOf, monoHead } from './envelope';
import { click, loop, song, type Rendering } from './testSounds';

/** Two encodings of one song: YouTube's quieter and with more hiss. */
const youtube = (o: Rendering = {}) => envelopeOf(song(1, { gain: 0.42, hiss: 0.01, ...o }));
const lossless = (o: Rendering = {}) => envelopeOf(song(1, { hiss: 0.002, ...o }));
const silence = envelopeOf(new Float32Array(30 * ENVELOPE_RATE));

describe('the loudness curve', () => {
  it('has a point every 0.01 s, each over 0.04 s, of the first 30 s and no more', () => {
    expect(envelopeOf(new Float32Array(10 * ENVELOPE_RATE))).toHaveLength(997);
    expect(envelopeOf(new Float32Array(30 * ENVELOPE_RATE))).toHaveLength(2997);
    expect(envelopeOf(new Float32Array(90 * ENVELOPE_RATE))).toHaveLength(2997);
    expect(envelopeOf(new Float32Array(441))).toHaveLength(1);
    expect(envelopeOf(new Float32Array(440))).toHaveLength(0);
  });

  it('is the root mean square, and stays in step to the end', () => {
    // 1 for the 0.04 s from 29.5 s on: only that point sees nothing else.
    const sound = new Float32Array(30 * ENVELOPE_RATE).map((_, s) => (s >= 29.5 * ENVELOPE_RATE && s < 29.54 * ENVELOPE_RATE ? 1 : 0));
    const curve = envelopeOf(sound);
    expect(curve[2950]).toBeCloseTo(1, 2);
    expect(curve[2948]).toBeCloseTo(Math.sqrt(0.5), 1);
    expect(curve[2945]).toBe(0);
    expect(envelopeOf(new Float32Array(441).map((_, s) => (s % 2 ? 0.5 : -0.5)))[0]).toBe(0.5);
  });

  it('is of all channels together, and of 30 s of them at most', () => {
    const [left, right] = [new Float32Array(50 * 100).fill(0.5), new Float32Array(50 * 100).fill(-0.25)];
    const mono = monoHead({ length: 5000, numberOfChannels: 2, sampleRate: 100, getChannelData: (c: number) => (c ? right : left) as never });
    expect(mono).toHaveLength(3000);
    expect(mono[2999]).toBe(0.125);
  });
});

describe('the difference', () => {
  it('is positive when the lossless sound has the same later: silence put before it', () => {
    const sound = song(1);
    const padded = new Float32Array(sound.length + ENVELOPE_RATE);
    padded.set(sound, ENVELOPE_RATE);
    expect(compareHeads(envelopeOf(sound), envelopeOf(padded)).ms).toBe(1000);
    expect(compareHeads(envelopeOf(padded), envelopeOf(sound)).ms).toBe(-1000);
  });

  it.each([0.25, 1.3, -0.8, 0, 5.5, -5.5, 0.254])('of %d s is found to within 0.01 s', (lateSec) => {
    const { ms, unknown } = compareHeads(youtube(), lossless({ lateSec }));
    expect(unknown).toBeNull();
    expect(Math.abs(ms! - lateSec * 1000)).toBeLessThanOrEqual(10);
  });

  it('is found in a loud master, whose level a stricter test of its spread would have turned away', () => {
    const [a, b] = [youtube({ press: 14 }), lossless({ press: 14, lateSec: 0.4 })];
    for (const curve of [a, b]) {
      const mean = curve.reduce((x, y) => x + y) / curve.length;
      const deviation = Math.sqrt(curve.reduce((x, y) => x + (y - mean) ** 2, 0) / curve.length);
      expect(deviation / mean).toBeLessThan(0.25);
      expect(deviation / mean).toBeGreaterThan(0.15);
    }
    expect(compareHeads(a, b)).toMatchObject({ ms: 400, unknown: null });
  });

  it('is found in 10 s, no further than 2 s away', () => {
    expect(compareHeads(youtube({ sec: 10 }), lossless({ sec: 10, lateSec: 1.5 })).ms).toBe(1500);
    expect(compareHeads(youtube({ sec: 10 }), lossless({ sec: 10, lateSec: 3 })).ms).toBeNull();
    expect(compareHeads(youtube(), lossless({ sec: 10, lateSec: 1.5 })).ms).toBe(1500);
  });
});

describe('it is not known', () => {
  const steps = (offset: number) => Float64Array.from({ length: 2997 }, (_, i) => (i - offset < 1500 ? 0.1 : 0.3));
  it.each<[string, ArrayLike<number>, ArrayLike<number>, string]>([
    ['for another song', youtube(), envelopeOf(song(2)), 'unlike'],
    ['for silence', silence, silence, 'quiet'],
    ['for silence on one side', youtube(), silence, 'quiet'],
    ['for silence with one click', envelopeOf(click(10, 0, 1)), envelopeOf(click(11, 0, 2)), 'quiet'],
    ['for an even sound with one click', envelopeOf(click(10, 0.05, 1)), envelopeOf(click(11, 0.05, 2)), 'flat'],
    ['for one beat over and over', envelopeOf(loop(0)), envelopeOf(loop(0.2)), 'rival'],
    ['at the end of the search', youtube(), lossless({ lateSec: 6 }), 'edge'],
    ['beyond the search', youtube(), lossless({ lateSec: 7.5 }), 'unlike'],
    ['for under 10 s', youtube({ sec: 9.99 }), lossless({ lateSec: 0.25 }), 'short'],
    ['for nothing at all', [], [], 'short'],
    ['for another speed', youtube(), lossless({ speed: 1.004 }), 'halves'],
    ['when neither half can be checked', steps(0), steps(30), 'halves'],
  ])('%s', (_name, a, b, unknown) => {
    const result = compareHeads(a, b);
    expect(result).toMatchObject({ ms: null, unknown });
    for (const value of [result.bestMs, result.likeness, result.rival, ...result.halvesMs]) expect(value === null || Number.isFinite(value)).toBe(true);
  });

  it('when less than 8 s of it is audible', () => {
    const only = (curve: Float64Array, late: number) => curve.map((v, i) => (i - late >= 1000 && i - late < 1790 ? v : 0));
    expect(compareHeads(only(youtube(), 0), only(lossless({ lateSec: 0.25 }), 25))).toMatchObject({ ms: null, unknown: 'faint', bestMs: 250 });
  });
});

describe('a half that is silent', () => {
  /** Sound, then nothing until a last short one: what is audible reaches over the silence. [other]: how much of another song is in it. */
  const pair = (from: number, to: number, other = 0) => {
    const kept = (v: number, i: number) => (i < from || i >= to ? v : 0);
    const later = envelopeOf(song(5, { hiss: 0.002 }));
    return [youtube().map((v, i) => kept(v, i)), lossless({ lateSec: 0.25 }).map((v, i) => kept((1 - other) * v + other * later[i]!, i - 25))] as const;
  };

  it.each([
    ['second', 1400, 2940, [250, null]],
    ['first', 10, 1530, [null, 250]],
  ] as const)('says nothing, and the other is enough when the whole is alike: the %s', (_name, from, to, halvesMs) => {
    const result = compareHeads(...pair(from, to));
    expect(result).toMatchObject({ ms: 250, unknown: null, halvesMs });
    expect(result.likeness).toBeGreaterThanOrEqual(0.85);
  });

  it('is one too quiet to count too, whatever changes there', () => {
    // Below -45 dBFS each has something else: asked where it fits, that half would say anything.
    const [a, b] = pair(1400, 2940);
    const [faint, other] = [envelopeOf(song(2, { gain: 0.005 })), envelopeOf(song(3, { gain: 0.005 }))];
    const result = compareHeads(a.map((v, i) => v || faint[i]!), b.map((v, i) => v || other[i]!));
    expect(result).toMatchObject({ ms: 250, unknown: null, halvesMs: [250, null] });
  });

  it('is not made up for by a whole that is only just alike', () => {
    const result = compareHeads(...pair(1400, 2940, 0.5));
    expect(result).toMatchObject({ ms: null, unknown: 'halves', bestMs: 250, halvesMs: [250, null] });
    expect(result.likeness).toBeGreaterThanOrEqual(0.8);
    expect(result.likeness).toBeLessThan(0.85);
  });
});

it('takes the main thread for less than a tenth of a second', () => {
  const [a, b] = [youtube(), lossless({ lateSec: 1.3 })];
  const took = Array.from({ length: 5 }, () => {
    const from = performance.now();
    compareHeads(a, b);
    return performance.now() - from;
  });
  expect(Math.min(...took)).toBeLessThan(100);
});
