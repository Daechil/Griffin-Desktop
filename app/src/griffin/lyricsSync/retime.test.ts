// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { isGap, line, type LyricLine } from '@/lyrics/model';
import { parseTtml } from '@/lyrics/parse';
import type { LyricsResult } from '@/lyrics/repository';
import { VersionTimeMap } from '@/playback/versionSwitch';
import { songLinesOnVideoTime, songLyricsOnVideoTime } from './retime';

const s = (seconds: number) => Math.round(seconds * 1000);
/** Song time → video time: [song start, video start, length], in seconds. */
const songToVideo = (...segments: [number, number, number][]) =>
  new VersionTimeMap(segments.map(([from, to, length]) => ({ fromStartMs: s(from), toStartMs: s(to), durationMs: s(length) })));
const word = (text: string, start: number, end: number) => ({ text, startMs: s(start), endMs: s(end), syllables: [] });
const starts = (lines: LyricLine[]) => lines.map((l) => [l.timeMs / 1000, l.text]);

describe('song time → video time: lines', () => {
  it('song time → video time: 12 s of talk first puts the first line 12 s later, after a rest', () => {
    const moved = songLinesOnVideoTime([line(s(1), 'one'), line(s(5), 'two')], songToVideo([0, 12, 200]));
    expect(starts(moved)).toEqual([[0, ''], [13, 'one'], [17, 'two']]);
  });

  it('song time → video time: YouTube’s own map runs video → song, so it goes in inverted', () => {
    const fromYouTube = new VersionTimeMap([{ fromStartMs: 12_000, toStartMs: 0, durationMs: 200_000 }]);
    const lines = [line(s(20), 'one')];
    expect(starts(songLinesOnVideoTime(lines, fromYouTube.inverted())).at(-1)).toEqual([32, 'one']);
    // Put in as it came it would move the words the wrong way.
    expect(starts(songLinesOnVideoTime(lines, fromYouTube)).at(-1)).toEqual([8, 'one']);
  });

  it('song time → video time: a scene in the middle rests the words and shifts what follows', () => {
    const moved = songLinesOnVideoTime([line(s(10), 'one'), line(s(50), 'two'), line(s(70), 'three')], songToVideo([0, 0, 60], [60, 85, 100]));
    expect(starts(moved)).toEqual([[10, 'one'], [50, 'two'], [60, ''], [95, 'three']]);
    // The line before the scene ends with it, or the default view would sing it through the scene.
    expect(moved[1]!.sungUntilMs).toBe(s(60));
  });

  it('song time → video time: lines of a stretch the video leaves out are gone', () => {
    const moved = songLinesOnVideoTime([line(s(10), 'one'), line(s(45), 'cut'), line(s(59.9), 'cut too'), line(s(60), 'two')], songToVideo([0, 0, 40], [60, 40, 100]));
    expect(starts(moved)).toEqual([[10, 'one'], [40, 'two']]);
  });

  it('song time → video time: talk, a scene and a cut together', () => {
    const map = songToVideo([0, 12, 48], [48, 80, 32], [100, 112, 80]);
    const lines = [
      line(s(3), 'a b', { words: [word('a', 3, 3.5), word('b', 3.5, 4.25)] }),
      line(s(50), 'c', { words: [word('c', 50, 51)] }),
      line(s(90), 'cut', { words: [word('cut', 90, 91)] }),
      line(s(101), 'd', { words: [word('d', 101, 102)] }),
    ];
    const moved = songLinesOnVideoTime(lines, map);
    expect(starts(moved)).toEqual([[0, ''], [15, 'a b'], [60, ''], [82, 'c'], [113, 'd']]);
    expect(moved[1]!.words).toEqual([word('a', 15, 15.5), word('b', 15.5, 16.25)]);
    expect(moved[4]!.words).toEqual([word('d', 113, 114)]);
  });

  it('song time → video time: rests only for a video-only stretch of 4 s or more', () => {
    const rests = (scene: number) => songLinesOnVideoTime([line(s(1), 'one'), line(s(60), 'two')], songToVideo([0, 0, 30], [30, 30 + scene, 100])).filter(isGap).length;
    expect(rests(3.999)).toBe(0);
    expect(rests(4)).toBe(1);
    const intro = (talk: number) => songLinesOnVideoTime([line(0, 'one')], songToVideo([0, talk, 100])).filter(isGap).length;
    expect(intro(3.999)).toBe(0);
    expect(intro(4)).toBe(1);
  });
});

describe('song time → video time: inside a line', () => {
  it('moves syllables and the answering vocal with their words', () => {
    const moved = songLinesOnVideoTime(
      [
        line(s(5), 'enough', {
          words: [{ text: 'enough', startMs: s(5), endMs: s(6), syllables: [{ startMs: s(5), endMs: s(5.4), startChar: 0, endChar: 1 }, { startMs: s(5.4), endMs: s(6), startChar: 1, endChar: 6 }] }],
          background: line(s(6), '(ooh)', { words: [word('(ooh)', 6, 7)] }),
          alignment: 'end',
        }),
      ],
      songToVideo([0, 2, 100]),
    );
    expect(moved).toHaveLength(1);
    expect(moved[0]!.words[0]!.syllables.map((x) => [x.startMs, x.endMs])).toEqual([[7000, 7400], [7400, 8000]]);
    expect(moved[0]!.background).toMatchObject({ timeMs: 8000, words: [{ startMs: 8000, endMs: 9000 }] });
    expect(moved[0]!.alignment).toBe('end');
  });

  it('sings the words after a scene in mid-line after it, and puts no rest inside the line', () => {
    const moved = songLinesOnVideoTime([line(s(58), 'a b', { words: [word('a', 58, 61), word('b', 61, 62)] })], songToVideo([0, 0, 60], [60, 80, 100]));
    expect(starts(moved)).toEqual([[58, 'a b']]);
    // "a" ends with its own stretch instead of being held through the scene.
    expect(moved[0]!.words).toEqual([word('a', 58, 60), word('b', 81, 82)]);
  });

  it('keeps a line whose start is just before a stretch when most of it is sung inside, and drops one mostly cut', () => {
    const map = songToVideo([60, 10, 100]);
    const at = (start: number, end: number) => songLinesOnVideoTime([line(s(start), 'x', { sungUntilMs: s(end) })], map).filter((l) => !isGap(l));
    expect(at(59, 63)).toMatchObject([{ timeMs: s(10), sungUntilMs: s(13) }]);
    expect(at(57, 61)).toEqual([]);
  });

  it('moves the rests the song already had, drops ones too short to keep, and never doubles one', () => {
    const lines = [line(0, ''), line(s(6), 'one', { sungUntilMs: s(8) }), line(s(8), ''), line(s(20), 'two')];
    expect(starts(songLinesOnVideoTime(lines, songToVideo([0, 12, 100])))).toEqual([[0, ''], [18, 'one'], [20, ''], [32, 'two']]);
    expect(starts(songLinesOnVideoTime(lines, songToVideo([0, 0, 10], [19, 10, 100])))).toEqual([[0, ''], [6, 'one'], [11, 'two']]);
  });

  it('leaves the lines it was given alone', () => {
    const lines = [line(s(1), 'one', { words: [word('one', 1, 2)] })];
    const before = structuredClone(lines);
    songLinesOnVideoTime(lines, songToVideo([0, 12, 100]));
    expect(lines).toEqual(before);
  });
});

describe('song time → video time: a whole result', () => {
  const lines = [line(s(1), 'a b', { words: [word('a', 1, 1.5), word('b', 1.5, 2)] }), line(s(3), 'c', { words: [word('c', 3, 4)] })];
  const result = (extra: Partial<LyricsResult> = {}): LyricsResult => ({
    source: 'better-lyrics', label: 'BetterLyrics', lines, ttml: '<tt>old</tt>', lrc: 'old', rawFormat: 'ttml', wordSynced: true, synced: true, matchedDurationSec: 200, ...extra,
  });

  it('writes every form again from the moved lines', () => {
    const moved = songLyricsOnVideoTime(result(), songToVideo([0, 12, 200]))!;
    expect(starts(moved.lines)).toEqual([[0, ''], [13, 'a b'], [15, 'c']]);
    expect(parseTtml(moved.ttml).filter((l) => l.text).map((l) => [l.timeMs, l.words.map((w) => w.startMs)])).toEqual([[13_000, [13_000, 13_500]], [15_000, [15_000]]]);
    expect(moved.lrc).toBe('[00:13.00]<00:13.00>a <00:13.50>b\n[00:15.00]<00:15.00>c');
    expect(moved).toMatchObject({ rawFormat: 'ttml', synced: true, wordSynced: true, source: 'better-lyrics' });
  });

  it('says that its times were moved', () => {
    expect(songLyricsOnVideoTime(result(), songToVideo([0, 12, 200]))!.retimed).toBe(true);
  });

  it('no longer states the song’s length: the words are the video’s now', () => {
    expect(songLyricsOnVideoTime(result(), songToVideo([0, 12, 200]))!.matchedDurationSec).toBeUndefined();
  });

  it('keeps an LRC an LRC, and says when no line is timed by word any more', () => {
    const mixed = [lines[0]!, line(s(100), 'plain')];
    const moved = songLyricsOnVideoTime(result({ lines: mixed, rawFormat: 'lrc' }), songToVideo([50, 0, 100]))!;
    expect(moved).toMatchObject({ rawFormat: 'lrc', wordSynced: false, synced: true, lrc: '[00:50.00]plain' });
  });

  it('is null when the video has none of the words, or they had no times', () => {
    expect(songLyricsOnVideoTime(result(), songToVideo([100, 0, 50]))).toBeNull();
    expect(songLyricsOnVideoTime(result({ synced: false, wordSynced: false, lines: [line(0, 'plain')] }), songToVideo([0, 12, 200]))).toBeNull();
  });
});
