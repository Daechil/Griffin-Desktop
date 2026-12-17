import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APP_ORIGIN,
  DEV_ORIGIN,
  isDevModeAllowed,
  isTrustedMainFrameEvent,
  resolvePageOrigin,
} from './ipcSecurity';

const desktopRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

describe('ipcSecurity (P2-1)', () => {
  it('trusts dev-mode localhost ONLY when unpackaged with --dev', () => {
    expect(isDevModeAllowed(false, ['electron', '--dev'])).toBe(true);
    expect(resolvePageOrigin(false, ['electron', '--dev'])).toBe(DEV_ORIGIN);

    // Packaged app MUST ignore --dev and stay locked to app://bitchord
    expect(isDevModeAllowed(true, ['Griffin.exe', '--dev'])).toBe(false);
    expect(resolvePageOrigin(true, ['Griffin.exe', '--dev'])).toBe(APP_ORIGIN);

    // Unpackaged without --dev stays on app://bitchord
    expect(isDevModeAllowed(false, ['electron'])).toBe(false);
    expect(resolvePageOrigin(false, ['electron'])).toBe(APP_ORIGIN);
  });

  it('requires live mainWindow, exact mainFrame identity, and trusted origin for privileged IPC', () => {
    const mainFrame = { url: `${APP_ORIGIN}/settings` };
    const subFrame = { url: `${APP_ORIGIN}/embed` };
    const foreignFrame = { url: `${DEV_ORIGIN}/` };
    const webContents = { mainFrame };
    const mainWin = {
      isDestroyed: () => false,
      webContents,
    };

    // Valid main frame at APP_ORIGIN
    expect(isTrustedMainFrameEvent({ sender: webContents, senderFrame: mainFrame }, mainWin, APP_ORIGIN)).toBe(true);

    // Same-origin subframe MUST be rejected
    expect(isTrustedMainFrameEvent({ sender: webContents, senderFrame: subFrame }, mainWin, APP_ORIGIN)).toBe(false);

    // Missing senderFrame or foreign origin MUST be rejected
    expect(isTrustedMainFrameEvent({ sender: webContents, senderFrame: null }, mainWin, APP_ORIGIN)).toBe(false);
    expect(isTrustedMainFrameEvent({ sender: webContents, senderFrame: foreignFrame }, mainWin, APP_ORIGIN)).toBe(false);

    // Foreign WebContents or destroyed window MUST be rejected
    expect(isTrustedMainFrameEvent({ sender: {}, senderFrame: mainFrame }, mainWin, APP_ORIGIN)).toBe(false);
    expect(
      isTrustedMainFrameEvent(
        { sender: webContents, senderFrame: mainFrame },
        { isDestroyed: () => true, webContents },
        APP_ORIGIN,
      ),
    ).toBe(false);
    expect(isTrustedMainFrameEvent({ sender: webContents, senderFrame: mainFrame }, null, APP_ORIGIN)).toBe(false);
  });

  it('annotates upstream desktop/src/browserShim.ts modifications with // GRIFFIN: markers', () => {
    const browserShim = readFileSync(join(desktopRoot, 'src', 'browserShim.ts'), 'utf8');
    expect(browserShim).toContain('// GRIFFIN:');
  });
});
