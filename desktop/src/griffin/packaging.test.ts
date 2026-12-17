import { execFileSync } from 'node:child_process';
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

    // A1 + B10: customCheckAppRunning for v3 exact-path & PID check (outside BUILD_UNINSTALLER so uninstaller uses it too)
    const customCheckIdx = nsh.indexOf('!macro customCheckAppRunning');
    const uninstGuardIdx = nsh.indexOf('!ifndef BUILD_UNINSTALLER');
    expect(customCheckIdx).toBeGreaterThan(-1);
    expect(uninstGuardIdx).toBeGreaterThan(customCheckIdx);
    expect(nsh).toContain('GRIFFIN_TARGET_EXE');
    expect(nsh).toContain('$INSTDIR\\${APP_EXECUTABLE_FILENAME}');
    expect(nsh).toContain('[string]::Equals([IO.Path]::GetFullPath(');

    // Verify customCheckAppRunning stack balance & SetEnvironmentVariableW return check
    const checkMacroEnd = nsh.indexOf('!macroend', customCheckIdx);
    const checkMacroBody = nsh.slice(customCheckIdx, checkMacroEnd);
    expect(checkMacroBody).toContain('SetEnvironmentVariableW(w "GRIFFIN_TARGET_EXE", w r0) i .r2');
    expect(checkMacroBody).toContain('$2 == 0');
    expect(checkMacroBody).toContain('checkAppRunningAbort_${_GRIFFIN_CHECK_ID}:');
    expect(checkMacroBody).toContain('checkAppRunningDone_${_GRIFFIN_CHECK_ID}:');
    const checkPushes = checkMacroBody.match(/^\s*Push\s+\$/gm)?.length ?? 0;
    const checkAbortLabel = 'checkAppRunningAbort_${_GRIFFIN_CHECK_ID}:';
    const checkDoneLabel = 'checkAppRunningDone_${_GRIFFIN_CHECK_ID}:';
    const checkAbortPops =
      checkMacroBody
        .slice(checkMacroBody.indexOf(checkAbortLabel), checkMacroBody.indexOf(checkDoneLabel))
        .match(/^\s*Pop\s+\$/gm)?.length ?? 0;
    const checkDonePops =
      checkMacroBody.slice(checkMacroBody.indexOf(checkDoneLabel)).match(/^\s*Pop\s+\$/gm)?.length ?? 0;
    expect(checkAbortPops).toBe(checkPushes);
    expect(checkDonePops).toBe(checkPushes);

    // A1 + B10: scoped PowerShell Win32_Process probe/close (no cmd /C pipe, no broad taskkill /F /T /IM)
    const closeIdx = nsh.indexOf('!insertmacro closeRunningLegacyGriffin');
    const msiexecIdx = nsh.indexOf('msiexec.exe');
    expect(closeIdx).toBeGreaterThan(-1);
    expect(msiexecIdx).toBeGreaterThan(closeIdx);
    const nshCode = nsh
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith(';'))
      .join('\n');
    expect(nshCode).not.toContain('cmd.exe');
    expect(nshCode).not.toContain('tasklist.exe');
    expect(nshCode).not.toContain('findstr.exe');
    expect(nshCode).not.toMatch(/taskkill(?:\.exe)?[^\n]*\/T/i);
    expect(nsh).toContain('MsiGetProductInfoW');
    expect(nsh).toContain('InstallLocation');
    expect(nsh).toContain('INSTALLDIR');
    // A1: distinguish ERROR_UNKNOWN_PROPERTY (1608) from real MSI errors & verify default exe exists before fallback
    expect(nsh).toContain('$1 == 1608');
    expect(nsh).toContain('${FileExists} "$LOCALAPPDATA\\Griffin\\${OLD_DESKTOP_EXE}"');
    expect(nsh).toContain('SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", w r5) i .r3');
    expect(nsh).toContain('GRIFFIN_LEGACY_DIR');
    expect(nsh).toContain('Win32_Process');
    expect(nsh).toContain('CloseMainWindow');
    expect(nsh).toContain('Stop-Process -Id');
    expect(nsh).toContain('${Silent}');
    // Exit code distinction: 0 = not running, 10 = running, anything else = probe failed (retry/abort)
    expect(nsh).toContain('$3 == 0');
    expect(nsh).toContain('$3 != 10');

    // B10 + P2-6: NSIS_MAX_STRLEN batching/truncation guard, ERROR_NO_MORE_ITEMS (259), balanced stack on abort & done
    expect(nsh).toContain('${NSIS_MAX_STRLEN}');
    expect(nsh).toContain('StrLen $3 $4');
    expect(nsh).toContain('StrLen $5 $0');
    expect(nsh).toContain('$3 > $6');
    expect(nsh).toContain('MsiEnumRelatedProductsW(w "${OLD_DESKTOP_UPGRADE_CODE}", i 0, i r2, w .r0) i .r1');
    expect(nsh).toContain('$1 == 259');
    expect(nsh).toContain('removeLegacyAbort_${_GRIFFIN_REMOVE_ID}:');
    expect(nsh).toContain('removeLegacyDone_${_GRIFFIN_REMOVE_ID}:');
    const removeMacroStart = nsh.indexOf('!macro removeOldDesktopApp');
    const removeMacroEnd = nsh.indexOf('!macroend', removeMacroStart);
    const removeMacroBody = nsh.slice(removeMacroStart, removeMacroEnd);
    const removePushes = removeMacroBody.match(/^\s*Push\s+\$/gm)?.length ?? 0;
    const removeAbortLabel = 'removeLegacyAbort_${_GRIFFIN_REMOVE_ID}:';
    const removeDoneLabel = 'removeLegacyDone_${_GRIFFIN_REMOVE_ID}:';
    const removeAbortPops =
      removeMacroBody
        .slice(removeMacroBody.indexOf(removeAbortLabel), removeMacroBody.indexOf(removeDoneLabel))
        .match(/^\s*Pop\s+\$/gm)?.length ?? 0;
    const removeDonePops =
      removeMacroBody.slice(removeMacroBody.indexOf(removeDoneLabel)).match(/^\s*Pop\s+\$/gm)?.length ?? 0;
    expect(removePushes).toBeGreaterThanOrEqual(7);
    expect(removeAbortPops).toBe(removePushes);
    expect(removeDonePops).toBe(removePushes);
    // closeRunningLegacyGriffin must never call Abort directly (always pops its own stack and returns status in $1)
    const closeMacroStart = nsh.indexOf('!macro closeRunningLegacyGriffin');
    const closeMacroEnd = nsh.indexOf('!macroend', closeMacroStart);
    const closeMacroBody = nsh.slice(closeMacroStart, closeMacroEnd);
    expect(closeMacroBody).not.toMatch(/^\s*Abort\b/m);
    const closePushes = closeMacroBody.match(/^\s*Push\s+\$/gm)?.length ?? 0;
    const closeNsExecs = closeMacroBody.match(/^\s*nsExec::Exec\b/gm)?.length ?? 0;
    const closePops = closeMacroBody.match(/^\s*Pop\s+\$/gm)?.length ?? 0;
    // Every Push and every nsExec::Exec result is balanced by a Pop on the single exit path.
    expect(closePushes + closeNsExecs).toBe(closePops);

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

  it('empirically verifies installer.nsh PowerShell legacy process-probe quoting and exit codes (0 / 10 / 2) on Windows (A1)', () => {
    if (process.platform !== 'win32') return;
    const nsh = readFileSync(join(desktopRoot, 'build', 'installer.nsh'), 'utf8');
    const probeMatch = /!define _GRIFFIN_PS_PROBE "([^"]+)"/.exec(nsh);
    expect(probeMatch).not.toBeNull();
    // Simulate NSIS compile-time expansion: $$ -> $ and ${OLD_DESKTOP_EXE} -> target exe name
    const baseScript = probeMatch![1]!.replace(/\$\$/g, '$');
    const psExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

    const runProbe = (exeName: string, legacyDir: string | undefined): number => {
      const cmd = baseScript.replace(/\$\{OLD_DESKTOP_EXE\}/g, exeName);
      const env = { ...process.env };
      if (legacyDir === undefined) delete env.GRIFFIN_LEGACY_DIR;
      else env.GRIFFIN_LEGACY_DIR = legacyDir;
      try {
        execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
          env,
          stdio: 'pipe',
          timeout: 15_000,
        });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? -1;
      }
    };

    // 1) Non-existent directory with spaces & apostrophe -> exit 0 (not running, quoting intact)
    expect(runProbe('Griffin.exe', "C:\\NonExistent\\Griffin Test's Legacy Dir")).toBe(0);

    // 2) Live read-only process (powershell.exe itself) inside its real directory -> exit 10 (running)
    const psDir = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
    expect(runProbe('powershell.exe', psDir)).toBe(10);

    // 3) Live process in a DIFFERENT directory is NOT matched -> exit 0 (other installs untouched)
    expect(runProbe('powershell.exe', 'C:\\NonExistent\\OtherInstallDir')).toBe(0);

    // 4) Missing/empty GRIFFIN_LEGACY_DIR -> exit 2 (probe failed, NOT silently treated as 0)
    expect(runProbe('Griffin.exe', undefined)).toBe(2);
    expect(runProbe('Griffin.exe', '')).toBe(2);

    // 5) Adjacent folder prefix (e.g. v1.0 vs v1) must NEVER match legacy directory boundary
    const psParent = resolve(psDir, '..');
    const truncatedPrefix = psDir.slice(0, -1); // e.g. ...\v1. instead of ...\v1.0
    expect(truncatedPrefix.startsWith(psParent)).toBe(true);
    expect(runProbe('powershell.exe', truncatedPrefix)).toBe(0);
  }, 20_000);

  it('empirically verifies customCheckAppRunning v3 exact-path PowerShell probe exit codes (0 / 10 / 2) on Windows (P1-1 / A1)', () => {
    if (process.platform !== 'win32') return;
    const nsh = readFileSync(join(desktopRoot, 'build', 'installer.nsh'), 'utf8');
    const psDir = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
    const psExe = join(psDir, 'powershell.exe');

    const v3ProbeMatch = /!define _GRIFFIN_V3_PS_PROBE "([^"]+)"/.exec(nsh);
    expect(v3ProbeMatch).not.toBeNull();
    const v3Script = v3ProbeMatch![1]!.replace(/\$\$/g, '$');
    const runV3Probe = (targetExe: string | undefined): number => {
      const env = { ...process.env };
      if (targetExe === undefined) delete env.GRIFFIN_TARGET_EXE;
      else env.GRIFFIN_TARGET_EXE = targetExe;
      try {
        execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', v3Script], {
          env,
          stdio: 'pipe',
          timeout: 15_000,
        });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? -1;
      }
    };

    // Exact live executable path matches -> exit 10
    expect(runV3Probe(psExe)).toBe(10);
    // Different directory with same exe filename -> exit 0 (never matches another install)
    expect(runV3Probe('C:\\NonExistent\\Griffin-Other\\powershell.exe')).toBe(0);
    // Adjacent folder prefix -> exit 0
    expect(runV3Probe(`${psDir}-adjacent\\powershell.exe`)).toBe(0);
    // Missing/empty env var -> exit 2 (fail closed)
    expect(runV3Probe(undefined)).toBe(2);
    expect(runV3Probe('')).toBe(2);
  }, 20_000);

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
