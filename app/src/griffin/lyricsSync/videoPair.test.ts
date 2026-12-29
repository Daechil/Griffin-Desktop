// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { line } from '@/lyrics/model';
import type { Parsed } from '@/lyrics/parse';
import type { LyricsQuery } from '@/lyrics/providers';
import type { LyricsSourceId } from '@/lyrics/sources';

const net = vi.hoisted(() => ({
  signedIn: true,
  /** The watch queue of each video id asked about, and the ids in the order they were asked. */
  queues: {} as Record<string, unknown>,
  asked: [] as string[],
  answers: {} as Record<string, (q: LyricsQuery) => unknown>,
  queries: [] as string[],
}));
vi.mock('@/data/music/api', () => ({
  fetchWatchNext: async (id: string) => {
    net.asked.push(id);
    if (!net.queues[id]) throw new Error('unreachable');
    return net.queues[id];
  },
  searchSongs: async () => [],
  searchVideos: async () => [],
}));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: net.signedIn }) }));
vi.mock('@/griffin/originalNames', () => ({ forCrossCatalogue: async () => null }));
vi.mock('@/lyrics/providers', () =>
  Object.fromEntries(
    ['biniIdentify', 'lrcRed', 'bini', 'betterLyrics', 'betterLyricsPortato', 'lyricsPlus', 'unison', 'youtubeCaptions', 'youtubeMusicLyrics', 'kugou', 'lrclib', 'genius'].map((name) => [
      name,
      async (q: LyricsQuery) => {
        net.queries.push(`${name}:${q.videoId}:${q.title}:${q.durationMs}`);
        return net.answers[name]?.(q) ?? null;
      },
    ]),
  ),
);

const { forgetLyrics, lookupLyrics, setPeerLyrics, sharedResult } = await import('@/lyrics/repository');
const { useLyricsSettings } = await import('@/lyrics/settings');
const { clearVersionCacheForTest } = await import('@/playback/versionSwitch');
const { videoPair } = await import('./videoPair');

const VIDEO = 'video000001';
const SONG = 'song0000001';
const row = (videoId: string, type: string, title: string, length: string) => ({
  videoId,
  title: { runs: [{ text: title }] },
  longBylineText: { runs: [{ text: 'Artist' }, { text: ' • ' }, { text: type === 'ATV' ? 'Album' : '1M views' }] },
  lengthText: { runs: [{ text: length }] },
  navigationEndpoint: { watchEndpoint: { watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: `MUSIC_VIDEO_TYPE_${type}` } } } },
});
/** YouTube's pairing as the playing video sees it: [video start, song start, length] in seconds. */
const paired = (...segments: [number, number, number][]) => ({
  playlistPanelVideoWrapperRenderer: {
    primaryRenderer: { playlistPanelVideoRenderer: row(VIDEO, 'OMV', 'Song (Official Video)', '3:52') },
    counterpart: [
      {
        counterpartRenderer: { playlistPanelVideoRenderer: row(SONG, 'ATV', 'Song', '3:20') },
        ...(segments.length && {
          segmentMap: { segment: segments.map(([v, s, d]) => ({ primaryVideoStartTimeMilliseconds: `${v * 1000}`, counterpartVideoStartTimeMilliseconds: `${s * 1000}`, durationMilliseconds: `${d * 1000}` })) },
        }),
      },
    ],
  },
});
const video: Track = {
  videoId: VIDEO, title: 'Song (Official Video)', artists: [{ name: 'Artist', id: null }], album: null, durationSec: 232, explicit: null,
  thumbnail: `https://i.ytimg.com/vi/${VIDEO}/hq720.jpg`, index: null, plays: null,
};
const word = (startMs: number, text = 'word') => ({ startMs, endMs: startMs + 500, text, syllables: [] });
const songWords = (lastMs = 100_000, cut = 200): Parsed => ({
  lines: [line(1000, 'first', { words: [word(1000, 'first')] }), line(lastMs, 'last', { words: [word(lastMs, 'last')] })], ttml: null, matchedDurationSec: cut,
});
/** The provider has the song's words, by the song's own name only. */
const songOnly = (parsed: Parsed) => (q: LyricsQuery) => (q.title === 'Song' && q.durationMs === 200_000 ? parsed : null);
const show = (track: Track, extra: { durationSec?: number; title?: string; songAudio?: boolean } = {}, options: { only?: LyricsSourceId } = {}) => {
  const durationSec = extra.durationSec ?? track.durationSec ?? 0;
  return lookupLyrics(
    { videoId: track.videoId, title: extra.title ?? track.title, artist: 'Artist', durationMs: durationSec * 1000, album: null, ...videoPair(track, track.videoId, durationSec, { ...options, songAudio: extra.songAudio }) },
    options,
  );
};
const sungAt = (result: Awaited<ReturnType<typeof lookupLyrics>>) => result?.lines.filter((l) => l.text).map((l) => l.timeMs);

beforeEach(() => {
  net.signedIn = true;
  net.queues = { [VIDEO]: paired([12, 0, 200]) };
  net.asked = [];
  net.answers = {};
  net.queries = [];
  clearVersionCacheForTest();
  setPeerLyrics(null);
  forgetLyrics();
  useLyricsSettings.setState({ order: ['better-lyrics', 'youtube-music'], disabled: [], preferSyllables: false });
});

describe('a music video’s words, through the song YouTube pairs it with', () => {
  it('are the song’s, by its title and length, moved onto the video’s time word by word', async () => {
    net.answers.betterLyrics = songOnly(songWords());
    const found = await show(video);
    expect(sungAt(found)).toEqual([13_000, 112_000]);
    expect(found).toMatchObject({ source: 'better-lyrics', wordSynced: true, synced: true });
    expect(found!.lines.find((l) => l.text)!.words[0]!.startMs).toBe(13_000);
    expect(found!.ttml).toContain('begin="13.000"');
    expect(found!.lrc).toContain('[00:13.00]');
    expect(net.queries).toContain(`betterLyrics:${SONG}:Song:200000`);
  });

  it('take one request a video; the second lookup reads the answer from memory', async () => {
    net.answers.betterLyrics = songOnly(songWords());
    await Promise.all([show(video, { durationSec: 0 }), show(video)]);
    forgetLyrics();
    expect(sungAt(await show(video))).toEqual([13_000, 112_000]);
    expect(net.asked).toEqual([VIDEO]);
  });

  it('are not taken from an earlier lookup that knew nothing of the pair', async () => {
    net.answers.betterLyrics = (q) => (q.title === 'Song' ? songWords(100_000, q.durationMs / 1000) : null);
    const plain = { videoId: VIDEO, title: 'Song', artist: 'Artist', durationMs: 232_000, album: null };
    expect(sungAt(await lookupLyrics(plain))).toEqual([1000, 100_000]);
    expect(sungAt(await lookupLyrics({ ...plain, ...videoPair(video, VIDEO, 232) }))).toEqual([13_000, 112_000]);
  });

  // Upstream BitChord-PC 4efe31d6 marks rows as videos for how they are drawn; which words are moved is still asked of YouTube.
  it.each([true, false, undefined])('whatever the row was marked as for drawing (video: %s)', async (marked) => {
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show({ ...video, video: marked }))).toEqual([13_000, 112_000]);
    expect(net.asked).toEqual([VIDEO]);
  });

  it('also come from the one provider picked by hand', async () => {
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video, {}, { only: 'better-lyrics' }))).toEqual([13_000, 112_000]);
  });
});

/** Under the video's own name there is something else, so which lookup won shows. */
const own: Parsed = { lines: [line(7000, 'own')], ttml: null };
const either = (parsed: Parsed) => (q: LyricsQuery) => (q.videoId === SONG ? parsed : own);

describe('a video’s words are looked up as before', () => {
  const expectOwn = async (...args: [extra?: Parameters<typeof show>[1], options?: Parameters<typeof show>[2]]) => expect(sungAt(await show(video, ...args))).toEqual([7000]);
  beforeEach(() => void (net.answers.betterLyrics = either(songWords())));

  it('when signed out, without asking anything', async () => {
    net.signedIn = false;
    await expectOwn();
    expect(net.asked).toEqual([]);
  });

  it('when the row is a catalogue song marked as a video, without asking anything', async () => {
    net.answers.betterLyrics = () => own;
    expect(sungAt(await show({ ...video, video: true, album: { name: 'Album', id: null } }))).toEqual([7000]);
    expect(sungAt(await show({ ...video, video: true, matchAs: { title: 'Song', artists: video.artists, album: null } }))).toEqual([7000]);
    expect(net.asked).toEqual([]);
  });

  it('when YouTube pairs no song', async () => {
    net.queues[VIDEO] = { playlistPanelVideoRenderer: row(VIDEO, 'OMV', 'Song (Official Video)', '3:52') };
    await expectOwn();
  });

  it('when it pairs one without a map', async () => {
    net.queues[VIDEO] = paired();
    await expectOwn();
  });

  it('when the map is the same from start to end', async () => {
    net.queues[VIDEO] = paired([0, 0, 120], [120, 120, 80]);
    await expectOwn({ durationSec: 203 });
    expect(net.queries.some((q) => q.includes(SONG))).toBe(false);
  });

  it('when YouTube cannot be asked', async () => {
    net.queues = {};
    await expectOwn();
  });

  it('when the song’s own words are doubtful, or have no times', async () => {
    net.answers.betterLyrics = either(songWords(100_000, 207));
    await expectOwn();
    forgetLyrics();
    net.answers.betterLyrics = either({ lines: [line(0, 'plain')], ttml: null });
    await expectOwn();
  });

  it('when the moved words would outlast the video', async () => {
    net.queues[VIDEO] = paired([40, 0, 200]);
    net.answers.betterLyrics = either(songWords(192_001));
    await expectOwn();
    forgetLyrics();
    net.answers.betterLyrics = either(songWords(192_000));
    expect(sungAt(await show(video))).toEqual([41_000, 232_000]);
  });

  it('when an addon plays the song in the video’s place, without asking anything', async () => {
    await expectOwn({ songAudio: true });
    expect(net.asked).toEqual([]);
    // Back on the video's own sound the words move again.
    expect(sungAt(await show(video))).toEqual([13_000, 112_000]);
  });

  it.each(['youtube-music', 'youtube-captions'] as const)('when %s was picked by hand, without asking for the pair', async (only) => {
    net.answers = { youtubeMusicLyrics: () => own, youtubeCaptions: () => own };
    await expectOwn({}, { only });
    expect(net.asked).toEqual([]);
    expect(net.queries.some((q) => q.includes(SONG))).toBe(false);
  });

  it('when the pairing takes longer than 5 s', async () => {
    vi.useFakeTimers();
    try {
      let answer = (_: unknown) => {};
      net.queues[VIDEO] = new Promise((resolve) => (answer = resolve));
      let found: Awaited<ReturnType<typeof show>> | undefined;
      void show(video).then((result) => (found = result));
      await vi.advanceTimersByTimeAsync(4999);
      expect(found).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(sungAt(found!)).toEqual([7000]);
      expect(vi.getTimerCount()).toBe(0);
      answer(paired([12, 0, 200]));
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('when what was found is timed to a video by its id', async () => {
    net.answers = { youtubeMusicLyrics: (q) => (q.videoId === SONG ? songWords() : own) };
    await expectOwn();
  });
});

describe('a map that is the same only at first', () => {
  it('finds the song’s words for a video that goes on after the song', async () => {
    net.queues[VIDEO] = paired([0, 0, 200]);
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video, { durationSec: 230 }))).toEqual([1000, 100_000]);
  });

  it('finds them for a video that stops before the song does', async () => {
    net.queues[VIDEO] = paired([0, 0, 180]);
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video, { durationSec: 180 }))).toEqual([1000, 100_000]);
  });

  it('still leaves out what the video cuts', async () => {
    net.queues[VIDEO] = paired([0, 0, 60]);
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video))).toEqual([1000]);
  });
});

it('leaves no timer behind once the pair is known', async () => {
  vi.useFakeTimers();
  try {
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video))).toEqual([13_000, 112_000]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe('a phone’s answer', () => {
  it('is about the video already and is not moved, and nothing is asked', async () => {
    const phone = vi.fn(async () => sharedResult('better-lyrics', 'Phone', [line(9000, 'phone')]));
    setPeerLyrics(phone);
    expect(sungAt(await show(video))).toEqual([9000]);
    expect(phone).toHaveBeenCalledTimes(1);
    expect(net.asked).toEqual([]);
  });

  it('that did not come is not waited for again, about the song', async () => {
    const phone = vi.fn(async () => undefined);
    setPeerLyrics(phone);
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video))).toEqual([13_000, 112_000]);
    expect(phone).toHaveBeenCalledTimes(1);
  });

  it('given about the song while it played is not taken for the video', async () => {
    const song = { videoId: SONG, title: 'Song', artist: 'Artist', durationMs: 200_000, album: null };
    setPeerLyrics(async () => sharedResult('better-lyrics', 'Phone', [line(50_000, 'phone')]));
    expect(sungAt(await lookupLyrics(song))).toEqual([50_000]);
    setPeerLyrics(null);
    net.answers.betterLyrics = songOnly(songWords());
    expect(sungAt(await show(video))).toEqual([13_000, 112_000]);
  });
});

describe('a row matched as its catalogue song (track.matchAs)', () => {
  it('plays that song already, so nothing is asked or moved, even under a video’s picture', async () => {
    const matched: Track = { ...video, videoId: SONG, durationSec: 200, matchAs: { title: 'Song', artists: [{ name: 'Artist', id: null }], album: null } };
    net.queues[SONG] = paired([12, 0, 200]);
    net.answers.betterLyrics = () => songWords();
    expect(videoPair(matched, SONG, 200)).toEqual({});
    expect(sungAt(await show(matched, { title: 'Song' }))).toEqual([1000, 100_000]);
    expect(net.asked).toEqual([]);
  });
});

describe('anything that is not a video', () => {
  it('asks YouTube nothing', async () => {
    const song: Track = { ...video, videoId: SONG, thumbnail: 'https://yt3.googleusercontent.com/x=w544', album: { name: 'Album', id: null } };
    for (const track of [song, { ...song, album: null }, { ...video, album: { name: 'Album', id: null } }, { ...video, thumbnail: null }, { ...video, videoId: 'addon:x:1' }]) {
      expect(videoPair(track, track.videoId, 200)).toEqual({});
      await show(track);
    }
    // The queue's row can be another song's while one loads.
    expect(videoPair(video, SONG, 200)).toEqual({});
    expect(videoPair(null, SONG, 200)).toEqual({});
    expect(net.asked).toEqual([]);
  });
});
