import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type BashJobManager, registerCoreBashTool } from "@mira/app";
import { Kernel } from "@mira/kernel";
import { SANDBOX_PROVIDER_POINT, type SandboxProvider } from "@mira/sandbox-api";
import { createMacosSandboxProvider } from "@mira/sandbox-macos";
import type { ToolResult } from "@mira/tool-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Core's command path with the real operating system sandbox. The provider does not hide process
 * details, so Core refuses it; the wrapper below claims that it does, for this test only.
 */
describe.skipIf(process.platform !== "darwin")("untrusted commands in the macOS sandbox", () => {
  let base: string;
  let repo: string;
  let worktree: string;
  let kernel: Kernel;
  let bash: BashJobManager;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const run = (command: string, sessionId = "s1"): Promise<ToolResult> =>
    bash.execute(
      { command, timeout: 60 },
      { cwd: worktree, metadata: { sessionId, untrustedOrigin: true } },
    );
  const textOf = (result: ToolResult): string =>
    result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

  beforeAll(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-untrusted-cmd-")));
    repo = path.join(base, "repo");
    worktree = path.join(base, "wt");
    fs.mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    fs.writeFileSync(path.join(repo, "sum.ts"), "export const sum = (a: number, b: number) => a + b;\n");
    fs.writeFileSync(
      path.join(repo, "sum.test.ts"),
      'import { expect, test } from "bun:test";\nimport { sum } from "./sum.ts";\ntest("sum", () => expect(sum(1, 2)).toBe(3));\n',
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    git(repo, "worktree", "add", "-b", "task", worktree);

    kernel = new Kernel();
    bash = registerCoreBashTool(kernel);
    const real = createMacosSandboxProvider();
    kernel.contributions.add(
      SANDBOX_PROVIDER_POINT,
      {
        id: "claims-everything",
        capabilities: { ...real.capabilities, processDetailsHidden: true },
        prepare: (request) => real.prepare(request),
      } satisfies SandboxProvider,
      "test",
    );
  });

  afterAll(async () => {
    bash.disposeAll();
    await kernel.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("refuses the provider as it is", async () => {
    const plain = new Kernel();
    const manager = registerCoreBashTool(plain);
    plain.contributions.add(SANDBOX_PROVIDER_POINT, createMacosSandboxProvider(), "test");
    const refused = await manager.execute(
      { command: "true" },
      { cwd: worktree, metadata: { sessionId: "s", untrustedOrigin: true } },
    );
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("no sandbox on this computer can fully confine them");
    await plain.dispose();
  });

  it("runs scripts, unit tests and read-only git in the task directory", async () => {
    const work = await run(
      `echo 'import { sum } from "./sum.ts"; console.log("sum", sum(2, 3))' >run.ts && bun run.ts && bun test sum.test.ts 2>&1 && git status --porcelain && git log --oneline`,
    );
    expect(work.isError, textOf(work)).toBeFalsy();
    expect(textOf(work)).toContain("sum 5");
    expect(textOf(work)).toContain("1 pass");
    expect(textOf(work)).toContain("?? run.ts");
    expect(textOf(work)).toContain("init");
  });

  it("remembers only commands that succeeded, per task directory", async () => {
    const other = path.join(base, "wt-evidence");
    git(repo, "worktree", "add", "-b", "evidence", other);
    const runThere = (command: string) =>
      bash.execute(
        { command, timeout: 60 },
        { cwd: other, metadata: { sessionId: "evidence", untrustedOrigin: true } },
      );
    try {
      expect((await runThere("exit 3")).isError).toBe(true);
      expect(await bash.sandbox.lastSuccessAt(other)).toBeUndefined();
      const before = Date.now();
      expect((await runThere("true")).isError).toBeFalsy();
      expect(await bash.sandbox.lastSuccessAt(path.join(other, "."))).toBeGreaterThanOrEqual(before);
    } finally {
      git(repo, "worktree", "remove", "--force", other);
      git(repo, "branch", "-D", "evidence");
    }
  });

  it("cannot change hooks, config or refs, directly or through git", async () => {
    const common = path.join(repo, ".git");
    const before = fs.readFileSync(path.join(common, "config"), "utf8");
    for (const command of [
      `printf '#!/bin/sh\\n' >'${common}/hooks/pre-commit'`,
      "git config core.fsmonitor ./evil.sh",
      "git config --worktree core.hooksPath .",
      "echo 'gitdir: elsewhere' >.git",
      "rm -f .git",
      "git commit --allow-empty -m x",
      "git update-ref refs/heads/x HEAD",
      "mkdir .mira",
    ]) {
      expect((await run(command)).isError, command).toBe(true);
    }
    expect(fs.readFileSync(path.join(common, "config"), "utf8")).toBe(before);
    expect(fs.existsSync(path.join(common, "hooks", "pre-commit"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, ".mira"))).toBe(false);
    expect(git(worktree, "for-each-ref", "--format=%(refname)").trim().split("\n")).toEqual([
      "refs/heads/main",
      "refs/heads/task",
    ]);
  });

  it("passes no variable of Core and nothing between sessions", async () => {
    process.env.MIRA_FAKE_TOKEN = "FAKE-SECRET-MARKER";
    try {
      const env = textOf(await run('env; echo note >"$TMPDIR/note"; echo "tmp=$TMPDIR"'));
      expect(env).not.toMatch(/FAKE-SECRET-MARKER|MIRA_|SSH_AUTH_SOCK|DOCKER_HOST|_proxy/i);
      const note = path.join(/tmp=(.+)/.exec(env)![1]!, "note");
      expect(fs.existsSync(note)).toBe(true);
      expect((await run(`cat '${note}'`, "s2")).isError).toBe(true);
      bash.sandbox.disposeSession("s1");
      expect(fs.existsSync(note)).toBe(false);
    } finally {
      delete process.env.MIRA_FAKE_TOKEN;
    }
  });

  it("tells the session that the owner has to install dependencies", async () => {
    // A closed port on this machine: the command cannot reach any other host either.
    const failed = await run("bun add left-pad --registry http://127.0.0.1:9");
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("the owner has to install them");
  });

  it("stops a command at its timeout together with what it started", async () => {
    const result = await bash.execute(
      { command: "sleep 300 & echo pid=$!; wait", timeout: 1 },
      { cwd: worktree, metadata: { sessionId: "s1", untrustedOrigin: true } },
    );
    expect(textOf(result)).toContain("stopped after 1s");
    const pid = Number(/pid=(\d+)/.exec(textOf(result))![1]);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
