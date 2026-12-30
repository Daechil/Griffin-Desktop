import { describe, expect, it, vi } from 'vitest';
import { MISHEARD, MISHEARD_SEC } from './misheard';
import { curveOf, lyricsOf, random, sing, windowOf, type Curve, type Sung } from './synth';
import { frameOf, HOP_SEC, type LyricsKind } from './target';
import { alignWhole, doubtOf, joined, partsDisagree, stretches, WHOLE_BIAS_SEC } from './whole';

const KINDS: LyricsKind[] = ['word', 'lineEnd', 'lineStart'];
const DURATION = 200;
const BREAKS: [number, number][] = [[70, 84], [140, 150]];
const songOf = (seed: number, lateSec = 0) => sing({ seed, from: 12 + Math.max(0, -lateSec), to: DURATION - 14 - Math.max(0, lateSec), breaks: BREAKS });
const hear = (curve: Curve, durationSec = DURATION) => async (at: number) => windowOf(curve, durationSec, at);
/** Made-up singing sets in where its lyrics say: there is nothing to make up for. */
const listen = (song: Sung[], kind: LyricsKind, { lateSec = 0, shiftSec = 0, seed = 1, ...rest }: { lateSec?: number; shiftSec?: number; seed?: number; biasSec?: number } = {}) =>
  alignWhole({ lines: lyricsOf(song, kind, { shiftSec, waverSec: kind === 'word' ? 0 : 0.12, seed }), durationSec: DURATION, biasSec: 0, vocalsAt: hear(curveOf(song, DURATION, lateSec, seed + 100)), ...rest });

describe('a song listened to as a whole', () => {
  it.each(KINDS)('gives back the offset it was given, within 0.1 s, or nothing (%s)', async (kind) => {
    let answers = 0;
    for (const lateSec of [-3, -0.4, 1.3]) {
      for (const seed of [1, 2, 3]) {
        const result = await listen(songOf(seed, lateSec), kind, { lateSec, seed });
        if (result.kind === 'unsure') continue;
        answers++;
        expect(result.action).toBe('apply');
        expect(Math.abs(result.ms! - lateSec * 1000)).toBeLessThanOrEqual(100);
      }
    }
    expect(answers).toBeGreaterThanOrEqual(6);
  });

  it('is right already when nothing is off, and says what each half says', async () => {
    const result = await listen(songOf(1), 'word');
    expect(result).toMatchObject({ kind: 'verified', action: null, windowsAsked: 3 });
    expect(result.readings.map((r) => r.centerSec)).toEqual([100, 50, 150]);
    expect(result.readings.every((r) => !r.flaws.length && Math.abs(r.measuredSec!) < 0.1)).toBe(true);
  });

  it.each(KINDS)('is given back less what the method hears late, unless told otherwise (%s)', async (kind) => {
    const [plain, less] = [await listen(songOf(1, 1.3), kind, { lateSec: 1.3 }), await listen(songOf(1, 1.3), kind, { lateSec: 1.3, biasSec: undefined })];
    expect(plain.ms! - less.ms!).toBeCloseTo(WHOLE_BIAS_SEC[kind] * 1000, -1);
  });
});

it('lets the page draw while it works a song out', async () => {
  const song = songOf(1);
  const windows = stretches(DURATION).map((at) => windowOf(curveOf(song, DURATION, 0, 3), DURATION, at));
  let tasks = 0;
  const timer = setInterval(() => tasks++, 0);
  await alignWhole({ lines: lyricsOf(song, 'word'), durationSec: DURATION, vocalsAt: async () => windows.shift()! });
  clearInterval(timer);
  expect(tasks).toBeGreaterThanOrEqual(3);
});

describe('what is not answered', () => {
  it('lyrics that fit better more than 6 s away: another cut’s', async () => {
    for (const shiftSec of [-25, -15, -8, 8, 15, 25]) {
      const result = await listen(songOf(1), 'word', { shiftSec });
      expect(result).toMatchObject({ kind: 'unsure', ms: null, action: null });
      expect(result.readings[0]!.flaws).toContain('rival');
    }
  });

  it('a verse sung alike again and again, 15 s away from its place', async () => {
    const verse = sing({ seed: 6, from: 0, to: 11, pause: [0.3, 0.8] });
    const song = Array.from({ length: 12 }, (_, i) => 10 + 15 * i).flatMap((at) => verse.map((l) => l.map(([a, b]): [number, number] => [a + at, b + at])));
    expect((await listen(song, 'word', { shiftSec: 15 })).action).toBeNull();
  });

  it('another song’s lyrics', async () => {
    let believed = 0;
    for (let seed = 1; seed <= 8; seed++) {
      const vocalsAt = hear(curveOf(songOf(seed + 50), DURATION, 0, seed));
      for (const kind of KINDS) if ((await alignWhole({ lines: lyricsOf(songOf(seed), kind), durationSec: DURATION, vocalsAt })).ms !== null) believed++;
    }
    expect(believed).toBe(0);
  });

  it('a song whose second half is off by itself', async () => {
    const song = songOf(2);
    const [right, late] = [curveOf(song, DURATION, 0, 7), curveOf(song, DURATION, 0.6, 7)];
    const half = Math.round(100 / HOP_SEC);
    const result = await alignWhole({ lines: lyricsOf(song, 'word'), durationSec: DURATION, vocalsAt: hear({ ...right, vocals: right.vocals.map((v, f) => (f < half ? v : late.vocals[f]!)) }) });
    expect(result.kind).toBe('unsure');
    expect(result.readings.slice(1).some((r) => r.flaws.includes('rival'))).toBe(true);
  });

  it.each([
    ['silence', () => 0.9, -80],
    ['nothing at all', () => 0, -20],
    ['one even sound', () => 0.6, -20],
    ['noise', random(4), -20],
  ])('%s, and never NaN', async (_, value, db) => {
    const frames = Math.ceil(DURATION / HOP_SEC);
    const result = await alignWhole({ lines: lyricsOf(songOf(1), 'word'), durationSec: DURATION, vocalsAt: hear({ vocals: Array.from({ length: frames }, value), levelDb: new Array<number>(frames).fill(db) }) });
    expect(result).toMatchObject({ kind: 'unsure', ms: null, action: null });
    if (value() === value()) expect(result.readings.every((r) => r.measuredSec === null && r.flaws.includes('unscored'))).toBe(true);
    expect(result.readings.flatMap((r) => [r.score, r.rival, r.ratio, r.prominence, r.gain]).every(Number.isFinite)).toBe(true);
  });

  it('a song of which too little could be heard', async () => {
    const curve = curveOf(songOf(1), DURATION, 0, 3);
    const result = await alignWhole({ lines: lyricsOf(songOf(1), 'word'), durationSec: DURATION, vocalsAt: async (at) => (at > 90 ? null : windowOf(curve, DURATION, at)) });
    expect(result.kind).toBe('unsure');
    expect(result.readings[0]!.flaws).toContain('voice');
  });

  it('a song too short, over 7 minutes or with too few lines, without listening', async () => {
    const vocalsAt = vi.fn(async () => null);
    const [short, few] = [lyricsOf(sing({ seed: 1, from: 2, to: 25 }), 'word'), lyricsOf(songOf(1), 'word').slice(0, 5)];
    expect(await alignWhole({ lines: short, durationSec: 28, vocalsAt })).toMatchObject({ kind: 'unsure', windowsAsked: 0, readings: [] });
    expect(await alignWhole({ lines: few, durationSec: DURATION, vocalsAt })).toMatchObject({ kind: 'unsure', windowsAsked: 0 });
    expect(await alignWhole({ lines: lyricsOf(songOf(1), 'word'), durationSec: 421, vocalsAt })).toMatchObject({ kind: 'unsure', windowsAsked: 0 });
    expect(await alignWhole({ lines: [], durationSec: DURATION, vocalsAt })).toMatchObject({ kind: 'unsure', windowsAsked: 0 });
    expect(vocalsAt).not.toHaveBeenCalled();
  });
});

describe('an answer that passes every test and is still given up', () => {
  // Method 3 heard the words of each off by 0.86, 3.09, 3.07, 0.44, 0.21, 0.97, -0.57 and 1.58 s, where 0 is right, and moved all but the 0.21.
  it.each([
    ['a drowned voice whose echo is heard', MISHEARD.drownedVoice(3), 'lowScore'],
    ['the same 3 s off, by the word', MISHEARD.farEcho(2), 'lowScore'],
    ['the same 3 s off, by the line', MISHEARD.farEcho(1, 'lineEnd'), 'bigMove'],
    ['an echo 0.4 s behind the voice', MISHEARD.nearEcho(2), 'nearRival'],
    ['a faint breath ahead of a voice that swells', MISHEARD.breathBefore(1), 'notBetter'],
    ['a middle from another cut, which both halves follow', MISHEARD.otherMiddle(1), 'parts'],
    ['an instrument ahead of a voice that swells', MISHEARD.earlyStabs(1), 'signals'],
    ['a riff far louder than the voice', MISHEARD.loudRiff(1), 'loudness'],
  ])('%s', async (_, song, why) => {
    const result = await alignWhole({ ...song, durationSec: MISHEARD_SEC });
    expect(result).toMatchObject({ kind: 'unsure', ms: null, action: null, confidence: 0, windowsAsked: 3 });
    expect(result.readings.map((r) => r.flaws)).toEqual([[why], [], []]);
  });

  /** Scores of 0 but for the best at [top] and whatever is put beside it. */
  const TOP = 1400;
  const scoresWith = (score: number, beside: Record<number, number> = {}) => {
    const scores = new Float64Array(2 * frameOf(30) + 1);
    scores[TOP] = score;
    for (const [away, value] of Object.entries(beside)) scores[TOP + Number(away)] = value;
    return scores;
  };
  const doubt = (kind: LyricsKind, ms: number, score: number, { gain = 1, beside = {} }: { gain?: number; beside?: Record<number, number> } = {}) =>
    doubtOf({ kind, ms, top: TOP, gain }, scoresWith(score, beside));

  it.each<[LyricsKind, number]>([
    ['word', 0.25],
    ['lineEnd', 0.2],
    ['lineStart', 0.2],
  ])('a move that fits too poorly, but not lyrics left where they are (%s)', (kind, least) => {
    for (const ms of [-990, -150, 150, 990]) {
      expect(doubt(kind, ms, least)).toBeNull();
      expect(doubt(kind, ms, least - 1e-6)).toBe('lowScore');
    }
    for (const ms of [-140, 0, 140]) expect(doubt(kind, ms, 0.05)).toBeNull();
  });

  it('a move of a second or more by lines, which needs as good a fit as one by words', () => {
    for (const kind of ['lineEnd', 'lineStart'] as const) {
      for (const ms of [-1000, 1000, 5900]) {
        expect(doubt(kind, ms, 0.25)).toBeNull();
        expect(doubt(kind, ms, 0.25 - 1e-6)).toBe('bigMove');
        expect(doubt(kind, ms, 0.2 - 1e-6)).toBe('lowScore');
      }
      expect(doubt(kind, 990, 0.25 - 1e-6)).toBeNull();
    }
  });

  it('another peak nearly as high 0.2 to 0.6 s away, also when nothing would move', () => {
    for (const ms of [0, 400]) {
      for (const away of [-25, -9, 9, 25]) {
        expect(doubt('word', ms, 0.5, { beside: { [away]: 0.4501 } })).toBe('nearRival');
        expect(doubt('word', ms, 0.5, { beside: { [away]: 0.4499 } })).toBeNull();
      }
      // Nearer it is the same answer, further off a rival of the song's.
      for (const away of [-26, -8, 8, 26]) expect(doubt('word', ms, 0.5, { beside: { [away]: 0.4501 } })).toBeNull();
      // High, but on the way up to something else: no peak.
      expect(doubt('word', ms, 0.5, { beside: { 25: 0.46, 26: 0.47 } })).toBeNull();
    }
  });

  it('a move that is hardly better than none', () => {
    for (const ms of [-150, 150]) {
      expect(doubt('word', ms, 0.5, { gain: 0.05 })).toBeNull();
      expect(doubt('word', ms, 0.5, { gain: 0.05 - 1e-6 })).toBe('notBetter');
    }
    expect(doubt('word', 140, 0.5, { gain: 0 })).toBeNull();
  });

  it('a song of whose thirds two choose another answer', () => {
    const [same, other] = [TOP + 6, TOP - 7]; // 0.139 s and 0.163 s
    expect(partsDisagree([same, TOP, other], TOP)).toBe(false);
    expect(partsDisagree([other, TOP, other], TOP)).toBe(true);
    // A third with hardly any singing is not asked, and one alone says nothing.
    expect(partsDisagree([null, other, TOP], TOP)).toBe(false);
    expect(partsDisagree([null, other, other], TOP)).toBe(true);
    expect(partsDisagree([null, null, other], TOP)).toBe(false);
  });
});

it('a level that is no number counts as silence, and spoils nothing around it', async () => {
  const song = songOf(1);
  const curve = curveOf(song, DURATION, 0, 101);
  const broken = curve.levelDb.map((db, f) => (f % 500 === 250 ? [NaN, Infinity, -Infinity][(f / 250) % 3]! : db));
  const frames = joined([{ startFrame: 0, vocals: [0.5, 0.5, 0.5, 0.5], levelDb: [-20, NaN, Infinity, -Infinity], seams: [] }], 4 * HOP_SEC);
  expect(Array.from(frames.levelDb)).toEqual([-20, -120, -120, -120]);
  const result = await alignWhole({ lines: lyricsOf(song, 'word', { seed: 1 }), durationSec: DURATION, biasSec: 0, vocalsAt: hear({ ...curve, levelDb: broken }) });
  expect(result).toMatchObject({ kind: 'verified' });
  expect(result.readings.flatMap((r) => [r.score, r.rival, r.ratio, r.prominence, r.gain]).every(Number.isFinite)).toBe(true);
});

describe('the stretches a song is heard in', () => {
  it('leave no gap', () => {
    for (const sec of [30, 43.3, 60, 200, 420]) {
      const at = stretches(sec);
      const length = Math.min(43.3, sec);
      expect(at[0]! - length / 2).toBeCloseTo(0);
      expect(at.at(-1)! + length / 2).toBeCloseTo(sec);
      at.slice(1).forEach((c, i) => expect(c - at[i]!).toBeLessThanOrEqual(length + 1e-9));
    }
  });

  it('are put together with the later one from the middle of an overlap on, and what was not heard left out', () => {
    const part = (startFrame: number, value: number) => ({ startFrame, vocals: new Array<number>(100).fill(value), levelDb: new Array<number>(100).fill(-20), seams: [50] });
    const whole = joined([part(0, 0.1), part(80, 0.2), null, part(300, 0.3)], 500 * HOP_SEC);
    expect([whole.vocals[89], whole.vocals[90], whole.vocals[179], whole.vocals[180], whole.vocals[300]].map((v) => +v!.toFixed(1))).toEqual([0.1, 0.2, 0.2, 0, 0.3]);
    expect([whole.heard[179], whole.heard[180], whole.heard[299], whole.heard[300]]).toEqual([1, 0, 0, 1]);
    expect(whole.seams).toEqual([50, 90, 130, 300, 350]);
    expect(whole.vocals).toHaveLength(frameOf(500 * HOP_SEC));
  });
});
