import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLoopbackVerification, type InAppWindowOptions } from './loopbackVerifier';
import { sharedBrokerThrottle } from './zarzProtocol';

type Listener = (...args: unknown[]) => void;
interface FakeWindow {
  options: { webPreferences: Record<string, unknown> };
  loaded: string[];
  openHandler: ((details: { url: string }) => { action: string }) | null;
  isDestroyed(): boolean;
  /** The user closing the window. */
  close(): void;
  emitWeb(event: string, ...args: unknown[]): void;
}

const state = vi.hoisted(() => ({
  windows: [] as unknown[],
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
    private readonly listeners = new Map<string, Listener[]>();
    private readonly webListeners = new Map<string, Listener[]>();
    openHandler: unknown = null;
    readonly loaded: string[] = [];
    webContents = {
      setWindowOpenHandler: (handler: unknown) => {
        this.openHandler = handler;
      },
      on: (event: string, listener: Listener) => {
        this.webListeners.set(event, [...(this.webListeners.get(event) ?? []), listener]);
      },
    };
    constructor(readonly options: unknown) {
      state.windows.push(this);
    }
    on(event: string, listener: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }
    emitWeb(event: string, ...args: unknown[]) {
      for (const listener of this.webListeners.get(event) ?? []) listener(...args);
    }
    isDestroyed() {
      return this.destroyed;
    }
    close() {
      this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      state.closedCount++;
      for (const listener of this.listeners.get('closed') ?? []) listener();
    }
    loadURL(url: string) {
      this.loaded.push(url);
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

  describe('in-app verification window', () => {
    const CHALLENGE = 'https://api.zarz.moe/v2/challenge?id=demo';
    const CALLBACK = 'http://127.0.0.1:47291/session-grant/abc';
    const settle = () => new Promise((r) => setTimeout(r, 20));

    beforeEach(() => {
      state.windows.length = 0;
      state.closedCount = 0;
      state.loadUrlImpl.mockReset().mockResolvedValue(undefined);
    });

    function open(overrides: Partial<InAppWindowOptions> = {}) {
      const opts = { onGrant: vi.fn(), onClosed: vi.fn(), onError: vi.fn() };
      const handle = openIsolatedVerifyWindow(
        { label: 'Tidal', challengeUrl: CHALLENGE, callbackUrl: CALLBACK, attemptNonce: 'abc', ...opts, ...overrides },
        null,
      );
      return { ...opts, handle, win: state.windows.at(-1) as FakeWindow };
    }

    it('keeps the window sandboxed and isolated', () => {
      expect(open().win.options.webPreferences).toEqual({
        partition: 'persist:griffin-zarz',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      });
    });

    it.each(['will-navigate', 'will-redirect'])('closes itself and delivers the grant once on %s', async (eventName) => {
      const { win, onGrant, onClosed, onError } = open();
      const preventDefault = vi.fn();
      win.emitWeb(eventName, { preventDefault }, `${CALLBACK}?grant=gr_ok`);
      win.emitWeb(eventName, { preventDefault }, `${CALLBACK}?grant=gr_again`);
      await settle();

      expect(preventDefault).toHaveBeenCalled();
      expect(onGrant.mock.calls).toEqual([['gr_ok']]);
      expect(win.isDestroyed()).toBe(true);
      expect(onClosed).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    it('takes a grant from a denied popup and closes itself', async () => {
      const { win, onGrant } = open();
      expect(win.openHandler!({ url: 'https://evil.example/' })).toEqual({ action: 'deny' });
      expect(win.isDestroyed()).toBe(false);
      expect(win.openHandler!({ url: `${CALLBACK}?grant=gr_popup` })).toEqual({ action: 'deny' });
      await settle();
      expect(onGrant.mock.calls).toEqual([['gr_popup']]);
      expect(win.isDestroyed()).toBe(true);
    });

    it('blocks other sites and wrong-nonce callbacks without closing or granting', async () => {
      const { win, onGrant } = open();
      const isBlocked = (url: string) => {
        const preventDefault = vi.fn();
        win.emitWeb('will-navigate', { preventDefault }, url);
        return preventDefault.mock.calls.length > 0;
      };
      expect(isBlocked('https://evil.example/')).toBe(true);
      expect(isBlocked('http://api.zarz.moe/v2/challenge')).toBe(true);
      expect(isBlocked('file:///C:/Windows/win.ini')).toBe(true);
      expect(isBlocked('http://127.0.0.1:47291/session-grant/other?grant=gr_bad')).toBe(true);
      expect(isBlocked('https://api.zarz.moe/v2/challenge?id=2')).toBe(false);
      expect(isBlocked('https://challenges.cloudflare.com/turnstile')).toBe(false);
      await settle();
      expect(onGrant).not.toHaveBeenCalled();
      expect(win.isDestroyed()).toBe(false);
    });

    it('never loads a challenge URL outside the allowlist', async () => {
      const { win, onError } = open({ challengeUrl: 'https://evil.example/challenge' });
      await settle();
      expect(win.loaded).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(win.isDestroyed()).toBe(true);
    });

    it('reports onClosed only when the user closes it, not on close() from the app', async () => {
      const byUser = open();
      byUser.win.close();
      expect(byUser.onClosed).toHaveBeenCalledTimes(1);

      const byApp = open();
      byApp.handle.close();
      byApp.handle.close();
      await settle();
      expect(byApp.win.isDestroyed()).toBe(true);
      expect(byApp.onClosed).not.toHaveBeenCalled();
    });

    it('survives the shown page moving on mid-load, but not an aborted first load', async () => {
      const aborted = Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' });
      let rejectLoad!: (error: Error) => void;
      state.loadUrlImpl.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectLoad = reject)));
      const reloaded = open();
      reloaded.win.emitWeb('did-navigate');
      rejectLoad(aborted);
      await settle();
      expect(reloaded.onError).not.toHaveBeenCalled();
      expect(reloaded.win.isDestroyed()).toBe(false);

      state.loadUrlImpl.mockRejectedValueOnce(aborted);
      const blank = open();
      await settle();
      expect(blank.onError).toHaveBeenCalledTimes(1);
      expect(blank.win.isDestroyed()).toBe(true);
    });

    it('runs end to end with the loopback verifier: grant, exchange, window and server gone', async () => {
      let callbackUrl = '';
      const completeGrant = vi.fn(async () => {
        await settle();
        // Already closed while the session is still being exchanged.
        expect((state.windows[0] as FakeWindow).isDestroyed()).toBe(true);
      });
      const openBrowser = vi.fn(async () => {});
      const run = runLoopbackVerification({
        label: 'Tidal',
        preferredPort: 0,
        authMode: 'in-app',
        fetchChallenge: async (cb) => {
          callbackUrl = cb;
          return CHALLENGE;
        },
        completeGrant,
        openBrowser,
        openInAppWindow: (opts) => openIsolatedVerifyWindow(opts, null),
      });
      await vi.waitFor(() => expect(state.windows).toHaveLength(1));
      const win = state.windows[0] as FakeWindow;
      expect(win.loaded).toEqual([CHALLENGE]);
      win.emitWeb('will-navigate', { preventDefault: vi.fn() }, `${callbackUrl}?grant=gr_e2e`);

      await expect(run).resolves.toEqual({ silent: false });
      expect(completeGrant).toHaveBeenCalledWith('gr_e2e', undefined);
      expect(openBrowser).not.toHaveBeenCalled();
      await expect(fetch(callbackUrl)).rejects.toThrow();
    });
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
