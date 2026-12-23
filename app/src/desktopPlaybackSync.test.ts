// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { StrictMode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from './data/music/types';

const song: Track = {
  videoId: 'video123456',
  title: 'Test Song',
  artists: [{ name: 'Test Artist', id: null }],
  album: null,
  durationSec: 200,
  explicit: false,
  thumbnail: null,
  index: null,
  plays: null,
};

const phoneSong: Track = {
  ...song,
  videoId: 'phoneSong99',
  title: 'Played On Phone',
};

let authStatusMock: { state: 'checking' } | { state: 'ready'; auth: { signedIn: boolean; active: { id: string } | null } } = {
  state: 'checking',
};
let ytHistoryMock: () => Promise<Track | null> = async () => null;
let localPlaybackMock: () => Promise<unknown> = async () => null;
const savedSnapshots: unknown[] = [];
const thumbarUpdates: Array<{
  hasTrack: boolean;
  playing: boolean;
  hasNext: boolean;
  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
}> = [];
const trayUpdates: Array<Record<string, unknown>> = [];
const trayActionListeners = new Set<(action: string) => void>();
const trayRpcListeners = new Set<(request: { id: number; type: 'getPlaylists' } | { id: number; type: 'addToPlaylist'; playlistId: string }) => void>();
const trayRpcResults: unknown[] = [];
let likeStatusMock: 'LIKE' | 'DISLIKE' | 'INDIFFERENT' = 'INDIFFERENT';
const setTrackLikedSpy = vi.fn(async () => {});
const fetchPlaylistOptionsSpy = vi.fn(async () => [{ playlistId: 'PL1', title: 'Favorites' }]);
const addToPlaylistSpy = vi.fn(async () => {});
let trackLinksMock: { album: { name: string; id: string | null } | null; artists: Array<{ name: string; id: string | null }> } | null = null;
let radioFails = false;
const navigateSpy = vi.fn();
const thumbarActionListeners = new Set<
  (action: 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat') => void
>();
const engineLoads: {
  videoId: string;
  signed: boolean;
  fail: (e: Error) => void;
  ok: () => void;
}[] = [];

vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    constructor(readonly audio: HTMLAudioElement) {}
    load(videoId: string) {
      return new Promise((resolve, reject) => {
        engineLoads.push({
          videoId,
          signed: authStatusMock.state === 'ready' && authStatusMock.auth.signedIn,
          fail: reject,
          ok: () =>
            resolve({
              videoId,
              title: videoId,
              author: 'Test Artist',
              durationSec: 200,
              thumbnails: [],
              client: 'test',
              format: 'opus',
              stream: {},
              loudnessDb: null,
            }),
        });
      });
    }
    stop = async () => {};
    isExclusiveActive = () => false;
    isPaused = () => true;
    promotePrefetched = () => {};
    seekControl = () => {};
    durationSec = () => 200;
    currentTimeSec = () => 0;
  },
}));

vi.mock('@/desktop', () => ({
  desktopSettingsKey: ['desktop', 'settings'],
  desktop: {
    platform: 'win32',
    settings: { get: async () => ({ closeToTray: true }), set: async () => ({ closeToTray: true }) },
    playback: {
      get: () => localPlaybackMock(),
      set: async (s: unknown) => {
        savedSnapshots.push(s);
        return null;
      },
      saveNow: () => {},
      updateThumbar: (state: {
        hasTrack: boolean;
        playing: boolean;
        hasNext: boolean;
        shuffle: boolean;
        repeat: 'off' | 'all' | 'one';
      }) => {
        thumbarUpdates.push(state);
      },
      onThumbarAction: (
        callback: (action: 'toggleShuffle' | 'previous' | 'togglePlay' | 'next' | 'cycleRepeat') => void,
      ) => {
        thumbarActionListeners.add(callback);
        return () => {
          thumbarActionListeners.delete(callback);
        };
      },
      updateTray: (state: Record<string, unknown>) => {
        trayUpdates.push(state);
      },
      onTrayAction: (callback: (action: string) => void) => {
        trayActionListeners.add(callback);
        return () => {
          trayActionListeners.delete(callback);
        };
      },
      onTrayRpc: (
        callback: (request: { id: number; type: 'getPlaylists' } | { id: number; type: 'addToPlaylist'; playlistId: string }) => void,
      ) => {
        trayRpcListeners.add(callback);
        return () => {
          trayRpcListeners.delete(callback);
        };
      },
      sendTrayRpcResult: (result: unknown) => {
        trayRpcResults.push(result);
      },
    },
  },
}));

vi.mock('@/extension/useYtAuth', () => ({
  useYtAuth: () => authStatusMock,
  ytAuthSnapshot: () =>
    authStatusMock.state === 'ready'
      ? authStatusMock.auth
      : { browserSignedIn: false, connected: true, signedIn: false, accounts: [], active: null, problem: null },
}));

vi.mock('@/data/music/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/data/music/api')>();
  return {
    ...actual,
    fetchLastPlayedFromYouTube: () => ytHistoryMock(),
    fetchLikeStatus: async () => likeStatusMock,
    setTrackLiked: setTrackLikedSpy,
    fetchPlaylistOptions: fetchPlaylistOptionsSpy,
    addToPlaylist: addToPlaylistSpy,
    fetchTrackLinks: async () => trackLinksMock,
    fetchRadio: async () => radioFails ? Promise.reject(new Error('offline')) : ({
      candidates: [{ track: { ...song, videoId: 'v-radio-99', title: 'Radio 99' }, isVideo: false }],
      seedIsVideo: false,
    }),
  };
});

const { chooseSignedInResume, useDesktopPlaybackSync } = await import('./desktopPlaybackSync');
const { extensionQueryKey } = await import('./extension/useExtension');
const { queryClient } = await import('./lib/queryClient');
const { usePlayer } = await import('./state/player');
const { useUi } = await import('./state/ui');
const { useToast } = await import('./state/toast');
const { setLocale } = await import('./i18n');
import * as playerModule from './state/player';

function Harness({ tick: _tick }: { tick: number }) {
  useDesktopPlaybackSync(navigateSpy);
  return null;
}

describe('chooseSignedInResume', () => {
  it('uses YouTube track when signed in and a different song was played on phone', () => {
    const localSaved = {
      accountId: '0:own',
      track: { ...song, videoId: 'olderLocal1' },
      positionSec: 45,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    };

    const chosen = chooseSignedInResume(song, localSaved, '0:own');
    expect(chosen?.track.videoId).toBe('video123456');
    expect(chosen?.positionSec).toBe(0);
  });

  it('keeps local position when YouTube returns the same track on the same account', () => {
    const localSaved = {
      accountId: '0:own',
      track: song,
      positionSec: 112.4,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    };

    const chosen = chooseSignedInResume(song, localSaved, '0:own');
    expect(chosen?.track.videoId).toBe('video123456');
    expect(chosen?.positionSec).toBe(112.4);
  });

  it('keeps local track and position when YouTube history still shows the previously observed track', () => {
    const localSaved = {
      accountId: '0:own',
      track: phoneSong,
      positionSec: 63.2,
      durationSec: 200,
      source: { title: 'Local Radio', type: 'radio' as const },
      lastYtVideoId: song.videoId,
      savedAt: 2000,
    };

    const chosen = chooseSignedInResume(song, localSaved, '0:own');
    expect(chosen?.track.videoId).toBe('phoneSong99');
    expect(chosen?.positionSec).toBe(63.2);
    expect(chosen?.source).toEqual({ title: 'Local Radio', type: 'radio' });
    expect(chosen?.lastYtVideoId).toBe('video123456');
  });

  it('switches to YouTube track when another device played a newer song on the account', () => {
    const localSaved = {
      accountId: '0:own',
      track: { ...song, videoId: 'olderLocal1' },
      positionSec: 45,
      durationSec: 200,
      source: null,
      lastYtVideoId: 'olderYt0000',
      savedAt: 1000,
    };

    const chosen = chooseSignedInResume(phoneSong, localSaved, '0:own');
    expect(chosen?.track.videoId).toBe('phoneSong99');
    expect(chosen?.positionSec).toBe(0);
    expect(chosen?.lastYtVideoId).toBe('phoneSong99');
  });

  it('keeps a Music Only song’s shown credits, matching credits and list row across a restart', () => {
    const local = { ...song, title: 'Song (Official Video)', matchAs: { title: 'Song', artists: song.artists, album: null } };
    const saved = { accountId: '0:own', track: local, aliasVideoIds: ['video-row'], positionSec: 12, durationSec: 200, source: null, savedAt: 1000 };
    // History has the same recording, nothing, or the song seen before this one.
    for (const [head, lastYtVideoId] of [[song, null], [null, null], [phoneSong, phoneSong.videoId]] as const) {
      const chosen = chooseSignedInResume(head, { ...saved, lastYtVideoId }, '0:own')!;
      expect(chosen).toMatchObject({ track: local, aliasVideoIds: ['video-row'], positionSec: 12 });
      expect(playerModule.restoreLastPlayback({ ...chosen, replace: true })).toBe(true);
      const { queue, nowPlaying } = usePlayer.getState();
      expect(queue[0]).toMatchObject({ track: local, aliasVideoIds: ['video-row'] });
      expect(nowPlaying).toMatchObject({ title: 'Song (Official Video)', aliasVideoIds: ['video-row'] });
    }
  });

  it('falls back to local playback when YouTube history has no track', () => {
    const localSaved = {
      accountId: '0:own',
      track: song,
      positionSec: 55,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    };

    const chosen = chooseSignedInResume(null, localSaved, '0:own');
    expect(chosen?.track.videoId).toBe('video123456');
    expect(chosen?.positionSec).toBe(55);
  });
});

describe('useDesktopPlaybackSync', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    usePlayer.setState({ queue: [], index: -1, nowPlaying: null, status: 'idle', error: null, syncSong: true });
    savedSnapshots.length = 0;
    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    localPlaybackMock = async () => null;
    ytHistoryMock = async () => phoneSong;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows local cached track immediately before auth settles, then syncs phone track and caches it', async () => {
    authStatusMock = { state: 'checking' };
    localPlaybackMock = async () => ({
      accountId: '0:own',
      track: song,
      positionSec: 25,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });
    ytHistoryMock = async () => phoneSong;

    const spy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Harness, { tick: 1 })));
    });

    await vi.waitFor(() => {
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('video123456');
    });

    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Harness, { tick: 2 })));
    });

    await vi.waitFor(() => {
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('phoneSong99');
    });
    expect(usePlayer.getState().status).toBe('paused');
    expect(savedSnapshots.length).toBeGreaterThan(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('pre-fetches local last-played device track even when signed out or before extension settles', async () => {
    authStatusMock = { state: 'ready', auth: { signedIn: false, active: null } };
    localPlaybackMock = async () => ({
      accountId: 'anonymous',
      track: song,
      positionSec: 42,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });
    const spy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });

    await vi.waitFor(() => {
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('video123456');
    });
    expect(spy).toHaveBeenCalled();

    spy.mockClear();
    await act(async () => {
      queryClient.setQueryData(extensionQueryKey, {
        info: { version: '1.0.0', capabilities: ['yt'] },
        transport: 'direct',
      });
    });
    expect(spy).toHaveBeenCalledTimes(1);
    queryClient.removeQueries({ queryKey: extensionQueryKey });
    spy.mockRestore();
  });

  it('survives StrictMode and parent re-renders while syncing phone playback from YouTube', async () => {
    let resolveYt!: (value: Track) => void;
    ytHistoryMock = () =>
      new Promise((resolve) => {
        resolveYt = resolve;
      });

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Harness, { tick: 1 })));
    });

    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Harness, { tick: 2 })));
    });

    await act(async () => {
      resolveYt(phoneSong);
    });

    await vi.waitFor(() => {
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('phoneSong99');
    });
    expect(usePlayer.getState().status).toBe('paused');
  });

  it('retries initial YouTube account sync on focus if startup history fetch failed', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(10_000);
      ytHistoryMock = async () => {
        throw new Error('temporary network error');
      };

      const spy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();
      await act(async () => {
        root.render(createElement(Harness, { tick: 1 }));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(usePlayer.getState().nowPlaying).toBeNull();

      ytHistoryMock = async () => phoneSong;
      nowSpy.mockReturnValue(20_000);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });

      await vi.waitFor(() => {
        expect(usePlayer.getState().nowPlaying?.videoId).toBe('phoneSong99');
      });
      spy.mockRestore();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('syncs taskbar thumbnail button states and routes taskbar actions to player controls', async () => {
    authStatusMock = { state: 'checking' };
    thumbarUpdates.length = 0;

    const shuffleSpy = vi.spyOn(usePlayer.getState(), 'toggleShuffle').mockImplementation(() => {});
    const prevSpy = vi.spyOn(usePlayer.getState(), 'previous').mockImplementation(() => {});
    const toggleSpy = vi.spyOn(usePlayer.getState(), 'togglePlay').mockImplementation(() => {});
    const nextSpy = vi.spyOn(usePlayer.getState(), 'next').mockImplementation(() => {});
    const repeatSpy = vi.spyOn(usePlayer.getState(), 'cycleRepeat').mockImplementation(() => {});

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });

    expect(thumbarUpdates.at(-1)).toEqual({
      hasTrack: false,
      playing: false,
      hasNext: false,
      shuffle: false,
      repeat: 'off',
    });

    await act(async () => {
      usePlayer.setState({
        nowPlaying: {
          videoId: 'v1',
          title: 'Track 1',
          artist: 'Artist',
          artworkUrl: null,
          durationSec: 180,
          streamInfo: null,
          stream: null,
        },
        status: 'playing',
        shuffle: true,
        repeat: 'all',
        queue: [
          { entryId: '1', track: song, tier: 'context', source: { title: 'Test', type: 'other' } },
          { entryId: '2', track: phoneSong, tier: 'context', source: { title: 'Test', type: 'other' } },
        ],
        index: 0,
      });
    });

    expect(thumbarUpdates.at(-1)).toEqual({
      hasTrack: true,
      playing: true,
      hasNext: true,
      shuffle: true,
      repeat: 'all',
    });

    for (const listener of thumbarActionListeners) {
      listener('toggleShuffle');
      listener('previous');
      listener('togglePlay');
      listener('next');
      listener('cycleRepeat');
    }
    expect(shuffleSpy).toHaveBeenCalledTimes(1);
    expect(prevSpy).toHaveBeenCalledTimes(1);
    expect(toggleSpy).toHaveBeenCalledTimes(1);
    expect(nextSpy).toHaveBeenCalledTimes(1);
    expect(repeatSpy).toHaveBeenCalledTimes(1);

    shuffleSpy.mockRestore();
    prevSpy.mockRestore();
    toggleSpy.mockRestore();
    nextSpy.mockRestore();
    repeatSpy.mockRestore();
  });

  it('syncs system tray playback state and routes tray menu actions to player controls', async () => {
    authStatusMock = { state: 'checking' };
    trayUpdates.length = 0;

    const setRepeatSpy = vi.spyOn(usePlayer.getState(), 'setRepeat').mockImplementation(() => {});
    const muteSpy = vi.spyOn(usePlayer.getState(), 'toggleMute').mockImplementation(() => {});

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });

    await act(async () => {
      usePlayer.setState({
        nowPlaying: {
          videoId: 'v1',
          title: 'Track 1',
          artist: 'Artist 1',
          artworkUrl: null,
          durationSec: 180,
          streamInfo: null,
          stream: null,
        },
        status: 'playing',
        shuffle: true,
        repeat: 'one',
        muted: true,
        queue: [{ entryId: '1', track: song, tier: 'context', source: { title: 'Test', type: 'other' } }],
        index: 0,
      });
    });

    expect(trayUpdates.at(-1)).toEqual({
      hasTrack: true,
      playing: true,
      hasNext: true,
      shuffle: true,
      repeat: 'one',
      muted: true,
      canRate: false,
      canRadio: true,
      radioActive: false,
      liked: false,
      title: 'Track 1',
      artist: 'Artist 1',
      artworkUrl: null,
    });

    for (const listener of trayActionListeners) {
      listener('repeatAll');
      listener('toggleMute');
    }
    expect(setRepeatSpy).toHaveBeenCalledWith('all');
    expect(muteSpy).toHaveBeenCalledTimes(1);

    setRepeatSpy.mockRestore();
    muteSpy.mockRestore();
  });

  it('likes tracks and adds to playlists directly from tray actions and RPCs when signed in', async () => {
    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    likeStatusMock = 'INDIFFERENT';
    setTrackLikedSpy.mockClear();
    fetchPlaylistOptionsSpy.mockClear();
    addToPlaylistSpy.mockClear();
    trayRpcResults.length = 0;

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });

    await act(async () => {
      usePlayer.setState({
        nowPlaying: {
          videoId: 'v-like-1',
          title: 'Track Like',
          artist: 'Artist Like',
          artworkUrl: null,
          durationSec: 180,
          streamInfo: null,
          stream: null,
        },
        status: 'playing',
      });
    });

    await act(async () => {
      for (const listener of trayActionListeners) listener('toggleLike');
    });

    expect(setTrackLikedSpy).toHaveBeenCalledWith('v-like-1', true);
    expect(trayUpdates.at(-1)).toMatchObject({ canRate: true, liked: true });

    await act(async () => {
      for (const listener of trayRpcListeners) {
        await listener({ id: 10, type: 'getPlaylists' });
        await listener({ id: 11, type: 'addToPlaylist', playlistId: 'PL1' });
      }
    });

    expect(fetchPlaylistOptionsSpy).toHaveBeenCalledWith('v-like-1');
    expect(addToPlaylistSpy).toHaveBeenCalledWith('PL1', 'v-like-1');
    expect(trayRpcResults).toContainEqual({
      id: 10,
      ok: true,
      playlists: [{ playlistId: 'PL1', title: 'Favorites' }],
    });
    expect(trayRpcResults).toContainEqual({ id: 11, ok: true });
  });

  it('opens artist page, album page, or fullscreen fallback from tray header clicks', async () => {
    navigateSpy.mockClear();
    trackLinksMock = null;
    useUi.setState({ fullScreen: false, fullScreenPhase: 'closed' });

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });

    await act(async () => {
      usePlayer.setState({
        queue: [
          {
            entryId: 'e1',
            track: {
              ...song,
              videoId: 'v-album-1',
              artists: [{ name: 'Radiohead', id: 'UC_RADIOHEAD' }],
              album: { name: 'OK Computer', id: 'MPREb_OKC' },
            },
            tier: 'context',
            source: null,
          },
        ],
        index: 0,
        nowPlaying: {
          videoId: 'v-album-1',
          title: 'Let Down',
          artist: 'Radiohead',
          artworkUrl: null,
          durationSec: 299,
          streamInfo: null,
          stream: null,
        },
        status: 'playing',
      });
    });

    useUi.getState().setFullScreen(true);
    await act(async () => {
      for (const listener of trayActionListeners) listener('openArtist');
    });
    await vi.waitFor(() => {
      expect(navigateSpy).toHaveBeenCalledWith('/artist/UC_RADIOHEAD');
    });
    expect(useUi.getState().fullScreenPhase).toBe('closing');

    navigateSpy.mockClear();
    useUi.setState({ fullScreen: true, fullScreenPhase: 'open' });
    await act(async () => {
      for (const listener of trayActionListeners) listener('openSong');
    });
    await vi.waitFor(() => {
      expect(navigateSpy).toHaveBeenCalledWith('/album/MPREb_OKC');
    });
    expect(useUi.getState().fullScreenPhase).toBe('closing');

    navigateSpy.mockClear();
    useUi.setState({ fullScreen: false, fullScreenPhase: 'closed' });
    await act(async () => {
      usePlayer.setState({
        queue: [
          {
            entryId: 'e2',
            track: {
              ...song,
              videoId: 'v-single-1',
              artists: [{ name: 'Solo Artist', id: 'UC_SOLO' }],
              album: null,
            },
            tier: 'context',
            source: null,
          },
        ],
        index: 0,
        nowPlaying: {
          videoId: 'v-single-1',
          title: 'Live Clip',
          artist: 'Solo Artist',
          artworkUrl: null,
          durationSec: 180,
          streamInfo: null,
          stream: null,
        },
      });
    });

    await act(async () => {
      for (const listener of trayActionListeners) listener('openSong');
    });
    await vi.waitFor(() => {
      expect(useUi.getState().fullScreen).toBe(true);
    });
    expect(navigateSpy).not.toHaveBeenCalled();

    const normalTail = {
      entryId: 'e-tail',
      track: { ...song, videoId: 'v-tail-2', title: 'Next Album Song' },
      tier: 'context' as const,
      source: { title: 'Original Album', type: 'album' as const, id: 'MPREb_ORIG' },
    };
    await act(async () => {
      usePlayer.setState({
        queue: [
          {
            entryId: 'e2',
            track: {
              ...song,
              videoId: 'v-single-1',
              artists: [{ name: 'Solo Artist', id: 'UC_SOLO' }],
              album: null,
            },
            tier: 'context',
            source: { title: 'Original Album', type: 'album', id: 'MPREb_ORIG' },
          },
          normalTail,
        ],
        index: 0,
        radioActive: false,
        nowPlaying: {
          videoId: 'v-single-1',
          title: 'Live Clip',
          artist: 'Solo Artist',
          artworkUrl: null,
          durationSec: 180,
          streamInfo: null,
          stream: null,
        },
      });
    });

    const stopRadioSpy = vi.spyOn(usePlayer.getState(), 'stopRadio');
    const startRadioSpy = vi.spyOn(usePlayer.getState(), 'startRadio').mockImplementation(async (track) => {
      // Simulate real startRadio snapshot + replacement without network fetch.
      usePlayer.setState((s) => ({
        queue: [
          s.queue[s.index]!,
          {
            entryId: 'r1',
            track: { ...song, videoId: 'v-radio-1', title: 'Radio Track' },
            tier: 'context',
            source: { title: `${track.title} Radio`, type: 'radio', id: `RDAMVM${track.videoId}` },
          },
        ],
        index: 0,
        radioActive: true,
      }));
    });
    await act(async () => {
      for (const listener of trayActionListeners) listener('startRadio');
    });
    expect(startRadioSpy).toHaveBeenCalledWith(expect.objectContaining({ videoId: 'v-single-1' }));
    expect(trayUpdates.at(-1)).toMatchObject({ canRadio: true, radioActive: true });

    // Clicking again while active cancels radio and turns the glow off.
    await act(async () => {
      for (const listener of trayActionListeners) listener('startRadio');
    });
    expect(stopRadioSpy).toHaveBeenCalledTimes(1);
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(trayUpdates.at(-1)).toMatchObject({ canRadio: true, radioActive: false });
    startRadioSpy.mockRestore();
    stopRadioSpy.mockRestore();
  });

  it('restores the previous normal queue when stopRadio cancels an active radio', async () => {
    const first = { ...song, videoId: 'v-album-a', title: 'Track A' };
    const second = { ...song, videoId: 'v-album-b', title: 'Track B' };
    const origSource = { title: 'Normal Album', type: 'album' as const, id: 'MPREb_NORM' };
    usePlayer.setState({
      queue: [
        { entryId: 'orig-1', track: first, tier: 'context', source: origSource },
        { entryId: 'orig-2', track: second, tier: 'context', source: origSource },
      ],
      index: 0,
      radioActive: false,
      nowPlaying: {
        videoId: first.videoId,
        title: first.title,
        artist: 'Test Artist',
        artworkUrl: null,
        durationSec: 200,
        streamInfo: null,
        stream: null,
      },
    });

    await usePlayer.getState().startRadio(first);
    expect(usePlayer.getState().radioActive).toBe(true);
    expect(usePlayer.getState().queue.map((e) => e.track.videoId)).toEqual(['v-album-a', 'v-radio-99']);

    usePlayer.getState().stopRadio();
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(usePlayer.getState().queue.map((e) => e.track.videoId)).toEqual(['v-album-a', 'v-album-b']);
    expect(usePlayer.getState().index).toBe(0);
  });

  it('skips YouTube account sync while keeping local restore when Sync Song is off, then syncs when enabled', async () => {
    usePlayer.getState().setSyncSong(false);
    localPlaybackMock = async () => ({
      accountId: '0:own',
      track: song,
      positionSec: 33,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });
    const ytSpy = vi.fn(async () => phoneSong);
    ytHistoryMock = ytSpy;
    const prefetchSpy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });

    await vi.waitFor(() => {
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('video123456');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ytSpy).not.toHaveBeenCalled();
    expect(prefetchSpy).toHaveBeenCalled();

    await act(async () => {
      usePlayer.getState().setSyncSong(true);
    });

    await vi.waitFor(() => {
      expect(ytSpy).toHaveBeenCalledTimes(1);
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('phoneSong99');
    });
    prefetchSpy.mockRestore();
  });

  it('keeps local music-only alias tracks and recent session tracks in chooseSignedInResume', () => {
    const audioTrack: Track = { ...song, videoId: 'bAudioId', title: 'Song B (Audio)' };
    const videoAliasChoice = chooseSignedInResume(
      { ...song, videoId: 'bVideoId', title: 'Song B (Video)' },
      {
        accountId: '0:own',
        track: audioTrack,
        aliasVideoIds: ['bVideoId'],
        positionSec: 63,
        durationSec: 200,
        source: null,
        lastYtVideoId: 'olderId',
        savedAt: 1000,
      },
      '0:own',
    );
    expect(videoAliasChoice?.track.videoId).toBe('bAudioId');
    expect(videoAliasChoice?.positionSec).toBe(63);

    const delayedHistoryChoice = chooseSignedInResume(
      { ...song, videoId: 'prevSessionTrack', title: 'Previous Session Track' },
      {
        accountId: '0:own',
        track: { ...song, videoId: 'currentLocalTrack', title: 'Current Local Track' },
        recentVideoIds: ['prevSessionTrack'],
        positionSec: 18,
        durationSec: 200,
        source: null,
        lastYtVideoId: 'evenOlder',
        savedAt: 2000,
      },
      '0:own',
    );
    expect(delayedHistoryChoice?.track.videoId).toBe('currentLocalTrack');
    expect(delayedHistoryChoice?.positionSec).toBe(18);
  });

  it('keeps the newly played song across close and reopen when started before auth and YT sync settle', async () => {
    authStatusMock = { state: 'checking' };
    localPlaybackMock = async () => ({
      accountId: '0:own',
      track: { ...song, videoId: 'oldSaved1' },
      positionSec: 12,
      durationSec: 200,
      source: null,
      lastYtVideoId: 'oldYt0',
      savedAt: 1000,
    });
    let resolveYt!: (value: Track) => void;
    ytHistoryMock = () =>
      new Promise((resolve) => {
        resolveYt = resolve;
      });
    const spy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await vi.waitFor(() => {
      expect(usePlayer.getState().nowPlaying?.videoId).toBe('oldSaved1');
    });

    // User immediately plays a local/addon/new song while auth is still checking.
    const nextTrack: Track = { ...song, videoId: 'src:local:newSong', title: 'New Song' };
    await act(async () => {
      usePlayer.setState({
        queue: [{ entryId: 'e-new', track: nextTrack, tier: 'context', source: null }],
        index: 0,
        nowPlaying: {
          videoId: nextTrack.videoId,
          title: nextTrack.title,
          artist: 'Test Artist',
          artworkUrl: null,
          durationSec: 200,
          streamInfo: null,
          stream: null,
          aliasVideoIds: ['newYtAlias'],
        },
        status: 'playing',
      });
    });

    const whileChecking = savedSnapshots.at(-1) as Parameters<typeof chooseSignedInResume>[1];
    expect(whileChecking?.accountId).not.toBe('anonymous');
    expect(whileChecking?.lastYtVideoId).toBe('oldYt0');

    // Auth settles to the signed-in account and YouTube still reports an older song while desktop plays nextTrack.
    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    await act(async () => {
      root.render(createElement(Harness, { tick: 2 }));
    });
    await act(async () => {
      resolveYt({ ...song, videoId: 'olderYtFromEarlier' });
    });

    await vi.waitFor(() => {
      expect(savedSnapshots.at(-1)).toMatchObject({
        accountId: '0:own',
        lastYtVideoId: 'olderYtFromEarlier',
      });
    });
    const persistedOnClose = savedSnapshots.at(-1) as NonNullable<Parameters<typeof chooseSignedInResume>[1]>;
    expect(persistedOnClose.track.videoId).toBe('src:local:newSong');
    expect(persistedOnClose.aliasVideoIds).toEqual(['newYtAlias']);

    // Simulate app reopen reading the persisted snapshot.
    const reopenedChoice = chooseSignedInResume(
      { ...song, videoId: 'olderYtFromEarlier' },
      persistedOnClose,
      '0:own',
    );
    expect(reopenedChoice?.track.videoId).toBe('src:local:newSong');
    spy.mockRestore();
  });

  it.each([
    ['ko', '이 곡으로 라디오를 시작하지 못했어요'],
    ['en', 'Couldn’t start a radio for this song'],
  ] as const)('says in the app’s language that the tray’s radio found nothing (%s)', async (locale, message) => {
    setLocale(locale);
    radioFails = true;
    const nowPlaying = { videoId: song.videoId, title: song.title, artist: 'Test Artist', artworkUrl: null, durationSec: 200, streamInfo: null, stream: null };
    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
      usePlayer.setState({ queue: [{ entryId: 'e', track: song, tier: 'context', source: null }], index: 0, nowPlaying, status: 'playing', radioActive: false });
    });
    await act(async () => {
      for (const listener of trayActionListeners) listener('startRadio');
    });
    await vi.waitFor(() => expect(useToast.getState().current?.message).toBe(message));
    radioFails = false;
    setLocale('ko');
  });

  it('ignores extension query observer churn while still prefetching when the extension settles or recovers', async () => {
    const { QueryObserver } = await import('@tanstack/react-query');
    const ytReady = { info: { version: '1.0', capabilities: ['yt'] } };

    // Order 1: restore settles before extension ping
    authStatusMock = { state: 'ready', auth: { signedIn: false, active: null } };
    localPlaybackMock = async () => ({
      accountId: null,
      track: song,
      positionSec: 15,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });
    queryClient.removeQueries({ queryKey: extensionQueryKey });
    const spy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.videoId).toBe(song.videoId));
    const afterRestoreCalls = spy.mock.calls.length;

    // Extension ping settles -> triggers one prefetch
    await act(async () => {
      queryClient.setQueryData(extensionQueryKey, ytReady);
    });
    expect(spy.mock.calls.length).toBe(afterRestoreCalls + 1);

    // Simulating route mounts/unmounts adding & removing observers on extensionQueryKey must NOT re-trigger prefetch
    for (let i = 0; i < 4; i++) {
      const obs = new QueryObserver(queryClient, { queryKey: extensionQueryKey, enabled: false });
      const unsub = obs.subscribe(() => {});
      unsub();
    }
    // Redundant re-ping while already ready must also NOT re-trigger prefetch
    await act(async () => {
      queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });
    });
    expect(spy.mock.calls.length).toBe(afterRestoreCalls + 1);

    // Extension disappears then becomes ready later -> triggers prefetch again
    await act(async () => {
      queryClient.setQueryData(extensionQueryKey, null);
    });
    expect(spy.mock.calls.length).toBe(afterRestoreCalls + 1);
    await act(async () => {
      queryClient.setQueryData(extensionQueryKey, ytReady);
    });
    expect(spy.mock.calls.length).toBe(afterRestoreCalls + 2);
    spy.mockRestore();
  });

  it('prefetches once when extension ping settles before restore and ignores later observer churn', async () => {
    const { QueryObserver } = await import('@tanstack/react-query');
    const ytReady = { info: { version: '1.0', capabilities: ['yt'] } };

    // Order 2: extension ping already settled before mount/restore
    queryClient.setQueryData(extensionQueryKey, ytReady);
    authStatusMock = { state: 'ready', auth: { signedIn: false, active: null } };
    let resolveLocal!: (v: unknown) => void;
    localPlaybackMock = () => new Promise((r) => { resolveLocal = r; });
    const spy = vi.spyOn(playerModule, 'prefetchRestoredTrack').mockResolvedValue();

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await act(async () => {
      resolveLocal({
        accountId: null,
        track: song,
        positionSec: 12,
        durationSec: 200,
        source: null,
        savedAt: 1000,
      });
    });
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.videoId).toBe(song.videoId));
    const callsAfterRestore = spy.mock.calls.length;
    expect(callsAfterRestore).toBeGreaterThanOrEqual(1);

    // Observer add/remove must not re-trigger prefetch
    const obs = new QueryObserver(queryClient, { queryKey: extensionQueryKey, enabled: false });
    const unsub = obs.subscribe(() => {});
    unsub();
    expect(spy.mock.calls.length).toBe(callsAfterRestore);
    spy.mockRestore();
  });

  it('A: tray radio stays off after restarting from a playing-track radio and one press starts radio again', async () => {
    authStatusMock = { state: 'ready', auth: { signedIn: false, active: null } };
    localPlaybackMock = async () => null;
    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    const playlistSource = { title: 'My Playlist', type: 'playlist' as const, id: 'PL_ORIG' };
    await act(async () => {
      usePlayer.setState({
        queue: [{ entryId: 'e-pl-1', track: song, tier: 'context', source: playlistSource }],
        index: 0,
        status: 'playing',
        radioActive: false,
        nowPlaying: {
          videoId: song.videoId,
          title: song.title,
          artist: 'Test Artist',
          artworkUrl: null,
          durationSec: 200,
          streamInfo: null,
          stream: null,
        },
      });
    });

    // Start radio from the playing playlist song -> tray lights up.
    await act(async () => {
      await usePlayer.getState().startRadio(song);
    });
    expect(usePlayer.getState().radioActive).toBe(true);
    expect(trayUpdates.at(-1)).toMatchObject({ canRadio: true, radioActive: true });

    // Pause so the snapshot with the radio source is persisted, then simulate a full restart.
    await act(async () => {
      usePlayer.setState({ status: 'paused' });
    });
    const persistedSnap = savedSnapshots.at(-1) as { source: { type: string } };
    expect(persistedSnap.source?.type).toBe('radio');

    act(() => root.unmount());
    container.remove();
    trayUpdates.length = 0;
    usePlayer.setState({ queue: [], index: -1, nowPlaying: null, status: 'idle', radioActive: false });
    localPlaybackMock = async () => persistedSnap;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.videoId).toBe(song.videoId));

    // After restart, radioActive is false even though the saved source has type 'radio'.
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(usePlayer.getState().queue[0]?.source?.type).toBe('radio');
    expect(trayUpdates.at(-1)).toMatchObject({ canRadio: true, radioActive: false });

    // First tray press starts radio and lights the tray; second press stops it.
    const calls: Array<'start' | 'stop'> = [];
    const { startRadio: origStartRadio, stopRadio: origStopRadio } = usePlayer.getState();
    usePlayer.setState({
      startRadio: (t) => {
        calls.push('start');
        return origStartRadio(t);
      },
      stopRadio: () => {
        calls.push('stop');
        origStopRadio();
      },
    });
    try {
      await act(async () => {
        for (const listener of trayActionListeners) listener('startRadio');
      });
      await vi.waitFor(() => expect(usePlayer.getState().radioActive).toBe(true));
      expect(calls).toEqual(['start']);
      expect(trayUpdates.at(-1)).toMatchObject({ canRadio: true, radioActive: true });

      await act(async () => {
        for (const listener of trayActionListeners) listener('startRadio');
      });
      expect(calls).toEqual(['start', 'stop']);
      expect(usePlayer.getState().radioActive).toBe(false);
      expect(trayUpdates.at(-1)).toMatchObject({ canRadio: true, radioActive: false });
    } finally {
      usePlayer.setState({ startRadio: origStartRadio, stopRadio: origStopRadio });
    }
  });

  it('B: clears an anonymous UnplayableError prefetch verdict on first signed-in auth resolution and retries', async () => {
    engineLoads.length = 0;
    playerModule.clearUnplayablePrefetch();
    const ageTrack: Track = { ...song, videoId: 'ageGateB001', title: 'Age Gated B' };
    authStatusMock = { state: 'checking' };
    queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });
    localPlaybackMock = async () => ({
      accountId: '0:own',
      track: ageTrack,
      positionSec: 15,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });
    ytHistoryMock = async () => ageTrack;

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(1));
    expect(engineLoads[0]!.signed).toBe(false);

    const err = Object.assign(new Error('Sign in to confirm your age'), { name: 'UnplayableError' });
    await act(async () => {
      engineLoads[0]!.fail(err);
      await Promise.resolve();
    });

    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    await act(async () => {
      root.render(createElement(Harness, { tick: 2 }));
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(2));
    expect(engineLoads[1]!.signed).toBe(true);
    await act(async () => {
      engineLoads[1]!.ok();
      await Promise.resolve();
    });
  });

  it('D: ignores an in-flight anonymous UnplayableError when sign-in settles before history answers', async () => {
    engineLoads.length = 0;
    playerModule.clearUnplayablePrefetch();
    const ageTrack: Track = { ...song, videoId: 'ageGateD001', title: 'Age Gated D' };
    authStatusMock = { state: 'ready', auth: { signedIn: false, active: null } };
    queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });
    localPlaybackMock = async () => ({
      accountId: '0:own',
      track: ageTrack,
      positionSec: 15,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });
    let resolveHistory!: (t: Track | null) => void;
    ytHistoryMock = () =>
      new Promise((resolve) => {
        resolveHistory = resolve;
      });

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(1));

    // Sign-in settles while the anonymous prefetch is still in flight.
    authStatusMock = { state: 'ready', auth: { signedIn: true, active: { id: '0:own' } } };
    await act(async () => {
      root.render(createElement(Harness, { tick: 2 }));
    });

    // The older anonymous attempt fails with UnplayableError before history resolves.
    const err = Object.assign(new Error('Sign in to confirm your age'), { name: 'UnplayableError' });
    await act(async () => {
      engineLoads[0]!.fail(err);
      await Promise.resolve();
    });

    // Once history resolves, the new signed-in session must still retry the prefetch.
    await act(async () => {
      resolveHistory(ageTrack);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(2));
    expect(engineLoads[1]!.signed).toBe(true);
    await act(async () => {
      engineLoads[1]!.ok();
      await Promise.resolve();
    });
  });

  it('E: retries a startup network failure via the real online event without reloading prefetched, in-flight, unplayable, or post-interaction tracks', async () => {
    engineLoads.length = 0;
    playerModule.clearUnplayablePrefetch();
    const flakyTrack: Track = { ...song, videoId: 'netFailE001', title: 'Network Flaky E' };
    authStatusMock = { state: 'ready', auth: { signedIn: false, active: null } };
    queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });
    localPlaybackMock = async () => ({
      accountId: null,
      track: flakyTrack,
      positionSec: 15,
      durationSec: 200,
      source: null,
      savedAt: 1000,
    });

    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(1));

    // Online event while the initial prefetch is still in flight must NOT trigger a second load.
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(engineLoads.length).toBe(1);

    // Transient network failure at startup.
    await act(async () => {
      engineLoads[0]!.fail(new Error('network offline'));
      await Promise.resolve();
    });

    // Real browser online event retries automatically while the user has not interacted.
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(2));

    // Succeeding marks the song prefetched -> further online events must NOT reload it.
    await act(async () => {
      engineLoads[1]!.ok();
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(engineLoads.length).toBe(2);

    // A track remembered as UnplayableError must NOT be reloaded on online.
    const badTrack: Track = { ...song, videoId: 'unplayE002', title: 'Unplayable E' };
    await act(async () => {
      playerModule.restoreLastPlayback({ track: badTrack, positionSec: 10, source: null, replace: true });
      void playerModule.prefetchRestoredTrack();
    });
    await vi.waitFor(() => expect(engineLoads.length).toBe(3));
    await act(async () => {
      engineLoads[2]!.fail(Object.assign(new Error('unavailable'), { name: 'UnplayableError' }));
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(engineLoads.length).toBe(3);

    // After user interacts (e.g. plays/pauses), online must NOT trigger restored-track prefetch.
    const postInteractTrack: Track = { ...song, videoId: 'afterInteractE003', title: 'After Interact' };
    await act(async () => {
      usePlayer.setState({ status: 'playing' });
      await Promise.resolve();
      playerModule.restoreLastPlayback({ track: postInteractTrack, positionSec: 5, source: null, replace: true });
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(engineLoads.length).toBe(3);

    // Cleanup removes the online listener (unmount + online triggers nothing).
    const postUnmountTrack: Track = { ...song, videoId: 'afterUnmountE004', title: 'After Unmount' };
    act(() => root.unmount());
    await act(async () => {
      playerModule.restoreLastPlayback({ track: postUnmountTrack, positionSec: 5, source: null, replace: true });
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(engineLoads.length).toBe(3);
  });
});
