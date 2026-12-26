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

import { GriffinLyricsView } from '@/griffin/lyrics/GriffinLyricsView';
import { LyricsView } from '@/shell/LyricsPanel';
import { usePlayer } from '@/state/player';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let nowMs: number;
let frames: Map<number, FrameRequestCallback>;
let scrolledTo: string[];

beforeEach(() => {
  localStorage.clear();
  Object.assign(heard, { sec: 0, paused: false, delaySec: 0, remote: false, audio: document.createElement('audio') });
  useLyricsSettings.setState({ offsetMs: 0 });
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

/** One display frame, [advanceMs] after the last, with the song moving along at normal speed. */
function frame(advanceMs = 16) {
  nowMs += advanceMs;
  heard.sec += advanceMs / 1000;
  const due = [...frames.values()];
  frames.clear();
  act(() => due.forEach((cb) => cb(nowMs)));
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
