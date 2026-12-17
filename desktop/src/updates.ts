import { app, ipcMain, net, shell, type BrowserWindow } from 'electron';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync, rmSync, type WriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { openExternally } from './windows';
// GRIFFIN: subscribe to betaUpdates channel changes for immediate invalidation (P1-9)
import { onBetaUpdatesChange, settingsNow } from './tray';
// GRIFFIN: localized updater Main-process error messages
import { desktopT } from './i18n';
import {
  ALL_RELEASES_PAGE,
  RELEASES_PAGE,
  hasVerifiedAssetIntegrity,
  isAllowedDownloadUrl,
  isPreReleaseVersion,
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
// GRIFFIN: per-channel check generation & per-attempt download ownership tokens (P1-9, P1-10)
let checkGeneration = 0;
let activeAttemptId = 0;
let checking: { promise: Promise<void>; includeBeta: boolean; generation: number } | null = null;
let push: (snapshot: UpdateSnapshot) => void = () => {};
let unsubscribeBetaChannel: (() => void) | null = null;

const updatesDir = () => join(app.getPath('userData'), 'updates');

function isPreReleaseUpdate(update: AvailableUpdate | null): boolean {
  return Boolean(update && (update.isPreRelease === true || isPreReleaseVersion(update.version)));
}

function isEligibleForCurrentChannel(update: AvailableUpdate | null): boolean {
  if (!update) return false;
  return settingsNow().betaUpdates || !isPreReleaseUpdate(update);
}

// GRIFFIN: include size and SHA-256 digest in equality check so digest changes on the same URL are detected (P2-3)
function isSameUpdate(a: AvailableUpdate | null, b: AvailableUpdate | null): boolean {
  return (
    a?.version === b?.version &&
    a?.isPreRelease === b?.isPreRelease &&
    a?.asset?.name === b?.asset?.name &&
    a?.asset?.url === b?.asset?.url &&
    a?.asset?.size === b?.asset?.size &&
    a?.asset?.sha256 === b?.asset?.sha256
  );
}

function snapshot(): UpdateSnapshot {
  return { currentVersion: app.getVersion(), available, download, installKind, betaUpdates: settingsNow().betaUpdates };
}

function setDownload(next: UpdateDownload): void {
  download = next;
  push(snapshot());
}

function removeReadyFileSync(file: string | null): void {
  if (!file) return;
  try {
    const parent = dirname(file);
    const root = resolve(updatesDir());
    if (resolve(parent) !== root && resolve(parent).startsWith(root)) {
      rmSync(parent, { force: true, recursive: true });
    } else {
      rmSync(file, { force: true });
    }
  } catch {
    // Ignore if file is locked or already removed.
  }
}

function clearOfferState(): void {
  activeAttemptId++;
  abort?.abort();
  abort = null;
  const staleFile = readyFile;
  readyFile = null;
  removeReadyFileSync(staleFile);
  available = null;
  download = { state: 'idle' };
}

/** Immediately drops any prerelease candidate/ready installer when the beta channel is turned off (P1-9). */
function invalidateIncompatibleForChannel(includeBeta: boolean, forcePush = false): void {
  if (!includeBeta && isPreReleaseUpdate(available)) {
    clearOfferState();
    push(snapshot());
    return;
  }
  if (forcePush) push(snapshot());
}

/** Called immediately when the user toggles the beta update channel in settings (P1-9). */
export function handleUpdateChannelChange(includeBeta: boolean): void {
  checkGeneration++;
  checking = null;
  invalidateIncompatibleForChannel(includeBeta, true);
}

/** Asks GitHub for the latest release; a failed check changes nothing and the next one tries again. */
export function checkForUpdate(): Promise<void> {
  const includeBeta = settingsNow().betaUpdates;
  invalidateIncompatibleForChannel(includeBeta);
  if (checking && checking.includeBeta === includeBeta && checking.generation === checkGeneration) {
    return checking.promise;
  }

  const gen = ++checkGeneration;
  const promise = (async () => {
    try {
      // GRIFFIN: check /releases?per_page=15 on beta channel, /releases/latest on stable.
      const response = await net.fetch(releaseApiUrl(includeBeta), {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        cache: 'no-store',
      });
      // GRIFFIN: drop stale responses if channel toggled or a newer check superseded this one (P1-9).
      if (gen !== checkGeneration || settingsNow().betaUpdates !== includeBeta) return;
      // 404 on /releases/latest: no stable release yet; clear any previously offered update.
      if (!response.ok) {
        if (!includeBeta && response.status === 404 && available !== null) {
          clearOfferState();
          push(snapshot());
        }
        return;
      }
      const payload = await response.json();
      if (gen !== checkGeneration || settingsNow().betaUpdates !== includeBeta) return;
      const next = readReleases(payload, app.getVersion(), installKind, process.arch, { includeBeta });
      if (isSameUpdate(next, available)) return;
      // A newer release than the one being downloaded, digest changed on same URL, or none at all any more.
      clearOfferState();
      available = next;
      download = { state: 'idle' };
      push(snapshot());
    } catch {
      // Offline or rate-limited: try again at the next check (incompatible beta was already cleared above).
    } finally {
      if (checking?.generation === gen) checking = null;
    }
  })();

  checking = { promise, includeBeta, generation: gen };
  return promise;
}

/** Leftovers from an earlier session: a finished installer is only ever offered by the session that downloaded it. */
function clearUpdatesDir(): void {
  const dir = updatesDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true, recursive: true });
}

function waitForDrain(ws: WriteStream, signal: AbortSignal, getStreamError: () => Error | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const existingErr = getStreamError();
    if (existingErr) return reject(existingErr);
    if (signal.aborted) return reject(new Error('aborted'));

    const cleanup = () => {
      ws.off('drain', onDrain);
      ws.off('error', onError);
      ws.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(getStreamError() ?? new Error('Write stream closed unexpectedly'));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('aborted'));
    };

    ws.once('drain', onDrain);
    ws.once('error', onError);
    ws.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function closeWriteStream(ws: WriteStream, getStreamError: () => Error | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const existingErr = getStreamError();
    if (existingErr) return reject(existingErr);
    if (ws.closed) return resolve();

    const cleanup = () => {
      ws.off('error', onError);
      ws.off('close', onClose);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      const err = getStreamError();
      if (err) reject(err);
      else resolve();
    };

    ws.once('error', onError);
    ws.once('close', onClose);
    ws.end();
  });
}

async function destroyWriteStream(ws: WriteStream): Promise<void> {
  if (ws.closed) return;
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    ws.once('close', done);
    ws.destroy();
    // Never hang cleanup if a stream never opened.
    if (ws.destroyed && ws.closed) {
      ws.off('close', done);
      resolve();
    }
  });
}

export async function startDownload(): Promise<void> {
  // GRIFFIN: enforce current channel policy before starting download (P1-9).
  if (!isEligibleForCurrentChannel(available)) {
    invalidateIncompatibleForChannel(settingsNow().betaUpdates);
    return;
  }
  const update = available;
  const asset = update?.asset;
  if (!update || !asset || download.state === 'downloading') return;
  if (download.state === 'ready' && readyFile && existsSync(readyFile)) return;
  // GRIFFIN: require valid positive byte size and 64-hex SHA-256 digest for auto-install (P2-3).
  if (!hasVerifiedAssetIntegrity(asset)) {
    setDownload({ state: 'failed', message: desktopT(settingsNow().language, 'update.sha256Failed') });
    return;
  }

  // GRIFFIN: per-attempt ownership token and isolated attempt directory prevent cancel/retry/rename races (P1-10, B2).
  const attemptId = ++activeAttemptId;
  const controller = new AbortController();
  abort = controller;
  const isCurrentAttempt = () =>
    activeAttemptId === attemptId &&
    abort === controller &&
    available === update &&
    isEligibleForCurrentChannel(update) &&
    !controller.signal.aborted;

  setDownload({ state: 'downloading', fraction: 0 });

  let attemptDirToClean: string | null = null;
  let out: WriteStream | null = null;
  let streamError: Error | null = null;
  let activeResponse: Response | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const locale = settingsNow().language;
    // GRIFFIN: initial release asset URL must be on github.com; GitHub asset CDN hosts are accepted on redirects ONLY (B5).
    if (!isAllowedDownloadUrl(asset.url, { allowCdn: false })) throw new Error(desktopT(locale, 'update.blockedUrl'));
    let currentUrl = asset.url;
    let redirected = false;
    for (let hop = 0; hop < 5; hop++) {
      if (!isCurrentAttempt()) throw new Error('aborted');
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
        if (!isAllowedDownloadUrl(nextUrl, { allowCdn: true })) throw new Error(desktopT(locale, 'update.blockedRedirect'));
        currentUrl = nextUrl;
        redirected = true;
        continue;
      }
      activeResponse = res;
      break;
    }
    if (!isCurrentAttempt()) throw new Error('aborted');
    if (!activeResponse) throw new Error(desktopT(locale, 'update.blockedRedirect'));
    if (activeResponse.url && !isAllowedDownloadUrl(activeResponse.url, { allowCdn: redirected })) {
      throw new Error(desktopT(locale, 'update.blockedRedirect'));
    }
    if (!activeResponse.ok || !activeResponse.body) {
      throw new Error(desktopT(locale, 'update.downloadFailedHttp', { status: activeResponse.status }));
    }

    // GRIFFIN: isolate both temp and verified target per attempt so late rename after cancel can never overwrite another attempt (B2).
    const dir = updatesDir();
    const attemptDir = join(dir, `attempt-${attemptId}-${randomBytes(4).toString('hex')}`);
    attemptDirToClean = attemptDir;
    await mkdir(attemptDir, { recursive: true });
    if (!isCurrentAttempt()) throw new Error('aborted');
    const attemptPartial = join(attemptDir, `${asset.name}.part`);
    const attemptTarget = join(attemptDir, asset.name);

    const ws = createWriteStream(attemptPartial, { flags: 'wx' });
    out = ws;
    ws.on('error', (err) => {
      if (!streamError) {
        streamError = err;
        // Abort network request & wake any pending reader.read() immediately on write failure (B2).
        controller.abort();
        void activeReader?.cancel(err).catch(() => {});
      }
    });
    await new Promise<void>((resolve, reject) => {
      if (streamError) return reject(streamError);
      const onOpen = () => {
        ws.off('error', onOpenError);
        resolve();
      };
      const onOpenError = (err: Error) => {
        ws.off('open', onOpen);
        reject(err);
      };
      ws.once('open', onOpen);
      ws.once('error', onOpenError);
    });
    if (!isCurrentAttempt()) throw new Error('aborted');

    const total = asset.size;
    const hash = createHash('sha256');
    const reader = activeResponse.body.getReader();
    activeReader = reader;
    let written = 0;
    let lastReport = 0;
    for (;;) {
      if (!isCurrentAttempt()) throw new Error('aborted');
      if (streamError) throw streamError;
      const { done, value } = await reader.read();
      if (streamError) throw streamError;
      if (!isCurrentAttempt()) throw new Error('aborted');
      if (done) break;
      hash.update(value);
      written += value.byteLength;
      if (written > asset.size) throw new Error(desktopT(locale, 'update.downloadIncomplete'));
      if (!ws.write(value)) {
        await waitForDrain(ws, controller.signal, () => streamError);
      }
      if (streamError) throw streamError;
      const now = Date.now();
      if (now - lastReport >= PROGRESS_INTERVAL_MS && isCurrentAttempt()) {
        lastReport = now;
        setDownload({ state: 'downloading', fraction: Math.min(written / total, 1) });
      }
    }
    await reader.cancel().catch(() => {});
    activeReader = null;
    activeResponse = null;

    // Re-check cancellation after the final read before closing and swapping (P1-10).
    if (!isCurrentAttempt()) throw new Error('aborted');
    await closeWriteStream(ws, () => streamError);
    out = null;
    if (!isCurrentAttempt()) throw new Error('aborted');

    // Unconditionally verify exact byte count and SHA-256 digest before atomic promotion (P2-3).
    if (written !== asset.size) throw new Error(desktopT(locale, 'update.downloadIncomplete'));
    if (hash.digest('hex') !== asset.sha256) throw new Error(desktopT(locale, 'update.sha256Failed'));
    if (!isCurrentAttempt()) throw new Error('aborted');

    // Promote only within this attempt's isolated directory, then verify active ownership before populating readyFile (B2).
    await rename(attemptPartial, attemptTarget);
    if (!isCurrentAttempt()) throw new Error('aborted');
    const prevReady = readyFile;
    readyFile = attemptTarget;
    attemptDirToClean = null;
    if (prevReady && prevReady !== attemptTarget) {
      removeReadyFileSync(prevReady);
    }
    setDownload({ state: 'ready' });
  } catch (error) {
    // Shared failure & cancel cleanup: abort network request, cancel response/reader, destroy stream, remove attempt dir (B2).
    controller.abort();
    if (activeReader) {
      await activeReader.cancel().catch(() => {});
      activeReader = null;
    } else if (activeResponse?.body) {
      await activeResponse.body.cancel().catch(() => {});
    }
    activeResponse = null;
    if (out) {
      await destroyWriteStream(out).catch(() => {});
      out = null;
    }
    if (attemptDirToClean) {
      await rm(attemptDirToClean, { force: true, recursive: true }).catch(() => {});
      attemptDirToClean = null;
    }
    // Only the still-active owner of this attempt may transition download state (P1-10, B2).
    if (activeAttemptId !== attemptId || available !== update || !isEligibleForCurrentChannel(update)) return;
    const effectiveError = streamError ?? error;
    setDownload({
      state: 'failed',
      message: effectiveError instanceof Error ? effectiveError.message : desktopT(settingsNow().language, 'update.downloadFailed'),
    });
  } finally {
    if (abort === controller) abort = null;
  }
}

export function cancelDownload(): void {
  activeAttemptId++;
  abort?.abort();
  abort = null;
  if (download.state === 'downloading') setDownload({ state: 'idle' });
}

/** Runs the downloaded installer for this kind of install. Returns false if there is nothing to install. */
export async function install(): Promise<boolean> {
  // GRIFFIN: re-verify channel eligibility and verified integrity right before launching installer (P1-9, P2-3).
  if (!isEligibleForCurrentChannel(available)) {
    invalidateIncompatibleForChannel(settingsNow().betaUpdates);
    return false;
  }
  if (!hasVerifiedAssetIntegrity(available?.asset)) return false;
  const file = readyFile;
  if (download.state !== 'ready' || !file || !existsSync(file)) return false;
  // A development run isn't installed anywhere: show the file instead of installing over the real app.
  if (!app.isPackaged) {
    shell.showItemInFolder(file);
    return true;
  }
  switch (installKind) {
    case 'nsis': {
      // GRIFFIN: register 'error' listener and wait for 'spawn' confirmation before calling app.quit() (B11).
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' });
          const onSpawn = () => {
            child.off('error', onError);
            child.unref();
            resolve();
          };
          const onError = (err: Error) => {
            child.off('spawn', onSpawn);
            reject(err);
          };
          child.once('spawn', onSpawn);
          child.once('error', onError);
        });
      } catch (error) {
        setDownload({
          state: 'failed',
          message: error instanceof Error ? error.message : desktopT(settingsNow().language, 'update.installerStartFailed'),
        });
        return false;
      }
      app.quit();
      return true;
    }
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
  unsubscribeBetaChannel?.();
  unsubscribeBetaChannel = onBetaUpdatesChange(handleUpdateChannelChange);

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

/** Test helpers for isolated Vitest verification of updater state transitions. */
export function getUpdateSnapshotForTest(): UpdateSnapshot {
  return snapshot();
}

export function getReadyFileForTest(): string | null {
  return readyFile;
}

export function resetUpdatesForTest(onPush: (snap: UpdateSnapshot) => void = () => {}): void {
  unsubscribeBetaChannel?.();
  unsubscribeBetaChannel = null;
  activeAttemptId++;
  checkGeneration++;
  abort?.abort();
  abort = null;
  checking = null;
  available = null;
  readyFile = null;
  download = { state: 'idle' };
  push = onPush;
}
