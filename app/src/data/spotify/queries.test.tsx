// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { SpotifyTrack } from '@bitchord/shared/bridge';
import { useSpotifyRows, type SpotifyRows } from './queries';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/extension/useSpotifyAuth', () => ({
  useSpotifySignedIn: () => true,
  useSpotifyAuth: () => ({ state: 'ready', auth: { signedIn: true, user: { name: 'me' } } }),
}));
const song = (id: string) => ({ id, title: id, artist: '', album: '', durationMs: 0, imageUrl: null }) as SpotifyTrack;
/** A match is remembered by Spotify id, so the same song always gets the same answer. */
const matches = vi.hoisted(() => new Map<string, object>());
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  // In two pages, the second comes once the first one's songs are matched.
  fetchSpotifyTracks: async (id: string, onPage: (soFar: SpotifyTrack[], total: number) => void) => {
    if (id === 'two pages') {
      onPage(['a', 'b', 'a'].map(song), 4);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    onPage(['a', 'b', 'a', 'c'].map(song), 4);
  },
  matchToYouTube: async ({ id }: SpotifyTrack) => {
    if (!matches.has(id)) matches.set(id, { videoId: `yt-${id}` });
    return matches.get(id);
  },
}));

/** GRIFFIN: lookups start 500 ms apart, on the test's clock. */
beforeAll(() => void vi.useFakeTimers());
afterAll(() => void vi.useRealTimers());

it.each(['one page', 'two pages'])('tells the two rows of a song that is in the list twice apart (%s)', async (id) => {
  let state!: SpotifyRows;
  const Rows = () => {
    state = useSpotifyRows(id);
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Rows />));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(state.rows.map((r) => r.videoId)).toEqual(['yt-a', 'yt-b', 'yt-a', 'yt-c']);
  expect(state.rows.map((r) => state.rows.indexOf(r))).toEqual([0, 1, 2, 3]);
  act(() => root.unmount());
});
