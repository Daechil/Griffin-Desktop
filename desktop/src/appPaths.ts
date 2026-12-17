import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
// GRIFFIN: reuse packaged dev-mode guard so --dev cannot redirect paths in packaged builds (B3).
import { isDevModeAllowed } from './griffin/ipcSecurity';

/** Dev builds (launched with --dev while unpackaged) get their own folder, so they never clobber a release install's data. */
export function isDevPaths(): boolean {
  // GRIFFIN: reject --dev in packaged builds (B3).
  return isDevModeAllowed(app.isPackaged, process.argv);
}

export const DEV = isDevPaths();

/** The app's own folder in the user's Music directory. */
export function appRoot(): string {
  // GRIFFIN: keep downloads and config under Music/Griffin (or Music/Griffin-Dev when unpackaged + --dev).
  return join(app.getPath('music'), isDevPaths() ? GRIFFIN_BRAND.musicDevDirName : GRIFFIN_BRAND.musicDirName);
}

/** The subfolders created inside it on first run. */
export const APP_SUBFOLDERS = ['cache', 'config', 'thumbnails', 'songs', 'lyrics'] as const;

/** Creates the app folder and its subfolders. Returns the root path. */
export function ensureAppFolders(): string {
  const root = appRoot();
  mkdirSync(root, { recursive: true });
  for (const name of APP_SUBFOLDERS) mkdirSync(join(root, name), { recursive: true });
  return root;
}