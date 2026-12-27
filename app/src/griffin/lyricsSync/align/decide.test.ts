import { describe, expect, it, vi } from 'vitest';
import { actionFor, align, BIAS_SEC, decideSong, guessesIn, judgeWindow, replacesApplied, soleAnswer, stateFor, type AlignRequest, type Measured, type SongResult, type WindowReading } from './decide';
import { curveOf, lyricsOf, random, sing, windowOf, type Sung } from './synth';
import { buildTarget, frameOf, HOP_SEC, type LyricsKind } from './target';

const REACH = frameOf(6);
const KINDS: LyricsKind[] = ['word', 'lineEnd', 'lineStart'];

/** A bump of [height] at [sec], about 0.4 s wide. */
const bump = (height: number, sec: number) => (at: number) => height * Math.exp(-0.5 * ((at - sec) / 0.2) ** 2);
/** Scores over ±6 s: the bumps on an uneven ground. */
function measured(bumps: ((at: number) => number)[], extra: Partial<Measured> = {}): Measured {
  const next = random(3);
  const scores = Array.from({ length: 2 * REACH + 1 }, (_, i) => bumps.reduce((sum, b) => sum + b((i - REACH) * HOP_SEC), 0.05 * (next() - 0.5)));
  return {
    scores, kind: 'lineEnd', hasVoice: true, phrasesAt: () => 6, unmoved: 0, biasSec: 0,
    search: { from: -REACH, to: REACH, pickFrom: -REACH, pickTo: REACH, pull: true },
    ...extra,
  };
}

describe('whether a window is believed', () => {
  const flawsOf = (m: Measured) => judgeWindow(m).flaws;

  it('is, when all seven tests pass', () => {
    const good = judgeWindow(measured([bump(0.8, 2)]));
    expect(good.flaws).toEqual([]);
    expect(good.measuredSec).toBeCloseTo(2, 1);
  });

  it('1: not when the best is low, a little lower for line starts alone', () => {
    const low = measured([bump(0.43, 2)]);
    expect(flawsOf(low)).toEqual(['score']);
    expect(flawsOf({ ...low, kind: 'lineStart' })).toEqual([]);
    expect(flawsOf({ ...measured([bump(0.37, 2)]), kind: 'lineStart' })).toEqual(['score']);
  });

  it('2: not when another peak is nearly as high, by difference or by ratio', () => {
    expect(flawsOf(measured([bump(0.8, 2), bump(0.7, -1.5)]))).toEqual(['rival']);
    expect(flawsOf(measured([bump(0.8, 2), bump(0.55, -1.5)]))).toEqual([]);
    // Not a rival: the shoulder of the same peak, or one under 1.2 s away.
    expect(flawsOf(measured([bump(0.8, 2), bump(0.75, 2.9)]))).toEqual([]);
  });

  it('3: not when it stands out too little, by a softer rule for words', () => {
    const m = measured([bump(0.5, 2)]);
    const rough = { ...m, scores: m.scores.map((s, i) => s! + 0.07 * Math.sin(i / 9)) };
    expect(judgeWindow(rough).prominence).toBeGreaterThan(4);
    expect(judgeWindow(rough).prominence).toBeLessThan(10);
    const spreadTo = (prominence: number) => ({ ...m, scores: m.scores.map((s, i) => (Math.abs((i - REACH) * HOP_SEC - 2) < 1 ? s : ((i % 3) - 1) * (0.5 / prominence / 1.4826))) });
    expect(flawsOf(spreadTo(4.5))).toContain('prominence');
    expect(flawsOf({ ...spreadTo(4.5), kind: 'word' })).not.toContain('prominence');
    expect(flawsOf({ ...spreadTo(3.5), kind: 'word' })).toContain('prominence');
    // Hardly any spread at all says the scores mean nothing.
    expect(flawsOf({ ...m, scores: m.scores.map((_, i) => bump(0.8, 2)((i - REACH) * HOP_SEC)) })).toEqual(['prominence']);
  });

  it('4: not at the end of the search, nor beside a move without a score', () => {
    expect(flawsOf(measured([bump(0.8, 6.1)]))).toEqual(['edge']);
    const m = measured([bump(0.8, 2)]);
    const top = m.scores.indexOf(Math.max(...(m.scores as number[])));
    expect(flawsOf({ ...m, scores: m.scores.map((s, i) => (i > top ? null : s)) })).toEqual(['edge']);
    const search = { ...m.search, pickFrom: frameOf(-2), pickTo: frameOf(1.9), pull: false };
    expect(flawsOf({ ...m, search })).toContain('edge');
  });

  it('5: not without a voice', () => {
    expect(flawsOf(measured([bump(0.8, 2)], { hasVoice: false }))).toEqual(['voice']);
  });

  it('6: not with under 4 phrases where the lyrics are moved to', () => {
    const phrasesAt = vi.fn((offset: number) => (offset > 1 ? 3 : 9));
    expect(flawsOf(measured([bump(0.8, 2)], { phrasesAt }))).toEqual(['phrases']);
    expect(flawsOf(measured([bump(0.8, 2)], { phrasesAt: () => 4 }))).toEqual([]);
  });

  it('7: not when leaving the lyrics alone is as good, unless they are right already', () => {
    expect(flawsOf(measured([bump(0.8, 2)], { unmoved: 0.75 }))).toEqual(['gain']);
    expect(flawsOf(measured([bump(0.8, 2)], { unmoved: null }))).toEqual([]);
    expect(flawsOf(measured([bump(0.8, 0.1)], { unmoved: 0.78 }))).toEqual([]);
    expect(flawsOf(measured([bump(0.8, -0.3)], { unmoved: 0.78 }))).toEqual(['gain']);
    // What is right already is counted after the method's own lateness.
    expect(flawsOf(measured([bump(0.8, 0.4)], { unmoved: 0.78, biasSec: 0.3 }))).toEqual([]);
  });

  it('needs a score for half of the moves', () => {
    const m = measured([bump(0.8, 2)]);
    const from = (first: number) => ({ ...m, scores: m.scores.map((s, i) => (i < first ? null : s)) });
    expect(flawsOf(from(REACH + 2))).toContain('unscored');
    expect(flawsOf(from(REACH - 2))).not.toContain('unscored');
    expect(judgeWindow({ ...m, scores: m.scores.map(() => null) })).toMatchObject({ measuredSec: null, score: 0, flaws: ['unscored'] });
  });

  it('takes the smaller of two moves that fit alike, but judges by the score itself', () => {
    const m = measured([bump(0.8, -4), bump(0.79, 1)]);
    expect(judgeWindow(m).measuredSec!).toBeCloseTo(1, 1);
    expect(judgeWindow(m).score).toBeGreaterThan(0.76);
    expect(judgeWindow({ ...m, search: { ...m.search, pull: false } }).measuredSec!).toBeCloseTo(-4, 1);
  });
});

describe('how much proof an offset needs', () => {
  const plain = { score: 0.5, ratio: 1.3 };
  const clear = { score: 0.5, ratio: 1.5 };
  const strong = { score: 0.6, ratio: 1.5 };
  type Sure = (typeof plain)[];
  const SIZES = { small: [100, 1500, -1500], middle: [1510, -6000], large: [6010, -45_000], beyond: [45_010] };
  const cells: [windows: number, size: keyof typeof SIZES, sure: Sure, action: SongResult['action']][] = [
    [3, 'small', [plain, plain], 'apply'], [3, 'small', [strong], null],
    [3, 'middle', [clear, clear, clear], 'apply'], [3, 'middle', [clear, clear, plain], null], [3, 'middle', [strong, strong], null],
    [3, 'large', [clear, clear], 'propose'], [3, 'large', [clear, plain], null], [3, 'large', [strong], null],
    [2, 'small', [plain, plain], 'apply'], [2, 'small', [strong], null],
    [2, 'middle', [strong, strong], 'apply'], [2, 'middle', [strong, clear], null], [2, 'middle', [strong], null],
    [2, 'large', [clear, clear], 'propose'], [2, 'large', [clear, plain], null], [2, 'large', [strong], null],
    [1, 'small', [strong], 'apply'], [1, 'small', [clear], null], [1, 'small', [{ score: 0.9, ratio: 1.4 }], null],
    [1, 'middle', [strong], 'propose'], [1, 'middle', [clear], null],
    [1, 'large', [strong], null],
    [3, 'beyond', [strong, strong, strong], null], [0, 'small', [strong], null],
  ];
  it.each(cells)('%d windows, a %s one, %j: %s', (windows, size, sure, action) => {
    for (const ms of SIZES[size]) expect(actionFor(windows, ms, sure)).toBe(action);
  });
});

/** Readings of three windows sure of these offsets, each with a peak of its own there. */
function readings(offsets: number[], kind: LyricsKind = 'word', extra: Partial<WindowReading> = {}): WindowReading[] {
  return offsets.map((sec, i) => ({
    centerSec: 30 + 60 * i, measuredSec: sec, score: 0.7, rival: 0.2, ratio: 3.5, prominence: 8, phrases: 8, gain: 0.5, flaws: [],
    sums: {
      from: -REACH,
      parts: Array.from({ length: 2 * REACH + 1 }, (_, k) => {
        const top = 0.7 * Math.exp(-0.5 * (((k - REACH) * HOP_SEC - sec) / 0.2) ** 2);
        return { envTop: top, envLyrics: 1, envVoice: 1, onTop: top, onLyrics: 1, onVoice: 1 };
      }),
    },
    ...extra,
  }));
}

describe('what a song comes to', () => {
  const decide = (offsets: number[], kind: LyricsKind = 'word', biasSec = 0) => decideSong(readings(offsets, kind), offsets.length, kind, biasSec);

  it('is one offset when windows are within 0.12 s, or 0.18 s for line starts alone', () => {
    expect(decide([2, 2.05, 2.12])).toMatchObject({ kind: 'constant', action: 'apply' });
    expect(decide([2, 2.05, 2.13]).kind).toBe('inconsistent');
    expect(decide([2, 2.05, 2.13], 'lineEnd').kind).toBe('inconsistent');
    expect(decide([2, 2.05, 2.18], 'lineStart').kind).toBe('constant');
    expect(decide([2, 2.05, 2.19], 'lineStart').kind).toBe('inconsistent');
  });

  it('is taken from all windows added up, less what the method reads too late, in steps of 10 ms', () => {
    expect(decide([2, 2.06, 2.12]).ms).toBeGreaterThanOrEqual(2050);
    expect(decide([2, 2.06, 2.12]).ms).toBeLessThanOrEqual(2070);
    expect(decide([2, 2, 2], 'word', 0.05).ms).toBe(1950);
    expect(decideSong(readings([1.234]), 1, 'word').ms).toBe(1230);
  });

  it('weighs a window by what it holds: a fuller one counts for more', () => {
    const two = readings([1, 1.1]);
    for (const p of two[1]!.sums.parts) for (const key of ['envTop', 'envLyrics', 'envVoice', 'onTop', 'onLyrics', 'onVoice'] as const) p![key] *= 9;
    expect(decideSong(two, 2, 'word').ms!).toBeGreaterThan(1080);
  });

  it('is unsure when nothing can be divided, or no window is believed', () => {
    const empty = readings([1, 1]);
    for (const p of empty[0]!.sums.parts.concat(empty[1]!.sums.parts)) Object.assign(p!, { envLyrics: 0 });
    expect(decideSong(empty, 2, 'word')).toMatchObject({ kind: 'unsure', ms: null, action: null });
    expect(decideSong(readings([1, 1], 'word', { flaws: ['score'] }), 2, 'word').kind).toBe('unsure');
    expect(decideSong([], 0, 'word').kind).toBe('unsure');
  });

  it('is right already up to 0.25 s late or 0.15 s early, not including either', () => {
    for (const sec of [0, 0.24, -0.14]) expect(decide([sec, sec, sec])).toMatchObject({ kind: 'verified', action: null });
    for (const sec of [0.26, -0.16]) expect(decide([sec, sec, sec])).toMatchObject({ kind: 'constant', action: 'apply' });
    expect(Object.is(decide([0, 0, 0]).ms, 0)).toBe(true);
  });

  it('keeps to the table by the windows asked, not by those believed', () => {
    const three = readings([2, 2, 2]);
    three[2]!.flaws = ['voice'];
    expect(decideSong(three, 3, 'word').kind).toBe('unsure');
  });

  it('puts a window sure of something else before the table, and says how they differ', () => {
    expect(decide([0, 0.05, 0.9])).toMatchObject({ kind: 'inconsistent', drift: 'end', ms: null, action: null });
    expect(decide([0, 0.3, 0.6]).drift).toBe('tempo');
    expect(decide([0, 0.6, 0.1])).toMatchObject({ kind: 'inconsistent' });
    expect(decide([0, 0.6, 0.1])).not.toHaveProperty('drift');
    expect(decide([0, 0.6])).not.toHaveProperty('drift');
  });

  it('moves words by itself only from 1 s in the first release, and leaves a value that is nearly the same', () => {
    expect(stateFor({ kind: 'constant', action: 'apply', ms: 1000 })).toBe('applied');
    expect(stateFor({ kind: 'constant', action: 'apply', ms: -1000 })).toBe('applied');
    expect(stateFor({ kind: 'constant', action: 'apply', ms: 990 })).toBe('recorded');
    expect(stateFor({ kind: 'constant', action: 'apply', ms: 300 }, 0)).toBe('applied');
    expect(stateFor({ kind: 'constant', action: 'propose', ms: 9000 })).toBe('proposed');
    expect(stateFor({ kind: 'unsure', action: null, ms: null })).toBe('recorded');
    expect(stateFor({ kind: 'inconsistent', action: null, ms: null })).toBe('recorded');
    expect(replacesApplied(1300, 1440)).toBe(false);
    expect(replacesApplied(1300, 1150)).toBe(true);
  });

  it('is in use when the lyrics were found right already, however little they are off', () => {
    for (const sec of [0, 0.24, -0.14]) expect(stateFor(decide([sec, sec, sec]))).toBe('applied');
  });
});

// ---- Whole songs ----------------------------------------------------------------------------

interface Heard extends Partial<Omit<AlignRequest, 'target' | 'vocalsAt'>> {
  song: Sung[];
  kind: LyricsKind;
  durationSec: number;
  lateSec?: number;
  shiftSec?: number;
  seed?: number;
}
const listen = ({ song, kind, durationSec, lateSec = 0, shiftSec = 0, seed = 1, ...rest }: Heard) => {
  const curve = curveOf(song, durationSec, lateSec, seed + 100);
  const target = buildTarget(lyricsOf(song, kind, { shiftSec, waverSec: kind === 'word' ? 0 : 0.12, seed }), durationSec)!;
  // Made-up singing sets in where its lyrics say: there is nothing to make up for.
  return align({ target, durationSec, biasSec: 0, vocalsAt: async (at) => windowOf(curve, durationSec, at), ...rest });
};
const BREAKS: [number, number][] = [[70, 84], [140, 150]];
const songOf = (seed: number, lateSec: number, durationSec = 200) =>
  sing({ seed, from: 12 + Math.max(0, -lateSec), to: durationSec - 14 - Math.max(0, lateSec), breaks: durationSec > 150 ? BREAKS : [] });

describe('a made-up song', () => {
  it.each(KINDS)('gives back the offset it was given, within 0.1 s, or nothing (%s)', async (kind) => {
    let answers = 0;
    let asked = 0;
    for (const lateSec of [-3, -1.3, -0.4, 0.4, 1.3, 3]) {
      for (const seed of [1, 2, 3, 4]) {
        const result = await listen({ song: songOf(seed, lateSec), kind, durationSec: 200, lateSec, seed });
        asked++;
        if (result.kind === 'unsure') continue;
        answers++;
        expect(result.action).toBe('apply');
        expect(Math.abs(result.ms! - lateSec * 1000)).toBeLessThanOrEqual(100);
      }
    }
    expect(answers / asked).toBeGreaterThanOrEqual(0.7);
  });

  it.each(KINDS)('gives back up to 30 s when searched widely, as an offer only (%s)', async (kind) => {
    for (const lateSec of [-30, -15, 15, 30]) {
      const result = await listen({ song: songOf(2, lateSec, 240), kind, durationSec: 240, lateSec, wide: true });
      expect(result).toMatchObject({ kind: 'constant', action: 'propose' });
      expect(Math.abs(result.ms! - lateSec * 1000)).toBeLessThanOrEqual(100);
    }
  });

  it.each(KINDS)('is given back less what the method hears late, unless told otherwise (%s)', async (kind) => {
    for (const wide of [false, true]) {
      const heard = { song: songOf(1, 1.3, 240), kind, durationSec: 240, lateSec: 1.3, wide };
      const [plain, less] = [await listen(heard), await listen({ ...heard, biasSec: undefined })];
      expect(plain.kind).toBe('constant');
      expect(plain.ms! - less.ms!).toBeCloseTo(BIAS_SEC[kind] * 1000, -1);
    }
  });

  it('gives -3.0 s for right lyrics whose times 3 s were added to', async () => {
    const result = await listen({ song: songOf(1, 0), kind: 'word', durationSec: 200, shiftSec: 3 });
    expect(Math.abs(result.ms! + 3000)).toBeLessThanOrEqual(100);
    expect(result.action).toBe('apply');
  });

  it.each([1, 2, 3])('that is slow and says only when lines start is worked out, and right already (%d)', async (seed) => {
    const song = sing({ seed, to: 186, word: [0.4, 0.8], words: [4, 6], pause: [2, 5] });
    const result = await listen({ song, kind: 'lineStart', durationSec: 200, seed });
    expect(result).toMatchObject({ kind: 'verified', windowsAsked: 3 });
    expect(result.readings.every((r) => r.sums.parts[REACH] !== null)).toBe(true);
  });

  it('of 60 s has one window: enough to move it 1.2 s, not 3 s', async () => {
    const song = sing({ seed: 1, from: 6, to: 50 });
    const small = await listen({ song, kind: 'word', durationSec: 60, lateSec: 1.2 });
    expect(small).toMatchObject({ kind: 'constant', action: 'apply', windowsAsked: 1 });
    expect(small.readings[0]!.score).toBeGreaterThanOrEqual(0.6);
    expect(small.readings[0]!.ratio).toBeGreaterThanOrEqual(1.5);
    expect(Math.abs(small.ms! - 1200)).toBeLessThanOrEqual(100);
    expect(await listen({ song, kind: 'word', durationSec: 60, lateSec: 3 })).toMatchObject({ kind: 'constant', action: 'propose' });
  });

  it('is held to all its windows when one of them has no singing after all', async () => {
    const song = songOf(1, 2);
    const curve = curveOf(song, 200, 2, 7);
    const target = buildTarget(lyricsOf(song, 'word'), 200)!;
    const result = await align({ target, durationSec: 200, vocalsAt: async (at) => (at > 130 ? null : windowOf(curve, 200, at)) });
    expect(result).toMatchObject({ kind: 'unsure', windowsAsked: 3 });
    expect(result.readings.filter((r) => !r.flaws.length)).toHaveLength(2);
    expect(result.readings[2]!.flaws).toContain('voice');
  });

  it('is left alone without enough of it', async () => {
    const vocalsAt = vi.fn(async () => null);
    const short = buildTarget(lyricsOf(sing({ seed: 1, from: 2, to: 25 }), 'word'), 28)!;
    for (const wide of [false, true]) expect(await align({ target: short, durationSec: 28, vocalsAt, wide })).toMatchObject({ kind: 'unsure', windowsAsked: 0 });
    expect(vocalsAt).not.toHaveBeenCalled();
  });
});

describe('a sound that cannot be matched', () => {
  const durationSec = 200;
  const target = buildTarget(lyricsOf(songOf(1, 0), 'word'), durationSec)!;
  const flat = (value: () => number, db = -20) => {
    const frames = Math.ceil(durationSec / HOP_SEC);
    return { vocals: Array.from({ length: frames }, value), levelDb: new Array<number>(frames).fill(db) };
  };
  const numbersIn = (x: unknown): number[] => (typeof x === 'number' ? [x] : x && typeof x === 'object' ? Object.values(x).flatMap(numbersIn) : []);

  it.each([
    ['silence', () => flat(() => 0.9, -80)],
    ['nothing at all', () => flat(() => 0)],
    ['one even sound', () => flat(() => 0.6)],
    ['noise', () => flat(random(4))],
  ])('%s: nothing, and never NaN', async (_, make) => {
    const curve = make();
    for (const wide of [false, true]) {
      const result = await align({ target, durationSec, vocalsAt: async (at) => windowOf(curve, durationSec, at), wide });
      expect(result).toMatchObject({ kind: 'unsure', ms: null, action: null });
      expect(numbersIn(result).some(Number.isNaN)).toBe(false);
    }
  });

  it('rap without a pause: nothing', async () => {
    for (const seed of [1, 2, 3]) {
      const song = sing({ seed, from: 5, to: 190, word: [0.12, 0.2], words: [14, 18], pause: [0.02, 0.1] });
      for (const kind of KINDS) expect((await listen({ song, kind, durationSec, lateSec: 1.5, seed })).action).toBeNull();
    }
  });

  it('another song’s lyrics: nothing moved', async () => {
    let believed = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const curve = curveOf(songOf(seed + 50, 0), durationSec, 0, seed);
      for (const kind of KINDS) {
        const wrong = buildTarget(lyricsOf(songOf(seed, 0), kind), durationSec)!;
        const result = await align({ target: wrong, durationSec, vocalsAt: async (at) => windowOf(curve, durationSec, at) });
        if (result.action) believed++;
      }
    }
    expect(believed).toBe(0);
  });

  it('lines as regular as a clock: nothing, for a line too far fits as well', async () => {
    const song = Array.from({ length: 44 }, (_, i): Sung => [[12 + i * 4, 13.2 + i * 4], [13.3 + i * 4, 14.4 + i * 4]]);
    const result = await listen({ song, kind: 'word', durationSec, lateSec: 1.5 });
    expect(result.action).toBeNull();
    expect(result.readings.every((r) => r.flaws.includes('rival'))).toBe(true);
  });
});

describe('a wide search', () => {
  it('listens elsewhere when nobody sings in the middle', async () => {
    const song = sing({ seed: 3, from: 45, to: 200, breaks: [[88, 150]] });
    const asked: number[] = [];
    const curve = curveOf(song, 240, 10, 4);
    const target = buildTarget(lyricsOf(song, 'word'), 240)!;
    await align({ target, durationSec: 240, wide: true, vocalsAt: async (at) => (asked.push(at), windowOf(curve, 240, at)) });
    expect(asked.slice(0, 2)).toEqual([120, 96]);
  });

  it('runs the model no more often than allowed, and hears no window twice', async () => {
    for (const [maxRuns, windows] of [[undefined, 5], [6, 3], [2, 1]] as const) {
      const asked: number[] = [];
      const song = songOf(2, 15, 240);
      const curve = curveOf(song, 240, 15, 4);
      const target = buildTarget(lyricsOf(song, 'word'), 240)!;
      const result = await align({ target, durationSec: 240, wide: true, maxRuns, vocalsAt: async (at) => (asked.push(at), windowOf(curve, 240, at)) });
      expect(asked.length).toBeLessThanOrEqual(windows);
      expect(new Set(asked).size).toBe(asked.length);
      if (maxRuns === 2) expect(result.kind).toBe('unsure');
    }
  });

  it('gives up when two answers hold up: a song whose halves are sung alike', async () => {
    const verse = sing({ seed: 6, from: 0, to: 30 });
    const song = [10, 45, 80, 115, 150, 185].flatMap((at) => verse.map((l) => l.map(([a, b]): [number, number] => [a + at, b + at])));
    expect(await listen({ song, kind: 'word', durationSec: 240, lateSec: 10, wide: true })).toMatchObject({ kind: 'unsure', action: null });
  });

  it('takes the only guess that held up, unless a better one could not be tested', () => {
    expect(soleAnswer([{ score: 0.7, result: 'a' }], [0.6])).toBe('a');
    expect(soleAnswer([{ score: 0.7, result: 'a' }], [0.71])).toBeNull();
    expect(soleAnswer([{ score: 0.7, result: 'a' }, { score: 0.6, result: 'b' }], [])).toBeNull();
    expect(soleAnswer([], [])).toBeNull();
  });

  it('guesses the three highest peaks 2 s apart', () => {
    const scores = Array.from({ length: 1001 }, (_, i) => Math.max(...[[100, 0.5], [140, 0.6], [400, 0.4], [600, 0.7], [900, 0.3]].map(([at, h]) => h! - Math.abs(i - at!) / 100)));
    expect(guessesIn(scores, -500).map((g) => g.move)).toEqual([100, -360, -100]);
    expect(guessesIn([0.9, 0.5, null, 0.9, 0.5], 0)).toEqual([]);
  });
});
