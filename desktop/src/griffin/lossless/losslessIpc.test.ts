import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedBrokerThrottle } from './zarzProtocol';

const state = vi.hoisted(() => ({
  loadUrlImpl: vi.fn<() => Promise<void>>(),
  closedCount: 0,
  userDataDir: '',
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  netFetchImpl: vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(() =>
    Promise.resolve(new Response('{}', { status: 200 })),
  ),
}));

vi.mock('../../tray', () => ({
  settingsNow: () => ({ language: 'ko' }),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userDataDir,
    on: () => {},
    whenReady: () => Promise.resolve(),
  },
  powerMonitor: { on: () => {} },
  BrowserWindow: class {
    private destroyed = false;
    webContents = {
      setWindowOpenHandler: () => {},
      on: () => {},
    };
    on() {}
    isDestroyed() {
      return this.destroyed;
    }
    close() {
      if (!this.destroyed) {
        this.destroyed = true;
        state.closedCount++;
      }
    }
    loadURL() {
      return state.loadUrlImpl();
    }
  },
  clipboard: { writeText: () => {} },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      state.ipcHandlers.set(channel, handler);
    },
  },
  net: { fetch: (input: string, init?: RequestInit) => state.netFetchImpl(input, init) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  shell: { openExternal: () => Promise.resolve() },
}));

const {
  disposeLossless,
  extractGrantFromNavigation,
  notifyLosslessWindowFocus,
  openIsolatedVerifyWindow,
  serveLossless,
} = await import('./losslessIpc');

describe('losslessIpc hardening (P1-6, P2-2)', () => {
  afterEach(() => {
    disposeLossless();
    state.ipcHandlers.clear();
    state.netFetchImpl.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
    sharedBrokerThrottle.reset(true);
  });

  it('enforces exact callback origin/pathname and attempt nonce on custom scheme callbacks (P2-2)', () => {
    const callbackUrl = 'http://127.0.0.1:47291/session-grant/nonce123';
    expect(
      extractGrantFromNavigation('http://127.0.0.1:47291/session-grant/nonce123?grant=gr_ok', callbackUrl, 'nonce123'),
    ).toBe('gr_ok');
    // Prefix-spoofed paths or mismatched ports must be rejected
    expect(
      extractGrantFromNavigation('http://127.0.0.1:47291/session-grant/nonce123.evil?grant=gr_bad', callbackUrl, 'nonce123'),
    ).toBeNull();
    expect(
      extractGrantFromNavigation('http://127.0.0.1:47291/session-grant/nonce123/extra?grant=gr_bad', callbackUrl, 'nonce123'),
    ).toBeNull();
    expect(
      extractGrantFromNavigation('http://127.0.0.1:9999/session-grant/nonce123?grant=gr_bad', callbackUrl, 'nonce123'),
    ).toBeNull();

    // B4: custom scheme (mornye://) callbacks are rejected by desktop verifier; only verified HTTP loopback is accepted
    expect(
      extractGrantFromNavigation('mornye://session-grant?state=nonce123&grant=gr_custom_ok', callbackUrl, 'nonce123'),
    ).toBeNull();
    expect(
      extractGrantFromNavigation('mornye://session-grant?state=other&grant=gr_wrong', callbackUrl, 'nonce123'),
    ).toBeNull();
    expect(
      extractGrantFromNavigation('mornye://session-grant?grant=gr_missing_state', callbackUrl, 'nonce123'),
    ).toBeNull();
  });

  it('catches isolated verify window loadURL rejection, calls onError, closes window, and emits no unhandled rejection (P1-6)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      state.closedCount = 0;
      state.loadUrlImpl.mockRejectedValueOnce(new Error('ERR_NAME_NOT_RESOLVED'));
      const onError = vi.fn();

      openIsolatedVerifyWindow(
        {
          label: 'Tidal',
          challengeUrl: 'https://api.zarz.moe/v2/challenge?id=demo',
          callbackUrl: 'http://127.0.0.1:47291/session-grant/abc',
          attemptNonce: 'abc',
          onGrant: vi.fn(),
          onClosed: vi.fn(),
          onError,
        },
        null,
      );

      await new Promise((r) => setTimeout(r, 20));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      expect((onError.mock.calls[0]?.[0] as Error).message).toBe('VERIFY_WINDOW_LOAD_FAILED');
      expect(state.closedCount).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('separates broker UA from catalogue UA, wires notifyLosslessWindowFocus, and forwards foreground:false on IPC search', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'griffin-lossless-ipc-'));
    state.userDataDir = dir;
    try {
      // Seed an enabled + verified Qobuz session on disk using LosslessConfigStore
      const { LosslessConfigStore } = await import('./losslessStore');
      const seededStore = new LosslessConfigStore({
        filePath: join(dir, 'griffin-lossless.json'),
        crypto: {
          isEncryptionAvailable: () => true,
          encryptString: (s) => Buffer.from(s, 'utf8'),
          decryptString: (b) => b.toString('utf8'),
        },
      });
      seededStore.setProviderEnabled('qobuz', true);
      seededStore.write(
        'zarz_session_qobuz-web',
        JSON.stringify({
          install_id: 'inst_ipc',
          session_id: 'sess_ipc',
          session_secret: 'sec_ipc',
          expires_at: '2099-01-01T00:00:00.000Z',
        }),
      );

      const seenRequests: Array<{ url: string; ua: string }> = [];
      state.netFetchImpl.mockImplementation(async (url, init) => {
        seenRequests.push({
          url,
          ua: ((init?.headers as Record<string, string> | undefined)?.['User-Agent']) ?? '',
        });
        if (url.endsWith('/session/refresh')) {
          return new Response(
            JSON.stringify({
              session_id: 'sess_ipc',
              session_secret: 'sec_ipc',
              expires_at: '2099-01-01T00:00:00.000Z',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/v2/qbz/track/search')) {
          return new Response(JSON.stringify({ tracks: { items: [] } }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      });

      const fromPage = vi.fn(() => true);
      serveLossless(() => null, fromPage);
      await new Promise((r) => setTimeout(r, 20));

      // Startup renewEarly called broker with Mornye/qobuz-web@1.2.21
      expect(seenRequests.some((r) => r.url.endsWith('/session/refresh') && r.ua === 'Mornye/qobuz-web@1.2.21')).toBe(
        true,
      );

      // Focus hook respects 1-hour throttle -> zero extra /session/refresh calls
      const refreshCountAfterStart = seenRequests.filter((r) => r.url.endsWith('/session/refresh')).length;
      notifyLosslessWindowFocus();
      await new Promise((r) => setTimeout(r, 20));
      expect(seenRequests.filter((r) => r.url.endsWith('/session/refresh')).length).toBe(refreshCountAfterStart);

      // With active tail of a long broker cooldown, background search (foreground: false) Fails-Fast with HTTP_429
      sharedBrokerThrottle.recordRateLimit(30_000, Date.now() - 25_000);
      const searchHandler = state.ipcHandlers.get('griffin-lossless:search');
      expect(searchHandler).toBeDefined();
      await expect(searchHandler!({ sender: {} }, 'qobuz', 'hello', 5, { foreground: false })).rejects.toThrow(
        'HTTP_429',
      );
      expect(fromPage).toHaveBeenCalled();

      // Untrusted sender is still blocked by fromPage()
      fromPage.mockReturnValueOnce(false);
      expect(await searchHandler!({ sender: {} }, 'qobuz', 'hello', 5, { foreground: false })).toEqual([]);

      // GRIFFIN: All 5 Muzo IPC handlers MUST enforce fromPage(event)
      const muzoStatusHandler = state.ipcHandlers.get('griffin-lossless:muzo-key-status')!;
      const muzoSetHandler = state.ipcHandlers.get('griffin-lossless:muzo-set-key')!;
      const muzoDeleteHandler = state.ipcHandlers.get('griffin-lossless:muzo-delete-key')!;
      const muzoTestHandler = state.ipcHandlers.get('griffin-lossless:muzo-test-key')!;
      const muzoResolveHandler = state.ipcHandlers.get('griffin-lossless:muzo-resolve-stream')!;
      expect(muzoStatusHandler).toBeDefined();
      expect(muzoSetHandler).toBeDefined();
      expect(muzoDeleteHandler).toBeDefined();
      expect(muzoTestHandler).toBeDefined();
      expect(muzoResolveHandler).toBeDefined();

      fromPage.mockReturnValue(false);
      expect(await muzoStatusHandler({ sender: {} }, 'muzo-1')).toBeNull();
      expect(await muzoSetHandler({ sender: {} }, 'muzo-1', 'mz_secret_123456')).toMatchObject({
        ok: false,
        error: 'unauthorized',
      });
      expect(await muzoDeleteHandler({ sender: {} }, 'muzo-1')).toBe(false);
      expect(await muzoTestHandler({ sender: {} }, 'muzo-1')).toBeNull();
      expect(await muzoResolveHandler({ sender: {} }, 'muzo-1', 'vid123')).toBeNull();

      // Trusted sender saves key and gets renderer-safe status (never raw key)
      fromPage.mockReturnValue(true);
      const setRes = (await muzoSetHandler({ sender: {} }, 'muzo-1', 'mz_ipc_secret_9876')) as {
        ok: boolean;
        status: { hasKey: boolean; maskedHint: string | null };
      };
      expect(setRes.ok).toBe(true);
      expect(setRes.status.hasKey).toBe(true);
      expect(setRes.status.maskedHint).toBe('••••9876');
      expect(JSON.stringify(setRes)).not.toContain('mz_ipc_secret_9876');

      const statusRes = await muzoStatusHandler({ sender: {} }, 'muzo-1');
      expect(JSON.stringify(statusRes)).not.toContain('mz_ipc_secret_9876');
      expect(await muzoDeleteHandler({ sender: {} }, 'muzo-1')).toBe(true);
    } finally {
      disposeLossless();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
