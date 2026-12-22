// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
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
vi.mock('@/data/music/api', async (original) => ({
  ...(await original<typeof import('@/data/music/api')>()),
  searchSongs: async (query: string) => [{ videoId: `yt-${query}`, title: query, artists: [], album: null, durationSec: null, explicit: null, thumbnail: null, index: null, plays: null }],
}));
vi.mock('@/components/music/TrackList', () => ({
  TrackList: ({ tracks }: { tracks: Track[] }) => <ol>{tracks.map((t) => <li key={t.videoId}>{t.videoId}</li>)}</ol>,
}));
vi.mock('@/lib/artworkColor', () => ({ useArtworkColor: () => null }));

const song = (id: string): SpotifyTrack => ({ id, title: id, artist: '', album: '', durationMs: 0, imageUrl: null }) as SpotifyTrack;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

it('holds the menu and Import back until every page is in, and goes on from a page that failed', async () => {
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
        <MemoryRouter initialEntries={['/spotify/s1']}>
          <Routes>
            <Route path="/spotify/:id" element={<SpotifyPlaylistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await flush();
  });
  await act(async () => {
    asked[0]!.page.resolve({ items: [song('one')], raw: 1, total: 2 });
    await flush();
  });

  // The first page is matched; the second is still on its way.
  expect(rows()).toEqual(['yt-one']);
  expect(button('YouTube Music으로 가져오기 (매칭 중…)').disabled).toBe(true);
  await act(async () => button('스포티파이 목록 추가 옵션').click());
  expect(menuItem('모두 다운로드').disabled).toBe(true);

  await act(async () => {
    asked[1]!.page.reject(new Error('offline'));
    await flush();
  });
  expect(rows()).toEqual(['yt-one']);
  expect(menuItem('모두 다운로드').disabled).toBe(true);
  expect(menuItem('대기열에 추가').disabled).toBe(true);
  expect(button('더 불러오지 못했어요.').disabled).toBe(true);

  await act(async () => {
    [...host.querySelectorAll('button')].find((b) => b.textContent === '다시 시도')!.click();
    await flush();
  });
  expect(asked.map((a) => a.offset)).toEqual([0, 1, 1]);
  await act(async () => {
    asked[2]!.page.resolve({ items: [song('two')], raw: 1, total: 2 });
    await flush();
  });
  expect(rows()).toEqual(['yt-one', 'yt-two']);
  expect(menuItem('모두 다운로드').disabled).toBe(false);
  expect(button('YouTube Music으로 가져오기').disabled).toBe(false);
  act(() => root.unmount());
  host.remove();
});
