// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAddons } from '@/addons/store';
import { deferred, type Deferred } from '@/testing/deferred';

const calls = vi.hoisted(() => ({
  addonStreamFor: vi.fn(),
  excludeClient: vi.fn(),
  exclusive: { wanted: false, prepare: vi.fn(), start: vi.fn(), open: vi.fn() },
  localFile: vi.fn(),
  noteSourceFailed: vi.fn(),
  premium: vi.fn(),
  refuseUpgrades: vi.fn(),
  resolvePlayer: vi.fn(),
}));

vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    net: { NetworkingEngine: { PluginPriority: {}, registerScheme: vi.fn() }, HttpFetchPlugin: {} },
    util: { Error: class {} },
    polyfill: { installAll: vi.fn() },
  },
}));
vi.mock('@/config', async (original) => {
  const { config } = await original<typeof import('@/config')>();
  return { config: { ...config, desktop: true } };
});
vi.mock('@/addons/resolve', () => ({ addonStreamFor: calls.addonStreamFor, isAddonKey: () => false }));
vi.mock('@/addons/upgrade', async (original) => ({ ...(await original<typeof import('@/addons/upgrade')>()), refuseUpgrades: calls.refuseUpgrades }));
vi.mock('@/griffin/lossless/losslessResolve', async (original) => ({
  ...(await original<typeof import('@/griffin/lossless/losslessResolve')>()),
  noteSessionSourceFailed: calls.noteSourceFailed,
}));
vi.mock('@/playback/downloadedStore', async (original) => ({
  ...(await original<typeof import('@/playback/downloadedStore')>()),
  resolveLocalDownload: calls.localFile,
}));
vi.mock('@/playback/exclusiveTransport', () => ({
  clearExclusiveFallbackReason: vi.fn(),
  isEligibleAddonStreamForExclusive: () => calls.exclusive.wanted,
  isExclusiveAudioRequested: async () => calls.exclusive.wanted,
  openExclusivePreparedPayload: calls.exclusive.open,
  prepareExclusiveAddonPayload: calls.exclusive.prepare,
  releaseExclusiveSession: vi.fn(),
  setActiveExclusivePlayhead: vi.fn(),
  startExclusiveForAddon: calls.exclusive.start,
}));
vi.mock('./botguard', () => ({ botguard: { init: async () => {} } }));
vi.mock('./innertube', () => ({ getInnertube: async () => ({}), getSignedInnertube: async () => ({}) }));
vi.mock('./premium', () => ({ premiumRouteActive: calls.premium }));
vi.mock('./resolver', async (original) => ({
  ...(await original<typeof import('./resolver')>()),
  excludeClient: calls.excludeClient,
  resolvePlayer: calls.resolvePlayer,
}));

const { resetColdStartForTests, YouTubeEngine } = await import('./engine');

const meta = { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null };
const source = (configId: string) => ({
  url: `https://cdn.example.com/${configId}.flac`,
  transport: null,
  format: { codec: 'flac', container: 'flac', kbps: 1411, sampleRateHz: 44100, bitDepth: 16, lossless: true, isDolbyAtmos: false },
  durationSec: 200,
  configId,
  sourceName: configId,
});
const onYouTube = { client: 'VISIONOS', videoId: 'song', signed: false, info: { basic_info: {}, streaming_data: { adaptive_formats: [{ has_audio: true, url: 'u' }] } } };
/** What the player says of a load that a stop or another load ended. */
const INTERRUPTED = Object.assign(new Error('LOAD_INTERRUPTED'), { severity: 2, category: 7, code: 7000 });

/** An engine whose player leaves every load to the test. */
function setUp() {
  const listeners = new Map<string, () => void>();
  const audio = {
    currentTime: 0,
    duration: 200,
    paused: true,
    readyState: 0,
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  } as unknown as HTMLAudioElement;
  const loads: Deferred<void>[] = [];
  const player = {
    unload: async () => {},
    getVariantTracks: () => [],
    load: vi.fn(() => {
      const load = deferred<void>();
      loads.push(load);
      return load.promise;
    }),
  };
  const engine = new YouTubeEngine(audio);
  const inner = engine as unknown as {
    lookUp: () => unknown;
    swapIn: (videoId: string, meta: unknown, stream: unknown) => Promise<string>;
  };
  const lookUp = vi.spyOn(inner, 'lookUp');
  Object.assign(engine, { ensurePlayer: async () => player, directManifest: async () => '' });
  const prefetch = () => engine.load('song', { autoplay: false, prefetch: true, meta }).then(() => 'loaded', (error: Error) => error.name ?? error);
  const reaches = (count: number) => vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(count));
  return { engine, inner, player, loads, listeners, lookUp, prefetch, reaches };
}

beforeEach(() => {
  vi.useRealTimers();
  for (const mock of [calls.addonStreamFor, calls.excludeClient, calls.noteSourceFailed, calls.refuseUpgrades, calls.resolvePlayer]) mock.mockReset();
  calls.addonStreamFor.mockResolvedValue(null);
  calls.resolvePlayer.mockResolvedValue(onYouTube);
  calls.localFile.mockReset().mockResolvedValue(null);
  calls.premium.mockReset().mockReturnValue(false);
  calls.exclusive.start.mockReset();
  calls.exclusive.wanted = false;
  useAddons.setState({ directSourceStream: true });
  resetColdStartForTests(false);
});

const nothingNoted = () => {
  expect(calls.noteSourceFailed).not.toHaveBeenCalled();
  expect(calls.refuseUpgrades).not.toHaveBeenCalled();
  expect(calls.excludeClient).not.toHaveBeenCalled();
};

it.each<[string, (engine: InstanceType<typeof YouTubeEngine>) => unknown]>([
  ['a stop', (engine) => engine.stop()],
  ['another song', (engine) => void engine.load('next').catch(() => {})],
])('a lossless copy interrupted by %s is not a failed one, and YouTube’s is not asked for', async (_, interrupt) => {
  calls.addonStreamFor.mockResolvedValueOnce(source('tidal'));
  const { engine, loads, prefetch, reaches } = setUp();
  const result = prefetch();
  await reaches(1);
  calls.resolvePlayer.mockReturnValue(new Promise(() => {}));
  void interrupt(engine);
  loads[0]!.reject(INTERRUPTED);
  expect(await result).toBe('SupersededError');
  nothingNoted();
  expect(calls.resolvePlayer.mock.calls.filter(([, videoId]) => videoId === 'song')).toEqual([]);
});

it('nor is one stopped before its first sound', async () => {
  calls.addonStreamFor.mockResolvedValueOnce(source('tidal'));
  const { engine, loads, listeners, prefetch, reaches } = setUp();
  const result = prefetch();
  await reaches(1);
  vi.useFakeTimers();
  loads[0]!.resolve();
  await vi.waitFor(() => expect(listeners.has('canplay')).toBe(true));
  void engine.stop();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await result).toBe('SupersededError');
  nothingNoted();
  expect(calls.resolvePlayer).not.toHaveBeenCalled();
});

it('one that really fails is noted, and YouTube’s copy is loaded', async () => {
  calls.addonStreamFor.mockResolvedValueOnce(source('tidal'));
  const { loads, player, prefetch, reaches } = setUp();
  void prefetch();
  await reaches(1);
  loads[0]!.reject(Object.assign(new Error('BAD_HTTP_STATUS'), { severity: 2, category: 1, code: 1001 }));
  await reaches(2);
  expect(calls.noteSourceFailed.mock.calls.map(([, id]) => id)).toEqual(['tidal']);
  expect(calls.refuseUpgrades).toHaveBeenCalledWith('song');
  expect(player.load.mock.lastCall).toContain('application/dash+xml');
});

it.each([
  ['interrupted', true],
  ['refused', false],
])('a YouTube client whose stream is %s: skipped for the song from then on only if it failed', async (_, stopped) => {
  const { engine, loads, prefetch, reaches } = setUp();
  const result = prefetch();
  await reaches(1);
  if (stopped) void engine.stop();
  loads[0]!.reject(INTERRUPTED);
  if (stopped) expect(await result).toBe('SupersededError');
  else await reaches(2);
  expect(calls.excludeClient).toHaveBeenCalledTimes(stopped ? 0 : 1);
  expect(calls.resolvePlayer).toHaveBeenCalledTimes(stopped ? 1 : 2);
});

it('a stopped Premium request is not made again without signing in', async () => {
  calls.premium.mockReturnValue(true);
  const request = deferred<never>();
  calls.resolvePlayer.mockReturnValueOnce(request.promise);
  const { engine, prefetch } = setUp();
  const result = prefetch();
  await vi.waitFor(() => expect(calls.resolvePlayer).toHaveBeenCalledTimes(1));
  void engine.stop();
  request.reject(new Error('network'));
  expect(await result).toBe('SupersededError');
  expect(calls.resolvePlayer).toHaveBeenCalledTimes(1);
});

it('a stopped saved file is not looked for online', async () => {
  calls.localFile.mockResolvedValue({ url: 'file' });
  const { engine, listeners, lookUp, prefetch } = setUp();
  const result = prefetch();
  await vi.waitFor(() => expect(listeners.has('error')).toBe(true));
  void engine.stop();
  listeners.get('error')!();
  expect(await result).toBe('SupersededError');
  expect(lookUp).not.toHaveBeenCalled();
});

it('a stopped start on the DAC does not go on in shared mode', async () => {
  calls.exclusive.wanted = true;
  const start = deferred<never>();
  calls.exclusive.start.mockReturnValue(start.promise);
  const { engine, player } = setUp();
  const result = engine.loadAddonStream('song', source('tidal') as never, meta as never, 0, false).catch((error: Error) => error.name);
  await vi.waitFor(() => expect(calls.exclusive.start).toHaveBeenCalled());
  void engine.stop();
  start.reject(new DOMException('aborted', 'AbortError'));
  expect(await result).toBe('SupersededError');
  expect(player.load).not.toHaveBeenCalled();
});

it('nor does an upgrade stopped while it is fetched for the DAC', async () => {
  calls.exclusive.wanted = true;
  const payload = deferred<never>();
  calls.exclusive.prepare.mockReturnValue(payload.promise);
  const { engine, inner, player } = setUp();
  engine.onMergeSource = vi.fn(async () => 'cutover' as const);
  const result = inner.swapIn('song', meta, source('tidal'));
  await vi.waitFor(() => expect(calls.exclusive.prepare).toHaveBeenCalled());
  void engine.stop();
  payload.reject(new Error('network'));
  expect(await result).toBe('stopped');
  expect(engine.onMergeSource).not.toHaveBeenCalled();
  expect(player.load).not.toHaveBeenCalled();
});

it('an upgrade stopped on its second source notes the first only', async () => {
  calls.addonStreamFor.mockResolvedValueOnce(source('qobuz'));
  const { engine, inner, loads, reaches } = setUp();
  const result = inner.swapIn('song', meta, source('tidal'));
  await reaches(1);
  loads[0]!.reject(new Error('refused'));
  await reaches(2);
  void engine.stop();
  loads[1]!.reject(INTERRUPTED);
  expect(await result).toBe('stopped');
  expect(calls.noteSourceFailed.mock.calls.map(([, id]) => id)).toEqual(['tidal']);
  expect(calls.refuseUpgrades).not.toHaveBeenCalled();
});

it.each(['failed', 'cutover'] as const)('an upgrade on the other deck that ends (%s) after a stop notes and starts nothing', async (outcome) => {
  const { engine, inner, player } = setUp();
  const merge = deferred<typeof outcome>();
  engine.onMergeSource = vi.fn(() => merge.promise);
  const result = inner.swapIn('song', meta, source('tidal'));
  await vi.waitFor(() => expect(engine.onMergeSource).toHaveBeenCalled());
  void engine.stop();
  merge.resolve(outcome);
  expect(await result).toBe('stopped');
  nothingNoted();
  expect(player.load).not.toHaveBeenCalled();
});

it('an upgrade stopped while another source is looked for does not start that one', async () => {
  const lookup = deferred<unknown>();
  calls.addonStreamFor.mockReturnValueOnce(lookup.promise);
  const { engine, inner } = setUp();
  engine.onMergeSource = vi.fn(async () => 'failed' as const);
  const result = inner.swapIn('song', meta, source('tidal'));
  await vi.waitFor(() => expect(calls.addonStreamFor).toHaveBeenCalled());
  void engine.stop();
  lookup.resolve(source('qobuz'));
  expect(await result).toBe('stopped');
  expect(engine.onMergeSource).toHaveBeenCalledTimes(1);
  expect(calls.refuseUpgrades).not.toHaveBeenCalled();
});

describe('an upgrade that something is in the way of', () => {
  /** [outcomes]: what the two decks answer, in turn. */
  function upgrading(...outcomes: string[]) {
    const it = setUp();
    Object.assign(it.engine, { onYouTube: { videoId: 'song', meta, kbps: 128 } });
    const merge = vi.fn(async () => (outcomes.shift() ?? 'merged') as never);
    it.engine.onMergeSource = merge;
    return { ...it, merge, result: (stream: object = source('tidal')) => it.inner.swapIn('song', meta, stream) };
  }

  it.each(['busy', 'cancelled', 'slow'])('is tried again shortly, on the same source (%s)', async (outcome) => {
    vi.useFakeTimers();
    const { merge, player, result } = upgrading(outcome);
    const done = result();
    await vi.advanceTimersByTimeAsync(1_400);
    expect(merge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await done).toBe('merged');
    expect(merge).toHaveBeenCalledTimes(2);
    expect(player.load).not.toHaveBeenCalled();
    nothingNoted();
  });

  it.each([
    ['busy', 21],
    ['slow', 3],
  ])('is given up in the end, with nothing held against the source (%s)', async (outcome, tries) => {
    vi.useFakeTimers();
    const { merge, result } = upgrading(...Array.from({ length: 40 }, () => outcome));
    const done = result();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await done).toBe('stopped');
    expect(merge).toHaveBeenCalledTimes(tries);
    nothingNoted();
  });

  it.each<[string, (engine: InstanceType<typeof YouTubeEngine>) => unknown]>([
    ['a stop, as when a phone takes over', (engine) => engine.stop()],
    ['another song', (engine) => void engine.load('next').catch(() => {})],
  ])('is not tried again after %s', async (_, interrupt) => {
    vi.useFakeTimers();
    const { engine, merge, result } = upgrading('busy');
    const done = result();
    await vi.advanceTimersByTimeAsync(500);
    void interrupt(engine);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await done).toBe('stopped');
    expect(merge).toHaveBeenCalledTimes(1);
  });

  it('goes to the source’s other address before the source is given up, and then to the next source', async () => {
    calls.addonStreamFor.mockResolvedValueOnce(source('qobuz'));
    const { merge, result } = upgrading('failed', 'failed');
    expect(await result({ ...source('tidal'), mirrors: ['https://mirror.example.com/tidal.flac'] })).toBe('merged');
    expect((merge.mock.calls as unknown as [string, unknown, { url: string }][]).map(([, , { url }]) => url)).toEqual([
      'https://cdn.example.com/tidal.flac',
      'https://mirror.example.com/tidal.flac',
      'https://cdn.example.com/qobuz.flac',
    ]);
    expect(calls.noteSourceFailed.mock.calls.map(([, id]) => id)).toEqual(['tidal']);
  });

  it('does not open the DAC while the other deck is in a fade', async () => {
    vi.useFakeTimers();
    calls.exclusive.wanted = true;
    const { engine, result } = upgrading();
    engine.swapBlocked = () => 'busy';
    void result();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.exclusive.prepare).not.toHaveBeenCalled();
    void engine.stop();
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it('nor when the fade began while the copy was fetched', async () => {
    calls.exclusive.wanted = true;
    const payload = deferred<never>();
    calls.exclusive.prepare.mockReturnValue(payload.promise);
    const { engine, merge, result } = upgrading();
    const done = result();
    await vi.waitFor(() => expect(calls.exclusive.prepare).toHaveBeenCalled());
    engine.swapBlocked = () => 'busy';
    payload.resolve({} as never);
    expect(await done).toBe('stopped');
    expect(engine.audio.pause).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  it.each([
    ['leaves the deck to another song that is picked', 'cancelled', 0],
    ['carries on with YouTube’s copy for a fade that begins', 'busy', 1],
  ] as const)('%s just before the DAC opens', async (_, blocked, loads) => {
    calls.exclusive.wanted = true;
    calls.exclusive.prepare.mockResolvedValue({});
    const { engine, merge, result } = upgrading();
    calls.exclusive.open.mockReset().mockImplementation(async (_payload, _at, _playing, isStillCurrent: () => boolean) => {
      engine.swapBlocked = () => blocked;
      return isStillCurrent() ? { ok: true, state: {} } : null;
    });
    const load = vi.spyOn(engine, 'load').mockReturnValue(new Promise(() => {}));
    expect(await result()).toBe('stopped');
    expect(load).toHaveBeenCalledTimes(loads);
    expect(merge).not.toHaveBeenCalled();
  });

  it('stays off the DAC on a deck that must not go there', async () => {
    calls.exclusive.wanted = true;
    const { engine, merge, result } = upgrading();
    Object.assign(engine, { allowExclusive: false });
    expect(await result()).toBe('merged');
    expect(calls.exclusive.prepare).not.toHaveBeenCalled();
    expect(merge).toHaveBeenCalledTimes(1);
  });
});
