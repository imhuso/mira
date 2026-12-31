import { spawn } from "node:child_process";
import * as path from "node:path";

export interface WindowsInstallerLaunchOptions {
  readonly installerPath: string;
  readonly installDir: string;
  readonly currentPid: number;
}

export interface WindowsInstallerOperations {
  readonly launch: (options: WindowsInstallerLaunchOptions) => void;
}

/**
 * Waits for the current Mira process tree under `installDir` to exit (force-stopping stragglers
 * after 30s), runs the verified NSIS installer silently into the same directory, and relaunches
 * `mira-desktop.exe` if it was running — even when installation fails, so the user lands back in
 * the working previous version and sees the update error recorded in `pending.json`.
 */
const WINDOWS_INSTALLER_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$installer = $env:MIRA_UPDATE_INSTALLER",
  "$dir = $env:MIRA_UPDATE_DIR.TrimEnd('\\')",
  "$prefix = $dir + '\\'",
  "$currentPid = [int]$env:MIRA_UPDATE_PID",
  "$desktopExe = Join-Path $dir 'mira-desktop.exe'",
  "$relaunch = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $desktopExe) }).Count -gt 0",
  "$deadline = (Get-Date).AddSeconds(30)",
  "while ((Get-Date) -lt $deadline) {",
  "  $alive = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.ProcessId -eq $currentPid -or ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, 'OrdinalIgnoreCase')) })",
  "  if ($alive.Count -eq 0) { break }",
  "  Start-Sleep -Milliseconds 250",
  "}",
  "$stragglers = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, 'OrdinalIgnoreCase') })",
  "if ($stragglers.Count -gt 0) {",
  "  foreach ($p in $stragglers) { Stop-Process -Id $p.ProcessId -Force }",
  "  Start-Sleep -Milliseconds 500",
  "}",
  "if (Test-Path -LiteralPath $installer) {",
  "  Start-Process -FilePath $installer -ArgumentList '/S', \"/D=$dir\" -Wait -PassThru | Out-Null",
  "}",
  "if ($relaunch -and (Test-Path -LiteralPath $desktopExe)) {",
  "  Start-Process -FilePath $desktopExe | Out-Null",
  "}",
].join("; ");

export function launchWindowsInstaller(options: WindowsInstallerLaunchOptions): void {
  const powershell = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const child = spawn(
    powershell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      WINDOWS_INSTALLER_SCRIPT,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        MIRA_UPDATE_INSTALLER: options.installerPath,
        MIRA_UPDATE_DIR: options.installDir,
        MIRA_UPDATE_PID: String(options.currentPid),
      },
    },
  );
  child.unref();
}
