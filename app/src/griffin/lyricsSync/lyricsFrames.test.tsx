// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { line, type LyricLine } from '@/lyrics/model';
import { useLyricsSettings } from '@/lyrics/settings';

/** What the player reports, set by each test. */
const { heard } = vi.hoisted(() => ({
  heard: { sec: 0, paused: false, delaySec: 0, remote: false, audio: null as HTMLAudioElement | null },
}));

vi.mock('@uimaxbai/am-lyrics/am-lyrics.js', () => ({}));
vi.mock('@/state/player', async (original) => ({
  ...(await original<typeof import('@/state/player')>()),
  getPlayhead: () => ({ sec: heard.sec, paused: heard.paused }),
  getAudioOutputDelaySec: () => (heard.remote ? 0 : heard.delaySec),
  getAudio: () => heard.audio,
  isRemote: () => heard.remote,
}));

import { Menu } from '@/components/Menu';
import { GriffinLyricsView } from '@/griffin/lyrics/GriffinLyricsView';
import { LyricsView } from '@/shell/LyricsPanel';
import { useConnect } from '@/connect/session';
import { usePlayer } from '@/state/player';
import { noteAudioSource, useAudioIdentity } from './audioIdentity';
import { DELTA_ALGO, takeIn } from './delta/deltaRunner';
import { lyricsIdOf } from './lyricsId';
import { clearManualOffset, setAutoSync, setManualOffset, updateDeltas, useSyncRecords } from './store';
import { SyncSheet } from './SyncSheet';
import { useAppliedOffset } from './useEffectiveOffset';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let nowMs: number;
let frames: Map<number, FrameRequestCallback>;
let scrolledTo: string[];

beforeEach(() => {
  localStorage.clear();
  const audio = document.createElement('audio');
  Object.defineProperty(audio, 'paused', { get: () => heard.paused });
  Object.assign(heard, { sec: 0, paused: false, delaySec: 0, remote: false, audio });
  useLyricsSettings.setState({ offsetMs: 0 });
  useSyncRecords.setState({ records: new Map() });
  useAudioIdentity.setState({ trackId: null, audioKey: null });
  usePlayer.setState({ nowPlaying: null, status: 'playing', mixing: false });
  nowMs = 1_000;
  frames = new Map();
  scrolledTo = [];
  let id = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (frames.set(++id, cb), id));
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => void frames.delete(handle));
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledTo.push((this as HTMLElement).dataset.lineIndex ?? 'gap');
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePlayer.setState({ status: 'idle', mixing: false });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * One display frame, [advanceMs] after the last, with the song moving along at normal speed.
 * [before] happens inside the frame, ahead of the lyrics' turn and with no React render between.
 */
function frame(advanceMs = 16, before?: () => void) {
  nowMs += advanceMs;
  heard.sec += advanceMs / 1000;
  const due = [...frames.values()];
  frames.clear();
  act(() => {
    before?.();
    due.forEach((cb) => cb(nowMs));
  });
}

const render = async (view: ReactNode) => {
  await act(async () => {
    root.render(<QueryClientProvider client={new QueryClient()}>{view}</QueryClientProvider>);
  });
};

const LINES: LyricLine[] = [
  line(10_000, 'one', { sungUntilMs: 12_000 }),
  line(15_000, 'two', { sungUntilMs: 16_000 }),
  line(16_200, 'three'),
];
const TTML = '<tt><body><div/></body></tt>';

const mainView = (trackId = 'song-a') => <LyricsView ttml={TTML} lines={LINES} full={false} trackId={trackId} />;
const griffinView = (trackId = 'song-a') => (
  <GriffinLyricsView lines={LINES} overlays={[]} trackId={trackId} full={false} isLightPanel={false} subLineSize={1} />
);
const drawnMs = () => (host.querySelector('am-lyrics') as unknown as { currentTime: number }).currentTime;
const activeLine = () => host.querySelector('[data-active]')?.getAttribute('data-line-index') ?? null;

describe('lyrics while songs mix', () => {
  it('holds the words back by the output delay during a blend, as it does outside one', async () => {
    usePlayer.setState({ mixing: true });
    heard.sec = 30;
    heard.delaySec = 0.4;
    await render(mainView());
    frame(0);
    expect(drawnMs()).toBe(29_600);
    for (let i = 0; i < 10; i++) frame();
    expect(drawnMs()).toBeGreaterThanOrEqual(29_755);
    expect(drawnMs()).toBeLessThanOrEqual(29_765);

    act(() => usePlayer.setState({ mixing: false }));
    heard.sec = 30;
    frame(0);
    expect(drawnMs()).toBe(29_600);
  });
});

describe('scrolling ahead in the translated lyrics', () => {
  it('starts moving up to 0.5 s before a line that follows a pause, and lights it only on time', async () => {
    heard.sec = 14.4;
    await render(griffinView());
    frame(0);
    expect(activeLine()).toBe('0');
    scrolledTo = [];

    frame(90); // 14.490
    expect(scrolledTo).toEqual([]);
    frame(20); // 14.510
    expect(scrolledTo).toEqual(['1']);
    expect(activeLine()).toBe('0');

    frame(480); // 14.990
    expect(activeLine()).toBe('0');
    frame(20); // 15.010
    expect(activeLine()).toBe('1');
    expect(scrolledTo).toEqual(['1']);
  });

  it('never starts later than 0.35 s before a line that follows on closely', async () => {
    heard.sec = 15.7;
    await render(griffinView());
    frame(0);
    scrolledTo = [];
    frame(140); // 15.840: the silence is only 0.2 s, but the move still needs 0.35 s
    expect(scrolledTo).toEqual([]);
    frame(20); // 15.860
    expect(scrolledTo).toEqual(['2']);
    expect(activeLine()).toBe('1');
  });
});

const here = { audioKey: null, lyricsId: null };

describe('a menu open over the translated lyrics', () => {
  const onClose = vi.fn();
  const view = () => host.querySelector('[data-griffin-lyrics-view]')!;
  const scrolls = (el: Element) => act(() => void el.dispatchEvent(new Event('scroll')));

  beforeEach(() => {
    onClose.mockClear();
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList); // it closes at once
    // As in a browser: moving to a line scrolls the list it is in.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolledTo.push((this as HTMLElement).dataset.lineIndex ?? 'gap');
      this.closest('[data-griffin-lyrics-view]')!.dispatchEvent(new Event('scroll'));
    };
  });

  const open = async () => {
    const anchor = document.createElement('button');
    host.append(anchor);
    await render(
      <>
        {griffinView()}
        <div data-testid="elsewhere" />
        <Menu anchor={anchor} label="menu" onClose={onClose}>
          <SyncSheet trackId="song-a" onBack={() => {}} />
        </Menu>
      </>,
    );
    frame(0);
    scrolledTo = [];
  };

  it('stays open when the song moves on to the next line', async () => {
    heard.sec = 14.4;
    await open();
    frame(120); // 14.520: sets off for the second line
    expect(scrolledTo).toEqual(['1']);
    scrolls(view()); // a smooth move goes on for some frames
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stays open when a new value moves the words of a held song', async () => {
    heard.sec = 14;
    heard.paused = true;
    await open();
    act(() => setManualOffset('song-a', -1_500, here));
    expect(scrolledTo).toEqual(['1']);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(['wheel', 'touchmove', 'keydown'])('still closes when the lyrics are scrolled by hand (%s)', async (by) => {
    heard.sec = 14.4;
    await open();
    frame(120);
    act(() => void view().dispatchEvent(new Event(by, { bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();
    scrolls(view());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('takes a scroll for the listener’s own once they hold the scroll bar', async () => {
    heard.sec = 14.4;
    await open();
    frame(120);
    expect(view().hasAttribute('data-auto-scroll')).toBe(true);
    // Pressing the bar is a pointer event on the list itself: no wheel, touch or key comes with it.
    act(() => void view().dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(view().hasAttribute('data-auto-scroll')).toBe(false);
  });

  it('still closes when something else is scrolled', async () => {
    heard.sec = 14.4;
    await open();
    frame(120);
    expect(onClose).not.toHaveBeenCalled();
    scrolls(host.querySelector('[data-testid="elsewhere"]')!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
const seekedTo = () => {
  const seek = vi.fn();
  usePlayer.setState({ seek });
  return seek;
};
/** Each view with a way to read the lyric time it draws; the translated one is read from its word fill. */
const WORDS: LyricLine[] = [
  line(0, 'long', { words: [{ startMs: 0, endMs: 100_000, text: 'long', syllables: [] }] }),
];
const filledMs = () => Number((host.querySelector('.griffin-word') as HTMLElement).style.getPropertyValue('--p')) * 100_000;
const VIEWS = [
  { name: 'default', view: (id = 'song-a') => <LyricsView ttml={TTML} lines={WORDS} full={false} trackId={id} />, drawn: drawnMs, slack: 0 },
  {
    name: 'translated',
    view: (id = 'song-a') => (
      <GriffinLyricsView lines={WORDS} overlays={[]} trackId={id} full={false} isLightPanel={false} subLineSize={1} />
    ),
    drawn: filledMs,
    slack: 60, // --p has three decimals
  },
];

describe.each(VIEWS)('the song value in the $name lyrics', ({ view, drawn, slack }) => {
  const expectDrawn = (ms: number) => expect(Math.abs(drawn() - ms)).toBeLessThanOrEqual(slack + 1);

  it('adds to the global value, stays with its song and is there on coming back', async () => {
    useLyricsSettings.setState({ offsetMs: 500 });
    act(() => setManualOffset('song-a', 1_000, here));
    heard.sec = 30;
    await render(view('song-a'));
    frame(0);
    expectDrawn(28_500);
    await render(view('song-b'));
    frame(0);
    expectDrawn(29_500);
    await render(view('song-a'));
    frame(0);
    expectDrawn(28_500);
  });

  it('follows a change on the very frame that reads it, backwards too', async () => {
    heard.sec = 30;
    await render(view());
    frame(0);
    // Under 3 s backwards: without the jump signal the clock would only slow down.
    frame(0, () => setManualOffset('song-a', 2_500, here));
    expectDrawn(27_500);
    frame(0, () => setManualOffset('song-a', -2_500, here));
    expectDrawn(32_500);
  });

  describe('and another sound of the song', () => {
    const TIDAL = 'addon:tidal:1';
    const onSound = (addon: { configId: string; name: string; trackId: string } | null) =>
      noteAudioSource({ videoId: 'song-a', addon, stream: { mode: addon ? 'addon' : 'direct' } }, 200);
    const onLossless = () => onSound({ configId: 'tidal', name: 'Tidal', trackId: '1' });
    const findDelta = (ms: number) => updateDeltas('song-a', (deltas) => takeIn(deltas, { toAudio: TIDAL, ms, confidence: 1, algo: DELTA_ALGO, at: 1 }));
    beforeEach(() => {
      onSound(null);
      setManualOffset('song-a', 0, { audioKey: 'yt:song-a', lyricsId: null });
      heard.sec = 30;
    });

    it('moves the words on the very frame the sound changes, under 3 s backwards too', async () => {
      findDelta(2_500);
      await render(view());
      frame(0);
      expectDrawn(30_000);
      frame(0, onLossless);
      expectDrawn(27_500);
      frame(0, () => onSound(null));
      expectDrawn(30_000);
    });

    it.each([1_500, -1_500])('sets off the moment a difference of %i ms is found out, and is there within the glide', async (ms) => {
      await render(view());
      frame(0, onLossless);
      expectDrawn(30_000);
      frame(16, () => findDelta(ms));
      for (let i = 0; i < 17; i++) frame(16);
      expectDrawn(heard.sec * 1000 - ms);
    });

    it('moves the words of a paused song at once', async () => {
      findDelta(1_500);
      heard.paused = true;
      await render(view());
      expectDrawn(30_000);
      act(onLossless);
      expectDrawn(28_500);
    });
  });

  it.each([1_000, -1_000])('settles on a %i ms change within the glide', async (ms) => {
    heard.sec = 30;
    await render(view());
    frame(0);
    frame(16, () => setManualOffset('song-a', ms, here));
    for (let i = 0; i < 17; i++) frame(16);
    expectDrawn(heard.sec * 1000 - ms);
  });

  it.each([null, 1_300])('is not moved by a measurement that is only written down (set by hand: %s)', async (byHand) => {
    if (byHand !== null) setManualOffset('song-a', byHand, { audioKey: null, lyricsId: null });
    heard.sec = 14;
    const run = async (measured: boolean) => {
      heard.sec = 14;
      await render(view());
      const at: unknown[] = [];
      for (let i = 0; i < 200; i++) {
        frame(16, () => {
          if (measured && i === 50) setAutoSync('song-a', { ms: 2_400, audioKey: 'yt:song-a', lyricsId: lyricsIdOf(LINES)!, algo: 1, kind: 'constant', state: 'recorded', confidence: 0.9, at: 1 });
        });
        at.push(drawn());
      }
      act(() => root.render(null));
      return at;
    };
    const without = await run(false);
    expect(new Set(without).size).toBeGreaterThan(1);
    expect(await run(true)).toEqual(without);
    expect(useSyncRecords.getState().records.get('song-a')?.auto?.state).toBe('recorded');
  });

  it('goes back when the value is cleared', async () => {
    act(() => setManualOffset('song-a', 2_500, here));
    heard.sec = 30;
    await render(view());
    frame(0);
    frame(0, () => clearManualOffset('song-a'));
    expectDrawn(30_000);
  });

  it('uses the global value alone while a phone plays', async () => {
    useLyricsSettings.setState({ offsetMs: 500 });
    act(() => setManualOffset('song-a', 2_500, here));
    heard.sec = 30;
    heard.remote = true;
    await render(view());
    frame(0);
    expectDrawn(29_500);
  });

  it('drops the song value when a paused song is handed to a phone, and takes it back after', async () => {
    const song = { title: 'T', artist: 'A', artworkUrl: null, durationSec: 180, streamInfo: null, stream: null };
    useLyricsSettings.setState({ offsetMs: 500 });
    usePlayer.setState({ nowPlaying: { videoId: 'song-a', ...song } });
    act(() => setManualOffset('song-a', 1_000, here));
    heard.sec = 30;
    heard.paused = true;
    await render(view());
    expectDrawn(28_500);
    // The status stays as it was; only the song's entry is replaced.
    for (const [remote, ms] of [[true, 29_500], [false, 28_500]] as const) {
      heard.remote = remote;
      act(() => {
        useConnect.setState({ remote: remote ? 'phone' : null });
        usePlayer.setState({ nowPlaying: { videoId: 'song-a', ...song } });
      });
      expectDrawn(ms);
    }
  });

  it('moves the words of a paused song at once', async () => {
    heard.sec = 30;
    heard.paused = true;
    await render(view());
    expectDrawn(30_000);
    act(() => setManualOffset('song-a', 1_000, here));
    expectDrawn(29_000);
    act(() => useLyricsSettings.getState().setOffsetMs(500));
    expectDrawn(28_500);
  });
});

describe.each(VIEWS)('a song restored paused, before it has an audio element, in the $name lyrics', ({ view, drawn, slack }) => {
  it('is drawn again as soon as a value changes', async () => {
    Object.assign(heard, { sec: 30, paused: true, audio: null });
    usePlayer.setState({ status: 'paused' });
    await render(view());
    expect(Math.abs(drawn() - 30_000)).toBeLessThanOrEqual(slack + 1);
    act(() => setManualOffset('song-a', 1_000, here));
    expect(Math.abs(drawn() - 29_000)).toBeLessThanOrEqual(slack + 1);
    act(() => useLyricsSettings.getState().setOffsetMs(500));
    expect(Math.abs(drawn() - 28_500)).toBeLessThanOrEqual(slack + 1);
    expect(frames.size).toBe(0);
  });
});

describe('a phone taking over or giving back, when nothing else changes', () => {
  const handOver = (remote: string | null) => {
    heard.remote = remote !== null;
    act(() => useConnect.setState({ remote }));
  };
  afterEach(() => useConnect.setState({ remote: null }));

  it.each(VIEWS)('moves the held words of the $name lyrics at once', async ({ view, drawn, slack }) => {
    act(() => setManualOffset('song-a', 1_000, here));
    Object.assign(heard, { sec: 30, paused: true });
    await render(view());
    for (const [remote, ms] of [[null, 29_000], ['phone', 30_000], [null, 29_000]] as const) {
      handOver(remote);
      expect(Math.abs(drawn() - ms)).toBeLessThanOrEqual(slack + 1);
    }
  });

  it('changes the value the sheet and the menu show', async () => {
    const Shown = () => <p>{useAppliedOffset('song-a').ms}</p>;
    act(() => setManualOffset('song-a', 1_000, here));
    await render(<Shown />);
    expect(host.textContent).toBe('1000');
    handOver('phone');
    expect(host.textContent).toBe('0');
    handOver(null);
    expect(host.textContent).toBe('1000');
  });
});

describe('both lyrics views together', () => {
  it('light the same line through a song value', async () => {
    act(() => setManualOffset('song-a', 1_000, here));
    for (const [sec, active] of [[15.9, '0'], [16.1, '1'], [17.3, '2']] as const) {
      heard.sec = sec;
      await render(<div key={sec}>{griffinView()}{mainView()}</div>);
      frame(0);
      expect(activeLine()).toBe(active);
      expect(String(LINES.findLastIndex((l) => l.timeMs <= drawnMs()))).toBe(active);
    }
  });

  it('seek so that the clicked line is the one that lights', async () => {
    const seek = seekedTo();
    act(() => setManualOffset('song-a', 1_300, here));
    useLyricsSettings.setState({ offsetMs: 200 });
    await render(mainView());
    act(() => void host.querySelector('am-lyrics')!.dispatchEvent(new CustomEvent('line-click', { detail: { timestamp: 15_000 } })));
    expect(seek).toHaveBeenLastCalledWith(16.5);

    await render(griffinView());
    act(() => (host.querySelector('[data-line-index="1"]') as HTMLElement).click());
    expect(seek).toHaveBeenCalledTimes(2);
    expect(seek).toHaveBeenLastCalledWith(16.5);
    heard.sec = 16.5;
    frame(0);
    expect(activeLine()).toBe('1');
  });
});
