// @vitest-environment happy-dom
// The player, the lyrics cache, AutoMix's analyzer and the gate are the real ones; workers, downloads and time are not.
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoSync, SongSyncRecord } from './offsets';

const { world, fetchTrackAudio } = vi.hoisted(() => {
  const world = {
    /** Every worker made, and when. An answer takes [workMs]. */
    workers: [] as { name: string; from: number; to: number | null }[],
    workMs: 4000,
    analyses: new Map<string, unknown>(),
  };
  const fetchTrackAudio = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ bytes: new Uint8Array(1).buffer, musicVideo: false, mime: '', truncated: false, origin: 'youtube' }));
  return { world, fetchTrackAudio };
});
vi.mock('@/playback/automix/fetchAudio', () => ({ fetchTrackAudio }));
vi.mock('@/playback/automix/db', () => ({ getAnalysis: async (id: string) => world.analyses.get(id), putAnalysis: async () => {} }));
vi.mock('idb', () => ({ openDB: async () => ({ getAll: async () => [], get: async () => undefined, put: async () => {}, delete: async () => {} }) }));

import { useConnect } from '@/connect/session';
import { queryClient } from '@/lib/queryClient';
import { line, type LyricLine } from '@/lyrics/model';
import { analyzer } from '@/playback/automix/analysis/analyzer';
import { useKaraoke } from '@/playback/karaoke/store';
import { setRemoteHooks, usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { useAudioIdentity } from './audioIdentity';
import { lyricsIdOf } from './lyricsId';
import { modelGate } from './modelGate';
import golden from './align/alignGolden.fixture.json?raw';
import { ALGO, askBattery, countBegun, isDue, startRunner, withinLimit, type Job, type RunnerOptions } from './runner';
import { setManualOffset, useSyncRecords } from './store';
import { youtubeVocals } from './vocalSource';

class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  readonly log: (typeof world.workers)[number];
  constructor(url: URL) {
    world.workers.push((this.log = { name: /([\w.]+)\.ts/.exec(String(url))![1]!, from: Date.now(), to: null }));
  }
  postMessage(message: any) {
    const data =
      this.log.name === 'vocal.worker'
        ? { vocals: new Float32Array(959), levelDb: new Float32Array(959) }
        : { type: 'result', result: { ...message.result, vocals: [], gridConfidence: 0 } };
    setTimeout(() => this.log.to === null && this.onmessage?.({ data }), world.workMs);
  }
  terminate() {
    this.log.to ??= Date.now();
  }
}

const LENGTH = 200;
const LINES = Array.from({ length: 20 }, (_, i) => line(10_000 + i * 8000, 'zebra lantern'));
const [A, B, C] = ['songaaaaaaa', 'songbbbbbbb', 'songccccccc'];

let ids = 0;
/** A song nobody in here has met before: the analyzer remembers its own. */
const newSong = () => `song${String(++ids).padStart(7, '0')}`;

function play(videoId: string, durationSec = LENGTH, mode = 'direct') {
  const stream = { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null, mode, client: 'c' } as never;
  useAudioIdentity.setState({ trackId: videoId, audioKey: mode === 'addon' ? 'addon:x:1' : `yt:${videoId}` });
  usePlayer.setState({ status: 'playing', nowPlaying: { videoId, title: 'T', artist: 'A', artworkUrl: null, durationSec, streamInfo: null, stream } });
}

let closeViews: (() => void)[] = [];
/** What a view does while it is open: it observes the song's lookup. */
function showLyrics(videoId: string, lines: LyricLine[] = LINES, extra: object = {}) {
  for (const close of closeViews.splice(0)) close();
  queryClient.setQueryData(['lyrics', videoId], { source: 'lrclib', label: 'L', lines, ttml: '', wordSynced: false, synced: lines.some((l) => l.timeMs > 0), ...extra });
  closeViews.push(new QueryObserver(queryClient, { queryKey: ['lyrics', videoId], queryFn: () => null, staleTime: Infinity }).subscribe(() => {}));
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Measuring that takes [ms], and hears of an abort as the real one does. */
const taking = (ms: number) =>
  vi.fn(
    (_job: Job, signal: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        setTimeout(() => resolve('result'), ms);
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  );

let stop = () => {};
let measure = taking(5000);
const keep = vi.fn();
function start(options: Partial<RunnerOptions<string>> = {}) {
  stop();
  stop = startRunner({ enabled: () => true, observing: false, measure, keep, ...options });
}
let charging = true;
let clock = new Date('2027-01-01').getTime();

beforeEach(() => {
  vi.useFakeTimers();
  clock += 3 * 60 * 60_000; // nothing of the test before counts any more
  vi.setSystemTime(clock);
  charging = true;
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { getBattery: async () => ({ get charging() { return charging; } }) }));
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      constructor(readonly options: { sampleRate: number }) {}
      decodeAudioData = async () => {
        const pcm = new Float32Array(LENGTH * this.options.sampleRate);
        return { length: pcm.length, duration: LENGTH, numberOfChannels: 2, getChannelData: () => pcm };
      };
    },
  );
  world.workers = [];
  world.workMs = 4000;
  world.analyses.clear();
  fetchTrackAudio.mockClear();
  measure = taking(5000);
  keep.mockClear();
  useSyncRecords.setState({ records: new Map() });
  useKaraoke.setState({ on: false });
  usePlayer.setState({ queue: [], index: 0 });
  useUi.setState({ fullScreen: false, sidePanel: 'lyrics', fullScreenPanel: null });
  showLyrics(A);
  play(A);
});
afterEach(async () => {
  stop();
  setRemoteHooks(null);
  await wait(60_000);
  for (const close of closeViews.splice(0)) close();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a song is measured', () => {
  it('once it has been heard for more than 30 s, and once only', async () => {
    start();
    await wait(30_000);
    expect(measure).not.toHaveBeenCalled();
    await wait(1500);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(measure.mock.calls[0]![0]).toEqual({ trackId: A, durationSec: LENGTH, playing: `yt:${A}`, lines: LINES, lyricsId: lyricsIdOf(LINES), wide: false });
    await wait(120_000);
    expect(keep).toHaveBeenCalledExactlyOnceWith(measure.mock.calls[0]![0], 'result');
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('by the time it was heard, not by where the playhead is or how long it was paused', async () => {
    start();
    await wait(20_000);
    usePlayer.setState({ status: 'paused' });
    await wait(60_000);
    usePlayer.setState({ status: 'playing' });
    await wait(9000);
    expect(measure).not.toHaveBeenCalled();
    await wait(3000);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('with the lyrics open in the full-screen player too', async () => {
    useUi.setState({ fullScreen: true, fullScreenPanel: 'lyrics', sidePanel: null });
    start();
    await wait(32_000);
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('also while an addon plays it, against the length YouTube states', async () => {
    play(A, LENGTH, 'addon');
    start();
    await wait(32_000);
    expect(measure.mock.calls[0]![0]).toMatchObject({ playing: 'addon:x:1', durationSec: LENGTH });
  });

  it('in the wide search when its times are in doubt', async () => {
    showLyrics(A, LINES, { timingSuspect: true });
    start();
    await wait(32_000);
    expect(measure.mock.calls[0]![0].wide).toBe(true);
  });

  describe("when the row is a music video's", () => {
    const VIDEO_ROW = { videoId: A, title: 'T', artists: [], album: null, thumbnail: `https://i.ytimg.com/vi/${A}/hq720.jpg`, durationSec: LENGTH };
    it.each<[string, { mode?: string; lyrics?: object; wide: boolean }]>([
      ['in the wide search with words found by its name', { wide: true }],
      ['in the plain one with words already moved to its time', { lyrics: { retimed: true }, wide: false }],
      ['in the plain one while an addon plays the song', { mode: 'addon', wide: false }],
      ['in the plain one with words YouTube gave for the video itself', { lyrics: { source: 'youtube-music' }, wide: false }],
      ['in the wide one all the same when moved words are in doubt', { lyrics: { retimed: true, timingSuspect: true }, wide: true }],
      ['in the wide one all the same when words are in doubt beside an addon', { mode: 'addon', lyrics: { timingSuspect: true }, wide: true }],
    ])('%s', async (_name, { mode, lyrics, wide }) => {
      usePlayer.setState({ queue: [{ track: VIDEO_ROW }] as never, index: 0 });
      showLyrics(A, LINES, lyrics);
      play(A, LENGTH, mode);
      start();
      await wait(32_000);
      expect(measure.mock.calls[0]![0].wide).toBe(wide);
    });
  });
});

describe('nothing is begun', () => {
  const never = async () => {
    start();
    await wait(90_000);
    expect(measure).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
  };

  it.each<[string, () => void]>([
    ['with no lyrics view open', () => useUi.setState({ sidePanel: null })],
    ['with Up Next open instead', () => useUi.setState({ sidePanel: 'up-next' })],
    ['with the side panel behind a full-screen player without lyrics', () => useUi.setState({ fullScreen: true, fullScreenPanel: 'queue' })],
    ['without lyrics', () => queryClient.setQueryData(['lyrics', A], null)],
    ['for lyrics without times', () => showLyrics(A, LINES.map((l) => ({ ...l, timeMs: 0 })))],
    ['for fewer than six sung lines', () => showLyrics(A, LINES.slice(0, 5))],
    ['for a song under 30 s', () => play(A, 29)],
    ['for a song of unknown length', () => play(A, 0)],
    ['for a song over 7 minutes', () => play(A, 421)],
    ['for one whose times are in doubt either', () => (play(A, 421), showLyrics(A, LINES, { timingSuspect: true }))],
    ['for a file on this computer', () => play(A, LENGTH, 'local')],
    ['for a song that is no YouTube video', () => (showLyrics('disk:1'), play('disk:1'))],
    ['while the song is still loading', () => usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying!, stream: null } }))],
    ['while paused', () => usePlayer.setState({ status: 'paused' })],
    ['while Karaoke is on', () => useKaraoke.setState({ on: true })],
    ['while a phone plays', () => setRemoteHooks({ active: () => true } as never)],
  ])('%s', async (_name, given) => {
    given();
    await never();
  });

  it('while it is switched off', async () => {
    start({ enabled: () => false });
    await wait(90_000);
    expect(measure).not.toHaveBeenCalled();
  });

  describe('without a reason', () => {
    const lyricsId = lyricsIdOf(LINES)!;
    const auto = (over: Partial<AutoSync> = {}): AutoSync => ({ ms: 1300, audioKey: `yt:${A}`, lyricsId, algo: ALGO, kind: 'constant', state: 'recorded', confidence: 0.8, at: 1, ...over });
    const manual = { ms: 500, baseMs: 0, epoch: 0, lyricsId, setAt: 1 };
    const { algo, audioKey } = auto();
    it.each<[string, Partial<SongSyncRecord>, boolean]>([
      ['a value in force', { auto: auto({ state: 'applied' }) }, false],
      ['a proposal taken up', { auto: auto({ state: 'accepted' }) }, false],
      ['a result written down', { auto: auto() }, false],
      ['a result that was unsure', { auto: auto({ kind: 'unsure' }) }, false],
      ['one the user threw away', { rejects: [{ algo, audioKey, lyricsId }] }, false],
      ['one thrown away on a sound whose difference is known', { rejects: [{ algo, audioKey: 'addon:x:1', lyricsId }], deltas: [{ toAudio: 'addon:x:1', ms: 40, confidence: 1, algo, at: 1, verified: true }] }, false],
      ['automatic values switched off for it', { autoOff: true }, false],
      ['a value set by hand', { manual }, false],
      ['one by an older method', { auto: auto({ algo: ALGO - 1 }) }, true],
      ['one by method 3, which gave up less', { auto: auto({ algo: 3 }) }, true],
      ['one of method 3 thrown away', { rejects: [{ algo: 3, audioKey, lyricsId }] }, true],
      ['one for other lyrics', { auto: auto({ lyricsId: 'other' }) }, true],
      ['one of a sound whose difference is unknown', { auto: auto({ audioKey: 'addon:x:1' }) }, true],
    ])('%s (%#)', async (_name, record, due) => {
      const whole: SongSyncRecord = { v: 1, trackKey: A, ...record };
      expect(isDue(whole, A, lyricsId, false)).toBe(due);
      useSyncRecords.setState({ records: new Map([[A, whole]]) });
      start();
      await wait(32_000);
      expect(measure).toHaveBeenCalledTimes(due ? 1 : 0);
    });

    it('but a value set by hand is one to somebody who only observes', async () => {
      useSyncRecords.setState({ records: new Map([[A, { v: 1, trackKey: A, manual }]]) });
      start({ observing: true });
      await wait(32_000);
      expect(measure).toHaveBeenCalledTimes(1);
    });
  });
});

it('counts the method that the answers of both apps are kept for', () => {
  expect((JSON.parse(golden) as { algorithm: number }).algorithm).toBe(ALGO);
});

describe('a measurement under way', () => {
  it.each<[string, () => void]>([
    ['the next song', () => play(B)],
    ['a phone taking over', () => (setRemoteHooks({ active: () => true } as never), useConnect.setState({ snapshot: null }))],
    ['Karaoke', () => useKaraoke.setState({ on: true })],
  ])('ends at once with %s, and leaves nothing', async (_name, change) => {
    start();
    await wait(32_000);
    const signal = measure.mock.calls[0]![1];
    expect(signal.aborted).toBe(false);
    change();
    expect(signal.aborted).toBe(true);
    await wait(20_000);
    expect(keep).not.toHaveBeenCalled();
  });

  it('is not kept even if its result comes all the same', async () => {
    let finish = (_: string) => {};
    start({ measure: () => new Promise<string>((resolve) => (finish = resolve)) });
    await wait(32_000);
    play(B);
    finish('late');
    await wait(100);
    expect(keep).not.toHaveBeenCalled();
  });

  it('ends within a second when other lyrics are picked, which are measured then', async () => {
    start();
    await wait(32_000);
    showLyrics(A, LINES.map((l) => ({ ...l, timeMs: l.timeMs + 700 })));
    await wait(1000);
    expect(measure.mock.calls[0]![1].aborted).toBe(true);
    await wait(10_000);
    expect(keep).toHaveBeenCalledTimes(1);
    expect(keep.mock.calls[0]![0].lyricsId).not.toBe(lyricsIdOf(LINES));
  });

  // GRIFFIN: the first song starts on YouTube and changes over to a lossless copy while it plays.
  it('goes on to its end when the song changes over to its lossless copy, and is not begun again', async () => {
    start({ observing: true });
    await wait(31_000);
    expect(measure).toHaveBeenCalledTimes(1);
    play(A, LENGTH, 'addon');
    await wait(60_000);
    expect(measure.mock.calls[0]![1].aborted).toBe(false);
    expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ trackId: A, playing: `yt:${A}` }), 'result');
    expect(measure).toHaveBeenCalledTimes(1);
  });

  it('goes on to its end when a value is set by hand, or the view is closed', async () => {
    start();
    await wait(32_000);
    setManualOffset(A, 500, { audioKey: null, lyricsId: null });
    for (const close of closeViews.splice(0)) close();
    useUi.setState({ sidePanel: null });
    await wait(6000);
    expect(keep).toHaveBeenCalledTimes(1);
  });

  it('is not tried again in the same playing once it failed, and gives the gate back', async () => {
    measure = vi.fn(async () => Promise.reject(new Error('https://media.test/?token=hush')));
    const said = vi.spyOn(console, 'debug').mockImplementation(() => {});
    start();
    await wait(90_000);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(said.mock.calls)).toContain('lyrics measurement failed: Error');
    expect(JSON.stringify(said.mock.calls)).not.toContain('hush');
    const release = modelGate.enter(() => {});
    expect(release).toBeInstanceOf(Function);
    release!();
    said.mockRestore();
  });

  it('ends when nobody wants any more', async () => {
    start();
    await wait(32_000);
    stop();
    expect(measure.mock.calls[0]![1].aborted).toBe(true);
    await wait(60_000);
    expect(measure).toHaveBeenCalledTimes(1);
  });
});

describe('songs begun in an hour', () => {
  /** Plays [count] songs for 40 s each. */
  async function listen(count: number) {
    for (let i = 0; i < count; i++) {
      const id = newSong();
      showLyrics(id);
      play(id);
      await wait(40_000);
    }
  }

  it.each([
    ['30, plugged in', true, 30],
    ['10, on battery', false, 10],
  ])('are at most %s, and more once the hour has passed', async (_name, plugged, limit) => {
    charging = plugged;
    start();
    await listen(limit + 5);
    expect(measure).toHaveBeenCalledTimes(limit);
    usePlayer.setState({ status: 'paused' });
    await wait(60 * 60_000);
    await listen(1);
    expect(measure).toHaveBeenCalledTimes(limit + 1);
  });

  it.each<[string, object]>([
    ['cannot tell', { getBattery: undefined }],
    ['refuses to tell', { getBattery: () => Promise.reject(new DOMException('no', 'NotAllowedError')) }],
  ])('are 10, as on battery, where the browser %s', async (_name, nav) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), nav));
    start();
    await listen(15);
    expect(measure).toHaveBeenCalledTimes(10);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('are still 30, plugged in, while the browser is asked once more', async () => {
    askBattery();
    await wait(0);
    for (let i = 0; i < 10; i++) countBegun();
    expect(withinLimit(Date.now())).toBe(true);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { getBattery: () => new Promise(() => {}) }));
    askBattery();
    expect(withinLimit(Date.now())).toBe(true);
    await wait(1000);
    expect(withinLimit(Date.now())).toBe(true);
    charging = false; // the one it knows is live
    expect(withinLimit(Date.now())).toBe(false);
  });

  it('do not count one over 7 minutes, which is never begun', async () => {
    charging = false;
    start();
    for (let i = 0; i < 12; i++) {
      const id = newSong();
      showLyrics(id, LINES, { timingSuspect: i % 2 > 0 });
      play(id, 421);
      await wait(40_000);
    }
    await listen(10);
    expect(measure).toHaveBeenCalledTimes(10);
  });

  it('follow the plug being pulled', async () => {
    start();
    await listen(12);
    expect(measure).toHaveBeenCalledTimes(12);
    charging = false;
    await listen(2);
    expect(measure).toHaveBeenCalledTimes(12);
    charging = true;
    await listen(1);
    expect(measure).toHaveBeenCalledTimes(13);
  });
});

describe("AutoMix's analyzer", () => {
  /** The real vocals, as the measurement asks for them. */
  const real = (job: Job, signal: AbortSignal) =>
    youtubeVocals({ videoId: job.trackId, durationSec: job.durationSec, playing: job.playing, centersSec: [22, 100, 178], mayDownload: true }, signal).then(() => 'result');
  const vocalWorkers = () => world.workers.filter((w) => w.name === 'vocal.worker');
  /** Whether two workers were ever alive together. */
  const overlapped = () => world.workers.some((a, i) => world.workers.some((b, k) => k > i && b.from < (a.to ?? Infinity) && a.from < (b.to ?? Infinity)));
  const request = (id: string, urgent = true) => analyzer.request(id, { title: '', artist: '' }, urgent);

  it.each([true, false])('is waited for, whichever song it is on (urgent: %s)', async (urgent) => {
    measure = vi.fn(real);
    start();
    await wait(29_000);
    world.workMs = 20_000;
    const next = newSong();
    request(next, urgent);
    await wait(30_000);
    expect(analyzer.statusOf(next)).toBe('analyzing');
    expect(measure).not.toHaveBeenCalled();
    await wait(20_000);
    expect(analyzer.statusOf(next)).toBe('done');
    expect(measure).toHaveBeenCalledTimes(1);
    expect(overlapped()).toBe(false);
  });

  it('has the models within a second of an urgent request, and the song is measured once more after it', async () => {
    measure = vi.fn(real);
    start();
    await wait(33_000);
    expect(vocalWorkers()).toMatchObject([{ to: null }]);

    const asked = Date.now();
    const next = newSong();
    request(next);
    await wait(1000);
    expect(vocalWorkers()[0]!.to! - asked).toBeLessThan(1000);
    expect(world.workers[1]).toMatchObject({ name: 'analysis.worker' });
    expect(world.workers[1]!.from - asked).toBeLessThan(1000);
    expect(keep).not.toHaveBeenCalled();

    await wait(60_000);
    expect(analyzer.statusOf(next)).toBe('done');
    expect(measure).toHaveBeenCalledTimes(2);
    expect(keep).toHaveBeenCalledTimes(1);
    expect(overlapped()).toBe(false);
  });

  it('interrupts a song twice at most: there is no third try in one playing', async () => {
    measure = vi.fn(real);
    start();
    await wait(33_000);
    for (let i = 1; i <= 4; i++) {
      expect(measure).toHaveBeenCalledTimes(Math.min(i, 2));
      request(newSong());
      await wait(15_000);
    }
    await wait(120_000);
    expect(measure).toHaveBeenCalledTimes(2);
    expect(keep).not.toHaveBeenCalled();
  });

  it('interrupts nobody for an analysis it has kept', async () => {
    const { ANALYSIS_VERSION } = await import('@/playback/automix/analysis/types');
    measure = vi.fn(real);
    start();
    await wait(33_000);
    const kept = newSong();
    world.analyses.set(kept, { fileKey: kept, analysisVersion: ANALYSIS_VERSION });
    request(kept);
    await wait(30_000);
    expect(analyzer.statusOf(kept)).toBe('done');
    expect(measure).toHaveBeenCalledTimes(1);
    expect(keep).toHaveBeenCalledTimes(1);
  });

  it('goes ahead in a second though the other does not make way', async () => {
    const release = modelGate.enter(() => {})!;
    const asked = Date.now();
    request(newSong());
    await wait(1500);
    expect(world.workers[0]!.from - asked).toBeLessThan(1000);
    release();
  });

  it('goes ahead though telling the other to stop fails', async () => {
    const release = modelGate.enter(() => {
      throw new Error('stop');
    })!;
    const next = newSong();
    request(next);
    await wait(30_000);
    expect(analyzer.statusOf(next)).toBe('done');
    release();
    const after = modelGate.enter(() => {});
    expect(after).toBeInstanceOf(Function);
    after!();
  });

  it('is rested with after a failure, for as long', async () => {
    fetchTrackAudio.mockRejectedValue(new Error('403'));
    start();
    await wait(25_000);
    const refused = newSong();
    request(refused);
    await wait(59_000);
    expect(measure).not.toHaveBeenCalled();
    await wait(3000);
    expect(measure).toHaveBeenCalledTimes(1);

    // The second refusal in a row rests twice as long.
    showLyrics(C);
    play(C);
    request(refused);
    await wait(118_000);
    expect(measure).toHaveBeenCalledTimes(1);
    await wait(4000);
    expect(measure).toHaveBeenCalledTimes(2);
    fetchTrackAudio.mockImplementation(async () => ({ bytes: new Uint8Array(1).buffer, musicVideo: false, mime: '', truncated: false, origin: 'youtube' }));
  });

  it("'s absence changes nothing: a song's worker is gone within a second of the song, and nothing is kept", async () => {
    measure = vi.fn(real);
    start();
    await wait(33_000);
    const left = Date.now();
    showLyrics(B);
    play(B);
    await wait(1000);
    expect(vocalWorkers()).toHaveLength(1);
    expect(vocalWorkers()[0]!.to! - left).toBeLessThan(1000);
    await wait(20_000);
    expect(keep).not.toHaveBeenCalled();
  });
});
