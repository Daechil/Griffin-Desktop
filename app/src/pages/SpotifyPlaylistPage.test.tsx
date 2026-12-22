// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import { usePlayer } from '@/state/player';
import { deferred, type Deferred } from '@/testing/deferred';
import SpotifyPlaylistPage from './SpotifyPlaylistPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Spotify's track pages, each asked for by its offset and answered by the test. */
const asked: { offset: number; page: Deferred<unknown> }[] = [];
const call = (method: string, params: { offset: number }) => {
  if (method === 'spotify.playlist') return Promise.resolve({ name: '스포티파이 목록', imageUrl: null, owner: '', total: 2 });
  const page = deferred<unknown>();
  asked.push({ offset: params.offset, page });
  return page.promise;
};
vi.mock('@/extension/bridge', async (original) => ({ ...(await original<typeof import('@/extension/bridge')>()), getBridge: () => ({ call }) }));
vi.mock('@/extension/useExtension', async (original) => ({
  ...(await original<typeof import('@/extension/useExtension')>()),
  useExtension: () => ({ state: 'present', extension: { info: { capabilities: ['yt', 'spotify'] } } }),
}));
vi.mock('@/extension/useSpotifyAuth', () => ({
  useSpotifySignedIn: () => true,
  useSpotifyAuth: () => ({ state: 'ready', auth: { signedIn: true, user: { name: 'me' } } }),
}));
vi.mock('@/data/music/queries', async (original) => ({ ...(await original<typeof import('@/data/music/queries')>()), useSignedIn: () => true }));
/** Songs looked up on YouTube Music; "slow" is answered by the test, "lost" fails the first time, "empty" finds nothing then. */
const searched: string[] = [];
const slow = deferred<void>();
vi.mock('@/data/music/api', async (original) => ({
  ...(await original<typeof import('@/data/music/api')>()),
  searchSongs: async (query: string) => {
    searched.push(query);
    if (query === 'slow') await slow.promise;
    if (query === 'lost' && searched.filter((q) => q === query).length === 1) throw new Error('offline');
    if (query === 'empty' && searched.filter((q) => q === query).length === 1) return [];
    return [{ videoId: `yt-${query}`, title: query, artists: [], album: null, durationSec: null, explicit: null, thumbnail: null, index: null, plays: null }];
  },
}));
vi.mock('@/components/music/TrackList', () => ({
  TrackList: ({ tracks, list }: { tracks: Track[]; list?: Track[] }) => <ol data-list={list?.map((t) => t.videoId).join()}>{tracks.map((t) => <li key={t.videoId}>{t.videoId}</li>)}</ol>,
}));
vi.mock('@/lib/artworkColor', () => ({ useArtworkColor: () => null }));

const song = (id: string): SpotifyTrack => ({ id, title: id, artist: '', album: '', durationMs: 0, imageUrl: null }) as SpotifyTrack;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function open(id: string) {
  asked.length = searched.length = 0;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const menuItem = (text: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find((b) => b.textContent?.startsWith(text))!;
  const rows = () => [...host.querySelectorAll('li')].map((li) => li.textContent);

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[`/spotify/${id}`]}>
          <Routes>
            <Route path="/spotify/:id" element={<SpotifyPlaylistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await flush();
  });
  const answer = (...ids: string[]) =>
    act(async () => {
      asked.at(-1)!.page.resolve({ items: ids.map(song), raw: ids.length, total: 3 });
      await flush();
    });
  const fail = () =>
    act(async () => {
      asked.at(-1)!.page.reject(new Error('offline'));
      await flush();
    });
  const retry = () =>
    act(async () => {
      [...host.querySelectorAll('button')].find((b) => b.textContent === '다시 시도')!.click();
      await flush();
    });
  const close = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { button, menuItem, rows, answer, fail, retry, close };
}

it('holds the menu and Import back until every page is in, and reads a list whose page failed again from the start', async () => {
  const { button, menuItem, rows, answer, fail, retry, close } = await open('s1');
  const locked = () => menuItem('모두 다운로드').disabled && menuItem('대기열에 추가').disabled;
  await answer('one', 'slow');

  // One of the first page is matched; the second page is still on its way.
  expect(rows()).toEqual(['yt-one', 'spotify:slow']);
  expect(button('YouTube Music으로 가져오기 (매칭 중…)').disabled).toBe(true);
  await act(async () => button('스포티파이 목록 추가 옵션').click());
  expect(locked()).toBe(true);

  await fail();
  expect(rows()).toEqual(['yt-one', 'spotify:slow']);
  expect(locked()).toBe(true);
  expect(button('더 불러오지 못했어요.').disabled).toBe(true);

  // Meanwhile a song was put first: reading on from the failed page would skip it and repeat another.
  await retry();
  await answer('new', 'one');
  expect(rows()).toEqual(['yt-new', 'yt-one']);

  // A page with nothing in it, short of the total, doesn't make the list whole either.
  await answer();
  expect(locked()).toBe(true);
  await retry();
  await answer('new', 'one', 'slow');
  expect(asked.map((a) => a.offset)).toEqual([0, 2, 0, 2, 0]);

  // The answer still out since the first try lands on its own song, wherever that is now.
  expect(rows()).toEqual(['yt-new', 'yt-one', 'spotify:slow']);
  await act(async () => {
    slow.resolve();
    await flush();
  });
  expect(rows()).toEqual(['yt-new', 'yt-one', 'yt-slow']);
  expect(searched).toEqual(['one', 'slow', 'new']);
  expect(locked()).toBe(false);
  expect(button('YouTube Music으로 가져오기').disabled).toBe(false);
  close();
});

it.each(['lost', 'empty'])('looks a song it could not find (%s) up again on a retry, not with every page', async (song) => {
  const { rows, answer, fail, retry, close } = await open(`s2-${song}`);
  const other = `two-${song}`;
  await answer(song);
  await answer(other);
  expect(rows()).toEqual([`spotify:${song}`, `yt-${other}`]);
  expect(searched).toEqual([song, other]);
  await fail();
  await retry();
  await answer(song, other);
  expect(rows()).toEqual([`yt-${song}`, `yt-${other}`]);
  expect(searched).toEqual([song, other, song]);
  close();
});

it('tells a sorted row by its place in the playlist', async () => {
  const playTracks = vi.fn();
  const before = usePlayer.getState().playTracks;
  usePlayer.setState({ playTracks });
  const { button, menuItem, rows, answer, close } = await open('s5');
  await answer('b', 'c', 'a');
  await act(async () => button('재생목록 정렬').click());
  await act(async () => menuItem('제목순').click());
  expect(rows()).toEqual(['yt-a', 'yt-b', 'yt-c']);
  expect(document.querySelector('ol')!.dataset.list).toBe('yt-b,yt-c,yt-a');
  await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '재생')!.click());
  expect(playTracks.mock.lastCall![3]).toEqual([2, 0, 1]);
  close();
  usePlayer.setState({ playTracks: before });
});
