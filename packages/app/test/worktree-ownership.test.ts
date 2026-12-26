import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  GitService,
  MiraConfigStore,
  SessionService,
  type SessionSummary,
} from "../src/index.ts";
import { extractGitWorktreeAddPaths } from "../src/session/worktree-ownership.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

interface Fixture {
  readonly repoDir: string;
  readonly managedBase: string;
  readonly projectWorktreeDir: string;
  readonly configPath: string;
}

function initRepo(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-owner-"));
  tempDirs.push(root);
  const repoDir = path.join(root, "repo");
  const managedBase = path.join(root, "managed-worktrees");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# repo\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "init"]);
  return {
    repoDir,
    managedBase,
    projectWorktreeDir: path.join(managedBase, "repo"),
    configPath: path.join(root, "config.yml"),
  };
}

function addWorktree(repoDir: string, target: string, branch: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  git(repoDir, ["worktree", "add", "-b", branch, target, "HEAD"]);
}

function addCmd(repoDir: string, target: string, branch: string): string {
  return `mkdir -p "${path.dirname(target)}" && git -C "${repoDir}" worktree add -b "${branch}" "${target}" HEAD`;
}

interface Step {
  readonly command: string;
  readonly run?: () => void | Promise<void>;
}

/** Runtime whose turn is chosen by a marker in the prompt text, so concurrent sessions stay deterministic. */
function createRuntime(script: Record<string, Step[]>): AgentRuntime {
  let seq = 0;
  return {
    id: "stub",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      modelSwitching: false,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["default"],
    }),
    listModels: async () => [
      { provider: "stub", id: "stub-model", name: "Stub", contextWindow: 128_000 },
    ],
    supportedApis: () => [],
    resumeSession: async () => {
      throw new Error("not implemented");
    },
    createSession: async () => ({
      ref: { runtimeId: "stub", sessionId: `rt-${++seq}` },
      setModel: async () => {},
      setAllowedWriteRoots: async () => {},
      abort: async () => {},
      respond: async () => {},
      dispose: async () => {},
      async *prompt(input): AsyncIterable<RuntimeEvent> {
        const key = Object.keys(script).find((k) => input.text.includes(k));
        const steps = key ? script[key]! : [];
        for (const [i, step] of steps.entries()) {
          const id = `${key}-${i}`;
          yield { type: "tool.start", id, name: "bash", input: { command: step.command } };
          await step.run?.();
          yield { type: "tool.end", id, output: "ok" };
        }
        yield { type: "turn.end", reason: "done" };
      },
    }),
  };
}

function setup(fx: Fixture, script: Record<string, Step[]>) {
  const kernel = createKernel();
  const configStore = new MiraConfigStore(fx.configPath);
  configStore.update((cur) => ({ ...cur, worktreeDir: fx.managedBase }));
  kernel.services.register("mira.config.store", configStore, "test");
  kernel.services.register("runtime", createRuntime(script), "test");
  const gitSvc = new GitService(configStore);
  kernel.services.register("git", gitSvc, "test");
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, undefined, gitSvc);
  return { sessions, router };
}

async function prompt(router: CoreRpcRouter, sessionId: string, text: string): Promise<SessionSummary> {
  await router.dispatch("session.prompt", { sessionId, text, wait: true });
  return (await router.dispatch("session.get", { sessionId })) as SessionSummary;
}

const real = (p: string | undefined): string => fs.realpathSync(p ?? "");

/** Promise.withResolvers is outside this repo's TS lib target. */
function gate(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("worktree ownership on lazy binding", () => {
  it("binds each concurrently started session only to the worktree its own command created", async () => {
    const fx = initRepo();
    const wtA = path.join(fx.projectWorktreeDir, "perf-prompt-cache-549");
    const wtB = path.join(fx.projectWorktreeDir, "fix-569");
    const bCreated = gate();
    const aCreated = gate();
    const { sessions, router } = setup(fx, {
      "task-A": [
        // A's first bash ends while only B's worktree exists: detection runs and must not adopt it.
        { command: "git status", run: () => bCreated.promise },
        {
          command: addCmd(fx.repoDir, wtA, "perf/prompt-cache-549"),
          run: () => {
            addWorktree(fx.repoDir, wtA, "perf/prompt-cache-549");
            aCreated.resolve();
          },
        },
      ],
      "task-B": [
        {
          command: addCmd(fx.repoDir, wtB, "fix/569"),
          run: () => {
            addWorktree(fx.repoDir, wtB, "fix/569");
            bCreated.resolve();
          },
        },
        // B keeps running until A has created its worktree, so both are unbound new candidates.
        { command: "git status", run: () => aCreated.promise },
      ],
    });
    try {
      const opts = { cwd: fx.repoDir, model: { provider: "stub", id: "stub-model" }, worktree: true };
      const a = await sessions.createSession(opts);
      const b = await sessions.createSession(opts);
      const [afterA, afterB] = await Promise.all([
        prompt(router, a.id, "task-A"),
        prompt(router, b.id, "task-B"),
      ]);
      expect(real(afterA.worktree?.path)).toBe(real(wtA));
      expect(afterA.worktree?.branch).toBe("perf/prompt-cache-549");
      expect(real(afterA.cwd)).toBe(real(wtA));
      expect(real(afterB.worktree?.path)).toBe(real(wtB));
      expect(afterB.worktree?.branch).toBe("fix/569");
      expect(real(afterB.cwd)).toBe(real(wtB));
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("does not bind a worktree another process created when its own commands never added one", async () => {
    const fx = initRepo();
    const foreign = path.join(fx.projectWorktreeDir, "someone-else");
    const { sessions, router } = setup(fx, {
      "task-A": [
        { command: "bun test", run: () => addWorktree(fx.repoDir, foreign, "fix/someone-else") },
      ],
    });
    try {
      const a = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const after = await prompt(router, a.id, "task-A");
      expect(after.worktree?.path).toBeUndefined();
      expect(after.cwd).toBe(a.cwd);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("binds by Issue-number evidence when the command text does not name the path", async () => {
    const fx = initRepo();
    const mine = path.join(fx.projectWorktreeDir, "issue-573");
    const other = path.join(fx.projectWorktreeDir, "issue-574");
    const { sessions, router } = setup(fx, {
      "task-A": [
        {
          command: "./scripts/new-worktree.sh",
          run: () => {
            addWorktree(fx.repoDir, other, "fix/574-other");
            addWorktree(fx.repoDir, mine, "fix/573-worktree-ownership");
          },
        },
      ],
    });
    try {
      const a = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        metadata: { issueNumbers: [573] },
      });
      const after = await prompt(router, a.id, "task-A");
      expect(real(after.worktree?.path)).toBe(real(mine));
      expect(after.worktree?.branch).toBe("fix/573-worktree-ownership");
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });
});

describe("extractGitWorktreeAddPaths", () => {
  it("resolves targets against -C, cd and quoting, and skips option values", () => {
    expect(
      extractGitWorktreeAddPaths(
        `mkdir -p "/w/p" && git -C "/repo" worktree add -b "fix/1" "/w/p/a b" HEAD`,
        "/cwd",
      ),
    ).toEqual(["/w/p/a b"]);
    expect(
      extractGitWorktreeAddPaths("cd /repo && git worktree add --detach -B x ../wt/one main", "/cwd"),
    ).toEqual([path.resolve("/wt/one")]);
    expect(
      extractGitWorktreeAddPaths("git -C /repo -C sub worktree add rel; git worktree add -f /abs", "/cwd"),
    ).toEqual(["/repo/sub/rel", "/abs"]);
    expect(extractGitWorktreeAddPaths(`git worktree add "$HOME/wt"`, "/cwd")).toEqual([
      path.join(os.homedir(), "wt"),
    ]);
  });

  it("ignores commands that do not add a worktree", () => {
    expect(extractGitWorktreeAddPaths("git worktree list && echo 'git worktree add /x'", "/cwd")).toEqual([]);
    expect(extractGitWorktreeAddPaths("git status", "/cwd")).toEqual([]);
  });
});
