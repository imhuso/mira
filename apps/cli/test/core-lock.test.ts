import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultCoreLockPath,
  parseCommandArgs,
  readCoreRunFile,
  tryAcquireCoreLock,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const CLI_ENTRY = path.join(REPO_ROOT, "apps", "cli", "src", "index.ts");

const LOCK_MODULE = path.join(REPO_ROOT, "apps", "cli", "src", "core-lock.ts");

/** Runs under Bun, since Vitest itself runs on Node.js and only covers the PID fallback. */
function spawnLockProcess(lockPath: string): ChildProcess {
  const script = `
    const { tryAcquireCoreLock } = await import(${JSON.stringify(pathToFileURL(LOCK_MODULE).href)});
    const lock = tryAcquireCoreLock(${JSON.stringify(lockPath)});
    console.log(lock ? "acquired" : "held");
    if (lock) setInterval(() => {}, 1_000);
  `;
  return spawn("bun", ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
}

function firstOutput(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    child.stdout?.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()));
    child.once("error", reject);
    child.once("close", (code) => reject(new Error(`Lock process exited early (${code})`)));
  });
}

describe("core.lock single-instance guard & daemon CLI parity", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-core-lock-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents concurrent in-process lock acquisition and releases cleanly", () => {
    const dir = makeTempDir();
    const lockPath = defaultCoreLockPath(path.join(dir, "run", "core.json"));

    const first = tryAcquireCoreLock(lockPath);
    expect(first).not.toBeNull();
    expect(tryAcquireCoreLock(lockPath)).toBeNull();

    first!.release();
    const second = tryAcquireCoreLock(lockPath);
    expect(second).not.toBeNull();
    second!.release();
  });

  it.runIf(process.platform === "win32")(
    "ignores the recorded PID on Windows and frees the lock when its holder is killed",
    async () => {
      const lockPath = path.join(makeTempDir(), "core.lock");
      // A live PID that does not hold the file stands in for a dead one Windows still reports.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));

      const holder = spawnLockProcess(lockPath);
      expect(await firstOutput(holder)).toBe("acquired");
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(holder.pid);
      expect(await firstOutput(spawnLockProcess(lockPath))).toBe("held");

      const holderExit = new Promise((resolve) => holder.once("exit", resolve));
      holder.kill("SIGKILL");
      await holderExit;

      const next = spawnLockProcess(lockPath);
      expect(await firstOutput(next)).toBe("acquired");
      const nextExit = new Promise((resolve) => next.once("exit", resolve));
      next.kill("SIGKILL");
      await nextExit;
    },
    30_000,
  );

  it.runIf(process.platform === "win32")(
    "fails instead of reporting another Core when the lock file is not writable on Windows",
    async () => {
      const lockPath = path.join(makeTempDir(), "core.lock");
      fs.writeFileSync(lockPath, "{}");
      fs.chmodSync(lockPath, 0o444);
      try {
        await expect(firstOutput(spawnLockProcess(lockPath))).rejects.toThrow("exited early (1)");
      } finally {
        fs.chmodSync(lockPath, 0o666);
      }
    },
    30_000,
  );

  it("parses `mira daemon restart --when-idle` via CLI command metadata", () => {
    const parsed = parseCommandArgs(
      {
        id: "daemon.restart",
        domain: "daemon",
        action: "restart",
        kind: "command",
        description: "Restart daemon",
        inputSchema: {
          type: "object",
          properties: {
            whenIdle: { type: "boolean" },
            timeoutMs: { type: "integer" },
          },
        },
      },
      ["--when-idle", "--timeout-ms", "15000", "--json"],
    );
    expect(parsed.json).toBe(true);
    expect(parsed.params).toEqual({
      whenIdle: true,
      timeoutMs: 15000,
    });
  });

  it("exits second `mira serve` instance with code 0 via Bun flock without overwriting core.json", async () => {
    const home = makeTempDir();
    const runFilePath = path.join(home, "run", "core.json");
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MIRA_HOME: home,
      MIRA_RUN_FILE: runFilePath,
      MIRA_CONFIG_PATH: path.join(home, "config.yml"),
      MIRA_PLUGINS_PATH: path.join(home, "plugins.yml"),
      MIRA_STORE_PATH: path.join(home, "state.sqlite"),
    };

    const primary = spawn(
      "bun",
      [CLI_ENTRY, "serve", "--port", "0", "--watch-stdin"],
      {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let err = "";
        const timer = setTimeout(
          () => reject(new Error(`Primary Core timed out: ${err || out}`)),
          20_000,
        );
        primary.stdout?.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes('"core.ready"')) {
            clearTimeout(timer);
            resolve();
          }
        });
        primary.stderr?.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        primary.once("exit", (code) => {
          clearTimeout(timer);
          reject(
            new Error(`Primary Core exited early (${code}): ${err || out}`),
          );
        });
      });

      const beforeInfo = await readCoreRunFile(runFilePath);
      expect(beforeInfo).not.toBeNull();
      expect(beforeInfo!.pid).toBe(primary.pid);

      // Spawn a second `mira serve` against the exact same MIRA_HOME: must exit 0 immediately.
      const secondary = spawn("bun", [CLI_ENTRY, "serve", "--port", "0"], {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let secStderr = "";
      secondary.stderr?.on("data", (chunk: Buffer) => {
        secStderr += chunk.toString("utf8");
      });
      const secExitCode = await new Promise<number | null>((resolve) => {
        secondary.once("close", (code) => resolve(code));
      });

      expect(secExitCode).toBe(0);
      expect(secStderr).toContain("exiting cleanly");

      const afterInfo = await readCoreRunFile(runFilePath);
      expect(afterInfo).toEqual(beforeInfo);
    } finally {
      primary.stdin?.end();
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          primary.kill("SIGKILL");
          resolve();
        }, 4_000);
        primary.once("close", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
  }, 30_000);
});
