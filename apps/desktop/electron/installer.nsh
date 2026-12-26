# Releases up to v0.1.8 came from another installer, with its own folder and uninstall entry.
# Remove that copy before installing, or both would stay side by side. It keeps the user's data.
!ifndef BUILD_UNINSTALLER
  !include "getProcessInfo.nsh"
  Var pid

  # Runs at the start of the install section, before files and shortcuts are written.
  !macro customCheckAppRunning
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING

    ReadRegStr $R2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Mira" "InstallLocation"
    # The old installer stored the path in quotes.
    StrCpy $R3 $R2 1
    ${if} $R3 == '"'
      StrCpy $R2 $R2 -1 1
    ${endIf}
    ${if} $R2 != ""
    ${andIf} ${FileExists} "$R2\uninstall.exe"
      # Its Core may outlive the window and would keep files in use.
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path.StartsWith('$R2\', 'CurrentCultureIgnoreCase')} | % { Stop-Process -Id $$_.ProcessId -Force }"`
      Pop $R3
      Sleep 500
      # `_?=` makes the uninstaller run in place, so ExecWait really waits; it then cannot delete itself.
      ExecWait '"$R2\uninstall.exe" /S _?=$R2' $R3
      ${if} $R3 == 0
        Delete "$R2\uninstall.exe"
        RMDir "$R2"
      ${endIf}
    ${endIf}
  !macroend
!endif
