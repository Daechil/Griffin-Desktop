import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const desktopRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const repoRoot = resolve(desktopRoot, '..');

describe('Griffin desktop packaging & runtime asset bundling', () => {
  it('bundles out, renderer, icons, unpacked native addon, and GPLv3/OFL licenses in electron-builder.yml', () => {
    const yml = readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8');
    expect(yml).toContain('appId: kr.daechil.griffin.desktop');
    expect(yml).toContain('productName: Griffin');
    expect(yml).toContain('- out/**');
    expect(yml).toContain('- renderer/**');
    expect(yml).toContain('- build/icon.png');
    expect(yml).toContain('- build/tray*.png');
    expect(yml).toContain('asar: true');
    expect(yml).toContain('- out/*.node');
    expect(yml).toContain('from: ../LICENSE');
    expect(yml).toContain('to: LICENSE');
    expect(yml).toContain('from: ../licenses/PRETENDARD_OFL_LICENSE.txt');
    expect(yml).toContain('to: licenses/PRETENDARD_OFL_LICENSE.txt');
    expect(yml).toContain('artifactName: ${productName}-${version}-windows-${arch}-setup.${ext}');

    expect(existsSync(join(repoRoot, 'LICENSE'))).toBe(true);
    expect(existsSync(join(repoRoot, 'licenses', 'PRETENDARD_OFL_LICENSE.txt'))).toBe(true);
    expect(existsSync(join(desktopRoot, 'build', 'icon.png'))).toBe(true);
    expect(existsSync(join(desktopRoot, 'build', 'tray.png'))).toBe(true);
    expect(existsSync(join(desktopRoot, 'build', 'tray@2x.png'))).toBe(true);
    expect(existsSync(join(desktopRoot, 'build', 'tray@3x.png'))).toBe(true);
  });

  it('wires bundled Pretendard fonts from desktop/src/tray.html and copies them in scripts/build.mjs', () => {
    const trayHtml = readFileSync(join(desktopRoot, 'src', 'tray.html'), 'utf8');
    const buildMjs = readFileSync(join(desktopRoot, 'scripts', 'build.mjs'), 'utf8');
    const expectedFonts = [
      'pretendard_regular.ttf',
      'pretendard_medium.ttf',
      'pretendard_semibold.ttf',
      'pretendard_bold.ttf',
    ];
    for (const font of expectedFonts) {
      expect(trayHtml).toContain(`./fonts/${font}`);
      expect(existsSync(join(desktopRoot, 'src', 'fonts', font))).toBe(true);
    }
    expect(buildMjs).toContain('src/tray.html');
    expect(buildMjs).toContain('out/tray.html');
    expect(buildMjs).toContain('src/fonts');
    expect(buildMjs).toContain('out/fonts');
  });

  it('matches legacy Compose v2 MSI upgradeUuid in installer.nsh and Windows release installer naming in CI', () => {
    const nsh = readFileSync(join(desktopRoot, 'build', 'installer.nsh'), 'utf8');
    expect(nsh).toContain('!define OLD_DESKTOP_UPGRADE_CODE "{ad1992be-6e7e-40a5-9896-61f3ebc62b19}"');

    const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'windows-release.yml'), 'utf8');
    expect(workflow).toContain('desktop/release/Griffin-${VERSION}-windows-x64-setup.exe');
    expect(workflow).toContain('desktop/out/wasapi_exclusive.node');
  });
});
