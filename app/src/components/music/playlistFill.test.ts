// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWholePlaylist, PLAYLIST_PAGE_LIMIT, playlistCachedTracks, playlistQuery } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { noteMusicIdentity } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import { asEntry } from '@/playback/queue/timeline';
import { connectPlayer, setPartyHooks, setRemoteHooks, usePlayer } from '@/state/player';
import { deferred, type Deferred } from '@/testing/deferred';
import { playList, playTrack, resumePlaylistFill, shuffleList } from './play';

const fetchRadio = vi.hoisted(() => vi.fn());
vi.mock('@/data/music/api', async (original) => ({ ...(await original<typeof import('@/data/music/api')>()), fetchRadio }));

const track = (videoId: string): Track => ({
  videoId,
  title: videoId,
  artists: [],
  album: null,
  durationSec: null,
  explicit: null,
  thumbnail: null,
  index: null,
  plays: null,
});

type Next = () => Promise<{ data: Track[]; next: Next | null }>;

const songs = (id: string, page: number) => [track(`${id}-${page}a`), track(`${id}-${page}b`)];
const ids = (id: string, pages: number) => Array.from({ length: pages }, (_, p) => songs(id, p).map((t) => t.videoId)).flat();

/** Lets everything already due run: React Query hands its results on through zero-delay timers. */
async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A playlist of [pages] pages of two songs, the first already loaded; each later one waits to be answered. */
function seed(id: string, pages: number) {
  const calls: number[] = [];
  const held = new Map<number, Deferred<void>>();
  const next = (page: number): Next | null =>
    page >= pages
      ? null
      : async () => {
          calls.push(page);
          const gate = deferred<void>();
          held.set(page, gate);
          await gate.promise;
          return { data: songs(id, page), next: next(page + 1) };
        };
  queryClient.setQueryData(playlistQuery(id).queryKey, {
    pages: [{ header: null, tracks: songs(id, 0), next: next(1) }],
    pageParams: [null],
  });
  const settle = async (page: number, error?: Error) => {
    await vi.waitFor(() => expect(held.has(page)).toBe(true));
    const gate = held.get(page)!;
    held.delete(page);
    if (error) gate.reject(error);
    else gate.resolve();
    await flush();
  };
  return { calls, first: songs(id, 0), answer: (page: number) => settle(page), fail: (page: number) => settle(page, new Error('offline')) };
}

const context = (id: string) => ({ source: { title: id, type: 'playlist' as const, id } });
const queued = () => usePlayer.getState().queue.map((e) => e.track.videoId);

beforeEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  usePlayer.setState({ queue: [], index: -1, shuffle: false, nowPlaying: null, radioActive: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  setRemoteHooks(null);
  setPartyHooks(null);
});

describe('a long playlist', () => {
  it('feeds Play its later pages in order, one request at a time', async () => {
    const pl = seed('A', 4);
    playList(pl.first, 0, context('A'));
    await pl.answer(1);
    expect(queued()).toEqual(ids('A', 2));
    expect(pl.calls).toEqual([1, 2]);
    await pl.answer(2);
    await pl.answer(3);
    expect(queued()).toEqual(ids('A', 4));
    expect(usePlayer.getState().queue.map((e) => e.row)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(pl.calls).toEqual([1, 2, 3]);
  });

  it('shuffles every page in, and shuffle off puts them in the playlist’s order', async () => {
    const pl = seed('B', 4);
    shuffleList(pl.first, context('B'));
    for (const page of [1, 2, 3]) await pl.answer(page);
    expect([...queued()].sort()).toEqual(ids('B', 4));
    const playing = queued()[0];
    usePlayer.getState().toggleShuffle();
    expect(queued().slice(1)).toEqual(ids('B', 4).filter((id) => id !== playing));
  });

  it('leaves a sorted or filtered list as it was played', async () => {
    const pl = seed('C', 3);
    playList([...pl.first].reverse(), 0, context('C'));
    await flush();
    playList(pl.first.slice(0, 1), 0, context('C'));
    await flush();
    expect(pl.calls).toEqual([]);
  });

  it('adds no page to a phone’s queue, nor to the one that comes back from it', async () => {
    let onPhone = false;
    const playTracks = vi.fn(() => onPhone);
    setRemoteHooks({ active: () => onPhone, playTracks } as never);
    const pl = seed('P', 3);
    playList(pl.first, 0, context('P'));
    await flush(); // The second page is on its way.
    const { queue, index } = usePlayer.getState();
    onPhone = true;
    connectPlayer.handOver();
    await pl.answer(1);
    expect(usePlayer.getState().queue).toBe(queue);

    // Picked again, it is the phone's: nothing here asks for its next page.
    playList(playlistCachedTracks('P'), 0, context('P'));
    await flush();
    expect(playTracks).toHaveBeenCalledTimes(2);
    expect(pl.calls).toEqual([1]);

    onPhone = false;
    void connectPlayer.putBack(queue, index, 0, false);
    await flush();
    expect(queued()).toEqual(ids('P', 1));
    expect(pl.calls).toEqual([1]);
  });

  it('stops asking once something else plays', async () => {
    const pl = seed('D', 10);
    playList(pl.first, 0, context('D'));
    await vi.waitFor(() => expect(pl.calls).toEqual([1]));
    playTrack(track('other'));
    await pl.answer(1);
    expect(pl.calls).toEqual([1]);
    expect(queued()).toEqual(['other']);
  });

  it('has a ceiling, stops when unwanted, and gives up on a failed page', async () => {
    const long = seed('E', PLAYLIST_PAGE_LIMIT + 20);
    const loaded = loadWholePlaylist('E', () => true);
    for (let page = 1; page < PLAYLIST_PAGE_LIMIT; page++) await long.answer(page);
    await loaded;
    expect(long.calls).toHaveLength(PLAYLIST_PAGE_LIMIT - 1);

    const left = seed('F', 5);
    await loadWholePlaylist('F', () => false);
    expect(left.calls).toEqual([]);

    const failing = seed('G', 3);
    const given = loadWholePlaylist('G', () => true);
    await failing.fail(1);
    await given;
    expect(failing.calls).toEqual([1]);
    expect(playlistCachedTracks('G')).toHaveLength(2);
  }, 30_000);

  it('goes on from the failed page once it is retried', async () => {
    const pl = seed('H', 4);
    playList(pl.first, 0, context('H'));
    await pl.answer(1);
    await pl.fail(2);
    expect(queued()).toEqual(ids('H', 2));

    resumePlaylistFill('another list');
    await flush();
    expect(pl.calls).toEqual([1, 2]);

    resumePlaylistFill('H');
    await pl.answer(2);
    await pl.answer(3);
    expect(queued()).toEqual(ids('H', 4));
  });

  it('adds nothing more once the list itself has changed', async () => {
    const pl = seed('ED', 3);
    playList(pl.first, 0, context('ED'));
    await pl.fail(1);
    // Its first song was removed meanwhile, so every page has moved up by one.
    queryClient.setQueryData(playlistQuery('ED').queryKey, {
      pages: [{ header: null, tracks: [track('ED-0b'), track('ED-1a')], next: async () => ({ data: [track('ED-1b'), track('ED-2a')], next: null }) }],
      pageParams: [null],
    });
    resumePlaylistFill('ED');
    await flush();
    expect(playlistCachedTracks('ED')).toHaveLength(4);
    expect(queued()).toEqual(ids('ED', 1));
  });

  it('adds nothing of the next account’s list after an account change', async () => {
    noteMusicIdentity('account-a');
    const mine = seed('LM', 4);
    playList(mine.first, 0, context('LM'));
    await vi.waitFor(() => expect(mine.calls).toEqual([1]));

    noteMusicIdentity('account-b');
    // The same id, read again as the other account.
    const theirs = seed('LM', 6);
    await mine.answer(1);
    resumePlaylistFill('LM');
    await flush();
    expect(queued()).toEqual(ids('LM', 1));
    expect(theirs.calls).toEqual([]);

    // The new account's own playback isn't held up by the old load.
    playList(theirs.first, 0, context('LM'));
    await theirs.answer(1);
    expect(queued()).toEqual(ids('LM', 2));
  });

  it('ends when a radio starts, so stopping the radio leaves no gap', async () => {
    fetchRadio.mockReturnValue(new Promise(() => {}));
    const pl = seed('R', 5);
    playList(pl.first, 0, context('R'));
    await vi.waitFor(() => expect(pl.calls).toEqual([1]));
    void usePlayer.getState().startRadio(pl.first[0]!);
    await pl.answer(1);
    usePlayer.getState().stopRadio();
    await flush();
    expect(pl.calls).toEqual([1]);
    expect(queued()).toEqual(ids('R', 1));
  });

  it.each([
    ['of the playing song', 'L-0a', ['L-0a']],
    ['of another song', 'other', ['other']],
  ])('goes on after a radio %s that failed, with the page that came meanwhile', async (_, seedId, head) => {
    const station = deferred<never>();
    fetchRadio.mockReturnValue(station.promise);
    const pl = seed('L', 4);
    playList(pl.first, 0, context('L'));
    await vi.waitFor(() => expect(pl.calls).toEqual([1]));
    const radio = usePlayer.getState().startRadio(track(seedId)).catch(() => 'failed');
    await pl.answer(1);
    expect(queued()).toEqual(head);
    station.reject(new Error('offline'));
    expect(await radio).toBe('failed');
    expect(queued()).toEqual([...head, ...ids('L', 2).slice(1)]);
    await pl.answer(2);
    await pl.answer(3);
    expect(queued()).toEqual([...head, ...ids('L', 4).slice(1)]);
    expect(pl.calls).toEqual([1, 2, 3]);
  });

  describe('played from its last loaded song', () => {
    /** Song B of [A, B] plays, and a radio from a song outside the list fails; the next page came meanwhile or not. */
    const failRadio = async (id: string, meanwhile: boolean) => {
      const station = deferred<never>();
      fetchRadio.mockReturnValue(station.promise);
      const pl = seed(id, 4);
      playList(pl.first, 1, context(id));
      await vi.waitFor(() => expect(pl.calls).toEqual([1]));
      const radio = usePlayer.getState().startRadio(track('other')).catch(() => 'failed');
      if (meanwhile) await pl.answer(1);
      station.reject(new Error('offline'));
      expect(await radio).toBe('failed');
      return pl;
    };

    it.each([true, false])('goes on after a radio of another song that failed (next page in by then: %s)', async (meanwhile) => {
      const pl = await failRadio(`T${meanwhile}`, meanwhile);
      if (!meanwhile) await pl.answer(1);
      await pl.answer(2);
      await pl.answer(3);
      expect(queued()).toEqual(['other', ...ids(`T${meanwhile}`, 4).slice(2)]);
    });

    it('goes on after two such radios in a row', async () => {
      const pl = await failRadio('U', false);
      fetchRadio.mockRejectedValue(new Error('offline'));
      await expect(usePlayer.getState().startRadio(track('another'))).rejects.toThrow();
      await expect(usePlayer.getState().startRadio(track('another'))).rejects.toThrow();
      await pl.answer(1);
      expect(queued()).toEqual(['another', ...ids('U', 2).slice(2)]);
    });

    it('adds nothing once that song has given way to another, or the list had already ended', async () => {
      const pl = await failRadio('V', false);
      const { queue } = usePlayer.getState();
      const next = asEntry(track('auto'), 'autoplay', null);
      usePlayer.setState({ queue: [...queue, next], index: 1 });
      await pl.answer(1);
      expect(queued()).toEqual(['other', 'auto']);

      // AutoPlay was past the list when this radio was started.
      fetchRadio.mockRejectedValue(new Error('offline'));
      await expect(usePlayer.getState().startRadio(track('late'))).rejects.toThrow();
      await flush();
      expect(queued()).toEqual(['late']);
      expect(pl.calls).toEqual([1]);
    });

    it('adds nothing to what a party leaves behind', async () => {
      const station = deferred<never>();
      fetchRadio.mockReturnValue(station.promise);
      const pl = seed('W', 3);
      playList(pl.first, 1, context('W'));
      await vi.waitFor(() => expect(pl.calls).toEqual([1]));
      const radio = usePlayer.getState().startRadio(track('other')).catch(() => 'failed');
      setPartyHooks({ onIntent: () => {}, shouldDeferPlay: () => false, onLockedTransport: () => false, inParty: () => true });
      station.reject(new Error('offline'));
      expect(await radio).toBe('failed');
      setPartyHooks(null);
      await pl.answer(1);
      expect(queued()).toEqual(['other']);
    });
  });

  it('gets the last page too when it came while a radio that failed was loading', async () => {
    const station = deferred<never>();
    fetchRadio.mockReturnValue(station.promise);
    const pl = seed('M', 2);
    playList(pl.first, 0, context('M'));
    await vi.waitFor(() => expect(pl.calls).toEqual([1]));
    const radio = usePlayer.getState().startRadio(pl.first[0]!).catch(() => 'failed');
    await pl.answer(1);
    station.reject(new Error('offline'));
    expect(await radio).toBe('failed');
    expect(queued()).toEqual(ids('M', 2));
  });

  it('ends for good once the station is in', async () => {
    fetchRadio.mockResolvedValue({ candidates: [{ track: track('station'), isVideo: false }], seedIsVideo: false });
    const pl = seed('N', 4);
    playList(pl.first, 0, context('N'));
    await vi.waitFor(() => expect(pl.calls).toEqual([1]));
    await usePlayer.getState().startRadio(pl.first[0]!);
    await pl.answer(1);
    usePlayer.getState().stopRadio();
    await flush();
    expect(pl.calls).toEqual([1]);
    expect(queued()).toEqual(ids('N', 1));
  });

  it('never starts Shuffle on the row already playing under its Music Only id', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    usePlayer.setState({ nowPlaying: { videoId: 'audio-cut', aliasVideoIds: ['S-0a'] } as never });
    shuffleList(songs('S', 0), context('S'));
    expect(queued()[0]).toBe('S-0b');
  });
});

describe('a page joining the queue', () => {
  const { source } = context('Q');
  const row = (id: string, tier: 'context' | 'user' | 'autoplay' = 'context') => asEntry(track(id), tier, source, id);
  const append = (...names: string[]) => usePlayer.getState().appendContextTracks(names.map(track), source, 2);

  it('leaves the order the listener gave the queue, and replaces only the AutoPlay tail', () => {
    usePlayer.setState({ index: 0, queue: [row('now'), row('mine', 'user'), row('c1'), row('c2'), row('auto', 'autoplay')] });
    usePlayer.getState().move(1, 3);
    expect(append('c3')).toBe(true);
    expect(queued()).toEqual(['now', 'c1', 'c2', 'mine', 'c3']);
  });

  it.each([
    ['up its section', 2, ['now', 'c1', 'auto2', 'c2']],
    ['ahead of the list', 1, ['now', 'auto2', 'c1', 'c2']],
  ])('keeps an AutoPlay song moved %s, and none of the others', (_, to, expected) => {
    usePlayer.setState({ index: 0, queue: [row('now'), row('c1'), row('auto1', 'autoplay'), row('auto2', 'autoplay')] });
    usePlayer.getState().move(3, to);
    // Under its own heading there are only AutoPlay's own picks.
    const { queue } = usePlayer.getState();
    expect(queue.slice(queue.findIndex((e) => e.tier === 'autoplay')).map((e) => e.track.videoId)).toEqual(['auto1']);
    expect(append('c2')).toBe(true);
    expect(queued()).toEqual(expected);
  });

  it('brings a list song moved in among AutoPlay’s back to the list', () => {
    usePlayer.setState({ index: 0, queue: [row('now'), row('c1'), row('auto1', 'autoplay'), row('auto2', 'autoplay')] });
    usePlayer.getState().move(1, 2);
    expect(queued()).toEqual(['now', 'auto1', 'c1', 'auto2']);
    expect(append('c2')).toBe(true);
    expect(queued()).toEqual(['now', 'c1', 'c2']);
  });

  it('shuffled, mixes in only the new songs, behind a row that was moved', () => {
    const before = Array.from({ length: 20 }, (_, i) => `c${i}`);
    usePlayer.setState({ index: 0, shuffle: true, queue: [row('now'), ...before.map((id) => row(id))] });
    usePlayer.getState().move(15, 4);
    const arranged = queued();
    const fresh = Array.from({ length: 30 }, (_, i) => `n${i}`);
    expect(append(...fresh)).toBe(true);
    expect(queued().filter((id) => !fresh.includes(id))).toEqual(arranged);
    expect(queued().slice(0, 5)).toEqual(arranged.slice(0, 5));
    expect(queued()).toHaveLength(51);
    // Mixed in, not tacked on.
    expect(queued().slice(0, 21)).not.toEqual(arranged);
  });

  it('says so when it could not be added', () => {
    usePlayer.setState({ index: 0, queue: [row('now')], radioActive: true });
    expect(append('c1')).toBe(false);
    expect(queued()).toEqual(['now']);
  });
});
