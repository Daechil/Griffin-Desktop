import { join, resolve } from 'node:path';
import { GRIFFIN_BRAND } from '@bitchord/shared/griffin';

export interface CommandLineLike {
  hasSwitch(name: string): boolean;
  getSwitchValue(name: string): string;
}

export interface ResolveUserDataDirOptions {
  appDataDir: string;
  dev: boolean;
  commandLine: CommandLineLike;
}

/**
 * Resolves Electron's `userData` directory while honoring an explicit non-blank
 * `--user-data-dir` command-line switch (for isolated smoke/E2E profiles).
 * Falls back to `<appData>/<Griffin|Griffin-Dev>` when no explicit switch is provided.
 */
export function resolveUserDataDir({ appDataDir, dev, commandLine }: ResolveUserDataDirOptions): string {
  if (commandLine.hasSwitch('user-data-dir')) {
    const explicit = commandLine.getSwitchValue('user-data-dir').trim();
    if (explicit.length > 0) {
      return resolve(explicit);
    }
  }
  return join(appDataDir, dev ? GRIFFIN_BRAND.musicDevDirName : GRIFFIN_BRAND.appName);
}
