/**
 * The one execution entry for agent shell commands. macOS and Linux use
 * `/bin/sh -c`; Windows uses PowerShell (no Git Bash, no WSL, no fallback).
 */
import * as fs from "node:fs";
import * as path from "node:path";

export type ShellDialect = "posix" | "powershell";

export const shellDialect = (): ShellDialect =>
  process.platform === "win32" ? "powershell" : "posix";

export interface PowerShellInfo {
  readonly file: string;
  readonly label: string;
  /** Windows PowerShell 5.1 (`powershell.exe`): no `&&` / `||`. */
  readonly legacy: boolean;
}

let cached: PowerShellInfo | undefined;

/**
 * Installed PowerShell 7 if present, else the Windows PowerShell 5.1 that ships
 * in the system directory. Only absolute PATH entries are searched, so a
 * `pwsh.exe` dropped into the workspace is never picked up.
 */
export function resolvePowerShell(): PowerShellInfo {
  if (cached) return cached;
  const exe = process.platform === "win32" ? "pwsh.exe" : "pwsh";
  const override = process.env.MIRA_POWERSHELL;
  const candidates = override
    ? [override]
    : (process.env.PATH ?? process.env.Path ?? "")
        .split(path.delimiter)
        .filter((dir) => path.isAbsolute(dir))
        .map((dir) => path.join(dir, exe));
  const pwsh = candidates.find((file) => fs.existsSync(file));
  if (pwsh) {
    const legacy = path.basename(pwsh).toLowerCase() === "powershell.exe";
    cached = { file: pwsh, legacy, label: legacy ? "Windows PowerShell 5.1" : "PowerShell 7" };
  } else {
    cached = {
      file: path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      legacy: true,
      label: "Windows PowerShell 5.1",
    };
  }
  return cached;
}

export const resetPowerShellCache = (): void => {
  cached = undefined;
};

/** Carries the command text to PowerShell so no command line re-parses its quotes. */
export const POWERSHELL_COMMAND_ENV = "MIRA_PS_COMMAND";

const POWERSHELL_FLAGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];

// No double quotes here: the whole bootstrap travels as one argv element.
export const POWERSHELL_BOOTSTRAP = [
  "$ProgressPreference='SilentlyContinue'",
  "try{$OutputEncoding=New-Object System.Text.UTF8Encoding($false);[Console]::OutputEncoding=$OutputEncoding}catch{}",
  `$__mira=$env:${POWERSHELL_COMMAND_ENV}`,
  `$env:${POWERSHELL_COMMAND_ENV}=$null`,
  ". ([ScriptBlock]::Create($__mira))",
].join(";");

// Appended inside the command's own script block so `$?` refers to its last statement.
const EXIT_EPILOGUE =
  "\nif($?){exit 0}elseif($LASTEXITCODE){exit $LASTEXITCODE}else{exit 1}";

export interface ShellInvocation {
  readonly file: string;
  readonly args: readonly string[];
  /** Extra environment the child needs. */
  readonly env: Readonly<Record<string, string>>;
}

export function shellInvocation(command: string): ShellInvocation {
  if (shellDialect() === "posix") {
    return { file: "/bin/sh", args: ["-c", command], env: {} };
  }
  return {
    file: resolvePowerShell().file,
    args: [...POWERSHELL_FLAGS, POWERSHELL_BOOTSTRAP],
    env: { [POWERSHELL_COMMAND_ENV]: command + EXIT_EPILOGUE },
  };
}

/** Argv that runs a long-lived PowerShell script supplied through the environment. */
export const powerShellScriptInvocation = (script: string): ShellInvocation => ({
  file: resolvePowerShell().file,
  args: [...POWERSHELL_FLAGS, POWERSHELL_BOOTSTRAP],
  env: { [POWERSHELL_COMMAND_ENV]: script },
});

/** JSON consumed by the eval kernels' `sh()` helpers. */
export function shellSpecForKernel(): string {
  if (shellDialect() === "posix") return "";
  const invocation = shellInvocation("");
  return JSON.stringify({
    file: invocation.file,
    args: invocation.args,
    commandEnv: POWERSHELL_COMMAND_ENV,
    suffix: EXIT_EPILOGUE,
  });
}
