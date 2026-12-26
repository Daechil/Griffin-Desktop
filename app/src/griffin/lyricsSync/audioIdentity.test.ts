// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackAudio } from '@/playback/automix/fetchAudio';
import type { TrackAnalysis } from '@/playback/automix/analysis/types';
import { useDownloads } from '@/playback/downloadedStore';
import type { LoadedTrack } from '@/playback/youtube/engine';
import { addonDurationKey, sameAudioKey } from './offsets';

const { disk } = vi.hoisted(() => ({ disk: { rows: new Map<string, unknown>(), fails: false } }));
vi.mock('idb', () => ({
  openDB: async () => ({
    getAll: async () => [],
    get: async (_store: string, key: string) => {
      if (disk.fails) throw new Error('read failed');
      return structuredClone(disk.rows.get(key));
    },
    put: async (_store: string, value: unknown, key: string) => {
      if (disk.fails) throw new Error('write failed');
      disk.rows.set(key, structuredClone(value));
    },
  }),
}));

import { addonKey, analysisOrigin, audioKeyOf, localKey, noteAudioSource, useAudioIdentity, withOrigin, youtubeKey } from './audioIdentity';

const FOLDER = 'C:\\Users\\Somebody\\Music\\Griffin\\songs';
const PATH = `${FOLDER}\\Quartz Umbrella.flac`;

const loaded = (over: { mode?: LoadedTrack['stream']['mode']; addon?: LoadedTrack['addon'] } = {}): LoadedTrack => ({
  videoId: 'v1',
  title: 'T',
  author: 'A',
  durationSec: 213,
  thumbnails: [],
  client: 'VISIONOS',
  addon: over.addon ?? null,
  format: '',
  stream: { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null, mode: over.mode ?? (over.addon ? 'addon' : 'direct') },
  loudnessDb: null,
});
const tidal = (trackId: string) => loaded({ addon: { configId: 'lossless:tidal', name: 'Tidal', trackId } });

const saved = (over: { path?: string; sizeBytes?: number; downloadedAt?: number } = {}) => {
  const { path = PATH, sizeBytes = 30_000_000, downloadedAt = 1_700_000_000_000 } = over;
  useDownloads.setState({ downloaded: { v1: path }, meta: { v1: { track: { videoId: 'v1' } as never, ext: 'flac', sizeBytes, downloadedAt } } });
};

beforeEach(() => {
  localStorage.clear();
  disk.rows.clear();
  disk.fails = false;
  useDownloads.setState({ downloaded: {}, meta: {} });
  useAudioIdentity.setState({ trackId: null, audioKey: null });
});

describe('the name of a sound', () => {
  it('is the video for what YouTube serves, direct or over SABR', () => {
    expect(audioKeyOf(loaded(), 213.4)).toBe('yt:v1');
    expect(audioKeyOf(loaded({ mode: 'SABR' }), 213.4)).toBe('yt:v1');
    expect(youtubeKey('v1')).toBe('yt:v1');
  });

  it("is the source and its own track number for an addon's, whatever its length", () => {
    expect(audioKeyOf(tidal('4411'), 213.4)).toBe('addon:lossless:tidal:4411');
    expect(audioKeyOf(tidal('4411'), 0)).toBe('addon:lossless:tidal:4411');
  });

  it("falls back to the length the player found, not the queue's, and to nothing without one", () => {
    expect(audioKeyOf(tidal(''), 215.6)).toBe('addon:lossless:tidal:d216');
    expect(audioKeyOf(tidal(''), 215.6)).toBe(addonDurationKey('lossless:tidal', 215.6));
    for (const unknown of [0, NaN, Infinity, undefined]) expect(audioKeyOf(tidal(''), unknown)).toBeNull();
  });

  it('never takes a track number for a length', () => {
    const [a, b] = [addonKey('cfg', 'd213', 0)!, addonKey('cfg', 'd214', 0)!];
    expect(sameAudioKey(a, b)).toBe(false);
    expect(sameAudioKey(a, addonDurationKey('cfg', 213))).toBe(false);
    expect(sameAudioKey(addonKey('cfg', 'x:d213', 0)!, addonKey('cfg', 'x:d214', 0)!)).toBe(false);
    expect(addonKey('cfg', 'd213', 0)).toBe(a);
  });

  it('keeps an address an addon uses for a number out of the key', () => {
    const key = addonKey('cfg', 'https://cdn.test/a.flac?token=hush', 0)!;
    expect(key).toMatch(/^addon:cfg:h[0-9a-f]{16}$/);
    expect(addonKey('cfg', 'https://cdn.test/b.flac?token=hush', 0)).not.toBe(key);
  });

  it('is a hash for a file on this computer, without its path', () => {
    saved();
    const key = audioKeyOf(loaded({ mode: 'local' }), 213.4)!;
    expect(key).toMatch(/^local:[0-9a-f]{16}$/);
    expect(audioKeyOf(loaded({ mode: 'local' }), 213.4)).toBe(key);
    for (const other of [{ path: `${FOLDER}\\b.flac` }, { sizeBytes: 1 }, { downloadedAt: 1 }]) {
      saved(other);
      expect(audioKeyOf(loaded({ mode: 'local' }), 213.4)).not.toBe(key);
    }
  });

  it('is another hash on another installation, and nothing for a file nobody knows', () => {
    const here = localKey(PATH, 1, 2);
    localStorage.clear();
    expect(localKey(PATH, 1, 2)).not.toBe(here);
    expect(audioKeyOf(loaded({ mode: 'local' }), 213.4)).toBeNull();
  });

  it('never says YouTube of a source it does not know', () => {
    expect(audioKeyOf({ ...loaded(), stream: { ...loaded().stream, mode: 'cassette' as never } }, 213)).toBeNull();
  });
});

describe('a song whose source is replaced', () => {
  const kinds: [string, () => string | null][] = [
    ['YouTube', () => audioKeyOf(loaded(), 213)],
    ['an addon with its number', () => audioKeyOf(tidal('4411'), 213)],
    ['the same addon, another release', () => audioKeyOf(tidal('4412'), 213)],
    ['an addon without a number', () => audioKeyOf(tidal(''), 213)],
    ['another addon without one', () => audioKeyOf(loaded({ addon: { configId: 'other', name: 'O', trackId: '' } }), 213)],
    ['the downloaded file', () => (saved(), audioKeyOf(loaded({ mode: 'local' }), 213))],
  ];

  it.each(kinds.flatMap(([a], i) => kinds.slice(i + 1).map(([b], j) => [a, b, i, i + 1 + j] as const)))('%s and %s are two sounds', (_a, _b, i, j) => {
    expect(sameAudioKey(kinds[i]![1]()!, kinds[j]![1]()!)).toBe(false);
  });

  it('knows the same file again when its length reads a second off', () => {
    expect(sameAudioKey(audioKeyOf(tidal(''), 213.4)!, audioKeyOf(tidal(''), 213.6)!)).toBe(true);
    expect(sameAudioKey(audioKeyOf(tidal('4411'), 213.4)!, audioKeyOf(tidal('4411'), 213.6)!)).toBe(true);
  });

  it('is noted with the song it belongs to', () => {
    noteAudioSource(loaded(), 213);
    expect(useAudioIdentity.getState()).toEqual({ trackId: 'v1', audioKey: 'yt:v1' });
    noteAudioSource(tidal('4411'), 213);
    expect(useAudioIdentity.getState()).toEqual({ trackId: 'v1', audioKey: 'addon:lossless:tidal:4411' });
  });

  it('never keeps a song from playing: what cannot be named is unknown', () => {
    noteAudioSource(loaded(), 213);
    expect(() => noteAudioSource({ videoId: 'v2' } as LoadedTrack, 213)).not.toThrow();
    expect(useAudioIdentity.getState()).toEqual({ trackId: 'v2', audioKey: null });
  });
});

describe('what an analysis was made of', () => {
  const analysis = (over: Partial<TrackAnalysis> = {}) => ({ fileKey: 'v1', durationSec: 213.37, analysisVersion: 8, path: 'youtube:v1', ...over }) as TrackAnalysis;
  const audio = (origin: TrackAudio['origin']) => Promise.resolve({ bytes: new ArrayBuffer(0), musicVideo: false, mime: '', origin });

  it('is kept beside it, whatever the analysis says of itself', async () => {
    const made = analysis();
    expect(await withOrigin(audio('local'), Promise.resolve(made))).toBe(made);
    await vi.waitFor(async () => expect(await analysisOrigin(made)).toBe('local'));
    await withOrigin(audio('youtube'), Promise.resolve(made));
    await vi.waitFor(async () => expect(await analysisOrigin(made)).toBe('youtube'));
  });

  it('is unknown for one made before it was kept, and for any but the very one', async () => {
    expect(await analysisOrigin(analysis())).toBeNull();
    await withOrigin(audio('youtube'), Promise.resolve(analysis()));
    await vi.waitFor(async () => expect(await analysisOrigin(analysis())).toBe('youtube'));
    expect(await analysisOrigin(analysis({ durationSec: 213.38 }))).toBeNull();
    expect(await analysisOrigin(analysis({ analysisVersion: 9 }))).toBeNull();
    expect(await analysisOrigin(analysis({ fileKey: 'v2' }))).toBeNull();
  });

  it('changes nothing about how an analysis ends', async () => {
    const failed = new Error('no audio');
    await expect(withOrigin(Promise.reject(failed), Promise.reject(failed))).rejects.toBe(failed);
    disk.fails = true;
    const made = analysis();
    await expect(withOrigin(audio('youtube'), Promise.resolve(made))).resolves.toBe(made);
    await expect(analysisOrigin(made)).resolves.toBeNull();
  });
});
