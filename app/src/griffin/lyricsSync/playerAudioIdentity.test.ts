// @vitest-environment happy-dom
// The player notes which sound is in front whenever it changes: another song, or another source of the same one.
import { beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import type { LoadedTrack } from '@/playback/youtube/engine';

interface FakeEngine {
  audio: HTMLAudioElement;
  onRecovered: (track: LoadedTrack) => void;
  onMergeSource: (videoId: string, meta: unknown, stream: unknown) => Promise<string>;
}
const engines = vi.hoisted(() => [] as unknown[]) as FakeEngine[];
const loaded = vi.hoisted(() => (videoId: string, addon: { configId: string; name: string; trackId: string } | null = null) => ({
  videoId,
  title: videoId,
  author: '',
  durationSec: 213,
  thumbnails: [],
  client: 'test',
  addon,
  format: '',
  stream: { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null, mode: addon ? 'addon' : 'direct' },
  loudnessDb: null,
})) as (videoId: string, addon?: LoadedTrack['addon']) => LoadedTrack;

vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    constructor(readonly audio: HTMLAudioElement) {
      engines.push(this as unknown as FakeEngine);
    }
    load = async (videoId: string) => loaded(videoId);
    loadAddonStream = async (videoId: string, stream: { configId: string; sourceName: string; trackId: string }) =>
      loaded(videoId, { configId: stream.configId, name: stream.sourceName, trackId: stream.trackId });
    stop = async () => {};
    isExclusiveActive = () => false;
    isPaused = () => false;
    promotePrefetched = () => {};
    seekControl = () => {};
    durationSec = () => 215.6;
    currentTimeSec = () => 0;
  },
}));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo: () => {} }));
vi.mock('@/data/music/api', () => ({ fetchAudioVersion: vi.fn(), fetchRadio: () => new Promise(() => {}) }));

const { getAudio, usePlayer } = await import('@/state/player');
const { useAudioIdentity } = await import('./audioIdentity');

const track = (videoId: string): Track => ({
  videoId, title: videoId, artists: [{ name: 'Artist', id: null }], album: null, durationSec: 213, explicit: null, thumbnail: null, index: null, plays: null,
});
const front = () => engines.find((e) => e.audio === getAudio())!;
const tidal = { configId: 'lossless:tidal', sourceName: 'Tidal', format: { codec: 'flac' } };

/** The sound noted at every moment the song on screen changed. */
let atEachChange: (string | null)[] = [];

beforeEach(async () => {
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } } as never);
  usePlayer.getState().playTracks([track('a'), track('b')], 0, { title: 'List', type: 'playlist', id: 'PL' });
  await vi.waitFor(() => expect(usePlayer.getState().nowPlaying).toMatchObject({ videoId: 'a', stream: { mode: 'direct' } }));
  atEachChange = [];
  return usePlayer.subscribe((s, before) => {
    if (s.nowPlaying !== before.nowPlaying && s.nowPlaying?.stream) atEachChange.push(useAudioIdentity.getState().audioKey);
  });
});

it("names a song's own sound, and the next song's with it", async () => {
  expect(useAudioIdentity.getState()).toEqual({ trackId: 'a', audioKey: 'yt:a' });
  usePlayer.getState().next();
  await vi.waitFor(() => expect(useAudioIdentity.getState()).toEqual({ trackId: 'b', audioKey: 'yt:b' }));
  await vi.waitFor(() => expect(atEachChange).toEqual(['yt:b']));
});

it('follows a song that blends over to a lossless copy, and to another release of it', async () => {
  expect(await front().onMergeSource('a', {}, { ...tidal, trackId: '4411' })).toBe('merged');
  expect(useAudioIdentity.getState()).toEqual({ trackId: 'a', audioKey: 'addon:lossless:tidal:4411' });
  front().onRecovered(loaded('a', { configId: 'lossless:tidal', name: 'Tidal', trackId: '4412' }));
  expect(useAudioIdentity.getState().audioKey).toBe('addon:lossless:tidal:4412');
  front().onRecovered(loaded('a', { configId: 'other', name: 'Other', trackId: '' }));
  expect(useAudioIdentity.getState().audioKey).toBe('addon:other:d216');
  front().onRecovered(loaded('a'));
  expect(useAudioIdentity.getState().audioKey).toBe('yt:a');
  // Never the new song details over the old sound.
  expect(atEachChange).toEqual(['addon:lossless:tidal:4411', 'addon:lossless:tidal:4412', 'addon:other:d216', 'yt:a']);
});

it('leaves the sound in front alone when the deck behind it reports', () => {
  engines.find((e) => e.audio !== getAudio())!.onRecovered(loaded('b'));
  expect(useAudioIdentity.getState()).toEqual({ trackId: 'a', audioKey: 'yt:a' });
});
