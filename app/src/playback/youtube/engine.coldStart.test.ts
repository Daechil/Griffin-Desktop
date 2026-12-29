// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '@/testing/deferred';

const addonStreamForMock = vi.fn();
const ensureAddonsLoadedMock = vi.fn(async () => {});
const activeAddonsMock = vi.fn(() => [{ id: 'cfg-1', label: 'TestAddon' }]);
const resolvePlayerMock = vi.fn();
const getInnertubeMock = vi.fn(async () => ({ dummy: 'yt' }));
const getSignedInnertubeMock = vi.fn(async () => ({ dummy: 'signed-yt' }));
const botguardInitMock = vi.fn(async () => {});
const sameRecordingMock = vi.fn(() => true);
const worthSwappingMock = vi.fn(() => true);

const refuseUpgradesMock = vi.fn();

let directSourceStreamFlag = true;
let playFromAddonsFlag = true;
let exclusiveAudioRequestedFlag = false;
let eligibleExclusiveFlag = false;
/** The settings take a moment to be read. */
let settingsRead: Promise<unknown> = Promise.resolve();
const startExclusiveForAddonMock = vi.fn();

vi.mock('@/config', () => ({
  config: {
    desktop: true,
    chromiumExtensionId: 'ext',
    extensionChromeUrl: '',
    extensionFirefoxUrl: '',
    extensionManifestUrl: '',
    androidAppUrl: '',
    partyServerUrl: '',
  },
}));

vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    Player: Object.assign(
      class FakeShakaPlayer {
        attach = vi.fn(async () => {});
        configure = vi.fn();
        getNetworkingEngine = () => ({ registerRequestFilter: vi.fn() });
        addEventListener = vi.fn();
        getMediaElement = () => ({});
        unload = vi.fn(async () => {});
        load = vi.fn(async () => {});
        getVariantTracks = () => [];
        seekRange = () => ({ start: 0, end: 200 });
      },
      { isBrowserSupported: () => true },
    ),
    polyfill: { installAll: vi.fn() },
    net: {
      NetworkingEngine: {
        PluginPriority: { FALLBACK: 1, PREFERRED: 2, APPLICATION: 3 },
        registerScheme: vi.fn(),
        unregisterScheme: vi.fn(),
      },
      HttpFetchPlugin: { parse: vi.fn() },
    },
    util: {
      Error: Object.assign(class FakeShakaError {}, {
        Severity: { RECOVERABLE: 1, CRITICAL: 2 },
        Category: { NETWORK: 1 },
        Code: { BAD_HTTP_STATUS: 1001, HTTP_ERROR: 1002 },
      }),
    },
  },
}));

vi.mock('@/addons/resolve', () => ({
  addonStreamFor: (...args: unknown[]) => addonStreamForMock(...args),
  clearAddonLookups: vi.fn(),
  isAddonKey: (key: string) => key.startsWith('src:'),
  streamForKey: vi.fn(),
}));

vi.mock('@/addons/store', () => ({
  activeAddons: () => activeAddonsMock(),
  ensureAddonsLoaded: () => ensureAddonsLoadedMock(),
  lengthSlackSec: () => 5,
  useAddons: {
    getState: () => ({
      directSourceStream: directSourceStreamFlag,
      playFromAddons: playFromAddonsFlag,
    }),
  },
}));

vi.mock('@/addons/upgrade', () => ({
  allowUpgrades: vi.fn(),
  beginUpgrade: vi.fn(),
  endUpgrade: vi.fn(),
  isUpgradeAllowedForArtist: () => true,
  isPinned: () => false,
  noteNothingBetter: vi.fn(),
  pin: vi.fn(),
  refuseUpgrades: (...args: unknown[]) => refuseUpgradesMock(...args),
  sameRecording: (...args: unknown[]) => (sameRecordingMock as (...a: unknown[]) => boolean)(...args),
  targetDuration: (metaDur: number | null, playingDur: number | null) => metaDur ?? playingDur,
  unpin: vi.fn(),
  upgradesRefused: () => false,
  useUpgrades: { getState: () => ({ upgrading: [] }) },
  worthSwapping: (...args: unknown[]) => (worthSwappingMock as (...a: unknown[]) => boolean)(...args),
}));

vi.mock('@/playback/exclusiveTransport', () => ({
  clearExclusiveFallbackReason: vi.fn(),
  isEligibleAddonStreamForExclusive: () => eligibleExclusiveFlag,
  isExclusiveAudioRequested: async () => {
    await settingsRead;
    return exclusiveAudioRequestedFlag;
  },
  openExclusivePreparedPayload: vi.fn(),
  prepareExclusiveAddonPayload: vi.fn(),
  releaseExclusiveSession: vi.fn(),
  setActiveExclusivePlayhead: vi.fn(),
  startExclusiveForAddon: (...args: unknown[]) => startExclusiveForAddonMock(...args),
}));

vi.mock('./innertube', () => ({
  getInnertube: () => getInnertubeMock(),
  getSignedInnertube: () => getSignedInnertubeMock(),
  renewAnonymousSession: async () => null,
}));

vi.mock('./botguard', () => ({
  botguard: { init: () => botguardInitMock() },
}));

vi.mock('./premium', () => ({
  premiumRouteActive: () => false,
}));

vi.mock('./resolver', async () => {
  const actual = await vi.importActual<typeof import('./resolver')>('./resolver');
  return {
    ...actual,
    resolvePlayer: (...args: unknown[]) => resolvePlayerMock(...args),
  };
});

import { resetColdStartForTests, warmYouTubePlayback, YouTubeEngine, type LoadedTrack } from './engine';

function makeAudio() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    currentTime: 0,
    paused: false,
    muted: false,
    duration: 200,
    readyState: 4,
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: (ev: string, fn: () => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
    },
    dispatchEvent: vi.fn(),
  } as unknown as HTMLAudioElement;
}

const sampleStream = {
  url: 'https://cdn.example.com/fresh.flac',
  transport: null,
  format: { codec: 'flac', container: 'flac', kbps: 1411, sampleRateHz: 44100, bitDepth: 16, lossless: true, isDolbyAtmos: false },
  durationSec: 200,
  configId: 'cfg-1',
  sourceName: 'TestAddon',
  trackId: 't-1',
  belowRequest: false,
};

const sampleLoaded = (client: string, mode: 'direct' | 'addon' = 'direct'): LoadedTrack => ({
  videoId: 'vid-cold',
  title: 'Cold Start Song',
  author: 'Artist',
  durationSec: 200,
  thumbnails: [],
  client,
  addon: mode === 'addon' ? { configId: 'cfg-1', name: 'TestAddon', trackId: 't-1' } : null,
  format: mode === 'addon' ? 'FLAC' : '251 opus',
  stream: {
    codec: mode === 'addon' ? 'FLAC' : 'Opus',
    itag: mode === 'addon' ? null : '251',
    bitrateKbps: mode === 'addon' ? 1411 : 140,
    sampleRateHz: mode === 'addon' ? 44100 : 48000,
    channels: 2,
    bitDepth: mode === 'addon' ? 16 : null,
    mode,
  },
  loudnessDb: null,
});

const meta = {
  title: 'Cold Start Song',
  artist: 'Artist',
  album: 'Album',
  durationSec: 200,
  artworkUrl: null,
};

describe('YouTubeEngine cold-start fast playback + background addon fusion', () => {
  beforeEach(() => {
    resetColdStartForTests();
    directSourceStreamFlag = true;
    playFromAddonsFlag = true;
    exclusiveAudioRequestedFlag = false;
    eligibleExclusiveFlag = false;
    refuseUpgradesMock.mockClear();
    startExclusiveForAddonMock.mockClear();
    addonStreamForMock.mockReset();
    ensureAddonsLoadedMock.mockClear();
    activeAddonsMock.mockReturnValue([{ id: 'cfg-1', label: 'TestAddon' }]);
    resolvePlayerMock.mockReset();
    resolvePlayerMock.mockResolvedValue({ client: 'VISIONOS', signed: false });
    getInnertubeMock.mockClear();
    getSignedInnertubeMock.mockClear();
    botguardInitMock.mockClear();
    sameRecordingMock.mockReset();
    sameRecordingMock.mockReturnValue(true);
    worthSwappingMock.mockReset();
    worthSwappingMock.mockReturnValue(true);
  });

  it('starts YouTube fast on cold start even with Direct Source Stream enabled, then merges addon seamlessly', async () => {
    let resolveAddon!: (value: typeof sampleStream | null) => void;
    addonStreamForMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAddon = resolve;
        }),
    );

    const engine = new YouTubeEngine(makeAudio());
    const startStreamMock = vi.fn(async () => sampleLoaded('VISIONOS', 'direct'));
    const startAddonMock = vi.fn(async () => sampleLoaded('TestAddon', 'addon'));
    const mergeMock = vi.fn(async () => 'merged' as const);
    engine.onMergeSource = mergeMock;
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({ unload: vi.fn(async () => {}) })),
      startStream: startStreamMock,
      startAddonStream: startAddonMock,
    });

    // Must resolve right away via YouTube without waiting for slow addon resolution.
    const first = await engine.load('vid-cold', { autoplay: true, meta });
    expect(first.client).toBe('VISIONOS');
    expect(startStreamMock).toHaveBeenCalledTimes(1);
    expect(startAddonMock).not.toHaveBeenCalled();
    expect(addonStreamForMock).toHaveBeenCalledTimes(1);

    // Once background lookup resolves, secondLook fuses into the addon stream.
    resolveAddon(sampleStream);
    await vi.waitFor(() => {
      expect(mergeMock).toHaveBeenCalledWith('vid-cold', meta, sampleStream);
    });

    // Subsequent tracks honor Direct Source Stream upfront once warm.
    addonStreamForMock.mockResolvedValueOnce(sampleStream);
    const second = await engine.load('vid-warm', { autoplay: true, meta });
    expect(second.client).toBe('TestAddon');
    expect(startAddonMock).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched addon recordings resolved in the background without merging', async () => {
    let resolveAddon!: (value: typeof sampleStream | null) => void;
    addonStreamForMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAddon = resolve;
          }),
      )
      .mockResolvedValue(null);
    sameRecordingMock.mockReturnValue(false);

    const engine = new YouTubeEngine(makeAudio());
    const mergeMock = vi.fn(async () => 'merged' as const);
    engine.onMergeSource = mergeMock;
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({ unload: vi.fn(async () => {}) })),
      startStream: vi.fn(async () => sampleLoaded('VISIONOS', 'direct')),
    });

    await engine.load('vid-cold', { autoplay: true, meta });
    resolveAddon({ ...sampleStream, durationSec: 95 });
    await vi.waitFor(() => {
      expect(sameRecordingMock).toHaveBeenCalled();
    });
    expect(mergeMock).not.toHaveBeenCalled();
  });

  it('defers background fusion during cold-start prefetch until promotePrefetched fires', async () => {
    addonStreamForMock.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(sampleStream), 5)));

    const engine = new YouTubeEngine(makeAudio());
    const mergeMock = vi.fn(async () => 'merged' as const);
    engine.onMergeSource = mergeMock;
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({ unload: vi.fn(async () => {}) })),
      startStream: vi.fn(async () => sampleLoaded('VISIONOS', 'direct')),
    });

    const prefetched = await engine.load('vid-cold', { autoplay: false, prefetch: true, meta });
    expect(prefetched.client).toBe('VISIONOS');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mergeMock).not.toHaveBeenCalled();

    engine.promotePrefetched();
    await vi.waitFor(() => {
      expect(mergeMock).toHaveBeenCalledWith('vid-cold', meta, sampleStream);
    });
  });

  it('pre-fetches addon Hi-Res directly when preferAddonWaitMs is set even with Direct Source Stream off', async () => {
    directSourceStreamFlag = false;
    addonStreamForMock.mockResolvedValue(sampleStream);

    const engine = new YouTubeEngine(makeAudio());
    const startAddonMock = vi.fn(async () => sampleLoaded('TestAddon', 'addon'));
    const startStreamMock = vi.fn(async () => sampleLoaded('VISIONOS', 'direct'));
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({ unload: vi.fn(async () => {}) })),
      startAddonStream: startAddonMock,
      startStream: startStreamMock,
    });

    // Clear initial cold-start gate first.
    await engine.load('vid-cold', { autoplay: true, meta });
    startAddonMock.mockClear();
    startStreamMock.mockClear();

    const preloaded = await engine.load('vid-next', {
      autoplay: false,
      prefetch: true,
      preferAddonWaitMs: 5000,
      allowExclusive: false,
      meta,
    });
    expect(preloaded.client).toBe('TestAddon');
    expect(startAddonMock).toHaveBeenCalledWith(expect.anything(), 'vid-next', sampleStream, meta, 0, false, expect.any(Number));
    expect(startStreamMock).not.toHaveBeenCalled();
  });

  it.each([
    [0, 0],
    [2_000, 2_000],
    [undefined, 15_000],
  ])('waits for a copy no longer than AutoMix’s preload can, with Direct Source Stream on (%s)', async (preferAddonWaitMs, waited) => {
    resetColdStartForTests(false);
    addonStreamForMock.mockReturnValue(new Promise(() => {}));
    const { engine, startStream } = setUp();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      void engine.load('vid-next', { autoplay: false, prefetch: true, preferAddonWaitMs, allowExclusive: false, meta });
      if (waited) {
        await vi.advanceTimersByTimeAsync(waited - 1);
        expect(startStream).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(startStream).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps addon playback on shared <audio> when allowExclusive is false even if Bit-Perfect is enabled', async () => {
    directSourceStreamFlag = true;
    exclusiveAudioRequestedFlag = true;
    eligibleExclusiveFlag = true;
    addonStreamForMock.mockResolvedValue(sampleStream);

    const engine = new YouTubeEngine(makeAudio());
    const startStreamMock = vi.fn(async () => sampleLoaded('VISIONOS', 'direct'));
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({ unload: vi.fn(async () => {}), load: vi.fn(async () => {}), seekRange: () => ({ start: 0, end: 200 }), getVariantTracks: () => [] })),
      startStream: startStreamMock,
      firstAudio: vi.fn(async () => {}),
    });

    // Clear initial cold-start gate first.
    await engine.load('vid-cold', { autoplay: true, meta });
    startStreamMock.mockClear();
    startExclusiveForAddonMock.mockClear(); // GRIFFIN: a copy that is there at once may open the DAC for the first song

    const preloaded = await engine.load('vid-next', {
      autoplay: false,
      prefetch: true,
      preferAddonWaitMs: 5000,
      allowExclusive: false,
      meta,
    });
    expect(preloaded.client).toBe('TestAddon');
    expect(startExclusiveForAddonMock).not.toHaveBeenCalled();
    expect(startStreamMock).not.toHaveBeenCalled();

    exclusiveAudioRequestedFlag = false;
    eligibleExclusiveFlag = false;
  });

  it('defers seamless upgrade instead of hard-cutting or refusing when AutoMix has the deck', async () => {
    let resolveAddon!: (value: typeof sampleStream | null) => void;
    addonStreamForMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAddon = resolve;
          }),
      )
      .mockResolvedValue(sampleStream);

    const engine = new YouTubeEngine(makeAudio());
    const startAddonMock = vi.fn(async () => sampleLoaded('TestAddon', 'addon'));
    const mergeMock = vi.fn<() => Promise<'deferred' | 'merged'>>().mockResolvedValueOnce('deferred').mockResolvedValueOnce('merged');
    engine.onMergeSource = mergeMock;
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({ unload: vi.fn(async () => {}) })),
      startStream: vi.fn(async () => sampleLoaded('VISIONOS', 'direct')),
      startAddonStream: startAddonMock,
    });

    await engine.load('vid-cold', { autoplay: true, meta });
    resolveAddon(sampleStream);
    await vi.waitFor(() => {
      expect(mergeMock).toHaveBeenCalledTimes(1);
    });
    // Must not hard-cut via startAddonStream or refuse upgrades when deferred.
    expect(startAddonMock).not.toHaveBeenCalled();
    expect(refuseUpgradesMock).not.toHaveBeenCalled();

    // Once the mix finishes and promotes the deferred upgrade, it merges cleanly.
    engine.promotePrefetched();
    await vi.waitFor(() => {
      expect(mergeMock).toHaveBeenCalledTimes(2);
    });
  });

  it('warms InnerTube, BotGuard, and desktop addons in parallel', async () => {
    await warmYouTubePlayback();
    expect(getInnertubeMock).toHaveBeenCalledTimes(1);
    expect(botguardInitMock).toHaveBeenCalledTimes(1);
    expect(ensureAddonsLoadedMock).toHaveBeenCalledTimes(1);
  });

  // ---- GRIFFIN ----

  /** An engine whose two ways of playing are only noted. */
  function setUp() {
    const engine = new YouTubeEngine(makeAudio());
    const startStream = vi.fn(async () => sampleLoaded('VISIONOS', 'direct'));
    const startAddonStream = vi.fn(async () => sampleLoaded('TestAddon', 'addon'));
    const merge = vi.fn(async () => 'merged' as const);
    engine.onMergeSource = merge;
    Object.assign(engine as unknown as Record<string, unknown>, { ensurePlayer: async () => ({ unload: async () => {} }), startStream, startAddonStream });
    return { engine, startStream, startAddonStream, merge };
  }

  it('plays the lossless copy from the first note when it is there already', async () => {
    addonStreamForMock.mockResolvedValue(sampleStream);
    settingsRead = new Promise((resolve) => setTimeout(resolve, 5));
    const { engine, startStream } = setUp();
    expect((await engine.load('vid-cold', { meta })).client).toBe('TestAddon');
    expect(startStream).not.toHaveBeenCalled();
  });

  it('waits for the copy under AutoMix’s preload, though nothing was streamed before', async () => {
    directSourceStreamFlag = false;
    addonStreamForMock.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(sampleStream), 20)));
    const { engine } = setUp();
    expect((await engine.load('vid-next', { autoplay: false, prefetch: true, preferAddonWaitMs: 5000, allowExclusive: false, meta })).client).toBe('TestAddon');
  });

  it.each<[string, () => void]>([
    ['YouTube has nothing to play', () => resolvePlayerMock.mockRejectedValue(new Error('Video unavailable'))],
    ['YouTube cannot be reached', () => getInnertubeMock.mockRejectedValueOnce(new Error('network'))],
  ])('still plays the lossless copy that was not waited for when %s', async (_, fails) => {
    const lookup = deferred<typeof sampleStream | null>();
    addonStreamForMock.mockReturnValue(lookup.promise);
    fails();
    const { engine, merge } = setUp();
    const loaded = engine.load('vid-cold', { meta });
    setTimeout(() => lookup.resolve(sampleStream), 20);
    expect((await loaded).client).toBe('TestAddon');
    expect(engine.isLoading()).toBe(false);
    expect(merge).not.toHaveBeenCalled();
  });

  it('says what YouTube said when there is no copy either', async () => {
    addonStreamForMock.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(null), 20)));
    resolvePlayerMock.mockRejectedValue(new Error('Video unavailable'));
    await expect(setUp().engine.load('vid-cold', { meta })).rejects.toThrow('Video unavailable');
  });

  it('does not take the last song’s look for the next one’s', async () => {
    const sources = deferred<void>();
    ensureAddonsLoadedMock.mockReturnValueOnce(sources.promise);
    addonStreamForMock.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(null), 5)));
    const { engine, merge } = setUp();
    await engine.load('vid-cold', { meta });
    addonStreamForMock.mockResolvedValue(sampleStream);
    await engine.load('vid-other', { meta, youtubeOnly: true });
    sources.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(merge).not.toHaveBeenCalled();
  });

  it('gives up on both once another song is picked', async () => {
    const lookup = deferred<typeof sampleStream | null>();
    addonStreamForMock.mockReturnValueOnce(lookup.promise).mockResolvedValue(null);
    resolvePlayerMock.mockRejectedValueOnce(new Error('Video unavailable'));
    const { engine, startAddonStream } = setUp();
    const first = engine.load('vid-cold', { meta }).catch((error: Error) => error.name);
    await vi.waitFor(() => expect(resolvePlayerMock).toHaveBeenCalledTimes(1));
    await engine.load('vid-other', { meta });
    lookup.resolve(sampleStream);
    expect(await first).toBe('SupersededError');
    expect(startAddonStream).not.toHaveBeenCalled();
  });
});
