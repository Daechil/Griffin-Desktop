// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { asEntry } from '@/playback/queue/timeline';
import { usePlayer } from '@/state/player';
import { useLyrics } from './useLyrics';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lookupLyrics = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('./repository', () => ({ lookupLyrics, forgetLyrics: () => {} }));

function Panel() {
  useLyrics();
  return null;
}

it('looks a Music Only song up by the recording’s credits, and any other by the ones shown', async () => {
  const video: Track = {
    videoId: 'cut',
    title: 'Song (Official Video)',
    artists: [{ name: 'Uploader', id: null }],
    album: null,
    durationSec: 200,
    explicit: null,
    thumbnail: null,
    index: null,
    plays: null,
    matchAs: { title: 'Song', artists: [{ name: 'Artist', id: null }], album: { name: 'Album', id: null } },
  };
  const play = (track: Track) =>
    usePlayer.setState({
      queue: [asEntry(track, 'context', null)],
      index: 0,
      nowPlaying: { videoId: track.videoId, title: track.title, artist: 'Uploader', durationSec: 200 } as never,
    });
  const root = createRoot(document.createElement('div'));
  const client = new QueryClient();
  await act(async () => {
    play(video);
    root.render(
      <QueryClientProvider client={client}>
        <Panel />
      </QueryClientProvider>,
    );
  });
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'cut', title: 'Song', artist: 'Artist', album: 'Album' });
  expect(usePlayer.getState().nowPlaying?.title).toBe('Song (Official Video)');

  // GRIFFIN: a row that may be a music video goes with a way to its paired song; a catalogue song does not.
  const art = (thumbnail: string): Track => ({ ...video, videoId: 'dQw4w9WgXcQ', matchAs: undefined, thumbnail });
  await act(async () => play(art('https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg')));
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'dQw4w9WgXcQ', throughSong: expect.any(Function) });
  // An addon's copy is the song itself, so its words are not put on the video's time; YouTube's own sound is.
  const heard = (mode: string) => act(async () => usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying!, stream: { mode } as never } })));
  const before = lookupLyrics.mock.calls.length;
  await heard('SABR');
  expect(lookupLyrics).toHaveBeenCalledTimes(before);
  await heard('addon');
  expect(lookupLyrics).toHaveBeenCalledTimes(before + 1);
  expect(lookupLyrics.mock.lastCall![0]).not.toHaveProperty('throughSong');
  // The queue moves on first, while the addon's copy still plays: what plays next is not taken for an addon's too.
  const next = { ...art('https://i.ytimg.com/vi/bQw4w9WgXcQ/hq720.jpg'), videoId: 'bQw4w9WgXcQ' };
  await act(async () => usePlayer.setState({ queue: [asEntry(next, 'context', null)], index: 0 }));
  await act(async () => play(next));
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'bQw4w9WgXcQ', throughSong: expect.any(Function) });
  await act(async () => play({ ...art('https://yt3.googleusercontent.com/x'), videoId: 'aQw4w9WgXcQ' }));
  expect(lookupLyrics.mock.lastCall![0]).not.toHaveProperty('throughSong');

  const { matchAs: _, ...plain } = video;
  await act(async () => play({ ...plain, videoId: 'other' }));
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'other', title: 'Song (Official Video)', artist: 'Uploader', album: null });

  // The album alone tells two releases of a song apart for some providers.
  await act(async () => play({ ...plain, videoId: 'other', album: { name: 'Live', id: null } }));
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'other', album: 'Live' });

  // So does the length, which a song may only get once it has loaded.
  const unknown = { ...plain, videoId: 'late', durationSec: null };
  await act(async () => {
    play(unknown);
    usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying!, durationSec: 0 } }));
  });
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'late', durationMs: 0 });
  await act(async () => play({ ...unknown, durationSec: 180 }));
  expect(lookupLyrics.mock.lastCall![0]).toMatchObject({ videoId: 'late', durationMs: 180_000 });
  const asked = lookupLyrics.mock.calls.length;
  await act(async () => play({ ...unknown, durationSec: 180 }));
  expect(lookupLyrics).toHaveBeenCalledTimes(asked);
  act(() => root.unmount());
});
