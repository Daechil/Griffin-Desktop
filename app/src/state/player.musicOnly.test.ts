// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { metaOf, usePlayer } from '@/state/player';

const fetchAudioVersion = vi.hoisted(() => vi.fn());
vi.mock('@/data/music/api', () => ({ fetchAudioVersion: (...args: unknown[]) => fetchAudioVersion(...args) }));

const track = (over: Partial<Track> & { videoId: string }): Track => ({
  title: over.videoId,
  artists: [],
  album: null,
  durationSec: null,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
  ...over,
});

describe('Prefer Music Only', () => {
  it('keeps the picked row’s credits and takes the id and length from the audio version', async () => {
    const video = track({
      videoId: 'video-row',
      title: 'Song (Official Video)',
      artists: [{ name: 'Picked Artist', id: 'a1' }],
      album: { name: 'Picked Album', id: 'al1' },
      durationSec: 250,
      thumbnail: 'https://example.test/video.jpg',
    });
    const cut = track({
      videoId: 'audio-cut',
      title: 'Song',
      artists: [{ name: 'Catalogue Artist', id: 'a2' }],
      album: { name: 'Catalogue Album', id: 'al2' },
      durationSec: 201,
      thumbnail: 'https://example.test/cover.jpg',
    });
    fetchAudioVersion.mockResolvedValue(cut);
    usePlayer.setState({ queue: [{ entryId: 'e1', track: video, tier: 'context', source: null }], index: 0, status: 'idle' });

    usePlayer.getState().setPreferMusicOnly(true);
    await vi.waitFor(() => expect(usePlayer.getState().queue[0]!.track.videoId).toBe('audio-cut'));

    const entry = usePlayer.getState().queue[0]!;
    expect(entry.track).toMatchObject({
      title: video.title,
      artists: video.artists,
      album: video.album,
      thumbnail: video.thumbnail,
      durationSec: 201,
    });
    expect(entry.aliasVideoIds).toEqual(['video-row']);
    // Sources are still looked up by the catalogue song's own credits.
    expect(metaOf(entry.track)).toMatchObject({ title: 'Song', artist: 'Catalogue Artist', album: 'Catalogue Album', durationSec: 201 });
  });

  it('leaves the length unknown rather than match the song by the video’s', async () => {
    fetchAudioVersion.mockResolvedValue(track({ videoId: 'audio-no-length', title: 'Song' }));
    usePlayer.setState({
      queue: [{ entryId: 'e2', track: track({ videoId: 'video-long', durationSec: 250 }), tier: 'context', source: null }],
      index: 0,
      status: 'idle',
    });

    usePlayer.getState().setPreferMusicOnly(true);
    await vi.waitFor(() => expect(usePlayer.getState().queue[0]!.track.videoId).toBe('audio-no-length'));

    expect(metaOf(usePlayer.getState().queue[0]!.track).durationSec).toBeNull();
  });
});
