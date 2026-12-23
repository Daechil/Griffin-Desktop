// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { EMPTY_PLAYBACK, EMPTY_QUEUE } from './models';

let mockPlayheadSec = 0;
let mockAudioCurrentTime = 0;
let mockAudioSeeking = false;
const seekToMock = vi.fn();
const fetchRadioMock = vi.hoisted(() => vi.fn());
let remote = false;

const mockPlayerStore = create(() => ({
  queue: [
    {
      entryId: 'e1',
      tier: 'user' as const,
      source: { title: 'Listen Together', type: 'queue' as const },
      track: {
        videoId: 'vid-1',
        title: 'Track 1',
        artists: [{ id: null, name: 'Artist' }],
        album: null,
        durationSec: 200,
        explicit: false,
        thumbnail: null,
        index: null,
        plays: null,
      },
    },
  ],
  index: 0,
  status: 'playing' as const,
}));

vi.mock('@/data/music/api', () => ({
  fetchRadio: (...args: unknown[]) => fetchRadioMock(...args),
}));

vi.mock('@/state/player', () => ({
  usePlayer: mockPlayerStore,
  getAudio: () => ({
    currentTime: mockAudioCurrentTime,
    seeking: mockAudioSeeking,
    paused: false,
    duration: 200,
  }),
  isRemote: () => remote,
  getPlayhead: () => ({ sec: mockPlayheadSec, paused: false }),
  partyPlayer: {
    load: vi.fn(async () => {}),
    play: vi.fn(),
    pause: vi.fn(),
    seekTo: (...args: unknown[]) => seekToMock(...args),
    setUpcoming: vi.fn(),
  },
  setPartyHooks: vi.fn(),
  syncPartyMixing: vi.fn(),
}));

const partyPositionMsMock = vi.fn(() => 45_000);
const usePartyStore = create<{
  code: string | null;
  you: { memberId: string; userId: string; displayName: string; avatarUrl: string | null; isHost: boolean; connected: boolean; joinedAtMs: number; lastSeenMs: number } | null;
  members: { memberId: string; userId: string; displayName: string; avatarUrl: string | null; isHost: boolean; connected: boolean; joinedAtMs: number; lastSeenMs: number }[];
  maxMembers: number;
  hostOnlyControl: boolean;
  playback: typeof EMPTY_PLAYBACK;
  queue: typeof EMPTY_QUEUE;
  connection: 'live' | 'offline' | 'connecting';
  clockSynced: boolean;
  roundTripMs: number;
  error: string | null;
  activity: never[];
  awaitingStart: boolean;
}>(() => ({
  code: 'PARTY1',
  you: { memberId: 'm1', userId: 'u1', displayName: 'Me', avatarUrl: null, isHost: false, connected: true, joinedAtMs: 0, lastSeenMs: 0 },
  members: [],
  maxMembers: 5,
  hostOnlyControl: false,
  playback: { ...EMPTY_PLAYBACK },
  queue: { ...EMPTY_QUEUE },
  connection: 'live' as const,
  clockSynced: true,
  roundTripMs: 20,
  error: null,
  activity: [],
  awaitingStart: false,
}));

vi.mock('./listenTogether', () => ({
  useParty: usePartyStore,
  controlsLocked: () => false,
  msUntilStart: () => 0,
  party: {
    play: vi.fn(),
    pause: vi.fn(),
    seek: vi.fn(),
    setTrack: vi.fn(),
    setQueue: vi.fn(),
    queueMove: vi.fn(),
    queueAdd: vi.fn(),
  },
  partyPositionMs: () => partyPositionMsMock(),
}));

const { startPartySync } = await import('./partySync');

describe('partySync loop prevention', () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    seekToMock.mockReset();
    fetchRadioMock.mockReset();
    mockAudioCurrentTime = 0;
    mockAudioSeeking = false;
    mockPlayheadSec = 45;
    partyPositionMsMock.mockReturnValue(45_000);
    mockPlayerStore.setState({ status: 'playing' });
    usePartyStore.setState({
      code: 'PARTY1',
      clockSynced: true,
      playback: {
        ...EMPTY_PLAYBACK,
        seq: 1,
        anchorMs: 1_000,
        positionMs: 0,
        isPlaying: true,
        track: { videoId: 'vid-1', title: 'Track 1', artist: 'Artist', thumbnailUrl: null, durationMs: 200_000, fromAutoplay: false },
      },
      queue: {
        seq: 1,
        index: 0,
        items: [{ videoId: 'vid-1', title: 'Track 1', artist: 'Artist', thumbnailUrl: null, durationMs: 200_000, fromAutoplay: false }],
      },
    });
  });

  afterEach(() => {
    usePartyStore.setState({ code: null, playback: { ...EMPTY_PLAYBACK } });
    stop?.();
    stop = null;
    vi.useRealTimers();
  });

  it('uses getPlayhead() instead of stale audio.currentTime=0 so Exclusive mode does not loop-seek', async () => {
    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(seekToMock).not.toHaveBeenCalled();
  });

  it('does not trigger 120ms snap seeks on periodic state re-anchors along the same timeline', async () => {
    mockPlayheadSec = 44.75;
    partyPositionMsMock.mockReturnValue(45_000);
    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(700);
    seekToMock.mockClear();

    mockPlayheadSec = 54.75;
    partyPositionMsMock.mockReturnValue(55_000);
    usePartyStore.setState((s) => ({
      playback: { ...s.playback, seq: 2, positionMs: 10_000, anchorMs: 11_000 },
    }));

    await vi.advanceTimersByTimeAsync(3_000);
    expect(seekToMock).not.toHaveBeenCalled();
  });

  it('ignores drift strikes while audio.seeking is true and applies cooldown after a control seek', async () => {
    mockPlayheadSec = 30;
    partyPositionMsMock.mockReturnValue(45_000);
    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(700);
    expect(seekToMock).toHaveBeenCalledTimes(1);
    seekToMock.mockClear();

    mockAudioSeeking = true;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(seekToMock).not.toHaveBeenCalled();
  });

  it('waits while a phone plays, and catches up with the party after', async () => {
    const { partyPlayer } = await import('@/state/player');
    remote = true;
    vi.mocked(partyPlayer.load).mockReturnValue(new Promise(() => {}));
    usePartyStore.setState((s) => ({ playback: { ...s.playback, track: { ...s.playback.track!, videoId: 'vid-2' } } }));
    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(partyPlayer.load).not.toHaveBeenCalled();
    remote = false;
    vi.mocked(partyPlayer.load).mockImplementation(async () => void (remote = true));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(partyPlayer.load).toHaveBeenCalledTimes(1);
    remote = false;
  });

  it('N1: backs off failed party AutoPlay requests over 2 minutes and resets on song change, AutoPlay toggle, and success', async () => {
    const me = { memberId: 'm1', userId: 'u1', displayName: 'Me', avatarUrl: null, isHost: true, connected: true, joinedAtMs: 0, lastSeenMs: 0 };
    fetchRadioMock.mockRejectedValue(new Error('HTTP 403'));
    usePartyStore.setState({
      you: me,
      members: [me],
      playback: {
        ...usePartyStore.getState().playback,
        autoplayEnabled: true,
      },
    });

    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(700);
    expect(fetchRadioMock).toHaveBeenCalledTimes(1);

    // Within first 15s backoff: 700ms ticks must NOT retry.
    await vi.advanceTimersByTimeAsync(14_000);
    expect(fetchRadioMock).toHaveBeenCalledTimes(1);

    // After 15s: 2nd try -> fails -> 30s backoff (next at ~45.5s).
    await vi.advanceTimersByTimeAsync(1_400);
    expect(fetchRadioMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29_400);
    expect(fetchRadioMock).toHaveBeenCalledTimes(2);

    // After +30s: 3rd try -> fails -> 60s backoff (next at ~106s).
    await vi.advanceTimersByTimeAsync(1_400);
    expect(fetchRadioMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(58_800);
    expect(fetchRadioMock).toHaveBeenCalledTimes(3);

    // After +60s (2 minutes total): 4th try -> fails -> 120s backoff.
    await vi.advanceTimersByTimeAsync(2_100);
    expect(fetchRadioMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(12_200);
    expect(fetchRadioMock).toHaveBeenCalledTimes(4);

    // Song change resets backoff immediately.
    usePartyStore.setState((s) => ({
      playback: {
        ...s.playback,
        seq: s.playback.seq + 1,
        track: { ...s.playback.track!, videoId: 'vid-2', title: 'Track 2' },
      },
      queue: {
        seq: s.queue.seq + 1,
        index: 0,
        items: [{ videoId: 'vid-2', title: 'Track 2', artist: 'Artist', thumbnailUrl: null, durationMs: 200_000, fromAutoplay: false }],
      },
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchRadioMock).toHaveBeenCalledTimes(5);

    // AutoPlay toggled off -> on resets backoff immediately.
    usePartyStore.setState((s) => ({ playback: { ...s.playback, seq: s.playback.seq + 1, autoplayEnabled: false } }));
    await vi.advanceTimersByTimeAsync(0);
    fetchRadioMock.mockResolvedValueOnce({
      candidates: [
        {
          track: { videoId: 'r-ok', title: 'R OK', artists: [{ id: null, name: 'Artist' }], album: null, durationSec: 100, explicit: null, thumbnail: null, index: null, plays: null },
          isVideo: false,
        },
      ],
      seedIsVideo: false,
    });
    usePartyStore.setState((s) => ({ playback: { ...s.playback, seq: s.playback.seq + 1, autoplayEnabled: true } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchRadioMock).toHaveBeenCalledTimes(6);

    // Echo 'r-ok' back so landed=true resets failure count.
    usePartyStore.setState((s) => ({
      queue: {
        ...s.queue,
        seq: s.queue.seq + 1,
        items: [...s.queue.items, { videoId: 'r-ok', title: 'R OK', artist: 'Artist', thumbnailUrl: null, durationMs: 100_000, fromAutoplay: true }],
      },
    }));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('leaves the video a Music Only row was swapped from out of the party’s AutoPlay', async () => {
    const { party } = await import('./listenTogether');
    vi.mocked(party.queueAdd).mockClear();
    const me = { memberId: 'm1', userId: 'u1', displayName: 'Me', avatarUrl: null, isHost: true, connected: true, joinedAtMs: 0, lastSeenMs: 0 };
    const candidate = (videoId: string, title: string) => ({
      track: { videoId, title, artists: [{ id: null, name: 'Some Label' }], album: null, durationSec: 100, explicit: null, thumbnail: null, index: null, plays: null },
      isVideo: null,
    });
    fetchRadioMock.mockResolvedValue({ candidates: [candidate('swapped-video', 'Artist - Track 1 M/V'), candidate('r-new', 'New')], seedIsVideo: false });
    const { queue } = mockPlayerStore.getState();
    mockPlayerStore.setState({ queue: queue.map((e) => ({ ...e, aliasVideoIds: ['swapped-video'] })) });
    const item = (videoId: string, title: string) => ({ videoId, title, artist: 'Artist', thumbnailUrl: null, durationMs: 200_000, fromAutoplay: false });
    usePartyStore.setState((s) => ({
      you: me,
      members: [me],
      playback: { ...s.playback, autoplayEnabled: true, track: { ...s.playback.track!, videoId: 'vid-3', title: 'Track 3' } },
      queue: { seq: s.queue.seq + 1, index: 0, items: [item('vid-3', 'Track 3')] },
    }));

    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(700);
    mockPlayerStore.setState({ queue });
    expect(vi.mocked(party.queueAdd).mock.calls.map(([added]) => added.map((t) => t.videoId))).toEqual([['r-new']]);
    // Its echo, so the top-up is over.
    usePartyStore.setState((s) => ({ queue: { ...s.queue, seq: s.queue.seq + 1, items: [...s.queue.items, item('r-new', 'New')] } }));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('N1: backs off when party queueAdd is refused (landed=false) instead of looping every 700ms', async () => {
    const me = { memberId: 'm1', userId: 'u1', displayName: 'Me', avatarUrl: null, isHost: true, connected: true, joinedAtMs: 0, lastSeenMs: 0 };
    fetchRadioMock.mockResolvedValue({
      candidates: [
        {
          track: { videoId: 'r-refused', title: 'Refused', artists: [{ id: null, name: 'Artist' }], album: null, durationSec: 100, explicit: null, thumbnail: null, index: null, plays: null },
          isVideo: false,
        },
      ],
      seedIsVideo: false,
    });
    usePartyStore.setState({
      you: me,
      members: [me],
      playback: { ...usePartyStore.getState().playback, autoplayEnabled: true },
    });

    stop = startPartySync();
    await vi.advanceTimersByTimeAsync(700);
    expect(fetchRadioMock).toHaveBeenCalledTimes(1);

    // Echo times out after 5s (landed=false) -> must back off 15s, not retry every 700ms.
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(fetchRadioMock).toHaveBeenCalledTimes(1);

    // After the 15s backoff elapses, it retries once.
    await vi.advanceTimersByTimeAsync(2_100);
    expect(fetchRadioMock).toHaveBeenCalledTimes(2);
  });
});
