import { spawnSync } from "node:child_process";
import * as path from "node:path";

/**
 * Signals a child started as its own group leader together with everything it spawned.
 * Windows has no process groups or signals, so the whole tree is force-terminated there.
 * Throws when nothing could be signalled, like `process.kill`.
 */
export function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    process.kill(-pid, signal);
    return;
  }
  const taskkill = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "taskkill.exe",
  );
  const result = spawnSync(taskkill, ["/T", "/F", "/PID", String(pid)], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 10_000,
  });
  if (result.status !== 0) {
    throw new Error(`Failed to terminate process tree ${pid}`);
  }
}
