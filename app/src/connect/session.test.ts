// @vitest-environment happy-dom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectDevice, ConnectEvent, SessionMessage } from '@bitchord/shared/connect';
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
const loads = vi.hoisted(() => [] as { videoId: string; startSec: number; audio: HTMLAudioElement; finish: Deferred<void> }[]);
/** The DAC this computer plays on by itself, when it does, and what it reports. */
const dac = vi.hoisted(() => ({ on: false, report: null as unknown as (state: { deviceLost: boolean }) => void }));
/** What was sent to the phones. */
const sent = vi.hoisted(() => [] as { to: string; message: SessionMessage }[]);
/** Lets the test speak for the phones. */
const network = vi.hoisted(() => ({
  reachable: true,
  /** Loads to this phone arrive only once that is done. */
  slow: {} as Record<string, Promise<void> | undefined>,
  say: null as unknown as (event: ConnectEvent) => void,
}));

vi.hoisted(() => {
  const send = async (to: string, message: SessionMessage) => {
    if (message.t === 'load' && network.slow[to]) await network.slow[to];
    return network.reachable && !!sent.push({ to, message });
  };
  const onEvent = (callback: (event: ConnectEvent) => void) => {
    network.say = callback;
    return () => {};
  };
  Object.assign(window, { bitchordDesktop: {
      connect: { send, snapshot: async () => null, onEvent },
      exclusiveAudio: { onStateChange: (callback: typeof dac.report) => void (dac.report = callback) },
    } });
});
const api = vi.hoisted(() => ({ fetchAudioVersion: vi.fn(), fetchRadio: vi.fn() }));
vi.mock('@/data/music/api', async (original) => ({ ...(await original<typeof import('@/data/music/api')>()), ...api }));
vi.mock('@/playback/versionSwitch', async (original) => ({
  ...(await original<typeof import('@/playback/versionSwitch')>()),
  otherVersionOf: async () => ({ track: track('otherCut001'), isVideo: true, map: null }),
}));
// As the real one: a load that was stopped or replaced ends in silence, any other plays if it was asked to.
vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    generation = 0;
    constructor(readonly audio: HTMLAudioElement) {
      engines.push(this);
    }
    async load(videoId: string, { autoplay = true, startSec = 0 } = {}) {
      const generation = ++this.generation;
      const finish = deferred<void>();
      loads.push({ videoId, startSec, audio: this.audio, finish });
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
    isExclusiveActive = () => dac.on;
    syncExclusiveSnapshot = () => {};
    clearExclusiveSession = () => void (dac.on = false);
    isPaused = () => this.audio.paused;
    promotePrefetched = () => {};
    seekControl = () => {};
    durationSec = () => 100;
    currentTimeSec = () => 0;
  },
}));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo: () => {} }));

const { connectPlayer, convertVersion, partyPlayer, prefetchRestoredTrack, rebindAudioOutputMode, restoreLastPlayback, setPartyHooks, usePlayer } = await import('@/state/player');
const { useVersionSwitch } = await import('@/playback/versionSwitch');
const { installAddon, startConnect, takeBack, transferTo, useConnect } = await import('./session');
const { setLocale, t } = await import('@/i18n');
const { useToast } = await import('@/state/toast');

const track = (videoId: string, over: Partial<Track> = {}): Track => ({
  videoId,
  title: videoId,
  artists: [{ name: 'Artist', id: null }],
  album: null,
  durationSec: 100,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
  ...over,
});
const source = { title: 'List', type: 'playlist' as const, id: 'PL' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const sounding = () => engines.filter((e) => !e.audio.paused).map((e) => e.audio);

async function loading(videoId: string) {
  await vi.waitFor(() => expect(loads.some((l) => l.videoId === videoId)).toBe(true));
  return loads.splice(loads.findIndex((l) => l.videoId === videoId), 1)[0]!;
}

async function playList(...ids: string[]) {
  usePlayer.getState().playTracks(ids.map((id) => track(id)), 0, source);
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

const tablet = { ...phone, id: 'tablet', name: 'Tablet' };

const shown = () => {
  const { nowPlaying, status, error, index, queue } = usePlayer.getState();
  return { song: nowPlaying?.videoId, status, error, row: queue[index]?.track.videoId };
};
const phonesSong = { song: 'phoneSong01', status: 'playing', error: null, row: 'phoneSong01' };

/** The phone says what it plays: the song it had before, unless told otherwise. */
const reports = (over: object = {}) => network.say({ kind: 'message', from: 'phone', message: { ...phone.state, ...over } } as never);
/** It plays what it was sent, and a song of its own after that. */
const movesOn = () => {
  const load = sent.findLast(({ message }) => message.t === 'load')!.message as unknown as { tracks: object[]; index: number };
  reports({ track: load.tracks[load.index] });
  reports();
};
const refuses = () => network.say({ kind: 'message', from: 'phone', message: { t: 'error', code: 'unplayable' } } as never);
const leaves = () => network.say({ kind: 'snapshot', snapshot: { devices: [] } as never });

afterAll(startConnect());
// Nothing of one test is still with a phone in the next.
afterEach(leaves);

beforeEach(() => {
  loads.length = 0;
  sent.length = 0;
  network.reachable = true;
  network.slow = {};
  api.fetchAudioVersion.mockReset();
  api.fetchRadio.mockReset();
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
    movesOn();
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
  movesOn();
  refuses();
  const { audio, finish } = await loading('phoneSong01');
  finish.resolve();
  await vi.waitFor(() => expect(shown()).toEqual({ ...phonesSong, status: 'paused' }));
  usePlayer.getState().togglePlay();
  await vi.waitFor(() => expect(sounding()).toEqual([audio]));
});

/** The songs the phone was told to play, and from where. */
const told = () => sent.flatMap(({ message: m }) => (m.t === 'load' ? [{ songs: m.tracks.map((t) => t.id), index: m.index, positionMs: m.positionMs }] : []));
const rows = () => usePlayer.getState().queue.map((e) => e.track.videoId);

describe('used while the phone plays, this computer', () => {
  /** The phone has just taken over; a song has played here before. */
  const handedOver = async () => {
    await playList('a');
    await transferTo('phone');
    movesOn();
    sent.length = 0;
  };
  const silent = async () => {
    await settle();
    expect(loads).toEqual([]);
    expect(sounding()).toEqual([]);
    expect(shown()).toEqual(phonesSong);
    expect(rows()).toEqual(['phoneSong01', 'phoneSong02']);
  };
  const station = { candidates: [{ track: track('radioSong01', { artists: [{ name: 'Other', id: null }] }), isVideo: false }], seedIsVideo: false };

  it('starts a radio on the phone', async () => {
    await handedOver();
    api.fetchRadio.mockResolvedValue(station);
    await usePlayer.getState().startRadio(track('b'));
    expect(told()).toEqual([{ songs: ['b', 'radioSong01'], index: 0, positionMs: 0 }]);
    await silent();
  });

  it('starts a radio of the phone’s song where that song is', async () => {
    useConnect.setState({ snapshot: { devices: [{ ...phone, state: { ...phone.state!, playing: false, positionMs: 42_000 } }] } as never });
    await playList('a');
    await transferTo('phone');
    sent.length = 0;
    api.fetchRadio.mockResolvedValue(station);
    await usePlayer.getState().startRadio(track('phoneSong01'));
    expect(told()).toEqual([{ songs: ['phoneSong01', 'radioSong01'], index: 0, positionMs: 42_000 }]);
  });

  it.each([
    ['another song was picked', () => usePlayer.getState().playTrack(track('c'), source), ['c'], 'phone'],
    ['the music is back here', () => takeBack(), null, null],
    ['a second phone plays', () => transferTo('tablet'), ['phoneSong01', 'phoneSong02'], 'tablet'],
  ])('leaves a radio alone that is only found once %s', async (_, meanwhile, last, playedBy) => {
    useConnect.setState({ snapshot: { devices: [phone, tablet] } as never });
    await handedOver();
    const answer = deferred<typeof station>();
    api.fetchRadio.mockReturnValue(answer.promise);
    const radio = usePlayer.getState().startRadio(track('b'));
    await meanwhile();
    answer.resolve(station);
    await radio;
    expect(told().map((l) => l.songs)).toEqual(last ? [last] : []);
    expect(loads.map((l) => l.videoId)).toEqual(last ? [] : ['phoneSong01']);
    expect(useConnect.getState().remote).toBe(playedBy);
  });

  it('only keeps the setting when Prefer Music Only is switched on', async () => {
    await handedOver();
    api.fetchAudioVersion.mockResolvedValue(track('songCut0001'));
    usePlayer.getState().setPreferMusicOnly(true);
    expect(usePlayer.getState().preferMusicOnly).toBe(true);
    await silent();
    expect(api.fetchAudioVersion).not.toHaveBeenCalled();
  });

  it.each([
    ['still plays', false],
    ['has given the music back', true],
  ])('drops a Music Only answer that comes when the phone %s', async (_, back) => {
    await playList('a');
    const answer = deferred<Track>();
    api.fetchAudioVersion.mockReturnValue(answer.promise);
    usePlayer.getState().setPreferMusicOnly(true);
    await transferTo('phone');
    movesOn();
    if (back) {
      usePlayer.setState({ preferMusicOnly: false });
      takeBack();
      (await loading('phoneSong01')).finish.resolve();
      await settle();
    }
    answer.resolve(track('songCut0001'));
    await settle();
    expect(loads).toEqual([]);
    expect(shown()).toEqual(phonesSong);
  });

  it.each<[string, () => unknown]>([
    ['playing next', () => usePlayer.getState().playNext([track('b')], source)],
    ['adding', () => usePlayer.getState().addToQueue([track('b')], source)],
    ['removing', () => usePlayer.getState().removeAt(1)],
    ['moving', () => usePlayer.getState().move(1, 2)],
    ['clearing', () => usePlayer.getState().clearUpNext()],
  ])('leaves the phone’s queue as it is, and says so, on %s', async (_, change) => {
    const tracks = ['phoneSong01', 'phoneSong02', 'phoneSong03'].map((id) => ({ id, title: id }));
    useConnect.setState({ snapshot: { devices: [{ ...phone, queue: { t: 'queue', index: 0, tracks } }] } as never });
    await handedOver();
    const before = usePlayer.getState().queue;
    useToast.setState({ current: null });
    expect(change()).toBeFalsy();
    expect(usePlayer.getState().queue).toBe(before);
    expect(useToast.getState().current?.message).toBe('휴대폰에서 재생하는 동안에는 다음 곡 목록을 바꿀 수 없어요');
    expect(told()).toEqual([]);
  });

  it('gives songs to play next to a phone that has none', async () => {
    useConnect.setState({ snapshot: { devices: [{ ...phone, state: null, queue: null }] } as never });
    await transferTo('phone');
    usePlayer.getState().playNext([track('b')], source);
    expect(told().map((l) => l.songs)).toEqual([['b']]);
    expect(rows()).toEqual([]);
    expect(loads).toEqual([]);
  });

  it.each<[string, () => unknown]>([
    ['the output device or mode changes', () => rebindAudioOutputMode()],
    ['another phone picks a song', () => connectPlayer.startAt(1)],
    ['a version of the song is asked for', () => convertVersion()],
    ['a party has a song', () => partyPlayer.load([track('b')], ['user'], 0, 0, true)],
    ['the last song is restored', () => restoreLastPlayback({ track: track('b'), positionSec: 0, replace: true })],
  ])('stays silent, showing the phone’s queue, when %s', async (_, act) => {
    await handedOver();
    void act();
    await vi.waitFor(() => expect(useVersionSwitch.getState().switching).toBeNull());
    await silent();
  });

  it('does not buffer the song the phone is paused at', async () => {
    await handedOver();
    usePlayer.setState({ status: 'paused' });
    await prefetchRestoredTrack();
    expect(loads).toEqual([]);
  });
});

const endings: [string, () => void][] = [
  ['leaves', leaves],
  ['can’t play what it was sent', refuses],
];

describe('music a phone was given but has not said it plays', () => {
  /** a is handed over at 98 s, with c queued by hand; the phone was on a song of its own before. */
  const handOver = async () => {
    await playList('a');
    usePlayer.setState((s) => ({ queue: [...s.queue, { ...s.queue[0]!, entryId: 'mine', track: track('c'), tier: 'user' }] }));
    const { queue } = usePlayer.getState();
    await transferTo('phone');
    expect(shown().song).toBe('phoneSong01');
    return queue;
  };

  it.each(endings)('is back in its place here, paused, when the phone %s', async (_, happens) => {
    const queue = await handOver();
    reports({ playing: false }); // The song it had, still.
    reports({ track: { id: 'a', title: 'a' }, buffering: true });
    happens();
    expect(usePlayer.getState()).toMatchObject({ queue, index: 0 });
    const load = await loading('a');
    expect(load.startSec).toBe(98);
    load.finish.resolve();
    await vi.waitFor(() => expect(shown()).toEqual({ song: 'a', status: 'paused', error: null, row: 'a' }));
    expect(sounding()).toEqual([]);
  });

  it('plays on here when it is taken back', async () => {
    const queue = await handOver();
    takeBack();
    expect(usePlayer.getState().queue).toEqual(queue);
    const { audio, finish } = await loading('a');
    finish.resolve();
    await vi.waitFor(() => expect(sounding()).toEqual([audio]));
  });

  it('is back without the AutoPlay songs once that was turned off', async () => {
    await playList('a');
    const more = (id: string, tier: string) => ({ ...usePlayer.getState().queue[0]!, entryId: id, track: track(id), tier }) as never;
    usePlayer.setState((s) => ({ autoplay: true, queue: [...s.queue, more('c', 'user'), more('d', 'autoplay')] }));
    await transferTo('phone');
    usePlayer.getState().setAutoplay(false);
    leaves();
    expect(rows()).toEqual(['a', 'c']);
  });

  it('goes to a second phone as it was', async () => {
    useConnect.setState({ snapshot: { devices: [phone, tablet] } as never });
    await handOver();
    await transferTo('tablet');
    expect(told()).toEqual([1, 2].map(() => ({ songs: ['a', 'c'], index: 0, positionMs: 98_000 })));
  });

  const picks: [string, () => unknown, string[], number][] = [
    ['a song of a list', () => usePlayer.getState().playTracks([track('x'), track('y')], 1, source), ['x', 'y'], 1],
    ['a radio', () => usePlayer.getState().startRadio(track('x')), ['x', 'radioSong01'], 0],
  ];

  it.each(picks)('makes way for %s picked meanwhile, here and on a further phone', async (_, pick, songs, index) => {
    useConnect.setState({ snapshot: { devices: [phone, tablet] } as never });
    api.fetchRadio.mockResolvedValue({ candidates: [{ track: track('radioSong01', { artists: [{ name: 'Other', id: null }] }), isVideo: false }], seedIsVideo: false });
    await handOver();
    usePlayer.setState({ status: 'paused' });
    await pick();
    reports({ track: { id: 'a', title: 'a' } }); // The song given first, late.
    sent.length = 0;
    await transferTo('tablet');
    expect(told()).toEqual([{ songs, index, positionMs: 0 }]);
    takeBack();
    const { audio, startSec, finish } = await loading(songs[index]!);
    expect(startSec).toBe(0);
    expect(rows()).toEqual(songs);
    finish.resolve();
    await vi.waitFor(() => expect(sounding()).toEqual([audio]));
  });

  it('is kept too when the phone went on to its next song while it was being sent', async () => {
    const audio = await playList('a');
    await audio.play();
    const slow = deferred<void>();
    network.slow = { phone: slow.promise };
    const moving = transferTo('phone');
    const next = { track: { id: 'phoneSong02', title: 'after' } };
    reports(next);
    slow.resolve();
    await moving;
    reports(next);
    leaves();
    expect(rows()).toEqual(['a']);
  });

  it.each([
    ['another song', { track: { id: 'phoneSong02', title: 'after' } }],
    ['the song it had, once it was loading the one given', {}],
  ])('is not kept once %s is picked on the phone', async (_, song) => {
    await handOver();
    if (!('track' in song)) reports({ track: { id: 'a', title: 'a' }, buffering: true });
    reports(song);
    leaves();
    await loading('track' in song ? 'phoneSong02' : 'phoneSong01');
  });

  it.each(endings)('is the phone’s from then on: that comes here when it %s', async (_, happens) => {
    await handOver();
    movesOn();
    happens();
    await loading('phoneSong01');
    expect(rows()).toEqual(['phoneSong01', 'phoneSong02']);
  });
});

describe('music taken back from a phone', () => {
  const phoneWith = (over: object) => useConnect.setState({ snapshot: { devices: [{ ...phone, ...over }] } as never });
  const state = (id: string) => ({ ...phone.state!, playing: false, track: { id, title: id }, positionMs: 42_000 });
  const released = () => sent.filter(({ message }) => message.t === 'release').map(({ to }) => to);

  it.each([
    ['has not told its queue yet', null],
    ['has told a queue that is at another song', phone.queue],
  ])('is the song it shows, alone, when the phone %s', async (_, queue) => {
    phoneWith({ state: state('newSong0001'), queue });
    await transferTo('phone');
    takeBack();
    expect(released()).toEqual(['phone']);
    await loading('newSong0001');
    expect(usePlayer.getState().queue.map((e) => e.track.videoId)).toEqual(['newSong0001']);
  });

  it('stays on the phone when it can’t play here', async () => {
    phoneWith({ state: state('local:file'), queue: null });
    await transferTo('phone');
    takeBack();
    expect(released()).toEqual([]);
    expect(useConnect.getState().remote).toBe('phone');
    expect(shown().song).toBe('local:file');
  });

  it.each(endings)('leaves nothing to play when it can’t play here and the phone %s', async (_, happens) => {
    phoneWith({ state: { ...state('local:file'), playing: true }, queue: phone.queue });
    await transferTo('phone');
    expect(shown()).toMatchObject({ song: 'local:file', status: 'playing', row: 'phoneSong01' });
    happens();
    expect(useConnect.getState().remote).toBeNull();
    expect(shown()).toEqual({ song: undefined, status: 'idle', error: null, row: undefined });
    usePlayer.getState().togglePlay();
    await settle();
    expect(loads).toEqual([]);
  });

  it('leaves the songs that can play here to pick from, and Play starts none of them', async () => {
    const tracks = ['local:file', 'phoneSong02', 'phoneSong03'].map((id) => ({ id, title: id }));
    phoneWith({ state: state('local:file'), queue: { t: 'queue', index: 0, tracks } });
    await transferTo('phone');
    leaves();
    expect(shown()).toEqual({ song: undefined, status: 'idle', error: null, row: undefined });
    expect(rows()).toEqual(['phoneSong02', 'phoneSong03']);
    usePlayer.getState().togglePlay();
    await settle();
    expect(loads).toEqual([]);
    usePlayer.getState().jumpTo(1);
    await loading('phoneSong03');
    expect(rows()).toEqual(['phoneSong02', 'phoneSong03']);
    expect(shown()).toMatchObject({ song: 'phoneSong03', row: 'phoneSong03' });
  });

  it('keeps those songs when another is to play next', async () => {
    const tracks = ['local:file', 'phoneSong02'].map((id) => ({ id, title: id }));
    phoneWith({ state: state('local:file'), queue: { t: 'queue', index: 0, tracks } });
    await transferTo('phone');
    leaves();
    usePlayer.getState().playNext([track('b')], source);
    await loading('b');
    expect(rows()).toEqual(['b', 'phoneSong02']);
  });

  it.each(endings)('is the song Play starts when the phone %s', async (_, happens) => {
    phoneWith({ state: { ...state('newSong0001'), playing: true }, queue: phone.queue });
    await transferTo('phone');
    happens();
    (await loading('newSong0001')).finish.resolve();
    await vi.waitFor(() => expect(shown()).toEqual({ song: 'newSong0001', status: 'paused', error: null, row: 'newSong0001' }));
    expect(sounding()).toEqual([]);
  });

  it('is loaded, paused, when the phone leaves', async () => {
    await transferTo('phone');
    leaves();
    (await loading('phoneSong01')).finish.resolve();
    await vi.waitFor(() => expect(shown().status).toBe('paused'));
    expect(sounding()).toEqual([]);
  });
});

describe('music moved from one phone to another', () => {
  const released = () => sent.filter(({ message }) => message.t === 'release').map(({ to }) => to);
  const sources = () => new Set(usePlayer.getState().queue.map((e) => e.source?.title));

  beforeEach(() => useConnect.setState({ snapshot: { devices: [phone, tablet] } as never }));

  it('stops on the first once the second has it', async () => {
    await playList('a');
    await transferTo('phone');
    expect(released()).toEqual([]);
    expect(sources()).toEqual(new Set(['Phone']));
    await transferTo('tablet');
    expect(sent.filter(({ message }) => message.t === 'load' || message.t === 'release').map(({ to, message }) => [to, message.t])).toEqual([
      ['phone', 'load'],
      ['tablet', 'load'],
      ['phone', 'release'],
    ]);
    expect(useConnect.getState().remote).toBe('tablet');
    expect(sources()).toEqual(new Set(['Tablet']));
  });

  it.each([
    ['has not told its queue yet', null],
    ['has told a queue that is at another song', phone.queue],
  ])('is the song shown, where it is, when the first %s', async (_, queue) => {
    const state = { ...phone.state!, playing: false, track: { id: 'newSong0001', title: 'new' }, positionMs: 42_000 };
    useConnect.setState({ snapshot: { devices: [{ ...phone, state, queue }, tablet] } as never });
    await transferTo('phone');
    await transferTo('tablet');
    expect(told()).toEqual([{ songs: ['newSong0001'], index: 0, positionMs: 42_000 }]);
    expect(released()).toEqual(['phone']);
  });

  it('stays on the first with a song only that one has', async () => {
    const state = { ...phone.state!, track: { id: 'local:file', title: 'file' } };
    useConnect.setState({ snapshot: { devices: [{ ...phone, state }, tablet] } as never });
    await transferTo('phone');
    await transferTo('tablet');
    expect(told()).toEqual([]);
    expect(released()).toEqual([]);
    expect(useConnect.getState().remote).toBe('phone');
  });

  it('stays on the first when the second can’t be reached', async () => {
    await playList('a');
    await transferTo('phone');
    network.reachable = false;
    await transferTo('tablet');
    expect(useConnect.getState().remote).toBe('phone');
    expect(released()).toEqual([]);
    expect(sources()).toEqual(new Set(['Phone']));
  });

  it.each([
    ['another phone', () => transferTo('phone'), 'phone', ['tablet']],
    ['this computer', () => takeBack(), null, ['phone', 'tablet']],
    ['that phone again', () => ((network.slow = {}), transferTo('tablet')), 'tablet', ['phone']],
  ])('goes to the last one chosen, %s, when an earlier one answers late', async (_, choose, playedBy, stopped) => {
    const slow = deferred<void>();
    await transferTo('phone');
    network.slow = { tablet: slow.promise };
    const first = transferTo('tablet');
    await choose();
    slow.resolve();
    await first;
    expect(useConnect.getState().remote).toBe(playedBy);
    expect(released()).toEqual(stopped);
  });

  it('stays here when this computer is chosen again before a phone answers', async () => {
    const audio = await playList('a');
    await audio.play();
    const slow = deferred<void>();
    network.slow = { tablet: slow.promise };
    const moving = transferTo('tablet');
    takeBack();
    slow.resolve();
    await moving;
    expect(useConnect.getState().remote).toBeNull();
    expect(released()).toEqual(['tablet']);
    expect(sounding()).toEqual([audio]);
  });

  it('is not sent again to the phone that plays it', async () => {
    await transferTo('phone');
    await transferTo('phone');
    expect(told()).toEqual([]);
    expect(released()).toEqual([]);
  });

  it.each([
    ['another phone', 'phone'],
    ['this computer', null],
  ])('stays on %s when the one chosen leaves before it has the music', async (_, playedBy) => {
    const audio = await playList('a');
    if (playedBy) await transferTo(playedBy);
    else await audio.play();
    const slow = deferred<void>();
    network.slow = { tablet: slow.promise };
    const moving = transferTo('tablet');
    network.say({ kind: 'snapshot', snapshot: { devices: [phone, { ...tablet, connected: false }] } as never });
    useToast.setState({ current: null });
    slow.resolve();
    await moving;
    expect(useConnect.getState().remote).toBe(playedBy);
    expect(released()).toEqual([]);
    expect(sounding()).toEqual(playedBy ? [] : [audio]);
    expect(useToast.getState().current?.message).toBe('Tablet에 연결하지 못했어요');
  });

  it('comes here for good when a phone sends its own before the one chosen answers', async () => {
    await playList('a');
    const slow = deferred<void>();
    network.slow = { tablet: slow.promise };
    const moving = transferTo('tablet');
    network.say({ kind: 'message', from: 'phone', message: { t: 'load', tracks: [{ id: 'phoneSong01', title: 'phone' }], index: 0, positionMs: 0, playing: true } } as never);
    slow.resolve();
    await moving;
    expect(useConnect.getState().remote).toBeNull();
    expect(released()).toEqual(['tablet']);
    expect(rows()).toEqual(['phoneSong01']);
  });

  it('keeps its rows while the same phone goes on', async () => {
    await transferTo('phone');
    const before = usePlayer.getState().queue;
    network.say({ kind: 'message', from: 'phone', message: phone.state } as never);
    expect(usePlayer.getState().queue).toBe(before);
  });
});

// BitChord-PC 561897b0
describe('a phone that starts playing by itself', () => {
  const arrives = (...devices: ConnectDevice[]) => network.say({ kind: 'snapshot', snapshot: { devices } } as never);
  const says = (playing: boolean) => reports({ active: playing, playing });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const hands = () =>
    network.say({ kind: 'message', from: 'phone', message: { t: 'load', tracks: [{ id: 'handedSong1', title: 'handed' }], index: 0, positionMs: 5_000, playing: true } } as never);
  /** A phone that is quiet, while a plays here. */
  const playingHere = async () => {
    arrives(phone, tablet);
    says(false);
    const audio = await playList('a');
    await audio.play();
    return audio;
  };

  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('stops the song here, and leaves it to be played on', async () => {
    const audio = await playingHere();
    says(true);
    expect(sounding()).toEqual([]);
    expect(shown()).toEqual({ song: 'a', status: 'paused', error: null, row: 'a' });
    usePlayer.getState().togglePlay();
    await vi.waitFor(() => expect(sounding()).toEqual([audio]));
    // Its next reports say nothing new.
    says(true);
    expect(sounding()).toEqual([audio]);
  });

  it('stops a song that still loads: Play loads it again, from the same place', async () => {
    arrives(phone);
    says(false);
    void connectPlayer.load([track('a')], 0, 42, true, { title: 'List', type: 'other' });
    const late = await loading('a');
    says(true);
    expect(shown().status).toBe('paused');
    late.finish.resolve();
    await settle();
    expect(sounding()).toEqual([]);
    usePlayer.getState().togglePlay();
    expect((await loading('a')).startSec).toBe(42);
  });

  it('is left alone when it already played as it connected, here too', async () => {
    const audio = await playList('a');
    await audio.play();
    arrives(phone);
    says(true);
    later(15_000);
    says(true);
    expect(sounding()).toEqual([audio]);
  });

  it('stops the song it handed over once it plays one of its own, not before it has stopped', async () => {
    arrives(phone);
    later(5_000);
    says(true);
    hands();
    (await loading('handedSong1')).finish.resolve();
    await vi.waitFor(() => expect(sounding()).toHaveLength(1));
    says(true);
    expect(sounding()).toHaveLength(1);
    says(false);
    expect(sounding()).toHaveLength(1);
    says(true);
    expect(sounding()).toEqual([]);
  });

  it('stops the song it handed over when it never stops itself', async () => {
    arrives(phone);
    hands();
    (await loading('handedSong1')).finish.resolve();
    await vi.waitFor(() => expect(sounding()).toHaveLength(1));
    later(3_000);
    says(true);
    expect(sounding()).toEqual([]);
  });

  it('doesn’t stop music that was just taken back from it', async () => {
    const audio = await playingHere();
    await transferTo('phone');
    takeBack();
    const back = await loading('a');
    back.finish.resolve();
    await vi.waitFor(() => expect(sounding()).toHaveLength(1));
    // It had the song a moment before it heard that it is not to play it.
    says(true);
    says(false);
    expect(sounding()).toHaveLength(1);
    expect(audio).toBeTruthy();
  });

  it('changes nothing while another phone plays for this computer', async () => {
    await playingHere();
    await transferTo('tablet');
    says(true);
    expect(useConnect.getState().remote).toBe('tablet');
    expect(shown()).toEqual(phonesSong);
  });

  it('doesn’t stop a party, which would only start again', async () => {
    const audio = await playingHere();
    setPartyHooks({ inParty: () => true } as never);
    says(true);
    setPartyHooks(null);
    expect(sounding()).toEqual([audio]);
  });

  it('stops the song it asked to pause while that still loaded', async () => {
    usePlayer.getState().playTracks([track('a')], 0, source);
    const late = await loading('a');
    network.say({ kind: 'message', from: 'phone', message: { t: 'control', action: 'pause' } } as never);
    late.finish.resolve();
    await settle();
    expect(sounding()).toEqual([]);
    expect(shown().status).toBe('paused');
  });
});

// BitChord-PC 561897b0
describe('mute while a phone plays', () => {
  const volumes = () => sent.flatMap(({ message: m }) => (m.t === 'control' && m.action === 'volume' ? [m.volume] : []));
  const level = () => ({ volume: usePlayer.getState().volume, muted: usePlayer.getState().muted });
  const at = (volume: number) => useConnect.setState({ snapshot: { devices: [{ ...phone, state: { ...phone.state!, volume } }] } as never });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0.8);
    usePlayer.setState({ volume: 0.65, muted: false });
    await transferTo('phone');
  });
  afterEach(() => void vi.useRealTimers());

  it('silences the phone, and brings its own level back', () => {
    usePlayer.getState().toggleMute();
    expect(volumes()).toEqual([0]);
    reports({ volume: 0 });
    expect(level()).toEqual({ volume: 0.8, muted: true });
    usePlayer.getState().toggleMute();
    expect(volumes()).toEqual([0, 0.8]);
    expect(level()).toEqual({ volume: 0.8, muted: false });
  });

  it('holds through a report from before the phone heard of it', () => {
    usePlayer.getState().toggleMute();
    reports({ volume: 0.8 });
    expect(level()).toEqual({ volume: 0.8, muted: true });
    reports({ volume: 0 });
    usePlayer.getState().toggleMute();
    expect(volumes()).toEqual([0, 0.8]);
  });

  it('ends when the phone is turned up by hand', () => {
    usePlayer.getState().toggleMute();
    reports({ volume: 0 });
    vi.setSystemTime(Date.now() + 5_000);
    reports({ volume: 0.4 });
    expect(level()).toEqual({ volume: 0.4, muted: false });
  });

  it('ends when the level is moved here', () => {
    usePlayer.getState().toggleMute();
    usePlayer.getState().setVolume(0.35);
    reports({ volume: 0.35 });
    expect(volumes()).toEqual([0, 0.35]);
    expect(level()).toEqual({ volume: 0.35, muted: false });
  });

  it('never turns a phone found silent up all the way', async () => {
    leaves();
    at(0);
    await transferTo('phone');
    sent.length = 0;
    usePlayer.getState().toggleMute();
    expect(volumes()).toEqual([0.3]);
  });

  it('never takes a phone that has said nothing yet to be at its loudest', async () => {
    const silentSoFar = async () => {
      leaves();
      useConnect.setState({ snapshot: { devices: [{ ...phone, state: null }] } as never });
      await transferTo('phone');
      sent.length = 0;
    };
    await silentSoFar();
    reports({ volume: 0 });
    expect(level()).toEqual({ volume: 0, muted: false });
    usePlayer.getState().toggleMute();
    expect(volumes()).toEqual([0.3]);

    // Muted before it said anything: the level shown was no word of its own either.
    await silentSoFar();
    usePlayer.getState().toggleMute();
    reports({ volume: 0 });
    usePlayer.getState().toggleMute();
    expect(volumes()).toEqual([0, 0.3]);
  });

  it('leaves this computer’s own mute as it was', () => {
    usePlayer.getState().toggleMute();
    takeBack();
    expect(level()).toEqual({ volume: 0.65, muted: false });
  });
});

describe('what is said about a phone', () => {
  const said = () => useToast.getState().current?.message;
  const playingFrom = () => t('upNext.playingFrom', { title: usePlayer.getState().queue[0]!.source!.title });
  afterEach(() => setLocale('ko'));

  it.each([
    ['ko', 'Phone에서 재생 중', '이 컴퓨터에서 재생할 수 없는 곡이에요', 'Phone에서 재생하지 못했고, 보이던 곡은 이 컴퓨터에서도 재생할 수 없어요', 'Phone에서 재생할 수 없는 곡이에요', 'Phone에 연결하지 못했어요', 'Phone에서 듣던 음악을 여기에서 재생해요', 'Local은(는) 휴대폰에서만 쓸 수 있어요'],
    ['en', 'Playing from Phone', 'That song can’t play on this computer', 'That song can’t play on Phone, and the one shown can’t play here', 'That song can’t play on Phone', 'Couldn’t reach Phone', 'Playing here, from Phone', 'Local only runs on the phone'],
  ] as const)('is in the app’s language (%s)', async (locale, from, notHere, neither, notThere, unreachable, here, phoneOnly) => {
    setLocale(locale);
    await transferTo('phone');
    expect(playingFrom()).toBe(from);
    useConnect.setState({ snapshot: { devices: [{ ...phone, state: { ...phone.state!, track: { id: 'local:file', title: 'file' } } }] } as never });
    takeBack();
    expect(said()).toBe(notHere);
    refuses();
    expect(said()).toBe(neither);
    useConnect.setState({ snapshot: { devices: [phone] } as never });
    await transferTo('phone');
    refuses();
    expect(said()).toBe(notThere);
    usePlayer.setState({ queue: [{ entryId: 'e', track: track('a'), tier: 'context', source }] as never, index: 0 });
    network.reachable = false;
    await transferTo('phone');
    expect(said()).toBe(unreachable);
    network.say({ kind: 'message', from: 'phone', message: { t: 'load', tracks: [{ id: 'phoneSong01', title: 'phone' }], index: 0, positionMs: 0, playing: false } } as never);
    expect(said()).toBe(here);
    await installAddon({ url: 'https://addon.test', name: 'Local', kind: 'module' });
    expect(said()).toBe(phoneOnly);
  });
});

it.each([
  ['ko', '외장 DAC 연결이 끊겨 시스템 출력으로 바꿨어요'],
  ['en', 'External DAC disconnected — switched to system output'],
] as const)('says in the app’s language that the DAC is gone (%s)', async (locale, message) => {
  await playList('a');
  setLocale(locale);
  dac.on = true;
  dac.report({ deviceLost: true });
  expect(useToast.getState().current?.message).toBe(message);
  setLocale('ko');
  (await loading('a')).finish.resolve();
  await settle();
});

// GRIFFIN: an older phone sends no mark; what a newer one doubts is doubted here too.
it.each([[true, true], [undefined, false]])('takes over a phone’s doubt about its lyrics’ times (%s)', async (timingSuspect, doubted) => {
  const { forgetLyrics, lookupLyrics } = await import('@/lyrics/repository');
  forgetLyrics();
  network.reachable = true;
  network.say({ kind: 'snapshot', snapshot: { devices: [phone] } as never });
  const found = lookupLyrics({ videoId: 'phoneSong01', title: 'phone', artist: 'Artist', durationMs: 100_000, album: null });
  await vi.waitFor(() => expect(sent.some(({ message }) => message.t === 'lyricsRequest')).toBe(true));
  const answer = { t: 'lyrics', id: 'phoneSong01', found: true, source: 'lrclib', label: 'LRCLIB', lines: [{ timeMs: 5000, text: 'line' }], timingSuspect };
  network.say({ kind: 'message', from: 'phone', message: answer } as never);
  const result = await found;
  expect(result).toMatchObject({ source: 'lrclib', synced: true });
  expect(result!.lines[0]!.timeMs).toBe(5000);
  expect(!!result!.timingSuspect).toBe(doubted);
});
