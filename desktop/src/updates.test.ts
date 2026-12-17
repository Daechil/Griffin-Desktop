import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userDataDir: '',
  appVersion: '3.0.0-beta.1',
  isPackaged: false,
  betaUpdates: true,
  fetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  spawnMock: vi.fn(),
  showItemInFolder: vi.fn(),
  openPath: vi.fn(),
  quit: vi.fn(),
  betaListeners: new Set<(on: boolean) => void>(),
}));

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => state.spawnMock(...args),
}));

vi.mock('electron', () => ({
  app: {
    getVersion: () => state.appVersion,
    getPath: () => state.userDataDir,
    get isPackaged() {
      return state.isPackaged;
    },
    quit: () => state.quit(),
    relaunch: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(),
  },
  net: {
    fetch: (url: string, init?: RequestInit) => state.fetchMock(url, init),
  },
  shell: {
    showItemInFolder: (...args: unknown[]) => state.showItemInFolder(...args),
    openPath: (...args: unknown[]) => state.openPath(...args),
  },
}));

vi.mock('./tray', () => ({
  settingsNow: () => ({
    closeToTray: true,
    bitPerfectAudio: false,
    bitPerfectDeviceId: null,
    bitPerfectAutoExternalOnly: true,
    betaUpdates: state.betaUpdates,
    language: 'ko' as const,
  }),
  onBetaUpdatesChange: (listener: (on: boolean) => void) => {
    state.betaListeners.add(listener);
    return () => state.betaListeners.delete(listener);
  },
}));

vi.mock('./windows', () => ({
  openExternally: vi.fn(),
}));

const {
  cancelDownload,
  checkForUpdate,
  getReadyFileForTest,
  getUpdateSnapshotForTest,
  handleUpdateChannelChange,
  install,
  resetUpdatesForTest,
  startDownload,
} = await import('./updates');

function sha256Of(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeReleasePayload(tag: string, name: string, payloadBytes: Uint8Array, prerelease: boolean) {
  return {
    tag_name: tag,
    html_url: `https://github.com/Daechil/Griffin-Desktop/releases/tag/${tag}`,
    body: '## Notes',
    draft: false,
    prerelease,
    assets: [
      {
        name,
        browser_download_url: `https://github.com/Daechil/Griffin-Desktop/releases/download/${tag}/${name}`,
        state: 'uploaded',
        size: payloadBytes.byteLength,
        digest: `sha256:${sha256Of(payloadBytes)}`,
      },
    ],
  };
}

function streamResponse(chunks: Uint8Array[], onChunk?: (idx: number) => Promise<void> | void): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < chunks.length; i++) {
        await onChunk?.(i);
        controller.enqueue(chunks[i]!);
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

describe('updates.ts P1-9, P1-10, and P2-3 regressions', () => {
  const snapshots: ReturnType<typeof getUpdateSnapshotForTest>[] = [];

  beforeEach(() => {
    state.userDataDir = mkdtempSync(join(tmpdir(), 'griffin-updates-test-'));
    state.appVersion = '3.0.0-beta.1';
    state.isPackaged = false;
    state.betaUpdates = true;
    state.fetchMock.mockReset();
    state.spawnMock.mockReset();
    state.showItemInFolder.mockReset();
    state.openPath.mockReset();
    state.quit.mockReset();
    snapshots.length = 0;
    resetUpdatesForTest((snap) => snapshots.push(snap));
  });

  afterEach(() => {
    resetUpdatesForTest();
    rmSync(state.userDataDir, { recursive: true, force: true });
  });

  it('immediately invalidates ready beta installer on channel off, drops stale beta checks, and blocks beta install (P1-9)', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const betaAssetName =
      process.platform === 'win32'
        ? 'Griffin-3.0.0-beta.2-windows-x64-setup.exe'
        : process.platform === 'darwin'
          ? 'Griffin-3.0.0-beta.2-mac-x64.dmg'
          : 'Griffin-3.0.0-beta.2-linux-amd64.deb';
    const betaRelease = makeReleasePayload('v3.0.0-beta.2', betaAssetName, bytes, true);

    // 1) Discover & download beta update to ready state
    state.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify([betaRelease]), { status: 200 }))
      .mockResolvedValueOnce(streamResponse([bytes]));

    await checkForUpdate();
    expect(getUpdateSnapshotForTest().available?.version).toBe('3.0.0-beta.2');

    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('ready');
    const readyPath = getReadyFileForTest();
    expect(readyPath).toBeTruthy();
    expect(readyPath!.endsWith(betaAssetName)).toBe(true);
    expect(existsSync(readyPath!)).toBe(true);

    // 2) Start a slow beta check, then turn betaUpdates OFF before it finishes
    let resolveStaleBeta!: (res: Response) => void;
    const staleBetaPromise = new Promise<Response>((resolve) => {
      resolveStaleBeta = resolve;
    });
    const beta3 = makeReleasePayload(
      'v3.0.0-beta.3',
      betaAssetName.replace('beta.2', 'beta.3'),
      bytes,
      true,
    );
    state.fetchMock.mockReturnValueOnce(staleBetaPromise);
    const inFlightBetaCheck = checkForUpdate();

    // Toggle beta OFF -> must immediately drop beta offer and ready state
    state.betaUpdates = false;
    handleUpdateChannelChange(false);
    expect(getUpdateSnapshotForTest().available).toBeNull();
    expect(getUpdateSnapshotForTest().download.state).toBe('idle');
    expect(await install()).toBe(false);
    expect(state.showItemInFolder).not.toHaveBeenCalled();

    // Even if a subsequent stable check fails (network error), beta stays cleared
    state.fetchMock.mockRejectedValueOnce(new Error('offline'));
    await checkForUpdate();
    expect(getUpdateSnapshotForTest().available).toBeNull();

    // Now the stale beta check resolves late -> must NOT resurrect beta
    resolveStaleBeta(new Response(JSON.stringify([beta3]), { status: 200 }));
    await inFlightBetaCheck;
    expect(getUpdateSnapshotForTest().available).toBeNull();
    expect(await install()).toBe(false);
  });

  it('isolates cancel+retry attempts with per-attempt temp files and ownership guards (P1-10)', async () => {
    const bytes = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const assetName =
      process.platform === 'win32'
        ? 'Griffin-3.0.0-beta.2-windows-x64-setup.exe'
        : process.platform === 'darwin'
          ? 'Griffin-3.0.0-beta.2-mac-x64.dmg'
          : 'Griffin-3.0.0-beta.2-linux-amd64.deb';
    const betaRelease = makeReleasePayload('v3.0.0-beta.2', assetName, bytes, true);

    state.fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([betaRelease]), { status: 200 }));
    await checkForUpdate();

    // Attempt 1 stalls mid-stream; cancel and immediately start Attempt 2 for the exact same asset.
    let releaseAttempt1!: () => void;
    const attempt1Stall = new Promise<void>((resolve) => {
      releaseAttempt1 = resolve;
    });
    let attempt1Started!: () => void;
    const waitAttempt1 = new Promise<void>((resolve) => {
      attempt1Started = resolve;
    });

    state.fetchMock
      .mockResolvedValueOnce(
        streamResponse([bytes.slice(0, 3), bytes.slice(3)], async (idx) => {
          if (idx === 1) {
            attempt1Started();
            await attempt1Stall;
          }
        }),
      )
      .mockResolvedValueOnce(streamResponse([bytes]));

    const p1 = startDownload();
    await waitAttempt1;

    cancelDownload();
    const p2 = startDownload();
    await p2;

    // Now release stalled attempt 1 cleanup -> must NOT delete attempt 2's target or overwrite state to idle
    releaseAttempt1();
    await p1;

    expect(getUpdateSnapshotForTest().download.state).toBe('ready');
    const targetPath = getReadyFileForTest();
    expect(targetPath).toBeTruthy();
    expect(existsSync(targetPath!)).toBe(true);
    expect(new Uint8Array(readFileSync(targetPath!))).toEqual(bytes);
  });

  it('prevents emitting ready when cancelled after final chunk read and preserves existing target on failed download (P1-10, B2)', async () => {
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    const corruptBytes = new Uint8Array([9, 9, 9, 9]);
    const assetName =
      process.platform === 'win32'
        ? 'Griffin-3.0.0-beta.2-windows-x64-setup.exe'
        : process.platform === 'darwin'
          ? 'Griffin-3.0.0-beta.2-mac-x64.dmg'
          : 'Griffin-3.0.0-beta.2-linux-amd64.deb';
    const betaRelease = makeReleasePayload('v3.0.0-beta.2', assetName, validBytes, true);

    state.fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([betaRelease]), { status: 200 }));
    await checkForUpdate();

    // First download populates a verified per-attempt file.
    state.fetchMock.mockResolvedValueOnce(streamResponse([validBytes]));
    await startDownload();
    const firstReady = getReadyFileForTest();
    expect(firstReady).toBeTruthy();
    expect(readFileSync(firstReady!)).toEqual(Buffer.from(validBytes));

    // Re-publish same URL with a DIFFERENT SHA-256 digest (P2-3): must invalidate previous ready state!
    const newExpected = new Uint8Array([5, 6, 7, 8]);
    const updatedRelease = makeReleasePayload('v3.0.0-beta.2', assetName, newExpected, true);
    state.fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([updatedRelease]), { status: 200 }));
    await checkForUpdate();
    expect(getUpdateSnapshotForTest().download.state).toBe('idle');
    expect(getUpdateSnapshotForTest().available?.asset?.sha256).toBe(sha256Of(newExpected));

    // Place a pre-existing unrelated file on disk: a failed download must preserve it and clean up its own attempt dir (B2)
    const sentinelPath = join(state.userDataDir, 'updates', 'sentinel.bin');
    writeFileSync(sentinelPath, validBytes);

    // Download corrupt bytes -> fails SHA-256, sentinel preserved, no leftover attempt dir!
    state.fetchMock.mockResolvedValueOnce(streamResponse([corruptBytes]));
    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('failed');
    expect(readFileSync(sentinelPath)).toEqual(Buffer.from(validBytes));
    expect(readdirSync(join(state.userDataDir, 'updates'))).toEqual(['sentinel.bin']);

    // Cancel right as the final read completes (after final data chunk, on EOF pull) -> must NOT transition to ready or leave attempt files
    state.fetchMock.mockImplementationOnce(async () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(newExpected);
            return;
          }
          cancelDownload();
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    });
    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('idle');
    expect(getReadyFileForTest()).toBeNull();
    expect(readdirSync(join(state.userDataDir, 'updates'))).toEqual(['sentinel.bin']);
  });

  it('aborts network signal and cancels response body cleanly when mkdir/open fails (P1-10, B2)', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const assetName =
      process.platform === 'win32'
        ? 'Griffin-3.0.0-beta.2-windows-x64-setup.exe'
        : process.platform === 'darwin'
          ? 'Griffin-3.0.0-beta.2-mac-x64.dmg'
          : 'Griffin-3.0.0-beta.2-linux-amd64.deb';
    const betaRelease = makeReleasePayload('v3.0.0-beta.2', assetName, bytes, true);

    state.fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([betaRelease]), { status: 200 }));
    await checkForUpdate();

    // Block `updates` directory creation by placing a regular file where the directory must be created.
    writeFileSync(join(state.userDataDir, 'updates'), 'not-a-directory');
    let capturedSignal: AbortSignal | undefined;
    let bodyCancelled = false;
    state.fetchMock.mockImplementationOnce(async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    });

    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('failed');
    expect(capturedSignal?.aborted).toBe(true);
    expect(bodyCancelled).toBe(true);
  });

  it('allows GitHub Asset CDN on redirects only, never as initial URL (B5)', async () => {
    const bytes = new Uint8Array([7, 8, 9, 10]);
    const assetName =
      process.platform === 'win32'
        ? 'Griffin-3.0.0-beta.2-windows-x64-setup.exe'
        : process.platform === 'darwin'
          ? 'Griffin-3.0.0-beta.2-mac-x64.dmg'
          : 'Griffin-3.0.0-beta.2-linux-amd64.deb';
    const betaRelease = makeReleasePayload('v3.0.0-beta.2', assetName, bytes, true);

    state.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify([betaRelease]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/github-production-release-asset/file.exe' },
        }),
      )
      .mockResolvedValueOnce(streamResponse([bytes]));

    await checkForUpdate();
    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('ready');
    expect(state.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('waits for spawn confirmation before calling app.quit() and preserves app + failed retry state on spawn error (B11)', async () => {
    if (process.platform !== 'win32') return;
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const assetName = 'Griffin-3.0.0-beta.2-windows-x64-setup.exe';
    const betaRelease = makeReleasePayload('v3.0.0-beta.2', assetName, bytes, true);

    state.fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify([betaRelease]), { status: 200 }))
      .mockResolvedValueOnce(streamResponse([bytes]));

    await checkForUpdate();
    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('ready');

    state.isPackaged = true;

    // 1) Async spawn 'error' event -> must NOT quit app, must set failed state for Retry, no unhandled error
    const failingChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
    state.spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => failingChild.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })));
      return failingChild;
    });
    expect(await install()).toBe(false);
    expect(state.quit).not.toHaveBeenCalled();
    expect(failingChild.unref).not.toHaveBeenCalled();
    expect(getUpdateSnapshotForTest().download.state).toBe('failed');

    // 2) Re-download and succeed on 'spawn' -> calls unref() and app.quit()
    state.fetchMock.mockResolvedValueOnce(streamResponse([bytes]));
    await startDownload();
    const okChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
    state.spawnMock.mockImplementationOnce(() => {
      queueMicrotask(() => okChild.emit('spawn'));
      return okChild;
    });
    expect(await install()).toBe(true);
    expect(okChild.unref).toHaveBeenCalledTimes(1);
    expect(state.quit).toHaveBeenCalledTimes(1);
  });
});
