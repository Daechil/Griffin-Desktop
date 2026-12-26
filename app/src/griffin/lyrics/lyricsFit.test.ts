import { describe, expect, it } from 'vitest';
import { lengthFit } from './lyricsFit';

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
