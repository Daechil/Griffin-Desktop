import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  loadUrlImpl: vi.fn<() => Promise<void>>(),
  closedCount: 0,
}));

vi.mock('../../tray', () => ({
  settingsNow: () => ({ language: 'ko' }),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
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
  ipcMain: { handle: () => {} },
  net: { fetch: () => Promise.resolve(new Response()) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  shell: { openExternal: () => Promise.resolve() },
}));

const { extractGrantFromNavigation, openIsolatedVerifyWindow } = await import('./losslessIpc');

describe('losslessIpc hardening (P1-6, P2-2)', () => {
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
});
