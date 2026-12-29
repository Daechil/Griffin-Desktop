// @vitest-environment happy-dom
// GRIFFIN: a stream YouTube stops serving: the refused anonymous session, the SABR stream that runs dry, and AutoMix's waiting deck.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '@/testing/deferred';

const calls = vi.hoisted(() => ({
  excludeClient: vi.fn(),
  renew: vi.fn(),
  resolvePlayer: vi.fn(),
  session: { current: { name: 'first' } as unknown },
}));

vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    net: { NetworkingEngine: { PluginPriority: {}, registerScheme: vi.fn() }, HttpFetchPlugin: {} },
    util: {
      Error: Object.assign(
        class {
          constructor(readonly code: number, readonly data: unknown[], readonly severity = 2) {}
        },
        { Severity: { RECOVERABLE: 1, CRITICAL: 2 }, Code: { BAD_HTTP_STATUS: 1001, HTTP_ERROR: 1002 } },
      ),
    },
    polyfill: { installAll: vi.fn() },
  },
}));
vi.mock('@/playback/downloadedStore', async (original) => ({
  ...(await original<typeof import('@/playback/downloadedStore')>()),
  resolveLocalDownload: async () => null,
}));
vi.mock('@/griffin/lossless/losslessStore', async (original) => ({
  ...(await original<typeof import('@/griffin/lossless/losslessStore')>()),
  hasActiveLosslessProviders: () => true,
}));
vi.mock('./botguard', () => ({ botguard: { init: async () => {} } }));
vi.mock('./innertube', () => ({
  getInnertube: async () => calls.session.current,
  getSignedInnertube: async () => ({ name: 'signed' }),
  renewAnonymousSession: calls.renew,
}));
vi.mock('./premium', () => ({ premiumRouteActive: () => false }));
vi.mock('./resolver', async (original) => ({
  ...(await original<typeof import('./resolver')>()),
  excludeClient: calls.excludeClient,
  resolvePlayer: calls.resolvePlayer,
}));

const shaka = (await import('shaka-player/dist/shaka-player.compiled')).default;
const { YouTubeEngine } = await import('./engine');
const { useAddons } = await import('@/addons/store');
const { useUpgrades } = await import('@/addons/upgrade');

const shakaError = (code: number, ...data: unknown[]) => new (shaka.util.Error as unknown as new (code: number, data: unknown[]) => Error)(code, data);
const refusal = () => shakaError(1001, 'url', 403);
const empty = () => shakaError(1002, 'Empty response with no redirect information');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The clients that would still answer, as the resolver keeps them: VISIONOS with direct URLs, the web ones over SABR. */
let clients: string[] = [];
let engines: InstanceType<typeof YouTubeEngine>[] = [];

beforeEach(() => {
  clients = ['VISIONOS', 'YTMUSIC', 'WEB', 'MWEB'];
  calls.session.current = { name: 'first' };
  calls.excludeClient.mockReset().mockImplementation((_id: string, client: string) => void (clients = clients.filter((c) => c !== client)));
  calls.resolvePlayer.mockReset().mockImplementation(async (yt: unknown, videoId: string, skip: Set<string>) => {
    const client = clients.find((c) => !skip.has(c));
    if (!client) throw new Error('No YouTube client would play this track');
    return { client, videoId, signed: false, yt, info: { basic_info: { duration: 200 }, streaming_data: { adaptive_formats: client === 'VISIONOS' ? [{ has_audio: true, url: 'u' }] : [] } } };
  });
  calls.renew.mockReset().mockImplementation(async () => (calls.session.current = { name: 'renewed' }));
});
afterEach(async () => {
  for (const engine of engines) await engine.stop();
  engines = [];
});

const ranges = (...held: [number, number][]) => ({ length: held.length, start: (i: number) => held[i]![0], end: (i: number) => held[i]![1] }) as TimeRanges;

function setUp({ readyState = 4, onLoad = async () => {} }: { readyState?: number; onLoad?: (n: number) => Promise<void> } = {}) {
  const audio = {
    currentTime: 0,
    duration: 200,
    paused: false,
    muted: false,
    readyState,
    ended: false,
    buffered: ranges(),
    play: async () => {},
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const engine = new YouTubeEngine(audio as unknown as HTMLAudioElement);
  engines.push(engine);
  let loads = 0;
  const player = {
    unload: async () => {},
    getVariantTracks: () => [],
    load: vi.fn((_uri: string, at: number) => {
      audio.currentTime = at;
      return onLoad(++loads);
    }),
  };
  Object.assign(engine, { ensurePlayer: async () => player, directManifest: async () => '', sabrManifest: async () => '' });
  const inner = engine as unknown as {
    onShakaError: (error: unknown) => void;
    swapIn: (videoId: string, meta: unknown, stream: unknown) => Promise<string>;
  };
  const fatal = (engine.onFatal = vi.fn());
  const recovered = (engine.onRecovered = vi.fn());
  /** The buffer ends [ahead] seconds after the playhead. */
  const buffer = (ahead: number) => (audio.buffered = ranges([0, audio.currentTime + ahead]));
  return { engine, audio, player, inner, fatal, recovered, buffer };
}
const askedOn = () => calls.resolvePlayer.mock.calls.map(([yt]) => (yt as { name: string }).name);

it('asks the same client again on a new session when googlevideo refuses the anonymous one', async () => {
  const { engine } = setUp({ onLoad: async (n) => { if (n === 1) throw refusal(); } });
  const track = await engine.load('song');
  expect(track.client).toBe('VISIONOS');
  expect(askedOn()).toEqual(['first', 'renewed']);
  expect(calls.excludeClient).not.toHaveBeenCalled();
});

it('moves to the next client when there is no new session to be had', async () => {
  calls.renew.mockResolvedValue(null);
  const { engine } = setUp({ onLoad: async (n) => { if (n === 1) throw refusal(); } });
  expect((await engine.load('song')).client).toBe('YTMUSIC');
  expect(calls.renew).toHaveBeenCalledTimes(1);
  expect(calls.excludeClient).toHaveBeenCalledWith('song', 'VISIONOS', expect.any(String), false);
});

it.each([
  ['before any audio came, without waiting out the timeout', 0],
  ['though its first seconds came', 4],
])('hears of a refusal while it is still loading, %s', async (_, readyState) => {
  const held = deferred<void>();
  const { engine, inner, player, audio } = setUp({ readyState, onLoad: (n) => (n === 1 ? held.promise : Promise.resolve()) });
  const loaded = engine.load('song');
  await vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(1));
  inner.onShakaError(refusal());
  held.resolve();
  await vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(2));
  audio.readyState = 4;
  if (readyState === 4) expect((await loaded).client).toBe('VISIONOS');
  else void loaded.catch(() => {});
  expect(askedOn()).toEqual(['first', 'renewed']);
});

it('picks the song up where it was, on a new session, when refused mid-song', async () => {
  const { engine, inner, player, audio, recovered } = setUp();
  await engine.load('song');
  audio.currentTime = 59;
  inner.onShakaError(refusal());
  inner.onShakaError(refusal());
  await vi.waitFor(() => expect(recovered).toHaveBeenCalledTimes(1));
  expect(player.load.mock.calls.map(([, at]) => at)).toEqual([0, 59]);
  expect(recovered.mock.calls[0]![0]).toMatchObject({ client: 'VISIONOS' });
  expect(calls.renew).toHaveBeenCalledTimes(1);
  expect(calls.excludeClient).not.toHaveBeenCalled();
});

it('starts nothing once the song was stopped while a new session was made', async () => {
  const session = deferred<unknown>();
  calls.renew.mockReturnValue(session.promise);
  const { engine, inner, player, fatal, recovered } = setUp();
  await engine.load('song');
  inner.onShakaError(refusal());
  await engine.stop();
  session.resolve({ name: 'renewed' });
  await settle();
  expect(player.load).toHaveBeenCalledTimes(1);
  expect(fatal).not.toHaveBeenCalled();
  expect(recovered).not.toHaveBeenCalled();
});

it('gives up on a SABR stream that ran dry, client by client, and then says so once', async () => {
  clients = ['YTMUSIC', 'WEB', 'MWEB'];
  const { engine, inner, player, audio, buffer, fatal } = setUp();
  await engine.load('song');
  audio.currentTime = 59;
  buffer(0.2);
  for (const count of [2, 3]) {
    for (let n = 0; n < 4; n++) inner.onShakaError(empty());
    await vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(count));
    await settle();
  }
  expect(fatal).not.toHaveBeenCalled();
  for (let n = 0; n < 20; n++) inner.onShakaError(empty());
  await vi.waitFor(() => expect(fatal).toHaveBeenCalled());
  await settle();
  expect(fatal).toHaveBeenCalledTimes(1);
  expect(calls.excludeClient.mock.calls.map(([, client]) => client)).toEqual(['YTMUSIC', 'WEB', 'MWEB']);
  expect(player.load.mock.calls.map(([, at]) => at)).toEqual([0, 59, 59]);
});

it.each([
  ['there is still audio to play', (s: ReturnType<typeof setUp>) => void s.buffer(20)],
  ['the song is at its end', (s: ReturnType<typeof setUp>) => ((s.audio.currentTime = 199.5), void s.buffer(0.5))],
  ['the computer is offline', (s: ReturnType<typeof setUp>) => (s.buffer(0), void vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false))],
])('leaves a failing SABR stream to its retries while %s', async (_, state) => {
  clients = ['YTMUSIC', 'WEB'];
  const player = setUp();
  await player.engine.load('song');
  state(player);
  for (let n = 0; n < 12; n++) player.inner.onShakaError(empty());
  await settle();
  vi.restoreAllMocks();
  expect(player.player.load).toHaveBeenCalledTimes(1);
  expect(calls.excludeClient).not.toHaveBeenCalled();
});

it.each([
  ['a later stretch', [[0, 30.2], [120, 150]]],
  ['the song’s last stretch', [[0, 30.2], [170, 200]]],
  ['later stretches only', [[60, 80], [120, 150]]],
] as [string, [number, number][]][])('gives up on a stream that ran dry where the listener went back to, with %s still buffered', async (_, held) => {
  clients = ['YTMUSIC', 'WEB'];
  const { engine, inner, player, audio } = setUp();
  await engine.load('song');
  audio.currentTime = 30;
  audio.buffered = ranges(...held);
  for (let n = 0; n < 4; n++) inner.onShakaError(empty());
  await vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(2));
  expect(calls.excludeClient).toHaveBeenCalledWith('song', 'YTMUSIC', expect.any(String), false);
  expect(player.load.mock.calls[1]![1]).toBe(30);
});

it('plays what is buffered around the playhead, whatever else is', async () => {
  clients = ['YTMUSIC', 'WEB'];
  const { engine, inner, player, audio } = setUp();
  await engine.load('song');
  audio.currentTime = 30;
  audio.buffered = ranges([0, 10], [25, 50], [120, 150]);
  for (let n = 0; n < 12; n++) inner.onShakaError(empty());
  await settle();
  expect(player.load).toHaveBeenCalledTimes(1);
});

it('does not hold the failures of one place against another the listener went back to', async () => {
  clients = ['YTMUSIC', 'WEB'];
  const { engine, inner, player, audio } = setUp();
  await engine.load('song');
  audio.buffered = ranges([0, 30.2], [120, 150]);
  for (const at of [149.8, 30]) {
    audio.currentTime = at;
    for (let n = 0; n < 3; n++) inner.onShakaError(empty());
  }
  await settle();
  expect(player.load).toHaveBeenCalledTimes(1);
});

it('leaves the anonymous session alone when it is a SABR stream that is refused while loading', async () => {
  clients = ['YTMUSIC', 'WEB'];
  const { engine } = setUp({ onLoad: async (n) => { if (n === 1) throw refusal(); } });
  expect((await engine.load('song')).client).toBe('WEB');
  expect(calls.renew).not.toHaveBeenCalled();
  expect(calls.excludeClient).toHaveBeenCalledWith('song', 'YTMUSIC', expect.any(String), false);
});

it('counts anew once the stream delivers again', async () => {
  clients = ['YTMUSIC', 'WEB'];
  const { engine, inner, player, audio, buffer } = setUp();
  await engine.load('song');
  for (let round = 0; round < 4; round++) {
    audio.currentTime += 10;
    buffer(0.5);
    for (let n = 0; n < 3; n++) inner.onShakaError(empty());
  }
  await settle();
  expect(player.load).toHaveBeenCalledTimes(1);
});

it('keeps an upgrade AutoMix has no room for, and looks again once the deck plays alone', async () => {
  const { engine, inner, player } = setUp();
  await engine.load('song', { autoplay: false, prefetch: true });
  const meta = { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null };
  Object.assign(engine, { onYouTube: { videoId: 'song', meta, kbps: 141 } });
  const startAddonStream = vi.fn();
  const secondLook = vi.fn(async () => true);
  Object.assign(engine, { startAddonStream, secondLook });
  engine.onMergeSource = async () => 'deferred';
  const stream = { url: 'https://cdn.example.com/a.flac', configId: 'tidal', sourceName: 'Tidal', format: { codec: 'flac', container: 'flac', lossless: true } };
  expect(await inner.swapIn('song', meta, stream)).toBe('deferred');
  expect(startAddonStream).not.toHaveBeenCalled();
  expect(player.load).toHaveBeenCalledTimes(1);
  engine.promotePrefetched();
  expect(secondLook).toHaveBeenCalledTimes(1);
  expect(await (secondLook.mock.calls[0] as unknown[])[3]).toBe(stream);
});

it.each([
  ['deferred', 'deferred', null],
  ['nothing', false, 'song'],
] as const)('says there is nothing better only when nothing was found (%s)', async (found, answer, noted) => {
  const { engine } = setUp();
  await engine.load('song');
  const meta = { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null };
  const stream = { url: 'https://cdn.example.com/a.flac', configId: 'tidal', sourceName: 'Tidal', format: { codec: 'flac', container: 'flac', lossless: true } };
  useAddons.setState({ loaded: true, playFromAddons: true });
  useUpgrades.setState({ noBetter: null });
  Object.assign(engine, { onYouTube: { videoId: 'song', meta, kbps: 141 }, findBetter: async () => (found === 'deferred' ? stream : null) });
  engine.onMergeSource = async () => 'deferred';
  expect(await engine.upgradeNow()).toBe(answer);
  expect(useUpgrades.getState().noBetter?.videoId ?? null).toBe(noted);
});

it.each([
  ['goes on looking for a better copy after a refusal in the first seconds', ['song'], null, 1],
  ['keeps the look a restored song has waiting for Play', [], 'song', 0],
  ['does not start one that was not under way', [], null, 0],
] as const)('%s', async (_, upgrading, waiting, looks) => {
  const { engine, inner } = setUp();
  await engine.load('song');
  const meta = { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null };
  const secondLook = vi.fn(async () => true);
  Object.assign(engine, { secondLook, onYouTube: { videoId: 'song', meta, kbps: 141 }, deferredSecondLook: waiting && { videoId: 'song', meta, kbps: 141, inFlight: null } });
  useUpgrades.setState({ upgrading: [...upgrading] });
  const recovered = vi.fn();
  engine.onRecovered = recovered;
  inner.onShakaError(refusal());
  await vi.waitFor(() => expect(recovered).toHaveBeenCalled());
  await settle();
  expect(secondLook).toHaveBeenCalledTimes(looks);
  Object.assign(engine, { onYouTube: { videoId: 'song', meta, kbps: 141 } });
  engine.promotePrefetched();
  expect(secondLook).toHaveBeenCalledTimes(waiting ? 1 : looks);
});

const songMeta = { title: 'Song', artist: 'Artist', album: null, durationSec: 200, artworkUrl: null };
const lossless = { url: 'https://cdn.example.com/a.flac', configId: 'tidal', sourceName: 'Tidal', format: { codec: 'flac', container: 'flac', lossless: true } };

describe('the look for a better copy, once its song is loaded anew', () => {
  /** A look that has found a copy, on an engine playing YouTube's own; the next look never ends. */
  async function looking(outcome: 'busy' | 'cutover', onLoad?: (n: number) => Promise<void>) {
    const it = setUp({ onLoad });
    await it.engine.load('song');
    useAddons.setState({ loaded: true, playFromAddons: true });
    useUpgrades.setState({ upgrading: [] });
    const findBetter = vi.fn(() => new Promise<unknown>(() => {})).mockResolvedValueOnce(lossless);
    Object.assign(it.engine, { findBetter, onYouTube: { videoId: 'song', meta: songMeta, kbps: 141 } });
    const merge = vi.fn(async () => outcome);
    it.engine.onMergeSource = merge;
    const inner = it.engine as unknown as { secondLook: (...args: unknown[]) => Promise<unknown> };
    const look = inner.secondLook('song', songMeta, 141, null, false);
    await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(1));
    return { ...it, findBetter, look };
  }
  const upgrading = () => useUpgrades.getState().upgrading;

  it('is not said to be over by the one before it, which was waiting to try again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { inner, look, findBetter } = await looking('busy');
      await vi.advanceTimersByTimeAsync(500);
      inner.onShakaError(refusal());
      await vi.advanceTimersByTimeAsync(100);
      expect(findBetter).toHaveBeenCalledTimes(2);
      expect(upgrading()).toEqual(['song']);
      expect(await Promise.race([look, vi.advanceTimersByTimeAsync(0).then(() => 'still waiting')])).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(upgrading()).toEqual(['song']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is over at once when another song comes while the copy is being put on this deck', async () => {
    const { engine, player, look } = await looking('cutover', (n) => (n === 2 ? new Promise(() => {}) : Promise.resolve()));
    await vi.waitFor(() => expect(player.load).toHaveBeenCalledTimes(2));
    expect(upgrading()).toEqual(['song']);
    await engine.load('next');
    expect(upgrading()).toEqual([]);
    void look;
  });
});

it.each([
  ['alone', []],
  ['with a better copy still looked for', ['song']],
])('a refused stream loaded anew %s stays off exclusive output where it was', async (_, upgrading) => {
  const { engine, inner } = setUp();
  await engine.load('song', { allowExclusive: false });
  Object.assign(engine, { secondLook: async () => true, onYouTube: { videoId: 'song', meta: songMeta, kbps: 141 } });
  useUpgrades.setState({ upgrading });
  const load = vi.spyOn(engine, 'load');
  inner.onShakaError(refusal());
  await vi.waitFor(() => expect(load).toHaveBeenCalledWith('song', expect.objectContaining({ allowExclusive: false })));
});
