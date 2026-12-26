import { describe, expect, it } from 'vitest';
import { correlate, correlateFast, prepareVoice, refined, scoreOf, sweep, type VocalWindow } from './score';
import { curveOf, lyricsOf, random, sing, windowOf } from './synth';
import { buildTarget, frameOf, HOP_SEC } from './target';

const N = 1864;
const heard = (value: (f: number) => number, extra: Partial<VocalWindow> = {}): VocalWindow => ({
  startFrame: 0, vocals: Array.from({ length: N }, (_, f) => value(f)), levelDb: new Array(N).fill(-20), seams: [], ...extra,
});
/** Sung [on] frames out of every [of]. */
const pulses = (on: number, of: number, high = 0.9, low = 0.05) => (f: number) => (f % of < on ? high : low);

describe('the vocals of a window', () => {
  it('do not count where the whole sound is under -45 dBFS, whatever the model says', () => {
    const echo = heard(pulses(100, 200), { levelDb: Array.from({ length: N }, (_, f) => (f < 1000 ? -45.1 : -45)) });
    const voice = prepareVoice(echo, 'word');
    expect(voice.level.slice(0, 990).every((v) => v === 0)).toBe(true);
    expect(voice.level[1050]).toBe(1);
  });

  it('lose single-frame spikes', () => {
    const spiky = prepareVoice(heard((f) => (f === 750 ? 1 : pulses(100, 200)(f))), 'word');
    expect(spiky.level[730]).toBe(0);
    expect(spiky.level[750]).toBe(0);
  });

  it.each([
    ['a voice with pauses', pulses(100, 200), true],
    ['one never clear', pulses(100, 200, 0.29, 0), false],
    ['one hardly changing', pulses(100, 200, 0.5, 0.36), false],
    ['one in under 8% of it', pulses(14, 200), false],
    ['one in over 92% of it', pulses(187, 200, 0.9, 0.1), false],
    ['one in 90% of it', pulses(180, 200, 0.9, 0.1), false], // its 20th percentile is as high as its 90th
  ])('hold a voice to match only with %s', (_, value, expected) => {
    expect(prepareVoice(heard(value), 'word').hasVoice).toBe(expected);
  });

  it('set in where the voice does, and not at the window’s ends or its seam', () => {
    const step = (at: number, seams: number[] = []) => prepareVoice(heard((f) => (f >= at && f < at + 300 ? 0.9 : 0.05), { seams }), 'word').onset;
    const top = (x: Float64Array) => x.indexOf(Math.max(...x));
    expect(Math.abs(top(step(900)) - 901.5)).toBeLessThanOrEqual(1.5);
    // Beside its seam even a real step is not taken for one.
    expect(Math.max(...step(900, [900]))).toBe(0);
    expect(Math.max(...step(900, [940]))).toBeGreaterThan(0.5);
    const late = prepareVoice(heard((f) => (f >= N - 5 || (f > 200 && f < 700) ? 0.9 : 0.05)), 'word').onset;
    expect(late[N - 1]).toBeLessThan(0.02); // what the bell spreads from 7 frames away
    const early = prepareVoice(heard((f) => (f > 5 && f < 700 ? 0.9 : 0.05)), 'word').onset;
    expect(Math.max(...early.slice(0, 11))).toBe(0);
  });
});

describe('the score of a move', () => {
  const D = 200;
  const song = sing({ seed: 5, to: 186 });
  const target = buildTarget(lyricsOf(song, 'word'), D)!;
  const curve = curveOf(song, D, 0, 6);
  const around = (center: number) => prepareVoice(windowOf(curve, D, center), 'word');

  it('is highest where singing meets singing', () => {
    const { from, parts } = sweep(target, around(100), -258, 258);
    const scores = parts.map((p) => scoreOf(p, 'word') ?? -1);
    expect(Math.abs((from + scores.indexOf(Math.max(...scores))) * HOP_SEC)).toBeLessThan(0.1);
  });

  it('mixes where singing is with where it sets in: 6 to 4, and 3 to 7 for line starts alone', () => {
    const parts = { envTop: 1, envLyrics: 1, envVoice: 4, onTop: 0, onLyrics: 1, onVoice: 1 };
    expect(scoreOf(parts, 'word')).toBeCloseTo(0.3);
    expect(scoreOf(parts, 'lineEnd')).toBeCloseTo(0.3);
    expect(scoreOf(parts, 'lineStart')).toBeCloseTo(0.15);
    expect(scoreOf({ ...parts, envVoice: 0 }, 'word')).toBeNull();
    expect(scoreOf(null, 'word')).toBeNull();
  });

  it('is missing where under 60% of the window lies on the lyrics', () => {
    const { from, parts } = sweep(target, around(21.65), -100, 1500);
    const n = around(21.65).length;
    const last = parts.findLastIndex((p) => p) + from;
    expect(last).toBeLessThanOrEqual(0.4 * n);
    expect(last).toBeGreaterThan(0.4 * n - 3);
  });

  it('is missing where the lyrics say too little: under 10 s, or a quarter of the window', () => {
    // A single sung line in a sea of unknown ones.
    const few = buildTarget(Array.from({ length: 12 }, (_, i) => ({ ...lyricsOf(song, 'lineStart')[0]!, timeMs: 20_000 + i * 6000, text: 'la' })), 100)!;
    const covered = few.weight.slice(frameOf(30), frameOf(73)).reduce((a, b) => a + b, 0) * HOP_SEC;
    expect(covered).toBeLessThan(10);
    expect(sweep(few, prepareVoice(windowOf(curve, 100, 51), 'lineStart'), 0, 0).parts).toEqual([null]);
  });

  it('has no NaN in silence, in an even sound, without phrase starts or without any frame', () => {
    const silent = heard(() => 0);
    const cases: VocalWindow[] = [silent, heard(() => 0.7), heard(() => NaN), heard(() => 0.7, { levelDb: new Array(N).fill(-Infinity) }), { startFrame: 0, vocals: [], levelDb: [], seams: [] }, { startFrame: 0, vocals: [1], levelDb: [0], seams: [0] }];
    const solid = buildTarget([{ ...lyricsOf(song, 'lineEnd')[0]!, timeMs: 0, sungUntilMs: 200_000 }], D)!;
    for (const window of cases) {
      const voice = prepareVoice(window, 'word');
      expect(voice.hasVoice).toBe(false);
      expect([...voice.level, ...voice.onset].every(Number.isFinite)).toBe(true);
      for (const t of [target, solid]) expect(sweep(t, voice, -300, 300).parts.every((p) => p === null)).toBe(true);
    }
    expect(sweep(solid, around(100), -300, 300).parts.every((p) => p === null)).toBe(true);
  });

  it('is the same worked out all at once as one by one', () => {
    const next = random(9);
    const values = (n: number) => Float64Array.from({ length: n }, () => next());
    const pairs = [[values(5000), values(1500)], [values(5000), values(1500)]] as const;
    const [slow, fast] = [correlate(pairs, 1500, 3501), correlateFast(pairs, 1500, 3501)];
    slow.forEach((row, i) => row.forEach((x, k) => expect(Math.abs(x - fast[i]![k]!)).toBeLessThan(1e-8)));
    const wide = sweep(target, around(100), -1938, 1938);
    const near = sweep(target, around(100), -258, 258);
    near.parts.forEach((p, i) => expect(scoreOf(wide.parts[i - 258 + 1938]!, 'word')).toBeCloseTo(scoreOf(p, 'word')!, 9));
  });
});

describe('a top between frames', () => {
  it('is found by a parabola, and not beside a move without a score or on a flat', () => {
    expect(refined([0.5, 0.9, 0.7], 1)).toBeCloseTo(1 / 6);
    expect(refined([null, 0.9, 0.7], 1)).toBe(0);
    expect(refined([0.5, 0.9], 1)).toBe(0);
    expect(refined([0.9, 0.9, 0.9], 1)).toBe(0);
    expect(refined([0.1, 0.5, 0.95], 1)).toBe(0);
    expect(refined([0, 0.5, 0.99], 1)).toBe(0.5);
  });
});
