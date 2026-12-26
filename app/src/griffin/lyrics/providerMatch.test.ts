// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bodySeconds, parseProvider } from '@/lyrics/parse';
import { betterLyrics, kugou, lrclib, lrcRed, unison, type LyricsQuery } from '@/lyrics/providers';

const net = vi.hoisted(() => ({ asked: [] as string[], answers: {} as Record<string, unknown> }));
vi.mock('@/lyrics/http', async (original) => ({
  ...(await original<typeof import('@/lyrics/http')>()),
  lyricsGet: async (url: string) => {
    net.asked.push(url);
    const body = Object.entries(net.answers).find(([start]) => url.startsWith(start))?.[1];
    return body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
  },
}));

const query = (extra: Partial<LyricsQuery> = {}): LyricsQuery => ({
  videoId: 'v', title: 'Song', artist: 'Artist', durationMs: 201_000, album: null, isrc: null, ...extra,
});
beforeEach(() => {
  net.asked = [];
  net.answers = {};
});

describe('LRCLIB by search', () => {
  const search = (...hits: object[]) => (net.answers['https://lrclib.net/api/search'] = hits);
  const hit = (extra: object) => ({ trackName: 'Song', artistName: 'Artist', duration: 201, syncedLyrics: '[00:01.00]right', ...extra });

  it('refuses a 155 s cut of a 201 s song, another song, and another artist of the same length', async () => {
    for (const wrong of [{ duration: 155 }, { trackName: 'Another' }, { artistName: 'Someone Else' }]) {
      search(hit(wrong));
      expect(await lrclib(query()), JSON.stringify(wrong)).toBeNull();
    }
  });

  it('takes the nearest of this song’s own entries and says how long its cut is', async () => {
    search(
      hit({ trackName: 'Another', duration: 201, syncedLyrics: '[00:01.00]wrong' }),
      hit({ duration: 209, syncedLyrics: '[00:01.00]far' }),
      hit({ duration: 205 }),
      hit({ duration: 201, syncedLyrics: '' }),
    );
    const found = await lrclib(query());
    expect(found?.lines[0]?.text).toBe('right');
    expect(found).toMatchObject({ matchedDurationSec: 205, matchedExactly: true });
  });

  it('still takes the exact answer as it is, without a search', async () => {
    net.answers['https://lrclib.net/api/get'] = { syncedLyrics: '[00:01.00]exact' };
    expect((await lrclib(query()))?.lines[0]?.text).toBe('exact');
    expect(net.asked).toHaveLength(1);
  });
});

describe('KuGou', () => {
  const lyrics = 'https://lyrics.kugou.com/';
  const candidate = (extra: object = {}) => ({ id: '1', accesskey: 'k', song: 'Song', singer: 'Artist', duration: 201_000, ...extra });
  const answer = (songs: object[], byHash: object[], byKeyword: object[]) => {
    net.answers = {
      'https://mobileservice.kugou.com/': { data: { info: songs } },
      [`${lyrics}search?ver=1&man=yes&client=pc&hash=`]: { candidates: byHash },
      [`${lyrics}search?ver=1&man=yes&client=pc&keyword=`]: { candidates: byKeyword },
      [`${lyrics}download`]: { content: btoa('[00:01.00]right') },
    };
  };
  const song = (extra: object = {}) => ({ hash: 'H', songname: 'Song', singername: 'Artist', duration: 201, ...extra });
  const wrongs = [{ duration: 155 }, { songname: 'Another' }, { singername: 'Someone Else' }];

  it('never asks for the words of another cut, another song, or another artist’s', async () => {
    for (const wrong of wrongs) {
      answer([song(wrong)], [candidate()], []);
      net.asked = [];
      expect(await kugou(query()), JSON.stringify(wrong)).toBeNull();
      expect(net.asked.some((url) => url.includes('hash='))).toBe(false);
    }
  });

  it('refuses the same three among a keyword search’s candidates', async () => {
    for (const wrong of [{ duration: 155_000 }, { song: 'Another' }, { singer: 'Someone Else' }]) {
      answer([], [], [candidate(wrong)]);
      expect(await kugou(query()), JSON.stringify(wrong)).toBeNull();
    }
    answer([], [], [candidate({ id: '9', song: 'Another' }), candidate()]);
    expect((await kugou(query()))?.lines[0]?.text).toBe('right');
    expect(net.asked.at(-1)).toContain('id=1&');
  });

  it('reads past the marks around matched words, takes ms lengths, and lets an unnamed answer through', async () => {
    answer([song({ songname: '<em>Song</em>', singername: '<em>Artist</em>' })], [candidate({ duration: 206_000 })], []);
    expect(await kugou(query())).toMatchObject({ matchedDurationSec: 206, matchedExactly: true });
    answer([song({ songname: '', singername: undefined })], [candidate({ song: undefined, singer: undefined, duration: 0 })], []);
    const unnamed = await kugou(query());
    expect(unnamed?.lines[0]?.text).toBe('right');
    expect(unnamed?.matchedDurationSec).toBeUndefined();
  });
});

describe('the length a TTML document states', () => {
  const fixture = (name: string) => readFileSync(resolve(__dirname, '../../../../fixtures/lyrics', name), 'utf8');

  it('is read from the three captured answers', async () => {
    expect(parseProvider(fixture('lrc-red-document.ttml'))?.matchedDurationSec).toBe(299.328);
    expect(parseProvider(fixture('betterlyrics.json'))?.matchedDurationSec).toBe(299.56);
    net.answers = { 'https://unison.boidu.dev/': fixture('unison.json'), 'https://lyrics-api.boidu.dev/getLyrics': fixture('betterlyrics.json') };
    expect((await unison(query()))?.matchedDurationSec).toBe(299.3);
    expect((await betterLyrics(query()))?.matchedDurationSec).toBe(299.56);
    const document = await lrcRed(query({ isrc: 'GBAYE9701374' }), async () => fixture('lrc-red-document.ttml'));
    expect(document?.matchedDurationSec).toBe(299.328);
  });

  it('is unknown where it is missing, broken or zero', () => {
    const body = (attributes: string) => bodySeconds(`<tt xmlns="http://www.w3.org/ns/ttml"><body${attributes}><div/></body></tt>`);
    expect(body(' dur="3:20.5"')).toBe(200.5);
    expect(body(" region='r' dur='12s'")).toBe(12);
    for (const broken of ['', ' dur=""', ' dur="soon"', ' dur="0"', ' dur="-5"', ' dur="1:2:3:4"', ' xdur="5"'])
      expect(body(broken), broken).toBeUndefined();
    expect(bodySeconds(null)).toBeUndefined();
    expect(parseProvider('[00:01.00]line')?.matchedDurationSec).toBeUndefined();
  });
});
