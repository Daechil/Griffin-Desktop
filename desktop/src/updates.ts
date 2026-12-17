import { app, ipcMain, net, shell, type BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { chmod, copyFile, rename, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { openExternally } from './windows';
import { settingsNow } from './tray';
// GRIFFIN: localized updater Main-process error messages
import { desktopT } from './i18n';
import {
  ALL_RELEASES_PAGE,
  RELEASES_PAGE,
  isAllowedDownloadUrl,
  readReleases,
  releaseApiUrl,
  type AvailableUpdate,
  type InstallKind,
} from './updateRelease';

/**
 * Software updates, as the Android app does them (AppUpdateChecker): the
 * latest release of TeamBitChord/BitChord-PC is checked shortly after launch
 * and every few hours while the app stays open, and the page asks the user
 * (app/src/shell/UpdateDialog.tsx). The installer for this machine is
 * downloaded into the app's own folder, checked against the size and SHA-256
 * GitHub published for it, and run:
 *
 * - Windows: the NSIS installer, silently, as an update; it closes the app,
 *   installs over it and starts it again.
 * - macOS: the DMG is opened and the app quits, so the new one can be dragged
 *   over it.
 * - Linux AppImage: the file replaces the running AppImage and the app restarts.
 * - Linux .deb: handed to the system's package installer.
 */

export type UpdateDownload =
  | { state: 'idle' }
  | { state: 'downloading'; fraction: number | null }
  | { state: 'ready' }
  | { state: 'failed'; message: string };

export interface UpdateSnapshot {
  currentVersion: string;
  available: AvailableUpdate | null;
  download: UpdateDownload;
  /** What Install does here, so the dialog can say so. */
  installKind: InstallKind;
  /** GRIFFIN: whether prerelease builds are included in update checks. */
  betaUpdates?: boolean;
}

type FromPage = (event: { sender: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null }) => boolean;

const FIRST_CHECK_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 150;

const installKind: InstallKind =
  process.platform === 'win32' ? 'nsis' : process.platform === 'darwin' ? 'dmg' : process.env.APPIMAGE ? 'appimage' : 'deb';

let available: AvailableUpdate | null = null;
let download: UpdateDownload = { state: 'idle' };
let readyFile: string | null = null;
let abort: AbortController | null = null;
let checking: Promise<void> | null = null;
let push: (snapshot: UpdateSnapshot) => void = () => {};

const updatesDir = () => join(app.getPath('userData'), 'updates');

function snapshot(): UpdateSnapshot {
  return { currentVersion: app.getVersion(), available, download, installKind, betaUpdates: settingsNow().betaUpdates };
}

function setDownload(next: UpdateDownload): void {
  download = next;
  push(snapshot());
}

/** Asks GitHub for the latest release; a failed check changes nothing and the next one tries again. */
export function checkForUpdate(): Promise<void> {
  checking ??= (async () => {
    try {
      // GRIFFIN: check /releases?per_page=15 on beta channel, /releases/latest on stable.
      const includeBeta = settingsNow().betaUpdates;
      const response = await net.fetch(releaseApiUrl(includeBeta), {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        cache: 'no-store',
      });
      // 404 on /releases/latest: no stable release yet; clear any previously offered beta update.
      if (!response.ok) {
        if (!includeBeta && response.status === 404 && available !== null) {
          if (download.state !== 'idle') cancelDownload();
          readyFile = null;
          available = null;
          download = { state: 'idle' };
          push(snapshot());
        }
        return;
      }
      const next = readReleases(await response.json(), app.getVersion(), installKind, process.arch, { includeBeta });
      if (next?.version === available?.version && next?.asset?.url === available?.asset?.url) return;
      // A newer release than the one being downloaded, or none at all any more.
      if (download.state !== 'idle') cancelDownload();
      readyFile = null;
      available = next;
      download = { state: 'idle' };
      push(snapshot());
    } catch {
      // Offline or rate-limited: try again at the next check.
    } finally {
      checking = null;
    }
  })();
  return checking;
}

/** Leftovers from an earlier session: a finished installer is only ever offered by the session that downloaded it. */
function clearUpdatesDir(): void {
  const dir = updatesDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true, recursive: true });
}

async function startDownload(): Promise<void> {
  const update = available;
  const asset = update?.asset;
  if (!update || !asset || download.state === 'downloading') return;
  if (download.state === 'ready' && readyFile && existsSync(readyFile)) return;

  const controller = new AbortController();
  abort = controller;
  const dir = updatesDir();
  mkdirSync(dir, { recursive: true });
  const target = join(dir, asset.name);
  const partial = `${target}.part`;
  setDownload({ state: 'downloading', fraction: 0 });

  const out = createWriteStream(partial);
  try {
    const locale = settingsNow().language;
    // GRIFFIN: allow downloads only from Daechil/Griffin-Desktop releases or GitHub asset CDNs,
    // validating every redirect hop so intermediate hosts can never bypass the allowlist.
    if (!isAllowedDownloadUrl(asset.url)) throw new Error(desktopT(locale, 'update.blockedUrl'));
    let currentUrl = asset.url;
    let response: Response | null = null;
    for (let hop = 0; hop < 5; hop++) {
      const res = await net.fetch(currentUrl, { signal: controller.signal, cache: 'no-store', redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) throw new Error(desktopT(locale, 'update.blockedRedirect'));
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new Error(desktopT(locale, 'update.blockedRedirect'));
        }
        if (!isAllowedDownloadUrl(nextUrl)) throw new Error(desktopT(locale, 'update.blockedRedirect'));
        currentUrl = nextUrl;
        continue;
      }
      response = res;
      break;
    }
    if (!response) throw new Error(desktopT(locale, 'update.blockedRedirect'));
    if (response.url && !isAllowedDownloadUrl(response.url)) throw new Error(desktopT(locale, 'update.blockedRedirect'));
    if (!response.ok || !response.body) throw new Error(desktopT(locale, 'update.downloadFailedHttp', { status: response.status }));
    const total = asset.size ?? (Number(response.headers.get('content-length')) || null);
    const hash = createHash('sha256');
    const reader = response.body.getReader();
    let written = 0;
    let lastReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      written += value.byteLength;
      if (!out.write(value)) await once(out, 'drain');
      const now = Date.now();
      if (total && now - lastReport >= PROGRESS_INTERVAL_MS) {
        lastReport = now;
        setDownload({ state: 'downloading', fraction: Math.min(written / total, 1) });
      }
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
    if (asset.size !== null && written !== asset.size) throw new Error(desktopT(locale, 'update.downloadIncomplete'));
    if (asset.sha256 && hash.digest('hex') !== asset.sha256) throw new Error(desktopT(locale, 'update.sha256Failed'));
    await rm(target, { force: true });
    await rename(partial, target);
    if (available !== update) return;
    readyFile = target;
    setDownload({ state: 'ready' });
  } catch (error) {
    out.destroy();
    await rm(partial, { force: true }).catch(() => {});
    if (available !== update) return;
    if (controller.signal.aborted) setDownload({ state: 'idle' });
    else setDownload({ state: 'failed', message: error instanceof Error ? error.message : desktopT(settingsNow().language, 'update.downloadFailed') });
  } finally {
    if (abort === controller) abort = null;
  }
}

function cancelDownload(): void {
  abort?.abort();
  abort = null;
  if (download.state === 'downloading') setDownload({ state: 'idle' });
}

/** Runs the downloaded installer for this kind of install. Returns false if there is nothing to install. */
async function install(): Promise<boolean> {
  const file = readyFile;
  if (download.state !== 'ready' || !file || !existsSync(file)) return false;
  // A development run isn't installed anywhere: show the file instead of installing over the real app.
  if (!app.isPackaged) {
    shell.showItemInFolder(file);
    return true;
  }
  switch (installKind) {
    case 'nsis':
      // What electron-updater passes: install silently as an update, then start the app again.
      spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
      return true;
    case 'dmg': {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
      app.quit();
      return true;
    }
    case 'appimage': {
      const current = process.env.APPIMAGE;
      if (!current) return false;
      const staged = `${current}.update`;
      await copyFile(file, staged);
      await chmod(staged, 0o755);
      await rename(staged, current);
      app.relaunch({ execPath: current, args: process.argv.slice(1) });
      app.quit();
      return true;
    }
    case 'deb': {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
      return true;
    }
  }
}

/** The page's door to updates (preload.ts's `bitchordDesktop.updates`), and the checks themselves. */
export function serveUpdates(window: () => BrowserWindow | null, fromPage: FromPage): void {
  push = (value) => {
    const contents = window()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('bitchord-update:event', value);
  };

  ipcMain.handle('bitchord-update:snapshot', (event) => (fromPage(event) ? snapshot() : null));
  ipcMain.handle('bitchord-update:check', async (event) => {
    if (!fromPage(event)) return null;
    await checkForUpdate();
    return snapshot();
  });
  ipcMain.handle('bitchord-update:download', (event) => {
    if (fromPage(event)) void startDownload();
  });
  ipcMain.handle('bitchord-update:cancel', (event) => {
    if (fromPage(event)) cancelDownload();
  });
  ipcMain.handle('bitchord-update:install', async (event) => {
    if (!fromPage(event)) return false;
    try {
      return await install();
    } catch (error) {
      setDownload({ state: 'failed', message: error instanceof Error ? error.message : desktopT(settingsNow().language, 'update.installerStartFailed') });
      return false;
    }
  });
  ipcMain.handle('bitchord-update:open-release', (event) => {
    const fallback = settingsNow().betaUpdates ? ALL_RELEASES_PAGE : RELEASES_PAGE;
    if (fromPage(event)) openExternally(available?.releaseUrl ?? fallback);
  });

  try {
    clearUpdatesDir();
  } catch {
    // A file still held open; it's replaced by the next download.
  }
  setTimeout(() => void checkForUpdate(), FIRST_CHECK_DELAY_MS);
  setInterval(() => void checkForUpdate(), CHECK_INTERVAL_MS).unref();
}
