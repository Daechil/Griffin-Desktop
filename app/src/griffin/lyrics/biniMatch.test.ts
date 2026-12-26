// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { biniIdentify, type BiniHit, type LyricsQuery } from '@/lyrics/providers';
import { forgetLyrics, lookupLyrics } from '@/lyrics/repository';
import { useLyricsSettings } from '@/lyrics/settings';

/** Answers by the start of the URL; anything else is a miss. Every request is kept. */
const net = vi.hoisted(() => ({ asked: [] as string[], answers: {} as Record<string, string> }));
vi.mock('@/lyrics/http', async (original) => ({
  ...(await original<typeof import('@/lyrics/http')>()),
  lyricsGet: async (url: string) => {
    net.asked.push(url);
    return Object.entries(net.answers).find(([start]) => url.startsWith(start))?.[1] ?? null;
  },
}));
vi.mock('@/griffin/originalNames', () => ({ forCrossCatalogue: async () => null }));

const BINI = 'https://lyrics-api.binimum.org/';
const hit = (extra: Partial<BiniHit>): BiniHit => ({
  track_name: 'Song',
  artist_name: 'Artist',
  isrc: 'USABC1234567',
  lyricsUrl: 'https://files.test/song.ttml',
  ...extra,
});
const answerWith = (...results: BiniHit[]) => (net.answers[BINI] = JSON.stringify({ results }));
const query = (extra: Partial<LyricsQuery> = {}): LyricsQuery => ({
  videoId: 'v', title: 'Song', artist: 'Artist', durationMs: 223_000, album: null, isrc: null, ...extra,
});

beforeEach(() => {
  net.asked = [];
  net.answers = {};
  forgetLyrics();
  useLyricsSettings.setState({ order: ['lrc-red', 'bini'], disabled: [], preferSyllables: false });
});

describe('BiniLyrics by name', () => {
  it('does not take a 197 s recording for a 223 s song', async () => {
    answerWith(hit({ duration: 197 }));
    expect(await biniIdentify(query())).toBeNull();
  });

  it('passes over another song the search put first', async () => {
    answerWith(hit({ track_name: 'Another', isrc: 'USABC0000001', duration: 223 }), hit({ duration: 224 }));
    expect((await biniIdentify(query()))?.isrc).toBe('USABC1234567');
  });

  it('takes these very artists first, then the nearest length', async () => {
    answerWith(
      hit({ artist_name: 'Artist, Guest', isrc: 'USABC0000001', duration: 223 }),
      hit({ isrc: 'USABC0000002', duration: 225 }),
      hit({ isrc: 'USABC0000003', duration: 224 }),
    );
    expect((await biniIdentify(query()))?.isrc).toBe('USABC0000003');
  });

  it('ranks lengths sent in ms as it ranks them in seconds', async () => {
    const pick = async (scale: number) => {
      answerWith(hit({ isrc: 'USABC0000001', duration: 226 * scale }), hit({ isrc: 'USABC0000002', duration: 223 * scale }));
      return (await biniIdentify(query()))?.isrc;
    };
    expect(await pick(1)).toBe('USABC0000002');
    expect(await pick(1000)).toBe('USABC0000002');
    // One answer mixing both: 223,000 ms is nearer than 226 s, not 222,777 s away.
    answerWith(hit({ isrc: 'USABC0000001', duration: 226 }), hit({ isrc: 'USABC0000002', duration: 223_000 }));
    expect((await biniIdentify(query()))?.isrc).toBe('USABC0000002');
    answerWith(hit({ duration: 197_000 }));
    expect(await biniIdentify(query())).toBeNull();
  });

  it('asked by recording, takes the answer whatever it is called', async () => {
    answerWith(hit({ track_name: '노래', artist_name: '가수', duration: 223 }));
    expect((await biniIdentify(query({ isrc: 'USABC1234567' })))?.isrc).toBe('USABC1234567');
  });
});

describe('remembering the recording', () => {
  const track = { title: 'Song', artist: 'Artist', album: null };
  /** Whether a second lookup of the same video asks by recording. */
  const rememberedAfter = async (videoId: string, firstMs: number, duration: number | undefined) => {
    answerWith(hit({ duration }));
    await lookupLyrics({ ...track, videoId, durationMs: firstMs });
    const first = [...net.asked];
    net.asked = [];
    forgetLyrics();
    await lookupLyrics({ ...track, videoId, durationMs: 223_000 });
    return { first, byRecording: net.asked.some((url) => url.includes('isrc=')) || !net.asked.some((url) => url.includes('track=')) };
  };

  it('keeps it for a checked answer to a song of known length', async () => {
    const { first, byRecording } = await rememberedAfter('known', 223_000, 224);
    expect(byRecording).toBe(true);
    expect(first).toContain('https://lrc.red/s/USABC1234567.ttml');
  });

  it('does not keep what was found before the length was known', async () => {
    expect((await rememberedAfter('early', 0, 224)).byRecording).toBe(false);
  });

  it('neither keeps nor hands on the recording of an answer that states no length', async () => {
    const { first, byRecording } = await rememberedAfter('unstated', 223_000, undefined);
    expect(byRecording).toBe(false);
    expect(first).not.toContain('https://lrc.red/s/USABC1234567.ttml');
    expect(first).toContain('https://files.test/song.ttml');
  });

  const ttml = (lastSec: number, dur?: string) =>
    `<tt xmlns="http://www.w3.org/ns/ttml"><body${dur ? ` dur="${dur}"` : ''}><div><p begin="1.0" end="2.0">one</p><p begin="${lastSec}.0" end="${lastSec + 1}.0">two</p></div></body></tt>`;

  it.each([
    ['whose own document runs to another length', ttml(200, '3:50.000')],
    ['whose last line starts after the song ended', ttml(226)],
  ])('neither keeps nor hands on the recording of words %s', async (_, document) => {
    useLyricsSettings.setState({ order: ['lrc-red', 'bini', 'lyrics-plus'] });
    net.answers['https://files.test/song.ttml'] = document;
    const { first, byRecording } = await rememberedAfter(`words ${document.length}`, 223_000, 224);
    expect(byRecording).toBe(false);
    expect(first.filter((url) => url.includes('USABC1234567'))).toEqual([]);
    expect(first.some((url) => url.includes('/v2/lyrics/get'))).toBe(true);
    expect(first.filter((url) => url === 'https://files.test/song.ttml')).toHaveLength(1);
  });

  it('hands on the recording of words that fit, reading them once', async () => {
    useLyricsSettings.setState({ order: ['lrc-red', 'bini', 'lyrics-plus'] });
    net.answers['https://files.test/song.ttml'] = ttml(200, '3:44.000');
    const { first, byRecording } = await rememberedAfter('fitting', 223_000, 224);
    expect(byRecording).toBe(true);
    expect(first).toContain('https://lrc.red/s/USABC1234567.ttml');
    expect(first.some((url) => url.includes('/v2/lyrics/get') && url.includes('isrc=USABC1234567'))).toBe(true);
    expect(first.filter((url) => url === 'https://files.test/song.ttml')).toHaveLength(1);
  });

  it('neither keeps nor hands on the recording of a doubtful answer', async () => {
    const { first, byRecording } = await rememberedAfter('doubtful', 223_000, 231);
    expect(byRecording).toBe(false);
    expect(first).not.toContain('https://lrc.red/s/USABC1234567.ttml');
    // Its words are still asked for: they can be shown without their times.
    expect(first).toContain('https://files.test/song.ttml');
  });
});
