import { describe, expect, it } from 'vitest';
import { exportExpected } from './exportExpected';
import type { ManualSync, SongSyncRecord } from './offsets';

const byHand = (ms: number, more: Partial<ManualSync> = {}): SongSyncRecord => ({
  v: 1,
  trackKey: 'song1',
  manual: { ms, baseMs: 0, epoch: 0, lyricsId: 'L1', audioKey: 'yt:song1', setAt: 1, ...more },
});

describe('the expected offset of a benchmark song', () => {
  it.each([
    ['both', 1000, byHand(300), { globalMs: 1000, songMs: 300, expectedMs: 1300 }],
    ['the global value alone', 1000, undefined, { globalMs: 1000, songMs: 0, expectedMs: 1000 }],
    ['the song value alone', 0, byHand(-700), { globalMs: 0, songMs: -700, expectedMs: -700 }],
    ['neither', 0, undefined, { globalMs: 0, songMs: 0, expectedMs: 0 }],
    ['a song put at 0 by hand', 0, byHand(0), { globalMs: 0, songMs: 0, expectedMs: 0 }],
  ])('%s', (_name, globalMs, record, expected) => expect(exportExpected({ globalMs, record })).toEqual(expected));

  it("leaves out the floating lyrics window's own value", () => {
    expect(exportExpected({ globalMs: 1000, record: byHand(300), floatingMs: 500 })).toEqual({ globalMs: 1000, songMs: 300, expectedMs: 1300 });
    expect(exportExpected({ globalMs: 0, record: undefined, floatingMs: -500 })).toEqual({ globalMs: 0, songMs: 0, expectedMs: 0 });
  });

  it('counts the whole manual value: its base, and a global value carried over', () => {
    expect(exportExpected({ globalMs: 0, record: byHand(300, { baseMs: 23_000 }) }).expectedMs).toBe(23_300);
    expect(exportExpected({ globalMs: 0, record: byHand(300), carry: { epoch: 1, ms: 1000 } }).expectedMs).toBe(1300);
  });

  it('never takes the answer from the automatic value it is to judge', () => {
    const auto = { ms: 900, audioKey: 'yt:song1', lyricsId: 'L1', algo: 1, kind: 'constant', state: 'applied', confidence: 1, at: 1 } as const;
    expect(exportExpected({ globalMs: 200, record: { v: 1, trackKey: 'song1', auto } })).toEqual({ globalMs: 200, songMs: 0, expectedMs: 200 });
    expect(exportExpected({ globalMs: 200, record: { ...byHand(300), auto } }).expectedMs).toBe(500);
  });

  it('gives the global value as it is applied, so the sum always holds', () => {
    expect(exportExpected({ globalMs: 9000, record: byHand(300) })).toEqual({ globalMs: 5000, songMs: 300, expectedMs: 5300 });
  });
});
