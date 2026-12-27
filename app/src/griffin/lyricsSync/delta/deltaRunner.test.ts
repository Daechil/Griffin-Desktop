// @vitest-environment happy-dom
// The player's state, the lyrics cache, the records and the gate are the real ones; time and what a measurement hears are not.
import { MUZO_ENDPOINT } from '@bitchord/shared/griffin/muzo';
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { world, VERIFIED } = vi.hoisted(() => ({
  VERIFIED: { enabled: true, verified: true, refusedUntilMs: null },
  world: {
    bytes: new Map<string, Promise<unknown>>(),
    /** Every row written to the disk. */
    disk: [] as unknown[],
    heads: { youtube: vi.fn(), lossless: vi.fn() },
    byKey: vi.fn(),
    /** What the page asks the app's main process for. */
    app: { stream: vi.fn(), muzoResolveStream: vi.fn() },
  },
}));
vi.mock('@/desktop', async (original) => ({
  ...(await original<object>()),
  desktop: { griffinLossless: { ...world.app, onChange: () => () => {}, onNotice: () => () => {}, snapshot: async () => ({ providers: { tidal: VERIFIED, qobuz: VERIFIED } }) } },
}));
vi.mock('idb', () => ({
  openDB: async () => ({ getAll: async () => [], get: async () => undefined, put: async (_s: string, v: unknown) => void world.disk.push(structuredClone(v)), delete: async () => void world.disk.push(null) }),
}));
vi.mock('@/playback/automix/analysis/analyzer', () => ({ analyzer: { bytes: world.bytes } }));
vi.mock('./headDecode', () => ({ youtubeHead: world.heads.youtube, losslessHead: world.heads.lossless }));
vi.mock('@/addons/resolve', async (original) => ({ ...(await original<typeof import('@/addons/resolve')>()), streamForKey: world.byKey }));

import { trackKey, type ResolvedAddonStream } from '@/addons/resolve';
import { useAddons } from '@/addons/store';
import { useConnect } from '@/connect/session';
import { queryClient } from '@/lib/queryClient';
import { line, type LyricLine } from '@/lyrics/model';
import { useKaraoke } from '@/playback/karaoke/store';
import type { LoadedTrack } from '@/playback/youtube/engine';
import { setRemoteHooks, usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { noteAudioSource, noteStartingSource } from '../audioIdentity';
import { lyricsIdOf } from '../lyricsId';
import { modelGate } from '../modelGate';
import type { AudioDelta, AutoSync, ManualSync, SongSyncRecord } from '../offsets';
import { startRunner } from '../runner';
import { songRecord, syncStoreSaved, useAutoSync, useSyncRecords } from '../store';
import { readAppliedOffset } from '../useEffectiveOffset';
import { DELTA_ALGO, measureDelta, startDeltas, takeIn, type DeltaJob, type MeasureDelta } from './deltaRunner';
import { ENVELOPE_RATE, envelopeOf } from './envelope';
import { song } from './testSounds';

const [A, B] = ['songaaaaaaa', 'songbbbbbbb'];
const LINES = [line(10_000, 'zebra lantern'), line(20_000, 'zebra lantern')];
const LYRICS = lyricsIdOf(LINES)!;
const TIDAL = 'addon:lossless:tidal:1';

const loaded = (videoId: string, addon: LoadedTrack['addon'], mode = addon ? 'addon' : 'direct') => ({ videoId, addon, stream: { mode } }) as LoadedTrack;
const tidal = { configId: 'lossless:tidal', name: 'Tidal', trackId: '1' };
const stream = { url: 'https://cdn.test/a.flac?token=hush', transport: null, format: { kbps: 1000 }, ...tidal, sourceName: 'Tidal' } as unknown as ResolvedAddonStream;

/** The song goes on as [videoId], with nothing heard of it yet. */
const goTo = (videoId: string) => usePlayer.setState({ status: 'playing', nowPlaying: { videoId, title: 'T', artist: 'A', artworkUrl: null, durationSec: 200, streamInfo: null } as never });
const onYouTube = (videoId = A, sec = 200.2) => noteAudioSource(loaded(videoId, null), sec);
const onLossless = (sec = 200.9, videoId = A, trackId = '1') => noteAudioSource(loaded(videoId, { ...tidal, trackId }), sec);
/** The song from its beginning again, as another playing. */
function playAgain(videoId = A) {
  goTo(B);
  goTo(videoId);
  onYouTube(videoId);
}

let closeViews: (() => void)[] = [];
function showLyrics(videoId: string, lines: LyricLine[] = LINES, synced = true) {
  queryClient.setQueryData(['lyrics', videoId], { source: 'lrclib', label: 'L', lines, ttml: '', wordSynced: false, synced });
  closeViews.push(new QueryObserver(queryClient, { queryKey: ['lyrics', videoId], queryFn: () => null, staleTime: Infinity }).subscribe(() => {}));
}

const manual = (over: Partial<ManualSync> = {}): ManualSync => ({ ms: 0, baseMs: 0, epoch: 0, lyricsId: LYRICS, audioKey: `yt:${A}`, setAt: 1, ...over });
const auto = (over: Partial<AutoSync> = {}): AutoSync => ({ ms: 340, audioKey: `yt:${A}`, lyricsId: LYRICS, algo: 1, kind: 'constant', state: 'applied', confidence: 0.9, at: 1, ...over });
const delta = (ms: number, over: Partial<AudioDelta> = {}): AudioDelta => ({ toAudio: TIDAL, ms, confidence: 0.97, algo: DELTA_ALGO, at: 1, verified: false, ...over });
const keep = (record: Partial<SongSyncRecord>, trackKey = A) => useSyncRecords.setState((s) => ({ records: new Map(s.records).set(trackKey, { v: 1, trackKey, ...record }) }));
const movedMs = () => readAppliedOffset(A, LYRICS).ms;
const deltas = () => songRecord(A)?.deltas;

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** A measurement that finds [ms] after [takes]. */
const finding = (ms: number | null, takes = 3000) =>
  vi.fn<MeasureDelta>((_job: DeltaJob, signal) => new Promise((resolve, reject) => {
    setTimeout(() => resolve(ms === null ? null : { ms, confidence: 0.97 }), takes);
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
let stop = () => {};
function start<T extends MeasureDelta>(measure: T): T {
  stop();
  stop = startDeltas(measure);
  return measure;
}

let clock = new Date('2027-06-01').getTime();
let charging = true;
beforeEach(async () => {
  vi.useFakeTimers();
  clock += 3 * 60 * 60_000; // nothing of the test before counts any more
  vi.setSystemTime(clock);
  charging = true;
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { getBattery: async () => ({ get charging() { return charging; } }) }));
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} }); // Karaoke's
  world.bytes.clear();
  world.disk.length = 0;
  world.byKey.mockReset().mockResolvedValue(null);
  for (const asked of Object.values(world.app)) asked.mockReset().mockResolvedValue(null);
  useAddons.setState({ sources: [] });
  useSyncRecords.setState({ records: new Map() });
  useAutoSync.setState({ on: true });
  useKaraoke.setState({ on: false });
  useUi.setState({ fullScreen: false, sidePanel: 'lyrics', fullScreenPanel: null });
  showLyrics(A);
  goTo(B);
  goTo(A);
  onYouTube();
});
afterEach(async () => {
  stop();
  setRemoteHooks(null);
  useAutoSync.setState({ on: false });
  await wait(120_000);
  for (const close of closeViews.splice(0)) close();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the difference is measured', () => {
  it.each<[string, Partial<SongSyncRecord>]>([
    ['set by hand', { manual: manual({ ms: 300 }) }],
    ['set by hand to 0', { manual: manual() }],
    ['that is automatic and in force', { auto: auto() }],
  ])('at the very moment the sound changes, for a song with a value %s', (_name, record) => {
    keep(record);
    const measure = start(finding(1500));
    expect(measure).not.toHaveBeenCalled(); // YouTube's own sound
    onLossless();
    expect(measure).toHaveBeenCalledExactlyOnceWith({ trackId: A, audioKey: TIDAL, addon: tidal, playedSec: 200.9 }, expect.any(AbortSignal));
  });

  it("at once where the analyzer already holds YouTube's own sound", async () => {
    world.bytes.set(A, Promise.resolve({ origin: 'youtube' }));
    const measure = start(finding(1500));
    onLossless();
    await wait(1000);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<SongSyncRecord>, (() => void)?]>([
    ['with no value', {}],
    ['with a result that was only written down', { auto: auto({ state: 'recorded' }) }],
    ['with a value for other lyrics', { auto: auto({ lyricsId: 'other' }) }],
    ['while automatic values are off', { auto: auto() }, () => useAutoSync.setState({ on: false })],
    ['while the analyzer holds a downloaded file', {}, () => world.bytes.set(A, Promise.resolve({ origin: 'local' }))],
    ['while the analyzer could not get the sound', {}, () => world.bytes.set(A, Promise.reject(new Error('refused')))],
  ])('only after more than 30 s of listening %s', async (_name, record, given) => {
    keep(record);
    given?.();
    const measure = start(finding(1500));
    onLossless();
    await wait(30_000);
    expect(measure).not.toHaveBeenCalled();
    await wait(1500);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('by the time it was heard, not by how long it was paused', async () => {
    const measure = start(finding(1500));
    onLossless();
    await wait(20_000);
    usePlayer.setState({ status: 'paused' });
    await wait(60_000);
    expect(measure).not.toHaveBeenCalled();
    usePlayer.setState({ status: 'playing' });
    await wait(12_000);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('once the lyrics are opened, if they were not', async () => {
    keep({ manual: manual() });
    useUi.setState({ sidePanel: null });
    const measure = start(finding(1500));
    onLossless();
    await wait(5000);
    expect(measure).not.toHaveBeenCalled();
    useUi.setState({ sidePanel: 'lyrics' });
    await wait(1000);
    expect(measure).toHaveBeenCalledTimes(1);
  });
});

describe('nothing is measured', () => {
  it.each<[string, () => void]>([
    ['while no lyrics view is open', () => useUi.setState({ sidePanel: 'up-next' })],
    ['for lyrics without times', () => showLyrics(A, LINES, false)],
    ['while Karaoke is on', () => useKaraoke.setState({ on: true })],
    ['while a phone plays', () => setRemoteHooks({ active: () => true } as never)],
    ["while the analyzer rests after a failure", () => modelGate.rest(10 * 60_000)],
    ['once the difference is known for good', () => keep({ manual: manual(), deltas: [delta(1500, { verified: true })] })],
  ])('%s', async (_name, given) => {
    keep({ manual: manual() });
    given();
    const measure = start(finding(1500));
    onLossless();
    await wait(90_000);
    expect(measure).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["over YouTube's own sound", () => onYouTube()],
    ['over a file on this computer', () => noteAudioSource(loaded(A, null, 'local'), 200)],
    ['of a song that is no YouTube video', () => (showLyrics('src:x::1'), goTo('src:x::1'), onLossless(200, 'src:x::1'))],
    ['of a song still being loaded', () => (goTo(B), showLyrics(B))],
  ])('%s', async (_name, sound) => {
    keep({ manual: manual() });
    const measure = start(finding(1500));
    sound();
    await wait(90_000);
    expect(measure).not.toHaveBeenCalled();
  });

  it('for a song whose automatic value the listener switched off, unless they set one by hand', async () => {
    keep({ autoOff: true, auto: auto() });
    const measure = start(finding(1500));
    onLossless();
    await wait(60_000);
    expect(measure).not.toHaveBeenCalled();
    keep({ autoOff: true, manual: manual() });
    await wait(1000);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('only to confirm a difference that no value of the song needs', async () => {
    keep({ deltas: [delta(1500)] });
    world.bytes.set(A, Promise.resolve({ origin: 'youtube' }));
    const measure = start(finding(1500));
    onLossless();
    await wait(90_000);
    expect(measure).not.toHaveBeenCalled();
  });

  it.each([[true, 30], [false, 10]])('past the hour’s limit, which the lyrics’ own measuring shares (plugged in: %s)', async (plugged, limit) => {
    charging = plugged;
    const lyricsMeasured = vi.fn(async () => 'result');
    const stopRunner = startRunner({ enabled: () => true, observing: true, measure: lyricsMeasured, keep: () => {} });
    const measure = start(finding(1500, 10));
    const twentyLines = Array.from({ length: 20 }, (_, i) => line(10_000 + i * 8000, 'zebra lantern'));
    for (let i = 0; i < 3; i++) {
      const id = `songvocal${i}0`;
      goTo(id);
      usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying!, stream: { mode: 'direct' } as never } }));
      onYouTube(id);
      showLyrics(id, twentyLines);
      await wait(32_000);
    }
    expect(lyricsMeasured).toHaveBeenCalledTimes(3);
    for (let i = 0; i < limit; i++) {
      const id = `songdelta${String(i).padStart(2, '0')}`;
      keep({ manual: manual() }, id);
      showLyrics(id);
      goTo(id);
      onLossless(200, id);
      await wait(1000);
    }
    expect(measure).toHaveBeenCalledTimes(limit - 3);
    stopRunner();
  });
});

describe('a measurement under way', () => {
  it.each<[string, () => void]>([
    ['the next song', () => goTo(B)],
    ["YouTube's own sound again", () => onYouTube()],
    ['another source', () => onLossless(200.9, A, '2')],
    ['a phone taking over', () => (setRemoteHooks({ active: () => true } as never), useConnect.setState({ snapshot: null }))],
    ['Karaoke', () => useKaraoke.setState({ on: true })],
  ])('ends at once with %s, and leaves nothing', async (_name, change) => {
    keep({ manual: manual() });
    const answers: ((found: { ms: number; confidence: number }) => void)[] = [];
    const measure = start(vi.fn<MeasureDelta>(() => new Promise((resolve) => answers.push(resolve)))); // deaf to its signal
    onLossless();
    change();
    expect(measure.mock.calls[0]![1].aborted).toBe(true);
    answers[0]!({ ms: 1500, confidence: 1 });
    await wait(100);
    expect(deltas()).toBeUndefined();
    await syncStoreSaved();
    expect(world.disk).toEqual([]);
  });

  it('is given up on after a minute', async () => {
    keep({ manual: manual() });
    const measure = start(vi.fn<MeasureDelta>(() => new Promise(() => {})));
    onLossless();
    await wait(59_000);
    expect(measure.mock.calls[0]![1].aborted).toBe(false);
    await wait(2000);
    expect(measure.mock.calls[0]![1].aborted).toBe(true);
    await wait(60_000);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it.each<[string, MeasureDelta]>([
    ['failed', async () => Promise.reject(new Error('https://media.test/?token=hush'))],
    ['found nothing', async () => null],
  ])('is not tried again in the same playing once it %s, and says no address', async (_name, measureOnce) => {
    keep({ manual: manual() });
    const said = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const measure = start(vi.fn<MeasureDelta>(measureOnce));
    onLossless();
    await wait(5000);
    onYouTube();
    onLossless();
    await wait(60_000);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(said.mock.calls)).not.toContain('hush');
    said.mockRestore();
    playAgain();
    onLossless();
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('is tried once more in the same playing when the sound was changed in the middle of it, and no more', async () => {
    keep({ manual: manual() });
    const measure = start(finding(1500));
    for (let i = 0; i < 4; i++) {
      onLossless();
      await wait(1000);
      onYouTube();
    }
    expect(measure).toHaveBeenCalledTimes(2);
    expect(deltas()).toBeUndefined();
  });

  it('never throws at whoever changed the sound', () => {
    keep({ manual: manual() });
    start(() => { throw new Error('at once'); });
    expect(() => onLossless()).not.toThrow();
  });
});

describe('what it finds', () => {
  it("moves words that were right over YouTube's sound by 1.5 s the moment it is written down", async () => {
    keep({ auto: auto({ ms: 0, kind: 'verified' }) });
    start(finding(1500));
    expect(movedMs()).toBe(0);
    onLossless();
    expect(movedMs()).toBe(0);
    await wait(2999);
    expect(movedMs()).toBe(0);
    await wait(1);
    expect(movedMs()).toBe(1500);
    expect(deltas()).toEqual([delta(1500, { at: Date.now() })]);
    onYouTube();
    expect(movedMs()).toBe(0);
  });

  it('moves a value set by hand as well, and with automatic values off', async () => {
    useAutoSync.setState({ on: false });
    keep({ manual: manual({ ms: -200 }) });
    start(finding(1500));
    onLossless();
    expect(movedMs()).toBe(-200);
    await wait(3000);
    expect(movedMs()).toBe(1300);
  });

  it('is in memory before it is on the disk, which gets numbers and ids only', async () => {
    keep({ manual: manual() });
    start(finding(1500));
    onLossless();
    vi.advanceTimersByTime(3000);
    await vi.waitFor(() => expect(deltas()).toHaveLength(1));
    await syncStoreSaved();
    expect(world.disk).toEqual([songRecord(A)]);
    expect(Object.keys(deltas()![0]!).sort()).toEqual(['algo', 'at', 'confidence', 'ms', 'toAudio', 'verified']);
  });
});

describe('an automatic value while the difference is unknown', () => {
  /** What the words are moved by, a second apart, from the change of sound on. */
  async function after(seconds: number) {
    const moved = [movedMs()];
    for (let i = 0; i < seconds; i++) {
      await wait(1000);
      moved.push(movedMs());
    }
    return moved;
  }
  beforeEach(() => keep({ auto: auto() }));

  it('holds from the first moment while it is being measured, then gives way to the answer', async () => {
    start(finding(1500, 2500));
    expect(movedMs()).toBe(340);
    onLossless();
    expect(await after(4)).toEqual([340, 340, 340, 1840, 1840]);
  });

  it('holds for 20 s at most, though the answer still counts when it comes', async () => {
    start(finding(1500, 25_500));
    onLossless();
    const moved = await after(27);
    expect(moved.slice(0, 20)).toEqual(Array(20).fill(340));
    expect(moved.slice(20, 26)).toEqual(Array(6).fill(0));
    expect(moved.slice(26)).toEqual([1840, 1840]);
  });

  it('rests as soon as measuring fails', async () => {
    start(finding(null, 2500));
    onLossless();
    expect(await after(4)).toEqual([340, 340, 340, 0, 0]);
  });

  it('is never written down as held', async () => {
    start(finding(null, 2500));
    onLossless();
    await wait(1000);
    expect(songRecord(A)).toEqual({ v: 1, trackKey: A, auto: auto() });
    await syncStoreSaved();
    expect(world.disk).toEqual([]);
  });

  it.each<[string, number, boolean]>([
    ['1.0 s longer', 201.2, true],
    ['1.0 s shorter', 199.2, true],
    ['1.1 s longer', 201.3, false],
    ['1.1 s shorter', 199.1, false],
  ])('over a sound %s: held or not', (_name, sec, held) => {
    const measure = start(finding(1500));
    onLossless(sec);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(movedMs()).toBe(held ? 340 : 0);
  });

  it("rests where YouTube's real length was never heard", () => {
    goTo(B);
    onYouTube(B);
    goTo(A);
    start(finding(1500));
    onLossless();
    expect(movedMs()).toBe(0);
  });

  it.each<[string, () => void]>([
    ['the analyzer rests', () => modelGate.rest(10 * 60_000)],
    ['Karaoke is on', () => useKaraoke.setState({ on: true })],
    ['the hour’s limit is reached', () => { charging = false; }],
  ])('rests from the start when %s and nothing is measured', async (_name, given) => {
    given();
    const measure = start(finding(1500, 10));
    await wait(0);
    if (!charging) {
      for (let i = 0; i < 10; i++) {
        const id = `songlimit${String(i).padStart(2, '0')}`;
        keep({ manual: manual() }, id);
        showLyrics(id);
        goTo(id);
        onLossless(200, id);
        await wait(50);
      }
      goTo(A);
      onYouTube();
      measure.mockClear();
    }
    onLossless();
    expect(await after(3)).toEqual([0, 0, 0, 0]);
    expect(measure).not.toHaveBeenCalled();
  });

  it('is not brought back by a measurement that could only begin later', async () => {
    useUi.setState({ sidePanel: null });
    const measure = start(finding(1500, 2500));
    onLossless();
    await wait(3000);
    useUi.setState({ sidePanel: 'lyrics' });
    const moved = await after(5);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(new Set(moved)).toEqual(new Set([0, 1840]));
  });
});

describe('a difference is believed for good', () => {
  const measured = async (measure: ReturnType<typeof finding>) => {
    start(measure);
    onLossless();
    await wait(4000);
    return measure;
  };
  beforeEach(() => keep({ manual: manual() }));

  it('once two playings agree to 0.02 s, and is not measured again then', async () => {
    await measured(finding(1500));
    expect(deltas()).toMatchObject([{ ms: 1500, verified: false }]);
    playAgain();
    await measured(finding(1520));
    expect(deltas()).toMatchObject([{ ms: 1500, verified: true }]);
    playAgain();
    expect(await measured(finding(9))).not.toHaveBeenCalled();
  });

  it('not by measuring twice in one playing', async () => {
    const measure = await measured(finding(1500));
    for (let i = 0; i < 3; i++) {
      onYouTube();
      onLossless();
      await wait(4000);
    }
    expect(measure).toHaveBeenCalledTimes(1);
    expect(deltas()).toMatchObject([{ verified: false }]);
  });

  it('not when they differ by more: the newer one counts, and two in a row leave nothing', async () => {
    await measured(finding(1500));
    playAgain();
    await measured(finding(1530));
    expect(deltas()).toMatchObject([{ ms: 1530, verified: false }]);
    expect(movedMs()).toBe(1530);
    playAgain();
    await measured(finding(1500));
    expect(deltas()).toBeUndefined();
    expect(movedMs()).toBe(0);
  });

  it('and an agreement in between starts the count anew', () => {
    const at = (ms: number) => ({ toAudio: TIDAL, ms, confidence: 1, algo: DELTA_ALGO, at: ms });
    const apart = takeIn(takeIn(undefined, at(1500)), at(1600));
    expect(takeIn(apart, at(1610))).toEqual([{ ...at(1600), verified: true, at: 1610 }]);
  });

  it('for up to three sounds of a song, the oldest going first, and anew under another method', () => {
    const at = (n: number, over = {}) => ({ toAudio: `addon:x:${n}`, ms: n * 100, confidence: 1, algo: DELTA_ALGO, at: n, ...over });
    let all = [3, 1, 2, 4].reduce<AudioDelta[]>((so, n) => takeIn(so, at(n)), []);
    expect(all.map((d) => d.toAudio).sort()).toEqual(['addon:x:2', 'addon:x:3', 'addon:x:4']);
    all = takeIn([{ ...at(5), algo: DELTA_ALGO - 1, verified: true }], at(5, { ms: 900 }));
    expect(all).toEqual([{ ...at(5, { ms: 900 }), verified: false }]);
  });

  it('knows a sound named by its length again when that is a second off', () => {
    const at = (toAudio: string) => ({ toAudio, ms: 100, confidence: 1, algo: DELTA_ALGO, at: 1 });
    expect(takeIn(takeIn([], at('addon:x:d213')), at('addon:x:d214'))).toMatchObject([{ verified: true }]);
  });
});

describe('the sounds it compares', () => {
  const head = (lateSec: number) => envelopeOf(song(7, { lateSec, hiss: lateSec ? 0.002 : 0.001 }), ENVELOPE_RATE);
  beforeEach(() => {
    keep({ manual: manual() });
    world.heads.youtube.mockReset().mockResolvedValue(head(0));
    world.heads.lossless.mockReset().mockResolvedValue(head(1.5));
    stop();
    stop = startDeltas();
  });
  const settled = () => vi.waitFor(async () => (await wait(10), expect(deltas()).toHaveLength(1)));

  it('are YouTube’s and the very stream that plays, once the engine has said which it is', async () => {
    noteStartingSource(A, stream, 200.9, true);
    onLossless();
    await settled();
    expect(world.heads.youtube).toHaveBeenCalledExactlyOnceWith(A, expect.any(AbortSignal));
    expect(world.heads.lossless).toHaveBeenCalledExactlyOnceWith(stream, expect.any(AbortSignal));
    expect(world.byKey).not.toHaveBeenCalled();
    expect(movedMs()).toBe(1500);
  });

  it('are known as well when it was loaded on the deck behind', async () => {
    noteStartingSource(A, stream, 200.9, false);
    expect(readAppliedOffset(A, LYRICS).now.audioKey).toBe(`yt:${A}`);
    onLossless();
    await settled();
    expect(world.byKey).not.toHaveBeenCalled();
  });

  describe('on exclusive output, which does not say which it plays', () => {
    /** Of which no test here was handed the stream. */
    const unheard = { ...tidal, trackId: '78' };
    const custom = { configId: 'mine', name: 'Mine', trackId: '77' };
    const muzo = { configId: 'muzo', name: 'Muzo', trackId: A };
    const play = (addon: LoadedTrack['addon']) => noteAudioSource(loaded(A, addon), 200.9);
    const muzoAnswers = (url: string, mirrors?: string[]) => {
      useAddons.setState({ sources: [{ id: 'muzo', label: 'Muzo', baseUrl: MUZO_ENDPOINT, enabled: true }] as never });
      world.app.muzoResolveStream.mockResolvedValue({ ok: true, stream: { url, mirrors, durationSec: 201, format: stream.format } });
    };

    it.each(['tidal', 'qobuz'])('are asked of %s by their number, as nothing anyone waits for', async (provider) => {
      world.app.stream.mockResolvedValue({ url: stream.url, transport: null, format: stream.format });
      play({ configId: `lossless:${provider}`, name: provider, trackId: '77' });
      await settled();
      expect(world.app.stream).toHaveBeenCalledExactlyOnceWith(provider, '77', { foreground: false });
      expect(world.heads.lossless).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: stream.url, trackId: '77' }), expect.any(AbortSignal));
      expect(world.byKey).not.toHaveBeenCalled();
    });

    it('are asked of any other addon by their number', async () => {
      world.byKey.mockResolvedValue(stream);
      play(custom);
      await settled();
      expect(world.byKey).toHaveBeenCalledExactlyOnceWith(trackKey('mine', '77'));
      expect(world.heads.lossless).toHaveBeenCalledExactlyOnceWith(stream, expect.any(AbortSignal));
    });

    it.each([custom, { ...tidal }, muzo])('are not asked of $name without a number', async (addon) => {
      muzoAnswers('https://cdn.test/m.flac');
      play({ ...addon, trackId: '' });
      expect(readAppliedOffset(A, LYRICS).now.audioKey).toBe(`addon:${addon.configId}:d201`);
      await wait(5000);
      for (const asked of [world.byKey, world.app.stream, world.app.muzoResolveStream, world.heads.lossless]) expect(asked).not.toHaveBeenCalled();
    });

    it('are taken from Muzo at safe addresses only', async () => {
      muzoAnswers('https://cdn.test/m.flac', ['http://cdn.test/1', 'https://cdn.test/2', 'file:///c:/3', '']);
      play(muzo);
      await settled();
      expect(world.app.muzoResolveStream).toHaveBeenCalledExactlyOnceWith('muzo', A);
      expect(world.heads.lossless.mock.calls[0]![0]).toMatchObject({ url: 'https://cdn.test/m.flac', mirrors: ['https://cdn.test/2'], transport: null });
    });

    it.each(['http://cdn.test/m.flac', 'file:///c:/m.flac', ''])('are not taken from Muzo at %j', async (url) => {
      muzoAnswers(url, ['https://cdn.test/2']);
      play(muzo);
      await vi.waitFor(async () => (await wait(10), expect(world.app.muzoResolveStream).toHaveBeenCalledTimes(1)));
      await wait(5000);
      expect(world.heads.lossless).not.toHaveBeenCalled();
      expect(deltas()).toBeUndefined();
    });

    it.each<[string, LoadedTrack['addon'], () => ReturnType<typeof vi.fn>]>([
      ['Tidal', unheard, () => world.app.stream],
      ['Muzo', muzo, () => world.app.muzoResolveStream],
      ['another addon', custom, () => world.byKey],
    ])('are not waited for from %s once the song is left', async (_name, addon, asked) => {
      muzoAnswers('https://cdn.test/m.flac');
      let answer = (_: unknown) => {};
      asked().mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const measure = vi.fn(measureDelta);
      start(measure);
      play(addon);
      await vi.waitFor(async () => (await wait(10), expect(asked()).toHaveBeenCalledTimes(1)));
      const over = vi.fn();
      (measure.mock.results[0]!.value as Promise<unknown>).catch(() => {}).finally(over);
      goTo(B);
      await wait(0);
      expect(over).toHaveBeenCalled(); // though there is no answer yet
      answer(stream);
      await wait(1000);
      expect(world.heads.lossless).not.toHaveBeenCalled();
    });

    it('are not even asked for when the song is left before that', async () => {
      play(unheard);
      goTo(B);
      await wait(5000);
      expect(world.app.stream).not.toHaveBeenCalled();
    });
  });

  it('are left alone when one cannot be had, and the other is not fetched to its end', async () => {
    world.heads.youtube.mockResolvedValue(null);
    let signal: AbortSignal | undefined;
    world.heads.lossless.mockImplementation((_s, given: AbortSignal) => new Promise((_, reject) => {
      signal = given;
      given.addEventListener('abort', () => reject(given.reason));
    }));
    noteStartingSource(A, stream, 200.9, true);
    await vi.waitFor(async () => (await wait(10), expect(signal?.aborted).toBe(true)));
    await wait(100);
    expect(deltas()).toBeUndefined();
  });

  it('never leave an address in the state the page shows', () => {
    noteStartingSource(A, stream, 200.9, true);
    expect(JSON.stringify(readAppliedOffset(A, LYRICS))).not.toContain('hush');
  });
});
