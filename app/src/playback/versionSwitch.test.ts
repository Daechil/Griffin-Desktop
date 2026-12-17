// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import shaka from 'shaka-player/dist/shaka-player.compiled';

const apiMocks = vi.hoisted(() => ({
  fetchWatchNext: vi.fn(),
  searchSongs: vi.fn(),
  searchVideos: vi.fn(),
}));

vi.mock('@/data/music/api', () => ({
  fetchWatchNext: (...args: unknown[]) => apiMocks.fetchWatchNext(...args),
  searchSongs: (...args: unknown[]) => apiMocks.searchSongs(...args),
  searchVideos: (...args: unknown[]) => apiMocks.searchVideos(...args),
}));

import { otherVersionOf, parseVersions, VersionTimeMap } from './versionSwitch';
import { describePlaybackError } from './youtube/engine';

const row = (videoId: string, type: string, byline: string[]) => ({
  videoId,
  title: { runs: [{ text: `Title ${videoId}` }] },
  longBylineText: { runs: byline.map((text) => ({ text })) },
  lengthText: { runs: [{ text: '4:10' }] },
  navigationEndpoint: { watchEndpoint: { watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: type } } } },
});

const SONG = row('song1', 'MUSIC_VIDEO_TYPE_ATV', ['Artist', ' • ', 'Album', ' • ', '2020']);
const VIDEO = row('video1', 'MUSIC_VIDEO_TYPE_OMV', ['Artist', ' • ', '417M views']);

/** A watch queue pairing the video (primary) with the song (counterpart): the video opens with a 12 s intro. */
const response = {
  contents: [
    {
      playlistPanelVideoWrapperRenderer: {
        primaryRenderer: { playlistPanelVideoRenderer: VIDEO },
        counterpart: [
          {
            counterpartRenderer: { playlistPanelVideoRenderer: SONG },
            segmentMap: {
              segment: [{ primaryVideoStartTimeMilliseconds: '12000', counterpartVideoStartTimeMilliseconds: '0', durationMilliseconds: '200000' }],
            },
          },
        ],
      },
    },
  ],
};

describe('VersionTimeMap', () => {
  const map = new VersionTimeMap([{ fromStartMs: 12_000, toStartMs: 0, durationMs: 200_000 }]);
  it('is exact inside a shared stretch', () => expect(map.map(72_000)).toBe(60_000));
  it('lands where the music starts during an intro', () => expect(map.map(5_000)).toBe(0));
  it('lands at the end past the last stretch', () => expect(map.map(230_000)).toBe(200_000));
  it('reads backwards', () => expect(map.inverted().map(60_000)).toBe(72_000));
});

describe('parseVersions', () => {
  it('reads the pair from the primary side', () => {
    const info = parseVersions(response, 'video1')!;
    expect(info.isVideo).toBe(true);
    expect(info.official?.track.videoId).toBe('song1');
    expect(info.official?.track.album?.name ?? null).toBe(null);
    expect(info.official?.map?.map(72_000)).toBe(60_000);
  });
  it('reads it from the counterpart side, with the map inverted', () => {
    const info = parseVersions(response, 'song1')!;
    expect(info.isVideo).toBe(false);
    expect(info.official?.track.videoId).toBe('video1');
    expect(info.official?.map?.map(60_000)).toBe(72_000);
  });
  it('says what an unpaired row is', () => {
    const lone = { contents: [{ playlistPanelVideoRenderer: SONG }] };
    const info = parseVersions(lone, 'song1')!;
    expect(info.isVideo).toBe(false);
    expect(info.official).toBe(null);
    expect(info.self?.artists.map((a) => a.name)).toEqual(['Artist']);
  });
});

describe('A4 explicit separation in otherVersionOf & A2 playback error redaction', () => {
  it('preserves nullable explicit/isExplicit so explicit and clean cuts never cross-match in otherVersionOf (A4)', async () => {
    apiMocks.fetchWatchNext.mockResolvedValueOnce({
      contents: [
        {
          playlistPanelVideoRenderer: row('vid-exp', 'MUSIC_VIDEO_TYPE_OMV', ['Kendrick Lamar', ' • ', '10M views']),
        },
      ],
    });
    apiMocks.searchSongs.mockResolvedValueOnce([
      {
        videoId: 'song-clean',
        title: 'HUMBLE.',
        artists: [{ name: 'Kendrick Lamar', id: null }],
        album: { name: 'DAMN.', id: null },
        durationSec: 177,
        explicit: false,
        thumbnail: null,
        index: null,
        plays: null,
      },
      {
        videoId: 'song-explicit',
        title: 'HUMBLE.',
        artists: [{ name: 'Kendrick Lamar', id: null }],
        album: { name: 'DAMN.', id: null },
        durationSec: 177,
        explicit: true,
        thumbnail: null,
        index: null,
        plays: null,
      },
    ]);

    const matched = await otherVersionOf({
      videoId: 'vid-exp',
      title: 'HUMBLE.',
      artists: [{ name: 'Kendrick Lamar', id: null }],
      album: null,
      durationSec: 185,
      explicit: true,
      thumbnail: null,
      index: null,
      plays: null,
    });
    expect(matched?.track.videoId).toBe('song-explicit');
  });

  it('redacts Shaka URI prefixes and arbitrary exception messages in playback error descriptions (A2)', () => {
    const shakaErr = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      'https://signed-cdn.example/audio.flac?sig=SUPER_SECRET_TOKEN_999',
      403,
    );
    const shakaDesc = describePlaybackError(shakaErr);
    expect(shakaDesc).toContain(`Shaka ${shaka.util.Error.Code.BAD_HTTP_STATUS}`);
    expect(shakaDesc).toContain('HTTP 403');
    expect(shakaDesc).not.toContain('signed-cdn.example');
    expect(shakaDesc).not.toContain('SUPER_SECRET_TOKEN_999');

    const shakaWithInnerErr = new shaka.util.Error(
      shaka.util.Error.Severity.CRITICAL,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.HTTP_ERROR,
      'https://secret.example/path',
      new Error('Bearer secret_inner_token'),
    );
    expect(describePlaybackError(shakaWithInnerErr)).not.toContain('secret_inner_token');
    expect(describePlaybackError(shakaWithInnerErr)).not.toContain('secret.example');

    const genericErr = new TypeError('Failed to fetch https://private.example/?key=abc');
    expect(describePlaybackError(genericErr)).toBe('TypeError');
    expect(describePlaybackError(new Error('raw secret message'))).toBe('Error');
    expect(describePlaybackError('raw string error')).toBe('unknown_error');
  });
});
