// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, it, vi } from 'vitest';
import { playlistQuery } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import ArtistPage from './ArtistPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const playList = vi.hoisted(() => vi.fn());
vi.mock('@/components/music/play', async (original) => ({ ...(await original<typeof import('@/components/music/play')>()), playList }));
const release = { kind: 'playlist', id: 'VLPL1', title: '긴 목록', subtitle: '', artists: [], album: null, durationSec: null, explicit: null, thumbnail: null };
vi.mock('@/data/music/queries', async (original) => ({
  ...(await original<typeof import('@/data/music/queries')>()),
  useYouTubeReady: () => ({ ready: true, missing: false }),
  useArtist: () => ({
    data: { id: 'UC1', name: 'Artist', description: null, heroImage: null, audience: null, topSongs: [], topSongsSeeAll: null, shelves: [{ title: 'Playlists', items: [release] }] },
    isError: false,
  }),
}));
vi.mock('@/components/music/ShelfView', async (original) => ({ ...(await original<typeof import('@/components/music/ShelfView')>()), Shelves: () => null }));
vi.mock('@/data/apple/artistArt', () => ({ useAppleArtistArt: () => null, useUngrantedAppleOrigins: () => [], requestAppleAccess: () => {} }));
vi.mock('@/data/artistSignature', () => ({ useArtistSignature: () => null, usePreparedSignatureSrc: () => null }));
vi.mock('@/lib/artworkColor', () => ({ useArtworkColor: () => null }));

it('plays every page of a playlist that is already loaded, so the rest can follow', async () => {
  const track = (videoId: string): Track => ({ videoId, title: videoId, artists: [], album: null, durationSec: null, explicit: null, thumbnail: null, index: null, plays: null });
  queryClient.setQueryData(playlistQuery('VLPL1').queryKey, {
    pages: [
      { header: null, tracks: [track('a'), track('b')], next: null },
      { header: null, tracks: [track('c')], next: null },
    ],
    pageParams: [null, null],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/artist/UC1']}>
          <Routes>
            <Route path="/artist/:id" element={<ArtistPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label*="긴 목록"]')!.click());
  expect(playList).toHaveBeenCalledTimes(1);
  expect((playList.mock.calls[0]![0] as Track[]).map((t) => t.videoId)).toEqual(['a', 'b', 'c']);
  act(() => root.unmount());
});
