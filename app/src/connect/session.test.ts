// @vitest-environment happy-dom
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectDevice } from '@bitchord/shared/connect';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { deferred, type Deferred } from '@/testing/deferred';

interface Deck {
  audio: HTMLAudioElement;
  onMergeSource?: (videoId: string, meta: unknown, stream: unknown) => Promise<string>;
  onRecovered?: (track: unknown) => void;
}
const engines = vi.hoisted(() => [] as Deck[]);
/** Every load waits here for the test to let it finish. */
const loads = vi.hoisted(() => [] as { videoId: string; audio: HTMLAudioElement; finish: Deferred<void> }[]);

vi.hoisted(() => {
  Object.assign(window, { bitchordDesktop: { connect: { send: async () => true, snapshot: async () => null, onEvent: () => () => {} } } });
});
// As the real one: a load that was stopped or replaced ends in silence, any other plays if it was asked to.
vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    generation = 0;
    constructor(readonly audio: HTMLAudioElement) {
      engines.push(this);
    }
    async load(videoId: string, { autoplay = true } = {}) {
      const generation = ++this.generation;
      const finish = deferred<void>();
      loads.push({ videoId, audio: this.audio, finish });
      await finish.promise;
      if (generation !== this.generation) throw Object.assign(new Error('stopped'), { name: 'SupersededError' });
      if (autoplay) await this.audio.play();
      return { videoId, title: videoId, author: '', durationSec: 100, thumbnails: [], client: 'test', format: '', stream: {}, loudnessDb: null };
    }
    loadAddonStream = (videoId: string) => this.load(videoId, { autoplay: false });
    stop = async () => {
      this.generation++;
      this.audio.pause();
    };
    isExclusiveActive = () => false;
    isPaused = () => this.audio.paused;
    promotePrefetched = () => {};
    seekControl = () => {};
    durationSec = () => 100;
    currentTimeSec = () => 0;
  },
}));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo: () => {} }));

const { connectPlayer, prefetchRestoredTrack, restoreLastPlayback, usePlayer } = await import('@/state/player');
const { startConnect, takeBack, transferTo, useConnect } = await import('./session');

const track = (videoId: string): Track => ({
  videoId,
  title: videoId,
  artists: [{ name: 'Artist', id: null }],
  album: null,
  durationSec: 100,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
});
const source = { title: 'List', type: 'playlist' as const, id: 'PL' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const sounding = () => engines.filter((e) => !e.audio.paused).map((e) => e.audio);

async function loading(videoId: string) {
  await vi.waitFor(() => expect(loads.some((l) => l.videoId === videoId)).toBe(true));
  return loads.splice(loads.findIndex((l) => l.videoId === videoId), 1)[0]!;
}

async function playList(...ids: string[]) {
  usePlayer.getState().playTracks(ids.map(track), 0, source);
  const first = await loading(ids[0]!);
  first.finish.resolve();
  await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());
  Object.defineProperty(first.audio, 'duration', { value: 100, configurable: true });
  Object.defineProperty(first.audio, 'currentTime', { value: 98, writable: true, configurable: true });
  usePlayer.setState({ status: 'playing' });
  return first.audio;
}

/** The phone, playing phoneSong01. */
const phone = {
  id: 'phone',
  name: 'Phone',
  connected: true,
  stateAt: 0,
  state: { t: 'state', track: { id: 'phoneSong01', title: 'phone' }, playing: true, buffering: false, positionMs: 0, durationMs: 100_000 },
  queue: { t: 'queue', index: 0, tracks: [{ id: 'phoneSong01', title: 'phone' }, { id: 'phoneSong02', title: 'after' }] },
} as unknown as ConnectDevice;

const shown = () => {
  const { nowPlaying, status, error, index, queue } = usePlayer.getState();
  return { song: nowPlaying?.videoId, status, error, row: queue[index]?.track.videoId };
};
const phonesSong = { song: 'phoneSong01', status: 'playing', error: null, row: 'phoneSong01' };

afterAll(startConnect());

beforeEach(() => {
  loads.length = 0;
  for (const { audio } of engines) audio.pause();
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } });
  useConnect.setState({ remote: null, snapshot: { devices: [phone] } as never });
  usePlayer.setState({
    queue: [],
    index: -1,
    autoplay: false,
    automix: false,
    crossfadeSec: 0,
    repeat: 'off',
    preferMusicOnly: false,
    nowPlaying: null,
    status: 'idle',
  });
});

/** Each leaves one load unfinished. */
const unfinished: [string, () => ReturnType<typeof loading>][] = [
  [
    'a song',
    () => {
      usePlayer.getState().playTracks([track('a')], 0, source);
      return loading('a');
    },
  ],
  [
    'a restored song that Play was pressed on',
    async () => {
      restoreLastPlayback({ track: track('restored'), positionSec: 10 });
      void prefetchRestoredTrack();
      const load = await loading('restored');
      usePlayer.getState().togglePlay();
      return load;
    },
  ],
  [
    'a restored song being buffered',
    () => {
      restoreLastPlayback({ track: track('restored'), positionSec: 10 });
      void prefetchRestoredTrack();
      return loading('restored');
    },
  ],
  [
    'the next song of a crossfade, on the other deck',
    async () => {
      const audio = await playList('a', 'b');
      usePlayer.setState({ crossfadeSec: 5 });
      audio.dispatchEvent(new Event('timeupdate'));
      return loading('b');
    },
  ],
  [
    'a better source, on the other deck',
    async () => {
      const audio = await playList('a');
      void engines.find((e) => e.audio === audio)!.onMergeSource!('a', {}, { format: {}, sourceName: 'test' });
      return loading('a');
    },
  ],
];

describe('music handed to the phone while this computer still loads', () => {
  it.each(unfinished)('%s: silent, and the phone’s song stays shown', async (_, start) => {
    const load = await start();
    await transferTo('phone');
    expect(shown()).toEqual(phonesSong);
    load.finish.resolve();
    await settle();
    expect(sounding()).toEqual([]);
    expect(shown()).toEqual(phonesSong);
  });

  it.each(unfinished)('%s: handed back before that is done, the phone’s song plays', async (_, start) => {
    const late = await start();
    await transferTo('phone');
    takeBack();
    const back = await loading('phoneSong01');
    late.finish.resolve();
    await settle();
    expect(sounding()).toEqual([]);
    expect(shown()).toMatchObject({ song: 'phoneSong01', status: 'loading' });
    back.finish.resolve();
    await vi.waitFor(() => expect(sounding()).toEqual([back.audio]));
    await settle();
    expect(shown()).toEqual(phonesSong);
  });

  it('a song that can’t be loaded: no error shown here', async () => {
    usePlayer.getState().playTracks([track('a'), track('b')], 0, source);
    const load = await loading('a');
    await transferTo('phone');
    load.finish.reject(new Error('gone'));
    await settle();
    expect(shown()).toEqual(phonesSong);
  });
});

it('a better source found once the phone plays leaves what is shown alone', async () => {
  const audio = await playList('a');
  const deck = engines.find((e) => e.audio === audio)!;
  await transferTo('phone');
  expect(await deck.onMergeSource!('a', {}, { format: {}, sourceName: 'test' })).toBe('cancelled');
  deck.onRecovered!({ videoId: 'a', title: 'a', author: '', durationSec: 100, thumbnails: [], client: 'test', format: '', stream: {} });
  audio.dispatchEvent(new Event('pause'));
  expect(shown()).toEqual(phonesSong);
});

it('a song still waiting to be loaded isn’t once the phone plays', async () => {
  usePlayer.getState().playTracks([track('a')], 0, source);
  connectPlayer.handOver();
  await settle();
  expect(loads).toEqual([]);
});

it.each(['a', 'phoneSong01'])('Play loads the song shown when the phone turns out not to play it (%s was ready here)', async (id) => {
  restoreLastPlayback({ track: track(id), positionSec: 10 });
  void prefetchRestoredTrack();
  (await loading(id)).finish.resolve();
  await settle();
  await transferTo('phone');
  useConnect.setState({ remote: null });
  usePlayer.setState({ status: 'paused' });
  usePlayer.getState().togglePlay();
  await loading('phoneSong01');
});
