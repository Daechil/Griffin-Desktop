import { app, BrowserWindow, clipboard, ipcMain, net, safeStorage, shell } from 'electron';
import { join } from 'node:path';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { defaultGriffinUserAgent, sanitizeUserAgent } from '@bitchord/shared/griffin/addonUserAgent';
import { desktopT } from '../../i18n';
import { settingsNow } from '../../tray';
import {
  VerificationWindowLoadError,
  isAllowedVerifyUrl,
  runLoopbackVerification,
  type InAppWindowHandle,
  type InAppWindowOptions,
} from './loopbackVerifier';
import { LosslessManager } from './losslessManager';
import { QOBUZ_APP_VERSION, QobuzProvider, TIDAL_APP_VERSION, TidalProvider } from './losslessProviders';
import { LosslessConfigStore, type LosslessAuthMode, type LosslessProviderId } from './losslessStore';
import { MuzoClient } from './muzoClient';
import { ZARZ_DEFAULT_USER_AGENT } from './zarzProtocol';
import { ZarzSession } from './zarzSession';

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

const ZARZ_PARTITION = 'persist:griffin-zarz';

let manager: LosslessManager | null = null;
let muzoClient: MuzoClient | null = null;
let unsubBroadcast: Array<() => void> = [];

function isProviderId(value: unknown): value is LosslessProviderId {
  return value === 'tidal' || value === 'qobuz';
}

function isAuthMode(value: unknown): value is LosslessAuthMode {
  return value === 'external' || value === 'in-app';
}

function parseForegroundOption(opts: unknown): boolean {
  if (!opts || typeof opts !== 'object') return true;
  return (opts as { foreground?: unknown }).foreground !== false;
}

/**
 * Extracts a `gr_*` grant strictly from the verified HTTP loopback callback URL bound to this
 * attempt (`http://127.0.0.1:<port>/session-grant/<attemptNonce>?grant=gr_...`) (B4).
 * Custom scheme (`mornye://`) callbacks are rejected because the desktop verifier only issues
 * verified HTTP loopback `cb` URLs and the remote broker does not echo a custom `state` param.
 */
export function extractGrantFromNavigation(url: string, callbackUrl: string, attemptNonce: string): string | null {
  if (!attemptNonce || !/^[A-Za-z0-9_-]+$/.test(attemptNonce)) return null;
  try {
    const parsed = new URL(url);
    const expected = new URL(callbackUrl);
    if (expected.protocol !== 'http:' || expected.hostname !== '127.0.0.1') return null;
    if (expected.pathname !== `/session-grant/${attemptNonce}`) return null;
    if (parsed.origin === expected.origin && parsed.pathname === expected.pathname) {
      const grant = parsed.searchParams.get('grant')?.trim() ?? '';
      if (grant.startsWith('gr_')) return grant;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Opens an isolated manual BrowserWindow for Cloudflare Turnstile (the default), or when the
 * OS default browser fails to launch in external mode. It closes itself on grant, load failure
 * and `close()`; `onClosed` fires only when something else (the user) closes it.
 * Never injects scripts, auto-clicks, or modifies headers/cookies.
 */
export function openIsolatedVerifyWindow(
  opts: InAppWindowOptions,
  parent: BrowserWindow | null,
): InAppWindowHandle {
  const win = new BrowserWindow({
    width: 520,
    height: 760,
    title: desktopT(settingsNow().language, 'lossless.verifyWindowTitle', {
      label: opts.label,
      appName: GRIFFIN_BRAND.appName,
    }),
    autoHideMenuBar: true,
    ...(parent && !parent.isDestroyed() ? { parent } : {}),
    webPreferences: {
      partition: ZARZ_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  let settled = false;
  let pageShown = false;
  // `destroy()`, not `close()`: a page's `beforeunload` handler can veto `close()` and orphan the window.
  // Deferred, because this also runs inside the window's own navigation events.
  const closeWindow = () => {
    settled = true;
    setImmediate(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  };
  const deliverGrant = (grant: string) => {
    if (settled) return;
    closeWindow();
    opts.onGrant(grant);
  };

  const failLoad = () => {
    if (settled) return;
    closeWindow();
    opts.onError?.(new VerificationWindowLoadError());
  };

  const checkNavigation = (event: Electron.Event, url: string) => {
    const grant = extractGrantFromNavigation(url, opts.callbackUrl, opts.attemptNonce);
    if (grant) {
      event.preventDefault();
      deliverGrant(grant);
      return;
    }
    if (!isAllowedVerifyUrl(url)) {
      event.preventDefault();
    }
  };

  win.webContents.setWindowOpenHandler(({ url }) => {
    const grant = extractGrantFromNavigation(url, opts.callbackUrl, opts.attemptNonce);
    if (grant) deliverGrant(grant);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', checkNavigation);
  win.webContents.on('will-redirect', checkNavigation);
  win.webContents.on('did-navigate', () => {
    pageShown = true;
  });
  win.on('closed', () => {
    if (settled) return;
    settled = true;
    opts.onClosed();
  });

  if (isAllowedVerifyUrl(opts.challengeUrl)) {
    void win.loadURL(opts.challengeUrl).catch((error: unknown) => {
      // `loadURL` also rejects when the shown page itself moves on (e.g. Cloudflare reloading it): not a failure.
      if (pageShown && (error as { code?: unknown } | null)?.code === 'ERR_ABORTED') return;
      failLoad();
    });
  } else {
    failLoad();
  }

  return { close: closeWindow };
}

/** Registers `griffin-lossless:*` IPC handlers and starts the built-in Tidal/Qobuz manager. */
export function serveLossless(getWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  if (manager) return;

  const store = new LosslessConfigStore({
    filePath: join(app.getPath('userData'), 'griffin-lossless.json'),
    crypto: safeStorage,
  });

  const electronFetch = (input: string, init: RequestInit) => net.fetch(input, init);
  // Catalogue APIs (`tidal.com`, `qobuz.com`) send `Mornye/5.5.1` (or env override);
  // `ZarzSession` broker calls to `api.zarz.moe` send `Mornye/${appVersion}` by default.
  const catalogueUserAgent = () => sanitizeUserAgent(process.env.GRIFFIN_LOSSLESS_UA) ?? ZARZ_DEFAULT_USER_AGENT;
  const muzoUserAgent = () =>
    defaultGriffinUserAgent(typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0', process.platform);

  muzoClient = new MuzoClient({
    store,
    fetchImpl: electronFetch,
    userAgent: muzoUserAgent,
  });

  const tidalSession = new ZarzSession({
    appVersion: TIDAL_APP_VERSION,
    storage: store,
    fetchImpl: electronFetch,
    canPersist: () => store.providerConfig('tidal').enabled,
  });
  const qobuzSession = new ZarzSession({
    appVersion: QOBUZ_APP_VERSION,
    storage: store,
    fetchImpl: electronFetch,
    canPersist: () => store.providerConfig('qobuz').enabled,
  });

  const tidal = new TidalProvider({ session: tidalSession, userAgent: catalogueUserAgent, fetchImpl: electronFetch });
  const qobuz = new QobuzProvider({ session: qobuzSession, userAgent: catalogueUserAgent, fetchImpl: electronFetch });

  manager = new LosslessManager({
    store,
    tidal,
    qobuz,
    verifyRunner: ({ provider, authMode, signal, onRelayReady, onInAppWindow, onStage }) =>
      runLoopbackVerification({
        label: provider.label,
        authMode,
        locale: settingsNow().language,
        signal,
        fetchChallenge: (cb, sig) => provider.session.verificationUrl(cb, sig),
        completeGrant: (grant, sig) => provider.session.completeGrant(grant, sig),
        openBrowser: (url) => shell.openExternal(url),
        openInAppWindow: (opts) => openIsolatedVerifyWindow(opts, getWindow()),
        onRelayReady,
        onInAppWindow,
        onStage,
      }),
    openExternal: (url) => shell.openExternal(url),
    copyText: (text) => {
      try {
        clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    bringToFront: () => {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    isWindowFocused: () => {
      const win = getWindow();
      return Boolean(win && !win.isDestroyed() && win.isFocused());
    },
    getLocale: () => settingsNow().language,
  });

  unsubBroadcast = [
    manager.onChange((snapshot) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('griffin-lossless:change', snapshot);
      }
    }),
    manager.onNotice((notice) => {
      const win = getWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('griffin-lossless:notice', notice);
      }
    }),
  ];

  manager.start();

  ipcMain.handle('griffin-lossless:snapshot', (event) => (fromPage(event) ? manager?.snapshot() ?? null : null));
  ipcMain.handle('griffin-lossless:set-enabled', (event, id: unknown, enabled: unknown) =>
    fromPage(event) && isProviderId(id) && typeof enabled === 'boolean'
      ? (manager?.setEnabled(id, enabled) ?? null)
      : null,
  );
  ipcMain.handle('griffin-lossless:set-auto-verify', (event, on: unknown) =>
    fromPage(event) && typeof on === 'boolean' ? (manager?.setAutoVerify(on) ?? null) : null,
  );
  ipcMain.handle('griffin-lossless:set-auth-mode', (event, mode: unknown) =>
    fromPage(event) && isAuthMode(mode) ? (manager?.setAuthMode(mode) ?? null) : null,
  );
  ipcMain.handle('griffin-lossless:verify', (event, id: unknown) => {
    if (!fromPage(event) || !isProviderId(id)) return null;
    manager?.request(id, true);
    return manager?.snapshot() ?? null;
  });
  ipcMain.handle('griffin-lossless:verify-all', (event) => (fromPage(event) ? (manager?.verifyAll() ?? null) : null));
  ipcMain.handle('griffin-lossless:retry-verify', (event) => {
    if (!fromPage(event)) return null;
    manager?.retryCurrent();
    return manager?.snapshot() ?? null;
  });
  ipcMain.handle('griffin-lossless:cancel-verify', (event) => {
    if (!fromPage(event)) return null;
    manager?.cancelVerify(true);
    return manager?.snapshot() ?? null;
  });
  ipcMain.handle('griffin-lossless:reopen-browser', (event) =>
    fromPage(event) ? (manager?.reopenBrowser() ?? Promise.resolve(false)) : false,
  );
  ipcMain.handle('griffin-lossless:copy-relay-url', (event) =>
    fromPage(event) ? (manager?.copyRelayUrl() ?? false) : false,
  );
  ipcMain.handle('griffin-lossless:renew-now', (event, id: unknown) =>
    fromPage(event) && isProviderId(id) ? (manager?.renewNow(id) ?? Promise.resolve(null)) : null,
  );
  ipcMain.handle('griffin-lossless:window-focus', (event) => {
    if (fromPage(event)) manager?.onWindowFocus();
  });
  ipcMain.handle('griffin-lossless:search', (event, id: unknown, query: unknown, limit: unknown, opts: unknown) => {
    if (!fromPage(event) || !isProviderId(id) || typeof query !== 'string') return [];
    const safeLimit = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(30, Math.trunc(limit))) : 10;
    return manager?.search(id, query, safeLimit, { foreground: parseForegroundOption(opts) }) ?? [];
  });
  ipcMain.handle('griffin-lossless:stream', (event, id: unknown, trackId: unknown, opts: unknown) => {
    if (!fromPage(event) || !isProviderId(id) || typeof trackId !== 'string') return null;
    return manager?.stream(id, trackId, { foreground: parseForegroundOption(opts) }) ?? null;
  });

  // GRIFFIN: Main-process Muzo (`data.kouzu.in`) personal API key & stream IPC (all gated by `fromPage(event)`).
  ipcMain.handle('griffin-lossless:muzo-key-status', (event, configId: unknown) => {
    if (!fromPage(event) || typeof configId !== 'string') return null;
    return muzoClient?.getStatus(configId) ?? null;
  });
  ipcMain.handle('griffin-lossless:muzo-set-key', (event, configId: unknown, apiKey: unknown) => {
    const emptyStatus = { hasKey: false, maskedHint: null, cooldownUntilMs: 0, lastPersistError: null };
    if (!fromPage(event)) {
      return { ok: false, error: 'unauthorized' as const, status: emptyStatus };
    }
    if (typeof configId !== 'string' || typeof apiKey !== 'string') {
      return { ok: false, error: 'empty_or_invalid' as const, status: emptyStatus };
    }
    return muzoClient?.setKey(configId, apiKey) ?? { ok: false, error: 'storage_unavailable' as const, status: emptyStatus };
  });
  ipcMain.handle('griffin-lossless:muzo-delete-key', (event, configId: unknown) => {
    if (!fromPage(event) || typeof configId !== 'string') return false;
    return muzoClient?.deleteKey(configId) ?? false;
  });
  ipcMain.handle('griffin-lossless:muzo-test-key', (event, configId: unknown, opts: unknown) => {
    if (!fromPage(event) || typeof configId !== 'string') return null;
    const overrideKey =
      opts && typeof opts === 'object' && typeof (opts as { apiKey?: unknown }).apiKey === 'string'
        ? (opts as { apiKey: string }).apiKey
        : undefined;
    return muzoClient?.testKey(configId, overrideKey) ?? null;
  });
  ipcMain.handle('griffin-lossless:muzo-resolve-stream', (event, configId: unknown, videoId: unknown, opts: unknown) => {
    if (!fromPage(event) || typeof configId !== 'string' || typeof videoId !== 'string') return null;
    const rawOpts = opts && typeof opts === 'object' ? (opts as { expectedDurationSec?: unknown; lengthSlackSec?: unknown }) : {};
    const expectedDurationSec =
      typeof rawOpts.expectedDurationSec === 'number' && Number.isFinite(rawOpts.expectedDurationSec)
        ? rawOpts.expectedDurationSec
        : null;
    const lengthSlackSec =
      typeof rawOpts.lengthSlackSec === 'number' && Number.isFinite(rawOpts.lengthSlackSec)
        ? rawOpts.lengthSlackSec
        : undefined;
    return muzoClient?.resolveStream(configId, videoId, { expectedDurationSec, lengthSlackSec }) ?? null;
  });
}

/** Notifies the lossless manager when the main window gains focus (proactive 1h-throttled `renewEarly()` + auto-verify). */
export function notifyLosslessWindowFocus(): void {
  manager?.onWindowFocus();
}

/** Stops background timers, cancels active verifications, and cleans up resources on `before-quit`. */
export function disposeLossless(): void {
  for (const unsub of unsubBroadcast.splice(0)) unsub();
  manager?.dispose();
  manager = null;
  muzoClient = null;
}
