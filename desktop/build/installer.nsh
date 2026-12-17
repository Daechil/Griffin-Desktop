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

; GRIFFIN: Ensure any running legacy v2 Griffin.exe (including tray-only JRE process) is closed
; before invoking msiexec /x so locked DLLs do not break MSI removal or leave duplicate installs.
; Compatible with both interactive and /S silent installations.
!macro closeRunningLegacyGriffin
  !define _GRIFFIN_CLOSE_ID ${__LINE__}
  Push $3
  Push $4
  StrCpy $4 0
  ${Do}
    nsExec::Exec `"$SYSDIR\cmd.exe" /C "$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${OLD_DESKTOP_EXE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${OLD_DESKTOP_EXE}\""`
    Pop $3
    ${If} $3 != 0
      ${Break}
    ${EndIf}

    ${If} $4 == 0
      DetailPrint "Closing running Griffin before removing the previous version..."
      ${IfNot} ${Silent}
        MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "Griffin is currently running and must be closed before removing the previous version.$\r$\n$\r$\nClick OK to close Griffin and continue, or Cancel to abort." /SD IDOK IDOK closeLegacyProceed_${_GRIFFIN_CLOSE_ID}
        Pop $4
        Pop $3
        SetErrorLevel 2
        Abort
        closeLegacyProceed_${_GRIFFIN_CLOSE_ID}:
      ${EndIf}
      ; Request graceful exit first so v2 can flush state cleanly.
      nsExec::Exec `"$SYSDIR\taskkill.exe" /IM "${OLD_DESKTOP_EXE}"`
      Pop $3
      Sleep 1500
    ${Else}
      ; Still running (e.g., hidden in tray on WM_CLOSE): force-close process tree to clear JRE DLL locks.
      nsExec::Exec `"$SYSDIR\taskkill.exe" /F /T /IM "${OLD_DESKTOP_EXE}"`
      Pop $3
      Sleep 1500
    ${EndIf}

    IntOp $4 $4 + 1
    ${If} $4 >= 3
      nsExec::Exec `"$SYSDIR\cmd.exe" /C "$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${OLD_DESKTOP_EXE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${OLD_DESKTOP_EXE}\""`
      Pop $3
      ${If} $3 != 0
        ${Break}
      ${EndIf}
      ${If} ${Silent}
        DetailPrint "Failed to close running Griffin; aborting legacy MSI removal."
        Pop $4
        Pop $3
        SetErrorLevel 2
        Abort
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Griffin could not be closed automatically. Please close Griffin (including the system tray icon) and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY closeLegacyRetry_${_GRIFFIN_CLOSE_ID}
      Pop $4
      Pop $3
      SetErrorLevel 2
      Abort
      closeLegacyRetry_${_GRIFFIN_CLOSE_ID}:
      StrCpy $4 0
    ${EndIf}
  ${Loop}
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
  StrCpy $2 ""
  ${Do}
    ; Index 0 each time: the list shrinks as each version is removed.
    System::Call 'msi::MsiEnumRelatedProductsW(w "${OLD_DESKTOP_UPGRADE_CODE}", i 0, i 0, w .r0) i .r1'
    ${If} $1 != 0
      ${Break}
    ${EndIf}
    ; Guard against repeating the same product code if Windows Installer deferred cleanup (e.g., 3010).
    ${If} $0 == $2
      ${Break}
    ${EndIf}
    StrCpy $2 $0

    ${Do}
      !insertmacro closeRunningLegacyGriffin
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
        Pop $3
        Pop $2
        Pop $1
        Pop $0
        SetErrorLevel 2
        Abort
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not remove the previous Griffin desktop app (error $3).$\r$\n$\r$\nPlease close any running Griffin windows and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY removeLegacyRetry_${_GRIFFIN_REMOVE_ID}
      Pop $3
      Pop $2
      Pop $1
      Pop $0
      SetErrorLevel 2
      Abort
      removeLegacyRetry_${_GRIFFIN_REMOVE_ID}:
    ${Loop}
  ${Loop}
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
