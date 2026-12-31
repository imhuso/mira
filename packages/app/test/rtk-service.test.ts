import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { ExternalSqliteReader, ExternalSqliteRow } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import { LayeredConfigService } from "../src/config/index.ts";
import { HookService } from "../src/hook-service.ts";
import { TeamModeService } from "../src/team-mode-service.ts";
import {
  BashJobManager,
  isSupportedRtkVersion,
  parseRtkGainJson,
  parseRtkSemver,
  RTK_SERVICE_NAME,
  RtkService,
  type RtkExecRunner,
} from "../src/tools/index.ts";

describe("RtkService & BashJobManager RTK integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("parses semver and enforces minimum supported RTK version (>= 0.23.0)", () => {
    expect(parseRtkSemver("rtk 1.1.0\n")).toEqual([1, 1, 0]);
    expect(parseRtkSemver("0.23.0")).toEqual([0, 23, 0]);
    expect(isSupportedRtkVersion("1.1.0")).toBe(true);
    expect(isSupportedRtkVersion("0.23.0")).toBe(true);
    expect(isSupportedRtkVersion("0.22.9")).toBe(false);
    expect(isSupportedRtkVersion(null)).toBe(false);
  });

  it("parses rtk gain --format json summary", () => {
    const summary = parseRtkGainJson(
      JSON.stringify({
        summary: {
          total_commands: 120812,
          total_input: 41364251,
          total_output: 28423006,
          total_saved: 12964404,
          avg_savings_pct: 31.342,
        },
      }),
    );
    expect(summary).toEqual({
      totalCommands: 120812,
      inputTokens: 41364251,
      outputTokens: 28423006,
      savedTokens: 12964404,
      savingsPct: 31.3,
    });
    expect(parseRtkGainJson("not-json")).toBeNull();
  });

  it("rewrites supported commands (exit 0 or 3), skips guarded git subcommands, and fails open on errors", async () => {
    const calls: Array<{ args: readonly string[] }> = [];
    const runner: RtkExecRunner = async (_bin, args) => {
      calls.push({ args });
      if (args[0] === "--version") {
        return { code: 0, stdout: "rtk 1.1.0\n", stderr: "" };
      }
      if (args[0] === "gain") {
        return {
          code: 0,
          stdout: JSON.stringify({
            summary: {
              total_commands: 42,
              total_input: 10000,
              total_output: 3000,
              total_saved: 7000,
              avg_savings_pct: 70,
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "rewrite") {
        const cmd = args[1] ?? "";
        if (cmd === "git status") {
          return { code: 3, stdout: "rtk git status\n", stderr: "" };
        }
        if (cmd === "cargo test") {
          return { code: 0, stdout: "rtk cargo test\n", stderr: "" };
        }
        if (cmd === "boom") {
          throw new Error("unexpected spawn error");
        }
        return { code: 1, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };

    const svc = new RtkService({
      resolveBinaryPath: () => "/opt/homebrew/bin/rtk",
      execRunner: runner,
      env: {},
    });

    const status = await svc.getStatus();
    expect(status.installed).toBe(true);
    expect(status.supported).toBe(true);
    expect(status.active).toBe(true);
    expect(status.version).toBe("1.1.0");
    expect(status.savings?.savedTokens).toBe(7000);

    // Exit code 3 advisory rewrite must still be applied
    const rwGit = await svc.rewriteCommand("git status");
    expect(rwGit).toEqual({
      command: "rtk git status",
      rewritten: true,
      binDir: "/opt/homebrew/bin",
    });

    // Exit code 0 rewrite
    const rwCargo = await svc.rewriteCommand("cargo test");
    expect(rwCargo.rewritten).toBe(true);
    expect(rwCargo.command).toBe("rtk cargo test");

    // Already prefixed with rtk -> untouched without invoking `rtk rewrite`
    const countBefore = calls.length;
    const alreadyRtk = await svc.rewriteCommand("rtk git diff");
    expect(alreadyRtk.rewritten).toBe(false);
    expect(calls.length).toBe(countBefore);

    // Guarded working-tree git subcommands -> untouched without invoking `rtk rewrite`
    for (const guarded of [
      "git checkout -b feat/test",
      "git reset --hard HEAD",
      "git restore src/index.ts",
      "git stash push",
      "git clean -fd",
      "git switch main",
    ]) {
      const res = await svc.rewriteCommand(guarded);
      expect(res.rewritten).toBe(false);
      expect(res.command).toBe(guarded);
    }
    expect(calls.length).toBe(countBefore);

    // Fail-open when runner throws
    const failedOpen = await svc.rewriteCommand("boom");
    expect(failedOpen).toEqual({ command: "boom", rewritten: false });
  });

  it("respects layered tools.bash.rtk global and project overrides and executes rewritten command in BashJobManager", async () => {
    const miraHome = makeTempDir("mira-rtk-home-");
    const repoDir = makeTempDir("mira-rtk-repo-");
    const binDir = makeTempDir("mira-rtk-bin-");

    // Create a fake executable `rtk` script in binDir (not on default PATH)
    const fakeRtkPath = path.join(binDir, "rtk");
    fs.writeFileSync(
      fakeRtkPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "rtk 1.1.0"; exit 0; fi',
        'if [ "$1" = "rewrite" ]; then echo "rtk mocked-run"; exit 3; fi',
        'if [ "$1" = "mocked-run" ]; then echo "COMPACTED_BY_RTK_OK"; exit 0; fi',
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );

    const kernel = createKernel();
    const configSvc = new LayeredConfigService({ miraHomeDir: miraHome,
      globalConfigPath: path.join(miraHome, "config.yml"), });
    kernel.services.register("config.layered", configSvc, "core");

    const rtkSvc = new RtkService({
      kernel,
      resolveBinaryPath: () => fakeRtkPath,
      env: { PATH: "/usr/bin:/bin" },
    });
    kernel.services.register(RTK_SERVICE_NAME, rtkSvc, "core");

    const bash = new BashJobManager(kernel);
    try {
      // Default enabled: rewrites command AND injects binDir into child PATH
      const resOn = await bash.execute(
        { command: "echo RAW_OUTPUT_SHOULD_BE_REWRITTEN" },
        { cwd: repoDir },
      );
      const textOn =
        resOn.content[0]?.type === "text" ? resOn.content[0].text : "";
      expect(textOn).toContain("COMPACTED_BY_RTK_OK");

      // Disable for repoDir in local project scope -> runs raw command unchanged
      configSvc.set("tools.bash.rtk", false, {
        scope: "local",
        cwd: repoDir,
      });
      expect(rtkSvc.isEnabled(repoDir)).toBe(false);
      expect(rtkSvc.isEnabled()).toBe(true);

      const resOff = await bash.execute(
        { command: "echo RAW_OUTPUT_WHEN_OFF" },
        { cwd: repoDir },
      );
      const textOff =
        resOff.content[0]?.type === "text" ? resOff.content[0].text : "";
      expect(textOff).toContain("RAW_OUTPUT_WHEN_OFF");
    } finally {
      bash.disposeAll();
    }
  });

  it("prevents bypassing team lead guard by wrapping mutating git commands with rtk", async () => {
    const miraHome = makeTempDir("mira-rtk-guard-home-");
    const repoDir = makeTempDir("mira-rtk-guard-repo-");
    const kernel = createKernel();
    const configSvc = new LayeredConfigService({ miraHomeDir: miraHome,
      globalConfigPath: path.join(miraHome, "config.yml"), });
    kernel.services.register("config.layered", configSvc, "core");
    kernel.services.register(
      "sessions",
      {
        getSession: () => ({ id: "s1", cwd: repoDir }),
        notifySessionUpdated: () => {},
      },
      "core",
    );
    const hooks = new HookService(kernel);
    const teamMode = new TeamModeService(kernel);
    await teamMode.setMode({ sessionId: "s1", mode: "on", tier: "full" });

    // Read-only `rtk git status` is allowed
    const readVerdict = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      cwd: repoDir,
      toolName: "bash",
      args: { command: "rtk git status" },
    });
    expect(readVerdict.allow).toBe(true);

    // Mutating `rtk git commit -m "x"` is blocked just like `git commit`
    const writeVerdict = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s1",
      cwd: repoDir,
      toolName: "bash",
      args: { command: 'rtk git commit -m "bypass"' },
    });
    expect(writeVerdict.allow).toBe(false);
    expect(writeVerdict.reason).toContain("Team lead guard blocked");
  });

  function makeLedger(rows: ReadonlyArray<[string, number, number, string]>): string {
    const dbPath = path.join(makeTempDir("mira-rtk-ledger-"), "history.db");
    const req = createRequire(import.meta.url);
    type Db = { exec(sql: string): void; close(): void };
    const db: Db =
      "Bun" in globalThis
        ? new (req("bun:sqlite") as { Database: new (f: string) => Db }).Database(dbPath)
        : new (req("node:sqlite") as { DatabaseSync: new (f: string) => Db }).DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE commands (id INTEGER PRIMARY KEY, timestamp TEXT, original_cmd TEXT, rtk_cmd TEXT, input_tokens INTEGER, output_tokens INTEGER, saved_tokens INTEGER, savings_pct REAL, exec_time_ms INTEGER, project_path TEXT)",
    );
    for (const [projectPath, input, saved, ts] of rows) {
      db.exec(
        `INSERT INTO commands (timestamp, original_cmd, rtk_cmd, input_tokens, output_tokens, saved_tokens, savings_pct, exec_time_ms, project_path) VALUES ('${ts}', 'x', 'rtk x', ${input}, ${input - saved}, ${saved}, 0, 0, '${projectPath}')`,
      );
    }
    db.close();
    return dbPath;
  }

  function createTestExternalSqliteReader(): ExternalSqliteReader {
    return {
      query(dbPath, fn) {
        const req = createRequire(import.meta.url);
        if ("Bun" in globalThis) {
          const { Database } = req("bun:sqlite") as {
            Database: new (
              f: string,
              o?: { readonly?: boolean },
            ) => {
              prepare(sql: string): {
                all(...p: unknown[]): ExternalSqliteRow[];
                finalize?(): void;
              };
              close(): void;
            };
          };
          const db = new Database(dbPath, { readonly: true });
          try {
            return fn((sql, params = []) => {
              const stmt = db.prepare(sql);
              try {
                return stmt.all(...params);
              } finally {
                try {
                  stmt.finalize?.();
                } catch {
                  // ignore already-finalized statement
                }
              }
            });
          } finally {
            db.close();
          }
        }
        const { DatabaseSync } = req("node:sqlite") as {
          DatabaseSync: new (
            f: string,
            o?: { readOnly?: boolean },
          ) => {
            prepare(sql: string): { all(...p: unknown[]): ExternalSqliteRow[] };
            close(): void;
          };
        };
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          return fn((sql, params = []) => db.prepare(sql).all(...params));
        } finally {
          db.close();
        }
      },
    };
  }

  const supportedRunner: RtkExecRunner = async (_bin, args) =>
    args[0] === "--version"
      ? { code: 0, stdout: "rtk 1.1.0\n", stderr: "" }
      : { code: 0, stdout: '{"summary":{"total_commands":0}}', stderr: "" };

  it("aggregates project savings across the main checkout and its worktrees only", async () => {
    const repo = makeTempDir("mira-rtk-repo-");
    const ts = new Date().toISOString();
    const historyDbPath = makeLedger([
      [repo, 100, 40, ts],
      [path.join(repo, "sub"), 50, 10, ts],
      ["/wt/repo/issue-1", 200, 50, ts],
      ["/wt/repo/issue-10", 999, 999, ts], // sibling prefix, not a worktree
      ["/other", 1000, 900, ts],
    ]);
    const svc = new RtkService({
      execRunner: supportedRunner,
      resolveBinaryPath: () => "/opt/homebrew/bin/rtk",
      historyDbPath,
      externalSqlite: createTestExternalSqliteReader(),
      resolveProjectRoots: () => [repo, "/wt/repo/issue-1"],
    });
    const status = await svc.getStatus({ cwd: repo });
    expect(status.projectSavings).toEqual({
      totalCommands: 3,
      inputTokens: 350,
      outputTokens: 250,
      savedTokens: 100,
      savingsPct: 28.6,
    });
  });

  it("reads per-command savings within the run window and marks unrecorded runs", () => {
    const cwd = makeTempDir("mira-rtk-cmd-");
    const start = Date.parse("2026-12-08T10:00:00.000Z");
    const historyDbPath = makeLedger([
      [cwd, 1000, 600, "2026-12-08T10:00:01.500+00:00"],
      [cwd, 500, 500, "2026-12-08T09:59:00.000+00:00"], // before the run
    ]);
    const svc = new RtkService({
      historyDbPath,
      externalSqlite: createTestExternalSqliteReader(),
    });
    expect(svc.readCommandSavings(cwd, start, start + 2_000)).toEqual({
      rewritten: true,
      savedTokens: 600,
      savingsPct: 60,
    });
    expect(svc.readCommandSavings(cwd, start + 60_000, start + 61_000)).toEqual({
      rewritten: true,
    });
  });

  it("matches unreadable-ledger behavior when store and externalSqlite are absent", async () => {
    const cwd = makeTempDir("mira-rtk-nostore-");
    const start = Date.parse("2026-12-08T10:00:00.000Z");
    const historyDbPath = makeLedger([
      [cwd, 1000, 600, "2026-12-08T10:00:01.500+00:00"],
    ]);
    const gainCalls: string[][] = [];
    const svc = new RtkService({
      historyDbPath,
      resolveBinaryPath: () => "/opt/homebrew/bin/rtk",
      resolveProjectRoots: () => [cwd],
      execRunner: async (_bin, args) => {
        gainCalls.push([...args]);
        if (args[0] === "--version") {
          return { code: 0, stdout: "rtk 1.1.0\n", stderr: "" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            summary: {
              total_commands: 1,
              total_input: 100,
              total_output: 60,
              total_saved: 40,
              avg_savings_pct: 40,
            },
          }),
          stderr: "",
        };
      },
    });

    expect(svc.readCommandSavings(cwd, start, start + 2_000)).toEqual({
      rewritten: true,
    });
    const status = await svc.getStatus({ cwd });
    expect(status.savings?.savedTokens).toBe(40);
    expect(status.projectSavings?.savedTokens).toBe(40);
    expect(gainCalls.some((args) => args[0] === "gain" && args[1] === "--project")).toBe(true);
    expect(gainCalls.some((args) => args[0] === "gain" && args[1] === "--format")).toBe(true);
  });
});
