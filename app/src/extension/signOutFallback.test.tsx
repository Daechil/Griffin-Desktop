// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetectedExtension, SpotifyAuthState } from '@bitchord/shared/bridge';
import { queryClient } from '@/lib/queryClient';
import { AccountButton } from '@/shell/AccountButton';
import { extensionQueryKey } from './useExtension';
import { useSpotifyAction } from './useSpotifyAuth';
import { ytAuthQueryKey } from './useYtAuth';

function SpotifyActionHarness({ auth }: { auth: SpotifyAuthState }) {
  const action = useSpotifyAction(auth);
  if (!action) return null;
  return (
    <button data-kind={action.kind} disabled={action.pending} onClick={action.run}>
      {action.label}
    </button>
  );
}

describe('sign-out retry fallback to Sign In Again', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('switches Spotify Retry to Sign In Again on failed retry and disconnects before opening sign-in', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const ext = {
      info: { capabilities: ['spotify', 'youtube'] },
      bridge: {
        call: vi.fn(async (method: string, params: unknown) => {
          calls.push({ method, params });
          if (method === 'spotify.authState') {
            return {
              browserSignedIn: true,
              connected: true,
              signedIn: false,
              user: null,
              problem: 'expired',
            } satisfies SpotifyAuthState;
          }
          if (method === 'spotify.setConnected') {
            return {
              browserSignedIn: false,
              connected: Boolean((params as { connected?: boolean })?.connected),
              signedIn: false,
              user: null,
              problem: null,
            } satisfies SpotifyAuthState;
          }
          return {};
        }),
        subscribe: () => () => {},
      },
    } as unknown as DetectedExtension;
    queryClient.setQueryData(extensionQueryKey, ext);

    const brokenAuth: SpotifyAuthState = {
      browserSignedIn: true,
      connected: true,
      signedIn: false,
      user: null,
      problem: 'expired',
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SpotifyActionHarness auth={brokenAuth} />
        </QueryClientProvider>,
      );
    });

    const retryBtn = host.querySelector('button');
    expect(retryBtn?.getAttribute('data-kind')).toBe('retry');

    await act(async () => {
      retryBtn?.click();
    });

    await vi.waitFor(() => {
      expect(host.querySelector('button')?.getAttribute('data-kind')).toBe('signInAgain');
    });

    await act(async () => {
      host.querySelector('button')?.click();
    });

    await vi.waitFor(() => {
      expect(calls.map((c) => c.method)).toEqual([
        'spotify.authState',
        'spotify.setConnected',
        'spotify.setConnected',
        'spotify.signIn',
      ]);
    });
    expect(calls[1]?.params).toEqual({ connected: false });
    expect(calls[2]?.params).toEqual({ connected: true });
  });

  it('switches YouTube AccountButton Retry to a fresh Google sign-in link when retry still has no active account', async () => {
    const ext = {
      info: { capabilities: ['yt.auth'] },
      bridge: {
        call: vi.fn(async (method: string) => {
          if (method === 'yt.authState') {
            return {
              browserSignedIn: true,
              connected: true,
              signedIn: false,
              accounts: [],
              active: null,
              problem: 'Could not read account',
            };
          }
          return {};
        }),
        subscribe: () => () => {},
      },
    } as unknown as DetectedExtension;
    queryClient.setQueryData(extensionQueryKey, ext);
    queryClient.setQueryData(ytAuthQueryKey, {
      browserSignedIn: true,
      connected: true,
      signedIn: false,
      accounts: [],
      active: null,
      problem: 'Could not read account',
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AccountButton />
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector('button')).not.toBeNull();
    });
    const retryBtn = host.querySelector('button')!;

    await act(async () => {
      retryBtn.click();
    });

    await vi.waitFor(() => {
      const link = host.querySelector('a');
      expect(link?.getAttribute('href')).toContain('accounts.google.com');
    });
  });
});
