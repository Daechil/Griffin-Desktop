import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_CHANNEL,
  BRIDGE_PROTOCOL,
  type BridgeMethod,
  type BridgeRequest,
  type ParamsOf,
} from '@bitchord/shared/bridge';

const ytAuthMocks = vi.hoisted(() => ({
  activeIdentity: vi.fn(),
  authState: vi.fn(),
  invalidateAccounts: vi.fn(),
  isSessionCookie: vi.fn((_cookie: unknown) => false),
  selectChannel: vi.fn(),
  setConnected: vi.fn(),
}));

vi.mock('../../../extension/lib/rules', () => ({
  installExtensionFetchRule: vi.fn(async () => {}),
}));

vi.mock('../../../extension/lib/ytAuth', async () => {
  const actual = await vi.importActual<typeof import('../../../extension/lib/ytAuth')>('../../../extension/lib/ytAuth');
  return {
    ...actual,
    activeIdentity: (...args: unknown[]) => ytAuthMocks.activeIdentity(...args),
    authState: (...args: unknown[]) => ytAuthMocks.authState(...args),
    invalidateAccounts: (...args: unknown[]) => ytAuthMocks.invalidateAccounts(...args),
    isSessionCookie: (cookie: unknown) => ytAuthMocks.isSessionCookie(cookie),
    selectChannel: (...args: unknown[]) => ytAuthMocks.selectChannel(...args),
    setConnected: (...args: unknown[]) => ytAuthMocks.setConnected(...args),
  };
});

import { createDispatcher } from '../../../extension/lib/dispatch';

function makeRequest<M extends BridgeMethod>(
  id: string,
  method: M,
  params: ParamsOf<M>,
): BridgeRequest<M> {
  return {
    channel: BRIDGE_CHANNEL,
    protocol: BRIDGE_PROTOCOL,
    direction: 'to-extension',
    id,
    method,
    params,
  };
}

describe('bridge dispatcher request-ID AbortController & sender ownership (P2-4)', () => {
  afterEach(() => {
    delete (globalThis as { browser?: unknown }).browser;
    ytAuthMocks.activeIdentity.mockReset();
    vi.restoreAllMocks();
  });

  it('aborts in-flight signed yt.fetch directly via controller.signal, verifies sender ownership, and cleans up map in finally', async () => {
    // Minimal browser global required by ytAuth.signingSecret() (cookies.get)
    (globalThis as { browser?: unknown }).browser = {
      cookies: {
        get: vi.fn(async () => ({ name: 'SAPISID', value: 'test_sapisid_secret', domain: '.youtube.com' })),
      },
      permissions: { contains: vi.fn(async () => true) },
      declarativeNetRequest: { updateSessionRules: vi.fn(async () => {}) },
    };
    ytAuthMocks.activeIdentity.mockResolvedValue({ authUser: '0', pageId: null });

    let capturedSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    });

    const dispatch = createDispatcher({
      version: '3.0.0-beta.1',
      browser: 'chromium',
      capabilities: ['yt', 'yt.auth', 'lyrics'],
      broadcast: () => {},
    });

    const inFlightPromise = dispatch(
      makeRequest('req-yt-1', 'yt.fetch', {
        url: 'https://music.youtube.com/youtubei/v1/search?alt=json',
        method: 'POST',
        body: '{}',
        auth: true,
      }),
      { senderKey: 'sender-owner' },
    );

    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    // Different sender MUST NOT be able to cancel owner's request!
    const wrongSenderCancel = await dispatch(
      makeRequest('cancel-wrong-1', 'bridge.cancel', { requestId: 'req-yt-1' }),
      { senderKey: 'sender-other' },
    );
    expect(wrongSenderCancel.ok).toBe(true);
    if (wrongSenderCancel.ok) expect(wrongSenderCancel.result).toEqual({ cancelled: false });
    expect(capturedSignal?.aborted).toBe(false);

    // Owning sender cancels -> signal passed to fetch() aborts immediately!
    const ownerCancel = await dispatch(
      makeRequest('cancel-owner-1', 'bridge.cancel', { requestId: 'req-yt-1' }),
      { senderKey: 'sender-owner' },
    );
    expect(ownerCancel.ok).toBe(true);
    if (ownerCancel.ok) expect(ownerCancel.result).toEqual({ cancelled: true });
    expect(capturedSignal?.aborted).toBe(true);

    const finalResp = await inFlightPromise;
    expect(finalResp.ok).toBe(false);
    if (!finalResp.ok) expect(finalResp.error.code).toBe('aborted');

    // After finally cleanup, repeating cancel returns cancelled: false (no leaked map entry).
    const repeatCancel = await dispatch(
      makeRequest('cancel-repeat-1', 'bridge.cancel', { requestId: 'req-yt-1' }),
      { senderKey: 'sender-owner' },
    );
    expect(repeatCancel.ok).toBe(true);
    if (repeatCancel.ok) expect(repeatCancel.result).toEqual({ cancelled: false });
  });

  it('aborts in-flight lyrics.fetch directly via controller.signal and cleans up map on normal completion', async () => {
    (globalThis as { browser?: unknown }).browser = {
      permissions: { contains: vi.fn(async () => true) },
      declarativeNetRequest: { updateSessionRules: vi.fn(async () => {}) },
    };

    let capturedSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    });

    const dispatch = createDispatcher({
      version: '3.0.0-beta.1',
      browser: 'chromium',
      capabilities: ['lyrics'],
      broadcast: () => {},
    });

    const lyricsPromise = dispatch(
      makeRequest('req-lyrics-1', 'lyrics.fetch', { url: 'https://lrclib.net/api/search?q=test' }),
      { senderKey: 'tab-1' },
    );

    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    const cancelResp = await dispatch(
      makeRequest('cancel-lyrics-1', 'bridge.cancel', { requestId: 'req-lyrics-1' }),
      { senderKey: 'tab-1' },
    );
    expect(cancelResp.ok).toBe(true);
    if (cancelResp.ok) expect(cancelResp.result).toEqual({ cancelled: true });
    expect(capturedSignal?.aborted).toBe(true);

    const abortedResp = await lyricsPromise;
    expect(abortedResp.ok).toBe(false);
    if (!abortedResp.ok) expect(abortedResp.error.code).toBe('aborted');

    // Normal completion also cleans up inFlight map entry in finally.
    fetchSpy.mockResolvedValueOnce(new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const okResp = await dispatch(
      makeRequest('req-lyrics-2', 'lyrics.fetch', { url: 'https://lrclib.net/api/search?q=ok' }),
      { senderKey: 'tab-1' },
    );
    expect(okResp.ok).toBe(true);
    const afterDone = await dispatch(
      makeRequest('cancel-after-done', 'bridge.cancel', { requestId: 'req-lyrics-2' }),
      { senderKey: 'tab-1' },
    );
    expect(afterDone.ok).toBe(true);
    if (afterDone.ok) expect(afterDone.result).toEqual({ cancelled: false });
  });
});
