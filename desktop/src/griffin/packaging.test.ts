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
    // P1-12: uppercase canonical MSI upgrade code and corrected %LOCALAPPDATA%\Griffin comment
    expect(nsh).toContain('!define OLD_DESKTOP_UPGRADE_CODE "{AD1992BE-6E7E-40A5-9896-61F3EBC62B19}"');
    expect(nsh).not.toContain('%LOCALAPPDATA%\\BitChord');
    expect(nsh).toContain('%LOCALAPPDATA%\\Griffin');

    // P1-12: close running legacy v2 Griffin.exe before invoking msiexec /x (interactive + /S silent compatible)
    const closeIdx = nsh.indexOf('!insertmacro closeRunningLegacyGriffin');
    const msiexecIdx = nsh.indexOf('msiexec.exe');
    expect(closeIdx).toBeGreaterThan(-1);
    expect(msiexecIdx).toBeGreaterThan(closeIdx);
    expect(nsh).toContain('tasklist.exe');
    expect(nsh).toContain('taskkill.exe');
    expect(nsh).toContain('${Silent}');

    // P1-12: capture ExecWait return code into a register, handle 0 / 1605 / 3010 cleanly, and offer Retry/Cancel or Abort
    expect(nsh).toMatch(/ExecWait\s+'"\$SYSDIR\\msiexec\.exe" \/x \$0 \/qn \/norestart'\s+\$3/);
    expect(nsh).toMatch(/ExecWait\s+'"\$SYSDIR\\msiexec\.exe" \/x \$0 \/passive \/norestart'\s+\$3/);
    expect(nsh).toContain('$3 == 0');
    expect(nsh).toContain('$3 == 1605');
    expect(nsh).toContain('$3 == 3010');
    expect(nsh).toContain('MB_RETRYCANCEL');
    expect(nsh).toContain('Abort');

    const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'windows-release.yml'), 'utf8');
    expect(workflow).toContain('desktop/release/Griffin-${VERSION}-windows-x64-setup.exe');
    expect(workflow).toContain('desktop/out/wasapi_exclusive.node');
  });

  it('extracts v3.0.0-beta.1 tag and non-empty release notes from CHANGELOG.md matching windows-release.yml parser', () => {
    const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'windows-release.yml'), 'utf8');
    const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    const desktopPkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as { version: string };

    // Confirm the workflow uses the exact awk tag/notes extraction rules tested below.
    expect(workflow).toContain("/^## v[0-9]/ { print $2; exit }");
    expect(workflow).toContain("PATTERN='^v[0-9]+\\.[0-9]+\\.[0-9]+-beta\\.[0-9]+$'");
    expect(workflow).toContain('/^##[[:space:]]+/');

    const lines = changelog.split(/\r?\n/);
    // 1) Mirror: awk '{ sub(/\r$/, "") } /^## v[0-9]/ { print $2; exit }' CHANGELOG.md
    const tagHeading = lines.find((line) => /^## v[0-9]/.test(line));
    expect(tagHeading).toBeDefined();
    const extractedTag = tagHeading!.trim().split(/\s+/)[1];
    expect(extractedTag).toBe(`v${desktopPkg.version}`);
    expect(extractedTag).toBe('v3.0.0-beta.1');
    expect(extractedTag).toMatch(/^v[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$/);

    // 2) Mirror: awk -v tag="$TAG" notes extractor
    const noteLines: string[] = [];
    let capture = false;
    for (const line of lines) {
      if (/^##\s+/.test(line)) {
        if (capture) break;
        const token = line.trim().split(/\s+/)[1];
        if (token === extractedTag) {
          capture = true;
          continue;
        }
      }
      if (capture) noteLines.push(line);
    }

    const notes = noteLines.join('\n').trim();
    expect(notes.length).toBeGreaterThan(200);
    // Verify all Phases 0-4 and hardening sections are captured cleanly under the v3.0.0-beta.1 heading.
    expect(notes).toContain('### [기반]');
    expect(notes).toContain('### [매칭]');
    expect(notes).toContain('### [무손실]');
    expect(notes).toContain('### [UI · 현지화]');
    expect(notes).toContain('### [AI 가사]');
    expect(notes).toContain('### [보안 · 패키징]');
    // Korean 해요체 tone check (no formal 합쇼체 endings).
    expect(notes).not.toMatch(/(?:습니다|습니까|하십시오|합니다|됩니다|입니다|드립니다|바랍니다)/);
  });
});
