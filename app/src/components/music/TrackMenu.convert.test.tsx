// @vitest-environment happy-dom
// GRIFFIN: "Convert to Audio" pressed while another change had the spare deck did nothing, and said nothing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls = vi.hoisted(() => ({ convertVersion: vi.fn(), toast: vi.fn() }));
vi.mock('@/state/player', async (original) => ({ ...(await original<typeof import('@/state/player')>()), convertVersion: calls.convertVersion }));
vi.mock('@/state/toast', async (original) => ({ ...(await original<typeof import('@/state/toast')>()), toast: calls.toast }));
vi.mock('@/playback/versionSwitch', async (original) => ({
  ...(await original<typeof import('@/playback/versionSwitch')>()),
  versionsOf: async () => ({ isVideo: true, self: null, official: null }),
}));
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
const { usePlayer } = await import('@/state/player');
const { TrackMenu } = await import('./TrackMenu');

it.each([
  ['busy', 'ko', '오디오로 전환', ['다른 전환이 아직 끝나지 않았어요. 잠시 뒤 다시 시도해 주세요']],
  ['failed', 'ko', '오디오로 전환', ['전환하지 못했어요. 잠시 뒤 다시 시도해 주세요']],
  ['busy', 'en', 'Convert to Audio', ['Another switch is still running. Try again shortly']],
  ['failed', 'en', 'Convert to Audio', ['Couldn’t switch. Try again shortly']],
  ['converted', 'ko', '오디오로 전환', []],
  ['missing', 'ko', '오디오로 전환', []],
  ['cancelled', 'ko', '오디오로 전환', []],
] as const)('answers a switch that came to "%s" (%s)', async (result, locale, label, said) => {
  setLocale(locale);
  calls.toast.mockReset();
  calls.convertVersion.mockReset().mockResolvedValue(result);
  usePlayer.setState({ nowPlaying: { videoId: 'BzYnNdJhZQw', title: 'Song', artist: 'Artist', stream: null } as never });
  const track = { videoId: 'BzYnNdJhZQw', title: 'Song', artists: [{ name: 'Artist', id: null }], album: null, durationSec: 253, explicit: false, thumbnail: null, index: null, plays: null };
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
  // The row waits for what YouTube says of the track.
  const row = await vi.waitFor(async () => {
    await act(async () => {});
    const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes(label));
    expect(found && !found.matches(':disabled, [aria-disabled="true"], [data-disabled]')).toBe(true);
    return found!;
  });
  await act(async () => row.click());
  expect(calls.convertVersion).toHaveBeenCalledTimes(1);
  expect(calls.toast.mock.calls.map(([text]) => text)).toEqual(said);
  act(() => root.unmount());
  host.remove();
  setLocale('ko');
});
