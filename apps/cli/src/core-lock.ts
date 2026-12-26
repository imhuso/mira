import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

export interface CoreInstanceLock {
  readonly lockPath: string;
  release(): void;
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type PosixFlockFn = (fd: number, operation: number) => number;

let cachedFlockFn: PosixFlockFn | null | undefined;

function resolveBunPosixFlock(): PosixFlockFn | null {
  if (cachedFlockFn !== undefined) {
    return cachedFlockFn;
  }
  if (!("Bun" in globalThis) || process.platform === "win32") {
    cachedFlockFn = null;
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const bunFfi = req("bun:ffi") as {
      dlopen: (
        libPath: string,
        symbols: {
          flock: { readonly args: readonly ["i32", "i32"]; readonly returns: "i32" };
        },
      ) => { readonly symbols: { readonly flock: PosixFlockFn } };
    };
    const candidates =
      process.platform === "darwin"
        ? ["libSystem.B.dylib"]
        : ["libc.so.6", "libc.so"];
    for (const candidate of candidates) {
      try {
        const lib = bunFfi.dlopen(candidate, {
          flock: { args: ["i32", "i32"], returns: "i32" },
        });
        cachedFlockFn = lib.symbols.flock;
        return cachedFlockFn;
      } catch {
        // Try next libc candidate.
      }
    }
  } catch {
    // Fall back to atomic PID lockfile below.
  }
  cachedFlockFn = null;
  return null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function defaultCoreLockPath(runFilePath?: string): string {
  if (runFilePath) {
    return path.join(path.dirname(runFilePath), "core.lock");
  }
  const explicitRunFile = process.env.MIRA_RUN_FILE?.trim();
  if (explicitRunFile) {
    return path.join(path.dirname(explicitRunFile), "core.lock");
  }
  const miraHome =
    process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return path.join(miraHome, "run", "core.lock");
}

/**
 * Attempts to acquire a non-blocking single-instance lock on `<MIRA_HOME>/run/core.lock`.
 * Returns `null` when another live Core instance already holds the lock.
 *
 * Under Bun on macOS/Linux this uses kernel `flock(fd, LOCK_EX | LOCK_NB)` so the OS
 * automatically releases the lock even on `SIGKILL`. Under Node.js (e.g. Vitest) or
 * Windows it falls back to an atomic `wx` lockfile with stale-PID recovery.
 */
export function tryAcquireCoreLock(
  lockPath: string = defaultCoreLockPath(),
): CoreInstanceLock | null {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const flock = resolveBunPosixFlock();
  if (flock) {
    const fd = fs.openSync(
      lockPath,
      fs.constants.O_CREAT | fs.constants.O_RDWR,
      0o600,
    );
    const rc = flock(fd, LOCK_EX | LOCK_NB);
    if (rc !== 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
      return null;
    }

    try {
      fs.ftruncateSync(fd, 0);
      const payload = Buffer.from(
        `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() })}\n`,
        "utf8",
      );
      fs.writeSync(fd, payload, 0, payload.length, 0);
    } catch {
      // Non-fatal metadata write; kernel flock is already held on `fd`.
    }

    let released = false;
    return {
      lockPath,
      release() {
        if (released) {
          return;
        }
        released = true;
        try {
          flock(fd, LOCK_UN);
        } catch {
          // Ignore unlock errors.
        }
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      },
    };
  }

  // Fallback for Node.js (Vitest) / Windows without `bun:ffi`.
  const fallbackPayload = `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() })}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, fallbackPayload, "utf8");
      let released = false;
      return {
        lockPath,
        release() {
          if (released) {
            return;
          }
          released = true;
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors.
          }
          try {
            const raw = fs.readFileSync(lockPath, "utf8");
            const parsed = JSON.parse(raw) as { pid?: unknown };
            if (parsed.pid === process.pid) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // Already removed.
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const raw = fs.readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number" && isPidAlive(parsed.pid)) {
          return null;
        }
        fs.unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
  }

  return null;
}
