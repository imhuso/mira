import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type UserPathOperation = "status" | "add" | "remove";

/** Reads or edits the user's persistent PATH; resolves to whether it contains `dir` afterwards. */
export type UserPathEditor = (operation: UserPathOperation, dir: string) => Promise<boolean>;

/**
 * Keeps `%VAR%` entries and the value's type, which `[Environment]::SetEnvironmentVariable` on Path
 * would not. Setting an unused variable afterwards only tells running programs about the change.
 * The uninstaller (`apps/desktop/electron/installer.nsh`) removes the entry the same way.
 */
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$dir = $env:MIRA_CLI_DIR",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "$raw = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
  "$entries = @($raw -split ';' | Where-Object { $_ })",
  "$others = @($entries | Where-Object { [Environment]::ExpandEnvironmentVariables($_).Trim([char]34).TrimEnd('\\') -ine $dir })",
  "$has = $others.Count -lt $entries.Count",
  "$next = $null",
  "if ($env:MIRA_CLI_OPERATION -eq 'add' -and -not $has) { $next = $entries + $dir }",
  "if ($env:MIRA_CLI_OPERATION -eq 'remove' -and $has) { $next = $others }",
  "if ($null -ne $next) { $kind = 'ExpandString'; if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }; $key.SetValue('Path', ($next -join ';'), $kind); [Environment]::SetEnvironmentVariable('MIRA_CLI_DIR', $null, 'User'); $has = -not $has }",
  "[Console]::Out.Write([int]$has)",
].join("; ");

export const editWindowsUserPath: UserPathEditor = async (operation, dir) => {
  const { stdout } = await execFileAsync(
    path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT],
    {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      env: { ...process.env, MIRA_CLI_DIR: dir, MIRA_CLI_OPERATION: operation },
    },
  );
  return stdout.trim() === "1";
};
