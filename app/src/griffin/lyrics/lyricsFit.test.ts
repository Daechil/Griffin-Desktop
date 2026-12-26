import { describe, expect, it } from 'vitest';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { betterOf, heldToLength, isRight, judged, lengthFit } from './lyricsFit';

describe('lengthFit', () => {
  const fit = (seconds: number | null, how: { exactly?: boolean; byRecording?: boolean } = {}, durationMs = 200_000) =>
    lengthFit(durationMs, seconds, how);

  it('is right up to exactly 3 s', () => {
    expect(fit(203)).toBe('right');
    expect(fit(197)).toBe('right');
    expect(fit(203.001)).toBe('suspect');
  });

  it('is right from 3 to exactly 6 s only for the very same names', () => {
    expect(fit(206, { exactly: true })).toBe('right');
    expect(fit(206)).toBe('suspect');
    expect(fit(206.001, { exactly: true })).toBe('suspect');
  });

  it('is suspect up to exactly 10 s, then another recording', () => {
    expect(fit(210, { exactly: true })).toBe('suspect');
    expect(fit(210.001, { exactly: true })).toBe('wrong');
  });

  it('never refuses a document asked for by its recording, only doubts it', () => {
    expect(fit(240, { byRecording: true })).toBe('suspect');
    expect(fit(203, { byRecording: true })).toBe('right');
  });

  it('says nothing against a length nobody knows', () => {
    expect(fit(null)).toBe('right');
    expect(fit(500, {}, 0)).toBe('right');
  });
});

describe('judged', () => {
  const lines = [line(1000, 'one'), line(190_000, 'two')];
  const result = (extra: Partial<LyricsResult> = {}): LyricsResult => ({
    source: 'lrclib', label: 'LRCLIB', lines, ttml: '<tt/>', lrc: 'lrc', rawFormat: 'lrc', wordSynced: false, synced: true, ...extra,
  });
  const song = { durationMs: 200_000, isrc: null };

  it('marks doubtful words and leaves everything about them as it was', () => {
    const before = result();
    expect(judged(before, { matchedDurationSec: 208 }, song)).toEqual({ ...before, timingSuspect: true, matchedDurationSec: 208 });
    expect(judged(before, { matchedDurationSec: 205 }, song)?.timingSuspect).toBe(true);
    expect(judged(before, { matchedDurationSec: 205, matchedExactly: true }, song)?.timingSuspect).toBeUndefined();
    expect(judged(before, { matchedDurationSec: 201 }, song)).toEqual({ ...before, matchedDurationSec: 201 });
    expect(judged(before, {}, song)).toEqual(before);
  });

  it('refuses another recording found by name, and only doubts a document its ISRC named', () => {
    expect(judged(result(), { matchedDurationSec: 226 }, song)).toBeNull();
    const byIsrc = { durationMs: 200_000, isrc: 'USABC1234567' };
    expect(judged(result({ source: 'lrc-red' }), { matchedDurationSec: 226 }, byIsrc)?.timingSuspect).toBe(true);
    expect(judged(result({ source: 'bini' }), { matchedDurationSec: 226 }, byIsrc)?.timingSuspect).toBe(true);
    expect(judged(result({ source: 'lrc-red' }), { matchedDurationSec: 226 }, song)).toBeNull();
    // Knowing the ISRC does not make a search by name one by recording.
    expect(judged(result({ source: 'better-lyrics' }), { matchedDurationSec: 226 }, byIsrc)).toBeNull();
  });

  it('doubts words whose last line starts more than 2 s after the song ends', () => {
    const ending = (ms: number) => judged(result({ lines: [line(1000, 'one'), line(ms, 'last'), line(ms + 9000, '')] }), {}, song)?.timingSuspect;
    expect(ending(202_000)).toBeUndefined();
    expect(ending(202_001)).toBe(true);
  });

  it('says nothing while the song’s length is unknown', () => {
    expect(judged(result(), { matchedDurationSec: 30 }, { durationMs: 0, isrc: null })).toEqual({ ...result(), matchedDurationSec: 30 });
  });

  it('does not hold what the playing video itself gave to any length', () => {
    for (const source of ['youtube-captions', 'youtube-music'] as const) {
      const own = result({ source, lines: [line(300_000, 'late')] });
      expect(judged(own, { matchedDurationSec: 300 }, song)).toEqual(own);
    }
  });

  it('has no times to doubt in plain words', () => {
    const plain = result({ synced: false, lines: [line(0, 'one')] });
    expect(judged(plain, { matchedDurationSec: 208 }, song)?.timingSuspect).toBeUndefined();
  });
});

describe('heldToLength, for words that came without a stated length', () => {
  const phone = (extra: Partial<LyricsResult> = {}): LyricsResult => ({
    source: 'lrclib', label: 'Phone', lines: [line(210_000, 'late')], ttml: '<tt/>', wordSynced: false, synced: true, ...extra,
  });
  it('doubts words that outlast the song, keeps a mark already there, and passes nothing through as it is', () => {
    expect(heldToLength(phone(), 200_000)?.timingSuspect).toBe(true);
    expect(heldToLength(phone(), 209_000)?.timingSuspect).toBeUndefined();
    expect(heldToLength(phone(), 0)?.timingSuspect).toBeUndefined();
    expect(heldToLength(phone({ timingSuspect: true }), 300_000)?.timingSuspect).toBe(true);
    expect(heldToLength(null, 200_000)).toBeNull();
    expect(heldToLength(undefined, 200_000)).toBeUndefined();
  });
});

describe('betterOf', () => {
  const right = { label: 'right' } as LyricsResult;
  const doubtful = { label: 'doubtful', timingSuspect: true } as LyricsResult;
  const other = { label: 'other', timingSuspect: true } as LyricsResult;
  it('takes a later answer only when it is right or the first one is missing', () => {
    expect(betterOf(doubtful, right)).toBe(right);
    expect(betterOf(doubtful, other)).toBe(doubtful);
    expect(betterOf(doubtful, null)).toBe(doubtful);
    expect(betterOf(null, other)).toBe(other);
    expect(betterOf(null, null)).toBeNull();
    expect([isRight(right), isRight(doubtful), isRight(null)]).toEqual([true, false, false]);
  });
});
