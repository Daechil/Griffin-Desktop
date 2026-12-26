// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { line } from '@/lyrics/model';
import { parseTtml } from '@/lyrics/parse';
import type { LyricsResult } from '@/lyrics/repository';
import { writeTtml } from '@/lyrics/ttml';
import { presentLyrics } from './presentLyrics';

const lines = [
  line(0, ''),
  line(12_000, 'one two', {
    words: [
      { startMs: 12_000, endMs: 12_500, text: 'one', syllables: [] },
      { startMs: 12_500, endMs: 13_000, text: 'two', syllables: [] },
    ],
    background: line(13_000, '(ooh)', { words: [{ startMs: 13_000, endMs: 13_400, text: '(ooh)', syllables: [] }] }),
  }),
  line(20_000, ''),
  line(30_000, 'three', { alignment: 'end', sungUntilMs: 31_000 }),
];
const result: LyricsResult = {
  source: 'better-lyrics', label: 'BetterLyrics', lines, ttml: writeTtml(lines), lrc: '[00:12.00]one two', rawFormat: 'ttml',
  wordSynced: true, synced: true, timingSuspect: true, matchedDurationSec: 208,
};

describe('presentLyrics', () => {
  it('takes the times off every form of doubtful words together', () => {
    const shown = presentLyrics(result, false);
    expect(shown.lines).toEqual([line(0, 'one two (ooh)'), line(0, 'three', { alignment: 'end' })]);
    expect(shown.ttml).not.toMatch(/begin=|end=/);
    expect(shown.lrc).toBe('one two (ooh)\nthree');
    expect([shown.synced, shown.wordSynced]).toEqual([false, false]);
    expect(shown.timingSuspect).toBe(true);
  });

  it('gives both lyrics views the same lines', () => {
    const shown = presentLyrics(result, false);
    const drawn = [...new DOMParser().parseFromString(shown.ttml, 'text/xml').getElementsByTagName('p')].map((p) => p.textContent);
    expect(drawn).toEqual(shown.lines.map((l) => l.text));
    expect(parseTtml(shown.ttml)).toEqual([]);
  });

  it('leaves the looked-up result as it was', () => {
    const before = structuredClone(result);
    presentLyrics(result, false);
    expect(result).toEqual(before);
  });

  it('answers the same object each time, so nothing is drawn again for it', () => {
    expect(presentLyrics(result, false)).toBe(presentLyrics(result, false));
  });

  it('keeps the times of a provider picked by hand, and of words that fit', () => {
    expect(presentLyrics(result, true)).toBe(result);
    const right = { ...result, timingSuspect: undefined };
    expect(presentLyrics(right, false)).toBe(right);
  });
});
