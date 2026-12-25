import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultCoreLockPath,
  parseCommandArgs,
  readCoreRunFile,
  tryAcquireCoreLock,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const CLI_ENTRY = path.join(REPO_ROOT, "apps", "cli", "src", "index.ts");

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
