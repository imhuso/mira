import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  performAtomicRollbackFromPending,
  readPendingUpgrade,
} from "@mira/app";
import {
  createLaunchdSupervisor,
  parseLaunchctlPrint,
} from "@mira/supervisor-launchd";
import { defaultRunFilePath, readCoreRunFile } from "./run-file.ts";

async function isCoreRunFileHealthy(runFilePath: string): Promise<boolean> {
  const info = await readCoreRunFile(runFilePath);
  if (!info) {
    return false;
  }
  try {
    const res = await fetch(`${info.url}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function queryLaunchdJob(serviceTarget: string): {
  readonly running: boolean;
  readonly pid: number | null;
  readonly runs?: number;
  readonly lastExitCode?: number | null;
} | null {
  if (process.platform !== "darwin") {
    return null;
  }
  try {
    const out = execFileSync("/bin/launchctl", ["print", serviceTarget], {
      encoding: "utf8",
      timeout: 4_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseLaunchctlPrint(out);
  } catch {
    return null;
  }
}

/** Runs since the cutover. Registering the service again restarts launchd's own count. */
export function runsSinceCutover(runs: number, baseline: number): number {
  return runs < baseline ? runs : runs - baseline;
}

function cleanupWatchdogJob(): void {
  const plistPath = process.env.MIRA_WATCHDOG_PLIST?.trim();
  if (plistPath) {
    try {
      fs.rmSync(plistPath, { force: true });
    } catch {
      // Ignore missing temp plist.
    }
  }
  const watchdogLabel = process.env.MIRA_WATCHDOG_LABEL?.trim();
  if (watchdogLabel && process.platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const target = `gui/${uid}/${watchdogLabel}`;
    const child = spawn(
      "/bin/sh",
      ["-c", `sleep 0.2; /bin/launchctl bootout '${target.replace(/'/g, "'\\''")}' >/dev/null 2>&1 || true`],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
  }
}

/**
 * Out-of-process upgrade watchdog (`mira-core serve --watch-upgrade`).
 *
 * Runs inside an independent one-shot LaunchAgent using the known-good `previous`
 * binary so even total startup failures of the candidate binary (`exit 1` on line 1,
 * dynamic linker failure, or never becoming `/health`-ready before `deadlineMs`)
 * automatically roll `current` back to `previous` and restart the service.
 */
export async function runUpgradeWatchdog(miraHome: string): Promise<void> {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  const supervisorLabel =
    process.env.MIRA_SUPERVISOR_LABEL?.trim() || "app.mira.core";
  const serviceTarget = `gui/${uid}/${supervisorLabel}`;
  const supervisor = createLaunchdSupervisor({ label: supervisorLabel });
  const restartRolledBackCore = () =>
    supervisor
      .restart({ reloadManifest: true, forceRestart: true })
      .catch((err: unknown) => {
        console.error("[mira:upgrade] Could not restart the rolled back Core:", err);
      });
  const runFilePath = defaultRunFilePath();

  try {
    const initial = readPendingUpgrade(miraHome);
    if (!initial) {
      return;
    }

    const hardStopMs = initial.deadlineMs + 10_000;
    while (Date.now() <= hardStopMs) {
      await sleep(750);
      const pending = readPendingUpgrade(miraHome);
      if (!pending) {
        // Either the new Core passed health confirmation or rolled back already.
        return;
      }

      const job = queryLaunchdJob(serviceTarget);
      if (job) {
        const deltaRuns =
          typeof job.runs === "number"
            ? runsSinceCutover(job.runs, pending.baselineRuns ?? 0)
            : 0;
        if (
          !job.running &&
          deltaRuns >= pending.maxCrashes &&
          job.lastExitCode !== null &&
          job.lastExitCode !== 0
        ) {
          if (
            performAtomicRollbackFromPending(miraHome, pending, {
              crashes: deltaRuns,
              reason: "watchdog_crash_limit",
            })
          ) {
            await restartRolledBackCore();
          }
          return;
        }
      }

      if (Date.now() >= pending.deadlineMs) {
        const healthy = await isCoreRunFileHealthy(runFilePath);
        if (!healthy) {
          if (
            performAtomicRollbackFromPending(miraHome, pending, {
              crashes: pending.maxCrashes,
              reason: "watchdog_deadline",
            })
          ) {
            await restartRolledBackCore();
          }
          return;
        }
      }
    }
  } finally {
    cleanupWatchdogJob();
  }
}
