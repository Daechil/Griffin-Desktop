// @vitest-environment happy-dom
// GRIFFIN: an animated cover looked up again under the same video's English name.
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/data/apple/webToken', () => ({ appleWebToken: async () => 'token' }));

interface Row {
  name: string;
  artistName: string;
  albumName?: string;
}
/** Apple's answer to a search term, and the terms it was asked. */
let apple: (term: string) => Row[] = () => [];
const terms: string[] = [];
vi.mock('@/lyrics/http', async (original) => ({
  ...(await original<typeof import('@/lyrics/http')>()),
  lyricsGet: async (url: string) => {
    const term = new URL(url).searchParams.get('term')!;
    terms.push(term);
    const data = apple(term).map((row) => ({
      attributes: { ...row, editorialVideo: { motionDetailSquare: { video: `https://clips.test/${row.name}.m3u8` } } },
    }));
    return JSON.stringify({ results: { songs: { data }, albums: { data } } });
  },
}));

interface SpotifyRow {
  id: string;
  title: string;
  artist: string;
  durationMs: number;
}
let spotify: (query: string) => SpotifyRow[] = () => [];
let canvasUrl: string | null = 'https://clips.test/canvas.mp4';
const spotifyQueries: string[] = [];
vi.mock('@/extension/bridge', async (original) => ({
  ...(await original<typeof import('@/extension/bridge')>()),
  getBridge: () => ({
    call: async (method: string, { query }: { query?: string }) => {
      if (method === 'spotify.canvas') return { url: canvasUrl };
      spotifyQueries.push(query!);
      return spotify(query!).map((row) => ({ album: null, ...row }));
    },
  }),
}));

vi.mock('@/extension/useSpotifyAuth', () => ({ useSpotifySignedIn: () => true }));

import { fetchAlbumMotion, fetchTrackMotion, useTrackMotion } from '@/data/apple/motionArt';
import type { Track } from '@/data/music/types';
import { fetchCanvas } from '@/data/spotify/api';
import { useCanvas } from '@/data/spotify/canvas';
import { usePlayer } from '@/state/player';
import { configureOriginalNames, registerTier3Resolver, resetOriginalNamesForTest, type OriginalName } from './originalNames';

const VIDEO = 'SX_ViT4Ra7k';
const LEMON: Row = { name: 'Lemon', artistName: 'Kenshi Yonezu', albumName: 'STRAY SHEEP' };

const english = vi.fn<(videoId: string, signal?: AbortSignal) => Promise<OriginalName | null>>();
const ai = vi.fn(async () => ({ kind: 'found' as const, title: 'Lemon', artist: 'Kenshi Yonezu' }));

/** Apple files the song under its English name alone. */
const onlyInEnglish = (...rows: Row[]) => (term: string) => (term.startsWith('Kenshi Yonezu Lemon') ? rows : []);

/** What a name lookup that says nothing about the song fails with. */
const FAILURES: [string, Error][] = [
  ['the network', new TypeError('Failed to fetch')],
  ['the time limit', new DOMException('signal timed out', 'TimeoutError')],
];
/** A name that never comes; resolves to the signal its lookup was given. */
const pendingName = () =>
  new Promise<AbortSignal>((started) => {
    english.mockImplementationOnce((_, signal) => {
      started(signal!);
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    });
  });
/** Shows what [useUrl] returns, until the function it resolves to is called. */
async function mount(client: QueryClient, useUrl: () => string | null | undefined, show: (url: string | null | undefined) => void) {
  const Player = () => {
    show(useUrl());
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<QueryClientProvider client={client}><Player /></QueryClientProvider>));
  return () => act(async () => root.unmount());
}

beforeEach(() => {
  localStorage.clear();
  resetOriginalNamesForTest();
  english.mockReset().mockResolvedValue({ title: 'Lemon', artist: 'Kenshi Yonezu' });
  ai.mockClear();
  configureOriginalNames({ transport: { fetchYouTubeEnglish: english, currentLanguage: () => 'ko-KR' } });
  registerTier3Resolver(ai);
  apple = () => [];
  spotify = () => [];
  canvasUrl = 'https://clips.test/canvas.mp4';
  terms.length = 0;
  spotifyQueries.length = 0;
});

afterEach(() => {
  // No lookup in this file may reach the AI, whatever it finds.
  expect(ai).not.toHaveBeenCalled();
  resetOriginalNamesForTest();
});

describe('Apple motion artwork under the English name', () => {
  it('finds the clip of a song written in Hangul, asking for the name once', async () => {
    apple = onlyInEnglish(LEMON);
    expect((await fetchTrackMotion('레몬', '요네즈 켄시', null, VIDEO))?.url).toBe('https://clips.test/Lemon.m3u8');
    expect(terms).toEqual(['요네즈 켄시 레몬', 'Kenshi Yonezu Lemon']);

    await fetchTrackMotion('레몬', '요네즈 켄시', null, VIDEO);
    expect(english).toHaveBeenCalledTimes(1);
  });

  it('finds it when only the artist is written in Hangul', async () => {
    apple = onlyInEnglish(LEMON);
    expect(await fetchTrackMotion('Lemon', '요네즈 켄시', 'STRAY SHEEP', VIDEO)).not.toBeNull();
    expect(terms[1]).toBe('Kenshi Yonezu Lemon STRAY SHEEP');
  });

  it('finds the single of its name for an album page, whichever side names the kind', async () => {
    apple = () => [{ name: 'Lemon - Single', artistName: 'Kenshi Yonezu' }];
    expect(await fetchAlbumMotion('Lemon', 'Kenshi Yonezu')).not.toBeNull();
    expect(await fetchAlbumMotion('STRAY SHEEP', 'Kenshi Yonezu')).toBeNull();
    expect(await fetchAlbumMotion('Lemon - EP', 'Kenshi Yonezu')).toBeNull();
    apple = () => [{ name: 'Lemon', artistName: 'Kenshi Yonezu' }];
    expect(await fetchAlbumMotion('Lemon - Single', 'Kenshi Yonezu')).not.toBeNull();
    expect(await fetchAlbumMotion('Flamingo - Single', 'Kenshi Yonezu')).toBeNull();
    expect(await fetchAlbumMotion('Lemon - Single', 'Somebody Else')).toBeNull();
  });

  it('leaves out an album it cannot compare, and still holds the clip to one it can', async () => {
    apple = onlyInEnglish(LEMON);
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', '스트레이 쉽', VIDEO)).not.toBeNull();
    expect(terms[1]).toBe('Kenshi Yonezu Lemon');
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', 'BOOTLEG', VIDEO)).toBeNull();
  });

  it.each([
    ['another artist', { name: 'Lemon', artistName: 'Somebody Else' }],
    ['another song', { name: 'Flamingo', artistName: 'Kenshi Yonezu' }],
    ['a live take', { name: 'Lemon (Live)', artistName: 'Kenshi Yonezu' }],
    ['an instrumental', { name: 'Lemon (Instrumental)', artistName: 'Kenshi Yonezu' }],
    ['a remix', { name: 'Lemon (Remix)', artistName: 'Kenshi Yonezu' }],
  ])('refuses %s', async (_, row) => {
    apple = onlyInEnglish(row);
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', null, VIDEO)).toBeNull();
    expect(terms).toHaveLength(2);
  });

  it('asks for no name once the first search found the clip', async () => {
    apple = () => [{ name: '레몬', artistName: '요네즈 켄시' }];
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', null, VIDEO)).not.toBeNull();
    expect(terms).toHaveLength(1);
    expect(english).not.toHaveBeenCalled();
  });

  it('asks for no name for a song already in Latin letters, or without a video', async () => {
    expect(await fetchTrackMotion('Lemon', 'Beyoncé', null, VIDEO)).toBeNull();
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', null, null)).toBeNull();
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', null, 'local:레몬')).toBeNull();
    expect(terms).toHaveLength(3);
    expect(english).not.toHaveBeenCalled();
  });

  it.each([
    ['the same name', async () => ({ title: '레몬', artist: '요네즈 켄시' })],
    ['no name', async () => null],
    ['an empty name', async () => ({ title: '', artist: '' })],
    ['another take', async () => ({ title: 'Lemon (Live)', artist: 'Kenshi Yonezu' })],
  ])('searches once and keeps the still cover when YouTube answers with %s', async (_, answer) => {
    english.mockImplementation(answer);
    apple = (term) => (term.includes('Lemon') ? [LEMON] : []);
    expect(await fetchTrackMotion('레몬', '요네즈 켄시', null, VIDEO)).toBeNull();
    expect(english).toHaveBeenCalledTimes(1);
    expect(terms).toHaveLength(1);
  });

  it('stops at a cancelled lookup', async () => {
    const abort = new AbortController();
    english.mockImplementation(() => new Promise(() => abort.abort()));
    await expect(fetchTrackMotion('레몬', '요네즈 켄시', null, VIDEO, abort.signal)).rejects.toThrow(/abort/i);
    expect(terms).toHaveLength(1);
  });

  const useUrl = () => useTrackMotion('레몬', '요네즈 켄시', null, VIDEO)?.url;

  it('reaches the player through useTrackMotion', async () => {
    apple = onlyInEnglish(LEMON);
    let shown: string | null | undefined;
    const unmount = await mount(new QueryClient(), useUrl, (url) => (shown = url));
    await act(() => vi.waitFor(() => expect(shown).toBe('https://clips.test/Lemon.m3u8')));
    await unmount();
  });

  it.each(FAILURES)('looks again at the next play when the name was lost to %s', async (_, error) => {
    apple = onlyInEnglish(LEMON);
    english.mockRejectedValueOnce(error);
    const client = new QueryClient();
    let shown: string | null | undefined;
    await (await mount(client, useUrl, (url) => (shown = url)))();
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(english).toHaveBeenCalledTimes(1);
    expect(shown).toBeUndefined();

    const unmount = await mount(client, useUrl, (url) => (shown = url));
    await act(() => vi.waitFor(() => expect(shown).toBe('https://clips.test/Lemon.m3u8')));
    await unmount();
  });

  it('keeps the answer that there is no clip, when YouTube has no English name', async () => {
    english.mockResolvedValue(null);
    const client = new QueryClient();
    for (let play = 0; play < 2; play++) {
      const unmount = await mount(client, useUrl, () => {});
      await act(() => vi.waitFor(() => expect(client.isFetching()).toBe(0)));
      await unmount();
    }
    expect(english).toHaveBeenCalledTimes(1);
    expect(terms).toHaveLength(1);
  });

  it('drops the name lookup once the player has left the song', async () => {
    const started = pendingName();
    const unmount = await mount(new QueryClient(), useUrl, () => {});
    const signal = await started;
    expect(signal.aborted).toBe(false);
    await unmount();
    expect(signal.aborted).toBe(true);
  });
});

describe('Spotify Canvas under the English name', () => {
  // Answers are kept by video id, so each test plays another video.
  let made = 0;
  const track = () => ({ videoId: `canvas${String(made++).padStart(5, '0')}`, title: '레몬', artist: '요네즈 켄시', durationSec: 256 });
  const row = (title: string, artist: string, durationMs = 256_000): SpotifyRow => ({ id: 'id', title, artist, durationMs });
  const answering = (found: SpotifyRow) => (query: string) => (query === 'Lemon Kenshi Yonezu' ? [found] : []);

  it('finds the clip of a song written in Hangul', async () => {
    spotify = answering(row('Lemon', 'Kenshi Yonezu'));
    expect(await fetchCanvas(track())).toBe('https://clips.test/canvas.mp4');
    expect(spotifyQueries).toEqual(['레몬 요네즈 켄시', 'Lemon Kenshi Yonezu']);
  });

  it.each([
    ['another artist', row('Lemon', 'Somebody Else')],
    ['another song', row('Flamingo', 'Kenshi Yonezu')],
    ['a live take', row('Lemon (Live)', 'Kenshi Yonezu')],
    ['another length', row('Lemon', 'Kenshi Yonezu', 400_000)],
  ])('refuses %s', async (_, found) => {
    spotify = answering(found);
    expect(await fetchCanvas(track())).toBeNull();
    expect(spotifyQueries).toHaveLength(2);
  });

  it('asks for no name once the song was found, with or without a clip', async () => {
    spotify = () => [row('레몬', '요네즈 켄시')];
    expect(await fetchCanvas(track())).toBe('https://clips.test/canvas.mp4');
    canvasUrl = null;
    expect(await fetchCanvas(track())).toBeNull();
    expect(spotifyQueries).toHaveLength(2);
    expect(english).not.toHaveBeenCalled();
  });

  it('searches once when YouTube has no name, and remembers it', async () => {
    english.mockResolvedValue(null);
    const song = track();
    expect(await fetchCanvas(song)).toBeNull();
    expect(await fetchCanvas(song)).toBeNull();
    expect(spotifyQueries).toHaveLength(1);
  });

  it.each(FAILURES)('looks again at the next play when the name was lost to %s', async (_, error) => {
    spotify = answering(row('Lemon', 'Kenshi Yonezu'));
    english.mockRejectedValueOnce(error);
    const song = track();
    await expect(fetchCanvas(song)).rejects.toThrow();
    expect(await fetchCanvas(song)).toBe('https://clips.test/canvas.mp4');
  });

  it('stops at a cancelled lookup, and remembers nothing of it', async () => {
    spotify = answering(row('Lemon', 'Kenshi Yonezu'));
    const abort = new AbortController();
    const started = pendingName();
    const song = track();
    const left = fetchCanvas(song, abort.signal);
    const signal = await started;
    abort.abort();
    await expect(left).rejects.toThrow(/abort/i);
    expect(signal.aborted).toBe(true);
    expect(await fetchCanvas(song)).toBe('https://clips.test/canvas.mp4');
  });

  it('drops the name lookup once the player has left the song', async () => {
    const { videoId, title, artist, durationSec } = track();
    usePlayer.setState({ nowPlaying: { videoId, title, artist, durationSec } as unknown as Track as never });
    const started = pendingName();
    const unmount = await mount(new QueryClient(), useCanvas, () => {});
    const signal = await started;
    expect(signal.aborted).toBe(false);
    await unmount();
    expect(signal.aborted).toBe(true);
    usePlayer.setState({ nowPlaying: null });
  });
});
