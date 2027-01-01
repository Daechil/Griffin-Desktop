// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueEntry } from '@/playback/queue/timeline';
import { setRemoteHooks, usePlayer } from '@/state/player';
import { useToast } from '@/state/toast';
import { UpNext } from './UpNext';
import { TIP_IDS } from '@/griffin/guide/firstRun';
import { useGuide } from '@/griffin/guide/guideStore';
import { resetTipsForTests } from '@/griffin/guide/tips';

/** UpNext reads desktop settings through react-query (the Bit-Perfect bypass). */
function withQuery(node: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeEntries(count: number): QueueEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    entryId: `entry-${i}`,
    tier: 'context',
    source: { title: 'Test Playlist', type: 'playlist', id: 'pl-1' },
    track: {
      videoId: `vid-${i}`,
      title: `Track ${i}`,
      artists: [{ name: 'Artist', id: null }],
      album: null,
      thumbnail: null,
      durationSec: 180,
      explicit: false,
      index: null,
      plays: null,
    },
  }));
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  usePlayer.setState({ queue: makeEntries(20), index: 0 });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePlayer.setState({ queue: [], index: -1 });
  vi.restoreAllMocks();
});

describe('UpNext fullscreen pill scrollbar', () => {
  it('hides the native scrollbar in fullscreen and shows the vertical pill only when pointer moves near the scroll edge', () => {
    act(() => root.render(withQuery(<UpNext />)));

    const scroller = host.querySelector<HTMLDivElement>('[data-fs-queue-scroll]');
    const track = host.querySelector<HTMLDivElement>('[data-fs-scrollbar-track]');
    const thumb = host.querySelector<HTMLDivElement>('[data-fs-scrollbar-thumb]');
    expect(scroller).not.toBeNull();
    expect(track).not.toBeNull();
    expect(thumb).not.toBeNull();

    // Native scrollbar is hidden on fullscreen; only the custom pill thumb is used.
    expect(scroller!.className).toContain('[scrollbar-width:none]');
    expect(scroller!.className).not.toContain('[scrollbar-width:thin]');
    expect(thumb!.className).toContain('rounded-pill');

    // Simulate scrollable overflow and track height.
    Object.defineProperty(scroller!, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scroller!, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(track!, 'clientHeight', { configurable: true, value: 360 });
    Object.defineProperty(thumb!, 'offsetHeight', { configurable: true, value: 144 });

    const wrapper = scroller!.parentElement!;
    vi.spyOn(wrapper, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 400,
      width: 400,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(track!, 'getBoundingClientRect').mockReturnValue({
      left: 384,
      top: 4,
      right: 398,
      bottom: 364,
      width: 14,
      height: 360,
      x: 384,
      y: 4,
      toJSON: () => ({}),
    });

    // Trigger scroll sync so overflow becomes active.
    act(() => {
      scroller!.dispatchEvent(new Event('scroll'));
    });

    // Hidden initially before pointer moves near the right edge.
    expect(track!.getAttribute('data-visible')).toBeNull();
    expect(track!.className).toContain('opacity-0');

    // Pointer in the middle of the list stays hidden.
    act(() => {
      wrapper.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 200, clientY: 150, pointerType: 'mouse' }));
    });
    expect(track!.getAttribute('data-visible')).toBeNull();

    // Pointer near the right edge reveals the pill thumb.
    act(() => {
      wrapper.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 380, clientY: 150, pointerType: 'mouse' }));
    });
    expect(track!.getAttribute('data-visible')).toBe('true');
    expect(track!.className).toContain('opacity-100');
    expect(thumb!.style.height).toBe('144px');

    // Dragging the thumb scrolls the list and keeps the pill visible even away from the edge.
    act(() => {
      thumb!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientY: 100 }));
    });
    expect(track!.getAttribute('data-dragging')).toBe('true');
    act(() => {
      wrapper.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 100, clientY: 150, pointerType: 'mouse' }));
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientY: 208 }));
    });
    // dy = 108, maxThumbTop = 360 - 144 = 216 -> 50% of maxScroll (600) = 300
    expect(scroller!.scrollTop).toBe(300);

    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    });
    expect(track!.getAttribute('data-dragging')).toBeNull();
    expect(track!.getAttribute('data-visible')).toBeNull();
  });

  it('moves a row up to play next, unless the queue can’t be changed', async () => {
    const playNextOf = async (at: number) => {
      const row = [...host.querySelectorAll('li')].find((li) => li.textContent?.includes(`Track ${at}`))!;
      await act(async () => row.querySelector<HTMLElement>('[aria-haspopup="menu"]')!.click());
      await act(async () => document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')[1]!.click());
    };
    const order = () => usePlayer.getState().queue.map((e) => e.track.videoId);
    usePlayer.setState({ queue: makeEntries(5), autoplay: false });
    await act(async () => root.render(withQuery(<UpNext />)));
    await playNextOf(3);
    expect(order()).toEqual(['vid-0', 'vid-3', 'vid-1', 'vid-2', 'vid-4']);

    const shown: string[] = [];
    const off = useToast.subscribe((s) => void (s.current && shown.push(s.current.message)));
    setRemoteHooks({ active: () => true } as never);
    const before = usePlayer.getState().queue;
    await playNextOf(4);
    setRemoteHooks({ active: () => false } as never);
    off();
    expect(usePlayer.getState().queue).toBe(before);
    expect(shown).toEqual(['휴대폰에서 재생하는 동안에는 다음 곡 목록을 바꿀 수 없어요']);
  });

  it('moves the dragged song, not its old position, when a page arrives mid-drag', () => {
    act(() => root.render(withQuery(<UpNext sidePanel />)));
    const rowOf = (n: number) => [...host.querySelectorAll('li')].find((li) => li.textContent?.includes(`Track ${n}Artist`))!;
    const drag = (type: string, n: number) =>
      act(() => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        rowOf(n).dispatchEvent(Object.assign(event, { dataTransfer: {} }));
      });
    drag('dragstart', 5);
    act(() => {
      const [first, ...rest] = usePlayer.getState().queue;
      usePlayer.setState({ queue: [first!, { ...first!, entryId: 'late' }, ...rest] });
    });
    drag('drop', 2);
    const order = usePlayer.getState().queue.map((e) => e.entryId);
    expect(order.slice(0, 5)).toEqual(['entry-0', 'late', 'entry-1', 'entry-5', 'entry-2']);
  });

  it('keeps the side panel scrollbar behavior untouched', () => {
    act(() => root.render(withQuery(<UpNext sidePanel />)));
    expect(host.querySelector('[data-fs-scrollbar-track]')).toBeNull();
  });

  it('shows nothing rather than 0:00 when a queued local track has unknown or zero duration, and shows length once known', () => {
    const entries = makeEntries(3);
    entries[1]!.track.durationSec = null;
    entries[2]!.track.durationSec = 0;
    usePlayer.setState({ queue: entries, index: 0 });

    act(() => root.render(withQuery(<UpNext sidePanel />)));
    expect(host.textContent).not.toContain('0:00');

    const updated = entries.map((e, i) => (i === 1 ? { ...e, track: { ...e.track, durationSec: 32 } } : e));
    act(() => {
      usePlayer.setState({ queue: updated });
    });
    expect(host.textContent).toContain('0:32');
    expect(host.textContent).not.toContain('0:00');
  });
});

// GRIFFIN: one-time tip
describe('the tip on the order of the queue', () => {
  const tip = () => host.querySelector('[data-tip=up_next]')?.textContent;
  beforeEach(() => {
    useGuide.setState({ phase: 'closed', closedTips: [] });
    resetTipsForTests();
  });
  afterEach(() => useGuide.setState({ closedTips: [...TIP_IDS] }));

  it('shows with two songs to come, and speaks of similar songs only with AutoPlay on', () => {
    usePlayer.setState({ autoplay: false, repeat: 'off' });
    act(() => root.render(withQuery(<UpNext />)));
    expect(tip()).toContain('곡을 끌어서 옮겨요');
    expect(tip()).not.toContain('비슷한 곡');
    act(() => usePlayer.setState({ autoplay: true }));
    expect(tip()).toContain('목록이 끝나면 비슷한 곡이 이어져요');
    act(() => usePlayer.setState({ queue: makeEntries(2) }));
    expect(tip()).toBeUndefined();
  });
});
