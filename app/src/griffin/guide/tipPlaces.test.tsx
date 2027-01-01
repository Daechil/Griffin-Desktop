// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ signedIn: true }));
vi.mock('@/config', async (original) => {
  const { config } = await original<typeof import('@/config')>();
  return { config: { ...config, desktop: true } };
});
vi.mock('@/data/music/queries', async (original) => ({
  ...(await original<typeof import('@/data/music/queries')>()),
  useSignedIn: () => h.signedIn,
}));
vi.mock('@/griffin/lossless/BuiltInLosslessSection', () => ({ BuiltInLosslessSection: () => null }));
vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));

import { useConnect } from '@/connect/session';
import { useGriffinLossless } from '@/griffin/lossless/losslessStore';
import AddonsPage from '@/pages/AddonsPage';
import ConnectSettingsPage from '@/pages/ConnectSettingsPage';
import ListenTogetherPage from '@/pages/ListenTogetherPage';
import { GUIDE_KEY } from './firstRun';
import { resetGuideForTests } from './guideStore';
import { resetTipsForTests } from './tips';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.setItem(GUIDE_KEY, JSON.stringify({ state: 'done', closedTips: [], aiAsked: false, aiSkipped: false }));
  resetGuideForTests();
  resetTipsForTests();
  h.signedIn = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (page: ReactNode) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>{page}</MemoryRouter>
      </QueryClientProvider>,
    ),
  );
const tip = (id: string) => host.querySelector(`[data-tip=${id}]`)?.textContent;
const sources = (tidal: boolean, qobuz: boolean) =>
  useGriffinLossless.setState({
    snapshot: { pending: null, providers: { tidal: { enabled: tidal }, qobuz: { enabled: qobuz } } } as never,
  });

describe('where the tips are', () => {
  it('music sources, while neither Tidal nor Qobuz is on', async () => {
    sources(false, false);
    await show(<AddonsPage />);
    expect(tip('sources')).toContain('Tidal·Qobuz를 켜고 처음 한 번 확인해요');
    await act(async () => sources(false, true));
    expect(tip('sources')).toBeUndefined();
  });

  it('Listen Together, once signed in', async () => {
    await show(<ListenTogetherPage />);
    expect(tip('listen_together')).toContain('초대 링크를 보내면 친구가 바로 들어와요');
    h.signedIn = false;
    await show(<ListenTogetherPage />);
    await show(<ListenTogetherPage key="again" />);
    expect(tip('listen_together')).toBeUndefined();
  });

  it('phone connection, until a phone is paired', async () => {
    const snapshot = { enabled: true, name: 'PC', form: 'desktop', devices: [] as unknown[], pairing: null };
    useConnect.setState({ snapshot: snapshot as never });
    await show(<ConnectSettingsPage />);
    expect(tip('connect')).toContain('두 화면의 코드가 같으면 페어링을 눌러요');
    await act(async () =>
      useConnect.setState({
        snapshot: { ...snapshot, devices: [{ id: 'a', name: 'phone', paired: true, connected: true, addons: [] }] } as never,
      }),
    );
    expect(tip('connect')).toBeUndefined();
  });
});
