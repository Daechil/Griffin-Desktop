import { describe, expect, it } from 'vitest';
import { line } from '@/lyrics/model';
import { bestSet, middlePlaces, phrasesAround, placeWindows, roomFor, testWindows, windowSecOf } from './spans';
import { random } from './synth';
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

describe('the choice of places', () => {
  type Zones = Parameters<typeof bestSet>[0];
  /** Every combination there is, in the order the places are named: what the choice used to be made by. */
  function tryAll(zones: Zones, apart: number) {
    let best: Zones[number][number][] = [];
    let bestPhrases = 0;
    const pick = (zone: number, chosen: typeof best, phrases: number) => {
      if (zone === zones.length) {
        if (chosen.length > best.length || (chosen.length === best.length && phrases > bestPhrases)) [best, bestPhrases] = [chosen, phrases];
        return;
      }
      for (const place of zones[zone]!) {
        if (chosen.every((c) => Math.abs(c.at - place.at) >= apart - 1e-9)) pick(zone + 1, [...chosen, place], phrases + place.phrases);
      }
      pick(zone + 1, chosen, phrases);
    };
    pick(0, [], 0);
    return best;
  }

  it('is the one that trying every combination makes, equals and missing places included', () => {
    const next = random(41);
    const shares = [[[0, 1]], [[0, 0.5], [0.5, 1]], [[0, 0.4], [0.35, 0.65], [0.6, 1]]];
    const sizes = new Set<number>();
    for (let i = 0; i < 3000; i++) {
      // Past 650 s the zones overlap by more than a window, so a place of the first may come after one of the second.
      const durationSec = [60, 90, 112, 150, 240, 700, 1800][i % 7]!;
      const apart = 0.75 * Math.min(43.3, durationSec);
      const kept = [0.05, 0.3, 1][i % 3]!;
      const step = Math.max(1, durationSec / 40);
      const zones = shares[Math.floor(3 * next())]!.map(([from, to]) => {
        const places = [];
        for (let at = from! * durationSec + step * next(); at <= to! * durationSec; at += step) {
          if (next() < kept) places.push({ at, phrases: 4 + Math.floor(3 * next()) });
        }
        return places;
      });
      const chosen = bestSet(zones, apart);
      expect(chosen).toEqual(tryAll(zones, apart));
      sizes.add(chosen.length);
    }
    expect([...sizes].sort()).toEqual([0, 1, 2, 3]);
  });

  it('is the one for whole songs too, short and long', () => {
    for (const [durationSec, every] of [[95, 4], [200, 3], [431, 7], [900, 5]] as const) {
      const t = lyrics(durationSec, [3, durationSec * 0.3, every], [durationSec * 0.36, durationSec * 0.7, every + 2], [durationSec * 0.75, durationSec, every]);
      const at = placeWindows(t, durationSec);
      const inWindow = (c: number) => phrasesAround(t, c, 43.3);
      expect(at).toHaveLength(roomFor(t, durationSec));
      // Nothing one second away from a chosen place, and as far from the others, has more.
      at.forEach((c, i) => {
        for (const other of [c - 1, c + 1]) {
          const zone = at.length === 3 ? [[0, 0.4], [0.35, 0.65], [0.6, 1]][i]! : [[0, 0.5], [0.5, 1]][i]!;
          const inside = other >= Math.max(21.65, zone[0]! * durationSec) && other <= Math.min(durationSec - 21.65, zone[1]! * durationSec);
          if (inside && at.every((o, k) => k === i || Math.abs(o - other) >= 0.75 * 43.3)) expect(inWindow(other)).toBeLessThanOrEqual(inWindow(c));
        }
      });
    }
  });

  it.each([
    ['endless', Infinity],
    ['far past the end', 1e12],
  ])('is the same with a damaged time, %s, after the real ones', (_, damaged) => {
    const t = even(200);
    const phraseStartsSec = [...t.phraseStartsSec, damaged];
    expect(placeWindows({ ...t, phraseStartsSec }, 200)).toEqual(placeWindows(t, 200));
  });

  it.each<[string, number[]]>([
    ['before the song', [-Infinity, -30, -0.5]],
    // The windows tried start on 0, 1, 2 …, and the last on 196.7.
    ['on a window’s edge, or twice over', [0, 7, 7, 43.3, 50, 50.3, 50.3, 51, 196.7, 196.7, 240]],
  ])('counts starts %s as the window itself does', (_, added) => {
    const t = even(240);
    const odd = { ...t, phraseStartsSec: [...added, ...t.phraseStartsSec].sort((a, b) => a - b) };
    const counts = Array.from({ length: 198 }, (_, i) => phrasesAround(odd, Math.min(21.65 + i, 240 - 21.65), 43.3));
    const [at] = placeWindows(odd, 240, 1);
    expect(phrasesAround(odd, at!, 43.3)).toBe(Math.max(...counts));
    expect(Math.round(at! - 21.65)).toBe(counts.indexOf(Math.max(...counts)));
  });

  it('is nowhere without a phrase', () => {
    expect(placeWindows({ ...even(240), phraseStartsSec: [] }, 240)).toEqual([]);
  });

  /** [array], adding to [count] whenever one of its items is read. */
  const counted = <T extends object>(array: T, count: { reads: number }): T =>
    new Proxy(array, {
      get(of, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) count.reads++;
        const value: unknown = Reflect.get(of, key, of);
        // An array's own methods read through this again; a typed array's only work on the real one.
        return typeof value === 'function' && !Array.isArray(of) ? value.bind(of) : value;
      },
    });

  /** What work is done, whatever the computer is busy with. Cubic or square work is 64 or 16 times as much. */
  it.each([225, 450, 900])('reads the lyrics of a song four times as long as %d s under five times as often', (durationSec) => {
    const readsFor = (sec: number) => {
      const t = even(sec);
      const count = { reads: 0 };
      expect(placeWindows({ ...t, sung: counted(t.sung, count), phraseStartsSec: counted(t.phraseStartsSec, count) }, sec)).toHaveLength(3);
      return count.reads;
    };
    expect(readsFor(durationSec)).toBeGreaterThan(durationSec);
    expect(readsFor(4 * durationSec) / readsFor(durationSec)).toBeLessThan(5);
  });

  it.each([100, 200, 400])('reads four times as many places as %d under five times as often', (places) => {
    const readsFor = (n: number) => {
      const count = { reads: 0 };
      const zones = [[0, 0.4], [0.35, 0.65], [0.6, 1]].map(([from, to]) =>
        Array.from({ length: n }, (_, i) => {
          const place = { at: (from! + ((to! - from!) * i) / n) * 3600, phrases: 4 + (i % 7) };
          return { get at() { count.reads++; return place.at; }, get phrases() { count.reads++; return place.phrases; } };
        }),
      );
      expect(bestSet(zones, 32.5)).toHaveLength(3);
      return count.reads;
    };
    expect(readsFor(places)).toBeGreaterThan(3 * places);
    expect(readsFor(4 * places) / readsFor(places)).toBeLessThan(5);
  });

  // GitHub's computers are shared and slower; the counts above hold there as they do here.
  const LIMIT_MS = process.env.CI ? 30 : 10;
  it.each([900, 1800, 3600])('of a song of %d s holds nothing up', (durationSec) => {
    const t = even(durationSec);
    const took = Array.from({ length: 8 }, () => {
      const from = performance.now();
      expect(placeWindows(t, durationSec)).toHaveLength(3);
      return performance.now() - from;
    });
    expect(Math.min(...took)).toBeLessThan(LIMIT_MS);
  });
});
