import { describe, expect, it } from 'vitest';
import { line, type LyricLine } from '@/lyrics/model';
import { buildTarget, frameOf, guessedLengthSec, HOP_SEC } from './target';

const s = (sec: number) => Math.round(sec * 1000);
const word = (from: number, to: number) => ({ startMs: s(from), endMs: s(to), text: '가', syllables: [] });
const words = (...spans: [number, number][]) => line(s(spans[0]![0]), '가', { words: spans.map(([a, b]) => word(a, b)) });
const ended = (from: number, to: number, text = '가나다') => line(s(from), text, { sungUntilMs: s(to) });
/** What is expected at a moment: [sung, weight]. */
const at = (lines: LyricLine[], sec: number, durationSec = 100) => {
  const t = buildTarget(lines, durationSec)!;
  return [t.sung[frameOf(sec)], t.weight[frameOf(sec)]];
};
const SUNG = [1, 1];
const REST = [0, 1];
const UNKNOWN = [0, 0];

describe('lyrics timed by word', () => {
  const lines = [words([10, 10.5], [10.8, 11.2], [11.7, 12]), words([12.8, 13]), words([20, 21])];

  it('are sung from a word’s start to its end, and through pauses under 0.35 s', () => {
    expect(at(lines, 10.2)).toEqual(SUNG);
    expect(at(lines, 10.65)).toEqual(SUNG);
    expect(buildTarget(lines, 100)!.kind).toBe('word');
  });

  it('say nothing about pauses under 1.5 s, and are silent in longer ones', () => {
    expect(at(lines, 11.45)).toEqual(UNKNOWN);
    expect(at(lines, 12.4)).toEqual(UNKNOWN);
    expect(at(lines, 16)).toEqual(REST);
    expect(at(lines, 5)).toEqual(REST);
    expect(at(lines, 60)).toEqual(REST);
  });

  it('trust an answering voice half, except where the lead sings', () => {
    const answered = [{ ...words([10, 12]), background: words([11, 14]) }];
    expect(at(answered, 11.5)).toEqual(SUNG);
    expect(at(answered, 13)).toEqual([1, 0.5]);
  });
});

describe('lyrics timed by line', () => {
  it('are sung to the end a line states', () => {
    const lines = [ended(10, 13), ended(13.5, 16), ended(20, 22)];
    expect(buildTarget(lines, 100)!.kind).toBe('lineEnd');
    expect(at(lines, 12.9)).toEqual(SUNG);
    expect(at(lines, 13.2)).toEqual(UNKNOWN);
    expect(at(lines, 18)).toEqual(REST);
  });

  it('are sung as long as their letters take where only the start is known', () => {
    expect(guessedLengthSec('가나 다')).toBeCloseTo(0.84);
    expect(guessedLengthSec('カー')).toBeCloseTo(0.56);
    expect(guessedLengthSec('山川')).toBeCloseTo(0.8);
    expect(guessedLengthSec('La, la!')).toBeCloseTo(0.3);
    expect(guessedLengthSec('가 山 la')).toBeCloseTo(0.83);
    // The same letters taken apart are as long.
    expect(guessedLengthSec('가é'.normalize('NFD'))).toBeCloseTo(0.355);
  });

  it('say nothing from the guessed end to 0.3 s before the next line', () => {
    const lines = [line(s(10), '가나다라마바사아자차'), line(s(20), 'la'), line(s(30), '가'.repeat(40)), line(s(40), '가'.repeat(40)), line(s(43), '가')];
    expect(buildTarget(lines, 100)!.kind).toBe('lineStart');
    expect(at(lines, 12.7)).toEqual(SUNG);
    expect(at(lines, 13)).toEqual(UNKNOWN);
    expect(at(lines, 19.6)).toEqual(UNKNOWN);
    expect(at(lines, 19.85)).toEqual(REST);
    expect(at(lines, 20.7)).toEqual(SUNG); // at least 0.8 s
    expect(at(lines, 20.9)).toEqual(UNKNOWN);
    expect(at(lines, 35.9)).toEqual(SUNG); // at most 6 s
    expect(at(lines, 36.1)).toEqual(UNKNOWN);
    expect(at(lines, 42.8)).toEqual(SUNG); // and 0.15 s before the next line
    expect(at(lines, 42.92)).toEqual(REST);
    expect(at(lines, 60)).toEqual(UNKNOWN);
    expect(at(lines, 5)).toEqual(UNKNOWN);
  });
});

describe('phrase starts', () => {
  it('are lines after 0.6 s or more of silence, drawn as a bell', () => {
    const t = buildTarget([ended(10, 13), ended(13.5, 16), ended(16.7, 18)], 100)!;
    expect(t.phraseStartsSec).toEqual([10, 16.7]);
    const peak = frameOf(10);
    expect(t.starts[peak]).toBe(1);
    expect(t.starts[peak + 4]).toBeCloseTo(Math.exp(-0.5 * ((4 * HOP_SEC) / 0.1) ** 2));
    expect(t.starts[frameOf(13.5)]).toBe(0);
  });

  it('are drawn narrower for words, which waver less', () => {
    const peak = frameOf(10) + 4;
    expect(buildTarget([words([10, 11])], 100)!.starts[peak]!).toBeLessThan(buildTarget([ended(10, 11)], 100)!.starts[peak]!);
  });
});

describe('lines nobody sings', () => {
  it('leave rests, blanks and lone notes out: the lines around say the same', () => {
    const lines = [ended(10, 13), ended(30, 33)];
    const withRests = [line(0, ''), lines[0]!, line(s(13), '♪'), line(s(20), ' '), lines[1]!];
    expect(buildTarget(withRests, 100)).toEqual(buildTarget(lines, 100));
  });

  it('say nothing under credits near either end, and under section names', () => {
    for (const text of ['작사 가', '작곡: 나', '편곡 다', 'Lyrics by A', 'Composed by B', 'PRODUCED C', '作词 甲', '作曲 乙', '编曲：丙']) {
      const lines = [line(s(5), text), ended(12, 14), ended(50, 52), line(s(85), text)];
      const t = buildTarget(lines, 100)!;
      expect(t.lineCount).toBe(2);
      expect(at(lines, 8)).toEqual(UNKNOWN);
      expect(at(lines, 90)).toEqual(UNKNOWN);
      expect(at(lines, 2)).toEqual(REST);
    }
    expect(buildTarget([ended(50, 52, '작사 가')], 100)!.lineCount).toBe(1);
    expect(buildTarget([line(s(50), '[Chorus]'), ended(52, 54)], 100)!.lineCount).toBe(1);
  });

  it('do not trust lines that share the time 0, but do trust one', () => {
    expect(buildTarget([line(0, '가'), line(0, '나'), ended(30, 32)], 100)!.lineCount).toBe(1);
    expect(buildTarget([ended(0, 2), ended(30, 32)], 100)!.lineCount).toBe(2);
    expect(buildTarget([line(0, '가'), line(0, '나')], 100)).toBeNull();
    expect(buildTarget([], 100)).toBeNull();
  });
});

it('covers the lyrics of a longer cut to their end', () => {
  expect(buildTarget([ended(10, 12)], 100)!.frames).toBe(Math.ceil(100 / HOP_SEC));
  expect(buildTarget([ended(10, 12), ended(118, 120)], 100)!.frames).toBe(Math.ceil(120 / HOP_SEC));
});
