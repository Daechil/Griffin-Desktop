import { afterEach, describe, expect, it, vi } from 'vitest';
import { line } from '@/lyrics/model';
import type { LyricsResult } from '@/lyrics/repository';
import { crossChecked } from './lyricsCrossCheck';

const SONG_MS = 230_000;
const COUNT = 30;
/** Thirty lines of their own, 6 s apart; [at] says where each is sung. */
const words = (at: (i: number) => number = () => 0, text = (i: number) => `line number ${i}`) =>
  Array.from({ length: COUNT }, (_, i) => line(20_000 + i * 6000 + at(i), text(i)));
const from = (source: LyricsResult['source'], lines = words(), extra: Partial<LyricsResult> = {}): LyricsResult => ({
  source, label: source, lines, ttml: '<tt/>', wordSynced: source !== 'lrclib', synced: true, ...extra,
});
const answers = (...results: (LyricsResult | null)[]) => results.map((r) => ({ job: Promise.resolve(r) }));
const doubted = async (found: LyricsResult, others: (LyricsResult | null)[], durationMs = SONG_MS) =>
  !!(await crossChecked(found, answers(found, ...others), durationMs))?.timingSuspect;

const early = (ms: number) => words(() => -ms);

describe('words no length was stated for, held to what the others say', () => {
  it('are doubted 17 s before words of the right length', async () => {
    const found = from('lyrics-plus', words((i) => (i < 15 ? -14_000 : -18_000)));
    expect(await doubted(found, [from('kugou', words(), { matchedDurationSec: 230 })])).toBe(true);
    // LRCLIB is asked by the song's length, so what it gives fits even where it states none.
    expect(await doubted(found, [from('lrclib')])).toBe(true);
    // The playing video's own words are timed to it.
    expect(await doubted(found, [from('youtube-captions')])).toBe(true);
  });

  it('keep everything about them but the mark', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await crossChecked(found, answers(found, from('lrclib')), SONG_MS)).toEqual({ ...found, timingSuspect: true });
  });

  it('are doubted when two others without a length agree on other times', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [from('better-lyrics-portato'), from('unison', words(() => 800))])).toBe(true);
  });
});

describe('words that are left as they are', () => {
  it('when nobody else has any', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await crossChecked(found, answers(found, null), SONG_MS)).toBe(found);
  });

  it('when one other alone, of no known length, says otherwise', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('unison')])).toBe(false);
  });

  it('when two others say otherwise, each something else', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('unison'), from('better-lyrics-portato', words(() => 20_000))])).toBe(false);
  });

  it('when they are 1 to 5 s off', async () => {
    for (const ms of [1000, 3000, 5000]) expect(await doubted(from('lyrics-plus', early(ms)), [from('lrclib')])).toBe(false);
  });

  it('when any other agrees with them, whatever a right length says', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [from('lrclib'), from('unison', early(16_000))])).toBe(false);
  });

  it('when their own length is known, or the playing video gave them', async () => {
    expect(await doubted(from('bini', early(17_000), { matchedDurationSec: 230 }), [from('lrclib')])).toBe(false);
    expect(await doubted(from('youtube-music', early(17_000)), [from('lrclib')])).toBe(false);
    expect(await doubted(from('lrclib', early(17_000)), [from('kugou', words(), { matchedDurationSec: 230 })])).toBe(false);
  });

  it('when what says otherwise is doubtful itself, or plain', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [from('kugou', words(), { matchedDurationSec: 236, timingSuspect: true })])).toBe(false);
    expect(await doubted(found, [from('lrclib', words().map((l) => ({ ...l, timeMs: 0 })), { synced: false })])).toBe(false);
  });

  it('when the song’s length is unknown', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('lrclib')], 0)).toBe(false);
  });

  it('when the other’s words are not the same', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('lrclib', words(undefined, (i) => `가사 ${i}`))])).toBe(false);
    // Five lines alike are too few to go by.
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('lrclib', words(undefined, (i) => (i < 5 ? `line number ${i}` : `가사 ${i}`)))])).toBe(false);
  });

  it('when only a part of the song is elsewhere', async () => {
    const found = from('lyrics-plus', words((i) => (i < 18 ? -17_000 : 0)));
    expect(await doubted(found, [from('lrclib')])).toBe(false);
  });

  it('when the other opens with credits or repeats a chorus once more', async () => {
    const credits = [line(0, '작사 아무개'), line(3000, '작곡 아무개'), line(6000, '편곡 아무개')];
    expect(await doubted(from('lyrics-plus'), [from('lrclib', [...credits, ...words()])])).toBe(false);
    const chorus = (i: number) => (i % 10 < 4 ? `chorus ${i % 10}` : `line number ${i}`);
    const again = [0, 1, 2, 3].map((i) => line(205_000 + i * 6000, `chorus ${i}`));
    expect(await doubted(from('lyrics-plus', words(undefined, chorus)), [from('lrclib', [...words(undefined, chorus), ...again])])).toBe(false);
  });

  it('when they are written with other spaces, brackets and capitals', async () => {
    const found = from('lyrics-plus', words(() => -17_000, (i) => `Line  Number, ${i}!`));
    expect(await doubted(found, [from('lrclib')])).toBe(true);
    expect(await doubted(from('lyrics-plus', words(undefined, (i) => `Line  Number, ${i}!`)), [from('lrclib')])).toBe(false);
  });
});

describe('how long the others are waited for', () => {
  afterEach(() => void vi.useRealTimers());
  const never = { job: new Promise<LyricsResult | null>(() => {}) };

  it('is no longer than one that agrees takes', async () => {
    const found = from('lyrics-plus');
    expect(await crossChecked(found, [never, ...answers(from('lrclib'))], SONG_MS)).toBe(found);
  });

  it('is 2.5 s at most, and then those that came decide', async () => {
    vi.useFakeTimers();
    let done: LyricsResult | null | undefined;
    void crossChecked(from('lyrics-plus', early(17_000)), [never, ...answers(from('lrclib'))], SONG_MS).then((r) => (done = r));
    await vi.advanceTimersByTimeAsync(2499);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done?.timingSuspect).toBe(true);
  });

  it('is nothing for words that need no other', async () => {
    const found = from('bini', words(), { matchedDurationSec: 230 });
    expect(await crossChecked(found, [never], SONG_MS)).toBe(found);
    expect(await crossChecked(null, [never], SONG_MS)).toBeNull();
  });
});
