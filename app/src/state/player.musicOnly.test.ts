// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { extendStation, stationTracks } from '@/playback/queue/builder';
import type { QueueEntry, QueueTier } from '@/playback/queue/timeline';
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
      video: true,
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
      video: false, // The audio plays now: its row is a song's again.
    });
    expect(entry.aliasVideoIds).toEqual(['video-row']);
    // Sources are still looked up by the catalogue song's own credits.
    expect(metaOf(entry.track)).toMatchObject({ title: 'Song', artist: 'Catalogue Artist', album: 'Catalogue Album', durationSec: 201 });
  });

  describe('a radio song', () => {
    const cut = track({
      videoId: 'radio-cut',
      title: 'Song',
      artists: [{ name: 'Singer', id: 'a2' }],
      album: { name: 'Album', id: 'al2' },
      thumbnail: 'https://example.test/cover.jpg',
    });
    const convert = async (entryId: string, artists: Track['artists'], radioOf: string, tier: QueueTier = 'context') => {
      fetchAudioVersion.mockResolvedValue(cut);
      const video = track({ videoId: `${entryId}-video`, title: 'Singer - Song M/V', artists, thumbnail: 'https://example.test/video.jpg' });
      const source = { title: 'Radio', type: 'radio' as const, id: `RDAMVM${radioOf}` };
      usePlayer.setState({ queue: [{ entryId, track: video, tier, source }], index: 0, status: 'idle' });
      usePlayer.getState().setPreferMusicOnly(true);
      await vi.waitFor(() => expect(usePlayer.getState().queue[0]!.track.videoId).toBe('radio-cut'));
      return usePlayer.getState().queue[0]!;
    };

    it('that names only its uploader takes the recording’s credits and cover', async () => {
      const entry = await convert('web', [{ name: 'Some Label', id: null }], 'seed');
      expect(entry.track).toEqual(cut);
      expect(entry.aliasVideoIds).toEqual(['web-video']);
    });

    it('from YouTube Music, or the one the radio was started from, keeps its own', async () => {
      const listed = await convert('listed', [{ name: 'Singer', id: 'a1' }], 'seed');
      expect(listed.track.title).toBe('Singer - Song M/V');
      const picked = await convert('picked', [{ name: 'Some Label', id: null }], 'picked-video');
      expect(picked.track.artists[0]!.name).toBe('Some Label');
    });

    it('put next by hand keeps its own title, artists and cover', async () => {
      const entry = await convert('next', [{ name: 'Some Label', id: null }], 'seed', 'user');
      expect(entry.track).toMatchObject({
        title: 'Singer - Song M/V',
        artists: [{ name: 'Some Label', id: null }],
        thumbnail: 'https://example.test/video.jpg',
        matchAs: { title: 'Song', artists: cut.artists },
      });
    });
  });

  it('put next from Up Next, the song still stands for the video it was, so AutoPlay does not bring that back', () => {
    const row = (entryId: string, videoId: string, aliasVideoIds?: string[]): QueueEntry => ({
      entryId, track: track({ videoId }), tier: 'context', source: null, ...(aliasVideoIds && { aliasVideoIds }),
    });
    usePlayer.setState({
      queue: [row('a', 'front'), row('b', 'other'), row('c', 'song-cut', ['its-video'])],
      index: 0,
      status: 'paused',
      autoplay: false,
      preferMusicOnly: false,
    });
    // As the menu of the row in Up Next does it.
    const { track: moved, source } = usePlayer.getState().queue[2]!;
    expect(usePlayer.getState().playNext([moved], source)).toBe(true);
    usePlayer.getState().removeAt(3);

    const { queue } = usePlayer.getState();
    expect(queue.map((e) => e.track.videoId)).toEqual(['front', 'song-cut', 'other']);
    expect(queue[1]!.aliasVideoIds).toEqual(['its-video']);
    const radio = [track({ videoId: 'its-video', title: 'Song (Official Video)' }), track({ videoId: 'new-song' })];
    const added = extendStation(stationTracks(queue), radio.map((t) => ({ track: t, isVideo: false })), 5, false);
    expect(added.map((t) => t.videoId)).toEqual(['new-song']);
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
