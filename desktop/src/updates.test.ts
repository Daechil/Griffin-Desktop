import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userDataDir: '',
  appVersion: '3.0.0-beta.1',
  isPackaged: false,
  betaUpdates: true,
  fetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  showItemInFolder: vi.fn(),
  openPath: vi.fn(),
  quit: vi.fn(),
  betaListeners: new Set<(on: boolean) => void>(),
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
    const readyPath = join(state.userDataDir, 'updates', betaAssetName);
    expect(existsSync(readyPath)).toBe(true);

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
    const targetPath = join(state.userDataDir, 'updates', assetName);
    expect(existsSync(targetPath)).toBe(true);
    expect(new Uint8Array(readFileSync(targetPath))).toEqual(bytes);
  });

  it('prevents emitting ready when cancelled after final chunk read and preserves existing target on failed download (P1-10)', async () => {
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

    // Pre-populate an existing target file to verify it stays intact when a new download fails SHA-256 verification.
    const updatesDir = join(state.userDataDir, 'updates');
    const targetPath = join(updatesDir, assetName);
    state.fetchMock.mockResolvedValueOnce(streamResponse([validBytes]));
    await startDownload();
    expect(readFileSync(targetPath)).toEqual(Buffer.from(validBytes));

    // Re-publish same URL with a DIFFERENT SHA-256 digest (P2-3): must invalidate previous ready state!
    const newExpected = new Uint8Array([5, 6, 7, 8]);
    const updatedRelease = makeReleasePayload('v3.0.0-beta.2', assetName, newExpected, true);
    state.fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([updatedRelease]), { status: 200 }));
    await checkForUpdate();
    expect(getUpdateSnapshotForTest().download.state).toBe('idle');
    expect(getUpdateSnapshotForTest().available?.asset?.sha256).toBe(sha256Of(newExpected));

    // Place a pre-existing target file on disk: a failed download must preserve it until atomic swap succeeds (P1-10)
    writeFileSync(targetPath, validBytes);

    // Download corrupt bytes -> fails SHA-256, and existing target file on disk is still preserved!
    state.fetchMock.mockResolvedValueOnce(streamResponse([corruptBytes]));
    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('failed');
    expect(readFileSync(targetPath)).toEqual(Buffer.from(validBytes));

    // Cancel right as the final read completes (after final data chunk, on EOF pull) -> must NOT transition to ready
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
  });

  it('catches mkdir/WriteStream open errors cleanly without unhandled rejection (P1-10)', async () => {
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
    state.fetchMock.mockResolvedValueOnce(streamResponse([bytes]));

    await startDownload();
    expect(getUpdateSnapshotForTest().download.state).toBe('failed');
  });
});
