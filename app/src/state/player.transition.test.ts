// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { getLocale, setLocale } from '@/i18n';
import { queryClient } from '@/lib/queryClient';
import type { AutomixHost } from '@/playback/automix/engine/autodj';
import type { LoadedTrack } from '@/playback/youtube/engine';
import type { Candidate } from '@/playback/queue/builder';
import { asEntry } from '@/playback/queue/timeline';
import { PREFETCH_GRACE_MS } from '@/playback/queue/prefetch';
import { deferred, type Deferred } from '@/testing/deferred';
import { setDownloadedEntry, useDownloads } from '@/playback/downloadedStore';

/** Lets the test have a playing song's better source found, as its engine does. */
const engines = vi.hoisted(() => [] as { audio: HTMLAudioElement; promotePrefetched: () => void; onMergeSource?: (videoId: string, meta: unknown, stream: unknown) => Promise<string>; onRevertSource?: (videoId: string, meta: unknown) => Promise<string>; swapBlocked?: (videoId: string) => string | null; endBlend?: () => void }[]);
/** Every load waits here for the test to answer it. */
const loads = vi.hoisted(() => [] as { videoId: string; options: { prefetch?: boolean; allowExclusive?: boolean; preferAddonWaitMs?: number }; audio: HTMLAudioElement; done: Deferred<LoadedTrack> }[]);
const stopped = vi.hoisted(() => [] as HTMLAudioElement[]);
const automix = vi.hoisted(() => ({ host: null as null | AutomixHost, dj: { mixing: false, loopMixing: false, cancel: () => {}, stop: () => {}, start: () => {}, forceHandoff: () => false } }));
const radio = vi.hoisted(() => ({ answer: null as null | Deferred<{ candidates: Candidate[]; seedIsVideo: boolean }>, calls: 0 }));
const fetchAudioVersion = vi.hoisted(() => vi.fn());
const otherVersionOf = vi.hoisted(() => vi.fn());
const lookupLyrics = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));

vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    constructor(readonly audio: HTMLAudioElement) {
      engines.push(this);
    }
    loadAddonStream = async (videoId: string) => ({ videoId, durationSec: 100 });
    load(videoId: string, options: { prefetch?: boolean } = {}) {
      const done = deferred<LoadedTrack>();
      loads.push({ videoId, options, audio: this.audio, done });
      return done.promise;
    }
    stop = async () => void stopped.push(this.audio);
    isExclusiveActive = () => false;
    isPaused = () => false;
    promotePrefetched = () => {};
    seekControl = () => {};
    durationSec = () => 100;
    currentTimeSec = () => 0;
  },
}));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo: () => {} }));
vi.mock('@/data/music/api', () => ({
  fetchAudioVersion,
  fetchRadio: () => {
    radio.calls++;
    return (radio.answer = deferred()).promise;
  },
}));
vi.mock('@/playback/versionSwitch', async (original) => ({ ...(await original<typeof import('@/playback/versionSwitch')>()), otherVersionOf }));
vi.mock('@/lyrics/repository', () => ({ lookupLyrics }));
vi.mock('@/playback/automix', () => ({
  analyzer: {},
  sungSpansFromLines: () => [],
  createAutomixGraph: (audios: unknown[], host: (decks: unknown[]) => AutomixHost) => {
    automix.host = host(audios);
    const gain = { setTargetAtTime: () => {} };
    return {
      ctx: { currentTime: 0, resume: async () => {} },
      master: { gain },
      decks: audios.map(() => ({ fader: { gain } })),
      dj: automix.dj,
    };
  },
}));

const { clearUnplayablePrefetch, connectPlayer, convertVersion, getPlayhead, isCrossfading, karaokeRoute, partyPlayer, prefetchRestoredTrack, restoreLastPlayback, setPartyHooks, setRemoteHooks, setStopAfterTrack, syncPartyMixing, usePlayer } = await import('./player');
const { useVersionSwitch } = await import('@/playback/versionSwitch');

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
const queued = () => usePlayer.getState().queue.map((e) => e.track.videoId);
const playing = () => usePlayer.getState().queue[usePlayer.getState().index]?.track.videoId;
/** Lets answers already given run through. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const answerRadio = (videoId: string) => radio.answer!.resolve({ candidates: [{ track: track(videoId), isVideo: false }], seedIsVideo: false });

/** Waits for [videoId]'s load to be asked for and takes it off the list, for the test to answer. */
async function loading(videoId: string) {
  await vi.waitFor(() => expect(loads.some((l) => l.videoId === videoId)).toBe(true));
  const [load] = loads.splice(loads.findIndex((l) => l.videoId === videoId), 1);
  const track = { videoId, title: videoId, author: '', durationSec: 100, thumbnails: [], client: 'test', format: '', stream: {}, loudnessDb: null };
  return {
    audio: load!.audio,
    options: load!.options,
    answer: () => load!.done.resolve(track as never),
    fail: (error: Error = new Error('gone')) => load!.done.reject(error),
  };
}

/** The element [playList] started. */
let front: HTMLAudioElement | null = null;

/** Plays the first of [ids], and returns its element, two seconds from its end. */
async function playList(...ids: string[]) {
  usePlayer.getState().playTracks(ids.map((id) => track(id)), 0, source);
  const first = await loading(ids[0]!);
  first.answer();
  await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());
  Object.defineProperty(first.audio, 'duration', { value: 100, configurable: true });
  Object.defineProperty(first.audio, 'currentTime', { value: 98, writable: true, configurable: true });
  usePlayer.setState({ status: 'playing' });
  return (front = first.audio);
}

/** Lets the wait before the next song's prefetch pass. */
async function untilPrefetch() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    usePlayer.setState((s) => ({ queue: [...s.queue] }));
    await vi.advanceTimersByTimeAsync(PREFETCH_GRACE_MS + 1);
  } finally {
    vi.useRealTimers();
  }
}

const enterParty = () => {
  setPartyHooks({ onIntent: () => {}, shouldDeferPlay: () => false, onLockedTransport: () => false, inParty: () => true });
  syncPartyMixing();
};

/** The front song comes within the crossfade's length of its end. */
function nearEnd(audio: HTMLAudioElement) {
  usePlayer.setState({ crossfadeSec: 5 });
  audio.dispatchEvent(new Event('timeupdate'));
}

beforeEach(() => {
  loads.length = 0;
  stopped.length = 0;
  radio.answer = null;
  // Ending a loop mix starts the front element again, as the real one does.
  const cancel = () => {
    if (automix.dj.loopMixing) void front?.play();
    automix.dj.mixing = automix.dj.loopMixing = false;
  };
  Object.assign(automix.dj, { mixing: false, loopMixing: false, cancel, stop: cancel });
  front = null;
  setPartyHooks(null);
  setRemoteHooks(null);
  setStopAfterTrack(null);
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } });
  usePlayer.setState({
    queue: [],
    index: -1,
    shuffle: false,
    autoplay: false,
    automix: false,
    crossfadeSec: 0,
    repeat: 'off',
    preferMusicOnly: false,
    nowPlaying: null,
    radioActive: false,
    status: 'idle',
  });
});

describe('a crossfade whose next song is still loading', () => {
  it('leaves the deck alone once the user has skipped by hand', async () => {
    const audio = await playList('a', 'b', 'c');
    await untilPrefetch();
    const prefetch = await loading('b');
    nearEnd(audio);
    usePlayer.getState().next();
    const skipped = await loading('b');
    prefetch.answer();
    await settle();
    expect(loads).toEqual([]);
    skipped.answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());
    expect(playing()).toBe('b');
  });

  it('gives way to “after this song”', async () => {
    const audio = await playList('a', 'b');
    nearEnd(audio);
    const next = await loading('b');
    const done = vi.fn();
    setStopAfterTrack(done);
    next.answer();
    await settle();
    expect(playing()).toBe('a');
    expect(stopped).toContain(next.audio);

    audio.dispatchEvent(new Event('ended'));
    (await loading('b')).answer();
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
    expect(usePlayer.getState().status).toBe('paused');
  });

  it('stays out of a party opened meanwhile', async () => {
    const audio = await playList('a', 'b');
    nearEnd(audio);
    const next = await loading('b');
    enterParty();
    next.answer();
    await settle();
    expect(playing()).toBe('a');
    expect(stopped).toContain(next.audio);
  });

  it('goes on when AutoMix, already off, is looked at again', async () => {
    const audio = await playList('a', 'b');
    nearEnd(audio);
    const next = await loading('b');
    usePlayer.getState().setAutomix(false);
    next.answer();
    await vi.waitFor(() => expect(playing()).toBe('b'));
  });

  it('doesn’t bring back a song removed meanwhile', async () => {
    const audio = await playList('a', 'b', 'c');
    nearEnd(audio);
    const next = await loading('b');
    usePlayer.getState().removeAt(2);
    next.answer();
    await vi.waitFor(() => expect(playing()).toBe('b'));
    expect(queued()).toEqual(['a', 'b']);
  });
});

describe('a next song already prefetched', () => {
  /** Plays a with b ready on the second deck, then lets AutoMix load b there for itself. */
  const automixTakesOver = async () => {
    const audio = await playList('a', 'b', 'c');
    await untilPrefetch();
    (await loading('b')).answer();
    await settle();
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    const loaded = automix.host!.loadBack('b');
    (await loading('b')).answer();
    expect(await loaded).toBe(true);
    return audio;
  };

  const waysOut: [string, () => void][] = [
    ['AutoMix is turned off', () => usePlayer.getState().setAutomix(false)],
    ['Crossfade is chosen instead', () => usePlayer.getState().setCrossfade(5)],
    ['a party is opened', enterParty],
    ['the listener seeks', () => usePlayer.getState().seek(10)],
  ];

  it.each(waysOut)('is loaded again for “next” once AutoMix had its deck and %s', async (_, end) => {
    await automixTakesOver();
    end();
    usePlayer.getState().next();
    (await loading('b')).answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());
    expect(playing()).toBe('b');
  });

  it('is prefetched again when AutoMix is turned off, and that one plays', async () => {
    await automixTakesOver();
    usePlayer.getState().setAutomix(false);
    await untilPrefetch();
    (await loading('b')).answer();
    await settle();
    usePlayer.getState().next();
    await vi.waitFor(() => expect(playing()).toBe('b'));
    expect(loads).toEqual([]);
  });

  it('is loaded, paused, when AutoMix had its deck and playback stops after this song', async () => {
    const audio = await automixTakesOver();
    const done = vi.fn();
    setStopAfterTrack(done);
    audio.dispatchEvent(new Event('ended'));
    (await loading('b')).answer();
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
    expect(usePlayer.getState().status).toBe('paused');
  });

  it('is loaded again once the playing one was buffered anew', async () => {
    await playList('a', 'b');
    await untilPrefetch();
    (await loading('b')).answer();
    await settle();
    usePlayer.setState({ status: 'paused' });
    void prefetchRestoredTrack();
    (await loading('a')).answer();
    await settle();
    usePlayer.getState().next();
    await loading('b');
  });

  it('is left alone by a source merge the listener ended', async () => {
    const audio = await playList('a', 'b');
    engines.find((e) => e.audio !== audio)!.audio.currentTime = 0;
    const merge = engines.find((e) => e.audio === audio)!.onMergeSource!('a', {}, { format: {}, sourceName: 'test' });
    await settle();
    usePlayer.getState().seek(10);
    await untilPrefetch();
    const next = await loading('b');
    next.answer();
    await settle();
    stopped.length = 0;
    next.audio.dispatchEvent(new Event('seeked'));
    expect(await merge).toBe('cancelled');
    expect(stopped).toEqual([]);
  });
});

describe('a page that arrives while the next song is loading', () => {
  it('is still queued after the crossfade', async () => {
    const audio = await playList('a', 'b');
    nearEnd(audio);
    const next = await loading('b');
    usePlayer.getState().appendContextTracks([track('c')], source, 2);
    next.answer();
    await vi.waitFor(() => expect(playing()).toBe('b'));
    expect(queued()).toEqual(['a', 'b', 'c']);
  });

  it('is still queued when it comes right after Next', async () => {
    await playList('a', 'b');
    usePlayer.getState().next();
    usePlayer.getState().appendContextTracks([track('c')], source, 2);
    (await loading('b')).answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());
    expect(playing()).toBe('b');
    expect(queued()).toEqual(['a', 'b', 'c']);
  });

  it('is still queued when Next comes before the prefetch is ready', async () => {
    await playList('a', 'b');
    await untilPrefetch();
    const prefetch = await loading('b');
    usePlayer.getState().next();
    usePlayer.getState().appendContextTracks([track('c')], source, 2);
    prefetch.fail();
    (await loading('b')).answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());
    expect(playing()).toBe('b');
    expect(queued()).toEqual(['a', 'b', 'c']);
  });

  it('gives way to a song put next meanwhile', async () => {
    const audio = await playList('a', 'b');
    nearEnd(audio);
    const next = await loading('b');
    usePlayer.getState().playNext([track('mine')], source);
    next.answer();
    await settle();
    expect(playing()).toBe('a');
    audio.dispatchEvent(new Event('timeupdate'));
    (await loading('mine')).answer();
    await vi.waitFor(() => expect(playing()).toBe('mine'));
    expect(queued()).toEqual(['a', 'mine', 'b']);
  });
});

it('Next plays a prefetch that is ready at once', async () => {
  await playList('a', 'b');
  await untilPrefetch();
  const prefetch = await loading('b');
  prefetch.answer();
  await settle();
  usePlayer.getState().next();
  expect(playing()).toBe('b');
  expect(usePlayer.getState().status).toBe('playing');
  expect(loads).toEqual([]);
});

// GRIFFIN: a better source swapped in on the deck AutoMix had cued left the next song silent.
describe('a better source for AutoMix’s next song', () => {
  const cue = async () => {
    await playList('a', 'b', 'c');
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    const loaded = automix.host!.loadBack('b');
    const back = await loading('b');
    const engine = engines.find((e) => e.audio === back.audio)!;
    const promote = vi.spyOn(engine, 'promotePrefetched');
    const upgrade = () => engine.onMergeSource!('b', {}, { sourceName: 'Tidal', format: { codec: 'flac' } });
    back.answer();
    await loaded;
    return { back, promote, upgrade };
  };

  it('is not looked for, nor swapped in, while the song waits or blends', async () => {
    const { back, promote, upgrade } = await cue();
    expect(back.options.prefetch).toBe(true);
    expect(await upgrade()).toBe('deferred');
    automix.dj.mixing = true;
    expect(await upgrade()).toBe('deferred');
    expect(automix.host!.handoff()).toBe(true);
    expect(await upgrade()).toBe('deferred');
    expect(promote).not.toHaveBeenCalled();
    expect(loads).toEqual([]);
  });

  it('is looked for once the blend is over and the other deck has stopped', async () => {
    const { back, promote, upgrade } = await cue();
    automix.dj.mixing = true;
    automix.host!.handoff();
    stopped.length = 0;
    automix.dj.mixing = false;
    automix.host!.finished();
    expect(promote).not.toHaveBeenCalled();
    await settle();
    expect(promote).toHaveBeenCalledTimes(1);
    expect(stopped).toEqual([front]);
    expect(stopped).not.toContain(back.audio);
    // The swap goes ahead then: this one gets as far as a source that won't load.
    Object.assign(engines.find((e) => e.audio === front)!, { loadAddonStream: async () => Promise.reject(new Error('gone')) });
    expect(await upgrade()).toBe('failed');
  });

  it('is looked for as well when the blend is cut short after the hand-over', async () => {
    const { promote } = await cue();
    automix.dj.mixing = true;
    automix.host!.handoff();
    usePlayer.getState().setAutomix(false);
    await settle();
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it('starts the song again when its deck had ended before it was handed over', async () => {
    const { back } = await cue();
    automix.dj.mixing = true;
    Object.defineProperty(back.audio, 'ended', { value: true, configurable: true });
    automix.host!.handoff();
    const again = await loading('b');
    expect(again.audio).toBe(back.audio);
    expect(playing()).toBe('b');
  });
});

describe('AutoMix’s hand-over', () => {
  const blendInto = async (videoId: string) => {
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    const loaded = automix.host!.loadBack(videoId);
    const back = await loading(videoId);
    back.answer();
    await loaded;
    automix.dj.mixing = true;
    return back.audio;
  };

  it('moves on to the song it blended in', async () => {
    await playList('a', 'b');
    await blendInto('b');
    expect(automix.host!.handoff()).toBe(true);
    expect(playing()).toBe('b');
  });

  it.each([
    ['the song was removed', () => usePlayer.getState().removeAt(1)],
    ['this one is to repeat', () => usePlayer.setState({ repeat: 'one' })],
    ['playback stops after this song', () => setStopAfterTrack(() => {})],
  ])('is refused, and the second deck stopped, when %s', async (_, change) => {
    await playList('a', 'b', 'c');
    const back = await blendInto('b');
    stopped.length = 0;
    change();
    expect(automix.host!.handoff()).toBe(false);
    expect(playing()).toBe('a');
    expect(stopped).toEqual([back]);
  });

  it.each([
    ['AutoMix is turned off', () => usePlayer.getState().setAutomix(false)],
    ['Crossfade is chosen instead', () => usePlayer.getState().setCrossfade(5)],
    ['a party is opened', enterParty],
  ])('is called off, and the second deck stopped, when %s', async (_, change) => {
    await playList('a', 'b', 'c');
    const back = await blendInto('b');
    stopped.length = 0;
    change();
    expect(automix.dj.mixing).toBe(false);
    expect(stopped).toEqual([back]);
    expect(playing()).toBe('a');
  });

  it('makes way for the next song’s own prefetch when it is called off', async () => {
    await playList('a', 'b');
    await blendInto('b');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      usePlayer.getState().setAutomix(false);
      await vi.advanceTimersByTimeAsync(PREFETCH_GRACE_MS + 1);
    } finally {
      vi.useRealTimers();
    }
    expect(loads.map((l) => l.videoId)).toEqual(['b']);
  });

  it('is called off when the last song ends with playback to stop after it', async () => {
    const audio = await playList('a', 'b');
    const back = await blendInto('b');
    usePlayer.setState({ repeat: 'one' });
    const done = vi.fn();
    setStopAfterTrack(done);
    stopped.length = 0;
    audio.dispatchEvent(new Event('ended'));
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
    expect(stopped).toEqual([back]);
    expect(usePlayer.getState().status).toBe('paused');
  });

  it('leaves the second deck free when AutoMix ends while it still loads', async () => {
    await playList('a', 'b');
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    const loaded = automix.host!.loadBack('b');
    const back = await loading('b');
    usePlayer.getState().setAutomix(false);
    stopped.length = 0;
    back.answer();
    expect(await loaded).toBe(false);
    expect(stopped).toEqual([back.audio]);
  });

  it('stops for a pause from the phone or party while a loop mix holds both elements', async () => {
    const audio = await playList('a', 'b');
    await blendInto('b');
    audio.pause();
    automix.dj.loopMixing = true;
    partyPlayer.pause();
    expect(automix.dj.loopMixing).toBe(false);
    expect(audio.paused).toBe(true);
  });
});

it('AutoPlay still carries on when the last song is loaded anew while it is asked for', async () => {
  usePlayer.setState({ autoplay: true });
  restoreLastPlayback({ track: track('last'), positionSec: 0 });
  usePlayer.getState().next();
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  void prefetchRestoredTrack();
  await loading('last');
  answerRadio('more');
  await vi.waitFor(() => expect(playing()).toBe('more'));
});

describe('a phone that takes over', () => {
  const takeOver = (repeat: 'off' | 'all') => {
    setRemoteHooks({ active: () => true } as never);
    connectPlayer.mirror({
      queue: [track('last')],
      index: 0,
      nowPlaying: null,
      status: 'playing',
      volume: 1,
      repeat,
      shuffle: false,
      source: { title: 'Phone', type: 'other' },
    });
  };

  // On repeat, the phone's one song would be the next to play here too.
  it.each(['off', 'all'] as const)('while AutoPlay is asked for keeps this computer silent (repeat %s)', async (repeat) => {
    usePlayer.setState({ autoplay: true });
    await playList('last');
    usePlayer.getState().next();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    takeOver(repeat);
    answerRadio('more');
    await settle();
    expect(loads).toEqual([]);
    expect(queued()).toEqual(['last']);
  });

  it('has nothing loaded here for it ahead of time', async () => {
    await playList('last');
    takeOver('off');
    usePlayer.setState((s) => ({ queue: [...s.queue, ...s.queue.map((e) => ({ ...e, entryId: 'next', track: track('next') }))] }));
    await untilPrefetch();
    expect(loads).toEqual([]);
    setRemoteHooks(null);
    await untilPrefetch();
    await loading('next');
  });

  it('is not mixed into by this computer’s AutoMix', async () => {
    await playList('last');
    takeOver('off');
    const start = vi.fn();
    automix.dj.start = start;
    usePlayer.getState().setAutomix(true);
    await settle();
    expect(start).not.toHaveBeenCalled();
    setRemoteHooks(null);
    usePlayer.getState().setAutomix(true);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
  });

  it('is not given this computer’s AutoPlay', async () => {
    await playList('last', 'other');
    takeOver('off');
    usePlayer.setState({ queue: [...usePlayer.getState().queue, { entryId: 'x', track: track('x'), tier: 'user', source: null }], autoplay: true });
    usePlayer.getState().removeAt(1);
    await settle();
    expect(radio.answer).toBeNull();
  });
});

it('AutoMix looks a Music Only song’s lyrics up by the recording’s credits', async () => {
  await playList('a', 'b');
  await karaokeRoute();
  const matchAs = { title: 'Song', artists: [{ name: 'Catalogue Artist', id: null }], album: { name: 'Album', id: null } };
  usePlayer.setState({ queue: [asEntry(track('cut', { title: 'Song (Official Video)', matchAs }), 'context', source)], index: 0 });
  await automix.host!.sungSpans('cut');
  expect(lookupLyrics).toHaveBeenCalledWith(
    expect.objectContaining({ videoId: 'cut', title: 'Song', artist: 'Catalogue Artist', album: 'Album' }),
  );
});

// GRIFFIN: words timed to another cut say nothing about where this one is sung.
it('AutoMix plans nothing from lyrics with doubtful times', async () => {
  await playList('a', 'b');
  await karaokeRoute();
  const found = { synced: true, lines: [{ timeMs: 1000, text: 'x', words: [], sungUntilMs: null, background: null, alignment: 'start' }] };
  lookupLyrics.mockResolvedValueOnce(found as never);
  expect(await automix.host!.sungSpans('a')).toEqual([]);
  lookupLyrics.mockResolvedValueOnce({ ...found, timingSuspect: true } as never);
  expect(await automix.host!.sungSpans('a')).toBeNull();
});

it('a list started while AutoPlay is being asked for plays from the song picked', async () => {
  usePlayer.setState({ autoplay: true });
  await playList('a');
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  usePlayer.getState().next();
  usePlayer.getState().playTracks([track('x'), track('y')], 0, source);
  answerRadio('r');
  await settle();
  expect(playing()).toBe('x');
  expect(loads.map((l) => l.videoId)).toEqual(['x']);
});

// GRIFFIN: the "playing from" title of a radio follows the app language.
it.each([
  ['ko', 'manual-ko', 'auto-ko', '“manual-ko” 라디오', '“auto-ko” 라디오'],
  ['en', 'manual-en', 'auto-en', 'manual-en Radio', 'auto-en Radio'],
] as const)('names a radio in %s, started by hand or by AutoPlay', async (locale, manual, auto, manualTitle, autoTitle) => {
  const before = getLocale();
  setLocale(locale);
  try {
    await playList(manual);
    void usePlayer.getState().startRadio(track(manual));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    answerRadio('r');
    await vi.waitFor(() => expect(queued()).toEqual([manual, 'r']));
    expect(usePlayer.getState().queue[1]?.source?.title).toBe(manualTitle);

    usePlayer.getState().stopRadio();
    radio.answer = null;
    usePlayer.setState({ autoplay: true });
    await playList(auto);
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    answerRadio('s');
    await vi.waitFor(() => expect(queued()).toEqual([auto, 's']));
    expect(usePlayer.getState().queue[1]?.source?.title).toBe(autoTitle);
  } finally {
    setLocale(before);
  }
});

it('Prefer Music Only converts a video again when it is picked again', async () => {
  fetchAudioVersion.mockResolvedValue(track('song'));
  usePlayer.setState({ preferMusicOnly: true });
  usePlayer.getState().playTrack(track('video'), source);
  (await loading('song')).answer();
  await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());

  usePlayer.getState().playTrack(track('video'), source);
  await loading('song');
  expect(queued()).toEqual(['song']);
});

it('Prefer Music Only converts each row of a video that is still being looked up', async () => {
  const lookup = deferred<Track>();
  fetchAudioVersion.mockReturnValue(lookup.promise);
  usePlayer.setState({ preferMusicOnly: true });
  usePlayer.getState().playTracks([track('clip'), track('clip')], 0, source);
  usePlayer.getState().next();
  await vi.waitFor(() => expect(playing()).toBe('clip'));
  lookup.resolve(track('tune'));
  await vi.waitFor(() => expect(loads.length).toBe(1));
  expect(loads[0]!.videoId).toBe('tune');
  expect(queued()).toEqual(['tune', 'tune']);
});

it('a phone shown on this player ends the radio here', async () => {
  await playList('a', 'b');
  void usePlayer.getState().startRadio(track('a'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  const view = { index: 0, nowPlaying: null, status: 'playing' as const, volume: 1, repeat: 'off' as const, shuffle: false };
  connectPlayer.mirror({ ...view, queue: [track('p'), track('q')], source: { title: 'Phone', type: 'other' } });
  expect(usePlayer.getState().radioActive).toBe(false);
  answerRadio('r');
  await settle();
  usePlayer.getState().stopRadio();
  expect(queued()).toEqual(['p', 'q']);
});

it('a phone handing its music over ends the radio here', async () => {
  await playList('a', 'b');
  void usePlayer.getState().startRadio(track('a'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  void connectPlayer.load([track('p'), track('q')], 0, 0, true, { title: 'Phone', type: 'other' });
  expect(usePlayer.getState().radioActive).toBe(false);
  answerRadio('r');
  await settle();
  usePlayer.getState().stopRadio();
  expect(queued()).toEqual(['p', 'q']);
});

it('backfills loaded duration into queue and downloaded metadata for local tracks with unknown length', async () => {
  const localTrack = track('disk:local.mp3', { durationSec: null });
  setDownloadedEntry('disk:local.mp3', 'C:\\Music\\Griffin\\songs\\local.mp3', {
    track: localTrack,
    ext: 'mp3',
    sizeBytes: 1024,
    downloadedAt: 1,
  });
  usePlayer.getState().playTracks([localTrack], 0, source);
  (await loading('disk:local.mp3')).answer();
  await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.durationSec).toBe(100));
  expect(usePlayer.getState().queue[0]?.track.durationSec).toBe(100);
  expect(useDownloads.getState().meta['disk:local.mp3']?.track.durationSec).toBe(100);
});

it('startRadio starts a non-playing song at once and appends the station when it arrives', async () => {
  await playList('a', 'b');
  const pending = usePlayer.getState().startRadio(track('x'));
  // Starts x immediately before fetchRadio answers.
  expect(usePlayer.getState().radioActive).toBe(true);
  expect(queued()).toEqual(['x']);
  (await loading('x')).answer();
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());

  radio.answer!.resolve({
    candidates: [
      { track: track('r1'), isVideo: false },
      { track: track('r2'), isVideo: false },
    ],
    seedIsVideo: false,
  });
  await pending;
  expect(queued()).toEqual(['x', 'r1', 'r2']);
  expect(loads).toEqual([]);
});

it('startRadio puts the queue and shuffle order back without restarting when the answer is empty', async () => {
  await playList('a', 'b', 'c');
  usePlayer.getState().toggleShuffle();
  const shuffledQueue = queued();

  // Empty answer on a non-playing song x: x starts once, stays playing untouched, tail returns, no second startAt.
  const pending = usePlayer.getState().startRadio(track('x'));
  (await loading('x')).answer();
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.resolve({ candidates: [{ track: track('x'), isVideo: false }], seedIsVideo: false });
  await expect(pending).rejects.toThrow();

  expect(usePlayer.getState().radioActive).toBe(false);
  expect(queued()).toEqual(['x', ...shuffledQueue.slice(1)]);
  expect(loads).toEqual([]);

  // Turning shuffle off restores canonical order for the remaining original songs.
  usePlayer.getState().toggleShuffle();
  const unshuffledTail = queued().slice(1);
  expect(unshuffledTail).toEqual(['a', 'b', 'c'].filter((id) => unshuffledTail.includes(id)));

  // Empty answer on the already-playing song: zero startAt calls, full queue restored around it.
  await playList('z', 'a', 'b');
  usePlayer.getState().jumpTo(1);
  (await loading('a')).answer();
  await settle();
  radio.answer = null;
  const pendingSame = usePlayer.getState().startRadio(track('a'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.resolve({ candidates: [{ track: track('a'), isVideo: false }], seedIsVideo: false });
  await expect(pendingSame).rejects.toThrow();
  expect(usePlayer.getState().radioActive).toBe(false);
  expect(queued()).toEqual(['z', 'a', 'b']);
  expect(usePlayer.getState().index).toBe(1);
  expect(loads).toEqual([]);
});

it('startRadio restores the previous active radio and its original radioRestore when a second radio comes back empty', async () => {
  await playList('origA', 'origB');
  const first = usePlayer.getState().startRadio(track('origA'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.resolve({
    candidates: [
      { track: track('r1'), isVideo: false },
      { track: track('r2'), isVideo: false },
    ],
    seedIsVideo: false,
  });
  await first;
  expect(usePlayer.getState().radioActive).toBe(true);
  expect(queued()).toEqual(['origA', 'r1', 'r2']);

  radio.answer = null;
  const second = usePlayer.getState().startRadio(track('x'));
  (await loading('x')).answer();
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.resolve({ candidates: [], seedIsVideo: false });
  await expect(second).rejects.toThrow();

  // Previous radio's tail and active flag return, x stays playing without a second startAt.
  expect(usePlayer.getState().radioActive).toBe(true);
  expect(queued()).toEqual(['x', 'r1', 'r2']);
  expect(loads).toEqual([]);

  // Original pre-radio queue (radioRestore) is still intact when stopRadio is called.
  usePlayer.getState().stopRadio();
  expect(usePlayer.getState().radioActive).toBe(false);
  expect(queued()).toEqual(['x', 'origB']);
});

it.each(['success', 'empty', 'error'] as const)(
  'clicking another queue row while startRadio loads wins on %s with no revert or error',
  async (outcome) => {
    await playList('z', 'a', 'b');
    usePlayer.getState().jumpTo(1);
    (await loading('a')).answer();
    await settle();

    const pending = usePlayer.getState().startRadio(track('a'));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    // Queue is [z, a] at index 1 while loading; click z.
    usePlayer.getState().jumpTo(0);
    (await loading('z')).answer();
    await settle();

    if (outcome === 'success') answerRadio('r1');
    else if (outcome === 'empty') radio.answer!.resolve({ candidates: [], seedIsVideo: false });
    else radio.answer!.reject(new Error('network down'));

    // Must settle silently (no rejection / toast) and leave z playing.
    await expect(pending).resolves.toBeUndefined();
    expect(playing()).toBe('z');
    expect(queued()).toEqual(['z', 'a']);
  },
);

it('startRadio reverts the queue and rejects when the request fails', async () => {
  await playList('a', 'b');
  const pending = usePlayer.getState().startRadio(track('a'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.reject(new Error('offline'));
  await expect(pending).rejects.toThrow('offline');

  expect(usePlayer.getState().radioActive).toBe(false);
  expect(queued()).toEqual(['a', 'b']);
  expect(loads).toEqual([]);
});

describe('user rows queued while a radio loads or runs', () => {
  it.each(['empty', 'failed'] as const)(
    'are kept directly behind the current song on %s radio, Play next first, comparing entryId',
    async (outcome) => {
      await playList('a', 'b', 'c');
      const pending = usePlayer.getState().startRadio(track('x'));
      (await loading('x')).answer();
      await vi.waitFor(() => expect(radio.answer).toBeTruthy());

      // Add a song already in the old queue ('b') plus 'q1', then Play next 'n1'.
      usePlayer.getState().addToQueue([track('q1'), track('b')]);
      usePlayer.getState().playNext([track('n1')]);
      // Simulate an AutoPlay row arriving before revert; it must still be dropped.
      usePlayer.setState((s) => ({
        queue: [...s.queue, { entryId: 'ap-1', track: track('ap1'), tier: 'autoplay', source: { title: 'x Radio', type: 'radio', id: 'RDAMVMx' } }],
      }));

      if (outcome === 'empty') radio.answer!.resolve({ candidates: [], seedIsVideo: false });
      else radio.answer!.reject(new Error('offline'));
      await expect(pending).rejects.toThrow();

      expect(usePlayer.getState().radioActive).toBe(false);
      expect(queued()).toEqual(['x', 'n1', 'q1', 'b', 'b', 'c']);
      expect(usePlayer.getState().queue.map((e) => e.tier)).toEqual(['context', 'user', 'user', 'user', 'context', 'context']);
      const ids = usePlayer.getState().queue.map((e) => e.entryId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(loads).toEqual([]);
    },
  );

  it('are kept on stopRadio while loading and ignore a late station answer', async () => {
    await playList('a', 'b', 'c');
    const pending = usePlayer.getState().startRadio(track('a'));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    usePlayer.getState().addToQueue([track('q1'), track('b')]);
    usePlayer.getState().playNext([track('n1')]);

    usePlayer.getState().stopRadio();
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(usePlayer.getState().index).toBe(0);
    expect(queued()).toEqual(['a', 'n1', 'q1', 'b', 'b', 'c']);
    const loadIds = usePlayer.getState().queue.map((e) => e.entryId);
    expect(new Set(loadIds).size).toBe(loadIds.length);
    // Late answer after stopRadio must stay a silent no-op.
    answerRadio('late');
    await expect(pending).resolves.toBeUndefined();
    expect(queued()).toEqual(['a', 'n1', 'q1', 'b', 'b', 'c']);
  });

  it('are kept on stopRadio after the station loads, dropping station and AutoPlay rows', async () => {
    await playList('a', 'b', 'c');
    const loaded = usePlayer.getState().startRadio(track('x'));
    (await loading('x')).answer();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    radio.answer!.resolve({
      candidates: [
        { track: track('r1'), isVideo: false },
        { track: track('r2'), isVideo: false },
      ],
      seedIsVideo: false,
    });
    await loaded;
    usePlayer.getState().addToQueue([track('q1')]);
    usePlayer.getState().playNext([track('n1')]);
    usePlayer.setState((s) => ({
      queue: [...s.queue, { entryId: 'ap-2', track: track('ap2'), tier: 'autoplay', source: { title: 'x Radio', type: 'radio', id: 'RDAMVMx' } }],
    }));

    usePlayer.getState().stopRadio();
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(usePlayer.getState().index).toBe(0);
    expect(queued()).toEqual(['x', 'n1', 'q1', 'b', 'c']);
    expect(usePlayer.getState().queue.map((e) => e.tier)).toEqual(['context', 'user', 'user', 'context', 'context']);
  });

  it('fit shuffle canonical on empty radio so turning shuffle off loses nothing and doubles nothing', async () => {
    await playList('a', 'b', 'c', 'd');
    usePlayer.getState().addToQueue([track('uOld')]);
    usePlayer.getState().toggleShuffle();
    const shuffledContext = queued().slice(2);

    const pending = usePlayer.getState().startRadio(track('x'));
    (await loading('x')).answer();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    usePlayer.getState().addToQueue([track('q1'), track('b')]);
    usePlayer.getState().playNext([track('n1')]);
    radio.answer!.resolve({ candidates: [], seedIsVideo: false });
    await expect(pending).rejects.toThrow();

    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['x', 'n1', 'q1', 'b', 'uOld', ...shuffledContext]);

    usePlayer.getState().toggleShuffle();
    expect(queued()).toEqual(['x', 'n1', 'q1', 'b', 'uOld', 'b', 'c', 'd']);
    const afterEmptyIds = usePlayer.getState().queue.map((e) => e.entryId);
    expect(new Set(afterEmptyIds).size).toBe(afterEmptyIds.length);
  });

  it('fit shuffle canonical on stopRadio so turning shuffle off loses nothing and doubles nothing', async () => {
    await playList('a', 'b', 'c', 'd');
    usePlayer.getState().toggleShuffle();
    const shuffled2 = queued().slice(1);
    const p2 = usePlayer.getState().startRadio(track('x'));
    (await loading('x')).answer();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    usePlayer.getState().addToQueue([track('q2')]);
    usePlayer.getState().playNext([track('n2')]);

    usePlayer.getState().stopRadio();
    answerRadio('late2');
    await expect(p2).resolves.toBeUndefined();
    expect(queued()).toEqual(['x', 'n2', 'q2', ...shuffled2]);

    usePlayer.getState().toggleShuffle();
    expect(queued()).toEqual(['x', 'n2', 'q2', 'b', 'c', 'd']);
    const afterStopIds = usePlayer.getState().queue.map((e) => e.entryId);
    expect(new Set(afterStopIds).size).toBe(afterStopIds.length);
  });

  it('are kept across a nested empty radio and a subsequent stopRadio', async () => {
    await playList('origA', 'origB');
    const first = usePlayer.getState().startRadio(track('origA'));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    radio.answer!.resolve({
      candidates: [
        { track: track('r1'), isVideo: false },
        { track: track('r2'), isVideo: false },
      ],
      seedIsVideo: false,
    });
    await first;
    usePlayer.getState().addToQueue([track('u1')]);
    expect(queued()).toEqual(['origA', 'u1', 'r1', 'r2']);

    radio.answer = null;
    const second = usePlayer.getState().startRadio(track('x'));
    (await loading('x')).answer();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    usePlayer.getState().addToQueue([track('q2')]);
    usePlayer.getState().playNext([track('n2')]);
    radio.answer!.resolve({ candidates: [], seedIsVideo: false });
    await expect(second).rejects.toThrow();

    expect(usePlayer.getState().radioActive).toBe(true);
    expect(queued()).toEqual(['x', 'n2', 'q2', 'u1', 'r1', 'r2']);
    expect(loads).toEqual([]);

    usePlayer.getState().stopRadio();
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['x', 'n2', 'q2', 'u1', 'origB']);
    const finalIds = usePlayer.getState().queue.map((e) => e.entryId);
    expect(new Set(finalIds).size).toBe(finalIds.length);
  });

  it('D1: in a party, reverting or stopping radio does not double party rows while keeping a listener-added row once', async () => {
    enterParty();
    void partyPlayer.load([track('a'), track('u1'), track('u2')], ['user', 'user', 'user'], 0, 0, true);
    (await loading('a')).answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.streamInfo).toBeTruthy());

    // 1) Empty radio revert after partySync re-attaches upcoming party rows with fresh entryIds
    const pending = usePlayer.getState().startRadio(track('x'));
    (await loading('x')).answer();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    partyPlayer.setUpcoming([track('u1'), track('u2')], ['user', 'user']);
    usePlayer.getState().playNext([track('n1')]);
    radio.answer!.resolve({ candidates: [], seedIsVideo: false });
    await expect(pending).rejects.toThrow();

    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['x', 'n1', 'u1', 'u2']);

    // 2) stopRadio in a party after station loads
    void partyPlayer.load([track('a'), track('u1'), track('u2')], ['user', 'user', 'user'], 0, 0, true);
    (await loading('a')).answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying?.videoId).toBe('a'));
    radio.answer = null;
    const loaded = usePlayer.getState().startRadio(track('y'));
    (await loading('y')).answer();
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    partyPlayer.setUpcoming([track('u1'), track('u2')], ['user', 'user']);
    answerRadio('r1');
    await loaded;
    usePlayer.getState().playNext([track('n2')]);

    usePlayer.getState().stopRadio();
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['y', 'n2', 'u1', 'u2']);
  });
});

it('D2: a phone queue change while a remote startRadio loads does not cancel it, while handOver during a local load does', async () => {
  const playTracks = vi.fn<(tracks: Track[], startIndex: number, startSec?: number) => boolean>(() => true);
  setRemoteHooks({
    active: () => true,
    playTracks,
    playhead: () => ({ sec: 0, paused: false }),
  } as never);
  const view = { index: 0, nowPlaying: null, status: 'playing' as const, volume: 1, repeat: 'off' as const, shuffle: false };
  connectPlayer.mirror({ ...view, queue: [track('p1'), track('p2')], source: { title: 'Phone', type: 'other' } });

  const remoteRadio = usePlayer.getState().startRadio(track('p1'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  // Phone queue changes while fetchRadio is still in flight (e.g. phone AutoPlay top-up).
  connectPlayer.mirror({ ...view, queue: [track('p1'), track('p2'), track('p3')], source: { title: 'Phone', type: 'other' } });
  answerRadio('r1');
  await remoteRadio;
  expect(playTracks).toHaveBeenCalledTimes(1);
  expect(playTracks.mock.calls[0]?.[0].map((t) => t.videoId)).toEqual(['p1', 'r1']);

  // Local radio load cancelled when handOver moves playback to a phone.
  setRemoteHooks(null);
  radio.answer = null;
  await playList('a', 'b');
  const localRadio = usePlayer.getState().startRadio(track('a'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  connectPlayer.handOver();
  connectPlayer.mirror({ ...view, queue: [track('p1')], source: { title: 'Phone', type: 'other' } });
  answerRadio('r2');
  await expect(localRadio).resolves.toBeUndefined();
  expect(usePlayer.getState().radioActive).toBe(false);
  expect(queued()).toEqual(['p1']);
});

it('P3-2: Prefer Music Only converting the seed while startRadio loads still appends the station and drops the original video seed', async () => {
  fetchAudioVersion.mockResolvedValue(track('x_audio', { title: 'Clean Song Title' }));
  await playList('a', 'b');
  usePlayer.setState({ preferMusicOnly: true });

  const pending = usePlayer.getState().startRadio(track('x_video', { title: 'Artist - Official Video Cut' }));
  (await loading('x_audio')).answer();
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.resolve({
    candidates: [
      { track: track('x_video', { title: 'Artist - Official Video Cut' }), isVideo: false },
      { track: track('r1'), isVideo: false },
    ],
    seedIsVideo: false,
  });
  await pending;

  expect(usePlayer.getState().radioActive).toBe(true);
  expect(queued()).toEqual(['x_audio', 'r1']);
});

it.each(['AutoPlay', 'a radio'])('%s leaves out the video a Music Only row was swapped from', async (kind) => {
  await playList('cut');
  // The recording's own credits, as a youtube.com radio row takes them: only the old id tells it is that video.
  usePlayer.setState((s) => ({ queue: s.queue.map((e) => ({ ...e, aliasVideoIds: ['swapped-video'] })) }));
  const upload = track('swapped-video', { title: 'Singer - Song M/V', artists: [{ name: 'Some Label', id: null }] });
  if (kind === 'AutoPlay') usePlayer.getState().setAutoplay(true);
  else void usePlayer.getState().startRadio(track('cut'));
  await vi.waitFor(() => expect(radio.answer).toBeTruthy());
  radio.answer!.resolve({ candidates: [{ track: upload, isVideo: null }, { track: track('new'), isVideo: null }], seedIsVideo: false });
  await vi.waitFor(() => expect(queued()).toContain('new'));
  expect(queued()).toEqual(['cut', 'new']);
});

it('AutoPlay pauses an empty seed for 10 minutes, resets on AutoPlay toggle, and retries after network failures with growing pauses', async () => {
  let now = Date.now() + 60_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    usePlayer.setState({ autoplay: true });
    radio.calls = 0;
    await playList('emptySeed');
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    expect(radio.calls).toBe(1);
    const answerEmpty = async () => {
      radio.answer!.resolve({ candidates: [{ track: track('emptySeed'), isVideo: false }], seedIsVideo: false });
      await settle();
    };
    await answerEmpty();

    // Just before the 10 minutes are up the seed is still paused: timeupdate / ensureAutoplay must not ask again.
    now += 10 * 60_000 - 1;
    front!.dispatchEvent(new Event('timeupdate'));
    await settle();
    expect(radio.calls).toBe(1);

    // Just after, it is asked for again; still empty, it rests another 10.
    now += 2;
    front!.dispatchEvent(new Event('timeupdate'));
    await vi.waitFor(() => expect(radio.calls).toBe(2));
    await answerEmpty();
    now += 5 * 60_000;
    front!.dispatchEvent(new Event('timeupdate'));
    await settle();
    expect(radio.calls).toBe(2);

    // Turning AutoPlay off and on clears the 10-minute pause and asks right away.
    usePlayer.getState().setAutoplay(false);
    usePlayer.getState().setAutoplay(true);
    await vi.waitFor(() => expect(radio.calls).toBe(3));
    // Simulate a network failure — must NOT exhaust the seed permanently.
    radio.answer!.reject(new Error('offline'));
    await settle();

    // Before the first 15s backoff elapses, watchdog stays quiet.
    now += 10_000;
    front!.dispatchEvent(new Event('timeupdate'));
    await settle();
    expect(radio.calls).toBe(3);

    // At 15s it retries once; fail again -> next backoff grows to 30s.
    now += 5_000;
    front!.dispatchEvent(new Event('timeupdate'));
    await vi.waitFor(() => expect(radio.calls).toBe(4));
    radio.answer!.reject(new Error('offline again'));
    await settle();

    // At +20s (< 30s growing pause), watchdog still waits.
    now += 20_000;
    front!.dispatchEvent(new Event('timeupdate'));
    await settle();
    expect(radio.calls).toBe(4);

    // At +30s it retries and succeeds.
    now += 10_000;
    front!.dispatchEvent(new Event('timeupdate'));
    await vi.waitFor(() => expect(radio.calls).toBe(5));
    answerRadio('recovered');
    await vi.waitFor(() => expect(queued()).toEqual(['emptySeed', 'recovered']));
  } finally {
    nowSpy.mockRestore();
  }
});

it('skips repeated prefetchRestoredTrack after UnplayableError, but allows Play, other songs, session change, and network recovery', async () => {
  queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });
  const unplayableErr = () => {
    const e = new Error('This track is unavailable');
    e.name = 'UnplayableError';
    return e;
  };

  // 1. Lasting UnplayableError suppresses repeated prefetchRestoredTrack calls for the same song
  restoreLastPlayback({ track: track('badRestored'), positionSec: 10, source, replace: true });
  const p1 = prefetchRestoredTrack();
  (await loading('badRestored')).fail(unplayableErr());
  await p1;
  expect(loads.length).toBe(0);

  const repeat = prefetchRestoredTrack();
  await settle();
  expect(loads.length).toBe(0);
  await repeat;

  // 2. Pressing Play still tries the restored track
  usePlayer.getState().togglePlay();
  const playAttempt = await loading('badRestored');
  playAttempt.fail(unplayableErr());
  await settle();
  usePlayer.setState({ status: 'paused' });

  // 3. Another restored song is NOT blocked
  restoreLastPlayback({ track: track('otherRestored'), positionSec: 5, source, replace: true });
  const pOther = prefetchRestoredTrack();
  (await loading('otherRestored')).answer();
  await pOther;

  // 4. Session change (sign-in/out clearing resolver verdicts) allows a new prefetch try
  restoreLastPlayback({ track: track('badRestored2'), positionSec: 10, source, replace: true });
  const p2 = prefetchRestoredTrack();
  (await loading('badRestored2')).fail(unplayableErr());
  await p2;
  const repeat2 = prefetchRestoredTrack();
  await settle();
  expect(loads.length).toBe(0);
  await repeat2;

  clearUnplayablePrefetch();
  const p2Retry = prefetchRestoredTrack();
  (await loading('badRestored2')).answer();
  await p2Retry;

  // 5. Temporary network failure is NOT suppressed and recovers on the next prefetch trigger
  restoreLastPlayback({ track: track('flakyRestored'), positionSec: 8, source, replace: true });
  const pFlaky1 = prefetchRestoredTrack();
  (await loading('flakyRestored')).fail(new Error('network blip'));
  await pFlaky1;

  const pFlaky2 = prefetchRestoredTrack();
  (await loading('flakyRestored')).answer();
  await pFlaky2;

  // 6. An UnplayableError from an in-flight prefetch whose session was cleared before failure is not remembered (D)
  restoreLastPlayback({ track: track('raceRestored'), positionSec: 5, source, replace: true });
  const pRace = prefetchRestoredTrack();
  const raceLoad = await loading('raceRestored');
  clearUnplayablePrefetch();
  raceLoad.fail(unplayableErr());
  await pRace;
  const pRaceRetry = prefetchRestoredTrack();
  (await loading('raceRestored')).answer();
  await pRaceRetry;
});

describe('a song to go on with that could not be loaded', () => {
  const restored = async (videoId: string) => {
    queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });
    restoreLastPlayback({ track: track(videoId), positionSec: 42, source, replace: true });
    const buffering = prefetchRestoredTrack();
    const load = await loading(videoId);
    return { buffering, load };
  };

  it('still shows where it was left, and Play goes on from there', async () => {
    const { buffering, load } = await restored('restoreFails1');
    load.fail(new Error('offline'));
    await buffering;
    expect(getPlayhead()).toEqual({ sec: 42, paused: true });
    usePlayer.getState().togglePlay();
    expect((await loading('restoreFails1')).options).toMatchObject({ startSec: 42 });
  });

  it('can still be moved along, and starts from there', async () => {
    const { buffering, load } = await restored('restoreFails2');
    load.fail(new Error('offline'));
    await buffering;
    usePlayer.getState().seek(60);
    expect(getPlayhead()).toEqual({ sec: 60, paused: true });
    usePlayer.getState().togglePlay();
    expect((await loading('restoreFails2')).options).toMatchObject({ startSec: 60 });
  });

  it('keeps the place when Play was pressed meanwhile, and when Play fails again', async () => {
    const { buffering, load } = await restored('restoreFails3');
    usePlayer.getState().togglePlay();
    expect(getPlayhead()?.sec).toBe(42);
    load.fail(new Error('offline'));
    await buffering;
    expect(usePlayer.getState().status).toBe('error');
    expect(getPlayhead()?.sec).toBe(42);

    usePlayer.getState().togglePlay();
    (await loading('restoreFails3')).fail();
    await settle();
    expect(usePlayer.getState().status).toBe('error');
    expect(getPlayhead()?.sec).toBe(42);

    usePlayer.getState().togglePlay();
    const last = await loading('restoreFails3');
    expect(last.options).toMatchObject({ startSec: 42 });
    last.answer();
    await settle();
    Object.defineProperty(last.audio, 'currentTime', { value: 43, writable: true, configurable: true });
    expect(getPlayhead()?.sec).toBe(43);
  });

  it('shows the place it goes on from while the next try loads, not 0:00', async () => {
    const { buffering, load } = await restored('restoreFails4');
    load.fail(new Error('offline'));
    await buffering;
    usePlayer.getState().togglePlay();
    const retry = await loading('restoreFails4');
    expect(usePlayer.getState().status).toBe('loading');
    expect(getPlayhead()?.sec).toBe(42);

    // Once it is loaded, its element's own.
    retry.answer();
    await settle();
    Object.defineProperty(retry.audio, 'currentTime', { value: 50, writable: true, configurable: true });
    expect(getPlayhead()?.sec).toBe(50);
  });

  it('leaves its place behind when another song is started while it loads', async () => {
    const { buffering, load } = await restored('restoreFails5');
    load.fail(new Error('offline'));
    await buffering;
    usePlayer.getState().togglePlay();
    const retry = await loading('restoreFails5');
    Object.defineProperty(retry.audio, 'currentTime', { value: 0, writable: true, configurable: true });
    usePlayer.getState().playTracks([track('restoreFails5b')], 0, source);
    await loading('restoreFails5b');
    expect(usePlayer.getState().status).toBe('loading');
    expect(getPlayhead()?.sec).toBe(0);
  });

  it('goes back to its start on Previous once the next try has failed too', async () => {
    void connectPlayer.load([track('before7'), track('restoreFails7')], 1, 42, true, source);
    (await loading('restoreFails7')).fail(new Error('offline'));
    await settle();
    expect(usePlayer.getState().status).toBe('error');
    expect(getPlayhead()?.sec).toBe(42);
    usePlayer.getState().previous();
    await settle();
    expect(playing()).toBe('restoreFails7');
    expect(getPlayhead()).toEqual({ sec: 0, paused: true });
  });

  it('can be left for the song before it while it loads', async () => {
    void connectPlayer.load([track('before6'), track('restoreFails6')], 1, 42, true, source);
    const load = await loading('restoreFails6');
    Object.defineProperty(load.audio, 'currentTime', { value: 0, writable: true, configurable: true });
    usePlayer.getState().previous();
    await loading('before6');
    expect(playing()).toBe('before6');
  });
});

describe('a next song that could not be loaded while the last one played', () => {
  const failNext = async (error: Error) => {
    const audio = await playList('kept', 'unloaded', 'after');
    usePlayer.getState().next();
    const load = await loading('unloaded');
    stopped.length = 0;
    load.fail(error);
    await settle();
    expect(usePlayer.getState().status).toBe('error');
    return audio;
  };

  it('ends the last song’s sound, and shows its own start', async () => {
    const audio = await failNext(new Error('TypeError: Failed to fetch'));
    expect(playing()).toBe('unloaded');
    expect(stopped).toContain(audio);
    expect(getPlayhead()).toEqual({ sec: 0, paused: true });
  });

  it('is left for the song before it on Previous, shown and heard', async () => {
    await failNext(new Error('TypeError: Failed to fetch'));
    usePlayer.getState().previous();
    const before = await loading('kept');
    before.answer();
    await settle();
    expect(playing()).toBe('kept');
    expect(usePlayer.getState().nowPlaying?.videoId).toBe('kept');
    expect(usePlayer.getState().error).toBeNull();
  });

  it('starts from its own beginning on Play, not from where the last song was', async () => {
    await failNext(new Error('TypeError: Failed to fetch'));
    usePlayer.getState().togglePlay();
    expect((await loading('unloaded')).options).toMatchObject({ startSec: 0 });
  });

  it('can be left for the song before it while it still loads', async () => {
    await playList('kept', 'unloaded');
    usePlayer.getState().next();
    await loading('unloaded');
    expect(getPlayhead()?.sec).toBe(0);
    usePlayer.getState().previous();
    await loading('kept');
    expect(playing()).toBe('kept');
  });

  it('says in the listener’s language that there is no connection', async () => {
    const before = getLocale();
    try {
      setLocale('ko');
      await failNext(new Error('TypeError: Failed to fetch'));
      expect(usePlayer.getState().error).toBe('인터넷에 연결하지 못했어요. 연결을 확인하고 다시 재생해 주세요');
      setLocale('en');
      await failNext(new TypeError('Failed to fetch'));
      expect(usePlayer.getState().error).toBe('Couldn’t connect to the internet. Check your connection and play it again');
    } finally {
      setLocale(before);
    }
  });

  it('is tried again, not played from an empty deck, when Repeat One was turned on meanwhile', async () => {
    const audio = await playList('kept', 'unloaded');
    audio.dispatchEvent(new Event('ended'));
    const load = await loading('unloaded');
    usePlayer.setState({ repeat: 'one' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      load.fail(new Error('TypeError: Failed to fetch'));
      await vi.advanceTimersByTimeAsync(1501);
    } finally {
      vi.useRealTimers();
    }
    await loading('unloaded');
  });

  it('still says why YouTube won’t play it', async () => {
    await failNext(Object.assign(new Error('This video is private'), { name: 'UnplayableError' }));
    expect(usePlayer.getState().error).toBe('This video is private');
  });
});

it('C: surfaces error state when Play was pressed during an in-flight prefetch that fails, unless superseded or moved to another song', async () => {
  queryClient.setQueryData(extensionQueryKey, { info: { version: '1.0', capabilities: ['yt'] } });

  // 1. Pressing Play while prefetch runs -> failure sets status:'error' with error.message (same as startAt), and a second Play retries
  restoreLastPlayback({ track: track('cPrefetch1'), positionSec: 12, source, replace: true });
  const p1 = prefetchRestoredTrack();
  const l1 = await loading('cPrefetch1');
  usePlayer.getState().togglePlay();
  expect(usePlayer.getState().status).toBe('loading');
  l1.fail(new Error('network boom'));
  await p1;
  expect(usePlayer.getState().status).toBe('error');
  expect(usePlayer.getState().error).toBe('network boom');

  // Pressing Play again retries via startAt and succeeds
  usePlayer.getState().togglePlay();
  (await loading('cPrefetch1')).answer();
  await settle();
  expect(usePlayer.getState().error).toBeNull();

  // 2. SupersededError on a startPlay prefetch must NOT overwrite state with error
  restoreLastPlayback({ track: track('cPrefetch2'), positionSec: 5, source, replace: true });
  const p2 = prefetchRestoredTrack();
  const l2 = await loading('cPrefetch2');
  usePlayer.getState().togglePlay();
  expect(usePlayer.getState().status).toBe('loading');
  l2.fail(Object.assign(new Error('superseded'), { name: 'SupersededError' }));
  await p2;
  expect(usePlayer.getState().status).not.toBe('error');

  // 3. Moving to another song while prefetch fails must NOT overwrite the new song with error
  restoreLastPlayback({ track: track('cPrefetch3'), positionSec: 5, source, replace: true });
  const p3 = prefetchRestoredTrack();
  const l3 = await loading('cPrefetch3');
  usePlayer.getState().togglePlay();
  expect(usePlayer.getState().status).toBe('loading');
  // User starts playing another song before l3 fails
  usePlayer.getState().playTrack(track('otherSong3'), source);
  const otherLoad = await loading('otherSong3');
  otherLoad.answer();
  await settle();
  l3.fail(new Error('late prefetch failure'));
  await p3;
  expect(usePlayer.getState().nowPlaying?.videoId).toBe('otherSong3');
  expect(usePlayer.getState().status).not.toBe('error');
  expect(usePlayer.getState().error).toBeNull();
});

it('updates the playing entry source to the radio without reloading, and restores the old playlist source on stop, empty, or error', async () => {
  const prevLocale = getLocale();
  setLocale('ko');
  try {
    await playList('a', 'b', 'c');
    const before = usePlayer.getState();
    const initialEntryId = before.queue[0]!.entryId;
    const initialDeck = before.deck;
    const initialLoads = loads.length;
    expect(before.queue[0]!.source).toEqual(source);

    // 1. Start radio from the already-playing song -> Up Next source becomes the radio, same entryId & deck, no reload
    const pendingOk = usePlayer.getState().startRadio(track('a'));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    expect(usePlayer.getState().queue[0]!.entryId).toBe(initialEntryId);
    expect(usePlayer.getState().queue[0]!.source).toEqual({
      title: '“a” 라디오',
      type: 'radio',
      id: 'RDAMVMa',
    });
    expect(usePlayer.getState().deck).toBe(initialDeck);
    expect(loads.length).toBe(initialLoads);

    answerRadio('r1');
    await pendingOk;
    expect(queued()).toEqual(['a', 'r1']);
    expect(usePlayer.getState().queue[0]!.entryId).toBe(initialEntryId);
    expect(usePlayer.getState().queue[0]!.source).toEqual({
      title: '“a” 라디오',
      type: 'radio',
      id: 'RDAMVMa',
    });
    expect(usePlayer.getState().queue[1]!.source).toEqual({
      title: '“a” 라디오',
      type: 'radio',
      id: 'RDAMVMa',
    });
    expect(usePlayer.getState().deck).toBe(initialDeck);
    expect(loads.length).toBe(initialLoads);

    // 2. Leaving the radio via stopRadio (radioRestore) restores the old queue AND old playlist source
    usePlayer.getState().stopRadio();
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['a', 'b', 'c']);
    expect(usePlayer.getState().queue[0]!.entryId).toBe(initialEntryId);
    expect(usePlayer.getState().queue[0]!.source).toEqual(source);
    expect(usePlayer.getState().deck).toBe(initialDeck);
    expect(loads.length).toBe(initialLoads);

    // 3. Empty station reverts the queue AND old playlist source without reloading
    const pendingEmpty = usePlayer.getState().startRadio(track('a'));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    radio.answer!.resolve({ candidates: [], seedIsVideo: false });
    await expect(pendingEmpty).rejects.toThrow('no radio tracks');
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['a', 'b', 'c']);
    expect(usePlayer.getState().queue[0]!.entryId).toBe(initialEntryId);
    expect(usePlayer.getState().queue[0]!.source).toEqual(source);
    expect(usePlayer.getState().deck).toBe(initialDeck);
    expect(loads.length).toBe(initialLoads);

    // 4. Failed station reverts the queue AND old playlist source without reloading
    const pendingFail = usePlayer.getState().startRadio(track('a'));
    await vi.waitFor(() => expect(radio.answer).toBeTruthy());
    radio.answer!.reject(new Error('offline'));
    await expect(pendingFail).rejects.toThrow('offline');
    expect(usePlayer.getState().radioActive).toBe(false);
    expect(queued()).toEqual(['a', 'b', 'c']);
    expect(usePlayer.getState().queue[0]!.entryId).toBe(initialEntryId);
    expect(usePlayer.getState().queue[0]!.source).toEqual(source);
    expect(usePlayer.getState().deck).toBe(initialDeck);
    expect(loads.length).toBe(initialLoads);
  } finally {
    setLocale(prevLocale);
  }
});

describe('the playing song’s other source', () => {
  const loadedCopy = (videoId: string) => ({ videoId, title: videoId, author: '', durationSec: 100, thumbnails: [], client: 'Tidal', format: '', stream: {}, loudnessDb: null });
  const stream = { sourceName: 'Tidal', format: { codec: 'flac' } };
  /** Plays a, with b next, and leaves the loading of a's other source to the test. */
  async function playing() {
    const audio = await playList('a', 'b');
    const deck = engines.find((e) => e.audio === audio)!;
    const other = engines.find((e) => e.audio !== audio)!;
    const copy = deferred<object>();
    const loadAddonStream = vi.fn((..._args: unknown[]) => copy.promise);
    Object.assign(other, { loadAddonStream });
    Object.defineProperty(other.audio, 'currentTime', { value: 98, writable: true, configurable: true });
    return { audio, deck, other, loadAddonStream, arrive: () => copy.resolve(loadedCopy('a')) };
  }

  it('blends in without the “Mixing” of a change of song, and never on exclusive output', async () => {
    const { deck, other, loadAddonStream, arrive } = await playing();
    Object.defineProperty(deck.audio, 'paused', { value: false, configurable: true });
    const merge = deck.onMergeSource!('a', {}, stream);
    expect(loadAddonStream).toHaveBeenCalledWith('a', stream, {}, 98, false, false);
    expect(isCrossfading()).toBe(false);
    arrive();
    expect(await merge).toBe('merged');
    expect(isCrossfading()).toBe(false);
    expect(usePlayer.getState().mixing).toBeFalsy();
    expect(other.swapBlocked!('a')).toBe('busy');
    await vi.waitFor(() => expect(stopped).toContain(deck.audio), 4000);
    expect(other.swapBlocked!('a')).toBeNull();
  });

  it('gives way to a song picked while it loads, which plays', async () => {
    const { deck, arrive } = await playing();
    const merge = deck.onMergeSource!('a', {}, stream);
    usePlayer.getState().next();
    arrive();
    expect(await merge).toBe('cancelled');
    (await loading('b')).answer();
    await vi.waitFor(() => expect(usePlayer.getState().nowPlaying).toMatchObject({ videoId: 'b', streamInfo: expect.any(String) }));
  });

  it('does not take the place of a song that is picked but not loading yet', async () => {
    const { deck, loadAddonStream } = await playing();
    fetchAudioVersion.mockReset().mockReturnValue(new Promise(() => {}));
    usePlayer.setState({ preferMusicOnly: true });
    usePlayer.getState().next();
    expect(deck.swapBlocked!('a')).toBe('cancelled');
    expect(await deck.onMergeSource!('a', {}, stream)).toBe('cancelled');
    expect(loadAddonStream).not.toHaveBeenCalled();
  });

  it('gives way to a Listen Together party that starts while it loads', async () => {
    const { deck, arrive } = await playing();
    const merge = deck.onMergeSource!('a', {}, stream);
    setPartyHooks({ onIntent: () => {}, shouldDeferPlay: () => false, onLockedTransport: () => false, inParty: () => true });
    try {
      void partyPlayer.load([track('c')], ['user'], 0, 12, true);
      arrive();
      expect(await merge).toBe('cancelled');
      const load = await loading('c');
      expect(load.options).toMatchObject({ startSec: 12 });
      load.answer();
      await vi.waitFor(() => expect(usePlayer.getState().nowPlaying).toMatchObject({ videoId: 'c', streamInfo: expect.any(String) }));
      expect(deck.swapBlocked!('a')).not.toBeNull();
    } finally {
      setPartyHooks(null);
    }
  });

  it('is not loaded here once a phone plays', async () => {
    const { deck, loadAddonStream } = await playing();
    setRemoteHooks({ active: () => true } as never);
    expect(await deck.onMergeSource!('a', {}, stream)).toBe('cancelled');
    expect(loadAddonStream).not.toHaveBeenCalled();
  });

  it('lets the next song be prefetched again when it fails', async () => {
    const { deck, other } = await playing();
    Object.assign(other, { loadAddonStream: async () => Promise.reject(new Error('gone')) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await deck.onMergeSource!('a', {}, stream)).toBe('failed');
      await vi.advanceTimersByTimeAsync(PREFETCH_GRACE_MS + 1);
    } finally {
      vi.useRealTimers();
    }
    expect(loads.map((l) => l.videoId)).toEqual(['b']);
  });

  it('leaves the spare deck to the next song when it arrives after the listener ended the change', async () => {
    const { deck, other, arrive } = await playing();
    const merge = deck.onMergeSource!('a', {}, stream);
    usePlayer.getState().seek(10);
    await untilPrefetch();
    expect((await loading('b')).audio).toBe(other.audio);
    stopped.length = 0;
    arrive();
    expect(await merge).toBe('cancelled');
    expect(stopped).toEqual([]);
  });

  it('can take the deck from a crossfade that is loading, but not once the next song is in front', async () => {
    const { audio, deck, other } = await playing();
    nearEnd(audio);
    const next = await loading('b');
    expect(deck.swapBlocked!('a')).toBe('busy');
    stopped.length = 0;
    other.endBlend!();
    expect(deck.swapBlocked!('a')).toBe('busy');
    deck.endBlend!();
    expect(deck.swapBlocked!('a')).toBeNull();
    expect(stopped).toEqual([next.audio]);
  });

  it('can take the deck from AutoMix’s blend', async () => {
    const { deck } = await playing();
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    automix.dj.mixing = true;
    expect(deck.swapBlocked!('a')).toBe('deferred');
    deck.endBlend!();
    expect(automix.dj.mixing).toBe(false);
    expect(deck.swapBlocked!('a')).toBeNull();
  });

  it('is YouTube’s own again by the same blend', async () => {
    const { deck, other } = await playing();
    const revert = deck.onRevertSource!('a', null);
    const back = await loading('a');
    expect(back.audio).toBe(other.audio);
    expect(back.options).toMatchObject({ startSec: 98, autoplay: false, youtubeOnly: true });
    back.answer();
    expect(await revert).toBe('merged');
  });

  it('makes AutoMix wait with the next song, which it then preloads for Web Audio', async () => {
    const { deck, arrive } = await playing();
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    const merge = deck.onMergeSource!('a', {}, stream);
    expect(automix.host!.next()).toBeNull();
    arrive();
    await merge;
    expect(automix.host!.next()).toBeNull(); // still blending
    await vi.waitFor(() => expect(automix.host!.next()).toMatchObject({ videoId: 'b' }), 4000);
    void automix.host!.loadBack('b');
    expect((await loading('b')).options).toMatchObject({ prefetch: true, allowExclusive: false, preferAddonWaitMs: 10_000 });
  });
});

describe('Switch to audio', () => {
  const stream = { sourceName: 'Tidal', format: { codec: 'flac' } };
  /** Plays the video a, with b next; its song is a-song. */
  async function playVideo() {
    useVersionSwitch.setState({ switching: null, missing: [] });
    const audio = await playList('a', 'b');
    otherVersionOf.mockReset().mockResolvedValue({ track: track('a-song'), isVideo: false, map: null });
    const deck = engines.find((e) => e.audio === audio)!;
    const other = engines.find((e) => e.audio !== audio)!;
    Object.defineProperty(other.audio, 'currentTime', { value: 98, writable: true, configurable: true });
    return { deck, other };
  }
  /** The same, while its lossless source is being swapped in; [arrive] lets that finish. */
  async function playVideoMidSwap() {
    const { deck, other } = await playVideo();
    const copy = deferred<object>();
    Object.assign(other, { loadAddonStream: () => copy.promise });
    const merge = deck.onMergeSource!('a', {}, stream);
    return {
      merge,
      arrive: () => copy.resolve({ videoId: 'a', title: 'a', author: '', durationSec: 100, thumbnails: [], client: 'Tidal', format: '', stream: {}, loudnessDb: null }),
    };
  }
  const asked = () => loads.filter((l) => l.videoId === 'a-song').length;

  it('happens once the source swap under way has finished', async () => {
    const { merge, arrive } = await playVideoMidSwap();
    const converted = convertVersion();
    await settle();
    expect(asked()).toBe(0);
    arrive();
    expect(await merge).toBe('merged');
    await vi.waitFor(() => expect(asked()).toBe(1), 4000);
    (await loading('a-song')).answer();
    expect(await converted).toBe('converted');
    expect(playing()).toBe('a-song');
  });

  it('is called off when the song changes while it waits', async () => {
    await playVideoMidSwap();
    const converted = convertVersion();
    await settle();
    usePlayer.getState().next();
    expect(await converted).toBe('cancelled');
    expect(asked()).toBe(0);
  });

  it('says so when the other change takes longer than 10 seconds', async () => {
    await playVideoMidSwap();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let result: string | null = null;
      void convertVersion().then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(result).toBeNull();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(result).toBe('busy');
    } finally {
      vi.useRealTimers();
    }
    expect(asked()).toBe(0);
    expect(playing()).toBe('a');
  });

  it('never breaks into AutoMix’s blend', async () => {
    await playVideo();
    usePlayer.setState({ automix: true });
    await karaokeRoute();
    automix.dj.mixing = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const converted = convertVersion();
      await vi.advanceTimersByTimeAsync(10_500);
      expect(await converted).toBe('busy');
    } finally {
      vi.useRealTimers();
    }
    expect(automix.dj.mixing).toBe(true);
    expect(asked()).toBe(0);
  });

  it('runs once when pressed twice', async () => {
    const { arrive } = await playVideoMidSwap();
    const first = convertVersion();
    await settle();
    expect(await convertVersion()).toBe('busy');
    arrive();
    await vi.waitFor(() => expect(asked()).toBe(1), 4000);
    (await loading('a-song')).answer();
    expect(await first).toBe('converted');
    expect(otherVersionOf).toHaveBeenCalledTimes(1);
    expect(asked()).toBe(0);
  });

  it('is not even looked for while a phone plays', async () => {
    await playVideo();
    setRemoteHooks({ active: () => true } as never);
    expect(await convertVersion()).toBe('cancelled');
    expect(otherVersionOf).not.toHaveBeenCalled();
  });

  it('tells a video without a song from a switch that failed', async () => {
    await playVideo();
    otherVersionOf.mockResolvedValueOnce(null);
    expect(await convertVersion()).toBe('missing');
    otherVersionOf.mockRejectedValueOnce(new Error('offline'));
    expect(await convertVersion()).toBe('failed');
    const converted = convertVersion();
    (await loading('a-song')).fail();
    expect(await converted).toBe('failed');
    expect(playing()).toBe('a');
  });

  it('does not call it a failure when another song was picked while it loaded', async () => {
    await playVideo();
    const converted = convertVersion();
    const load = await loading('a-song');
    usePlayer.getState().next();
    load.fail();
    expect(await converted).toBe('cancelled');
  });
});

describe('a restored song', () => {
  /** The song from last time, loading on the front deck; [promote] is its look for a better source. */
  async function restored() {
    await playList('x');
    usePlayer.setState({ queue: [], index: -1, nowPlaying: null, status: 'idle' });
    clearUnplayablePrefetch();
    expect(restoreLastPlayback({ track: track('r'), positionSec: 30 })).toBe(true);
    void prefetchRestoredTrack();
    const load = await loading('r');
    const promote = vi.spyOn(engines.find((e) => e.audio === load.audio)!, 'promotePrefetched');
    return { load, promote };
  }

  it('looks for its better source when Play was pressed while it still loaded', async () => {
    const { load, promote } = await restored();
    usePlayer.getState().togglePlay();
    expect(promote).not.toHaveBeenCalled();
    load.answer();
    await vi.waitFor(() => expect(promote).toHaveBeenCalledTimes(1));
  });

  it('and when a phone or a party starts it, but not while it waits', async () => {
    const { load, promote } = await restored();
    load.answer();
    await settle();
    expect(promote).not.toHaveBeenCalled();
    Object.defineProperty(load.audio, 'paused', { value: true, configurable: true });
    partyPlayer.play();
    expect(promote).toHaveBeenCalledTimes(1);
  });
});
