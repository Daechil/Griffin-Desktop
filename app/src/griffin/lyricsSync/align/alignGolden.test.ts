import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { line, type LyricLine } from '@/lyrics/model';
import { actionFor, align, type SongResult } from './decide';
import { MISHEARD, MISHEARD_SEC, type Misheard } from './misheard';
import { mixOf } from './score';
import { placeWindows, testWindows } from './spans';
import { curveOf, lyricsOf, random, sing, windowOf, type Curve, type Sung } from './synth';
import { buildTarget, HOP_SEC, type LyricsKind } from './target';
import { alignWhole, stretches, WHOLE_BIAS_SEC } from './whole';

/**
 * alignGolden.fixture.json: what goes in and what has to come out, for this app
 * and Android's. It is copied byte for byte, so it is one line without a line
 * break, which no Git setting rewrites. To write it again after the method
 * itself changed: ALIGN_GOLDEN_WRITE=1, this file alone.
 *
 * - `lines`: [start ms, text, end ms or null, words as [start ms, end ms], answering voice's words].
 * - `vocals`: two hex digits a frame, over 255; `quiet`: [from, to) frames at -60 dBFS, the rest at -20.
 * - A window around c starts at frame max(0, round((c - length / 2) / hop)) and holds floor(length / hop)
 *   frames, fewer at the end of the song; its seam is at half its frames, rounded down.
 * - `givenUp`: songs heard as a whole that only one of the last tests turns down; `levels` is their loudness in runs of [frames, dBFS].
 * - `expectWhole`: what the same song comes to when it is heard as a whole, in windows around `stretches` (whole.ts).
 */
const FILE = fileURLToPath(new URL('./alignGolden.fixture.json', import.meta.url));

type PackedLine = [number, string, number | null, [number, number][], [number, number][]?];
const words = (spans: [number, number][]) => spans.map(([startMs, endMs]) => ({ startMs, endMs, text: '가', syllables: [] }));
const unpack = (packed: PackedLine[]): LyricLine[] =>
  packed.map(([at, text, end, sung, answer]) =>
    line(at, text, { sungUntilMs: end, words: words(sung), ...(answer && { background: line(answer[0]![0], '가', { words: words(answer) }) }) }),
  );
const pack = (lines: LyricLine[]): PackedLine[] => lines.map((l) => [l.timeMs, l.text, l.sungUntilMs, l.words.map((w): [number, number] => [w.startMs, w.endMs])]);

interface TargetCase { name: string; durationSec: number; lines: PackedLine[] }
interface PlaceCase { name: string; durationSec: number; lines: PackedLine[]; tests: { offsetSec: number; middleSec: number; heard: number[] }[] }
interface TableCase { windows: number; ms: number; sure: { score: number; ratio: number }[] }
interface SongCase { name: string; durationSec: number; wide: boolean; biasSec: number; lines: PackedLine[]; vocals: string; quiet: [number, number][] }
interface GivenUpCase { name: string; durationSec: number; lines: PackedLine[]; vocals: string; levels: [number, number][] }

/** Runs of frames that are the same: [frames, sung, weight]. */
function runs(target: NonNullable<ReturnType<typeof buildTarget>>) {
  const out: [number, number, number][] = [];
  for (let f = 0; f < target.frames; f++) {
    const last = out.at(-1);
    if (last && last[1] === target.sung[f] && last[2] === target.weight[f]) last[0]++;
    else out.push([1, target.sung[f]!, target.weight[f]!]);
  }
  return out;
}

const unhex = (vocals: string) => Array.from({ length: vocals.length / 2 }, (_, f) => parseInt(vocals.slice(2 * f, 2 * f + 2), 16) / 255);
const heardIn = ({ vocals, quiet }: SongCase): Curve => ({
  vocals: unhex(vocals),
  levelDb: Array.from({ length: vocals.length / 2 }, (_, f) => (quiet.some(([a, b]) => f >= a && f < b) ? -60 : -20)),
});
const withoutSums = (result: SongResult) => ({ ...result, readings: result.readings.map(({ sums: _, ...r }) => r) });

const solve = {
  targets: ({ durationSec, lines }: TargetCase) => {
    const t = buildTarget(unpack(lines), durationSec)!;
    return { kind: t.kind, frames: t.frames, lineCount: t.lineCount, phraseStartsSec: t.phraseStartsSec, runs: runs(t), startsSum: t.starts.reduce((a, b) => a + b, 0) };
  },
  places: ({ durationSec, lines, tests }: PlaceCase) => {
    const t = buildTarget(unpack(lines), durationSec)!;
    return { windows: placeWindows(t, durationSec), tests: tests.map((x) => testWindows(t, durationSec, x.offsetSec, x.middleSec, x.heard)) };
  },
  table: ({ windows, ms, sure }: TableCase) => actionFor(windows, ms, sure),
  songs: async (c: SongCase) => {
    const { durationSec, wide, biasSec, lines } = c;
    const curve = heardIn(c);
    const result: SongResult = await align({
      target: buildTarget(unpack(lines), durationSec)!, durationSec, wide, biasSec,
      vocalsAt: async (at) => windowOf(curve, durationSec, at),
    });
    return withoutSums(result);
  },
  whole: async (c: SongCase) => {
    const curve = heardIn(c);
    const { durationSec, biasSec } = c;
    return { stretches: stretches(durationSec), ...withoutSums(await alignWhole({ lines: unpack(c.lines), durationSec, biasSec, vocalsAt: async (at) => windowOf(curve, durationSec, at) })) };
  },
  givenUp: async ({ durationSec, lines, vocals, levels }: GivenUpCase) => {
    const curve = { vocals: unhex(vocals), levelDb: levels.flatMap(([frames, db]) => new Array<number>(frames).fill(db)) };
    return withoutSums(await alignWhole({ lines: unpack(lines), durationSec, vocalsAt: async (at) => windowOf(curve, durationSec, at) }));
  },
};

// ---- What goes in ---------------------------------------------------------------------------

const every = (from: number, to: number, step: number, sungMs = 2000): PackedLine[] =>
  Array.from({ length: Math.floor((to - from) / step) }, (_, i) => [(from + i * step) * 1000, '가나다', (from + i * step) * 1000 + sungMs, []]);

function inputs() {
  const targets: TargetCase[] = [
    { name: 'words, with a bridged, a doubtful and a trusted pause and an answering voice', durationSec: 40, lines: [
      [0, '', null, []], [5000, '가가가', null, [[5000, 5500], [5800, 6200], [6700, 7000]]], [8000, '가', null, [[8000, 8400]], [[8300, 9900]]], [20_000, '가', null, [[20_000, 21_000]]],
    ] },
    { name: 'line ends, with credits, a section name and a lone note', durationSec: 60, lines: [
      [1000, 'Lyrics by A', null, []], [9000, '[Verse]', null, []], [12_000, '가나', 14_000, []], [14_300, '가나', 16_000, []], [20_000, '♪', null, []], [30_000, '가나', 33_000, []], [50_000, '작곡 가', null, []],
    ] },
    { name: 'line starts alone, in four scripts', durationSec: 60, lines: [
      [5000, '가나다라마 바사', null, []], [10_000, 'la la la la, la', null, []], [15_000, 'ラララ、ラー', null, []], [20_000, '山川山川', null, []], [21_000, '가'.repeat(30), null, []], [30_000, '가'.repeat(30), null, []], [45_000, '가 la 山', null, []],
    ] },
    { name: 'lines that share the time 0, and lyrics longer than the song', durationSec: 30, lines: [[0, '가', null, []], [0, '나', null, []], [10_000, '가나', 12_000, []], [33_000, '가나', 36_000, []]] },
  ];
  const near = { middleSec: 120, heard: [] };
  const places: PlaceCase[] = [
    ...[29.9, 30, 60, 76, 109, 240].map((durationSec): PlaceCase => ({ name: `an even song of ${durationSec} s`, durationSec, lines: every(1, durationSec, 4), tests: [] })),
    { name: 'the richest lyrics at the start, which 30 s early nobody hears', durationSec: 240, lines: [...every(2, 50, 3), ...every(52, 110, 7), ...every(150, 238, 5)], tests: [{ offsetSec: -30, ...near }, { offsetSec: 10, middleSec: 120, heard: [60, 200] }] },
    { name: 'the richest lyrics at the end, which 30 s late nobody hears', durationSec: 240, lines: [...every(2, 90, 5), ...every(130, 190, 7), ...every(190, 238, 3)], tests: [{ offsetSec: 30, ...near }] },
    { name: 'no lyrics to tell apart in the middle', durationSec: 200, lines: [...every(1, 80, 4), ...every(120, 199, 30)], tests: [] },
  ];
  const plain = { score: 0.5, ratio: 1.3 };
  const clear = { score: 0.5, ratio: 1.5 };
  const strong = { score: 0.6, ratio: 1.5 };
  const table: TableCase[] = [1, 2, 3].flatMap((windows) =>
    [1500, -1510, 6000, -6010, 45_000, 45_010].flatMap((ms) => [plain, clear, strong].flatMap((r) => [1, 2, 3].filter((n) => n <= windows).map((n) => ({ windows, ms, sure: new Array<typeof r>(n).fill(r) })))),
  );

  const breaks: [number, number][] = [[70, 84], [140, 150]];
  const hex = (curve: Curve) => curve.vocals.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');
  const song = (name: string, sung: Sung[], kind: LyricsKind, durationSec: number, lateSec: number, extra: Partial<SongCase> = {}, curve = curveOf(sung, durationSec, lateSec, 77)): SongCase => ({
    name, durationSec, wide: false, biasSec: 0, lines: pack(lyricsOf(sung, kind, { waverSec: kind === 'word' ? 0 : 0.12, seed: 5 })), vocals: hex(curve), quiet: [], ...extra,
  });
  const usual = sing({ seed: 2, from: 15, to: 182, breaks });
  const noise = random(4);
  const drifting = curveOf(usual, 200, 0, 77);
  const later = curveOf(usual, 200, 0.7, 77);
  const lastWindowFrom = placeWindows(buildTarget(lyricsOf(usual, 'word'), 200)!, 200)[2]! - 22;
  const songs = [
    song('words 1.3 s early', usual, 'word', 200, -1.3),
    song('line ends 3 s late, read 0.05 s late', usual, 'lineEnd', 200, 3, { biasSec: 0.05 }),
    song('line starts alone, right already', sing({ seed: 3, to: 186, word: [0.4, 0.8], words: [4, 6], pause: [2, 5] }), 'lineStart', 200, 0),
    song('60 s, 1.2 s late', sing({ seed: 1, from: 6, to: 50 }), 'word', 60, 1.2),
    song('90 s, 2.5 s late', sing({ seed: 4, from: 5, to: 80 }), 'word', 90, 2.5),
    song('searched widely, 30 s late', sing({ seed: 2, to: 196, breaks }), 'word', 240, 30, { wide: true }),
    song('searched widely, 30 s early', sing({ seed: 2, from: 42, to: 226, breaks }), 'lineStart', 240, -30, { wide: true }),
    song('off only at the end', usual, 'word', 200, 0, {}, { ...drifting, vocals: drifting.vocals.map((v, f) => (f * HOP_SEC < lastWindowFrom ? v : later.vocals[f]!)) }),
    song('too quiet to count in its first half', usual, 'word', 200, 2, { quiet: [[0, 4300]] }),
    song('noise', usual, 'word', 200, 0, {}, { ...drifting, vocals: drifting.vocals.map(() => noise()) }),
    song('one even sound', usual, 'word', 200, 0, {}, { ...drifting, vocals: drifting.vocals.map(() => 0.6) }),
  ];
  const misheard = (name: string, { lines, curve }: Misheard): GivenUpCase => {
    const levels: [number, number][] = [];
    for (const db of curve.levelDb) {
      const last = levels.at(-1);
      if (last?.[1] === db) last[0]++;
      else levels.push([1, db]);
    }
    return { name, durationSec: MISHEARD_SEC, lines: pack(lines), vocals: hex(curve), levels };
  };
  const givenUp = [
    misheard('a drowned voice whose echo is heard', MISHEARD.drownedVoice(3)),
    misheard('an echo 3 s off, by the line', MISHEARD.farEcho(1, 'lineEnd')),
    misheard('an echo 0.4 s behind the voice', MISHEARD.nearEcho(2)),
    misheard('a faint breath ahead of a voice that swells', MISHEARD.breathBefore(1)),
    misheard('a middle from another cut', MISHEARD.otherMiddle(1)),
    misheard('an instrument ahead of a voice that swells', MISHEARD.earlyStabs(1)),
    misheard('a riff far louder than the voice', MISHEARD.loudRiff(1)),
  ];
  return { targets, places, table, songs, givenUp };
}

async function written() {
  const { targets, places, table, songs, givenUp } = inputs();
  return {
    algorithm: 4,
    hopSec: HOP_SEC,
    mix: { word: mixOf('word'), lineEnd: mixOf('lineEnd'), lineStart: mixOf('lineStart') },
    wholeBiasSec: WHOLE_BIAS_SEC,
    // Android has to come within these.
    tolerance: { offsetSec: 0.01, value: 1e-6 },
    targets: targets.map((c) => ({ ...c, expect: solve.targets(c) })),
    places: places.map((c) => ({ ...c, expect: solve.places(c) })),
    table: table.map((c) => ({ ...c, expect: solve.table(c) })),
    songs: await Promise.all(songs.map(async (c) => ({ ...c, expect: await solve.songs(c), expectWhole: await solve.whole(c) }))),
    givenUp: await Promise.all(givenUp.map(async (c) => ({ ...c, expect: await solve.givenUp(c) }))),
  };
}
type Golden = Awaited<ReturnType<typeof written>>;

if (process.env.ALIGN_GOLDEN_WRITE) writeFileSync(FILE, JSON.stringify(await written()));
const text = readFileSync(FILE, 'utf8');
const golden = JSON.parse(text) as Golden;

/** The same shape and words, and numbers no further apart than the last digits a platform's sin and exp differ in. */
function expectSame(actual: unknown, expected: unknown, path = '') {
  if (typeof expected === 'number') {
    expect(typeof actual, path).toBe('number');
    expect(Math.abs((actual as number) - expected), path).toBeLessThanOrEqual(golden.tolerance.value);
  } else if (expected && typeof expected === 'object') {
    expect(Object.keys(actual as object).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) expectSame((actual as Record<string, unknown>)[key], value, `${path}.${key}`);
  } else expect(actual, path).toBe(expected);
}

describe('the answers both apps have to give', () => {
  it.each(golden.targets)('lyrics: $name', (c) => expectSame(solve.targets(c), c.expect));
  it.each(golden.places)('windows: $name', (c) => expectSame(solve.places(c), c.expect));
  it('the table of how much proof an offset needs', () => {
    for (const c of golden.table) expect(solve.table(c)).toBe(c.expect);
  });
  it.each(golden.songs)('songs: $name', async (c) => expectSame(await solve.songs(c), c.expect));
  it.each(golden.songs)('heard as a whole: $name', async (c) => expectSame(await solve.whole(c), c.expectWhole));

  it.each(golden.givenUp)('given up: $name', async (c) => expectSame(await solve.givenUp(c), c.expect));

  it('give up a song for each of the last tests', () => {
    // Which test turns a song down is part of the answer.
    expect(golden.givenUp.map((c) => c.expect.readings.map((r) => r.flaws))).toEqual(
      ['lowScore', 'bigMove', 'nearRival', 'notBetter', 'parts', 'signals', 'loudness'].map((why) => [[why], [], []]),
    );
  });

  it('cover each kind of lyrics and each way a song can come out', () => {
    const seen = golden.songs.map((c) => c.expect);
    expect(seen.map((r) => r.kind)).toEqual(['constant', 'constant', 'verified', 'constant', 'constant', 'constant', 'constant', 'inconsistent', 'unsure', 'unsure', 'unsure']);
    expect(seen.map((r) => r.action)).toEqual(['apply', 'apply', null, 'apply', 'apply', 'propose', 'propose', null, null, null, null]);
    expect(seen.map((r) => r.windowsAsked)).toEqual([3, 3, 3, 1, 2, 3, 3, 3, 3, 3, 3]);
    const known = [-1300, 2950, 0, 1200, 2500, 30_000, -30_000];
    known.forEach((ms, i) => expect(Math.abs(seen[i]!.ms! - ms)).toBeLessThanOrEqual(100));
    // Heard as a whole, a song is never moved by more than 6 s.
    expect(golden.songs.map((c) => c.expectWhole.kind)).toEqual(['constant', 'constant', 'verified', 'constant', 'constant', 'unsure', 'unsure', 'unsure', 'unsure', 'unsure', 'unsure']);
    known.slice(0, 5).forEach((ms, i) => expect(Math.abs(golden.songs[i]!.expectWhole.ms! - ms)).toBeLessThanOrEqual(100));
    expect(new Set(golden.targets.map((c) => c.expect.kind))).toEqual(new Set(['word', 'lineEnd', 'lineStart']));
    // The windows a wide search keeps although the richest lyrics cannot be heard.
    expect(golden.places.flatMap((c) => c.expect.tests.map((t) => t.length))).toEqual([2, 2, 2]);
  });

  it('are kept in a file no line ending can change', () => {
    expect(text).not.toMatch(/[\r\n]/);
    expect(text).not.toContain('null,null,null'); // nothing that was NaN or infinite
  });
});
