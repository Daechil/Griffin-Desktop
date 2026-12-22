// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent, YtAuthState } from '@bitchord/shared/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => {
  const bridgeCall = vi.fn();
  const listeners = new Set<(event: BridgeEvent) => void>();
  const extension = {
    info: { capabilities: ['yt', 'yt.auth'] },
    bridge: {
      call: (...args: unknown[]) => bridgeCall(...args),
      subscribe: (fn: (event: BridgeEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
  };
  return {
    bridgeCall,
    listeners,
    extension,
    fetchHome: vi.fn(),
  };
});

vi.mock('@/extension/useExtension', () => ({
  extensionQueryKey: ['extension'],
  useExtension: () => ({
    state: 'present',
    extension: mocks.extension,
  }),
}));

vi.mock('@/data/music/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/data/music/api')>();
  return {
    ...actual,
    fetchHome: () => mocks.fetchHome(),
    fetchLibrary: vi.fn().mockResolvedValue({ data: { title: '최근 재생', shelves: [], grid: [], tracks: [] }, next: null }),
  };
});

vi.mock('@/components/music/ShelfView', () => ({
  Shelves: ({ shelves }: { shelves: { title: string }[] }) => shelves.map((s) => <h2 key={s.title}>{s.title}</h2>),
  TrackShelf: ({ title }: { title: string }) => <h2 data-testid="recent">{title}</h2>,
}));
vi.mock('@/components/PrefetchLink', () => ({ PrefetchLink: () => null }));

import { queryClient } from '@/lib/queryClient';
import { noteMusicIdentity } from '@/extension/useYtAuth';
import HomePage from '@/pages/HomePage';

const SIGNED_OUT: YtAuthState = {
  browserSignedIn: false,
  connected: true,
  signedIn: false,
  accounts: [],
  active: null,
  problem: null,
};

const SIGNED_IN: YtAuthState = {
  browserSignedIn: true,
  connected: true,
  signedIn: true,
  accounts: [],
  active: { id: '0:own', name: 'Tester', handle: null, avatarUrl: null, brand: false, authUser: '0' },
  problem: null,
};

const SIGN_IN = '로그인하면 피드를 볼 수 있어요';
const FAILED = '피드를 표시하지 못했어요';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  queryClient.clear();
  queryClient.setQueryData(['extension'], mocks.extension);
  mocks.bridgeCall.mockReset();
  mocks.fetchHome.mockReset();
  mocks.listeners.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  vi.useRealTimers();
});

async function flush(times = 4) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('useYtAuth + EmptyFeed integration (P2-2)', () => {
  it('never flashes the signed-in error state between sign-in and feed reset', async () => {
    mocks.bridgeCall.mockResolvedValue(SIGNED_OUT);
    let resolveSignedInHome: ((value: { data: { title: string }[]; next: null }) => void) | null = null;
    let calls = 0;
    mocks.fetchHome.mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        noteMusicIdentity('anonymous');
        return Promise.resolve({ data: [], next: null });
      }
      noteMusicIdentity('0:own');
      return new Promise((resolve) => {
        resolveSignedInHome = resolve;
      });
    });

    const seenTexts: string[] = [];
    const observer = new MutationObserver(() => {
      seenTexts.push(host.textContent ?? '');
    });
    observer.observe(host, { childList: true, subtree: true, characterData: true });

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HomePage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(host.textContent).toContain(SIGN_IN);

    seenTexts.length = 0;

    // Emit yt.authState transition to signed in — synchronous update must NOT flash FAILED before resetQueries runs.
    act(() => {
      for (const listener of [...mocks.listeners]) {
        listener({ event: 'yt.authState', data: SIGNED_IN });
      }
    });
    seenTexts.push(host.textContent ?? '');
    await flush();
    seenTexts.push(host.textContent ?? '');

    expect(seenTexts.some((txt) => txt.includes(FAILED))).toBe(false);
    expect(host.textContent).not.toContain(SIGN_IN);

    // Finish the signed-in home fetch
    await act(async () => {
      resolveSignedInHome?.({ data: [{ title: 'Quick picks' }], next: null });
      await Promise.resolve();
    });
    await flush();
    expect(host.textContent).toContain('Quick picks');
    observer.disconnect();
  });

  it('shows the retry notice and never sign-in when yt.authState fails to read', async () => {
    vi.useFakeTimers();
    mocks.bridgeCall.mockRejectedValue(new Error('auth timeout'));
    mocks.fetchHome.mockResolvedValue({ data: [], next: null });

    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <HomePage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    // Advance past useYtAuth retry: 1 backoff delay and flush TanStack Query's macrotask scheduler.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(host.textContent).toContain(FAILED);
    expect(host.textContent).not.toContain(SIGN_IN);
    expect(host.querySelector('a[href^="https://accounts.google.com/"]')).toBeNull();
  });
});
