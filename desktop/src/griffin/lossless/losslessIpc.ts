import { app, BrowserWindow, clipboard, ipcMain, net, safeStorage, shell } from 'electron';
import { join } from 'node:path';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { sanitizeUserAgent } from '@bitchord/shared/griffin/addonUserAgent';
import { desktopT } from '../../i18n';
import { settingsNow } from '../../tray';
import {
  isAllowedVerifyUrl,
  runLoopbackVerification,
  type InAppWindowHandle,
  type InAppWindowOptions,
} from './loopbackVerifier';
import { LosslessManager } from './losslessManager';
import { QOBUZ_APP_VERSION, QobuzProvider, TIDAL_APP_VERSION, TidalProvider } from './losslessProviders';
import { LosslessConfigStore, type LosslessAuthMode, type LosslessProviderId } from './losslessStore';
import { ZARZ_DEFAULT_USER_AGENT, grantFrom } from './zarzProtocol';
import { ZarzSession } from './zarzSession';

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

const ZARZ_PARTITION = 'persist:griffin-zarz';

let manager: LosslessManager | null = null;
let unsubBroadcast: Array<() => void> = [];

function isProviderId(value: unknown): value is LosslessProviderId {
  return value === 'tidal' || value === 'qobuz';
}

function isAuthMode(value: unknown): value is LosslessAuthMode {
  return value === 'external' || value === 'in-app';
}

function extractGrantFromNavigation(url: string, callbackUrl: string): string | null {
  const fromCustom = grantFrom(url);
  if (fromCustom && fromCustom.startsWith('gr_')) return fromCustom;
  if (url.startsWith(callbackUrl)) {
    try {
      const grant = new URL(url).searchParams.get('grant');
      if (grant && grant.startsWith('gr_')) return grant;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Opens an isolated manual BrowserWindow for Cloudflare Turnstile ONLY when the user
 * selects in-app verification or the OS default browser fails to launch.
 * Never injects scripts, auto-clicks, or modifies headers/cookies.
 */
function openIsolatedVerifyWindow(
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
  const deliverGrant = (grant: string) => {
    if (settled) return;
    settled = true;
    opts.onGrant(grant);
    if (!win.isDestroyed()) win.close();
  };

  const checkNavigation = (event: Electron.Event, url: string) => {
    const grant = extractGrantFromNavigation(url, opts.callbackUrl);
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
    const grant = extractGrantFromNavigation(url, opts.callbackUrl);
    if (grant) deliverGrant(grant);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', checkNavigation);
  win.webContents.on('will-redirect', checkNavigation);
  win.on('closed', () => {
    if (!settled) opts.onClosed();
  });

  if (isAllowedVerifyUrl(opts.challengeUrl)) {
    void win.loadURL(opts.challengeUrl);
  } else {
    win.close();
  }

  return {
    close() {
      if (!win.isDestroyed()) win.close();
    },
  };
}

/** Registers `griffin-lossless:*` IPC handlers and starts the built-in Tidal/Qobuz manager. */
export function serveLossless(getWindow: () => BrowserWindow | null, fromPage: FromPage): void {
  if (manager) return;

  const store = new LosslessConfigStore({
    filePath: join(app.getPath('userData'), 'griffin-lossless.json'),
    crypto: safeStorage,
  });

  const electronFetch = (input: string, init: RequestInit) => net.fetch(input, init);
  const userAgent = () => sanitizeUserAgent(process.env.GRIFFIN_LOSSLESS_UA) ?? ZARZ_DEFAULT_USER_AGENT;

  const tidalSession = new ZarzSession({
    appVersion: TIDAL_APP_VERSION,
    storage: store,
    userAgent,
    fetchImpl: electronFetch,
  });
  const qobuzSession = new ZarzSession({
    appVersion: QOBUZ_APP_VERSION,
    storage: store,
    userAgent,
    fetchImpl: electronFetch,
  });

  const tidal = new TidalProvider({ session: tidalSession, userAgent, fetchImpl: electronFetch });
  const qobuz = new QobuzProvider({ session: qobuzSession, userAgent, fetchImpl: electronFetch });

  manager = new LosslessManager({
    store,
    tidal,
    qobuz,
    verifyRunner: ({ provider, authMode, signal, onRelayReady, onStage }) =>
      runLoopbackVerification({
        label: provider.label,
        authMode,
        locale: settingsNow().language,
        signal,
        fetchChallenge: (cb) => provider.session.verificationUrl(cb),
        completeGrant: (grant) => provider.session.completeGrant(grant),
        openBrowser: (url) => shell.openExternal(url),
        openInAppWindow: (opts) => openIsolatedVerifyWindow(opts, getWindow()),
        onRelayReady,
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
  ipcMain.handle('griffin-lossless:search', (event, id: unknown, query: unknown, limit: unknown) => {
    if (!fromPage(event) || !isProviderId(id) || typeof query !== 'string') return [];
    const safeLimit = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(30, Math.trunc(limit))) : 10;
    return manager?.search(id, query, safeLimit) ?? [];
  });
  ipcMain.handle('griffin-lossless:stream', (event, id: unknown, trackId: unknown) => {
    if (!fromPage(event) || !isProviderId(id) || typeof trackId !== 'string') return null;
    return manager?.stream(id, trackId) ?? null;
  });
}

/** Stops background timers, cancels active verifications, and cleans up resources on `before-quit`. */
export function disposeLossless(): void {
  for (const unsub of unsubBroadcast.splice(0)) unsub();
  manager?.dispose();
  manager = null;
}
