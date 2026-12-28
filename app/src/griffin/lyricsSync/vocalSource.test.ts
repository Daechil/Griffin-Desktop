// @vitest-environment happy-dom
// AutoMix's analyzer runs for real here, over made-up songs and a made-up vocal model.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackAnalysis } from '@/playback/automix/analysis/types';
import { prepareVoice, type VocalWindow } from './align/score';
import { HOP_SEC } from './align/target';

const SR = 44100;
const HOP = 1024;

const { world, fetchTrackAudio } = vi.hoisted(() => {
  const world = {
    /** What each file decodes to, by its first byte. */
    songs: new Map<number, Float32Array>(),
    /** The videos with a downloaded copy, and that copy's mark. */
    downloads: new Map<string, number>(),
    analyses: new Map<string, unknown>(),
    origins: new Map<string, unknown>(),
    truncated: false,
    /** Whether what a worker answers cannot be read back. */
    unreadable: false,
    model: null as null | ((left: Float32Array, right: Float32Array) => Promise<Float32Array | null>),
    workers: [] as { name: string; asked: number; ended: boolean }[],
    decodedAt: [] as number[],
  };
  const fetchTrackAudio = vi.fn(async (videoId: string, _signal?: AbortSignal, options: { allowLocal?: boolean } = {}) => {
    const copy = options.allowLocal === false ? undefined : world.downloads.get(videoId);
    return { bytes: new Uint8Array([copy ?? 1]).buffer, musicVideo: false, mime: '', truncated: world.truncated, origin: copy ? 'local' : 'youtube' };
  });
  return { world, fetchTrackAudio };
});

vi.mock('@/playback/automix/fetchAudio', () => ({ fetchTrackAudio }));
vi.mock('@/playback/automix/db', () => ({
  getAnalysis: async (id: string) => structuredClone(world.analyses.get(id)),
  putAnalysis: async (a: TrackAnalysis) => void world.analyses.set(a.fileKey, structuredClone(a)),
}));
vi.mock('idb', () => ({
  openDB: async () => ({
    getAll: async () => [],
    get: async (_s: string, key: string) => world.origins.get(key),
    put: async (_s: string, value: unknown, key: string) => void world.origins.set(key, value),
  }),
}));
/** The model's stand-in: how loud each frame is, over the sound its spectrum would be taken from. */
vi.mock('@/playback/automix/analysis/models', async (original) => ({
  ...(await original<typeof import('@/playback/automix/analysis/models')>()),
  vocalCurve: async (left: Float32Array, right: Float32Array) => (world.model ? world.model(left, right) : loudness(left, right)),
}));

function loudness(left: Float32Array, right: Float32Array): Float32Array {
  return Float32Array.from({ length: Math.floor(left.length / HOP) + 1 }, (_, f) => {
    let sum = 0;
    let n = 0;
    for (let i = Math.max(0, f * HOP - HOP); i < Math.min(left.length, f * HOP + HOP); i++, n++) sum += Math.abs(left[i]!) + Math.abs(right[i]!);
    return Math.min(1, sum / n / 2);
  });
}

import { ANALYSIS_VERSION } from '@/playback/automix/analysis/types';
import { VOCAL_FPS, vocalCurve } from '@/playback/automix/analysis/models';
import { analyzer } from '@/playback/automix/analysis/analyzer';
import { sameAudioKey } from './offsets';
import { storedVocals, youtubeVocals, type VocalRequest } from './vocalSource';

class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly log: (typeof world.workers)[number];
  constructor(url: URL) {
    world.workers.push((this.log = { name: /([\w.]+)\.ts/.exec(String(url))![1]!, asked: 0, ended: false }));
  }
  postMessage(message: any) {
    this.log.asked++;
    const answer = (data: unknown) => void (this.log.ended || (world.unreadable ? this.onmessageerror?.() : this.onmessage?.({ data })));
    if (this.log.name === 'vocal.worker') void runVocalWorker(message, answer);
    else if (this.log.name === 'analysis.worker') answer({ type: 'result', result: { vocals: [], gridConfidence: 0, energyCurve: LOUD } });
    else
      void Promise.all(
        message.vocalWindows.map(async (w: { offsetSec: number; left: Float32Array; right: Float32Array }) => ({
          startSec: w.offsetSec,
          fps: VOCAL_FPS,
          curve: Array.from((await vocalCurve(w.left, w.right))!),
        })),
      ).then((vocals) => answer({ type: 'result', result: { ...message.result, vocals } }));
  }
  terminate() {
    this.log.ended = true;
  }
}

/** The real worker's own handler, in this thread. */
async function runVocalWorker(data: unknown, answer: (data: unknown) => void) {
  await import('./vocal.worker');
  vi.stubGlobal('postMessage', answer);
  await (self.onmessage as unknown as (e: { data: unknown }) => Promise<void>)({ data });
}

/** Singing (loud) and rests (almost silent), the same at every rate it is decoded at. */
function song(durationSec: number, seed: number): Float32Array {
  const out = new Float32Array(Math.round(durationSec * SR));
  let at = 0;
  for (let i = 0; at < out.length; i++) {
    const length = Math.round((0.7 + ((i * 37 * seed) % 11) / 7) * SR);
    out.fill(i % 2 ? 0.5 + ((i * seed) % 5) / 12 : 0.001, at, at + length);
    at += length;
  }
  return out;
}

const DURATION = 200.413;
/** The level of each 8 s phrase of a song that is never quiet. */
const LOUD: number[] = Array.from({ length: 26 }, (_, i) => (i % 2 ? 1 : 0.6));
const YOUTUBE = song(DURATION, 3);
const FLAC = song(DURATION, 7);

beforeEach(() => {
  for (const kept of [world.songs, world.downloads, world.analyses, world.origins]) kept.clear();
  world.songs.set(1, YOUTUBE).set(2, FLAC);
  world.truncated = false;
  world.unreadable = false;
  world.model = null;
  world.workers = [];
  world.decodedAt = [];
  fetchTrackAudio.mockClear();
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      constructor(readonly options: { sampleRate: number }) {}
      async decodeAudioData(bytes: ArrayBuffer) {
        const { sampleRate } = this.options;
        world.decodedAt.push(sampleRate);
        const full = world.songs.get(new Uint8Array(bytes)[0]!)!;
        const pcm = sampleRate === SR ? full : full.slice(0, Math.floor((full.length * sampleRate) / SR));
        return { length: pcm.length, duration: pcm.length / sampleRate, numberOfChannels: 2, sampleRate, getChannelData: () => pcm };
      }
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

let songs = 0;
const newId = () => `song${++songs}`;
const signal = () => new AbortController().signal;
const request = (videoId: string, over: Partial<VocalRequest> = {}): VocalRequest => ({
  videoId,
  durationSec: DURATION,
  playing: `yt:${videoId}`,
  centersSec: [22],
  mayDownload: true,
  ...over,
});

/** Has AutoMix analyse the song, and waits until all of it is on the disk. */
async function analysed(videoId: string) {
  analyzer.request(videoId, { title: '', artist: '' }, true);
  await vi.waitFor(() => expect(analyzer.statusOf(videoId)).toBe('done'), 5000);
  await vi.waitFor(() => expect(world.origins.has(videoId)).toBe(true));
  expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
  world.workers = [];
  fetchTrackAudio.mockClear();
}

/** Frames of the song where singing starts or stops. */
const edges = (w: VocalWindow) => Array.from({ length: w.vocals.length - 1 }, (_, i) => i + 1).filter((f) => w.vocals[f]! > 0.25 !== w.vocals[f - 1]! > 0.25).map((f) => f + w.startFrame);
/** The song itself at a frame. */
const expected = (pcm: Float32Array, w: VocalWindow) => loudness(pcm.subarray(0), pcm).slice(w.startFrame, w.startFrame + w.vocals.length);

describe('vocals worked out anew', () => {
  it('are the song\'s own frames, in windows joined in their middle', async () => {
    const id = newId();
    const { audioKey, windows } = await youtubeVocals(request(id, { centersSec: [21.65, 100, 178.7] }), signal());
    expect(audioKey).toBe(`yt:${id}`);
    expect(windows).toHaveLength(3);
    for (const w of windows) {
      expect(w!.vocals.length).toBe(Math.floor(43.3 / HOP_SEC));
      expect(w!.levelDb.length).toBe(w!.vocals.length);
      expect(w!.seams).toHaveLength(1);
      expect(Math.abs(w!.seams[0]! - w!.vocals.length / 2)).toBeLessThanOrEqual(2);
      const truth = expected(YOUTUBE, w!);
      const off = Array.from(w!.vocals).map((v, f) => Math.abs(v - truth[f]!));
      expect(Math.max(...off)).toBeLessThan(1e-3);
    }
    expect(windows[1]!.startFrame).toBe(Math.round((100 - 43.3 / 2) / HOP_SEC));
    expect(world.decodedAt).toEqual([SR]);
  });

  it('say how loud the sound was, for the quiet frames to be dropped', async () => {
    const { windows } = await youtubeVocals(request(newId()), signal());
    const { vocals, levelDb } = windows[0]!;
    const at = Array.from(vocals).findIndex((_, f) => f > 1 && [-1, 0, 1].every((d) => vocals[f + d]! > 0.45));
    expect(levelDb[at]).toBeCloseTo(20 * Math.log10(vocals[at]!), 0);
    expect(Math.min(...Array.from(levelDb))).toBeCloseTo(-60, 0);
    expect(prepareVoice(windows[0]!, 'word').hasVoice).toBe(true);
  });

  it('leave out the ends of a run, which saw where the sound was cut', async () => {
    world.model = async (left, right) => loudness(left, right).map((v, f, all) => (f < 4 || f >= all.length - 4 ? 1 : v));
    const { windows } = await youtubeVocals(request(newId(), { centersSec: [60, 140] }), signal());
    for (const w of windows) expect(Math.max(...Array.from(w!.vocals))).toBeLessThan(0.9);
  });

  it('overlap their two runs more in a song shorter than a window', async () => {
    world.songs.set(1, song(31.2, 3));
    const { windows } = await youtubeVocals(request(newId(), { durationSec: 31.2, centersSec: [15.6] }), signal());
    const [w] = windows;
    expect(w!.startFrame).toBe(0);
    expect(w!.vocals.length).toBe(Math.floor(31.2 / HOP_SEC));
    expect(Math.abs(w!.seams[0]! - w!.vocals.length / 2)).toBeLessThanOrEqual(2);
    const truth = expected(world.songs.get(1)!, w!);
    expect(Math.max(...Array.from(w!.vocals).map((v, f) => Math.abs(v - truth[f]!)))).toBeLessThan(1e-3);
  });

  it('reach the end of a song whose length was rounded up, but do not stand in for another cut', async () => {
    const [rounded, longer] = [201, 230];
    const { windows } = await youtubeVocals(request(newId(), { durationSec: rounded, centersSec: [rounded - 43.3 / 2] }), signal());
    expect(windows[0]!.startFrame + windows[0]!.vocals.length).toBe(Math.floor(YOUTUBE.length / HOP) + 1);
    const other = await youtubeVocals(request(newId(), { durationSec: longer, centersSec: [30, longer - 43.3 / 2] }), signal());
    expect(other.windows.map((w) => w !== null)).toEqual([true, false]);
  });

  it('cover only what was decoded of a file that was cut short', async () => {
    world.truncated = true;
    world.songs.set(1, YOUTUBE.slice(0, 60 * SR));
    const { windows } = await youtubeVocals(request(newId(), { centersSec: [22, 38.2, 38.6, 100] }), signal());
    expect(windows.map((w) => w !== null)).toEqual([true, true, false, false]);
  });

  it('come out of one worker, which ends with the last of them', async () => {
    await youtubeVocals(request(newId(), { centersSec: [22, 100] }), signal());
    expect(world.workers).toEqual([{ name: 'vocal.worker', asked: 4, ended: true }]);
  });

  it('let the decoded song go before the model runs: in a later task, as the one that decoded it still holds on to it', async () => {
    const order: string[] = [];
    await new Promise((resolve) => setTimeout(resolve, 10)); // the worker of the test before collects after its last run
    vi.stubGlobal('gc', () => order.push(`gc with ${world.workers.length} workers`));
    const decode = OfflineAudioContext.prototype.decodeAudioData;
    vi.spyOn(OfflineAudioContext.prototype, 'decodeAudioData').mockImplementation(function (this: OfflineAudioContext, ...args) {
      setTimeout(() => order.push('next task'));
      return decode.apply(this, args);
    });
    await youtubeVocals(request(newId()), signal());
    expect(order.slice(0, 2)).toEqual(['next task', 'gc with 0 workers']);
  });

  it('give the model the sound as it was, also where it goes beyond full scale', async () => {
    const loud = YOUTUBE.map((v, i) => 1.9 * v * (i % 3 ? 1 : -1));
    world.songs.set(1, loud);
    let off = 0;
    let at = 0;
    world.model = async (left, right) => {
      if (!at++) for (let i = 0; i < left.length; i += 7) off = Math.max(off, Math.abs(left[i]! - loud[i]!), Math.abs(right[i]! - loud[i]!));
      return loudness(left, right);
    };
    await youtubeVocals(request(newId(), { centersSec: [21.65] }), signal());
    expect(at).toBe(2);
    expect(off).toBeLessThan(1.3e-4);
  });

  it.each([
    ['cannot load', async () => null],
    ['fails', async () => Promise.reject(new Error('out of memory'))],
  ])('end the worker when the model %s', async (_name, model) => {
    world.model = model;
    await expect(youtubeVocals(request(newId()), signal())).rejects.toThrow();
    expect(world.workers).toEqual([{ name: 'vocal.worker', asked: 1, ended: true }]);
  });

  it('end the worker when its answer cannot be read, rather than wait for ever', async () => {
    world.unreadable = true;
    await expect(youtubeVocals(request(newId()), signal())).rejects.toThrow('could not be read');
    expect(world.workers).toEqual([{ name: 'vocal.worker', asked: 1, ended: true }]);
  });

  describe('let the decoded song go once the song is left', () => {
    const tasks = async (count: number) => {
      for (let i = 0; i < count; i++) await new Promise((resolve) => setTimeout(resolve));
    };
    /** The song, telling of each piece that is cut out of it. */
    const watched = (onCut: () => void) => {
      const pcm = YOUTUBE.subarray(0);
      const cut = vi.fn((from?: number, to?: number) => {
        onCut();
        return YOUTUBE.subarray(from, to);
      });
      world.songs.set(1, Object.assign(pcm, { subarray: cut }));
      return cut;
    };
    const centersSec = [22, 60, 100, 140, 178];

    it('with no further window cut out', async () => {
      const leaving = new AbortController();
      const cut = watched(() => leaving.abort());
      await expect(youtubeVocals(request(newId(), { centersSec }), leaving.signal)).rejects.toMatchObject({ name: 'AbortError' });
      await tasks(20);
      expect(cut).toHaveBeenCalledTimes(4); // both sides of the first window's two runs
      expect(world.workers).toEqual([]);
    });

    it('with none at all, if it was still being decoded', async () => {
      const cut = watched(() => {});
      const leaving = new AbortController();
      const decode = OfflineAudioContext.prototype.decodeAudioData;
      let decoded = () => {};
      vi.spyOn(OfflineAudioContext.prototype, 'decodeAudioData').mockImplementation(async function (this: OfflineAudioContext, ...args) {
        await new Promise<void>((resolve) => (decoded = resolve));
        return decode.apply(this, args);
      });
      const work = youtubeVocals(request(newId(), { centersSec }), leaving.signal);
      const refused = expect(work).rejects.toMatchObject({ name: 'AbortError' });
      await tasks(3);
      leaving.abort();
      await refused;
      decoded();
      await tasks(20);
      expect(world.decodedAt).toEqual([SR]);
      expect(cut).not.toHaveBeenCalled();
    });
  });

  it('stop at once when the song is left: while the model runs, and before it starts', async () => {
    world.model = () => new Promise(() => {});
    const leaving = new AbortController();
    const work = youtubeVocals(request(newId()), leaving.signal);
    await vi.waitFor(() => expect(world.workers).toHaveLength(1));
    leaving.abort();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.workers).toEqual([{ name: 'vocal.worker', asked: 1, ended: true }]);

    const early = new AbortController();
    fetchTrackAudio.mockImplementationOnce(() => new Promise(() => {}));
    const waiting = youtubeVocals(request(newId()), early.signal);
    await vi.waitFor(() => expect(fetchTrackAudio).toHaveBeenLastCalledWith(expect.anything(), early.signal, expect.anything()));
    early.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.workers).toHaveLength(1);
  });

  it('are not begun once the song is left: neither decoded, nor given a worker', async () => {
    // Left in the moment between the download and the decoding.
    const leaving = new AbortController();
    fetchTrackAudio.mockResolvedValueOnce({
      bytes: new Uint8Array([1]).buffer, musicVideo: false, mime: '', truncated: false,
      get origin() {
        leaving.abort();
        return 'youtube';
      },
    });
    await expect(youtubeVocals(request(newId()), leaving.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.decodedAt).toEqual([]);

    // And between the decoding and the worker.
    const later = new AbortController();
    vi.stubGlobal('gc', () => later.abort());
    await expect(youtubeVocals(request(newId()), later.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(world.decodedAt).toEqual([SR]);
    expect(world.workers).toEqual([]);
  });
});

describe("vocals from AutoMix's analysis", () => {
  // The opening's two windows and the ending's three, the latter off the frame grid.
  const centers = [21.65, 22.4, 157, 170, 178.7];

  it('are within a frame of the same stretch worked out anew', async () => {
    const [kept, anew] = [newId(), newId()];
    await analysed(kept);
    const stored = await youtubeVocals(request(kept, { centersSec: centers }), signal());
    expect(world.workers).toEqual([]);
    expect(fetchTrackAudio).not.toHaveBeenCalled();
    const fresh = await youtubeVocals(request(anew, { centersSec: centers }), signal());
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
    centers.forEach((_, i) => {
      const [a, b] = [stored.windows[i]!, fresh.windows[i]!];
      expect(Math.abs(a.startFrame - b.startFrame)).toBeLessThanOrEqual(1);
      expect(Math.abs(a.vocals.length - b.vocals.length)).toBeLessThanOrEqual(1);
      expect(edges(b).length).toBeGreaterThan(10);
      expect(edges(a)).toHaveLength(edges(b).length);
      edges(a).forEach((edge, k) => expect(Math.abs(edge - edges(b)[k]!)).toBeLessThanOrEqual(1));
      expect(a.seams.length).toBeGreaterThanOrEqual(1);
      expect(prepareVoice(a, 'word').hasVoice).toBe(true);
    });
  });

  it('reach the end of the song, also where the player has it a little longer', async () => {
    const id = newId();
    await analysed(id);
    for (const durationSec of [DURATION, DURATION + 0.4, DURATION - 0.4]) {
      const { windows } = await youtubeVocals(request(id, { durationSec, centersSec: [durationSec - 43.3 / 2], mayDownload: false }), signal());
      expect(windows[0]).not.toBeNull();
    }
  });

  it('are left where they do not reach, and the rest is worked out', async () => {
    const id = newId();
    await analysed(id);
    const { windows } = await youtubeVocals(request(id, { centersSec: [22, 100] }), signal());
    expect(windows.every(Boolean)).toBe(true);
    expect(world.workers).toEqual([{ name: 'vocal.worker', asked: 2, ended: true }]);
    // The analyzer still holds YouTube's own sound: nothing is fetched twice.
    expect(fetchTrackAudio).not.toHaveBeenCalled();
  });

  /** As the disk has it: the end's windows were read from the back. */
  const onDisk = (id: string, over: Partial<TrackAnalysis> = {}, origin: string | null = 'youtube') => {
    const window = (958 * HOP) / SR;
    const startsSec = [0, window, 1, 2, 3].map((s, i) => (i < 2 ? s : DURATION - s * window));
    const kept = {
      fileKey: id,
      path: `youtube:${id}`,
      durationSec: DURATION,
      analysisVersion: ANALYSIS_VERSION,
      energyCurve: LOUD,
      vocals: startsSec.map((startSec, i) => ({ startSec, fps: VOCAL_FPS, curve: Array.from({ length: 959 }, () => i / 10) })),
      ...over,
    };
    world.analyses.set(id, kept);
    if (origin) world.origins.set(id, { origin, analysisVersion: kept.analysisVersion, durationSec: kept.durationSec });
    return id;
  };

  it('come in the order they are heard, also from a disk that has them backwards', async () => {
    const { runs } = (await storedVocals(onDisk(newId()), DURATION))!;
    expect(runs.map((r) => r.vocals[0])).toEqual([0, 0.1, 0.4, 0.3, 0.2]);
    expect(runs.map((r) => r.startFrame)).toEqual([...runs.map((r) => r.startFrame)].sort((a, b) => a - b));
    const { windows } = await youtubeVocals(request(onDisk(newId()), { centersSec: [170], mayDownload: false }), signal());
    const values = Array.from(windows[0]!.vocals);
    expect(new Set(values)).toEqual(new Set([0.4, 0.3, 0.2]));
    expect(values).toEqual([...values].sort((a, b) => b - a));
    // A seam is the first frame of the later run.
    expect(windows[0]!.seams).toEqual([values.indexOf(0.3), values.indexOf(0.2)]);
  });

  it.each<[string, Partial<TrackAnalysis>, string | null, boolean]>([
    ['YouTube, this version, this length', {}, 'youtube', true],
    ['half a second off', { durationSec: DURATION + 0.499 }, 'youtube', true],
    ['more than half a second off', { durationSec: DURATION + 0.51 }, 'youtube', false],
    ['more than half a second short', { durationSec: DURATION - 0.51 }, 'youtube', false],
    ['an older version', { analysisVersion: ANALYSIS_VERSION - 1 }, 'youtube', false],
    ['a downloaded file', {}, 'local', false],
    ['one from before its source was kept', {}, null, false],
    ['one without vocals', { vocals: [] }, 'youtube', false],
  ])('are used only if all agrees: %s', async (_name, over, origin, used) => {
    const id = onDisk(newId(), over, origin);
    expect((await storedVocals(id, DURATION)) !== null).toBe(used);
    const { windows } = await youtubeVocals(request(id, { mayDownload: false }), signal());
    expect(windows[0] !== null).toBe(used);
  });

  /** LOUD, but for the phrases at [quiet]. */
  const levels = (quiet: number[], level = 0.24) => LOUD.map((x, i) => (quiet.includes(i) ? level : x));

  it.each<[string, number[] | undefined, number, boolean]>([
    ['the opening of a song loud throughout', LOUD, 22, true],
    ['an opening with a quiet phrase', levels([0]), 22, false],
    ['one that is only softer', levels([0], 0.26), 22, true],
    ['an opening while the end dies away', levels([24, 25]), 22, true],
    ['an end dying away', levels([24, 25]), 170, false],
    ['an end after a quiet opening', levels([0, 1]), 170, true],
    ['an analysis without its levels', undefined, 22, false],
    ['levels that are no numbers', levels([1], NaN), 22, false],
  ])('are left where the sound may be too quiet to count: %s', async (_name, energyCurve, center, used) => {
    const id = onDisk(newId(), { energyCurve } as Partial<TrackAnalysis>);
    const kept = await youtubeVocals(request(id, { centersSec: [center], mayDownload: false }), signal());
    expect(kept.sources).toEqual([used ? 'reused' : null]);
    // Where it may be fetched, the loudness is had with the vocals.
    const { sources, windows } = await youtubeVocals(request(id, { centersSec: [center] }), signal());
    expect(sources).toEqual([used ? 'reused' : 'fresh']);
    expect(Array.from(windows[0]!.levelDb).some((db) => db < 0)).toBe(!used);
  });

  it('are not measured against the length of another sound', async () => {
    const id = onDisk(newId());
    for (const playing of ['addon:lossless:tidal:1', 'local:0123456789abcdef', 'yt:other', null]) {
      expect((await youtubeVocals(request(id, { playing, mayDownload: false }), signal())).windows).toEqual([null]);
    }
  });
});

describe('a song with a lossless copy downloaded', () => {
  const downloaded = () => {
    const id = newId();
    world.downloads.set(id, 2);
    return id;
  };

  it("is heard as YouTube serves it, though AutoMix analysed and still holds the file", async () => {
    const id = downloaded();
    await analysed(id);
    expect(world.origins.get(id)).toMatchObject({ origin: 'local' });
    expect((world.analyses.get(id) as TrackAnalysis).path).toBe(`youtube:${id}`);
    expect((await analyzer.bytes.get(id))!.origin).toBe('local');

    const { audioKey, windows } = await youtubeVocals(request(id, { centersSec: [22, 178.7] }), signal());
    expect(sameAudioKey(audioKey, `yt:${id}`)).toBe(true);
    expect(fetchTrackAudio).toHaveBeenCalledTimes(1);
    expect(fetchTrackAudio.mock.calls[0]![2]).toMatchObject({ allowLocal: false });
    for (const w of windows) {
      const off = (pcm: Float32Array) => Math.max(...Array.from(expected(pcm, w!)).map((v, f) => Math.abs(v - w!.vocals[f]!)));
      expect(off(YOUTUBE)).toBeLessThan(1e-3);
      expect(off(FLAC)).toBeGreaterThan(0.3);
    }
  });

  it('has no vocals at all where YouTube may not be asked', async () => {
    const id = downloaded();
    await analysed(id);
    expect((await youtubeVocals(request(id, { mayDownload: false }), signal())).windows).toEqual([null]);
    expect(fetchTrackAudio).not.toHaveBeenCalled();
    expect(world.workers).toEqual([]);
  });

  it('is refused rather than named YouTube, should a file come all the same', async () => {
    fetchTrackAudio.mockResolvedValueOnce({ bytes: new Uint8Array([2]).buffer, musicVideo: false, mime: '', truncated: false, origin: 'local' });
    await expect(youtubeVocals(request(downloaded()), signal())).rejects.toThrow();
    expect(world.workers).toEqual([]);
  });
});
