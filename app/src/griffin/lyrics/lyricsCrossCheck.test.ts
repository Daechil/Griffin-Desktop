import { afterEach, describe, expect, it, vi } from 'vitest';
import { line } from '@/lyrics/model';
import { lrclib } from '@/lyrics/providers';
import type { LyricsResult } from '@/lyrics/repository';
import { crossCheck } from './lyricsCrossCheck';

const net = vi.hoisted(() => ({ exact: {} as object }));
vi.mock('@/lyrics/http', async (original) => ({
  ...(await original<typeof import('@/lyrics/http')>()),
  lyricsGet: async (url: string) => (url.startsWith('https://lrclib.net/api/get?') ? JSON.stringify(net.exact) : null),
}));

const SONG_MS = 230_000;
const COUNT = 30;
/** Thirty lines of their own, 6 s apart; [at] says where each is sung. */
const words = (at: (i: number) => number = () => 0, text = (i: number) => `line number ${i}`) =>
  Array.from({ length: COUNT }, (_, i) => line(20_000 + i * 6000 + at(i), text(i)));
const from = (source: LyricsResult['source'], lines = words(), extra: Partial<LyricsResult> = {}): LyricsResult => ({
  source, label: source, lines, ttml: '<tt/>', wordSynced: source !== 'lrclib', synced: true, ...extra,
});
/** Of a cut as long as the song. */
const fitting = (source: LyricsResult['source'], lines = words(), sec = 230) => from(source, lines, { matchedDurationSec: sec });
const answers = (...results: (LyricsResult | null)[]) => results.map((r) => ({ job: Promise.resolve(r) }));
const crossChecked = (found: LyricsResult | null, racing: Parameters<typeof crossCheck>[0], durationMs: number) => crossCheck(racing, durationMs)(found);
const doubted = async (found: LyricsResult, others: (LyricsResult | null)[], durationMs = SONG_MS) =>
  !!(await crossChecked(found, answers(found, ...others), durationMs))?.timingSuspect;

const early = (ms: number) => words(() => -ms);

describe('words no length was stated for, held to what the others say', () => {
  it('are doubted 17 s before words of the right length', async () => {
    const found = from('lyrics-plus', words((i) => (i < 15 ? -16_000 : -18_000)));
    expect(await doubted(found, [fitting('kugou')])).toBe(true);
    // The playing video's own words are timed to it.
    expect(await doubted(found, [from('youtube-captions')])).toBe(true);
    expect(await doubted(found, [from('youtube-music')])).toBe(true);
  });

  it('are doubted from 8 s on, before or after, and not a moment sooner', async () => {
    for (const ms of [8000, -8000, 12_000]) expect(await doubted(from('lyrics-plus', early(ms)), [fitting('kugou')]), `${ms}`).toBe(true);
    for (const ms of [7999, -7999, 6000]) expect(await doubted(from('lyrics-plus', early(ms)), [fitting('kugou')]), `${ms}`).toBe(false);
  });

  it('keep everything about them but the mark', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await crossChecked(found, answers(found, fitting('lrclib')), SONG_MS)).toEqual({ ...found, timingSuspect: true });
  });

  it('are doubted when two others without a length agree on other times', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [from('better-lyrics-portato'), from('unison', words(() => 800))])).toBe(true);
    // LRCLIB says how long its cut is; where it does not, its words are held to the others' as well.
    expect(await doubted(from('lrclib', early(17_000)), [fitting('kugou')])).toBe(true);
  });

  it('are doubted over few lines, if those are 5 and a quarter of the shorter one’s', async () => {
    const some = (alike: number, count: number) => words(undefined, (i) => (i < alike ? `line number ${i}` : `가사 ${i}`)).slice(0, count);
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [fitting('kugou', some(5, 20))])).toBe(true);
    expect(await doubted(found, [fitting('kugou', some(4, 16))])).toBe(false);
    expect(await doubted(found, [fitting('kugou', some(5, 21))])).toBe(false);
  });
});

describe('a length that is right', () => {
  it('is within 3 s of the song’s: a cut 5 s longer is not to be believed, whatever its names', async () => {
    const found = from('lyrics-plus', early(17_000));
    for (const sec of [227, 233]) expect(await doubted(found, [fitting('kugou', words(), sec)]), `${sec}`).toBe(true);
    for (const sec of [224, 226.9, 233.1, 235, 236]) for (const source of ['kugou', 'bini', 'lrclib'] as const) expect(await doubted(found, [fitting(source, words(), sec)]), `${source} ${sec}`).toBe(false);
  });

  it('has to be stated, by LRCLIB too', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('lrclib')])).toBe(false);
  });

  it('is stated by LRCLIB’s exact answer', async () => {
    const query = { videoId: 'v', title: 'Song', artist: 'Artist', durationMs: 230_000, album: null, isrc: null };
    net.exact = { trackName: 'Song', artistName: 'Artist', duration: 231, syncedLyrics: '[00:01.00]exact' };
    expect(await lrclib(query)).toMatchObject({ matchedDurationSec: 231, matchedExactly: true });
    net.exact = { syncedLyrics: '[00:01.00]exact' };
    const unstated = await lrclib(query);
    expect(unstated?.lines[0]?.text).toBe('exact');
    expect(unstated?.matchedDurationSec).toBeUndefined();
  });
});

describe('one document from two hosts', () => {
  /** The same but for rounding, and for one line in ten. */
  const mirrored = (ms = 0) => words((i) => ms + (i % 10 ? (i % 2 ? 20 : -20) : 900));

  it('is one voice against the words, not two', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [from('better-lyrics'), from('unison', mirrored())])).toBe(false);
    // Timed by another hand, the second is a voice of its own.
    expect(await doubted(found, [from('better-lyrics'), from('unison', words((i) => (i % 5 ? 0 : 60)))])).toBe(true);
    expect(await doubted(found, [from('better-lyrics'), from('unison', mirrored()), from('kugou', words(() => 300))])).toBe(true);
  });

  it('does not speak for itself', async () => {
    const found = from('better-lyrics', early(17_000));
    expect(await doubted(found, [from('unison', mirrored(-17_000)), fitting('kugou')])).toBe(true);
    // Unless it is known to be as long as the song.
    expect(await doubted(found, [fitting('unison', mirrored(-17_000)), fitting('kugou')])).toBe(false);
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
    expect(await doubted(from('lyrics-plus', early(17_000)), [from('unison'), from('better-lyrics-portato', words(() => 3001))])).toBe(false);
  });

  it('when they are 1 to 6 s off, as right ones have been', async () => {
    for (const ms of [1000, 3000, 5000, 5800]) expect(await doubted(from('lyrics-plus', early(ms)), [fitting('kugou')])).toBe(false);
  });

  it('when any other agrees with them, whatever a right length says', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [fitting('lrclib'), from('unison', early(16_000))])).toBe(false);
  });

  it('but not when one of no known length is merely nearer', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [fitting('lrclib'), from('unison', early(9500))])).toBe(true);
    // One that is right may be: words 5.8 s apart have both been.
    expect(await doubted(found, [fitting('lrclib'), fitting('bini', early(11_200))])).toBe(false);
  });

  it('when their own length is known, or the playing video gave them', async () => {
    expect(await doubted(fitting('bini', early(17_000)), [fitting('lrclib')])).toBe(false);
    expect(await doubted(from('youtube-music', early(17_000)), [fitting('lrclib')])).toBe(false);
  });

  it('when what says otherwise is doubtful itself, or plain', async () => {
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [from('kugou', words(), { matchedDurationSec: 230, timingSuspect: true })])).toBe(false);
    expect(await doubted(found, [from('lrclib', words().map((l) => ({ ...l, timeMs: 0 })), { matchedDurationSec: 230, synced: false })])).toBe(false);
  });

  it('when the song’s length is unknown', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [fitting('lrclib')], 0)).toBe(false);
  });

  it('when the other’s words are not the same', async () => {
    expect(await doubted(from('lyrics-plus', early(17_000)), [fitting('lrclib', words(undefined, (i) => `가사 ${i}`))])).toBe(false);
  });

  it('when only a part of the song is elsewhere', async () => {
    const found = from('lyrics-plus', words((i) => (i < 18 ? -17_000 : 0)));
    expect(await doubted(found, [fitting('lrclib')])).toBe(false);
  });

  it('when the lines are off the same way, but each by something else', async () => {
    const scattered = from('lyrics-plus', words((i) => [4000, 9000, 14_000, 30_000][i % 4]!));
    expect(await doubted(scattered, [fitting('lrclib')])).toBe(false);
    // Seven in ten within 2.5 s of the middle are enough.
    const mostly = (alike: number) => from('lyrics-plus', words((i) => (i < alike ? 17_000 + (i % 2) * 2500 : 40_000)));
    expect(await doubted(mostly(21), [fitting('lrclib')])).toBe(true);
    expect(await doubted(mostly(20), [fitting('lrclib')])).toBe(false);
  });

  it('when the other opens with credits or repeats a chorus once more', async () => {
    const credits = [line(0, '작사 아무개'), line(3000, '작곡 아무개'), line(6000, '편곡 아무개')];
    expect(await doubted(from('lyrics-plus'), [fitting('lrclib', [...credits, ...words()])])).toBe(false);
    const chorus = (i: number) => (i % 10 < 4 ? `chorus ${i % 10}` : `line number ${i}`);
    const again = [0, 1, 2, 3].map((i) => line(205_000 + i * 6000, `chorus ${i}`));
    expect(await doubted(from('lyrics-plus', words(undefined, chorus)), [fitting('lrclib', [...words(undefined, chorus), ...again])])).toBe(false);
  });

  it('when they are written with other spaces, brackets and capitals', async () => {
    const found = from('lyrics-plus', words(() => -17_000, (i) => `Line  Number, ${i}!`));
    expect(await doubted(found, [fitting('lrclib')])).toBe(true);
    expect(await doubted(from('lyrics-plus', words(undefined, (i) => `Line  Number, ${i}!`)), [fitting('lrclib')])).toBe(false);
  });

  it('when the other has more than 500 lines, which would take too long to go through', async () => {
    const captions = (count: number) => from('youtube-captions', [...words(), ...Array.from({ length: count - COUNT }, (_, i) => line(210_000 + i, `more ${i}`))]);
    const found = from('lyrics-plus', early(17_000));
    expect(await doubted(found, [captions(500)])).toBe(true);
    expect(await doubted(found, [captions(501)])).toBe(false);
  });
});

describe('how long the others are waited for', () => {
  afterEach(() => void vi.useRealTimers());
  const never = { job: new Promise<LyricsResult | null>(() => {}) };

  it('is no longer than one that agrees takes', async () => {
    const found = from('lyrics-plus');
    expect(await crossChecked(found, [never, ...answers(fitting('lrclib'))], SONG_MS)).toBe(found);
    expect(await crossChecked(found, [never, ...answers(from('unison', words(() => 500)))], SONG_MS)).toBe(found);
  });

  it('goes on past a copy, which says nothing', async () => {
    vi.useFakeTimers();
    let done: LyricsResult | null | undefined;
    const late = new Promise<LyricsResult | null>((resolve) => setTimeout(() => resolve(fitting('kugou')), 1000));
    void crossChecked(from('better-lyrics', early(17_000)), [...answers(from('unison', early(17_000))), { job: late }], SONG_MS).then((r) => (done = r));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done?.timingSuspect).toBe(true);
  });

  it('is 3 s at most, and then those that came decide', async () => {
    vi.useFakeTimers();
    let done: LyricsResult | null | undefined;
    void crossChecked(from('lyrics-plus', early(17_000)), [never, ...answers(fitting('lrclib'))], SONG_MS).then((r) => (done = r));
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done?.timingSuspect).toBe(true);
  });

  it('is 3 s for all of a lookup’s words together, and what has come by then still counts', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const check = crossCheck([never, ...answers(fitting('lrclib'))], SONG_MS);
    const marks: boolean[] = [];
    const all = (async () => {
      for (const source of ['lyrics-plus', 'unison', 'better-lyrics-portato'] as const) marks.push(!!(await check(from(source, early(17_000))))?.timingSuspect);
      return Date.now() - started;
    })();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await all).toBeLessThanOrEqual(3010);
    expect(marks).toEqual([true, true, true]);
  });

  it('is nothing for words that need no other, or when no other was asked', async () => {
    const found = fitting('bini');
    expect(await crossChecked(found, [never], SONG_MS)).toBe(found);
    expect(await crossChecked(null, [never], SONG_MS)).toBeNull();
    vi.useFakeTimers();
    const alone = from('lyrics-plus');
    expect(await crossChecked(alone, [{ job: null }], SONG_MS)).toBe(alone);
    expect(await crossChecked(alone, [], SONG_MS)).toBe(alone);
    expect(vi.getTimerCount()).toBe(0);
  });
});
