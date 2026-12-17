; electron-builder's NSIS hooks (it includes build/installer.nsh by default).
;
; This app succeeds the Compose desktop app (desktopApp, 1.7 to 1.8.x, removed
; in e4dd63d8), so installing it replaces that one, as an update would. The old
; app was an MSI with a fixed upgrade code (desktopApp/build.gradle.kts,
; upgradeUuid), so Windows Installer lists every installed version of it
; exactly; nothing else matches. Left in place it would stay in Apps and the
; Start menu next to this one.
;
; It's removed once the user has chosen to install, before this app's files and
; shortcuts are written. If Windows asks for permission to remove it and that's
; declined, the old app stays and this install carries on.

; GRIFFIN: Legacy Griffin Compose v2 MSI upgradeUuid (desktopApp/build.gradle.kts:783, uppercase canonical form).
!define OLD_DESKTOP_UPGRADE_CODE "{AD1992BE-6E7E-40A5-9896-61F3EBC62B19}"
!define OLD_DESKTOP_EXE "Griffin.exe"

; GRIFFIN: Ensure any running legacy v2 Griffin.exe (including tray-only JRE process) scoped
; strictly to the legacy v2 install directory is closed before invoking msiexec /x so locked DLLs
; do not break MSI removal or leave duplicate installs.
; - Uses PowerShell Win32_Process scoped by executable path under GRIFFIN_LEGACY_DIR (no cmd /C
;   quoting/pipe fragility and no broad taskkill /F /T /IM that could kill child installers or
;   unrelated installs).
; - Distinguishes exit 0 (not running), exit 10 (running), and any other code (probe failed ->
;   retry/abort instead of silently continuing into msiexec).
; - Never calls Abort directly; sets $1 (0 = ok, 1 = abort) and restores its own stack pushes.
!define _GRIFFIN_PS_PROBE "$$ErrorActionPreference='Stop'; try { $$d=$$env:GRIFFIN_LEGACY_DIR; if (-not $$d -or $$d.Trim().Length -lt 4) { exit 2 }; $$p=[IO.Path]::GetFullPath($$d).TrimEnd('\')+'\'; $$ps=@(Get-CimInstance -ClassName Win32_Process -Filter 'Name=''${OLD_DESKTOP_EXE}''' -ErrorAction Stop); $$found=$$false; foreach ($$x in $$ps) { if (-not $$x.ExecutablePath) { exit 3 }; if ([IO.Path]::GetFullPath($$x.ExecutablePath).StartsWith($$p, [StringComparison]::OrdinalIgnoreCase)) { $$found=$$true } }; if ($$found) { exit 10 } else { exit 0 } } catch { exit 2 }"
!define _GRIFFIN_PS_GRACEFUL "$$ErrorActionPreference='Stop'; try { $$d=$$env:GRIFFIN_LEGACY_DIR; if (-not $$d -or $$d.Trim().Length -lt 4) { exit 2 }; $$p=[IO.Path]::GetFullPath($$d).TrimEnd('\')+'\'; $$ps=@(Get-CimInstance -ClassName Win32_Process -Filter 'Name=''${OLD_DESKTOP_EXE}''' -ErrorAction Stop); foreach ($$x in $$ps) { if (-not $$x.ExecutablePath) { exit 3 }; if ([IO.Path]::GetFullPath($$x.ExecutablePath).StartsWith($$p, [StringComparison]::OrdinalIgnoreCase)) { $$proc=Get-Process -Id $$x.ProcessId -ErrorAction SilentlyContinue; if ($$proc) { [void]$$proc.CloseMainWindow() } } }; exit 0 } catch { exit 2 }"
!define _GRIFFIN_PS_FORCE "$$ErrorActionPreference='Stop'; try { $$d=$$env:GRIFFIN_LEGACY_DIR; if (-not $$d -or $$d.Trim().Length -lt 4) { exit 2 }; $$p=[IO.Path]::GetFullPath($$d).TrimEnd('\')+'\'; $$ps=@(Get-CimInstance -ClassName Win32_Process -Filter 'Name=''${OLD_DESKTOP_EXE}''' -ErrorAction Stop); foreach ($$x in $$ps) { if (-not $$x.ExecutablePath) { exit 3 }; if ([IO.Path]::GetFullPath($$x.ExecutablePath).StartsWith($$p, [StringComparison]::OrdinalIgnoreCase)) { Stop-Process -Id $$x.ProcessId -Force -ErrorAction SilentlyContinue } }; exit 0 } catch { exit 2 }"

!macro closeRunningLegacyGriffin
  !define _GRIFFIN_CLOSE_ID ${__LINE__}
  Push $3
  Push $4
  StrCpy $1 0
  StrCpy $4 0
  ; Pass legacy install directory via environment variable to avoid shell quoting/escaping issues.
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", w r5)'
  ${Do}
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_PROBE}"`
    Pop $3
    ${If} $3 == 0
      ; Confirmed: no legacy v2 Griffin.exe running under the legacy install directory.
      StrCpy $1 0
      ${Break}
    ${EndIf}
    ${If} $3 != 10
      ; Probe failed or could not inspect executable path: never silently proceed into msiexec /x.
      DetailPrint "Could not verify whether legacy Griffin is running (probe exit code: $3)."
      ${If} ${Silent}
        StrCpy $1 1
        ${Break}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not check whether Griffin is currently running (code $3).$\r$\n$\r$\nPlease close Griffin (including the system tray icon) and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY closeLegacyProbeRetry_${_GRIFFIN_CLOSE_ID}
      StrCpy $1 1
      ${Break}
      closeLegacyProbeRetry_${_GRIFFIN_CLOSE_ID}:
      ${Continue}
    ${EndIf}

    ; Exit code 10: running legacy v2 Griffin.exe confirmed inside legacy install directory.
    ${If} $4 == 0
      DetailPrint "Closing running Griffin before removing the previous version..."
      ${IfNot} ${Silent}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "Griffin is currently running and must be closed before removing the previous version.$\r$\n$\r$\nClick OK to close Griffin and continue, or Cancel to abort." /SD IDOK IDOK closeLegacyProceed_${_GRIFFIN_CLOSE_ID}
        StrCpy $1 1
        ${Break}
        closeLegacyProceed_${_GRIFFIN_CLOSE_ID}:
      ${EndIf}
      ; Request graceful exit first (CloseMainWindow on scoped PIDs only) so v2 can flush state cleanly.
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_GRACEFUL}"`
      Pop $3
      Sleep 1500
    ${Else}
      ; Still running (e.g., hidden in tray on WM_CLOSE): terminate scoped PIDs ONLY (never /T process tree).
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_FORCE}"`
      Pop $3
      Sleep 1500
    ${EndIf}

    IntOp $4 $4 + 1
    ${If} $4 >= 3
      ; Re-verify exit / no lock before deciding whether to continue or prompt Retry/Cancel.
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_PROBE}"`
      Pop $3
      ${If} $3 == 0
        StrCpy $1 0
        ${Break}
      ${EndIf}
      ${If} ${Silent}
        DetailPrint "Failed to close running Griffin (probe exit code: $3); aborting legacy MSI removal."
        StrCpy $1 1
        ${Break}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Griffin could not be closed automatically (code $3). Please close Griffin (including the system tray icon) and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY closeLegacyRetry_${_GRIFFIN_CLOSE_ID}
      StrCpy $1 1
      ${Break}
      closeLegacyRetry_${_GRIFFIN_CLOSE_ID}:
      StrCpy $4 0
    ${EndIf}
  ${Loop}
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", i 0)'
  Pop $4
  Pop $3
  !undef _GRIFFIN_CLOSE_ID
!macroend

!macro removeOldDesktopApp
  !define _GRIFFIN_REMOVE_ID ${__LINE__}
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6

  ; GRIFFIN (B10): Collect all related MSI product codes first, distinguishing
  ; ERROR_NO_MORE_ITEMS (259) from real enumeration errors and advancing index so
  ; 3010 pending-reboot products never hide subsequent installed versions.
  StrCpy $4 ""
  StrCpy $2 0
  ${Do}
    System::Call 'msi::MsiEnumRelatedProductsW(w "${OLD_DESKTOP_UPGRADE_CODE}", i 0, i r2, w .r0) i .r1'
    ${If} $1 == 259
      ; ERROR_NO_MORE_ITEMS: normal end of enumeration.
      ${Break}
    ${EndIf}
    ${If} $1 != 0
      DetailPrint "Failed to enumerate previous Griffin desktop installations (error $1)."
      ${If} ${Silent}
        Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not check for previous Griffin desktop installations (error $1).$\r$\n$\r$\nClick Retry to try again, or Cancel to abort installation." /SD IDCANCEL IDRETRY removeLegacyEnumRetry_${_GRIFFIN_REMOVE_ID}
      Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
      removeLegacyEnumRetry_${_GRIFFIN_REMOVE_ID}:
      ${Continue}
    ${EndIf}
    ${If} $4 == ""
      StrCpy $4 "$0"
    ${Else}
      StrCpy $4 "$4|$0"
    ${EndIf}
    IntOp $2 $2 + 1
  ${Loop}

  ; Process each collected product code in order.
  ${DoWhile} $4 != ""
    StrCpy $0 ""
    StrCpy $2 0
    ${Do}
      StrCpy $1 $4 1 $2
      ${If} $1 == ""
        StrCpy $0 $4
        StrCpy $4 ""
        ${Break}
      ${EndIf}
      ${If} $1 == "|"
        StrCpy $0 $4 $2
        IntOp $2 $2 + 1
        StrCpy $4 $4 "" $2
        ${Break}
      ${EndIf}
      IntOp $2 $2 + 1
    ${Loop}
    ${If} $0 == ""
      ${Continue}
    ${EndIf}

    ; Resolve this MSI product's install directory (InstallLocation -> INSTALLDIR -> %LOCALAPPDATA%\Griffin).
    StrCpy $5 ""
    StrCpy $6 1023
    System::Call 'msi::MsiGetProductInfoW(w r0, w "InstallLocation", w .r5, *i r6 r6) i .r1'
    ${If} $1 != 0
    ${OrIf} $5 == ""
      StrCpy $5 ""
      StrCpy $6 1023
      System::Call 'msi::MsiGetProductInfoW(w r0, w "INSTALLDIR", w .r5, *i r6 r6) i .r1'
    ${EndIf}
    ${If} $1 != 0
    ${OrIf} $5 == ""
      StrCpy $5 "$LOCALAPPDATA\Griffin"
    ${EndIf}

    ${Do}
      !insertmacro closeRunningLegacyGriffin
      ${If} $1 != 0
        Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
      ${EndIf}
      DetailPrint "Removing the previous Griffin desktop app ($0)"
      ClearErrors
      StrCpy $3 "1"
      ${If} ${Silent}
        ExecWait '"$SYSDIR\msiexec.exe" /x $0 /qn /norestart' $3
      ${Else}
        ExecWait '"$SYSDIR\msiexec.exe" /x $0 /passive /norestart' $3
      ${EndIf}

      ; 0 = ERROR_SUCCESS, 1605 = ERROR_UNKNOWN_PRODUCT (already gone), 3010 = ERROR_SUCCESS_REBOOT_REQUIRED
      ${IfNot} ${Errors}
        ${If} $3 == 0
        ${OrIf} $3 == 1605
          ${Break}
        ${ElseIf} $3 == 3010
          DetailPrint "Previous Griffin desktop app removed (a restart may be needed to finish cleanup)."
          ${Break}
        ${EndIf}
      ${EndIf}

      DetailPrint "Failed to remove the previous Griffin desktop app ($0, exit code $3)."
      ${If} ${Silent}
        Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not remove the previous Griffin desktop app (error $3).$\r$\n$\r$\nPlease close any running Griffin windows and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY removeLegacyRetry_${_GRIFFIN_REMOVE_ID}
      Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
      removeLegacyRetry_${_GRIFFIN_REMOVE_ID}:
    ${Loop}
  ${Loop}

  Goto removeLegacyDone_${_GRIFFIN_REMOVE_ID}

  ; Common abort & exit cleanup labels guarantee 0 stack offset on every exit path (B10).
  removeLegacyAbort_${_GRIFFIN_REMOVE_ID}:
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", i 0)'
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  SetErrorLevel 2
  Abort

  removeLegacyDone_${_GRIFFIN_REMOVE_ID}:
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", i 0)'
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  !undef _GRIFFIN_REMOVE_ID
!macroend

; A section declared here comes before electron-builder's own "install" section, so it
; runs once the user has chosen to install and before any file is written. That
; order matters if this app is installed into the old app's folder
; (%LOCALAPPDATA%\Griffin): the old uninstall deletes that whole folder.
!ifndef BUILD_UNINSTALLER
  !include LogicLib.nsh
  Section "-removeOldDesktopApp"
    !insertmacro removeOldDesktopApp
  SectionEnd
!endif
