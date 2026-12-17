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

!include LogicLib.nsh

; GRIFFIN: Legacy Griffin Compose v2 MSI upgradeUuid (desktopApp/build.gradle.kts:783, uppercase canonical form).
!define OLD_DESKTOP_UPGRADE_CODE "{AD1992BE-6E7E-40A5-9896-61F3EBC62B19}"
!define OLD_DESKTOP_EXE "Griffin.exe"

; GRIFFIN (P1-1): Prefer native 64-bit PowerShell via WOW64 Sysnative when running from 32-bit NSIS,
; falling back to $SYSDIR on native OS so x64 process checks and MSI lookups are never WOW64-limited.
!macro resolveGriffinPowerShell outVar
  ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    StrCpy ${outVar} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${Else}
    StrCpy ${outVar} "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
!macroend

; GRIFFIN (A1 / P1-1): Exact target-path & PID process check/close for v3 installer & uninstaller.
; Replaces electron-builder's default _CHECK_APP_RUNNING (which prefix-matches $INSTDIR
; and falls back to username+filename taskkill) so adjacent folders or other Griffin installs
; are never matched or terminated. Re-verifies live PID + ExecutablePath + CreationDate via CIM
; Win32_Process directly instead of Get-Process.Path (which returns null for x64 processes in WOW64).
!define _GRIFFIN_V3_PS_PROBE "$$ErrorActionPreference='Stop';try{$$t=$$env:GRIFFIN_TARGET_EXE;if(-not $$t -or $$t.Trim().Length -lt 4){exit 2};$$p=[IO.Path]::GetFullPath($$t);$$n=[IO.Path]::GetFileName($$p);if(-not $$n){exit 2};$$o=[StringComparison]::OrdinalIgnoreCase;$$ps=@(Get-CimInstance Win32_Process -Filter ('Name='''+$$n.Replace('''','''''')+'''') -EA Stop);$$f=$$false;foreach($$x in $$ps){if(-not $$x.ExecutablePath){exit 3};if([string]::Equals([IO.Path]::GetFullPath($$x.ExecutablePath),$$p,$$o)){$$f=$$true}};if($$f){exit 10}else{exit 0}}catch{exit 2}"
!define _GRIFFIN_V3_PS_GRACEFUL "$$ErrorActionPreference='Stop';try{$$t=$$env:GRIFFIN_TARGET_EXE;if(-not $$t -or $$t.Trim().Length -lt 4){exit 2};$$p=[IO.Path]::GetFullPath($$t);$$n=[IO.Path]::GetFileName($$p);if(-not $$n){exit 2};$$o=[StringComparison]::OrdinalIgnoreCase;$$ps=@(Get-CimInstance Win32_Process -Filter ('Name='''+$$n.Replace('''','''''')+'''') -EA Stop);foreach($$x in $$ps){if(-not $$x.ExecutablePath){exit 3};if([string]::Equals([IO.Path]::GetFullPath($$x.ExecutablePath),$$p,$$o) -and $$x.ProcessId -gt 0){$$i=[int]$$x.ProcessId;$$l=Get-CimInstance Win32_Process -Filter ('ProcessId='+$$i) -EA SilentlyContinue;if($$l){if(-not $$l.ExecutablePath){exit 3};if([string]::Equals([IO.Path]::GetFullPath($$l.ExecutablePath),$$p,$$o) -and $$l.CreationDate -eq $$x.CreationDate){$$g=Get-Process -Id $$i -EA SilentlyContinue;if($$g){[void]$$g.CloseMainWindow()}}}}};exit 0}catch{exit 2}"
!define _GRIFFIN_V3_PS_FORCE "$$ErrorActionPreference='Stop';try{$$t=$$env:GRIFFIN_TARGET_EXE;if(-not $$t -or $$t.Trim().Length -lt 4){exit 2};$$p=[IO.Path]::GetFullPath($$t);$$n=[IO.Path]::GetFileName($$p);if(-not $$n){exit 2};$$o=[StringComparison]::OrdinalIgnoreCase;$$ps=@(Get-CimInstance Win32_Process -Filter ('Name='''+$$n.Replace('''','''''')+'''') -EA Stop);foreach($$x in $$ps){if(-not $$x.ExecutablePath){exit 3};if([string]::Equals([IO.Path]::GetFullPath($$x.ExecutablePath),$$p,$$o) -and $$x.ProcessId -gt 0){$$i=[int]$$x.ProcessId;$$l=Get-CimInstance Win32_Process -Filter ('ProcessId='+$$i) -EA SilentlyContinue;if($$l){if(-not $$l.ExecutablePath){exit 3};if([string]::Equals([IO.Path]::GetFullPath($$l.ExecutablePath),$$p,$$o) -and $$l.CreationDate -eq $$x.CreationDate){Stop-Process -Id $$i -Force -EA SilentlyContinue}}}};exit 0}catch{exit 2}"

!macro customCheckAppRunning
  !define _GRIFFIN_CHECK_ID ${__LINE__}
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4

  ${If} ${isUpdated}
    Sleep 300
  ${EndIf}

  !insertmacro resolveGriffinPowerShell $1
  StrCpy $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  StrCpy $4 0
  ${Do}
    System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_TARGET_EXE", w r0) i .r2'
    ${If} $2 == 0
      DetailPrint "Could not pass target executable path to process check."
      ${If} ${Silent}
        Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY checkAppRunningEnvRetry_${_GRIFFIN_CHECK_ID}
      Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
      checkAppRunningEnvRetry_${_GRIFFIN_CHECK_ID}:
      ${Continue}
    ${EndIf}

    nsExec::Exec `"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_V3_PS_PROBE}"`
    Pop $3
    ${If} $3 == 0
      Goto checkAppRunningDone_${_GRIFFIN_CHECK_ID}
    ${EndIf}
    ${If} $3 != 10
      DetailPrint "Could not verify whether ${PRODUCT_NAME} is running at target path (code $3)."
      ${If} ${Silent}
        Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY checkAppRunningProbeRetry_${_GRIFFIN_CHECK_ID}
      Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
      checkAppRunningProbeRetry_${_GRIFFIN_CHECK_ID}:
      ${Continue}
    ${EndIf}

    ${If} $4 == 0
      ${If} ${isUpdated}
        Sleep 1000
      ${Else}
        ${IfNot} ${Silent}
          MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK checkAppRunningProceed_${_GRIFFIN_CHECK_ID}
          Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
          checkAppRunningProceed_${_GRIFFIN_CHECK_ID}:
        ${EndIf}
      ${EndIf}
      DetailPrint "$(appClosing)"
      nsExec::Exec `"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_V3_PS_GRACEFUL}"`
      Pop $3
      Sleep 1000
    ${Else}
      nsExec::Exec `"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_V3_PS_FORCE}"`
      Pop $3
      Sleep 1000
    ${EndIf}

    IntOp $4 $4 + 1
    ${If} $4 >= 3
      nsExec::Exec `"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_V3_PS_PROBE}"`
      Pop $3
      ${If} $3 == 0
        Goto checkAppRunningDone_${_GRIFFIN_CHECK_ID}
      ${EndIf}
      ${If} ${Silent}
        DetailPrint "Failed to close ${PRODUCT_NAME} at target path (code $3)."
        Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY checkAppRunningRetry_${_GRIFFIN_CHECK_ID}
      Goto checkAppRunningAbort_${_GRIFFIN_CHECK_ID}
      checkAppRunningRetry_${_GRIFFIN_CHECK_ID}:
      StrCpy $4 0
    ${EndIf}
  ${Loop}

  checkAppRunningAbort_${_GRIFFIN_CHECK_ID}:
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_TARGET_EXE", i 0)'
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  SetErrorLevel 2
  Quit

  checkAppRunningDone_${_GRIFFIN_CHECK_ID}:
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_TARGET_EXE", i 0)'
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  !undef _GRIFFIN_CHECK_ID
!macroend

; GRIFFIN (P1-2): Product-code-linked MSI install directory resolver.
; Queries only sources explicitly bound to GRIFFIN_MSI_PRODUCT_CODE (WindowsInstaller ProductInfo,
; per-product Uninstall key InstallLocation/DisplayIcon, and LocalPackage/ComponentPath for OLD_DESKTOP_EXE).
; Never guesses %LOCALAPPDATA%\Griffin by FileExists alone.
!define _GRIFFIN_PS_RESOLVE_MSI_DIR "$$ErrorActionPreference='Stop';try{$$p=([string]$$env:GRIFFIN_MSI_PRODUCT_CODE).Trim();if($$p.Length -lt 10){exit 2};$$e='${OLD_DESKTOP_EXE}';function M($$o,$$k,$$a,$$f=4096){$$o.GetType().InvokeMember($$k,$$f,$$null,$$o,$$a)};$$w=New-Object -Com WindowsInstaller.Installer;if((M $$w ProductState @($$p)) -ne 5){exit 1};function O($$d){if($$d){$$f=[IO.Path]::GetFullPath($$d.Trim()).TrimEnd('\');if($$f.Length -ge 4){[Console]::Write($$f);exit 0}}};try{O (M $$w ProductInfo @($$p,'InstallLocation'))}catch{};$$l=M $$w ProductInfo @($$p,'LocalPackage');if($$l){$$q=M (M $$w OpenDatabase @($$l,0) 256) OpenView @('SELECT ComponentId,FileName FROM File,Component WHERE Component_=Component') 256;[void](M $$q Execute $$null 256);while($$r=M $$q Fetch $$null 256){if((M $$r StringData @(2)).Split('|') -contains $$e){$$c=M $$w ComponentPath @($$p,(M $$r StringData @(1)));if($$c -like '[a-z]:\*\'+$$e){O (Split-Path $$c)}}}};exit 1}catch{exit 2}"

; GRIFFIN: Ensure any running legacy v2 Griffin.exe (including tray-only JRE process) scoped
; strictly to the legacy v2 install directory (with trailing backslash boundary) is closed before
; invoking msiexec /x so locked DLLs do not break MSI removal or leave duplicate installs.
; - Uses native 64-bit PowerShell via Sysnative when available and Win32_Process CIM re-verification
;   (no Get-Process.Path, no cmd /C pipe, no broad taskkill /F /T /IM).
; - Distinguishes exit 0 (not running), exit 10 (running), and any other code (probe failed ->
;   retry/abort instead of silently continuing into msiexec).
; - Never calls Abort directly; sets $1 (0 = ok, 1 = abort) and restores its own stack pushes.
!define _GRIFFIN_PS_PROBE "$$ErrorActionPreference='Stop';try{$$d=$$env:GRIFFIN_LEGACY_DIR;if(-not $$d -or $$d.Trim().Length -lt 4){exit 2};$$p=[IO.Path]::GetFullPath($$d).TrimEnd('\')+'\';if($$p.Length -lt 5){exit 2};$$o=[StringComparison]::OrdinalIgnoreCase;$$ps=@(Get-CimInstance Win32_Process -Filter 'Name=''${OLD_DESKTOP_EXE}''' -EA Stop);$$f=$$false;foreach($$x in $$ps){if(-not $$x.ExecutablePath){exit 3};if([IO.Path]::GetFullPath($$x.ExecutablePath).StartsWith($$p,$$o)){$$f=$$true}};if($$f){exit 10}else{exit 0}}catch{exit 2}"
!define _GRIFFIN_PS_GRACEFUL "$$ErrorActionPreference='Stop';try{$$d=$$env:GRIFFIN_LEGACY_DIR;if(-not $$d -or $$d.Trim().Length -lt 4){exit 2};$$p=[IO.Path]::GetFullPath($$d).TrimEnd('\')+'\';if($$p.Length -lt 5){exit 2};$$o=[StringComparison]::OrdinalIgnoreCase;$$ps=@(Get-CimInstance Win32_Process -Filter 'Name=''${OLD_DESKTOP_EXE}''' -EA Stop);foreach($$x in $$ps){if(-not $$x.ExecutablePath){exit 3};if([IO.Path]::GetFullPath($$x.ExecutablePath).StartsWith($$p,$$o) -and $$x.ProcessId -gt 0){$$i=[int]$$x.ProcessId;$$l=Get-CimInstance Win32_Process -Filter ('ProcessId='+$$i) -EA SilentlyContinue;if($$l){if(-not $$l.ExecutablePath){exit 3};if([IO.Path]::GetFullPath($$l.ExecutablePath).StartsWith($$p,$$o) -and $$l.CreationDate -eq $$x.CreationDate){$$g=Get-Process -Id $$i -EA SilentlyContinue;if($$g){[void]$$g.CloseMainWindow()}}}}};exit 0}catch{exit 2}"
!define _GRIFFIN_PS_FORCE "$$ErrorActionPreference='Stop';try{$$d=$$env:GRIFFIN_LEGACY_DIR;if(-not $$d -or $$d.Trim().Length -lt 4){exit 2};$$p=[IO.Path]::GetFullPath($$d).TrimEnd('\')+'\';if($$p.Length -lt 5){exit 2};$$o=[StringComparison]::OrdinalIgnoreCase;$$ps=@(Get-CimInstance Win32_Process -Filter 'Name=''${OLD_DESKTOP_EXE}''' -EA Stop);foreach($$x in $$ps){if(-not $$x.ExecutablePath){exit 3};if([IO.Path]::GetFullPath($$x.ExecutablePath).StartsWith($$p,$$o) -and $$x.ProcessId -gt 0){$$i=[int]$$x.ProcessId;$$l=Get-CimInstance Win32_Process -Filter ('ProcessId='+$$i) -EA SilentlyContinue;if($$l){if(-not $$l.ExecutablePath){exit 3};if([IO.Path]::GetFullPath($$l.ExecutablePath).StartsWith($$p,$$o) -and $$l.CreationDate -eq $$x.CreationDate){Stop-Process -Id $$i -Force -EA SilentlyContinue}}}};exit 0}catch{exit 2}"

!macro closeRunningLegacyGriffin
  !define _GRIFFIN_CLOSE_ID ${__LINE__}
  Push $2
  Push $3
  Push $4
  !insertmacro resolveGriffinPowerShell $2
  StrCpy $1 0
  StrCpy $4 0
  ${Do}
    ; Pass legacy install directory via environment variable to avoid shell quoting/escaping issues.
    System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", w r5) i .r3'
    ${If} $3 == 0
      DetailPrint "Could not pass legacy install directory to process check."
      ${If} ${Silent}
        StrCpy $1 1
        ${Break}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not check whether Griffin is currently running (env error).$\r$\n$\r$\nPlease close Griffin (including the system tray icon) and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY closeLegacyEnvRetry_${_GRIFFIN_CLOSE_ID}
      StrCpy $1 1
      ${Break}
      closeLegacyEnvRetry_${_GRIFFIN_CLOSE_ID}:
      ${Continue}
    ${EndIf}

    nsExec::Exec `"$2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_PROBE}"`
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
      nsExec::Exec `"$2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_GRACEFUL}"`
      Pop $3
      Sleep 1500
    ${Else}
      ; Still running (e.g., hidden in tray on WM_CLOSE): terminate scoped PIDs ONLY (never /T process tree).
      nsExec::Exec `"$2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_FORCE}"`
      Pop $3
      Sleep 1500
    ${EndIf}

    IntOp $4 $4 + 1
    ${If} $4 >= 3
      ; Re-verify exit / no lock before deciding whether to continue or prompt Retry/Cancel.
      nsExec::Exec `"$2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_PROBE}"`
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
  Pop $2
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
  Push $R0
  Push $R1
  Push $R2

  ; GRIFFIN (B10): Collect related MSI product codes in bounded batches guarded against
  ; NSIS_MAX_STRLEN truncation, distinguishing ERROR_NO_MORE_ITEMS (259) from real enumeration
  ; errors and advancing index so 3010 pending-reboot products never hide subsequent installs.
  StrCpy $R2 0
  ${Do}
    StrCpy $4 ""
    StrCpy $2 0
    StrCpy $R0 0
    StrCpy $R1 0
    IntOp $6 ${NSIS_MAX_STRLEN} - 1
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

      ; Guard against NSIS_MAX_STRLEN string truncation before appending another GUID.
      StrLen $3 $4
      StrLen $5 $0
      ${If} $5 == 0
        DetailPrint "Encountered an empty MSI product code while enumerating previous Griffin installations."
        Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
      ${EndIf}
      IntOp $3 $3 + $5
      ${If} $4 != ""
        IntOp $3 $3 + 1
      ${EndIf}
      ${If} $3 > $6
        ${If} $4 == ""
          DetailPrint "MSI product code exceeds NSIS string limit ($5 chars)."
          Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
        ${EndIf}
        ; Batch is full without truncating any GUID; process this batch first, then re-enumerate.
        StrCpy $R0 1
        ${Break}
      ${EndIf}

      ${If} $4 == ""
        StrCpy $4 "$0"
      ${Else}
        StrCpy $4 "$4|$0"
      ${EndIf}
      IntOp $2 $2 + 1
    ${Loop}

    ${If} $4 == ""
      ${Break}
    ${EndIf}

    ; Process each collected product code in this batch in order.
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

      ; Resolve this MSI product's install directory strictly linked to product code $0:
      ; 1) MsiGetProductInfoW (InstallLocation -> INSTALLDIR)
      ; 2) Product-code-linked WindowsInstaller / Uninstall / ComponentPath lookup (never guesses %LOCALAPPDATA%\Griffin).
      ${Do}
        StrCpy $5 ""
        StrCpy $6 1023
        System::Call 'msi::MsiGetProductInfoW(w r0, w "InstallLocation", w .r5, *i r6 r6) i .r1'
        ${If} $1 == 0
        ${AndIf} $5 != ""
          ${Break}
        ${EndIf}
        ${If} $1 == 1608
        ${OrIf} $1 == 0
          StrCpy $5 ""
          StrCpy $6 1023
          System::Call 'msi::MsiGetProductInfoW(w r0, w "INSTALLDIR", w .r5, *i r6 r6) i .r1'
          ${If} $1 == 0
          ${AndIf} $5 != ""
            ${Break}
          ${EndIf}
        ${EndIf}

        ${If} $1 == 1608
        ${OrIf} $1 == 0
          System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_MSI_PRODUCT_CODE", w r0) i .r3'
          ${If} $3 != 0
            !insertmacro resolveGriffinPowerShell $6
            nsExec::ExecToStack `"$6" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${_GRIFFIN_PS_RESOLVE_MSI_DIR}"`
            Pop $1
            Pop $5
            System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_MSI_PRODUCT_CODE", i 0)'
            ${If} $1 == 0
            ${AndIf} $5 != ""
              ${Break}
            ${EndIf}
            DetailPrint "Could not confirm MSI-bound install directory for previous Griffin MSI ($0, code $1)."
          ${Else}
            DetailPrint "Could not pass MSI product code ($0) to install directory resolver."
          ${EndIf}
        ${Else}
          DetailPrint "Failed to query install directory for previous Griffin MSI ($0, error $1)."
        ${EndIf}

        ${If} ${Silent}
          Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
        ${EndIf}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not verify the install location of the previous Griffin desktop app (error $1).$\r$\n$\r$\nPlease close Griffin (including the system tray icon) and click Retry, or Cancel to abort installation." /SD IDCANCEL IDRETRY removeLegacyLocRetry_${_GRIFFIN_REMOVE_ID}
        Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
        removeLegacyLocRetry_${_GRIFFIN_REMOVE_ID}:
      ${Loop}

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
            StrCpy $R1 1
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

    ${If} $R0 == 0
      ${Break}
    ${EndIf}
    ${If} $R1 != 0
      DetailPrint "Additional legacy Griffin installations remain after a reboot-required uninstall; restart Windows and re-run setup."
      Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
    ${EndIf}
    IntOp $R2 $R2 + 1
    ${If} $R2 >= 10
      DetailPrint "Exceeded maximum legacy Griffin uninstall batch count; aborting safely."
      Goto removeLegacyAbort_${_GRIFFIN_REMOVE_ID}
    ${EndIf}
  ${Loop}

  Goto removeLegacyDone_${_GRIFFIN_REMOVE_ID}

  ; Common abort & exit cleanup labels guarantee 0 stack offset on every exit path (B10).
  removeLegacyAbort_${_GRIFFIN_REMOVE_ID}:
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_MSI_PRODUCT_CODE", i 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", i 0)'
  Pop $R2
  Pop $R1
  Pop $R0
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
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_MSI_PRODUCT_CODE", i 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "GRIFFIN_LEGACY_DIR", i 0)'
  Pop $R2
  Pop $R1
  Pop $R0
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
  Section "-removeOldDesktopApp"
    !insertmacro removeOldDesktopApp
  SectionEnd
!endif
