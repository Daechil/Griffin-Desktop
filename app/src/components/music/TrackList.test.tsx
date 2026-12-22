// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { buildContextQueue, type QueueSource } from '@/playback/queue/timeline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./TrackMenu', () => ({ TrackMenu: () => null }));
const { usePlayer } = await import('@/state/player');
const { TrackList } = await import('./TrackList');

const track = (videoId: string): Track => ({
  videoId,
  title: videoId,
  artists: [{ name: 'Artist', id: null }],
  album: null,
  durationSec: 100,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
});
const list = ['a', 'b', 'a', 'c'].map(track);
const source: QueueSource = { title: 'Twice', type: 'playlist', id: 'spotify:twice' };
const playTracks = vi.fn();
const togglePlay = vi.fn();

const host = document.createElement('div');
const root = createRoot(host);
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-variant] [data-variant]')];
const current = () => rows().flatMap((row, i) => (row.dataset.current ? [i] : []));
const press = (i: number) => act(async () => rows()[i]!.querySelector('button')!.click());

/** [at] of the list plays, started from [from]. */
function playing(at: number, from = source) {
  const { timeline, startIndex } = buildContextQueue([], -1, list, at, from);
  const { videoId, title } = list[at]!;
  const nowPlaying = { videoId, title, artist: 'Artist', artworkUrl: null, durationSec: 100, streamInfo: null, stream: null };
  usePlayer.setState({ queue: timeline, index: startIndex, nowPlaying, status: 'playing', playTracks, togglePlay });
}

beforeEach(async () => {
  playTracks.mockClear();
  togglePlay.mockClear();
  playing(0);
  await act(async () => root.render(<TrackList tracks={list} variant="playlist" source={source} />));
});
afterEach(() => act(() => root.render(null)));

it('goes to the other row of the song that plays, and pauses on its own', async () => {
  expect(current()).toEqual([0]);
  await press(2);
  expect(togglePlay).not.toHaveBeenCalled();
  expect(playTracks).toHaveBeenCalledWith(list, 2, source, [0, 1, 2, 3]);
  await act(async () => playing(2));
  expect(current()).toEqual([2]);
  await press(2);
  expect(togglePlay).toHaveBeenCalledTimes(1);
  expect(playTracks).toHaveBeenCalledTimes(1);
});

it('still tells them apart once the row plays its audio version', async () => {
  await act(async () => {
    playing(2);
    usePlayer.setState((s) => ({
      queue: s.queue.map((e, i) => (i === 2 ? { ...e, track: track('song'), aliasVideoIds: ['a'] } : e)),
      nowPlaying: { ...s.nowPlaying!, videoId: 'song', aliasVideoIds: ['a'] },
    }));
  });
  expect(current()).toEqual([2]);
});

it('shows both rows for the song played from elsewhere, or of which the row isn’t known', async () => {
  await act(async () => playing(2, { title: 'Other', type: 'playlist', id: 'PL' }));
  expect(current()).toEqual([0, 2]);
  await act(async () => {
    playing(2);
    usePlayer.setState((s) => ({ queue: s.queue.map(({ row: _, ...e }) => e) }));
  });
  expect(current()).toEqual([0, 2]);
});

it.each<[string, Track[], number, number]>([
  ['sorted the other way', [...list].reverse(), 3, 1],
  ['searched, with the first row left out', list.slice(1), -1, 1],
])('knows the row that plays with the list %s', async (_, shown, first, second) => {
  await act(async () => root.render(<TrackList tracks={shown} list={list} variant="playlist" source={source} />));
  expect(current()).toEqual(first < 0 ? [] : [first]);
  await press(second);
  expect(playTracks).toHaveBeenCalledWith(shown, second, source, shown.map((track) => list.indexOf(track)));
  await act(async () => playing(2));
  expect(current()).toEqual([second]);
  await press(second);
  expect(togglePlay).toHaveBeenCalledTimes(1);
});

it('still knows it once an earlier row turns out to be the same song', async () => {
  const pending = { ...track('spotify:1'), unavailable: 'matching' as const };
  const before = [pending, ...list.slice(1)];
  await act(async () => playing(1));
  await act(async () => root.render(<TrackList tracks={before} variant="playlist" source={source} />));
  await press(2);
  expect(playTracks).toHaveBeenCalledWith(list.slice(1), 1, source, [1, 2, 3]);
  await act(async () => {
    playing(2);
    root.render(<TrackList tracks={list} variant="playlist" source={source} />);
  });
  expect(current()).toEqual([2]);
});

it('shows every row of the song when the list has changed since', async () => {
  await act(async () => playing(2));
  await act(async () => root.render(<TrackList tracks={[list[0]!, list[2]!, list[1]!]} variant="playlist" source={source} />));
  expect(current()).toEqual([0, 1]);
});
