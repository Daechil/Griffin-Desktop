// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWholePlaylist, PLAYLIST_PAGE_LIMIT, playlistCachedTracks, playlistQuery } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import { usePlayer } from '@/state/player';
import { playList, playTrack, shuffleList } from './play';

const track = (videoId: string): Track => ({
  videoId,
  title: videoId,
  artists: [],
  album: null,
  durationSec: null,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
});

type Next = () => Promise<{ data: Track[]; next: Next | null }>;

/** A playlist of [pages] pages of two songs, the first already loaded; `calls` counts the requests. */
function seed(id: string, pages: number) {
  const calls: number[] = [];
  let inFlight = 0;
  let overlapped = false;
  const songs = (page: number) => [track(`${id}-${page}a`), track(`${id}-${page}b`)];
  const next = (page: number): Next | null =>
    page >= pages
      ? null
      : async () => {
          calls.push(page);
          overlapped ||= inFlight > 0;
          inFlight++;
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight--;
          return { data: songs(page), next: next(page + 1) };
        };
  queryClient.setQueryData(playlistQuery(id).queryKey, {
    pages: [{ header: null, tracks: songs(0), next: next(1) }],
    pageParams: [null],
  });
  return { calls, first: songs(0), overlapped: () => overlapped };
}

const context = (id: string) => ({ source: { title: id, type: 'playlist' as const, id } });
const queued = () => usePlayer.getState().queue.map((e) => e.track.videoId);
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

beforeEach(() => {
  queryClient.clear();
  usePlayer.setState({ queue: [], index: -1, shuffle: false, nowPlaying: null, radioActive: false });
});

describe('a long playlist', () => {
  it('feeds Play its later pages in order, one request at a time', async () => {
    const pl = seed('A', 4);
    playList(pl.first, 0, context('A'));
    await vi.waitFor(() => expect(queued()).toHaveLength(8));
    expect(queued()).toEqual(['A-0a', 'A-0b', 'A-1a', 'A-1b', 'A-2a', 'A-2b', 'A-3a', 'A-3b']);
    expect(pl.calls).toEqual([1, 2, 3]);
    expect(pl.overlapped()).toBe(false);
  });

  it('shuffles every page in, and shuffle off puts them in the playlist’s order', async () => {
    const pl = seed('B', 4);
    shuffleList(pl.first, context('B'));
    await vi.waitFor(() => expect(queued()).toHaveLength(8));
    expect(new Set(queued())).toEqual(new Set(playlistCachedTracks('B').map((t) => t.videoId)));
    const playing = queued()[0];
    usePlayer.getState().toggleShuffle();
    const rest = queued().slice(1);
    expect(rest).toEqual(playlistCachedTracks('B').map((t) => t.videoId).filter((id) => id !== playing));
  });

  it('leaves a sorted or filtered list as it was played', async () => {
    const pl = seed('C', 3);
    playList([...pl.first].reverse(), 0, context('C'));
    await settle();
    playList(pl.first.slice(0, 1), 0, context('C'));
    await settle();
    expect(pl.calls).toEqual([]);
  });

  it('stops asking once something else plays', async () => {
    const pl = seed('D', 10);
    playList(pl.first, 0, context('D'));
    await vi.waitFor(() => expect(pl.calls.length).toBeGreaterThan(0));
    playTrack(track('other'));
    await settle();
    const calls = pl.calls.length;
    await settle();
    expect(pl.calls).toHaveLength(calls);
    expect(calls).toBeLessThan(9);
    expect(queued().filter((id) => id.startsWith('D-') && id > 'D-1')).toEqual([]);
  });

  it('has a ceiling, stops when unwanted, and gives up on a failed page', async () => {
    const long = seed('E', PLAYLIST_PAGE_LIMIT + 20);
    await loadWholePlaylist('E', () => true);
    expect(long.calls).toHaveLength(PLAYLIST_PAGE_LIMIT - 1);

    const left = seed('F', 5);
    await loadWholePlaylist('F', () => false);
    expect(left.calls).toEqual([]);

    const failing = vi.fn().mockRejectedValue(new Error('offline'));
    queryClient.setQueryDefaults(playlistQuery('G').queryKey, { retry: false });
    queryClient.setQueryData(playlistQuery('G').queryKey, {
      pages: [{ header: null, tracks: [track('g')], next: failing }],
      pageParams: [null],
    });
    await loadWholePlaylist('G', () => true);
    expect(failing.mock.calls.length).toBeLessThanOrEqual(3);
    expect(playlistCachedTracks('G')).toHaveLength(1);
  });
});
