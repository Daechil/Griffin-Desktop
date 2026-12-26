import { describe, expect, it } from 'vitest';
import { line } from '@/lyrics/model';
import { middlePlaces, phrasesAround, placeWindows, roomFor, testWindows, windowSecOf } from './spans';
import { buildTarget, type Target } from './target';

/** A 2 s line every [every] seconds, over each stretch. */
const lyrics = (durationSec: number, ...stretches: [from: number, to: number, every: number][]): Target =>
  buildTarget(
    stretches.flatMap(([from, to, every]) =>
      Array.from({ length: Math.floor((to - from) / every) }, (_, i) => line((from + i * every) * 1000, '가', { sungUntilMs: (from + i * every + 2) * 1000 })),
    ),
    durationSec,
  )!;
const even = (durationSec: number) => lyrics(durationSec, [1, durationSec, 4]);

describe('how many windows a song has room for', () => {
  it.each([
    [29.9, 0], [30, 1], [60, 1], [75.7, 1], [76, 2], [108, 2], [109, 3], [400, 3],
  ])('%d s: %d', (durationSec, room) => {
    expect(roomFor(even(durationSec), durationSec)).toBe(room);
    expect(placeWindows(even(durationSec), durationSec)).toHaveLength(room);
  });

  it('is none for under 6 sung lines', () => {
    expect(roomFor(lyrics(200, [10, 30, 4]), 200)).toBe(0);
    expect(roomFor(lyrics(200, [10, 34, 4]), 200)).toBe(3);
  });

  it('can be held to one', () => {
    expect(placeWindows(even(200), 200, 1)).toHaveLength(1);
  });
});

describe('where they go', () => {
  it('is inside the song, three quarters of a window apart, 43.3 s or the whole song long', () => {
    expect(windowSecOf(200)).toBe(43.3);
    expect(windowSecOf(35)).toBe(35);
    for (const durationSec of [30, 43, 76, 90, 108.3, 109, 150, 240]) {
      const half = windowSecOf(durationSec) / 2;
      const at = placeWindows(even(durationSec), durationSec);
      expect(at[0]!).toBeGreaterThanOrEqual(half - 1e-9);
      expect(at.at(-1)!).toBeLessThanOrEqual(durationSec - half + 1e-9);
      at.slice(1).forEach((c, i) => expect(c - at[i]!).toBeGreaterThanOrEqual(1.5 * half - 1e-9));
    }
  });

  it('is where most phrases start, the earliest of equals', () => {
    const t = lyrics(240, [2, 34, 8], [34, 64, 3], [130, 235, 5]);
    const [front] = placeWindows(t, 240);
    const phrases = phrasesAround(t, front!, 43.3);
    for (let c = 21.65; c <= 96; c++) expect(phrasesAround(t, c, 43.3)).toBeLessThanOrEqual(phrases);
    for (let c = 21.65; c < front! - 1e-9; c++) expect(phrasesAround(t, c, 43.3)).toBeLessThan(phrases);
  });

  it('is nowhere in a stretch with under 4 phrases, or sung for under 15% or over 85%', () => {
    expect(placeWindows(lyrics(200, [1, 80, 4], [120, 199, 30]), 200)).toHaveLength(2);
    const every9s = (sungMs: number) => buildTarget(Array.from({ length: 22 }, (_, i) => line(1000 + i * 9000, '가', { sungUntilMs: 1000 + i * 9000 + sungMs })), 200)!;
    expect(placeWindows(every9s(900), 200)).toHaveLength(0);
    expect(placeWindows(every9s(1800), 200)).toHaveLength(3);
    const full = buildTarget(Array.from({ length: 29 }, (_, i) => line(i * 7000, '가', { sungUntilMs: i * 7000 + 6300 })), 200)!;
    expect(full.phraseStartsSec.length).toBeGreaterThan(20);
    expect(placeWindows(full, 200)).toHaveLength(0);
  });
});

describe('a wide search', () => {
  it('starts in the middle, then at 40% and 60%, inside the song', () => {
    expect(middlePlaces(200)).toEqual([100, 80, 120]);
    expect(middlePlaces(50)).toEqual([25, 21.65, 28.35]);
    expect(middlePlaces(30)).toEqual([15, 15, 15]);
  });

  const apartFromMiddle = (at: number[]) => at.every((c) => c >= 21.65 - 1e-9 && c <= 240 - 21.65 + 1e-9 && Math.abs(c - 120) >= 0.75 * 43.3 - 1e-9);

  it('keeps the start of the song when its richest lyrics would be sung before it', () => {
    // Most phrases start in the first 50 s, but 30 s early that is before the sound begins.
    const t = lyrics(240, [2, 50, 3], [52, 110, 7], [150, 238, 5]);
    const at = testWindows(t, 240, -30, 120);
    expect(at).toHaveLength(2);
    expect(apartFromMiddle(at)).toBe(true);
    expect(at[0]!).toBeLessThan(120);
  });

  it('keeps the end of the song when its richest lyrics would be sung after it', () => {
    const t = lyrics(240, [2, 90, 5], [130, 190, 7], [190, 238, 3]);
    const at = testWindows(t, 240, 30, 120);
    expect(at).toHaveLength(2);
    expect(apartFromMiddle(at)).toBe(true);
    expect(at[1]!).toBeGreaterThan(120);
  });

  it('takes a window heard before when it serves, and has no other in a song too short', () => {
    const t = even(240);
    expect(testWindows(t, 240, 10, 120, [60, 200])).toEqual([60, 200]);
    expect(testWindows(t, 240, 10, 120, [100, 119])).not.toContain(100);
    expect(testWindows(even(70), 70, 10, 35)).toEqual([]);
  });
});
