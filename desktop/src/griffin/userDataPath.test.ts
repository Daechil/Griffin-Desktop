import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';
import { resolveUserDataDir, type CommandLineLike } from './userDataPath';

function makeCommandLine(switches: Record<string, string | undefined>): CommandLineLike {
  return {
    hasSwitch: (name: string) => Object.prototype.hasOwnProperty.call(switches, name),
    getSwitchValue: (name: string) => switches[name] ?? '',
  };
}

describe('resolveUserDataDir', () => {
  const appDataDir = join('C:', 'Users', 'TestUser', 'AppData', 'Roaming');

  it('defaults to <appData>/Griffin in production mode when --user-data-dir is absent', () => {
    const dir = resolveUserDataDir({
      appDataDir,
      dev: false,
      commandLine: makeCommandLine({}),
    });
    expect(dir).toBe(join(appDataDir, GRIFFIN_BRAND.appName));
  });

  it('defaults to <appData>/Griffin-Dev in dev mode when --user-data-dir is absent', () => {
    const dir = resolveUserDataDir({
      appDataDir,
      dev: true,
      commandLine: makeCommandLine({}),
    });
    expect(dir).toBe(join(appDataDir, GRIFFIN_BRAND.musicDevDirName));
  });

  it('preserves explicit --user-data-dir override in both prod and dev modes', () => {
    const explicit = join('C:', 'Temp', 'griffin-smoke-profile');
    expect(
      resolveUserDataDir({
        appDataDir,
        dev: false,
        commandLine: makeCommandLine({ 'user-data-dir': explicit }),
      }),
    ).toBe(resolve(explicit));

    expect(
      resolveUserDataDir({
        appDataDir,
        dev: true,
        commandLine: makeCommandLine({ 'user-data-dir': `  ${explicit}  ` }),
      }),
    ).toBe(resolve(explicit));
  });

  it('falls back to default appData directory when --user-data-dir is blank or whitespace-only', () => {
    expect(
      resolveUserDataDir({
        appDataDir,
        dev: false,
        commandLine: makeCommandLine({ 'user-data-dir': '' }),
      }),
    ).toBe(join(appDataDir, GRIFFIN_BRAND.appName));

    expect(
      resolveUserDataDir({
        appDataDir,
        dev: true,
        commandLine: makeCommandLine({ 'user-data-dir': '   \t  ' }),
      }),
    ).toBe(join(appDataDir, GRIFFIN_BRAND.musicDevDirName));
  });
});
