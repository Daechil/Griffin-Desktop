// @vitest-environment happy-dom
// GRIFFIN: "Mixing" was drawn over the quality badge in the full-screen player.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
vi.mock('./LyricsPanel', () => ({ LyricsPanel: () => null, preloadLyricFont: () => {} }));
// Nothing here is about the network, and a test has no business on it.
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
const { usePlayer } = await import('@/state/player');
const { useUi } = await import('@/state/ui');
const { FullScreenPlayer } = await import('./FullScreenPlayer');
const { TIP_IDS } = await import('@/griffin/guide/firstRun');
const { useGuide } = await import('@/griffin/guide/guideStore');
const { resetTipsForTests } = await import('@/griffin/guide/tips');

async function openPlayer() {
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
  useUi.setState({ fullScreen: true, fullScreenPhase: 'open', fullScreenPanel: null });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <FullScreenPlayer />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const close = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { host, close };
}

it('says why the music stopped, and only while it is stopped for that', async () => {
  const { host, close } = await openPlayer();
  const message = '재생이 끊겨서 멈췄어요. 잠시 뒤 다시 재생하거나 다른 곡을 골라 주세요';
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => usePlayer.setState({ status: 'error', error: message }));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  await act(async () => usePlayer.setState({ status: 'loading' }));
  expect(host.textContent).not.toContain(message);
  expect(host.textContent).toContain('Artist');
  close();
});

it('shows the mixing label or the quality badge, never one over the other', async () => {
  const { host, close } = await openPlayer();
  // Looked up each time: the player draws its controls anew once it has opened.
  const label = () => [...host.querySelectorAll('span')].find((s) => s.textContent === '믹싱 중')!;
  const badge = () => label().previousElementSibling as HTMLElement;
  const frame = () => act(async () => void (await new Promise((r) => setTimeout(r, 40))));
  expect(badge().textContent).toContain('Lossless');
  expect(badge().style.opacity).toBe('');

  mix.beat = { phase: 0.25 };
  await act(async () => usePlayer.setState({ mixing: true }));
  // One is gone before the other starts to show, on every frame looked at.
  let together = false;
  const look = () => (together ||= Number(label().style.opacity) > 0 && Number(badge().style.opacity || 1) > 0);
  await vi.waitFor(async () => {
    await frame();
    look();
    expect(Number(label().style.opacity)).toBeGreaterThan(0.3);
  }, 3000);
  expect(Number(badge().style.opacity || 1)).toBeLessThan(0.05);

  mix.beat = null;
  await act(async () => usePlayer.setState({ mixing: false }));
  await vi.waitFor(async () => {
    await frame();
    look();
    expect(badge().style.opacity).toBe('');
  }, 3000);
  expect(together).toBe(false);
  expect(label().style.opacity).toBe('0');
  close();
});

// GRIFFIN: one-time tip
it('tells of its two keys the first time it opens', async () => {
  useGuide.setState({ phase: 'closed', closedTips: [] });
  resetTipsForTests();
  const { host, close } = await openPlayer();
  expect(host.querySelector('[data-tip=full_screen]')?.textContent).toContain('L 가사 · F 닫기');
  close();
  useGuide.setState({ closedTips: [...TIP_IDS] });
});
