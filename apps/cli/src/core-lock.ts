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

const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 1;
const CREATE_ALWAYS = 2;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_HANDLE_VALUE = -1n;
const WINDOWS_LOCK_ATTEMPTS = 5;
const WINDOWS_LOCK_RETRY_MS = 50;

interface WindowsFileApi {
  CreateFileW(
    fileName: Uint8Array,
    access: number,
    shareMode: number,
    securityAttributes: null,
    creationDisposition: number,
    flags: number,
    templateFile: null,
  ): bigint;
  WriteFile(
    handle: bigint,
    buffer: Uint8Array,
    length: number,
    bytesWritten: Uint8Array,
    overlapped: null,
  ): number;
  CloseHandle(handle: bigint): number;
}

let cachedWindowsFileApi: WindowsFileApi | null | undefined;

function resolveWindowsFileApi(): WindowsFileApi | null {
  if (cachedWindowsFileApi !== undefined) {
    return cachedWindowsFileApi;
  }
  cachedWindowsFileApi = null;
  if (!("Bun" in globalThis) || process.platform !== "win32") {
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const bunFfi = req("bun:ffi") as {
      dlopen: (
        libPath: string,
        symbols: Record<
          keyof WindowsFileApi,
          { readonly args: readonly string[]; readonly returns: string }
        >,
      ) => { readonly symbols: WindowsFileApi };
    };
    cachedWindowsFileApi = bunFfi.dlopen("kernel32.dll", {
      CreateFileW: {
        args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"],
        returns: "i64",
      },
      WriteFile: { args: ["i64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
      CloseHandle: { args: ["i64"], returns: "i32" },
    }).symbols;
  } catch {
    // Fall back to the PID lockfile below.
  }
  return cachedWindowsFileApi;
}

/**
 * Holds the lock file open without sharing write access. Windows closes the handle when the
 * process ends, however it ends. A PID check cannot replace this: a killed process whose object
 * is still referenced by another program answers `EPERM`, as a live one would.
 */
function acquireWindowsLock(
  api: WindowsFileApi,
  lockPath: string,
): CoreInstanceLock | null {
  const open = () =>
    api.CreateFileW(
      Buffer.from(`${path.toNamespacedPath(lockPath)}\0`, "utf16le"),
      GENERIC_WRITE,
      FILE_SHARE_READ,
      null,
      CREATE_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      null,
    );
  let handle = open();
  let openError: unknown;
  // A holder that is just exiting or a virus scanner blocks the file only for a moment.
  for (let i = 1; handle === INVALID_HANDLE_VALUE && i < WINDOWS_LOCK_ATTEMPTS; i++) {
    openError = windowsOpenError(lockPath);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WINDOWS_LOCK_RETRY_MS);
    handle = open();
  }
  if (handle === INVALID_HANDLE_VALUE) {
    if (openError !== undefined) {
      throw new Error(`Could not open Core lock file ${lockPath}`, { cause: openError });
    }
    return null;
  }

  // Older Core versions read the PID from this file.
  const payload = Buffer.from(lockPayload(), "utf8");
  api.WriteFile(handle, payload, payload.length, new Uint8Array(4), null);

  let released = false;
  return {
    lockPath,
    release() {
      if (released) {
        return;
      }
      released = true;
      api.CloseHandle(handle);
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another Core already holds the file.
      }
    },
  };
}

/**
 * Why the lock file cannot be opened, or `undefined` when another process has it open.
 * `GetLastError` is no option: the runtime may change it between two FFI calls.
 */
function windowsOpenError(lockPath: string): unknown {
  try {
    // Succeeds next to an older Core, which shares write access.
    fs.closeSync(fs.openSync(lockPath, "r+"));
    return undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EBUSY" ? undefined : err;
  }
}

function lockPayload(): string {
  return `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() })}\n`;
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
 * automatically releases the lock even on `SIGKILL`. Under Bun on Windows an exclusive file
 * handle does the same. Under Node.js (e.g. Vitest) it falls back to an atomic `wx` lockfile
 * with stale-PID recovery.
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
      const payload = Buffer.from(lockPayload(), "utf8");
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

  const windowsFileApi = resolveWindowsFileApi();
  if (windowsFileApi) {
    return acquireWindowsLock(windowsFileApi, lockPath);
  }

  // Fallback for Node.js (Vitest) / runtimes without `bun:ffi`.
  const fallbackPayload = lockPayload();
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
