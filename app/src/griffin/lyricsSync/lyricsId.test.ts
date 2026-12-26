import { describe, expect, it } from 'vitest';
import { line } from '@/lyrics/model';
import { lyricsIdOf } from './lyricsId';
import fixture from './syncOffsets12Cells.fixture.json';

type Kind = 'sung' | 'gap' | 'blank';
const TEXT: Record<Kind, string> = { sung: 'x', gap: '', blank: '  ' };
const toLines = (rows: (string | number)[][]) => rows.map(([ms, kind]) => line(ms as number, TEXT[kind as Kind]));
const ids = fixture.lyricsIds.map((c) => lyricsIdOf(toLines(c.lines)));

describe('lyrics id', () => {
  it.each(fixture.lyricsIds)('$name', (c) => expect(lyricsIdOf(toLines(c.lines))).toBe(c.expect));

  it('is the same however a parser places gaps, and differs when any line moves, past the 33rd too', () => {
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids[4]).not.toBe(ids[3]);
  });

  it('depends on the times alone, not the words or whether they are timed', () => {
    const plain = [line(1_000, 'one'), line(2_000, 'two')];
    const other = [
      line(1_004, 'uno', { words: [{ startMs: 1_004, endMs: 1_500, text: 'uno', syllables: [] }], alignment: 'end' }),
      line(1_996, 'dos', { background: line(2_100, 'tres') }),
    ];
    expect(lyricsIdOf(other)).toBe(lyricsIdOf(plain));
    expect(lyricsIdOf(plain)).toMatch(/^[0-9a-f]{16}$/);
  });
});
