// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const addonStreamForMock = vi.fn();
const clearAddonLookupsMock = vi.fn();
const refuseUpgradesMock = vi.fn();
const pinMock = vi.fn();
const streamForKeyMock = vi.fn();
const noteSessionSourceFailedMock = vi.fn();

vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    Player: { isBrowserSupported: () => true },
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
  clearAddonLookups: (...args: unknown[]) => clearAddonLookupsMock(...args),
  isAddonKey: (key: string) => key.startsWith('src:'),
  streamForKey: (...args: unknown[]) => streamForKeyMock(...args),
}));

vi.mock('@/griffin/lossless/losslessResolve', async () => {
  const actual = await vi.importActual<typeof import('@/griffin/lossless/losslessResolve')>(
    '@/griffin/lossless/losslessResolve',
  );
  return {
    ...actual,
    noteSessionSourceFailed: (...args: unknown[]) => {
      noteSessionSourceFailedMock(...args);
      return actual.noteSessionSourceFailed(...(args as Parameters<typeof actual.noteSessionSourceFailed>));
    },
  };
});

vi.mock('@/addons/upgrade', () => ({
  allowUpgrades: vi.fn(),
  beginUpgrade: vi.fn(),
  endUpgrade: vi.fn(),
  isPinned: () => false,
  noteNothingBetter: vi.fn(),
  pin: (...args: unknown[]) => pinMock(...args),
  refuseUpgrades: (...args: unknown[]) => refuseUpgradesMock(...args),
  sameRecording: () => true,
  targetDuration: () => 200,
  unpin: vi.fn(),
  upgradesRefused: () => false,
  useUpgrades: { getState: () => ({ upgrading: [] }) },
  worthSwapping: () => true,
}));

vi.mock('@/playback/exclusiveTransport', () => ({
  clearExclusiveFallbackReason: vi.fn(),
  isEligibleAddonStreamForExclusive: () => false,
  isExclusiveAudioRequested: async () => false,
  openExclusivePreparedPayload: vi.fn(),
  prepareExclusiveAddonPayload: vi.fn(),
  releaseExclusiveSession: vi.fn(),
  setActiveExclusivePlayhead: vi.fn(),
  startExclusiveForAddon: vi.fn(),
}));

import { YouTubeEngine, type LoadedTrack } from './engine';

function makeAudio() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    currentTime: 42.5,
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

const sampleLoaded = (client: string): LoadedTrack => ({
  videoId: 'vid-1',
  title: 'Song',
  author: 'Artist',
  durationSec: 200,
  thumbnails: [],
  client,
  addon: client === 'TestAddon' ? { configId: 'cfg-1', name: 'TestAddon', trackId: 't-1' } : null,
  format: 'FLAC',
  stream: { codec: 'FLAC', itag: null, bitrateKbps: 1411, sampleRateHz: 44100, channels: 2, bitDepth: 16, mode: 'addon' },
  loudnessDb: null,
});

describe('YouTubeEngine addon recovery', () => {
  beforeEach(() => {
    addonStreamForMock.mockReset();
    clearAddonLookupsMock.mockReset();
    refuseUpgradesMock.mockReset();
    streamForKeyMock.mockReset();
    noteSessionSourceFailedMock.mockReset();
  });

  it('refreshes the addon stream URL once at currentTime before falling back to YouTube on a second failure', async () => {
    const engine = new YouTubeEngine(makeAudio());
    const recovered: LoadedTrack[] = [];
    engine.onRecovered = (t) => recovered.push(t);

    const startAddonMock = vi.fn(async (_p, _k, _r, _m, _at, _play, _gen) => sampleLoaded('TestAddon'));
    const loadMock = vi.fn(async () => sampleLoaded('VISIONOS'));
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({})),
      startAddonStream: startAddonMock,
      load: loadMock,
      addonPlaying: {
        key: 'vid-1',
        configId: 'cfg-1',
        sourceName: 'TestAddon',
        meta: { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
        retried: false,
      },
    });

    addonStreamForMock.mockResolvedValueOnce(sampleStream);

    // 1st critical error: clears lookup cache and retries addon with fresh lookup at 42.5s
    (engine as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(recovered).toHaveLength(1));

    expect(clearAddonLookupsMock).toHaveBeenCalledTimes(1);
    expect(addonStreamForMock).toHaveBeenCalledTimes(1);
    expect(startAddonMock).toHaveBeenCalledWith(expect.anything(), 'vid-1', sampleStream, expect.anything(), 42.5, true, expect.any(Number));
    expect(refuseUpgradesMock).not.toHaveBeenCalled();
    expect(loadMock).not.toHaveBeenCalled();

    // 2nd critical error after retry: refuses upgrades and falls back to YouTube when no other lossless source exists
    addonStreamForMock.mockResolvedValueOnce(null);
    (engine as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(recovered).toHaveLength(2));

    expect(refuseUpgradesMock).toHaveBeenCalledWith('vid-1');
    expect(loadMock).toHaveBeenCalledWith('vid-1', expect.objectContaining({ startSec: 42.5, autoplay: true, youtubeOnly: true }));
  });

  it('on a second failure of an upgraded track, records the failure and tries the next lossless source before YouTube (P1-1)', async () => {
    const engine = new YouTubeEngine(makeAudio());
    const recovered: LoadedTrack[] = [];
    engine.onRecovered = (t) => recovered.push(t);

    const qobuzStream = {
      ...sampleStream,
      url: 'https://cdn.qobuz.test/track.flac',
      configId: 'lossless:qobuz',
      sourceName: 'Qobuz',
    };
    const startAddonMock = vi.fn(async (_p, _k, resolved, _m, _at, _play, _gen) => {
      (engine as unknown as Record<string, unknown>).addonPlaying = {
        key: 'vid-1',
        configId: resolved.configId,
        sourceName: resolved.sourceName,
        meta: { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
        retried: resolved.configId === 'lossless:tidal',
      };
      return sampleLoaded(resolved.sourceName);
    });
    const loadMock = vi.fn(async () => sampleLoaded('VISIONOS'));
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({})),
      startAddonStream: startAddonMock,
      load: loadMock,
      addonPlaying: {
        key: 'vid-1',
        configId: 'lossless:tidal',
        sourceName: 'Tidal',
        meta: { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
        retried: true,
      },
    });

    // Next lossless source (Qobuz) is available with a different configId
    addonStreamForMock.mockResolvedValueOnce(qobuzStream);

    (engine as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(recovered).toHaveLength(1));

    expect(noteSessionSourceFailedMock).toHaveBeenCalledWith(expect.objectContaining({ videoId: 'vid-1' }), 'lossless:tidal');
    expect(clearAddonLookupsMock).toHaveBeenCalledTimes(1);
    expect(startAddonMock).toHaveBeenCalledWith(expect.anything(), 'vid-1', qobuzStream, expect.anything(), 42.5, true, expect.any(Number));
    expect(recovered[0]?.client).toBe('Qobuz');
    expect(refuseUpgradesMock).not.toHaveBeenCalled();
    expect(loadMock).not.toHaveBeenCalled();

    // If Qobuz also fails twice and no other distinct source exists, falls back cleanly to YouTube (bounded)
    (engine as unknown as { addonPlaying: { retried: boolean } }).addonPlaying.retried = true;
    addonStreamForMock.mockResolvedValueOnce(qobuzStream); // same configId returned -> must stop instead of looping
    (engine as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(recovered).toHaveLength(2));

    expect(noteSessionSourceFailedMock).toHaveBeenCalledWith(expect.objectContaining({ videoId: 'vid-1' }), 'lossless:qobuz');
    expect(refuseUpgradesMock).toHaveBeenCalledWith('vid-1');
    expect(loadMock).toHaveBeenCalledWith('vid-1', expect.objectContaining({ startSec: 42.5, autoplay: true, youtubeOnly: true }));
  });

  it('ignores superseded recovery on skip (LOAD_INTERRUPTED) without stopping, overwriting, or marking healthy sources failed (P2-1)', async () => {
    // Case A: upgraded track recovery interrupted by user skip during startAddonStream
    const engine = new YouTubeEngine(makeAudio());
    const loadMock = vi.fn(async () => sampleLoaded('VISIONOS'));
    const stopMock = vi.fn(async () => {});
    const onFatalMock = vi.fn();
    engine.onFatal = onFatalMock;

    let rejectLoad!: (err: unknown) => void;
    const startAddonMock = vi.fn(
      () =>
        new Promise<LoadedTrack>((_resolve, reject) => {
          rejectLoad = reject;
        }),
    );
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({})),
      startAddonStream: startAddonMock,
      load: loadMock,
      stop: stopMock,
      addonPlaying: {
        key: 'vid-old',
        configId: 'lossless:tidal',
        sourceName: 'Tidal',
        meta: { title: 'Old Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
        retried: false,
      },
    });
    addonStreamForMock.mockResolvedValueOnce({ ...sampleStream, configId: 'lossless:tidal', sourceName: 'Tidal' });

    (engine as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(startAddonMock).toHaveBeenCalledTimes(1));

    // User skips to a new track -> bumps engine generation, Shaka rejects old load with LOAD_INTERRUPTED (NOT SupersededError)
    (engine as unknown as { generation: number }).generation += 1;
    rejectLoad({ severity: 2, category: 7, code: 7000, message: 'LOAD_INTERRUPTED' });
    await new Promise((r) => setTimeout(r, 20));

    expect(noteSessionSourceFailedMock).not.toHaveBeenCalled();
    expect(loadMock).not.toHaveBeenCalled();
    expect(stopMock).not.toHaveBeenCalled();
    expect(onFatalMock).not.toHaveBeenCalled();

    // Case B: picked src: addon track recovery interrupted by user skip -> must not call stop() or onFatal()
    const enginePicked = new YouTubeEngine(makeAudio());
    const stopPicked = vi.fn(async () => {});
    const fatalPicked = vi.fn();
    enginePicked.onFatal = fatalPicked;
    let rejectPickedLoad!: (err: unknown) => void;
    const startPickedMock = vi.fn(
      () =>
        new Promise<LoadedTrack>((_resolve, reject) => {
          rejectPickedLoad = reject;
        }),
    );
    Object.assign(enginePicked as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({})),
      startAddonStream: startPickedMock,
      stop: stopPicked,
      addonPlaying: {
        key: 'src:addon-1::track-9',
        configId: 'addon-1',
        sourceName: 'TestAddon',
        meta: { title: 'Picked', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
        retried: false,
      },
    });
    streamForKeyMock.mockResolvedValueOnce(sampleStream);

    (enginePicked as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(startPickedMock).toHaveBeenCalledTimes(1));

    (enginePicked as unknown as { generation: number }).generation += 1;
    rejectPickedLoad({ severity: 2, category: 7, code: 7000, message: 'LOAD_INTERRUPTED' });
    await new Promise((r) => setTimeout(r, 20));

    expect(stopPicked).not.toHaveBeenCalled();
    expect(fatalPicked).not.toHaveBeenCalled();
  });

  it.each([
    ['while its stream loads', false],
    ['while another source is looked for', true],
  ])('an upgrade stopped %s does not start the song again', async (_, sourceFails) => {
    const engine = new YouTubeEngine(makeAudio());
    let failLoad!: (err: unknown) => void;
    let answerLookup!: (stream: unknown) => void;
    const startAddonStream = vi.fn(() => new Promise<LoadedTrack>((_resolve, reject) => (failLoad = reject)));
    const load = vi.fn(async () => sampleLoaded('VISIONOS'));
    addonStreamForMock.mockImplementation(() => new Promise((resolve) => (answerLookup = resolve)));
    Object.assign(engine as unknown as Record<string, unknown>, { ensurePlayer: vi.fn(async () => ({})), startAddonStream, load });

    const upgrade = (engine as unknown as { swapIn: (id: string, meta: unknown, stream: unknown) => Promise<string> }).swapIn(
      'vid-1',
      { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
      sampleStream,
    );
    await vi.waitFor(() => expect(startAddonStream).toHaveBeenCalled());
    if (sourceFails) {
      failLoad(new Error('refused'));
      await vi.waitFor(() => expect(addonStreamForMock).toHaveBeenCalled());
    }
    void engine.stop();
    if (sourceFails) answerLookup(null);
    else failLoad({ severity: 2, category: 7, code: 7000, message: 'LOAD_INTERRUPTED' });

    expect(await upgrade).toBe('stopped');
    expect(load).not.toHaveBeenCalled();
    expect(refuseUpgradesMock).not.toHaveBeenCalled();
    expect(noteSessionSourceFailedMock).toHaveBeenCalledTimes(sourceFails ? 1 : 0);
  });

  describe.each([
    ['refused stream', { current: { videoId: 'vid-1', client: 'VISIONOS', signed: false } }],
    ['return to the original', { addonPlaying: { key: 'vid-1', configId: 'cfg-1', sourceName: 'TestAddon', meta: null, retried: false } }],
  ])('a song loaded again after a %s', (kind, playing) => {
    const reloading = () => {
      const engine = new YouTubeEngine(makeAudio());
      const answers: { resolve: (track: LoadedTrack) => void; reject: (error: Error) => void }[] = [];
      const inner = engine as unknown as { generation: number; onShakaError: (e: unknown) => void };
      const load = vi.fn(() => {
        inner.generation++;
        return new Promise<LoadedTrack>((resolve, reject) => answers.push({ resolve, reject }));
      });
      Object.assign(engine, { load, ...playing });
      if (kind === 'refused stream') inner.onShakaError({ severity: 2, code: 1001, data: ['', 403] });
      else engine.revertToOriginal();
      expect(load).toHaveBeenCalledTimes(1);
      const stop = vi.spyOn(engine, 'stop');
      const fatal = (engine.onFatal = vi.fn());
      const recovered = (engine.onRecovered = vi.fn());
      return { engine, answer: answers[0]!, stop, fatal, recovered };
    };
    const settled = () => new Promise((r) => setTimeout(r, 0));

    it.each([
      ['the phone took over', true, (engine: YouTubeEngine) => void engine.stop()],
      ['the phone took over', false, (engine: YouTubeEngine) => void engine.stop()],
      ['a new song plays', true, (engine: YouTubeEngine) => void engine.load('vid-2')],
      ['a new song plays', false, (engine: YouTubeEngine) => void engine.load('vid-2')],
    ])('says and stops nothing once %s (failed: %s)', async (_, failed, meanwhile) => {
      const { engine, answer, stop, fatal, recovered } = reloading();
      meanwhile(engine);
      stop.mockClear();
      if (failed) answer.reject(new Error('network'));
      else answer.resolve(sampleLoaded('VISIONOS'));
      await settled();
      expect(stop).not.toHaveBeenCalled();
      expect(fatal).not.toHaveBeenCalled();
      expect(recovered).not.toHaveBeenCalled();
    });

    it('is heard of otherwise', async () => {
      const failing = reloading();
      failing.answer.reject(new Error('network'));
      await settled();
      expect(failing.stop).toHaveBeenCalledTimes(1);
      expect(failing.fatal).toHaveBeenCalledTimes(1);
      const loading = reloading();
      loading.answer.resolve(sampleLoaded('VISIONOS'));
      await settled();
      expect(loading.recovered).toHaveBeenCalledTimes(1);
    });
  });

  it('falls back to YouTube when the fresh addon retry finds no stream', async () => {
    const engine = new YouTubeEngine(makeAudio());
    const recovered: LoadedTrack[] = [];
    engine.onRecovered = (t) => recovered.push(t);

    const loadMock = vi.fn(async () => sampleLoaded('VISIONOS'));
    Object.assign(engine as unknown as Record<string, unknown>, {
      ensurePlayer: vi.fn(async () => ({})),
      load: loadMock,
      addonPlaying: {
        key: 'vid-1',
        configId: 'cfg-1',
        sourceName: 'TestAddon',
        meta: { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null },
        retried: false,
      },
    });

    addonStreamForMock.mockResolvedValueOnce(null);

    (engine as unknown as { onShakaError: (e: unknown) => void }).onShakaError({ severity: 2, code: 1002 });
    await vi.waitFor(() => expect(recovered).toHaveLength(1));

    expect(clearAddonLookupsMock).toHaveBeenCalledTimes(1);
    expect(refuseUpgradesMock).toHaveBeenCalledWith('vid-1');
    expect(loadMock).toHaveBeenCalledWith('vid-1', expect.objectContaining({ startSec: 42.5, autoplay: true, youtubeOnly: true }));
  });

  describe('"Revert to original"', () => {
    const meta = { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null };
    function onAddon() {
      const engine = new YouTubeEngine(makeAudio());
      const load = vi.fn(async (..._args: unknown[]) => sampleLoaded('VISIONOS'));
      Object.assign(engine as unknown as Record<string, unknown>, { load, allowExclusive: false, addonPlaying: { key: 'vid-1', configId: 'cfg-1', meta, retried: false } });
      let answer!: (result: 'merged' | 'failed' | 'cancelled' | 'busy') => void;
      const hook = vi.fn(() => new Promise<'merged' | 'failed' | 'cancelled' | 'busy'>((resolve) => (answer = resolve)));
      engine.onRevertSource = hook;
      pinMock.mockReset();
      expect(engine.revertToOriginal()).toBe(true);
      return { engine, load, hook, answer };
    }

    it('blends over, and a second press meanwhile does nothing', async () => {
      const { engine, load, hook, answer } = onAddon();
      expect(engine.revertToOriginal()).toBe(false);
      expect(hook).toHaveBeenCalledExactlyOnceWith('vid-1', meta);
      expect(pinMock).toHaveBeenCalledWith('vid-1');
      answer('merged');
      await new Promise((r) => setTimeout(r, 0));
      expect(load).not.toHaveBeenCalled();
    });

    it.each(['failed', 'cancelled', 'busy'] as const)('cuts over when it cannot blend (%s), and stays off exclusive output where it was', async (result) => {
      const { load, answer } = onAddon();
      answer(result);
      await vi.waitFor(() => expect(load).toHaveBeenCalledWith('vid-1', expect.objectContaining({ youtubeOnly: true, startSec: 42.5, allowExclusive: false })));
    });

    it('leaves another song alone that was started meanwhile', async () => {
      const { engine, load, answer } = onAddon();
      (engine as unknown as { generation: number }).generation++; // as every load and stop does
      answer('cancelled');
      await new Promise((r) => setTimeout(r, 0));
      expect(load).not.toHaveBeenCalled();
    });

    it('leaves the deck to a song that is picked but not loading yet', async () => {
      const { engine, load, answer } = onAddon();
      engine.swapBlocked = () => 'cancelled';
      answer('cancelled');
      await new Promise((r) => setTimeout(r, 0));
      expect(load).not.toHaveBeenCalled();
    });

    it.each(['busy', 'deferred'] as const)('ends the blend under way before it cuts over (%s), and goes on from where that leaves it', async (result) => {
      const { engine, load, answer } = onAddon();
      let blocked: 'busy' | 'deferred' | null = result;
      engine.swapBlocked = () => blocked;
      engine.endBlend = vi.fn(() => {
        blocked = null;
        engine.audio.currentTime = 61;
      });
      answer(result as 'busy');
      await vi.waitFor(() => expect(load).toHaveBeenCalledWith('vid-1', expect.objectContaining({ youtubeOnly: true, startSec: 61 })));
      expect(engine.endBlend).toHaveBeenCalledTimes(1);
    });

    it('does not cut over on a deck that is no longer in front', async () => {
      const { engine, load, answer } = onAddon();
      engine.swapBlocked = () => 'deferred';
      answer('busy');
      await new Promise((r) => setTimeout(r, 0));
      expect(load).not.toHaveBeenCalled();
    });

    it('can be asked of the next song while the last one’s is still loading', async () => {
      const { engine, hook, answer } = onAddon();
      (engine as unknown as { abandonTrack: () => void }).abandonTrack(); // as every load and stop does
      expect(engine.revertToOriginal()).toBe(true);
      const late = answer;
      expect(hook).toHaveBeenCalledTimes(2);
      late('cancelled'); // the first one's, now that nobody waits for it
      await new Promise((r) => setTimeout(r, 0));
      expect(engine.revertToOriginal()).toBe(false);
    });
  });
});
