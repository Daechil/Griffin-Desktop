// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { line } from '@/lyrics/model';
import type { Parsed } from '@/lyrics/parse';
import type { LyricsQuery } from '@/lyrics/providers';
import { useDownloads } from '@/playback/downloadedStore';

/** What each provider answers, by its function's name; the rest have nothing. */
const answers = vi.hoisted(() => ({}) as Record<string, (q: LyricsQuery) => unknown>);
const asked = vi.hoisted(() => [] as string[]);
const saved = vi.hoisted(() => ({ lrc: null as string | null }));
const names = vi.hoisted(() => ({ others: [] as { title: string; artist: string }[], tried: 0 }));
vi.mock('@/lyrics/providers', () => {
  const provider = (name: string) => async (q: LyricsQuery) => {
    asked.push(name);
    return answers[name]?.(q) ?? null;
  };
  return Object.fromEntries(
    ['biniIdentify', 'lrcRed', 'bini', 'betterLyrics', 'betterLyricsPortato', 'lyricsPlus', 'unison', 'youtubeCaptions', 'youtubeMusicLyrics', 'kugou', 'lrclib', 'genius'].map((n) => [n, provider(n)]),
  );
});
vi.mock('@/desktop', () => ({
  desktop: { downloads: { readLyrics: async () => (saved.lrc ? { ext: 'lrc', content: saved.lrc } : null) } },
}));
vi.mock('@/griffin/originalNames', () => ({
  forCrossCatalogue: async ({ onCandidate }: { onCandidate: (alt: object) => Promise<boolean> }) => {
    names.tried++;
    for (const alt of names.others) if (await onCandidate(alt)) return alt;
    return null;
  },
}));
/** Whom the comparison doubts whatever the others say. */
const doubts = vi.hoisted(() => [] as string[]);
vi.mock('./lyricsCrossCheck', async (original) => {
  const { crossCheck } = await original<typeof import('./lyricsCrossCheck')>();
  return {
    crossCheck: (...given: Parameters<typeof crossCheck>): ReturnType<typeof crossCheck> => {
      const check = crossCheck(...given);
      return async (found) => (found && doubts.includes(found.source) ? { ...found, timingSuspect: true } : check(found));
    },
  };
});

const { forgetLyrics, lookupLyrics, setPeerLyrics, sharedResult } = await import('@/lyrics/repository');
const { useLyricsSettings } = await import('@/lyrics/settings');

const word = { startMs: 1000, endMs: 1500, text: 'word', syllables: [] };
const timed = (cut?: number, extra: Partial<Parsed> = {}): Parsed => ({ lines: [line(1000, 'line')], ttml: null, matchedDurationSec: cut, ...extra });
const byWord = (cut?: number) => timed(cut, { lines: [line(1000, 'word', { words: [word] })] });
const track = { videoId: 'v', title: 'Song', artist: 'Artist', durationMs: 200_000, album: null };
const order = (...ids: string[]) => useLyricsSettings.setState({ order: ids as never, disabled: [], preferSyllables: false });

beforeEach(() => {
  for (const name of Object.keys(answers)) delete answers[name];
  asked.length = 0;
  doubts.length = 0;
  saved.lrc = null;
  names.others = [];
  names.tried = 0;
  setPeerLyrics(null);
  useDownloads.setState({ downloaded: {} });
  forgetLyrics();
  order('better-lyrics', 'unison', 'lrclib', 'genius');
});

describe('choosing among providers', () => {
  it('puts doubtful words last, even word by word ones before plain text', async () => {
    answers.betterLyrics = () => byWord(208);
    answers.lrclib = () => timed(200);
    expect(await lookupLyrics(track)).toMatchObject({ source: 'lrclib', matchedDurationSec: 200 });
    delete answers.lrclib;
    answers.genius = () => ({ lines: [line(0, 'plain')], ttml: null });
    forgetLyrics();
    expect((await lookupLyrics(track))?.source).toBe('genius');
  });

  it('gives the first doubtful one, times kept and marked, when there is nothing else', async () => {
    answers.betterLyrics = () => byWord(208);
    answers.unison = () => timed(207);
    const found = await lookupLyrics(track);
    expect(found).toMatchObject({ source: 'better-lyrics', timingSuspect: true, matchedDurationSec: 208, synced: true, wordSynced: true });
    expect(found?.lines[0]?.timeMs).toBe(1000);
    expect(found?.ttml).toContain('begin="1.000"');
  });

  it('passes over two lines that end as the song starts, and marks them when they are all there is', async () => {
    order('better-lyrics-portato', 'lrclib');
    const long = { ...track, durationMs: 214_000 };
    const at = (startMs: number, endMs: number) => line(startMs, 'word', { words: [{ startMs, endMs, text: 'word', syllables: [] }] });
    answers.betterLyricsPortato = () => ({ lines: [at(0, 280), at(280, 371)], ttml: null });
    answers.lrclib = () => ({ lines: [line(14_000, 'one'), line(190_000, 'two')], ttml: null });
    const right = await lookupLyrics(long);
    expect(right?.source).toBe('lrclib');
    expect(right?.timingSuspect).toBeUndefined();
    delete answers.lrclib;
    forgetLyrics();
    expect(await lookupLyrics(long)).toMatchObject({ source: 'better-lyrics-portato', timingSuspect: true });
  });

  it('keeps the order it had among words that fit', async () => {
    answers.betterLyrics = () => timed(201);
    answers.unison = () => byWord(200);
    expect((await lookupLyrics(track))?.source).toBe('better-lyrics');
  });

  it('drops a recording more than 10 s off', async () => {
    answers.betterLyrics = () => byWord(226);
    expect(await lookupLyrics(track)).toBeNull();
  });

  it('judges nothing before the length is known', async () => {
    answers.betterLyrics = () => byWord(226);
    expect((await lookupLyrics({ ...track, durationMs: 0 }))?.timingSuspect).toBeUndefined();
  });

  it('marks a provider picked by hand and does not look under other names', async () => {
    answers.betterLyrics = () => byWord(208);
    names.others = [{ title: 'Other', artist: 'Artist' }];
    expect(await lookupLyrics(track, { only: 'better-lyrics' })).toMatchObject({ timingSuspect: true, wordSynced: true });
    expect(names.tried).toBe(0);
  });
});

describe('words without a stated length, off from all the others', () => {
  const sung = (offMs: number) => Array.from({ length: 20 }, (_, i) => line(30_000 + i * 7000 + offMs, `words ${i}`));
  const bySyllable = (offMs: number) => sung(offMs).map((l) => ({ ...l, words: [{ startMs: l.timeMs, endMs: l.timeMs + 900, text: l.text, syllables: [] }] }));
  beforeEach(() => order('lyrics-plus', 'better-lyrics-portato', 'lrclib', 'genius'));

  it('give way to the line-timed ones that fit', async () => {
    answers.lyricsPlus = () => ({ lines: bySyllable(-17_000), ttml: null });
    answers.lrclib = () => ({ lines: sung(0), ttml: null, matchedDurationSec: 200 });
    const found = await lookupLyrics(track);
    expect(found).toMatchObject({ source: 'lrclib' });
    expect(found?.timingSuspect).toBeUndefined();
  });

  it('give way also while syllables are preferred', async () => {
    useLyricsSettings.setState({ preferSyllables: true });
    answers.lyricsPlus = () => ({ lines: bySyllable(-17_000), ttml: null });
    answers.lrclib = () => ({ lines: sung(0), ttml: null, matchedDurationSec: 200 });
    expect((await lookupLyrics(track))?.source).toBe('lrclib');
  });

  it('keep their mark when they are all that is left', async () => {
    doubts.push('lyrics-plus', 'better-lyrics-portato');
    answers.lyricsPlus = () => ({ lines: bySyllable(0), ttml: null });
    answers.betterLyricsPortato = () => ({ lines: sung(0), ttml: null });
    expect(await lookupLyrics(track)).toMatchObject({ source: 'lyrics-plus', timingSuspect: true });
    // Other names are tried then, as with any doubtful words.
    expect(names.tried).toBe(1);
  });

  it('hold a lookup up for 3 s in all, however many wait for a slow provider', async () => {
    vi.useFakeTimers();
    try {
      order('lyrics-plus', 'better-lyrics-portato', 'unison', 'lrclib', 'kugou');
      answers.lyricsPlus = answers.betterLyricsPortato = answers.unison = () => ({ lines: bySyllable(-17_000), ttml: null });
      answers.lrclib = () => ({ lines: sung(0), ttml: null, matchedDurationSec: 200 });
      answers.kugou = () => new Promise(() => {});
      let found: Awaited<ReturnType<typeof lookupLyrics>> | undefined;
      void lookupLyrics(track).then((r) => (found = r));
      await vi.advanceTimersByTimeAsync(2990);
      expect(found).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20);
      expect(found?.source).toBe('lrclib');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stay word by word when the others are near, few or none', async () => {
    answers.lyricsPlus = () => ({ lines: bySyllable(-2000), ttml: null });
    answers.lrclib = () => ({ lines: sung(0), ttml: null, matchedDurationSec: 200 });
    expect(await lookupLyrics(track)).toMatchObject({ source: 'lyrics-plus', wordSynced: true });
    delete answers.lrclib;
    answers.lyricsPlus = () => ({ lines: bySyllable(-17_000), ttml: null });
    forgetLyrics();
    const alone = await lookupLyrics(track);
    expect(alone).toMatchObject({ source: 'lyrics-plus', wordSynced: true });
    expect(alone?.timingSuspect).toBeUndefined();
  });
});

describe('looking again under the original names', () => {
  beforeEach(() => {
    names.others = [{ title: 'Second', artist: 'Artist' }, { title: 'Third', artist: 'Artist' }];
  });
  const byTitle = (cuts: Record<string, number>) => (q: LyricsQuery) => (cuts[q.title] ? timed(cuts[q.title]) : null);

  it('happens when all there is is doubtful, and takes the right one', async () => {
    answers.lrclib = byTitle({ Song: 208, Second: 207, Third: 201 });
    const found = await lookupLyrics(track);
    expect(found).toMatchObject({ matchedDurationSec: 201 });
    expect(found?.timingSuspect).toBeUndefined();
  });

  it('goes back to the first doubtful one when the others are no better', async () => {
    answers.lrclib = byTitle({ Song: 208, Second: 207 });
    expect(await lookupLyrics(track)).toMatchObject({ timingSuspect: true, matchedDurationSec: 208 });
  });

  it('keeps a doubtful one rather than none', async () => {
    answers.lrclib = byTitle({ Second: 207 });
    expect(await lookupLyrics(track)).toMatchObject({ timingSuspect: true, matchedDurationSec: 207 });
  });

  it('does not happen when the first answer fits', async () => {
    answers.lrclib = byTitle({ Song: 200 });
    await lookupLyrics(track);
    expect(names.tried).toBe(0);
  });
});

describe('words that do not come from a provider', () => {
  it('a saved file is held to the song’s length', async () => {
    useDownloads.setState({ downloaded: { v: 'C:\\Music\\song.m4a' } });
    saved.lrc = '[00:01.00]one\n[03:23.00]late';
    expect(await lookupLyrics(track)).toMatchObject({ source: 'local', timingSuspect: true });
    forgetLyrics();
    saved.lrc = '[00:01.00]one\n[03:21.00]in time';
    expect((await lookupLyrics(track))?.timingSuspect).toBeUndefined();
  });

  it('so is a phone’s answer, which keeps the mark the phone gave it', async () => {
    const answer = (ms: number, extra = {}) => setPeerLyrics(async () => ({ ...sharedResult('lrclib', 'Phone', [line(ms, 'x')]), ...extra }));
    answer(203_000);
    expect((await lookupLyrics(track))?.timingSuspect).toBe(true);
    forgetLyrics();
    answer(100_000, { timingSuspect: true });
    expect((await lookupLyrics(track))?.timingSuspect).toBe(true);
    forgetLyrics();
    answer(100_000);
    expect((await lookupLyrics(track))?.timingSuspect).toBeFalsy();
    expect(asked).toEqual([]);
  });
});
