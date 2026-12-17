import { join } from 'node:path';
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

const { appRoot, isDevPaths } = await import('./appPaths');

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
