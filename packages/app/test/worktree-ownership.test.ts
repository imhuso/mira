import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  GitService,
  MiraConfigStore,
  SessionService,
  type SessionSummary,
} from "../src/index.ts";
import {
  extractGitWorktreeAddPaths,
  extractNamedPaths,
  isLinkedWorktreeDir,
} from "../src/session/worktree-ownership.ts";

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
  /** Reports the command the way a runtime with its own shell tool does. */
  readonly tool?: { readonly name: string; readonly field: string };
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
          yield {
            type: "tool.start",
            id,
            name: step.tool?.name ?? "bash",
            input: { [step.tool?.field ?? "command"]: step.command },
          };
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
  return { kernel, sessions, router };
}

const MODEL = { provider: "stub", id: "stub-model" };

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

describe("worktree state across agent, lead and user actions", () => {
  for (const mode of [true, undefined]) {
    it(`binds a worktree created by a script with worktree mode ${mode ? "on" : "off"}`, async () => {
      const fx = initRepo();
      const target = path.join(fx.projectWorktreeDir, "order-items-edit");
      const { sessions, router } = setup(fx, {
        "task-A": [
          {
            command: `W=${target}\nscripts/wt.sh feature/order-items-edit --dir "$W" --print`,
            run: () => addWorktree(fx.repoDir, target, "feature/order-items-edit"),
          },
        ],
      });
      try {
        const a = await sessions.createSession({
          cwd: fx.repoDir,
          model: MODEL,
          ...(mode ? { worktree: true } : {}),
        });
        const after = await prompt(router, a.id, "task-A");
        expect(after.worktree?.enabled).toBe(true);
        expect(real(after.worktree?.path)).toBe(real(target));
        expect(after.worktree?.branch).toBe("feature/order-items-edit");
        expect(real(after.cwd)).toBe(real(target));
        await expect(sessions.setWorktreeMode(a.id, false)).rejects.toMatchObject({
          code: "WORKTREE_IN_USE",
        });
      } finally {
        await router.dispose();
        await sessions.disposeAll();
      }
    });
  }

  it("binds for a runtime whose shell tool uses other names", async () => {
    const fx = initRepo();
    const target = path.join(fx.projectWorktreeDir, "order-items-edit");
    const { sessions, router } = setup(fx, {
      "task-A": [
        {
          command: `./wt.sh feature/order-items-edit --dir ${target}`,
          tool: { name: "run_command", field: "CommandLine" },
          run: () => addWorktree(fx.repoDir, target, "feature/order-items-edit"),
        },
      ],
    });
    try {
      const a = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const after = await prompt(router, a.id, "task-A");
      expect(real(after.worktree?.path)).toBe(real(target));
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("does not adopt an existing worktree a command only mentions", async () => {
    const fx = initRepo();
    const target = path.join(fx.projectWorktreeDir, "someone-else");
    addWorktree(fx.repoDir, target, "fix/someone-else");
    const { sessions, router } = setup(fx, {
      "task-A": [{ command: `git -C ${target} status` }],
    });
    try {
      const a = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const after = await prompt(router, a.id, "task-A");
      expect(after.worktree).toBeUndefined();
      expect(after.cwd).toBe(a.cwd);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("stays unbound when a lead prepares one worktree per agent with the mode off", async () => {
    const fx = initRepo();
    const one = path.join(fx.projectWorktreeDir, "one");
    const two = path.join(fx.projectWorktreeDir, "two");
    const { sessions, router } = setup(fx, {
      "task-A": [
        { command: addCmd(fx.repoDir, one, "fix/one"), run: () => addWorktree(fx.repoDir, one, "fix/one") },
        { command: addCmd(fx.repoDir, two, "fix/two"), run: () => addWorktree(fx.repoDir, two, "fix/two") },
      ],
    });
    try {
      const a = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const after = await prompt(router, a.id, "task-A");
      expect(after.worktree).toBeUndefined();
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("binds a reported worktree, but never one another session uses", async () => {
    const fx = initRepo();
    const target = path.join(path.dirname(fx.repoDir), "elsewhere", "claimed");
    addWorktree(fx.repoDir, target, "fix/claimed");
    const { sessions, router } = setup(fx, {});
    try {
      const a = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const b = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      await sessions.reportSessionWorktree(a.id, target);
      expect(real(sessions.getSession(a.id)?.worktree?.path)).toBe(real(target));
      await sessions.reportSessionWorktree(b.id, target);
      expect(sessions.getSession(b.id)?.worktree).toBeUndefined();
      await expect(
        router.dispatch("session.bindWorktree", { sessionId: b.id, path: target }),
      ).rejects.toMatchObject({ code: "WORKTREE_IN_USE" });
      // Reporting the main checkout, as a claim without a worktree does, changes nothing.
      await sessions.reportSessionWorktree(b.id, fx.repoDir);
      expect(sessions.getSession(b.id)?.worktree).toBeUndefined();
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("binds explicitly through the command and rejects paths outside the repository", async () => {
    const fx = initRepo();
    const other = initRepo();
    const target = path.join(fx.projectWorktreeDir, "mine");
    const foreign = path.join(other.projectWorktreeDir, "foreign");
    addWorktree(fx.repoDir, target, "fix/mine");
    addWorktree(other.repoDir, foreign, "fix/foreign");
    const { sessions, router } = setup(fx, {});
    try {
      const a = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      for (const bad of [foreign, fx.repoDir]) {
        await expect(
          router.dispatch("session.bindWorktree", { sessionId: a.id, path: bad }),
        ).rejects.toMatchObject({ code: "GIT_WORKTREE_FAILED" });
      }
      const bound = (await router.dispatch("session.bindWorktree", {
        sessionId: a.id,
        path: target,
      })) as SessionSummary;
      expect(real(bound.cwd)).toBe(real(target));
      expect(bound.worktree?.branch).toBe("fix/mine");
      expect(real(bound.projectCwd)).toBe(real(fx.repoDir));
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("refuses to switch while agents of an idle lead are running", async () => {
    const fx = initRepo();
    const { kernel, sessions, router } = setup(fx, {});
    let active = 1;
    const agents = kernel.services.get<{ countActiveSubagents(sessionId: string): number }>("agents");
    vi.spyOn(agents, "countActiveSubagents").mockImplementation(() => active);
    try {
      const a = await sessions.createSession({ cwd: fx.repoDir, model: MODEL, worktree: true });
      for (const enabled of [true, false]) {
        await expect(sessions.setWorktreeMode(a.id, enabled)).rejects.toMatchObject({
          code: "SESSION_BUSY",
        });
      }
      active = 0;
      expect((await sessions.setWorktreeMode(a.id, false)).worktree).toBeUndefined();
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("keeps worktrees recorded via owned, reported, or pending ownership state during pruneWorktrees (#51)", async () => {
    const fx = initRepo();
    const prevMiraHome = process.env.MIRA_HOME;
    const miraHome = path.dirname(fx.configPath);
    process.env.MIRA_HOME = miraHome;

    // Create a bare remote so branches created from HEAD have 0 unpushed commits and would otherwise be prunable.
    const remoteDir = path.join(miraHome, "remote.git");
    fs.mkdirSync(remoteDir, { recursive: true });
    git(remoteDir, ["init", "--bare"]);
    git(fx.repoDir, ["remote", "add", "origin", remoteDir]);
    git(fx.repoDir, ["push", "-u", "origin", "main"]);

    const ownedOne = path.join(fx.projectWorktreeDir, "owned-one");
    const ownedTwo = path.join(fx.projectWorktreeDir, "owned-two");
    const reportedWt = path.join(fx.projectWorktreeDir, "reported-wt");
    const pendingWt = path.join(fx.projectWorktreeDir, "pending-wt");
    const unusedWt = path.join(fx.projectWorktreeDir, "unused-clean");

    addWorktree(fx.repoDir, reportedWt, "fix/reported");
    addWorktree(fx.repoDir, unusedWt, "fix/unused");

    const pendingEntered = gate();
    const pendingRelease = gate();
    const reportEntered = gate();
    const reportRelease = gate();

    const { sessions, router } = setup(fx, {
      "lead-prep": [
        {
          command: addCmd(fx.repoDir, ownedOne, "fix/owned-one"),
          run: () => addWorktree(fx.repoDir, ownedOne, "fix/owned-one"),
        },
        {
          command: addCmd(fx.repoDir, ownedTwo, "fix/owned-two"),
          run: () => addWorktree(fx.repoDir, ownedTwo, "fix/owned-two"),
        },
      ],
      "pending-cmd": [
        {
          command: addCmd(fx.repoDir, pendingWt, "fix/pending"),
          run: async () => {
            addWorktree(fx.repoDir, pendingWt, "fix/pending");
            pendingEntered.resolve();
            await pendingRelease.promise;
          },
        },
      ],
      "reported-turn": [
        {
          command: "echo working",
          run: async () => {
            reportEntered.resolve();
            await reportRelease.promise;
          },
        },
      ],
    });

    try {
      // 1. Unbound lead that created two worktrees with worktree mode off -> ownedWorktreeAddPaths
      const lead = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const afterLead = await prompt(router, lead.id, "lead-prep");
      expect(afterLead.worktree).toBeUndefined();

      // 2. Running session with a worktree reported mid-turn -> reportedWorktreePaths (unbound until turn end)
      const reportedSession = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const reportedTurn = prompt(router, reportedSession.id, "reported-turn");
      await reportEntered.promise;
      await sessions.reportSessionWorktree(reportedSession.id, reportedWt);
      expect(sessions.getSession(reportedSession.id)?.worktree?.path).toBeUndefined();

      // 3. Running session whose in-flight bash command just created pendingWt -> pendingWorktreePaths
      const pendingSession = await sessions.createSession({ cwd: fx.repoDir, model: MODEL });
      const pendingTurn = prompt(router, pendingSession.id, "pending-cmd");
      await pendingEntered.promise;

      // Preview must retain all 4 owned/reported/pending worktrees and only mark unusedWt removable.
      const preview = await sessions.pruneWorktrees({ dryRun: true, project: fx.repoDir });
      const byReal = new Map(preview.items.map((item) => [real(item.path), item]));
      expect(byReal.get(real(ownedOne))).toMatchObject({ action: "retained", retainReason: "in_use" });
      expect(byReal.get(real(ownedTwo))).toMatchObject({ action: "retained", retainReason: "in_use" });
      expect(byReal.get(real(reportedWt))).toMatchObject({ action: "retained", retainReason: "running" });
      expect(byReal.get(real(pendingWt))).toMatchObject({ action: "retained", retainReason: "running" });
      expect(byReal.get(real(unusedWt))).toMatchObject({ action: "would_remove" });

      // Actual prune must remove only unusedWt and leave all 4 protected worktrees intact on disk.
      const realUnused = real(unusedWt);
      const pruned = await sessions.pruneWorktrees({ dryRun: false, project: fx.repoDir });
      const prunedByReal = new Map(
        pruned.items.map((item) => [fs.existsSync(item.path) ? real(item.path) : path.resolve(item.path), item]),
      );
      expect(prunedByReal.get(real(ownedOne))?.action).toBe("retained");
      expect(prunedByReal.get(real(ownedTwo))?.action).toBe("retained");
      expect(prunedByReal.get(real(reportedWt))?.action).toBe("retained");
      expect(prunedByReal.get(real(pendingWt))?.action).toBe("retained");
      expect(pruned.items.some((item) => item.action === "removed" && path.basename(item.path) === path.basename(realUnused))).toBe(true);
      expect(fs.existsSync(ownedOne)).toBe(true);
      expect(fs.existsSync(ownedTwo)).toBe(true);
      expect(fs.existsSync(reportedWt)).toBe(true);
      expect(fs.existsSync(pendingWt)).toBe(true);
      expect(fs.existsSync(unusedWt)).toBe(false);

      pendingRelease.resolve();
      reportRelease.resolve();
      await Promise.all([pendingTurn, reportedTurn]);
    } finally {
      pendingRelease.resolve();
      reportRelease.resolve();
      await router.dispose();
      await sessions.disposeAll();
      if (prevMiraHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevMiraHome;
      }
    }
  });
});

describe("extractNamedPaths", () => {
  it("finds absolute paths in assignments, options and quotes, but not relative ones or URLs", () => {
    expect(
      extractNamedPaths(`W=/w/a; ./x.sh --dir="$HOME/b" '~/c' src/d https://example.com/e "$W/f"`),
    ).toEqual(["/w/a", path.join(os.homedir(), "b"), path.join(os.homedir(), "c")]);
  });
});

describe("isLinkedWorktreeDir", () => {
  it("tells a linked worktree from a main checkout, a missing path and a regular file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-probe-"));
    tempDirs.push(root);
    const linked = path.join(root, "linked");
    const main = path.join(root, "main");
    const file = path.join(root, "notes.md");
    fs.mkdirSync(linked);
    fs.writeFileSync(path.join(linked, ".git"), "gitdir: /repo/.git/worktrees/linked\n");
    fs.mkdirSync(path.join(main, ".git"), { recursive: true });
    fs.writeFileSync(file, "");

    expect(isLinkedWorktreeDir(linked)).toBe(true);
    expect(isLinkedWorktreeDir(main)).toBe(false);
    expect(isLinkedWorktreeDir(path.join(root, "missing"))).toBe(false);
    expect(isLinkedWorktreeDir(file)).toBe(false);
  });

  it("does not throw when stat reports ENOTDIR, as Bun does for a path below a regular file", () => {
    const stat = vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" });
    });
    try {
      expect(isLinkedWorktreeDir("/dev/null")).toBe(false);
    } finally {
      stat.mockRestore();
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
