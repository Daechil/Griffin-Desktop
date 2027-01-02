// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { configureOriginalNames, resetOriginalNamesForTest } from '@/griffin/originalNames';
import { line } from './model';
import { forgetLyrics, lookupLyrics } from './repository';
import { useLyricsSettings } from './settings';

vi.mock('./http', () => ({ lyricsGet: async () => null }));
const geniusAsked = vi.hoisted(() => [] as { title: string; artist: string; english: string | null }[]);
vi.mock('./providers', () => ({
  genius: async (query: { title: string; artist: string }, englishArtist?: () => Promise<string | null>) => {
    geniusAsked.push({ title: query.title, artist: query.artist, english: (await englishArtist?.()) ?? null });
    return null;
  },
  lrclib: async (query: { title: string }) =>
    query.title === '밤편지' ? null : { lines: [line(1000, 'line timed')], ttml: '<tt/>' },
  // QQ's stand-in for an instrumental: "this song has no lyrics, please enjoy".
  betterLyricsPortato: async () => ({
    lines: [line(0, '此歌曲为没有填词的纯音乐，请您欣赏', { words: [{ startMs: 0, endMs: 5000, text: '此歌曲为没有填词的纯音乐，请您欣赏', syllables: [] }] })],
    ttml: '<tt/>',
  }),
  lyricsPlus: async () => ({
    lines: [line(1000, 'word', { words: [{ startMs: 1000, endMs: 1500, text: 'word', syllables: [] }] })],
    ttml: '<tt/>',
  }),
}));

describe('lookupLyrics', () => {
  it('asks again when "prefer syllable timing" changes', async () => {
    useLyricsSettings.setState({ order: ['lrclib', 'lyrics-plus'], disabled: [], preferSyllables: false });
    const track = { videoId: 'abcdefghijk', title: 'Song', artist: 'Artist', durationMs: 180_000, album: null };

    expect((await lookupLyrics(track))?.source).toBe('lrclib');
    useLyricsSettings.setState({ preferSyllables: true });
    expect((await lookupLyrics(track))?.source).toBe('lyrics-plus');
  });

  it("passes over a source that answers an instrumental with QQ's no-lyrics notice", async () => {
    useLyricsSettings.setState({ order: ['better-lyrics-portato', 'lrclib'], disabled: [], preferSyllables: false });
    const track = { videoId: 'instrumenta', title: 'Instrumental', artist: 'Artist', durationMs: 180_000, album: null };

    expect((await lookupLyrics(track))?.source).toBe('lrclib');
  });

  // GRIFFIN: multilingual OriginalNames fallback on Hangul lyrics miss
  it('retries with OriginalNames when a Hangul lyrics lookup misses', async () => {
    forgetLyrics();
    localStorage.clear();
    resetOriginalNamesForTest();
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue({ title: 'Through the Night', artist: 'IU' }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    try {
      useLyricsSettings.setState({ order: ['lrclib'], disabled: [], preferSyllables: false });
      const track = { videoId: 'BzYnNdJhZQw', title: '밤편지', artist: '아이유(IU)', durationMs: 253_000, album: null };
      expect((await lookupLyrics(track))?.source).toBe('lrclib');
    } finally {
      resetOriginalNamesForTest();
    }
  });

  // GRIFFIN: 米津玄師's "Lemon" and N.E.R.D. & Rihanna's are told apart by it
  it("gives Genius the video's own artist in English, and only with the video's own names", async () => {
    forgetLyrics();
    localStorage.clear();
    resetOriginalNamesForTest();
    geniusAsked.length = 0;
    configureOriginalNames({
      transport: {
        fetchYouTubeEnglish: vi.fn().mockResolvedValue({ title: 'Lemon', artist: 'Kenshi Yonezu' }),
        searchAppleMusic: vi.fn().mockResolvedValue([]),
        searchYouTubeMusic: vi.fn().mockResolvedValue([]),
        currentLanguage: () => 'ko-KR',
      },
    });
    try {
      useLyricsSettings.setState({ order: ['genius'], disabled: [], preferSyllables: false });
      await lookupLyrics({ videoId: 'SX_ViT4Ra7k', title: 'Lemon', artist: '米津玄師', durationMs: 255_000, album: null });
      expect(geniusAsked).toEqual([
        { title: 'Lemon', artist: '米津玄師', english: 'Kenshi Yonezu' },
        { title: 'Lemon', artist: 'Kenshi Yonezu', english: null },
      ]);
    } finally {
      resetOriginalNamesForTest();
    }
  });
});
