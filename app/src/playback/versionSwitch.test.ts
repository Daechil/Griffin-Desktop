// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { explicitOf } from '@/data/music/mappers';
import { isMusicOnlyCutCompatible } from '@/state/player';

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

import {
  clearVersionCacheForTest,
  hasExplicitConflict,
  otherVersionOf,
  parseVersions,
  versionsOf,
  VersionTimeMap,
} from './versionSwitch';
import { describeExclusiveFailure, describePlaybackError } from './youtube/engine';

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

describe('otherVersionOf by search', () => {
  const track = (videoId: string, title: string, artist: string, durationSec: number | null, album: string | null = null) => ({
    videoId,
    title,
    artists: [{ name: artist, id: null }],
    album: album ? { name: album, id: null } : null,
    durationSec,
    explicit: null,
    thumbnail: null,
    index: null,
    plays: null,
  });
  const unpaired = (videoId: string) => ({ contents: [{ playlistPanelVideoRenderer: row(videoId, 'MUSIC_VIDEO_TYPE_OMV', ['Artist', ' • ', '1M views']) }] });
  const reset = () => {
    clearVersionCacheForTest();
    apiMocks.fetchWatchNext.mockReset();
    apiMocks.searchSongs.mockReset();
  };

  it('does not take a failed search for "no other version", and finds it on the next try', async () => {
    reset();
    const video = track('vid-search-fails', 'Night Song', 'Some Singer', 200);
    apiMocks.fetchWatchNext.mockResolvedValue(unpaired(video.videoId));
    // The player marks a track as having no other version on null, and not on a throw.
    apiMocks.searchSongs.mockRejectedValue(new Error('HTTP 403'));
    await expect(otherVersionOf(video)).rejects.toThrow('search failed');

    // One query answering with nothing does not make up for the one that failed.
    apiMocks.searchSongs.mockReset().mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValue([]);
    await expect(otherVersionOf(video)).rejects.toThrow('search failed');

    apiMocks.searchSongs.mockReset().mockResolvedValue([track('song-found', 'Night Song', 'Some Singer', 200, 'Album')]);
    expect((await otherVersionOf(video))?.track.videoId).toBe('song-found');
  });

  it('still finds the song when only the first query fails, and answers null when every search worked', async () => {
    reset();
    const video = track('vid-second-query', 'Night Song', 'Some Singer', 200);
    apiMocks.fetchWatchNext.mockResolvedValue(unpaired(video.videoId));
    apiMocks.searchSongs.mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValue([track('song-second', 'Night Song', 'Some Singer', 200, 'Album')]);
    expect((await otherVersionOf(video))?.track.videoId).toBe('song-second');

    reset();
    apiMocks.fetchWatchNext.mockResolvedValue(unpaired(video.videoId));
    apiMocks.searchSongs.mockResolvedValue([]);
    expect(await otherVersionOf(video)).toBeNull();
  });

  it("holds an 'Artist (Alias) - Title' upload to the length of the song", async () => {
    const songs = [track('song-crush', 'Crush', '크러쉬', 178, 'A'), track('song-may', 'may i be your may', '크러쉬', 178, 'B')];
    for (const [sec, want] of [[178, 'song-may'], [188, 'song-may'], [189, null], [null, null]] as const) {
      reset();
      apiMocks.fetchWatchNext.mockResolvedValue({ contents: [{ playlistPanelVideoRenderer: { ...row('vid-may', 'MUSIC_VIDEO_TYPE_OMV', ['크러쉬', ' • ', '1M views']), lengthText: undefined } }] });
      apiMocks.searchSongs.mockResolvedValue(songs);
      const found = await otherVersionOf(track('vid-may', 'Crush (크러쉬) - may i be your may (Official Audio)', '크러쉬', sec));
      expect(found?.track.videoId ?? null).toBe(want);
    }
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

  it('preserves null when explicit badges are absent and rejects conflicting official/cached/music-only pairs (P1-5 / A4)', async () => {
    clearVersionCacheForTest();

    // 1) mappers.explicitOf preserves null on absent badges, false on empty array, true on explicit badge
    expect(explicitOf(undefined)).toBeNull();
    expect(explicitOf(null)).toBeNull();
    expect(explicitOf([])).toBe(false);
    expect(explicitOf([{ icon_type: 'MUSIC_EXPLICIT_BADGE' }])).toBe(true);

    // 2) parseVersions / rowTrack preserves null when badges field is omitted
    const parsedNoBadges = parseVersions(response, 'video1')!;
    expect(parsedNoBadges.self?.explicit).toBeNull();
    expect(parsedNoBadges.official?.track.explicit).toBeNull();

    // 3) Official pair with conflicting explicit flags (explicit video paired with clean song) is rejected
    const explicitVideoRow = {
      ...row('vid-official-exp', 'MUSIC_VIDEO_TYPE_OMV', ['Artist', ' • ', '1M views']),
      badges: [{ musicInlineBadgeRenderer: { icon: { iconType: 'MUSIC_EXPLICIT_BADGE' } } }],
    };
    const cleanSongRow = {
      ...row('song-official-clean', 'MUSIC_VIDEO_TYPE_ATV', ['Artist', ' • ', 'Album', ' • ', '2024']),
      badges: [],
    };
    const conflictingPairResp = {
      contents: [
        {
          playlistPanelVideoWrapperRenderer: {
            primaryRenderer: { playlistPanelVideoRenderer: explicitVideoRow },
            counterpart: [{ counterpartRenderer: { playlistPanelVideoRenderer: cleanSongRow } }],
          },
        },
      ],
    };
    apiMocks.fetchWatchNext.mockResolvedValueOnce(conflictingPairResp);
    apiMocks.searchSongs.mockResolvedValueOnce([]);

    const sourceExplicitTrack = {
      videoId: 'vid-official-exp',
      title: 'Title vid-official-exp',
      artists: [{ name: 'Artist', id: null }],
      album: null,
      durationSec: 250,
      explicit: true,
      thumbnail: null,
      index: null,
      plays: null,
    };
    const vInfo = await versionsOf(sourceExplicitTrack);
    expect(vInfo.official).toBeNull();
    expect(await otherVersionOf(sourceExplicitTrack)).toBeNull();

    // 4) Cached pair remembered when source had explicit=null is rejected when later queried with conflicting explicit=true
    clearVersionCacheForTest();
    const unbadgedVideoRow = row('vid-cache-check', 'MUSIC_VIDEO_TYPE_OMV', ['Artist', ' • ', '1M views']);
    const cachedCleanSongRow = {
      ...row('song-cache-clean', 'MUSIC_VIDEO_TYPE_ATV', ['Artist', ' • ', 'Album']),
      badges: [],
    };
    apiMocks.fetchWatchNext.mockResolvedValueOnce({
      contents: [
        {
          playlistPanelVideoWrapperRenderer: {
            primaryRenderer: { playlistPanelVideoRenderer: unbadgedVideoRow },
            counterpart: [{ counterpartRenderer: { playlistPanelVideoRenderer: cachedCleanSongRow } }],
          },
        },
      ],
    });
    apiMocks.searchSongs.mockResolvedValueOnce([]);

    const unknownSource = { ...sourceExplicitTrack, videoId: 'vid-cache-check', explicit: null };
    const cachedOk = await versionsOf(unknownSource);
    expect(cachedOk.official?.track.videoId).toBe('song-cache-clean');

    // Now the same videoId is queried with known explicit=true -> cached clean counterpart MUST be rejected
    const explicitSource = { ...unknownSource, explicit: true };
    expect((await versionsOf(explicitSource)).official).toBeNull();
    expect(await otherVersionOf(explicitSource)).toBeNull();

    // 5) player.isMusicOnlyCutCompatible & hasExplicitConflict enforce clean vs explicit separation
    expect(hasExplicitConflict(true, false)).toBe(true);
    expect(hasExplicitConflict(false, true)).toBe(true);
    expect(hasExplicitConflict(true, null)).toBe(false);
    expect(hasExplicitConflict(null, false)).toBe(false);
    expect(isMusicOnlyCutCompatible({ videoId: 'v1', explicit: true }, { videoId: 's1', explicit: false })).toBe(false);
    expect(isMusicOnlyCutCompatible({ videoId: 'v1', explicit: false }, { videoId: 's1', explicit: true })).toBe(false);
    expect(isMusicOnlyCutCompatible({ videoId: 'v1', explicit: true }, { videoId: 's1', explicit: true })).toBe(true);
    expect(isMusicOnlyCutCompatible({ videoId: 'v1', explicit: null }, { videoId: 's1', explicit: false })).toBe(true);
  });

  it('preserves confirmed per-videoId explicit flags across fallback search and reverse cache (P1-3)', async () => {
    clearVersionCacheForTest();

    // Case 1: Clean track A rejects explicit official counterpart B.
    // When fallback search returns the SAME B without badges (explicit: null), B MUST stay rejected,
    // while a genuinely unknown candidate C (explicit: null) remains eligible.
    const cleanVideoA = {
      ...row('vid-clean-a', 'MUSIC_VIDEO_TYPE_OMV', ['Artist A', ' • ', '2M views']),
      badges: [],
    };
    const explicitSongB = {
      ...row('song-explicit-b', 'MUSIC_VIDEO_TYPE_ATV', ['Artist A', ' • ', 'Album A', ' • ', '2024']),
      badges: [{ musicInlineBadgeRenderer: { icon: { iconType: 'MUSIC_EXPLICIT_BADGE' } } }],
    };
    apiMocks.fetchWatchNext.mockResolvedValueOnce({
      contents: [
        {
          playlistPanelVideoWrapperRenderer: {
            primaryRenderer: { playlistPanelVideoRenderer: cleanVideoA },
            counterpart: [{ counterpartRenderer: { playlistPanelVideoRenderer: explicitSongB } }],
          },
        },
      ],
    });
    // Fallback search returns ONLY B without badges -> must be rejected!
    apiMocks.searchSongs.mockResolvedValue([
      {
        videoId: 'song-explicit-b',
        title: 'Title vid-clean-a',
        artists: [{ name: 'Artist A', id: null }],
        album: { name: 'Album A', id: null },
        durationSec: 250,
        explicit: null,
        thumbnail: null,
        index: null,
        plays: null,
      },
    ]);

    const trackA = {
      videoId: 'vid-clean-a',
      title: 'Title vid-clean-a',
      artists: [{ name: 'Artist A', id: null }],
      album: null,
      durationSec: 250,
      explicit: false as boolean | null,
      thumbnail: null,
      index: null,
      plays: null,
    };
    expect(await otherVersionOf(trackA)).toBeNull();

    // Now fallback search returns B (still badge-less) + genuinely unknown candidate C -> B stays rejected, C is selected!
    apiMocks.searchSongs.mockResolvedValueOnce([
      {
        videoId: 'song-explicit-b',
        title: 'Title vid-clean-a',
        artists: [{ name: 'Artist A', id: null }],
        album: { name: 'Album A', id: null },
        durationSec: 250,
        explicit: null,
        thumbnail: null,
        index: null,
        plays: null,
      },
      {
        videoId: 'song-unknown-c',
        title: 'Title vid-clean-a',
        artists: [{ name: 'Artist A', id: null }],
        album: { name: 'Album A', id: null },
        durationSec: 250,
        explicit: null,
        thumbnail: null,
        index: null,
        plays: null,
      },
    ]);
    const matchedC = await otherVersionOf(trackA);
    expect(matchedC?.track.videoId).toBe('song-unknown-c');

    // Case 2: Track X originally has explicit=null, authoritative self row resolves explicit=true,
    // and official counterpart Y has explicit=null -> rememberPair MUST store X with explicit=true
    // so reverse switching from Y when Y is known clean (explicit=false) rejects X!
    clearVersionCacheForTest();
    const explicitSelfX = {
      ...row('vid-x-null-input', 'MUSIC_VIDEO_TYPE_OMV', ['Artist X', ' • ', '1M views']),
      badges: [{ musicInlineBadgeRenderer: { icon: { iconType: 'MUSIC_EXPLICIT_BADGE' } } }],
    };
    const unknownCounterpartY = row('song-y-unknown', 'MUSIC_VIDEO_TYPE_ATV', ['Artist X', ' • ', 'Album X']);
    apiMocks.fetchWatchNext.mockResolvedValueOnce({
      contents: [
        {
          playlistPanelVideoWrapperRenderer: {
            primaryRenderer: { playlistPanelVideoRenderer: explicitSelfX },
            counterpart: [{ counterpartRenderer: { playlistPanelVideoRenderer: unknownCounterpartY } }],
          },
        },
      ],
    });
    apiMocks.searchVideos.mockResolvedValue([]);

    const trackXNull = {
      videoId: 'vid-x-null-input',
      title: 'Title vid-x-null-input',
      artists: [{ name: 'Artist X', id: null }],
      album: null,
      durationSec: 250,
      explicit: null,
      thumbnail: null,
      index: null,
      plays: null,
    };
    const forward = await versionsOf(trackXNull);
    expect(forward.official?.track.videoId).toBe('song-y-unknown');

    // Reverse query from Y with explicit=false MUST reject cached X (whose resolved explicit is true)!
    const trackYClean = {
      videoId: 'song-y-unknown',
      title: 'Title song-y-unknown',
      artists: [{ name: 'Artist X', id: null }],
      album: { name: 'Album X', id: null },
      durationSec: 250,
      explicit: false,
      thumbnail: null,
      index: null,
      plays: null,
    };
    expect((await versionsOf(trackYClean)).official).toBeNull();
    expect(await otherVersionOf(trackYClean)).toBeNull();
  });

  it('logs fixed safe error categories for BotGuard and WASAPI Exclusive transitions (P2-2 / A2)', () => {
    expect(describeExclusiveFailure(null)).toBe('unavailable');
    expect(describeExclusiveFailure({ error: 'AUDCLNT_E_DEVICE_IN_USE on USB DAC C:\\Users\\secret' })).toBe('device_busy');
    expect(describeExclusiveFailure({ error: 'Device invalidated: Realtek(R) Audio' })).toBe('device_lost');
    expect(describeExclusiveFailure({ fallbackReason: 'No external DAC found (Bluetooth skipped)' })).toBe('no_device');
    expect(describeExclusiveFailure({ error: 'Unsupported format 384000Hz / 32-bit' })).toBe('format_unsupported');
    expect(describeExclusiveFailure({ error: 'Raw secret driver path https://private.example/?token=xyz' })).toBe('start_failed');

    const engineSrc = readFileSync(resolve(process.cwd(), 'src/playback/youtube/engine.ts'), 'utf8');
    expect(engineSrc).not.toMatch(/BotGuard (?:warm-up|init) failed: \$\{String\(error\)\}/);
    expect(engineSrc).not.toMatch(/trackLog\.[a-z]+\([^;\n]*exclusive\?\.error/);
    expect(engineSrc).toContain('describeExclusiveFailure(exclusive)');
  });
});
