// @vitest-environment happy-dom
// Observing from end to end over a made-up song: the player, the stores, the analyzer, the method and the stats are the real ones.
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadedTrack } from '@/playback/youtube/engine';
import { curveOf, lyricsOf, random, sing, type Curve } from './align/synth';

const HOP = 1024;
const RATE = 44100;
const LENGTH = 200;
const ID = 'zebralanter';

const { world, fetchTrackAudio, lyrics, heads } = vi.hoisted(() => ({
  heads: { youtubeHead: vi.fn(), losslessHead: vi.fn() },
  world: {
    curve: null as unknown as { vocals: number[]; levelDb: number[] },
    workers: [] as { ended: boolean }[],
    analyses: new Map<string, unknown>(),
    origins: new Map<string, unknown>(),
    rows: new Map<string, unknown>(),
  },
  fetchTrackAudio: vi.fn(async (..._args: unknown[]) => ({ bytes: new Uint8Array(1).buffer, musicVideo: false, mime: '', truncated: false, origin: 'youtube' })),
  lyrics: { data: undefined as unknown },
}));
vi.mock('@/playback/automix/fetchAudio', () => ({ fetchTrackAudio }));
vi.mock('./delta/headDecode', () => heads);
vi.mock('@/playback/automix/db', () => ({ getAnalysis: async (id: string) => world.analyses.get(id), putAnalysis: async () => {} }));
vi.mock('idb', () => ({
  openDB: async () => ({
    getAll: async () => [],
    get: async (_store: string, key: string) => world.origins.get(key),
    put: async (_store: string, value: unknown, key: string) => void world.rows.set(key, structuredClone(value)),
    delete: async () => {},
  }),
}));
vi.mock('@/lyrics/useLyrics', async (original) => ({ ...(await original<object>()), useLyrics: () => lyrics }));
vi.mock('@uimaxbai/am-lyrics/am-lyrics.js', () => ({}));

import { setLocale } from '@/i18n';
import { queryClient } from '@/lib/queryClient';
import { line, type LyricLine } from '@/lyrics/model';
import { useLyricsSettings } from '@/lyrics/settings';
import { ANALYSIS_VERSION } from '@/playback/automix/analysis/types';
import { NerdStats } from '@/shell/NerdStats';
import { useConnect } from '@/connect/session';
import { useKaraoke } from '@/playback/karaoke/store';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { BIAS_SEC, type Flaw } from './align/decide';
import { prepareVoice, type VocalWindow } from './align/score';
import { WHOLE_BIAS_SEC } from './align/whole';
import { useAudioIdentity } from './audioIdentity';
import { lyricsIdOf } from './lyricsId';
import { measureSong, voiceNumbers } from './measure';
import { keepObserved, observe, stopObserving } from './MeasureStats';
import { songOffset, type AutoSync } from './offsets';
import type { Job } from './runner';
import { setManualOffset, songRecord, syncStoreSaved, useSyncRecords } from './store';
import { readAppliedOffset, useShownLyrics } from './useEffectiveOffset';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The song decodes to the numbers of its frames, as a sound can hold them, so a stretch of it says where it was cut from, and the "model" looks up what is sung there. */
const PCM = Float32Array.from({ length: LENGTH * RATE }, (_, i) => Math.floor(i / HOP) / 8192);
class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  readonly log = { ended: false };
  constructor() {
    world.workers.push(this.log);
  }
  postMessage({ left }: { left: Float32Array }) {
    const from = Math.round(left[0]! * 8192);
    const frames = Math.floor(left.length / HOP) + 1;
    const cut = (values: number[], rest: number) => Float32Array.from({ length: frames }, (_, f) => values[from + f] ?? rest);
    setTimeout(() => this.log.ended || this.onmessage?.({ data: { vocals: cut(world.curve.vocals, 0), levelDb: cut(world.curve.levelDb, -120) } }), 1000);
  }
  terminate() {
    this.log.ended = true;
  }
}

const SONG = sing({ seed: 3, to: LENGTH - 12 });
/** Words nobody may find again in what is kept, logged or shown. */
const WORDS = 'quartz umbrella';
const LINES = lyricsOf(SONG, 'word').map((l): LyricLine => ({ ...l, text: WORDS }));
/** The song [sec] late, and as much later again as real singing is heard. */
const heardLate = (sec: number, biasSec = WHOLE_BIAS_SEC.word): Curve => curveOf(SONG, LENGTH, sec + biasSec, 5);
const job = (over: Partial<Job> = {}): Job => ({ trackId: ID, durationSec: LENGTH, playing: `yt:${ID}`, lines: LINES, lyricsId: lyricsIdOf(LINES)!, wide: false, ...over });

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const measured = async (over: Partial<Job> = {}) => {
  const work = measureSong(job(over), new AbortController().signal);
  await vi.advanceTimersByTimeAsync(60_000);
  return work;
};

let clock = new Date('2027-01-01').getTime();
let host: HTMLDivElement;
let root: Root;
let closeView = () => {};
let logs: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  vi.useFakeTimers();
  clock += 3 * 60 * 60_000;
  vi.setSystemTime(clock);
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      decodeAudioData = async () => ({ length: PCM.length, duration: LENGTH, numberOfChannels: 1, getChannelData: () => PCM });
    },
  );
  world.curve = heardLate(1.3);
  world.workers = [];
  for (const kept of [world.analyses, world.origins, world.rows]) kept.clear();
  fetchTrackAudio.mockClear();
  setLocale('ko');
  useLyricsSettings.setState({ offsetMs: 0 });
  useSyncRecords.setState({ records: new Map() });
  useAudioIdentity.setState({ trackId: ID, audioKey: `yt:${ID}` });
  useUi.setState({ fullScreen: true, fullScreenPanel: 'lyrics' });
  const stream = { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null, mode: 'direct', client: 'c' } as never;
  usePlayer.setState({
    showNerdStats: false,
    showLyricsSyncStats: false,
    automix: false,
    status: 'playing',
    nowPlaying: { videoId: ID, title: 'T', artist: 'A', artworkUrl: null, durationSec: LENGTH, streamInfo: null, stream },
  });
  lyrics.data = { source: 'lrclib', label: 'L', lines: LINES, ttml: '', rawFormat: 'lrc', wordSynced: true, synced: true };
  queryClient.setQueryData(['lyrics', ID], lyrics.data);
  closeView = new QueryObserver(queryClient, { queryKey: ['lyrics', ID], queryFn: () => null, staleTime: Infinity }).subscribe(() => {});
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <NerdStats />
      </QueryClientProvider>,
    ),
  );
});
afterEach(async () => {
  stopObserving();
  act(() => usePlayer.setState({ showNerdStats: false, showLyricsSyncStats: false, nowPlaying: null, status: 'idle' }));
  act(() => root.unmount());
  host.remove();
  await vi.advanceTimersByTimeAsync(5000);
  closeView();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const statsOn = (showLyricsSyncStats = true) => act(() => usePlayer.setState({ showLyricsSyncStats }));
const shown = () => [...host.querySelectorAll<HTMLElement>('[data-testid="nerd-stats-measured"]')].map((e) => e.textContent!);

describe('observing', () => {
  // The first test here: no stats were on screen in this file yet. All a panel does is load its views.
  it('needs no full-screen player: the setting and the docked lyrics are enough', async () => {
    act(() => root.unmount());
    root = createRoot(host);
    await import('@/shell/LyricsPanel');
    useUi.setState({ fullScreen: false, sidePanel: 'lyrics' });
    statsOn();
    await wait(60_000);
    expect(songRecord(ID)?.auto?.state).toBe('recorded');
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('never happens with the lyrics sync info off: nothing is fetched, run, or written down (Stats for Nerds: %s)', async (showNerdStats) => {
    act(() => usePlayer.setState({ showNerdStats }));
    observe();
    await wait(180_000);
    expect(fetchTrackAudio).not.toHaveBeenCalled();
    expect(world.workers).toEqual([]);
    expect(songRecord(ID)).toBeUndefined();
  });

  it('ends at once when they are switched off, and starts with them', async () => {
    statsOn();
    await wait(32_000);
    expect(world.workers).toEqual([{ ended: false }]);
    statsOn(false);
    await wait(0);
    expect(world.workers).toEqual([{ ended: true }]);
    await wait(180_000);
    expect(songRecord(ID)).toBeUndefined();
    expect(world.workers).toHaveLength(1);
    statsOn();
    await wait(60_000);
    expect(songRecord(ID)?.auto?.state).toBe('recorded');
  });

  it('goes on beside the docked lyrics once the full-screen player is closed', async () => {
    statsOn();
    await wait(1000);
    act(() => root.render(null));
    useUi.setState({ fullScreen: false, sidePanel: 'lyrics' });
    await wait(60_000);
    expect(songRecord(ID)?.auto?.state).toBe('recorded');
  });

  it('leaves no timer and no second observer behind, however often it is switched or drawn', async () => {
    const began = vi.spyOn(globalThis, 'setInterval');
    const ended = vi.spyOn(globalThis, 'clearInterval');
    /** What is at work: the runner and the comparing of sounds have one interval each. */
    const running = () => {
      const over = new Set(ended.mock.calls.map(([timer]) => timer));
      return began.mock.results.filter(({ value }, i) => began.mock.calls[i]![1] === 500 && !over.has(value)).length;
    };
    for (let i = 0; i < 20; i++) {
      statsOn();
      act(() => root.render(null));
      statsOn(false);
    }
    expect(running()).toBe(1); // sounds are compared with the stats off too
    statsOn();
    expect(running()).toBe(2);
    await wait(60_000);
    expect(world.workers).toHaveLength(1);
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
  });

  it('ends whole, with its timers, its subscriptions and its measurement, and can begin anew', async () => {
    const stores = [usePlayer, useAudioIdentity, useKaraoke, useConnect];
    /** Net subscriptions made from here on. */
    let held = 0;
    for (const store of stores) {
      const subscribe = store.subscribe as (listener: never) => () => void;
      vi.spyOn(store as { subscribe: typeof subscribe }, 'subscribe').mockImplementation((listener) => {
        const off = subscribe(listener);
        held += 1;
        return () => ((held -= 1), off());
      });
    }
    act(() => root.render(null));
    const idle = vi.getTimerCount();
    usePlayer.setState({ showLyricsSyncStats: true });
    for (let i = 0; i < 2; i++) {
      held = 0;
      observe();
      observe();
      expect(vi.getTimerCount()).toBe(idle + 2);
      expect(held).toBe(8); // the setting, three of the runner's and four of the comparing
      await wait(32_000);
      expect(world.workers).toHaveLength(i + 1);
      stopObserving();
      stopObserving();
      expect(held).toBe(0);
      await wait(5000);
      expect(world.workers[i]).toEqual({ ended: true });
      expect(vi.getTimerCount()).toBe(idle);
    }
  });

  it.each<[string, () => void]>([
    ['nothing set', () => {}],
    ['a value set by hand and a global one', () => (setManualOffset(ID, 5000, { audioKey: `yt:${ID}`, lyricsId: lyricsIdOf(LINES) }), useLyricsSettings.setState({ offsetMs: -700 }))],
  ])('moves no words by even 1 ms, and measures the lyrics as they came, with %s', async (_name, given) => {
    given();
    const lyricsId = lyricsIdOf(LINES);
    useShownLyrics.setState({ trackId: ID, lyricsId });
    const before = { applied: readAppliedOffset(ID, lyricsId), manual: structuredClone(songRecord(ID)?.manual) };
    const seen = new Set<number>();
    statsOn();
    for (let i = 0; i < 600; i++) {
      await vi.advanceTimersByTimeAsync(100);
      seen.add(readAppliedOffset(ID, lyricsId).ms);
    }
    await wait(0);
    const record = songRecord(ID)!;
    expect(record.auto).toMatchObject({ state: 'recorded', kind: 'constant', audioKey: `yt:${ID}`, lyricsId });
    expect(Math.abs(record.auto!.ms - 1300)).toBeLessThanOrEqual(100);
    expect([...seen]).toEqual([before.applied.ms]);
    expect(readAppliedOffset(ID, lyricsId)).toEqual(before.applied);
    expect(record.manual).toEqual(before.manual);
    // Nor would it once automatic values are switched on.
    const now = { audioKey: `yt:${ID}`, lyricsId, autoEnabled: true };
    const { auto: _, ...without } = record;
    expect(songOffset(record, now)).toEqual(songOffset(without, now));
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
  });

  it('keeps no word and no address: on the disk, in the log and on the screen', async () => {
    statsOn();
    await wait(60_000);
    await syncStoreSaved();
    expect(world.rows.get(ID)).toEqual(songRecord(ID));
    const everything = [JSON.stringify([...world.rows]), JSON.stringify(logs.flatMap((l) => l.mock.calls)), host.innerHTML];
    for (const place of everything) for (const part of [...WORDS.split(' '), 'https:', 'C:\\\\', '/Users/']) expect(place).not.toContain(part);
    // Every text there is in it is one of a few names.
    const texts = new Set<string>();
    JSON.stringify(songRecord(ID)!.auto, (_key, value: unknown) => (typeof value === 'string' && texts.add(value), value));
    expect([...texts].sort()).toEqual([`yt:${ID}`, lyricsIdOf(LINES)!, 'apply', 'constant', 'fresh', 'recorded'].sort());
  });

  it('leaves a result alone that is in use or waits for an answer', async () => {
    const recorded = await measured();
    for (const state of ['applied', 'accepted', 'proposed'] as const) {
      const auto: AutoSync = { ...recorded, algo: 0, ms: 400, state };
      useSyncRecords.setState({ records: new Map([[ID, { v: 1, trackKey: ID, auto }]]) });
      keepObserved(ID, recorded);
      expect(songRecord(ID)!.auto).toEqual(auto);
    }
  });

  it('shows each window with the number behind each test, in both languages', async () => {
    statsOn();
    expect(shown()).toEqual([]);
    await wait(60_000);
    const [summary, ...windows] = shown();
    expect(summary).toMatch(/^측정\(기록만\) \+1\.\d\d초 · 한 값으로 맞음 · 확신 구간 3\/3$/);
    expect(windows).toHaveLength(3);
    for (const w of windows) {
      expect(w).toMatch(
        /^\d:\d\d 구간 \+1\.\d\d초 · 점수 0\.\d\d · 2등과 차이 0\.\d\d \(×\d+\.\d\) · 두드러짐 \d+\.\d · 범위 끝까지 4\.\d초 · 목소리 0\.\d\d\/0\.\d\d\/\d+% · 구절 \d+ · 이득 \d\.\d\d · 통과 · 새로 계산$/,
      );
    }
    expect(host.querySelector('[data-testid="nerd-stats-lyrics"]')).not.toBeNull();
    for (const row of host.querySelectorAll<HTMLElement>('[data-testid="nerd-stats-measured"]')) {
      expect(row.classList.contains('truncate')).toBe(false);
      expect(row.title).toBe(row.textContent);
    }
    act(() => setLocale('en'));
    expect(shown()[0]).toMatch(/^Measured \(kept only\) \+1\.\d\d s · one offset fits · sure windows 3\/3$/);
    expect(shown()[1]).toContain('worked out anew');
    expect(shown().join()).not.toMatch(/[가-힣{}]/);
  });

  it('shows nothing of it once other lyrics are on', async () => {
    statsOn();
    await wait(60_000);
    expect(shown()).toHaveLength(4);
    lyrics.data = { ...(lyrics.data as object), lines: LINES.map((l) => ({ ...l, timeMs: l.timeMs + 500 })) };
    act(() => usePlayer.setState((s) => ({ nowPlaying: { ...s.nowPlaying! } })));
    act(() => setLocale('en'));
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <NerdStats key="again" />
        </QueryClientProvider>,
      ),
    );
    expect(shown()).toEqual([]);
  });
});

describe('what is written down', () => {
  /** The thresholds of today: each has to follow from the numbers kept of the whole song and its halves. */
  const failing = (w: NonNullable<AutoSync['evidence']>['windows'][number], i: number, all: (typeof w)[]) => {
    const tests: Partial<Record<Flaw, boolean>> = i
      ? { rival: Math.abs(w.ms! - all[0]!.ms!) > 160, prominence: w.prominence < 2.5 }
      : { rival: w.lead < 0.1 };
    return Object.entries(tests).filter(([, fails]) => fails).map(([name]) => name).sort();
  };

  it('is enough to judge it again: K, every number, and which tests it failed', async () => {
    const { evidence, ms, kind } = await measured();
    expect(kind).toBe('constant');
    expect(evidence).toMatchObject({ windowsAsked: 3, wide: false, action: 'apply' });
    expect(evidence!.windows.map((w) => w.centerSec)).toEqual([LENGTH / 2, LENGTH / 4, (LENGTH * 3) / 4]);
    expect(Math.abs(evidence!.windows[0]!.ms! - WHOLE_BIAS_SEC.word * 1000 - ms)).toBeLessThanOrEqual(5);
    for (const [i, w] of evidence!.windows.entries()) {
      expect(w).toMatchObject({ failed: [], source: 'fresh' });
      expect(failing(w, i, evidence!.windows)).toEqual([]);
      expect(w.edgeSec).toBeCloseTo(6 - w.ms! / 1000, 1);
    }
    expect(world.workers).toEqual([{ ended: true }]);
  });

  it('says so when nobody could be sure, and why', async () => {
    const next = random(9);
    world.curve = { vocals: Array.from({ length: 9000 }, () => 0.5 * next()), levelDb: Array.from({ length: 9000 }, () => -20) };
    const { evidence, kind, ms, state } = await measured();
    expect({ kind, ms, state }).toEqual({ kind: 'unsure', ms: 0, state: 'recorded' });
    expect(evidence).toMatchObject({ windowsAsked: 3, action: null });
    expect(evidence!.windows.some((w) => w.failed.length)).toBe(true);
    for (const [i, w] of evidence!.windows.entries()) {
      expect(failing(w, i, evidence!.windows)).toEqual(w.failed.filter((f) => f !== 'edge').sort());
    }
  });

  it('marks on screen the numbers that failed', async () => {
    world.curve = { vocals: Array.from({ length: 9000 }, () => 0.1), levelDb: Array.from({ length: 9000 }, () => -20) };
    statsOn();
    await wait(60_000);
    expect(shown()[0]).toBe('측정(기록만) ?초 · 확신 부족 · 확신 구간 0/3');
    expect(shown()[1]).toMatch(/구간 \?✗초 .* 목소리 0\.10\/0\.00\/0% .* 탈락 · 새로 계산$/);
  });

  it('is of a kept analysis only in a wide search: that one lacks the loudness a whole song is judged by', async () => {
    // Two of its runs, which cover the window in the middle and none of the others.
    const startFrame = Math.round(((LENGTH / 2 - 22) * RATE) / HOP);
    const vocals = [startFrame + 958, startFrame].map((from) => ({
      startSec: (from * HOP) / RATE,
      fps: RATE / HOP,
      curve: world.curve.vocals.slice(from, from + 959),
    }));
    world.analyses.set(ID, { fileKey: ID, analysisVersion: ANALYSIS_VERSION, durationSec: LENGTH, vocals, energyCurve: new Array(30).fill(1) });
    world.origins.set(ID, { origin: 'youtube', analysisVersion: ANALYSIS_VERSION, durationSec: LENGTH });
    const { evidence, kind } = await measured();
    expect(kind).toBe('constant');
    expect(evidence!.windows.map((w) => w.source)).toEqual(['fresh', 'fresh', 'fresh']);
    const wide = await measured({ wide: true });
    expect(new Set(wide.evidence!.windows.map((w) => w.source))).toEqual(new Set(['reused', 'fresh']));
  });

  it('says when a window could not be heard', async () => {
    fetchTrackAudio.mockResolvedValueOnce({ bytes: new Uint8Array(1).buffer, musicVideo: false, mime: '', truncated: true, origin: 'youtube' });
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData = async () => ({ length: 70 * RATE, duration: 70, numberOfChannels: 1, getChannelData: () => PCM.subarray(0, 70 * RATE) });
      },
    );
    const { evidence } = await measured();
    expect(evidence!.windowsAsked).toBe(3);
    expect(evidence!.windows.map((w) => w.source)).toEqual(['fresh', 'fresh', null]);
    expect(evidence!.windows[0]!.failed).toContain('voice');
    expect(evidence!.windows[2]).toMatchObject({ ms: null, edgeSec: null, voice: { high: 0, range: 0, sung: 0 } });
  });

  it('of a wide search is a proposal at most, from a single download', async () => {
    world.curve = heardLate(20, BIAS_SEC.word);
    const { evidence, ms, state } = await measured({ wide: true });
    expect(Math.abs(ms - 20_000)).toBeLessThanOrEqual(100);
    expect(state).toBe('recorded');
    expect(evidence).toMatchObject({ wide: true, action: 'propose' });
    for (const w of evidence!.windows) expect(w.edgeSec).toBeGreaterThan(1.8);
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
    expect(world.workers.length).toBeGreaterThan(1);
    expect(world.workers.every((w) => w.ended)).toBe(true);
  });

  it('has the same idea of a voice as the method itself', () => {
    const next = random(17);
    const seen = { yes: 0, no: 0 };
    for (let i = 0; i < 400; i++) {
      const [height, share, floor] = [next(), next(), 0.4 * next()];
      const n = 300 + Math.floor(200 * next());
      const window: VocalWindow = {
        startFrame: 0,
        seams: [],
        vocals: Array.from({ length: n }, (_, f) => ((f % 50) / 50 < share ? height : floor) + 0.05 * next()),
        levelDb: Array.from({ length: n }, () => (next() < 0.1 ? -60 : -20)),
      };
      const { high, range, sung } = voiceNumbers(window);
      const { hasVoice } = prepareVoice(window, 'word');
      expect(high >= 0.3 && range >= 0.15 && sung >= 0.08 && sung <= 0.92).toBe(hasVoice);
      seen[hasVoice ? 'yes' : 'no']++;
    }
    expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(50);
  });

  it('is nothing when the song is left while it is fetched', async () => {
    const leaving = new AbortController();
    const work = measureSong(job(), leaving.signal);
    const failed = expect(work).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(1500);
    leaving.abort();
    await failed;
    expect(world.workers).toEqual([{ ended: true }]);
  });
});

it('a line without words costs nothing: not a download', async () => {
  await expect(measureSong(job({ lines: [line(0, '')] }), new AbortController().signal)).rejects.toThrow('no line');
  expect(fetchTrackAudio).not.toHaveBeenCalled();
});

// The last one here: it loads every module anew, which any test after it would have to wait for.
describe('for a listener with the lyrics sync info off', () => {
  it('opening the lyrics is enough to have a lossless sound compared with YouTube’s, and nothing else is measured', async () => {
    stopObserving();
    vi.resetModules(); // the panel's file does its part when it is loaded: as in an app just started
    const { envelopeOf, ENVELOPE_RATE } = await import('./delta/envelope');
    const { song } = await import('./delta/testSounds');
    heads.youtubeHead.mockResolvedValue(envelopeOf(song(7, { hiss: 0.001 }), ENVELOPE_RATE));
    heads.losslessHead.mockResolvedValue(envelopeOf(song(7, { lateSec: 1.5, hiss: 0.002 }), ENVELOPE_RATE));

    const fresh = {
      ...(await import('@/state/player')),
      ...(await import('@/state/ui')),
      ...(await import('@/lib/queryClient')),
      ...(await import('./audioIdentity')),
      ...(await import('./store')),
    };
    const observer = new QueryObserver(fresh.queryClient, { queryKey: ['lyrics', ID], queryFn: () => null, staleTime: Infinity });
    fresh.queryClient.setQueryData(['lyrics', ID], lyrics.data);
    const close = observer.subscribe(() => {});
    fresh.useUi.setState({ fullScreen: false, sidePanel: 'lyrics' });
    fresh.usePlayer.setState({ showNerdStats: true, showLyricsSyncStats: false, status: 'playing', nowPlaying: usePlayer.getState().nowPlaying });
    const from = { configId: 'lossless:tidal', sourceName: 'Tidal', trackId: '1', url: 'https://cdn.test/a.flac', transport: null, format: { kbps: 1000 } };
    fresh.noteAudioSource({ videoId: ID, addon: null, stream: { mode: 'direct' } } as LoadedTrack, LENGTH);
    fresh.noteStartingSource(ID, from as never, LENGTH + 0.5, true);
    await wait(60_000);
    expect(heads.losslessHead).not.toHaveBeenCalled(); // no lyrics were opened yet

    await import('@/shell/LyricsPanel');
    await wait(29_000);
    expect(heads.losslessHead).not.toHaveBeenCalled();
    await wait(3000);
    await vi.waitFor(async () => (await wait(10), expect(heads.losslessHead).toHaveBeenCalled())); // its modules load in real time
    expect(heads.losslessHead).toHaveBeenCalledExactlyOnceWith(from, expect.any(AbortSignal));
    expect(heads.youtubeHead).toHaveBeenCalledExactlyOnceWith(ID, expect.any(AbortSignal));
    await vi.waitFor(async () => (await wait(10), expect(fresh.songRecord(ID)?.deltas).toMatchObject([{ toAudio: 'addon:lossless:tidal:1', ms: 1500 }])));
    expect(fresh.usePlayer.getState().showLyricsSyncStats).toBe(false);
    expect(fresh.songRecord(ID)?.auto).toBeUndefined();
    expect(fetchTrackAudio).not.toHaveBeenCalled();
    expect(world.workers).toEqual([]);

    const timers = vi.getTimerCount();
    (await import('./MeasureStats')).stopObserving();
    expect(vi.getTimerCount()).toBe(timers - 1);
    close();
    fresh.queryClient.clear();
  });
});
