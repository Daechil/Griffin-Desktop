import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
// GRIFFIN: reuse packaged dev-mode guard so --dev cannot redirect paths in packaged builds (B3).
import { isDevModeAllowed } from './griffin/ipcSecurity';

/** Dev builds (launched with --dev while unpackaged) get their own folder, so they never clobber a release install's data. */
export function isDevPaths(): boolean {
  // GRIFFIN: reject --dev in packaged builds (B3).
  return isDevModeAllowed(app.isPackaged, process.argv);
}

export const DEV = isDevPaths();

const MUSIC_DIR_SWITCH = '--music-dir';
const WIN_DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]/;
const WIN_UNC_ROOT_RE = /^\\\\[^\\/]+\\[^\\/]+/;

function isValidMusicDir(dir: string, platform: NodeJS.Platform): boolean {
  if (!dir) return false;
  if (platform === 'win32') return WIN_DRIVE_ROOT_RE.test(dir) || WIN_UNC_ROOT_RE.test(dir);
  return isAbsolute(dir);
}

/**
 * GRIFFIN: parses `--music-dir=<absolute path>` from argv (stopping at `--`).
 * On Windows requires a drive root (`C:\...`) or UNC path (`\\server\share...`).
 * Throws on any malformed switch so we never silently fall back to the real Music folder.
 */
export function parseMusicDirArg(argv: readonly string[], platform: NodeJS.Platform = process.platform): string | null {
  let matched: string | null = null;
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg !== MUSIC_DIR_SWITCH && !arg.startsWith(`${MUSIC_DIR_SWITCH}=`)) continue;
    const dir = arg.slice(MUSIC_DIR_SWITCH.length + 1);
    if (!isValidMusicDir(dir, platform)) {
      const detail = platform === 'win32' ? ' (drive root or UNC on Windows)' : '';
      throw new Error(`${MUSIC_DIR_SWITCH}=<path> needs an absolute path${detail}`);
    }
    matched = dir;
  }
  return matched;
}

/**
 * GRIFFIN: validates `--music-dir` once at startup before any config read/write.
 * Logs one clear error line and exits non-zero if invalid.
 */
export function assertValidMusicDirAtStartup(
  argv: readonly string[] = process.argv,
  io: { logError: (msg: string) => void; exit: (code: number) => void } = {
    logError: (msg) => console.error(msg),
    exit: (code) => {
      app.exit(code);
      process.exit(code);
    },
  },
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    parseMusicDirArg(argv, platform);
    return true;
  } catch (error) {
    io.logError(`${GRIFFIN_BRAND.appName}: ${error instanceof Error ? error.message : String(error)}`);
    io.exit(1);
    return false;
  }
}

function musicDir(): string {
  return parseMusicDirArg(process.argv) ?? app.getPath('music');
}

/** The app's own folder in the user's Music directory. */
export function appRoot(): string {
  // GRIFFIN: keep downloads and config under Music/Griffin (or Music/Griffin-Dev when unpackaged + --dev).
  return join(musicDir(), isDevPaths() ? GRIFFIN_BRAND.musicDevDirName : GRIFFIN_BRAND.musicDirName);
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

// GRIFFIN: upstream BitChord-PC 4533ab34 (atomic writes & userData/config fallback when Music folder is blocked)
/** Writes [content] atomically via a sibling temp file, cleaning up the temp file on failure. */
export function writeFileAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Ignore cleanup failure when the folder itself is blocked.
    }
    throw error;
  }
}

function configPaths(fileName: string): string[] {
  const primary = join(appRoot(), 'config', fileName);
  const fallback = join(app.getPath('userData'), 'config', fileName);
  return primary === fallback ? [primary] : [primary, fallback];
}

// GRIFFIN: tells a missing config file from a damaged one, which readConfigJson cannot.
/** Whether [fileName] is in either config folder, readable or not. */
export function configJsonExists(fileName: string): boolean {
  return configPaths(fileName).some((file) => existsSync(file));
}

/** Reads [fileName] from `Music/Griffin/config` or the `userData/config` fallback, picking the newer copy. */
export function readConfigJson(fileName: string): unknown {
  let newest: { mtimeMs: number; value: unknown } | undefined;
  for (const file of configPaths(fileName)) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      const mtimeMs = statSync(file).mtimeMs;
      if (!newest || mtimeMs > newest.mtimeMs) newest = { mtimeMs, value };
    } catch {
      // Missing, unreadable, or corrupt — check the next location.
    }
  }
  return newest?.value;
}

/**
 * Writes [data] as JSON to `Music/Griffin/config/[fileName]`, falling back to
 * `userData/config/[fileName]` when the Music folder is blocked (e.g. Windows
 * Controlled Folder Access). Logs instead of throwing into timer callbacks.
 * Returns `true` when either location persisted successfully, `false` otherwise (P3-2).
 */
export function writeConfigJson(fileName: string, data: unknown): boolean {
  const payload = JSON.stringify(data, null, 2);
  let lastError: unknown;
  for (const file of configPaths(fileName)) {
    try {
      writeFileAtomic(file, payload);
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  console.error(`${GRIFFIN_BRAND.appName}: failed saving ${fileName}`, lastError);
  return false;
}