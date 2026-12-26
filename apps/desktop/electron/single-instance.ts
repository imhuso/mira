import { type ChildProcess, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { type ParsedLaunchArgs, resolveMiraHomeDir, sanitizeDeepLinks } from "./helpers.ts";

const LOCK_FILE_NAME = "desktop.lock";
const INFO_FILE_NAME = "desktop.json";
const MAX_PAYLOAD_BYTES = 64 * 1024;
const SOCKET_IO_TIMEOUT_MS = 500;
const NOTIFY_RETRY_COUNT = 12;
const NOTIFY_RETRY_INTERVAL_MS = 50;
const REPLACE_WAIT_TIMEOUT_MS = 5_000;
const REPLACE_POLL_INTERVAL_MS = 50;

export interface ActivationRequest {
  readonly deepLinks: string[];
  readonly focus: boolean;
}

interface DesktopInstanceFile {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
}

interface ActivationPayload {
  readonly token: string;
  readonly deepLinks?: string[];
  readonly focus?: boolean;
}

type LockAttemptResult =
  | { readonly kind: "acquired"; release(): Promise<void> }
  | { readonly kind: "locked" }
  | { readonly kind: "unavailable" };

export type AcquireOutcome =
  | { readonly kind: "primary"; readonly guard: SingleInstanceGuard; readonly flockActive: boolean }
  | { readonly kind: "secondary"; readonly notified: boolean };

/**
 * Tiny Perl helper that acquires a real OS `flock(LOCK_EX | LOCK_NB)` on
 * `desktop.lock` and stays alive until its stdin pipe closes. That provides
 * genuine kernel-level mutual exclusion with the Tauri binary (which uses
 * `libc::flock` on the exact same file) and automatically releases the lock
 * even if the Electron process is killed with `SIGKILL`.
 */
const PERL_FLOCK_SCRIPT = `
use strict;
use warnings;
use Fcntl qw(:flock);
use Errno qw(EWOULDBLOCK EAGAIN);
$| = 1;
my $path = $ARGV[0];
open(my $fh, "+>>", $path) or do { print "ERR:$!\\n"; exit 2; };
if (flock($fh, LOCK_EX | LOCK_NB)) {
  print "ACQUIRED\\n";
  my $buf;
  sysread(STDIN, $buf, 1);
  exit 0;
}
if ($! == EWOULDBLOCK || $! == EAGAIN) {
  print "LOCKED\\n";
  exit 1;
}
print "ERR:$!\\n";
exit 2;
`;

function resolvePerlBinary(): string | null {
  if (process.platform === "win32") {
    return null;
  }
  for (const candidate of ["/usr/bin/perl", "/opt/homebrew/bin/perl", "/usr/local/bin/perl"]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateInstanceToken(): string {
  return crypto.randomBytes(16).toString("hex");
}

function tryAcquireFlock(lockPath: string): Promise<LockAttemptResult> {
  const perl = resolvePerlBinary();
  if (!perl) {
    return Promise.resolve({ kind: "unavailable" });
  }
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(perl, ["-e", PERL_FLOCK_SCRIPT, lockPath], {
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      resolve({ kind: "unavailable" });
      return;
    }

    let stdout = "";
    const finish = (result: LockAttemptResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let releasePromise: Promise<void> | null = null;
    const release = (): Promise<void> => {
      if (releasePromise) return releasePromise;
      releasePromise = new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
          done();
        }, 500);
        timer.unref?.();
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        try {
          child.stdin?.end();
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            clearTimeout(timer);
            done();
          }
        }
      });
      return releasePromise;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (!stdout.includes("\n")) return;
      const line = stdout.split("\n")[0]?.trim() ?? "";
      if (line === "ACQUIRED") {
        finish({ kind: "acquired", release });
      } else if (line === "LOCKED") {
        finish({ kind: "locked" });
      } else {
        finish({ kind: "unavailable" });
      }
    });

    child.once("error", () => finish({ kind: "unavailable" }));
    child.once("exit", (code) => {
      if (!settled) {
        if (code === 1) {
          finish({ kind: "locked" });
        } else {
          finish({ kind: "unavailable" });
        }
      }
    });
  });
}

function writeInstanceFile(infoPath: string, info: DesktopInstanceFile): void {
  const payload = JSON.stringify(info);
  const tmpPath = `${infoPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmpPath, infoPath);
  } catch {
    try {
      fs.rmSync(infoPath, { force: true });
      fs.renameSync(tmpPath, infoPath);
    } catch {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      fs.writeFileSync(infoPath, payload, { encoding: "utf8", mode: 0o600 });
    }
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(infoPath, 0o600);
    } catch {
      // Ignore chmod failures on restricted filesystems.
    }
  }
}

export function readInstanceFile(infoPath: string): DesktopInstanceFile | null {
  try {
    const raw = fs.readFileSync(infoPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DesktopInstanceFile> | null;
    if (
      !parsed ||
      typeof parsed.pid !== "number" ||
      typeof parsed.port !== "number" ||
      !Number.isInteger(parsed.port) ||
      parsed.port <= 0 ||
      parsed.port > 65535 ||
      typeof parsed.token !== "string" ||
      parsed.token.length === 0
    ) {
      return null;
    }
    return { pid: parsed.pid, port: parsed.port, token: parsed.token };
  } catch {
    return null;
  }
}

export function sendActivationOnce(
  info: DesktopInstanceFile,
  req: ActivationRequest,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection({ host: "127.0.0.1", port: info.port });
    socket.setTimeout(SOCKET_IO_TIMEOUT_MS);

    let reply = "";
    socket.once("connect", () => {
      const payload: ActivationPayload = {
        token: info.token,
        deepLinks: req.deepLinks,
        focus: req.focus,
      };
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      reply += chunk.toString("utf8");
      if (reply.length > 64 || reply.includes("\n")) {
        finish(reply.split("\n")[0]?.trim() === "OK");
      }
    });
    socket.once("end", () => finish(reply.trim() === "OK"));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function notifyExistingInstance(infoPath: string, req: ActivationRequest): Promise<boolean> {
  for (let attempt = 0; attempt < NOTIFY_RETRY_COUNT; attempt++) {
    const info = readInstanceFile(infoPath);
    if (info && (await sendActivationOnce(info, req))) {
      return true;
    }
    if (attempt + 1 < NOTIFY_RETRY_COUNT) {
      await sleep(NOTIFY_RETRY_INTERVAL_MS);
    }
  }
  return false;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class SingleInstanceGuard {
  private readonly infoPath: string;
  private readonly token: string;
  private readonly server: net.Server;
  private readonly sockets: Set<net.Socket>;
  private readonly releaseLock: (() => Promise<void>) | null;
  private shuttingDown = false;
  private releasePromise: Promise<void> | null = null;
  private callback: ((req: ActivationRequest) => void) | null = null;
  private pending: ActivationRequest[] = [];

  constructor(params: {
    readonly infoPath: string;
    readonly token: string;
    readonly server: net.Server;
    readonly sockets: Set<net.Socket>;
    readonly releaseLock: (() => Promise<void>) | null;
  }) {
    this.infoPath = params.infoPath;
    this.token = params.token;
    this.server = params.server;
    this.sockets = params.sockets;
    this.releaseLock = params.releaseLock;
  }

  handleActivationPayload(raw: string, socket: net.Socket): void {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed: ActivationPayload;
    try {
      parsed = JSON.parse(trimmed) as ActivationPayload;
    } catch {
      return;
    }
    if (typeof parsed.token !== "string" || !constantTimeEquals(parsed.token, this.token)) {
      return;
    }
    socket.write("OK\n");
    if (this.shuttingDown) {
      return;
    }
    const deepLinks = Array.isArray(parsed.deepLinks) ? sanitizeDeepLinks(parsed.deepLinks) : [];
    const req: ActivationRequest = {
      deepLinks,
      focus: parsed.focus === undefined ? true : Boolean(parsed.focus),
    };
    if (this.callback) {
      this.callback(req);
    } else {
      this.pending.push(req);
    }
  }

  setOnActivate(handler: (req: ActivationRequest) => void): void {
    this.callback = handler;
    if (this.pending.length > 0) {
      const queued = this.pending;
      this.pending = [];
      for (const req of queued) {
        handler(req);
      }
    }
  }

  release(): Promise<void> {
    if (this.releasePromise) {
      return this.releasePromise;
    }
    this.shuttingDown = true;
    this.releasePromise = (async () => {
      const current = readInstanceFile(this.infoPath);
      if (current && current.token === this.token) {
        try {
          fs.rmSync(this.infoPath, { force: true });
        } catch {
          // Ignore cleanup failure.
        }
      }

      await new Promise<void>((resolve) => {
        try {
          this.server.close(() => resolve());
          for (const socket of this.sockets) {
            socket.destroy();
          }
          this.sockets.clear();
        } catch {
          resolve();
        }
      });

      if (this.releaseLock) {
        await this.releaseLock();
      }
    })();
    return this.releasePromise;
  }
}

export async function acquireInDir(
  runDir: string,
  launch: ParsedLaunchArgs,
): Promise<AcquireOutcome> {
  fs.mkdirSync(runDir, { recursive: true });
  const lockPath = path.join(runDir, LOCK_FILE_NAME);
  const infoPath = path.join(runDir, INFO_FILE_NAME);
  const deadline = launch.replaceInstance ? Date.now() + REPLACE_WAIT_TIMEOUT_MS : null;

  let lockRelease: (() => Promise<void>) | null = null;
  let flockActive = false;

  while (true) {
    const attempt = await tryAcquireFlock(lockPath);
    if (attempt.kind === "acquired") {
      lockRelease = attempt.release;
      flockActive = true;
      break;
    }
    if (attempt.kind === "locked") {
      if (deadline !== null && Date.now() < deadline) {
        await sleep(REPLACE_POLL_INTERVAL_MS);
        continue;
      }
      const notified = await notifyExistingInstance(infoPath, {
        deepLinks: launch.deepLinks,
        focus: launch.focus,
      });
      return { kind: "secondary", notified };
    }
    // `flock` helper unavailable (Windows or Unix without perl).
    // Honestly fall back to probing desktop.json without claiming kernel mutual exclusion.
    console.warn(
      "[mira:electron] OS flock helper unavailable; single-instance check falls back to best-effort desktop.json TCP probe (no mutual exclusion with Tauri).",
    );
    const existing = readInstanceFile(infoPath);
    if (existing) {
      const notified = await sendActivationOnce(existing, {
        deepLinks: launch.deepLinks,
        focus: launch.focus,
      });
      if (notified) {
        return { kind: "secondary", notified: true };
      }
    }
    break;
  }

  const token = generateInstanceToken();
  const sockets = new Set<net.Socket>();
  let guard!: SingleInstanceGuard;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
    socket.setTimeout(SOCKET_IO_TIMEOUT_MS);
    let buffer = "";
    let handled = false;
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      if (buffer.length + chunk.length > MAX_PAYLOAD_BYTES) {
        socket.destroy();
        return;
      }
      buffer += chunk.toString("utf8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx >= 0) {
        handled = true;
        guard.handleActivationPayload(buffer.slice(0, newlineIdx), socket);
        socket.end();
      }
    });
    socket.once("end", () => {
      if (!handled && buffer.length > 0) {
        handled = true;
        guard.handleActivationPayload(buffer, socket);
        socket.end();
      }
    });
    socket.once("timeout", () => socket.destroy());
    socket.once("error", () => socket.destroy());
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    await lockRelease?.();
    throw err;
  }

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  guard = new SingleInstanceGuard({
    infoPath,
    token,
    server,
    sockets,
    releaseLock: lockRelease,
  });

  try {
    writeInstanceFile(infoPath, {
      pid: process.pid,
      port,
      token,
    });
  } catch (err) {
    console.warn("[mira:electron] Failed to write desktop.json:", err);
  }

  return { kind: "primary", guard, flockActive };
}

export async function acquireForCurrentHome(
  launch: ParsedLaunchArgs,
): Promise<AcquireOutcome | null> {
  const miraHome = resolveMiraHomeDir();
  if (!miraHome) {
    return null;
  }
  const runDir = path.join(miraHome, "run");
  try {
    return await acquireInDir(runDir, launch);
  } catch (err) {
    console.warn(`[mira:electron] Single-instance lock unavailable (${String(err)}); continuing`);
    return null;
  }
}
