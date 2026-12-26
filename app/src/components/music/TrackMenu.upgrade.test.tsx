// @vitest-environment happy-dom
// GRIFFIN: a better copy found while AutoMix is blending waits for the blend, and was reported as not found.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { config } from '@/config';
import { setLocale } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls = vi.hoisted(() => ({ upgradeQuality: vi.fn(), toast: vi.fn() }));
vi.mock('@/state/player', async (original) => ({ ...(await original<typeof import('@/state/player')>()), upgradeQuality: calls.upgradeQuality }));
vi.mock('@/state/toast', async (original) => ({ ...(await original<typeof import('@/state/toast')>()), toast: calls.toast }));
// Nothing here is about the network, and a test has no business on it.
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
const { useAddons } = await import('@/addons/store');
const { usePlayer } = await import('@/state/player');
const { TrackMenu } = await import('./TrackMenu');

it.each([
  ['deferred', []],
  [false, ['더 좋은 음원을 찾지 못했어요']],
] as const)('answers "upgrade quality" truthfully (%s)', async (answer, said) => {
  setLocale('ko');
  (config as { desktop: boolean }).desktop = true;
  calls.toast.mockReset();
  calls.upgradeQuality.mockReset().mockResolvedValue(answer);
  useAddons.setState({ loaded: true, playFromAddons: true, sources: [{ id: 'addon', enabled: true }] as never });
  usePlayer.setState({ nowPlaying: { videoId: 'BzYnNdJhZQw', title: 'Song', artist: 'Artist', stream: { codec: 'Opus', mode: 'direct', client: 'VISIONOS' } } as never });
  const track = { videoId: 'BzYnNdJhZQw', title: 'Song', artists: [{ name: 'Artist', id: null }], album: { name: 'Album', id: null }, durationSec: 253, explicit: false, thumbnail: null, index: null, plays: null };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <TrackMenu track={track} variant="now-playing" />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await act(async () => host.querySelector('button')!.click());
  const row = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('음질 업그레이드'))!;
  await act(async () => row.click());
  expect(calls.upgradeQuality).toHaveBeenCalledTimes(1);
  expect(calls.toast.mock.calls.map(([text]) => text)).toEqual(['더 좋은 음원을 찾고 있어요…', ...said]);
  act(() => root.unmount());
  host.remove();
});
