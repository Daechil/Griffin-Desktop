// @vitest-environment happy-dom
// GRIFFIN: upstream BitChord-PC 8fd9fb60 + 1c2c3246: AutoMix is its own switch below Crossfade, not one of its lengths.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));

const { usePlayer } = await import('@/state/player');
const { default: PlaybackSettingsPage } = await import('./PlaybackSettingsPage');

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  setLocale('ko');
  // The memory warning was already accepted for good.
  localStorage.setItem('bitchord:automix-memory-warning', 'dismissed');
  usePlayer.setState({ automix: false, crossfadeSec: 6 });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <PlaybackSettingsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePlayer.setState({ automix: false, crossfadeSec: 0 });
});

const row = (label: string) => [...host.querySelectorAll('label')].find((el) => el.textContent?.startsWith(label))!;
const control = (label: string) => row(label).querySelector<HTMLButtonElement | HTMLInputElement>('button, input, select')!;

it('keeps the crossfade length while AutoMix is on, greyed out, and uses it again after', async () => {
  expect(control('크로스페이드').disabled).toBe(false);
  expect(row('믹스 길이')).toBeUndefined();

  await act(async () => control('AutoMix').click());
  expect(usePlayer.getState()).toMatchObject({ automix: true, crossfadeSec: 6 });
  expect(control('크로스페이드').disabled).toBe(true);
  expect(row('크로스페이드').textContent).toContain('AutoMix를 켜 둔 동안에는 쓰지 않아요');
  expect(row('크로스페이드').textContent).toContain('6');
  expect(row('믹스 길이')).toBeDefined();

  await act(async () => control('AutoMix').click());
  expect(usePlayer.getState()).toMatchObject({ automix: false, crossfadeSec: 6 });
  expect(control('크로스페이드').disabled).toBe(false);
});

it('has the lyrics sync info as a switch of its own, off until it is turned on, and kept', async () => {
  const saved = () => JSON.parse(localStorage.getItem('bitchord:player')!) as Record<string, unknown>;
  expect((control('가사 싱크 정보 표시') as HTMLInputElement).checked).toBe(false);

  await act(async () => control('전문가용 통계 표시').click());
  expect(usePlayer.getState()).toMatchObject({ showNerdStats: true, showLyricsSyncStats: false });

  await act(async () => control('가사 싱크 정보 표시').click());
  expect(usePlayer.getState()).toMatchObject({ showNerdStats: true, showLyricsSyncStats: true });
  expect(saved()).toMatchObject({ showNerdStats: true, showLyricsSyncStats: true });

  await act(async () => control('전문가용 통계 표시').click());
  await act(async () => control('가사 싱크 정보 표시').click());
  expect(saved()).toMatchObject({ showNerdStats: false, showLyricsSyncStats: false });
});

it('leaves the lyrics sync info off for whoever had Stats for Nerds on before there was a switch for it', async () => {
  localStorage.setItem('bitchord:player', JSON.stringify({ showNerdStats: true }));
  vi.resetModules();
  const { usePlayer: fresh } = await import('@/state/player');
  expect(fresh.getState()).toMatchObject({ showNerdStats: true, showLyricsSyncStats: false });
});
