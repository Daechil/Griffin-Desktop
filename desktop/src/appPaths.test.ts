import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  isPackaged: true,
  musicDir: 'C:\\Users\\Test\\Music',
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return state.isPackaged;
    },
    getPath: (name: string) => (name === 'music' ? state.musicDir : 'C:\\Users\\Test\\Data'),
  },
}));

const { appRoot, assertValidMusicDirAtStartup, isDevPaths, parseMusicDirArg } = await import('./appPaths');

describe('appPaths packaged dev-mode guard (B3)', () => {
  const originalArgv = process.argv.slice();

  afterEach(() => {
    process.argv = originalArgv.slice();
    state.isPackaged = true;
  });

  it('ignores --dev in packaged builds so settings and downloads stay in the release Music/Griffin folder', () => {
    state.isPackaged = true;
    process.argv = ['Griffin.exe', '--dev'];
    expect(isDevPaths()).toBe(false);
    expect(appRoot()).toBe(join(state.musicDir, 'Griffin'));
  });

  it('uses Music/Griffin-Dev only when unpackaged and launched with --dev', () => {
    state.isPackaged = false;
    process.argv = ['electron.exe', '.', '--dev'];
    expect(isDevPaths()).toBe(true);
    expect(appRoot()).toBe(join(state.musicDir, 'Griffin-Dev'));

    process.argv = ['electron.exe', '.'];
    expect(isDevPaths()).toBe(false);
    expect(appRoot()).toBe(join(state.musicDir, 'Griffin'));
  });
});

describe('appRoot --music-dir override', () => {
  const originalArgv = process.argv.slice();
  afterEach(() => {
    process.argv = originalArgv.slice();
  });

  it('redirects the app folder to an absolute --music-dir', () => {
    const dir = resolve('isolated-music');
    process.argv = ['Griffin.exe', `--music-dir=${dir}`];
    expect(appRoot()).toBe(join(dir, 'Griffin'));
  });

  it('accepts Windows drive-root and UNC paths, and POSIX absolute paths on non-Windows', () => {
    expect(parseMusicDirArg(['Griffin.exe', '--music-dir=C:\\Isolated\\Music'], 'win32')).toBe('C:\\Isolated\\Music');
    expect(parseMusicDirArg(['Griffin.exe', '--music-dir=D:/Isolated/Music'], 'win32')).toBe('D:/Isolated/Music');
    expect(parseMusicDirArg(['Griffin.exe', '--music-dir=\\\\fileserver\\share\\music'], 'win32')).toBe(
      '\\\\fileserver\\share\\music',
    );
    expect(parseMusicDirArg(['griffin', '--music-dir=/tmp/isolated-music'], 'linux')).toBe('/tmp/isolated-music');
    expect(parseMusicDirArg(['Griffin.exe'], 'win32')).toBeNull();
  });

  it.each([
    '--music-dir=relative\\music',
    '--music-dir=',
    '--music-dir',
    '--music-dir=\\drive-relative',
    '--music-dir=/posix-style-on-win',
    '--music-dir=C:drive-relative',
    '--music-dir=\\\\server-only',
  ])('refuses %s on Windows instead of silently using the real Music folder', (arg) => {
    expect(() => parseMusicDirArg(['Griffin.exe', arg], 'win32')).toThrow(/--music-dir/);
  });

  it('logs one clear line and exits non-zero at startup when --music-dir is invalid', () => {
    const logError = vi.fn();
    const exit = vi.fn();
    const ok = assertValidMusicDirAtStartup(['Griffin.exe', '--music-dir=relative\\music'], { logError, exit }, 'win32');
    expect(ok).toBe(false);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0]?.[0]).toMatch(/--music-dir/);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('does not log or exit at startup when --music-dir is absent or valid', () => {
    const logError = vi.fn();
    const exit = vi.fn();
    expect(assertValidMusicDirAtStartup(['Griffin.exe'], { logError, exit }, 'win32')).toBe(true);
    expect(assertValidMusicDirAtStartup(['Griffin.exe', '--music-dir=C:\\Isolated'], { logError, exit }, 'win32')).toBe(
      true,
    );
    expect(logError).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});
