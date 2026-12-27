import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compareHeads } from './correlate';
import { ENVELOPE_RATE, envelopeOf, HEAD_SEC, PER_SEC, WINDOW_SEC } from './envelope';
import { click, loop, song, type Rendering } from './testSounds';

/**
 * deltaGolden.fixture.json: what goes in and what has to come out, for this app
 * and Android's. It is copied byte for byte, so it is one line without a line
 * break, which no Git setting rewrites. To write it again after the method
 * itself changed: DELTA_GOLDEN_WRITE=1, this file alone.
 *
 * - `envelopes`: `pcm` is one channel at `meta.rate`, four hex digits a sample: a signed 16-bit
 *   number over 32768. `expect` is the curve.
 * - `curves`: four hex digits a point, an unsigned 16-bit number over 65535.
 * - `pairs`: each side is a list of [curve, from, points] put one after the other; the curve "" is silence.
 * - `ms` is δ(YouTube → lossless): positive when the same sound comes later in the lossless one.
 */
const FILE = fileURLToPath(new URL('./deltaGolden.fixture.json', import.meta.url));

type Piece = [curve: string, from: number, points: number];
interface EnvelopeCase { name: string; pcm: string }
interface PairCase { name: string; youtube: Piece[]; lossless: Piece[] }

const hex = (values: ArrayLike<number>, full: number) => Array.from(values, (v) => (Math.round(v * full) & 0xffff).toString(16).padStart(4, '0')).join('');
const unhex = (text: string) => Array.from({ length: text.length / 4 }, (_, i) => parseInt(text.slice(4 * i, 4 * i + 4), 16));

const solve = {
  envelope: ({ pcm }: EnvelopeCase) => [...envelopeOf(unhex(pcm).map((v) => (v >= 0x8000 ? v - 0x10000 : v) / 0x8000))],
  pair: ({ youtube, lossless }: PairCase, curves: Record<string, string>) => {
    const side = (pieces: Piece[]) =>
      pieces.flatMap(([curve, from, points]) => (curve ? unhex(curves[curve]!.slice(4 * from, 4 * (from + points))).map((v) => v / 0xffff) : new Array<number>(points).fill(0)));
    return compareHeads(side(youtube), side(lossless));
  },
};

// ---- What goes in ---------------------------------------------------------------------------

const ALL = 2997;
function inputs() {
  const packed = (sound: Float32Array) => hex(envelopeOf(sound), 0xffff);
  const youtube = (o: Rendering = {}) => packed(song(1, { gain: 0.42, hiss: 0.01, ...o }));
  const lossless = (o: Rendering = {}) => packed(song(1, { hiss: 0.002, ...o }));
  const curves = {
    song: youtube(),
    'song, +0.25 s': lossless({ lateSec: 0.25 }),
    'song, +1.30 s': lossless({ lateSec: 1.3 }),
    'song, -0.80 s': lossless({ lateSec: -0.8 }),
    'song, +6.00 s': lossless({ lateSec: 6 }),
    'song, 0.4% faster': lossless({ speed: 1.004 }),
    'song, +0.25 s, half of another': hex(
      ((a, b) => a.map((v, i) => (v + b[i]!) / 2))(envelopeOf(song(1, { hiss: 0.002, lateSec: 0.25 })), envelopeOf(song(5, { hiss: 0.002 }))),
      0xffff,
    ),
    'loud master': youtube({ press: 14 }),
    'loud master, +0.40 s': lossless({ press: 14, lateSec: 0.4 }),
    'another song': packed(song(2)),
    'faint, of another song': packed(song(2, { gain: 0.005 })),
    'faint, of a third song': packed(song(3, { gain: 0.005 })),
    beat: packed(loop(0)),
    'beat, +0.20 s': packed(loop(0.2)),
    'click at 10 s in a hiss': packed(click(10, 0.05, 1)),
    'click at 11 s in a hiss': packed(click(11, 0.05, 2)),
  };
  const whole = (curve: string): Piece[] => [[curve, 0, ALL]];
  const pair = (name: string, a: Piece[], b: Piece[]): PairCase => ({ name, youtube: a, lossless: b });
  /** Nothing of the song from [from] until [to], but silence or [instead]. */
  const hole = (curve: string, from: number, to: number, instead = ''): Piece[] => [[curve, 0, from], [instead, 0, to - from], [curve, to, ALL - to]];
  const pairs = [
    pair('0.25 s later', whole('song'), whole('song, +0.25 s')),
    pair('1.30 s later', whole('song'), whole('song, +1.30 s')),
    pair('0.80 s earlier', whole('song'), whole('song, -0.80 s')),
    pair('a loud master 0.40 s later', whole('loud master'), whole('loud master, +0.40 s')),
    pair('10 s of each, 0.25 s later', [['song', 0, 997]], [['song, +0.25 s', 0, 997]]),
    pair('the second half silent but for its end', hole('song', 1400, 2940), hole('song, +0.25 s', 1425, 2965)),
    pair('the first half silent but for its start', hole('song', 10, 1530), hole('song, +0.25 s', 35, 1555)),
    pair('the second half too quiet to count, though it changes', hole('song', 1400, 2940, 'faint, of another song'), hole('song, +0.25 s', 1425, 2965, 'faint, of a third song')),
    pair('another song', whole('song'), whole('another song')),
    pair('silence', [['', 0, ALL]], [['', 0, ALL]]),
    pair('silence on one side', whole('song'), [['', 0, ALL]]),
    pair('silence with one click', [['', 0, 1000], ['click at 10 s in a hiss', 998, 4], ['', 0, 1993]], [['', 0, 1100], ['click at 10 s in a hiss', 998, 4], ['', 0, 1893]]),
    pair('a hiss with one click', whole('click at 10 s in a hiss'), whole('click at 11 s in a hiss')),
    pair('one beat over and over', whole('beat'), whole('beat, +0.20 s')),
    pair('6 s later, where the search ends', whole('song'), whole('song, +6.00 s')),
    pair('under 10 s of one', [['song', 0, 996]], whole('song, +0.25 s')),
    pair('0.4% faster: the halves disagree', whole('song'), whole('song, 0.4% faster')),
    pair('another edit: 0.05 s more from the middle on', whole('song'), [['song, +0.25 s', 0, 1500], ['song, +0.25 s', 1495, ALL - 1500]]),
    pair('the second half silent, and the whole only just alike', hole('song', 1400, 2940), hole('song, +0.25 s, half of another', 1425, 2965)),
    pair('under 8 s audible', [['', 0, 1000], ['song', 1000, 790], ['', 0, 1207]], [['', 0, 1025], ['song, +0.25 s', 1025, 790], ['', 0, 1182]]),
  ];
  const envelopes: EnvelopeCase[] = [
    { name: 'a third of a second of a song', pcm: hex(song(1, { sec: 0.33 }), 0x7fff) },
    { name: 'exactly one window', pcm: hex(song(1, { sec: 0.04 }), 0x7fff) },
    { name: 'a sample less than a window', pcm: hex(song(1, { sec: 0.04 }).subarray(1), 0x7fff) },
  ];
  return { envelopes, curves, pairs };
}

function written() {
  const { envelopes, curves, pairs } = inputs();
  return {
    version: 1,
    meta: { rate: ENVELOPE_RATE, windowSec: WINDOW_SEC, pointsPerSec: PER_SEC, headSec: HEAD_SEC, sign: 'delta(YouTube -> lossless) > 0: the same sound comes later in the lossless one' },
    // Android has to come within these; `ms`, `bestMs` and `halvesMs` are steps of 10 and have to be the same.
    tolerance: { value: 1e-6 },
    envelopes: envelopes.map((c) => ({ ...c, expect: solve.envelope(c) })),
    curves: curves as Record<string, string>,
    pairs: pairs.map((c) => ({ ...c, expect: solve.pair(c, curves) })),
  };
}

if (process.env.DELTA_GOLDEN_WRITE) writeFileSync(FILE, JSON.stringify(written()));
const text = readFileSync(FILE, 'utf8');
const golden = JSON.parse(text) as ReturnType<typeof written>;
const { value: within } = golden.tolerance;

describe('the answers both apps have to give', () => {
  it.each(golden.envelopes)('curves: $name', (c) => {
    const curve = solve.envelope(c);
    expect(curve).toHaveLength(c.expect.length);
    curve.forEach((v, i) => expect(Math.abs(v - c.expect[i]!)).toBeLessThanOrEqual(within));
  });

  it.each(golden.pairs)('pairs: $name', (c) => {
    const { likeness, rival, ...same } = solve.pair(c, golden.curves);
    expect(same).toEqual({ ms: c.expect.ms, unknown: c.expect.unknown, bestMs: c.expect.bestMs, halvesMs: c.expect.halvesMs });
    for (const [actual, expected] of [[likeness, c.expect.likeness], [rival, c.expect.rival]] as const) {
      if (expected === null) expect(actual).toBeNull();
      else expect(Math.abs(actual! - expected)).toBeLessThanOrEqual(within);
    }
  });

  it('are the right ones, and cover every reason not to know', () => {
    expect(golden.pairs.map((c) => c.expect.ms ?? c.expect.unknown)).toEqual([
      250, 1300, -800, 400, 250, 250, 250, 250,
      'unlike', 'quiet', 'quiet', 'quiet', 'flat', 'rival', 'edge', 'short', 'halves', 'halves', 'halves', 'faint',
    ]);
    const { likeness, halvesMs } = golden.pairs.find((c) => c.name.includes('only just alike'))!.expect;
    expect(halvesMs).toEqual([250, null]);
    expect(likeness).toBeGreaterThan(0.8);
    expect(likeness).toBeLessThan(0.85);
  });

  it('do not hang by a thread: no number is where another last digit would turn the answer', () => {
    for (const { expect: { likeness, rival } } of golden.pairs) {
      if (likeness === null) continue;
      for (const limit of [0.8, 0.85]) expect(Math.abs(likeness - limit)).toBeGreaterThan(0.005);
      if (rival !== null) expect(Math.abs(likeness - rival - 0.1)).toBeGreaterThan(0.005);
    }
  });

  it('are kept in a file no line ending can change', () => {
    expect(text).not.toMatch(/[\r\n]/);
    expect(golden.meta).toEqual(written().meta);
  });
});
