import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';

/** Dev builds (launched with --dev) get their own folder, so they never clobber a release install's data. */
export const DEV = process.argv.includes('--dev');

/** The app's own folder in the user's Music directory. */
export function appRoot(): string {
  // GRIFFIN: keep downloads and config under Music/Griffin (or Music/Griffin-Dev).
  return join(app.getPath('music'), DEV ? GRIFFIN_BRAND.musicDevDirName : GRIFFIN_BRAND.musicDirName);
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