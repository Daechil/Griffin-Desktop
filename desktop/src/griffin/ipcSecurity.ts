/**
 * Main-process IPC origin, main-frame, and dev-mode security guards (P2-1).
 * Kept free of Electron runtime imports so it can be unit-tested directly under Vitest.
 */

export const APP_SCHEME = 'app';
export const APP_ORIGIN = `${APP_SCHEME}://bitchord`;
export const DEV_ORIGIN = 'http://localhost:5173';

/** `scheme://host[:port]`. Node's URL calls a custom scheme's origin "null", so it's built by hand. */
export function originOf(url: string | undefined): string | null {
  try {
    const { protocol, host } = new URL(url ?? '');
    return `${protocol}//${host}`;
  } catch {
    return null;
  }
}

/** Dev-mode localhost origin is trusted ONLY when the Electron binary is unpackaged. */
export function isDevModeAllowed(isPackaged: boolean, argv: readonly string[]): boolean {
  return !isPackaged && argv.includes('--dev');
}

export function resolvePageOrigin(isPackaged: boolean, argv: readonly string[]): string {
  return isDevModeAllowed(isPackaged, argv) ? DEV_ORIGIN : APP_ORIGIN;
}

export interface MainFrameSenderLike {
  sender: unknown;
  senderFrame?: { url?: string } | null;
}

export interface MainWindowLike {
  isDestroyed(): boolean;
  webContents: {
    mainFrame?: unknown;
  };
}

/**
 * Verifies that a privileged IPC event originates from the live main window's
 * top-level main frame at the expected trusted page origin (never a subframe or foreign window).
 */
export function isTrustedMainFrameEvent(
  event: MainFrameSenderLike,
  mainWin: MainWindowLike | null,
  expectedOrigin: string,
): boolean {
  if (!mainWin || mainWin.isDestroyed()) return false;
  if (event.sender !== mainWin.webContents) return false;
  const mainFrame = mainWin.webContents.mainFrame;
  if (!event.senderFrame || !mainFrame || event.senderFrame !== mainFrame) return false;
  return originOf(event.senderFrame.url) === expectedOrigin;
}
