// @vitest-environment happy-dom
// The player and its engine are the real ones. Shaka, the elements, the servers and the exclusive output are made up,
// and take their time over everything: whatever the page could draw meanwhile is looked at every 10 ms.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedAddonStream } from '@/addons/resolve';
import type { Track } from '@/data/music/types';

const world = vi.hoisted(() => ({
  /** What the lookups for a lossless copy answer, in turn; nothing once they run out. */
  answers: [] as unknown[],
  /** They answer without asking anybody. */
  known: false,
  exclusive: false,
  exclusiveSec: 201.5,
  /** Addresses that will not play. */
  dead: new Set<string>(),
  engines: [] as unknown[],
}));
const later = vi.hoisted(() => <T,>(ms: number, value?: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value as T), ms)));

vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    polyfill: { installAll: () => {} },
    net: { NetworkingEngine: { PluginPriority: {}, registerScheme: () => {}, unregisterScheme: () => {} }, HttpFetchPlugin: {} },
    util: { Error: Object.assign(class {}, { Severity: { CRITICAL: 2 }, Category: { NETWORK: 1 }, Code: { BAD_HTTP_STATUS: 1001, HTTP_ERROR: 1002 } }) },
  },
}));
vi.mock('idb', () => ({ openDB: async () => ({ getAll: async () => [], get: async () => undefined, put: async () => {}, delete: async () => {} }) }));
vi.mock('@/config', async (original) => ({ config: { ...(await original<typeof import('@/config')>()).config, desktop: true } }));
vi.mock('@/addons/resolve', () => ({
  addonStreamFor: () => (world.known ? Promise.resolve(world.answers.shift() ?? null) : later(5, world.answers.shift() ?? null)),
  clearAddonLookups: () => {},
  isAddonKey: () => false,
  warmAddonSearch: async () => {},
}));
vi.mock('@/addons/store', async (original) => ({ ...(await original<typeof import('@/addons/store')>()), activeAddons: () => [{ id: 'x' }], ensureAddonsLoaded: async () => {} }));
vi.mock('@/playback/exclusiveTransport', () => {
  const opened = () => later(40, { ok: true, state: { durationSec: world.exclusiveSec, clockFlowing: true } });
  return {
    clearExclusiveFallbackReason: () => {},
    getExclusiveFallbackReason: () => null,
    isEligibleAddonStreamForExclusive: () => true,
    isExclusiveAudioRequested: async () => world.exclusive,
    openExclusivePreparedPayload: opened,
    prepareExclusiveAddonPayload: () => later(60, {}),
    releaseExclusiveSession: async () => {},
    setActiveExclusivePlayhead: () => {},
    startExclusiveForAddon: opened,
  };
});
vi.mock('@/playback/youtube/botguard', () => ({ botguard: { init: async () => {}, mint: async () => undefined } }));
vi.mock('@/playback/youtube/innertube', () => ({ getInnertube: async () => ({}), getSignedInnertube: async () => ({}), renewAnonymousSession: async () => null }));
vi.mock('@/playback/youtube/resolver', async (original) => ({
  ...(await original<typeof import('@/playback/youtube/resolver')>()),
  resolvePlayer: async (_yt: unknown, videoId: string) => ({
    client: 'VISIONOS', videoId, signed: false, yt: {},
    info: { toDash: async () => 'mpd', basic_info: { duration: 200 }, streaming_data: { adaptive_formats: [{ has_audio: true, url: 'u' }] } },
  }),
}));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo: () => {} }));
vi.mock('@/data/music/api', () => ({ fetchAudioVersion: vi.fn(), fetchRadio: () => new Promise(() => {}) }));
vi.mock('@/playback/youtube/engine', async (original) => {
  const actual = await original<typeof import('@/playback/youtube/engine')>();
  class Watched extends actual.YouTubeEngine {
    constructor(audio: HTMLAudioElement) {
      super(audio);
      world.engines.push(this);
      Object.assign(this, { ensurePlayer: async () => shakaOver(audio as never) });
    }
  }
  return { ...actual, YouTubeEngine: Watched };
});

/** An element that knows which sound it holds. It is heard before it says it can play. */
class FakeAudio extends EventTarget {
  sound: string | null = null;
  currentTime = 0;
  duration = NaN;
  paused = true;
  muted = false;
  ended = false;
  seeking = false;
  volume = 1;
  playbackRate = 1;
  readyState = 0;
  buffered = { length: 0 };
  play = async () => {
    this.paused = false;
    this.dispatchEvent(new Event('play'));
  };
  pause = () => {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  };
  load() {}
  removeAttribute() {}
  setAttribute() {}
}
const empty = (audio: FakeAudio) => Object.assign(audio, { sound: null, currentTime: 0, duration: NaN, paused: true, readyState: 0 });
const shakaOver = (audio: FakeAudio) => ({
  unload: async () => void empty(audio),
  getMediaElement: () => audio,
  getVariantTracks: () => [],
  seekRange: () => ({ end: 200 }),
  load: async (uri: string, startSec: number) => {
    await later(30);
    if (world.dead.has(uri)) throw new Error('HTTP 403');
    const lossless = /(\w+)-(\w+)\.flac/.exec(uri);
    Object.assign(audio, { sound: lossless ? `addon:${lossless[1]}:${lossless[2]}` : `yt:${SONG}`, currentTime: startSec, duration: lossless ? 201.5 : 200.2, readyState: 1 });
    setTimeout(() => {
      audio.readyState = 4;
      audio.dispatchEvent(new Event('canplay'));
    }, 50);
  },
});

import { QueryObserver } from '@tanstack/react-query';
import { unpin } from '@/addons/upgrade';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { line } from '@/lyrics/model';
import { getAudio, getPlayhead, revertToOriginal, upgradeQuality, usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { useAudioIdentity } from '../audioIdentity';
import { lyricsIdOf } from '../lyricsId';
import { setManualOffset, useSyncRecords } from '../store';
import { readAppliedOffset } from '../useEffectiveOffset';
import { startDeltas, type MeasureDelta } from './deltaRunner';

const { resetColdStartForTests } = await import('@/playback/youtube/engine'); // the player loads it on its first song, in no time that is made up

const SONG = 'songaaaaaaa';
const LINES = [line(10_000, 'one'), line(20_000, 'two')];
const LYRICS = lyricsIdOf(LINES)!;
const track: Track = { videoId: SONG, title: 'Song', artists: [{ name: 'Artist', id: null }], album: null, durationSec: 200, explicit: null, thumbnail: null, index: null, plays: null };
const copy = (configId: string, trackId: string) =>
  ({
    url: `https://cdn.test/${configId}-${trackId}.flac`,
    transport: null,
    format: { codec: 'flac', container: 'flac', kbps: 1411, sampleRateHz: 44100, bitDepth: 16, lossless: true, isDolbyAtmos: false },
    durationSec: 200, configId, sourceName: configId, trackId, belowRequest: false,
  }) as ResolvedAddonStream;
const TIDAL = 'addon:tidal:1';
const QOBUZ = 'addon:qobuz:2';
/** What the words are moved by over each sound: they were right over YouTube's. */
const MOVED: Record<string, number> = { [`yt:${SONG}`]: 0, [TIDAL]: 1500, [QOBUZ]: -800 };

interface Inside {
  audio: FakeAudio;
  isExclusiveActive(): boolean;
  onMergeSource: unknown;
  onShakaError(error: unknown): void;
}
const front = () => (world.engines as Inside[]).find((e) => (e.audio as unknown) === getAudio())!;

/** What is heard at this moment, and what the words are moved by. */
const seen: { sound: string; movedMs: number; sec: number }[] = [];
let exclusiveSound = TIDAL;
function look() {
  const engine = front();
  if (!engine) return;
  const sound = engine.isExclusiveActive() ? exclusiveSound : engine.audio.paused ? null : engine.audio.sound;
  if (sound) seen.push({ sound, movedMs: readAppliedOffset(SONG, LYRICS).ms, sec: getPlayhead()!.sec });
}
/** Time passes, 10 ms at a time, and the page draws. */
async function pass(ms: number) {
  for (let i = 0; i < ms; i += 10) {
    await vi.advanceTimersByTimeAsync(10);
    for (const { audio } of world.engines as Inside[]) if (!audio.paused) audio.currentTime += 0.01;
    look();
  }
}
const mixed = () => seen.filter((s) => s.movedMs !== MOVED[s.sound]);
const sounds = () => seen.map((s) => s.sound).filter((s, i, all) => s !== all[i - 1]);

let unwatch = () => {};
let stopDeltas = () => {};
let closeView = () => {};
let clock = new Date('2027-06-01').getTime();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime((clock += 3 * 60 * 60_000)); // past the hour's limit of the test before
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('HTMLMediaElement', { HAVE_FUTURE_DATA: 3 });
  Object.assign(world, { answers: [], known: false, exclusive: false });
  world.dead.clear();
  exclusiveSound = TIDAL;
  const delta = (toAudio: string) => ({ toAudio, ms: MOVED[toAudio]!, confidence: 1, algo: 1, at: 1, verified: true });
  const manual = { ms: 0, baseMs: 0, epoch: 0, lyricsId: LYRICS, audioKey: `yt:${SONG}`, setAt: 1 };
  useSyncRecords.setState({ records: new Map([[SONG, { v: 1, trackKey: SONG, manual, deltas: [delta(TIDAL), delta(QOBUZ)] }]]) });
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } } as never);
  queryClient.setQueryData(['lyrics', SONG], { source: 'lrclib', label: 'L', lines: LINES, ttml: '', wordSynced: false, synced: true });
  closeView = new QueryObserver(queryClient, { queryKey: ['lyrics', SONG], queryFn: () => null, staleTime: Infinity }).subscribe(() => {});
  useUi.setState({ fullScreen: false, sidePanel: 'lyrics' });
});
afterEach(async () => {
  unwatch();
  closeView();
  stopDeltas();
  blendAgain();
  await Promise.all((world.engines as { stop(): Promise<void> }[]).map((e) => e.stop()));
  await vi.advanceTimersByTimeAsync(20_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The song, on YouTube's own sound, unless a copy is found at once. */
async function play() {
  usePlayer.getState().playTracks([track], 0, { title: 'List', type: 'playlist', id: 'PL' });
  await pass(600);
  expect(usePlayer.getState().nowPlaying?.videoId).toBe(SONG);
  seen.length = 0;
  look();
  // A view may also draw because the player's state changed.
  unwatch = usePlayer.subscribe(look);
}
const upgrade = async (stream: ResolvedAddonStream) => {
  world.answers = [stream];
  void upgradeQuality();
  await pass(1500);
};
/** Something else has the other deck, so that the engine cuts over on its own. */
let blendAgain = () => {};
function noBlend() {
  const engine = front();
  const { onMergeSource } = engine;
  engine.onMergeSource = null;
  blendAgain = () => void (engine.onMergeSource = onMergeSource);
}
const broken = () => front().onShakaError({ severity: 2, category: 1, code: 1002 });

describe('no frame has the place in one sound and the value of another', () => {
  it('when a lossless copy blends over the playing one', async () => {
    await play();
    await upgrade(copy('tidal', '1'));
    expect(sounds()).toEqual([`yt:${SONG}`, TIDAL]);
    expect(mixed()).toEqual([]);
  });

  it('when a playing song moves over to exclusive output', async () => {
    await play();
    world.exclusive = true;
    await upgrade(copy('tidal', '1'));
    expect(front().isExclusiveActive()).toBe(true);
    expect(sounds()).toEqual([`yt:${SONG}`, TIDAL]);
    expect(mixed()).toEqual([]);
  });

  it('when a song starts on exclusive output', async () => {
    Object.assign(world, { exclusive: true, known: true, answers: [copy('tidal', '1')] });
    unwatch = usePlayer.subscribe(look);
    seen.length = 0;
    usePlayer.getState().playTracks([track], 0, { title: 'List', type: 'playlist', id: 'PL' });
    await pass(1500);
    expect(front().isExclusiveActive()).toBe(true);
    expect(mixed()).toEqual([]);
    expect(sounds()).toEqual([TIDAL]);
  });

  it('when a copy is cut over to, which is heard before the engine says so', async () => {
    await play();
    noBlend();
    await upgrade(copy('tidal', '1'));
    expect(sounds()).toEqual([`yt:${SONG}`, TIDAL]);
    expect(mixed()).toEqual([]);
  });

  it('when the copy will not play and the next source does', async () => {
    await play();
    noBlend();
    world.dead.add('bitchord-media://cdn.test/tidal-1.flac');
    world.answers = [copy('tidal', '1'), copy('qobuz', '2')];
    void upgradeQuality();
    await pass(1500);
    expect(mixed()).toEqual([]);
  });

  it("when it is put back on YouTube's by hand", async () => {
    await play();
    await upgrade(copy('tidal', '1'));
    seen.length = 0;
    look();
    expect(revertToOriginal()).toBe(true);
    await pass(1500);
    expect(sounds()).toEqual([TIDAL, `yt:${SONG}`]);
    expect(mixed()).toEqual([]);
  });

  it.each<[string, () => unknown[], string]>([
    ['the same source, asked again', () => [copy('tidal', '1')], TIDAL],
    ['another source', () => [copy('qobuz', '2')], QOBUZ],
    ["YouTube's own sound", () => [], `yt:${SONG}`],
  ])('when the copy breaks and is picked up on %s', async (_name, answers, next) => {
    await play();
    await upgrade(copy('tidal', '1'));
    seen.length = 0;
    world.answers = answers();
    broken();
    await pass(1500);
    expect(seen.at(-1)!.sound).toBe(next);
    expect(mixed()).toEqual([]);
  });

  it('nor does the deck behind it say what is heard', async () => {
    await play();
    const back = (world.engines as Inside[]).find((e) => e !== front()) as unknown as { loadAddonStream(...a: unknown[]): Promise<unknown> };
    void back.loadAddonStream('songbbbbbbb', copy('qobuz', '9'), null, 0, false);
    await pass(300);
    expect(sounds()).toEqual([`yt:${SONG}`]);
    expect(mixed()).toEqual([]);
  });
});

describe('a switch never waits for a measurement', () => {
  /** How the upgrade goes, moment by moment, with [measure] started beside it. */
  async function run(how: 'blend' | 'cut' | 'exclusive', measure: MeasureDelta | null) {
    useSyncRecords.setState({ records: new Map([[SONG, { v: 1, trackKey: SONG, manual: { ms: 0, baseMs: 0, epoch: 0, lyricsId: LYRICS, audioKey: `yt:${SONG}`, setAt: 1 } }]]) });
    await play();
    if (measure) stopDeltas = startDeltas(measure);
    if (how === 'cut') noBlend();
    world.exclusive = how === 'exclusive';
    world.answers = [copy('tidal', '1')];
    const begun = Date.now();
    let took: number | null = null;
    let swapped: unknown;
    void upgradeQuality().then((result) => ([took, swapped] = [Date.now() - begun, result]));
    await pass(2000);
    return { took, swapped, seen: seen.map(({ sound, sec }) => [sound, sec]) };
  }

  describe.each(['blend', 'cut', 'exclusive'] as const)('%s', (how) => {
    it.each<[string, MeasureDelta]>([
      ['fails', async () => Promise.reject(new Error('refused'))],
      ['throws at once', () => { throw new Error('at once'); }],
      ['never answers', () => new Promise(() => {})],
      ['answers nothing', async () => null],
    ])('is the same to the millisecond when it %s', async (_name, broken) => {
      const plain = await run(how, null);
      expect(plain).toMatchObject({ swapped: true, took: expect.any(Number) });
      unwatch();
      blendAgain();
      await Promise.all((world.engines as { stop(): Promise<void> }[]).map((e) => e.stop()));
      world.exclusive = false;
      const measure = vi.fn(broken);
      expect(await run(how, measure)).toEqual(plain);
      expect(measure).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the first song since the app started, on YouTube at once and lossless a moment later', () => {
  /** The song as it was left the last time: moved by hand over YouTube's sound, by [ms], and no difference known. */
  function left(ms: number | null) {
    const manual = ms === null ? undefined : { ms, baseMs: 0, epoch: 0, lyricsId: LYRICS, audioKey: `yt:${SONG}`, setAt: 1 };
    useSyncRecords.setState({ records: new Map([[SONG, { v: 1, trackKey: SONG, manual }]]) });
  }
  /** Starts the song with a copy on its way, which takes over by itself. */
  async function coldStart(measure?: MeasureDelta) {
    resetColdStartForTests();
    unpin(SONG);
    for (const { audio } of world.engines as Inside[]) empty(audio); // whatever the test before left there
    useAudioIdentity.setState({ trackId: null, audioKey: null });
    usePlayer.setState({ nowPlaying: null, status: 'idle' });
    world.answers = [copy('tidal', '1')];
    if (measure) stopDeltas = startDeltas(measure);
    unwatch = usePlayer.subscribe(look);
    seen.length = 0;
    usePlayer.getState().playTracks([track], 0, { title: 'List', type: 'playlist', id: 'PL' });
    await pass(2500);
  }
  const moved = () => readAppliedOffset(SONG, LYRICS);
  /** What the words were moved by over [sound], every value once and in order. */
  const values = (sound: string) => seen.filter((s) => s.sound === sound).map((s) => s.movedMs).filter((ms, i, all) => ms !== all[i - 1]);
  const answersAfter = (ms: number) => vi.fn<MeasureDelta>(() => later(ms, { ms: 1500, confidence: 0.99 }));

  it('changes over with a known difference, and no frame has the one with the value of the other', async () => {
    await coldStart();
    expect(sounds()).toEqual([`yt:${SONG}`, TIDAL]);
    expect(mixed()).toEqual([]);
  });

  it('is measured once the lossless sound is in front; until then the value set by hand stays', async () => {
    left(300);
    const measure = answersAfter(8000);
    await coldStart(measure);
    expect(sounds()).toEqual([`yt:${SONG}`, TIDAL]);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(measure.mock.calls[0]![0]).toMatchObject({ trackId: SONG, audioKey: TIDAL });
    expect(moved()).toMatchObject({ ms: 300, song: { source: 'manual', notice: 'otherAudio' } });
    expect([values(`yt:${SONG}`), values(TIDAL)]).toEqual([[300], [300]]);

    await pass(8000);
    expect(moved()).toMatchObject({ ms: 1800, song: { source: 'manual', notice: null } });
    expect(values(TIDAL)).toEqual([300, 1800]);
    expect(useSyncRecords.getState().records.get(SONG)!.manual!.ms).toBe(300); // what was set is not rewritten
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('keeps the value set by hand when the difference cannot be told', async () => {
    left(300);
    await coldStart(async () => null);
    await pass(3000);
    expect(moved()).toMatchObject({ ms: 300, song: { notice: 'otherAudio' } });
  });

  it('keeps a value set over the lossless sound there, and moves it by the difference back on YouTube’s', async () => {
    left(null);
    await coldStart(answersAfter(3000));
    setManualOffset(SONG, 2000, { audioKey: TIDAL, lyricsId: LYRICS });
    await pass(5000);
    expect(moved().ms).toBe(2000);
    seen.length = 0;
    expect(revertToOriginal()).toBe(true);
    await pass(1500);
    expect(sounds()).toEqual([TIDAL, `yt:${SONG}`]);
    expect([values(TIDAL), values(`yt:${SONG}`)]).toEqual([[2000], [500]]);
  });

  it('is known by its lossless sound from the first note when played again, without another measurement', async () => {
    left(300);
    const measure = answersAfter(500);
    await coldStart(measure);
    await pass(1000);
    expect(usePlayer.getState().nowPlaying).toMatchObject({ videoId: SONG, stream: { mode: 'addon', client: 'tidal' } });
    Object.assign(world, { known: true, answers: [copy('tidal', '1')] });
    await Promise.all((world.engines as { stop(): Promise<void> }[]).map((e) => e.stop()));
    seen.length = 0;
    usePlayer.getState().playTracks([track], 0, { title: 'List', type: 'playlist', id: 'PL' });
    await pass(1500);
    expect(sounds()).toEqual([TIDAL]);
    expect(values(TIDAL)).toEqual([1800]);
    expect(usePlayer.getState().nowPlaying).toMatchObject({ videoId: SONG, stream: { mode: 'addon', client: 'tidal' } });
    expect(measure).toHaveBeenCalledTimes(1);
  });
});
