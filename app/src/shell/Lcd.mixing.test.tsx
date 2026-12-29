// @vitest-environment happy-dom
// GRIFFIN: the title beside the miniplayer's badge jumped as "Mixing" came and went.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mix = vi.hoisted(() => ({ beat: null as { phase: number | null } | null }));
vi.mock('@/state/player', async (original) => {
  const audio = Object.assign(new EventTarget(), { currentTime: 100, duration: 210, paused: false });
  return { ...(await original<typeof import('@/state/player')>()), getAudio: () => audio, getMixBeat: () => mix.beat };
});
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
const { usePlayer } = await import('@/state/player');
const { Lcd } = await import('./Lcd');

it('gives the badge or "Mixing" its room, never both, and none to a "Mixing" that has faded out', async () => {
  setLocale('ko');
  usePlayer.setState({
    status: 'playing',
    nowPlaying: {
      videoId: 'song',
      title: 'Song',
      artist: 'Artist',
      artworkUrl: null,
      durationSec: 210,
      streamInfo: 'FLAC',
      stream: { codec: 'FLAC', bitDepth: 16, sampleRateHz: 44100, bitrateKbps: 900, channels: 2, itag: null, client: 'Unified', mode: 'addon' },
    } as never,
  });
  // Every frame is drawn by hand, 20ms after the one before.
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => (frames.set(++id, callback), id));
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => frames.delete(handle));

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <Lcd />
      </MemoryRouter>,
    ),
  );
  const label = host.querySelector<HTMLElement>('[data-compact]')!;
  const badge = label.previousElementSibling as HTMLElement;
  expect(badge.querySelector('button')).not.toBeNull();

  /** What takes up room beside the title over the next 1.2s. */
  const room = () => {
    const seen: string[] = [];
    for (let i = 0; i < 60; i++) {
      now += 20;
      const due = [...frames.values()];
      frames.clear();
      due.forEach((draw) => draw(now));
      const mixing = label.hasAttribute('data-visible');
      expect(mixing).toBe(Number(label.style.opacity) > 0);
      const taken = [!badge.hasAttribute('data-hidden') && 'badge', mixing && 'mixing'].filter(Boolean).join('+');
      if (seen.at(-1) !== taken) seen.push(taken);
    }
    return seen;
  };

  mix.beat = { phase: null };
  expect(room()).toEqual(['badge', 'mixing']);
  mix.beat = null;
  expect(room()).toEqual(['mixing', 'badge']);

  await act(async () => root.unmount());
  host.remove();
});
