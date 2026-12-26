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

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
  }).trim();
}

function realpath(p: string): string {
  return fs.realpathSync(p);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly root: string;
  readonly repoDir: string;
  /** `<managedBase>/repo` — the session's projectWorktreeDir. */
  readonly projectWorktreeDir: string;
  readonly configPath: string;
  readonly managedBase: string;
}

function initFixture(): Fixture {
  const root = makeTempDir("mira-wt-binding-");
  const repoDir = path.join(root, "repo");
  const managedBase = path.join(root, "managed-worktrees");
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(repoDir, ["init", "-b", "main"]);
  runGitSync(repoDir, ["config", "user.email", "test@example.com"]);
  runGitSync(repoDir, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# repo\n", "utf8");
  runGitSync(repoDir, ["add", "README.md"]);
  runGitSync(repoDir, ["commit", "-m", "initial commit"]);
  return {
    root,
    repoDir,
    managedBase,
    projectWorktreeDir: path.join(managedBase, "repo"),
    configPath: path.join(root, "config.yml"),
  };
}

function addWorktree(repoDir: string, target: string, branch: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  runGitSync(repoDir, ["worktree", "add", "-b", branch, target, "HEAD"]);
}

/** The bash command an agent runs to create `target` (ownership evidence). */
function addCmd(repoDir: string, target: string, branch: string): string {
  return `mkdir -p "${path.dirname(target)}" && git -C "${repoDir}" worktree add -b "${branch}" "${target}" HEAD`;
}

/** A scripted turn: the bash command text the agent "runs" plus the side effect it has. */
type ScriptedTurn =
  | (() => void | Promise<void>)
  | { readonly command: string; readonly run?: () => void | Promise<void> };

/** Each prompt() call runs the next queued turn action (simulating the agent's bash work). */
function createScriptedRuntime(turns: ScriptedTurn[]): AgentRuntime {
  let seq = 0;
  let turn = 0;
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
    createSession: async () => {
      const id = `rt-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        setModel: async () => {},
        setAllowedWriteRoots: async () => {},
        abort: async () => {},
        respond: async () => {},
        dispose: async () => {},
        async *prompt(): AsyncIterable<RuntimeEvent> {
          const scripted = turns[turn++];
          const action = typeof scripted === "function" ? scripted : scripted?.run;
          const command = typeof scripted === "object" ? scripted.command : "ls";
          yield {
            type: "tool.start",
            id: `tc-${turn}`,
            name: "bash",
            input: { cmd: command },
          };
          await action?.();
          yield { type: "tool.end", id: `tc-${turn}`, output: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
      };
    },
  };
}

function setupHarness(fx: Fixture, turns: ScriptedTurn[]) {
  const kernel = createKernel();
  const configStore = new MiraConfigStore(fx.configPath);
  configStore.update((cur) => ({ ...cur, worktreeDir: fx.managedBase }));
  kernel.services.register("mira.config.store", configStore, "test");
  kernel.services.register("runtime", createScriptedRuntime(turns), "test");
  const git = new GitService(configStore);
  kernel.services.register("git", git, "test");
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, undefined, git);
  return { kernel, sessions, router };
}

async function runTurn(
  router: CoreRpcRouter,
  sessionId: string,
  text: string,
): Promise<SessionSummary> {
  await router.dispatch("session.prompt", { sessionId, text, wait: true });
  return (await router.dispatch("session.get", { sessionId })) as SessionSummary;
}

describe("Session worktree binding (agent-created worktree detection)", () => {
  it("(a) ignores a worktree created outside projectWorktreeDir", async () => {
    const fx = initFixture();
    const outside = path.join(fx.root, "elsewhere", "other-issue");
    const { sessions, router } = setupHarness(fx, [
      () => addWorktree(fx.repoDir, outside, "fix/other-issue"),
    ]);
    try {
      const created = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const after = await runTurn(router, created.id, "go");
      expect(after.worktree?.path).toBeUndefined();
      expect(after.worktree?.branch).toBeUndefined();
      expect(after.cwd).toBe(created.cwd);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(b) eagerly creates and binds the worktree on createSession when worktreeBranch is provided", async () => {
    const fx = initFixture();
    const expectedPath = path.join(fx.projectWorktreeDir, "fix-issue-7");
    const { sessions, router } = setupHarness(fx, [() => {}]);
    try {
      const created = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: " fix/issue-7 ",
      });
      expect(created.worktree?.branch).toBe("fix/issue-7");
      expect(realpath(created.worktree?.path ?? "")).toBe(realpath(expectedPath));
      expect(realpath(created.cwd)).toBe(realpath(expectedPath));
      expect(created.projectCwd).toBe(fx.repoDir);
      expect(fs.existsSync(expectedPath)).toBe(true);
      expect(runGitSync(fx.repoDir, ["status", "--porcelain"])).toBe("");

      const after = await runTurn(router, created.id, "go");
      expect(realpath(after.cwd)).toBe(realpath(expectedPath));
      expect(after.worktree?.branch).toBe("fix/issue-7");
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(c) reuses an existing linked worktree when worktreeBranch already exists", async () => {
    const fx = initFixture();
    const target = path.join(fx.projectWorktreeDir, "issue-7");
    addWorktree(fx.repoDir, target, "fix/issue-7");
    const { sessions, router } = setupHarness(fx, [() => {}]);
    try {
      const created = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: " fix/issue-7 ",
      });
      expect(created.worktree?.branch).toBe("fix/issue-7");
      expect(realpath(created.worktree?.path ?? "")).toBe(realpath(target));
      expect(realpath(created.cwd)).toBe(realpath(target));
      expect(created.projectCwd).toBe(fx.repoDir);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(d) never rebinds once a worktree is bound", async () => {
    const fx = initFixture();
    const first = path.join(fx.projectWorktreeDir, "first");
    const second = path.join(fx.projectWorktreeDir, "second");
    const { sessions, router } = setupHarness(fx, [
      {
        command: addCmd(fx.repoDir, first, "mira/first"),
        run: () => addWorktree(fx.repoDir, first, "mira/first"),
      },
      {
        command: addCmd(fx.repoDir, second, "mira/second"),
        run: () => addWorktree(fx.repoDir, second, "mira/second"),
      },
    ]);
    try {
      const created = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const bound = await runTurn(router, created.id, "turn 1");
      expect(realpath(bound.worktree?.path ?? "")).toBe(realpath(first));
      expect(bound.worktree?.branch).toBe("mira/first");

      const after = await runTurn(router, created.id, "turn 2");
      expect(realpath(after.worktree?.path ?? "")).toBe(realpath(first));
      expect(after.worktree?.branch).toBe("mira/first");
      expect(realpath(after.cwd)).toBe(realpath(first));
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(e) does not bind when no suggestedBranch and multiple in-dir candidates appear", async () => {
    const fx = initFixture();
    const a = path.join(fx.projectWorktreeDir, "a");
    const b = path.join(fx.projectWorktreeDir, "b");
    const { sessions, router } = setupHarness(fx, [
      {
        command: `${addCmd(fx.repoDir, a, "mira/a")} && ${addCmd(fx.repoDir, b, "mira/b")}`,
        run: () => {
          addWorktree(fx.repoDir, a, "mira/a");
          addWorktree(fx.repoDir, b, "mira/b");
        },
      },
    ]);
    try {
      const created = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const after = await runTurn(router, created.id, "go");
      expect(after.worktree?.path).toBeUndefined();
      expect(after.cwd).toBe(created.cwd);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(f) ignores a single new worktree already referenced by another active session", async () => {
    const fx = initFixture();
    const otherWt = path.join(fx.projectWorktreeDir, "other-session-wt");
    const cwdOnlyWt = path.join(fx.projectWorktreeDir, "cwd-only-wt");
    let sessions!: SessionService;
    let router!: CoreRpcRouter;
    let otherSessionId = "";

    const harness = setupHarness(fx, [
      // Turn 1 (sessionA): during sessionA's turn, sessionB creates and binds otherWt.
      async () => {
        const boundOther = await runTurn(router, otherSessionId, "create otherWt");
        expect(realpath(boundOther.worktree?.path ?? "")).toBe(realpath(otherWt));
        expect(realpath(boundOther.cwd)).toBe(realpath(otherWt));
      },
      // Turn 2 (sessionB): creates otherWt inside projectWorktreeDir.
      {
        command: addCmd(fx.repoDir, otherWt, "mira/other"),
        run: () => addWorktree(fx.repoDir, otherWt, "mira/other"),
      },
      // Turn 3 (sessionC): a new worktree appears, and another active session's cwd points to it.
      async () => {
        addWorktree(fx.repoDir, cwdOnlyWt, "mira/cwd-only");
        await sessions.createSession({
          cwd: cwdOnlyWt,
          model: { provider: "stub", id: "stub-model" },
        });
      },
    ]);
    sessions = harness.sessions;
    router = harness.router;

    try {
      const sessionA = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const sessionB = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      otherSessionId = sessionB.id;

      // otherWt is the sole new worktree in projectWorktreeDir during sessionA's turn,
      // but sessionB already references it via worktree.path and cwd → sessionA must not bind it.
      const afterA = await runTurn(router, sessionA.id, "go");
      expect(afterA.worktree?.path).toBeUndefined();
      expect(afterA.worktree?.branch).toBeUndefined();
      expect(afterA.cwd).toBe(sessionA.cwd);

      // cwdOnlyWt is the sole new worktree during sessionC's turn,
      // but another active session's cwd points to it → sessionC must not bind it.
      const sessionC = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const afterC = await runTurn(router, sessionC.id, "go");
      expect(afterC.worktree?.path).toBeUndefined();
      expect(afterC.worktree?.branch).toBeUndefined();
      expect(afterC.cwd).toBe(sessionC.cwd);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(g) rejects invalid or conflicting worktreeBranch without falling back to main checkout, and supports session.create RPC", async () => {
    const fx = initFixture();
    const occupiedTarget = path.join(fx.projectWorktreeDir, "issue-99");
    addWorktree(fx.repoDir, occupiedTarget, "fix/occupied-other");
    const { sessions, router } = setupHarness(fx, [() => {}]);
    try {
      await expect(
        sessions.createSession({
          cwd: fx.repoDir,
          model: { provider: "stub", id: "stub-model" },
          worktree: true,
          worktreeBranch: "bad..ref",
        }),
      ).rejects.toMatchObject({ code: "INVALID_WORKTREE_BRANCH" });

      await expect(
        sessions.createSession({
          cwd: fx.repoDir,
          model: { provider: "stub", id: "stub-model" },
          worktree: true,
          worktreeBranch: "main",
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_BRANCH_IN_MAIN" });

      await expect(
        sessions.createSession({
          cwd: fx.repoDir,
          model: { provider: "stub", id: "stub-model" },
          worktree: true,
          worktreeBranch: "issue-99",
        }),
      ).rejects.toMatchObject({ code: "WORKTREE_EXISTS" });

      const rpcCreated = (await router.dispatch("session.create", {
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: "feat/rpc-eager",
      })) as SessionSummary;
      expect(rpcCreated.worktree?.branch).toBe("feat/rpc-eager");
      expect(realpath(rpcCreated.cwd)).toBe(
        realpath(path.join(fx.projectWorktreeDir, "feat-rpc-eager")),
      );
      expect(rpcCreated.projectCwd).toBe(fx.repoDir);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(h) binds the root session's issue worktree when a child subagent creates it in lazy worktree mode", async () => {
    const fx = initFixture();
    const target = path.join(fx.projectWorktreeDir, "issue-2754");
    const scratch = path.join(fx.projectWorktreeDir, "mira-agent-scratch");
    const { sessions, router } = setupHarness(fx, [
      // Turn 1 (root lead): dispatches child without creating worktree itself
      () => {},
      // Turn 2 (child subagent): creates issue-2754 (plus an isolated scratch worktree that must be ignored)
      {
        command: `${addCmd(fx.repoDir, scratch, "mira/agent-coder-12345678")}\n${addCmd(fx.repoDir, target, "fix/2754-mall-empty-state")}`,
        run: () => {
          addWorktree(fx.repoDir, scratch, "mira/agent-coder-12345678");
          addWorktree(fx.repoDir, target, "fix/2754-mall-empty-state");
        },
      },
    ]);
    try {
      const root = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
      });
      const afterLeadTurn = await runTurn(router, root.id, "lead turn");
      expect(afterLeadTurn.worktree?.path).toBeUndefined();

      const child = await sessions.createSession({
        cwd: fx.repoDir,
        metadata: { parentSessionId: root.id },
        model: { provider: "stub", id: "stub-model" },
      });
      await runTurn(router, child.id, "child turn");

      const rootAfterChild = (await router.dispatch("session.get", {
        sessionId: root.id,
      })) as SessionSummary;
      expect(rootAfterChild.worktree?.branch).toBe("fix/2754-mall-empty-state");
      expect(realpath(rootAfterChild.worktree?.path ?? "")).toBe(realpath(target));
      expect(realpath(rootAfterChild.cwd)).toBe(realpath(target));
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(i) refreshes bound tool ctx.cwd after worktree bind and excludes waiting_input asks from hasRunningTurns", async () => {
    const fx = initFixture();
    const target = path.join(fx.projectWorktreeDir, "issue-2638");
    const observedToolCwds: string[] = [];
    let unblockAsk: (() => void) | undefined;
    let notifyEnteredAsk: (() => void) | undefined;
    const askReady = new Promise<void>((resolve) => {
      notifyEnteredAsk = resolve;
    });

    const kernel = createKernel();
    const configStore = new MiraConfigStore(fx.configPath);
    configStore.update((cur) => ({ ...cur, worktreeDir: fx.managedBase }));
    kernel.services.register("mira.config.store", configStore, "test");
    const git = new GitService(configStore);
    kernel.services.register("git", git, "test");

    let capturedTools: NonNullable<Parameters<AgentRuntime["createSession"]>[0]["tools"]> = [];
    let turnNum = 0;
    const rt: AgentRuntime = {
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
      createSession: async (opts) => {
        capturedTools = opts.tools ?? [];
        return {
          ref: { runtimeId: "stub", sessionId: "rt-504" },
          setModel: async () => {},
          setAllowedWriteRoots: async () => {},
          abort: async () => {},
          respond: async () => {},
          dispose: async () => {},
          async *prompt(): AsyncIterable<RuntimeEvent> {
            turnNum += 1;
            if (turnNum === 1) {
              addWorktree(fx.repoDir, target, "refactor/2638-log-severity");
              yield {
                type: "tool.start",
                id: "t1",
                name: "bash",
                input: { command: addCmd(fx.repoDir, target, "refactor/2638-log-severity") },
              };
              yield { type: "tool.end", id: "t1", output: "ok" };
              yield { type: "turn.end", reason: "done" };
              return;
            }
            const probe = capturedTools.find((t) => t.name === "probe_cwd");
            await probe?.execute({ id: "p1", arguments: {} }, { cwd: fx.repoDir });
            yield { type: "tool.start", id: "ask-call", name: "ask", input: {} };
            await new Promise<void>((resolve) => {
              unblockAsk = resolve;
              notifyEnteredAsk?.();
            });
            yield { type: "tool.end", id: "ask-call", output: "answered" };
            yield { type: "turn.end", reason: "done" };
          },
        };
      },
    };
    kernel.services.register("runtime", rt, "test");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, undefined, git);

    try {
      const created = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        tools: [
          {
            name: "probe_cwd",
            description: "probe",
            inputSchema: { type: "object" },
            execute: async (_call, ctx) => {
              if (ctx?.cwd) observedToolCwds.push(ctx.cwd);
              return { content: [{ type: "text", text: "ok" }] };
            },
          },
        ],
      });
      await runTurn(router, created.id, "turn 1 bind wt");

      const turn2 = sessions.beginPrompt(created.id, { text: "turn 2 probe + ask" });
      await askReady;
      expect(observedToolCwds).toHaveLength(1);
      expect(realpath(observedToolCwds[0]!)).toBe(realpath(target));

      // Parked in `ask` / `session.ask.request` -> must NOT count as an active running turn for upgrade drain
      kernel.events.emit("session.ask.request", {
        sessionId: created.id,
        askId: "ask_1",
        title: "运费怎么处理",
      });
      expect(sessions.hasRunningTurns()).toBe(false);
      expect(sessions.hasBusySessions()).toBe(false);

      unblockAsk?.();
      await turn2;
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(j) eagerly isolates parallel issue-<N> sessions and protects active issue worktrees from pruneWorktrees", async () => {
    const fx = initFixture();
    const wt2740 = path.join(fx.projectWorktreeDir, "issue-2740");
    const wt2649 = path.join(fx.projectWorktreeDir, "issue-2649");
    const wt2632 = path.join(fx.projectWorktreeDir, "issue-2632");
    const wt2541 = path.join(fx.projectWorktreeDir, "issue-2541");

    const { sessions, router } = setupHarness(fx, [
      () => {},
      () => {},
      () => {},
      () => {},
    ]);

    try {
      const s2740 = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: "issue-2740",
        metadata: { issueNumbers: [2740] },
      });
      const s2649 = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: "issue-2649",
        metadata: { issueNumbers: [2649] },
      });
      const s2632 = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: "issue-2632",
        metadata: { issueNumbers: [2632] },
      });
      const s2541 = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        worktree: true,
        worktreeBranch: "issue-2541",
        metadata: { issueNumbers: [2541] },
      });

      const pruneRes = await sessions.pruneWorktrees({ dryRun: false });
      expect(fs.existsSync(wt2541)).toBe(true);
      const item2541 = pruneRes.items.find(
        (i) => realpath(i.path) === realpath(wt2541),
      );
      expect(item2541?.action).toBe("retained");
      expect(item2541?.retainReason).toBe("in_use");

      const after2740 = await runTurn(router, s2740.id, "turn 2740");
      const after2649 = await runTurn(router, s2649.id, "turn 2649");
      const after2632 = await runTurn(router, s2632.id, "turn 2632");
      const after2541 = await runTurn(router, s2541.id, "turn 2541");

      expect(realpath(after2740.worktree?.path ?? "")).toBe(realpath(wt2740));
      expect(after2740.worktree?.branch).toBe("issue-2740");
      expect(realpath(after2649.worktree?.path ?? "")).toBe(realpath(wt2649));
      expect(after2649.worktree?.branch).toBe("issue-2649");
      expect(realpath(after2632.worktree?.path ?? "")).toBe(realpath(wt2632));
      expect(after2632.worktree?.branch).toBe("issue-2632");
      expect(realpath(after2541.worktree?.path ?? "")).toBe(realpath(wt2541));
      expect(after2541.worktree?.branch).toBe("issue-2541");
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("(k) exempts own bound branch remote delete on approval path and inherits to child sessions", async () => {
    const fx = initFixture();
    const evaluators = new Map<
      string,
      NonNullable<Parameters<AgentRuntime["createSession"]>[0]["evaluateToolPermission"]>
    >();
    const approvalQueues = new Map<
      string,
      Array<{ readonly id: string; readonly command: string }>
    >();
    let seq = 0;

    const approvalRuntime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: true,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["default", "auto"],
      }),
      listModels: async () => [
        { provider: "stub", id: "stub-model", name: "Stub", contextWindow: 128_000 },
      ],
      supportedApis: () => [],
      resumeSession: async () => {
        throw new Error("not implemented");
      },
      createSession: async (opts) => {
        const id = `rt-appr-${++seq}`;
        if (opts.evaluateToolPermission) {
          evaluators.set(id, opts.evaluateToolPermission);
        }
        return {
          ref: { runtimeId: "stub", sessionId: id },
          setModel: async () => {},
          setAllowedWriteRoots: async () => {},
          abort: async () => {},
          respond: async () => {},
          dispose: async () => {},
          async *prompt(): AsyncIterable<RuntimeEvent> {
            const items = approvalQueues.get(id) ?? [];
            for (const item of items) {
              yield {
                type: "approval.request",
                id: item.id,
                action: "bash",
                detail: {
                  toolName: "bash",
                  input: { command: item.command },
                },
              };
            }
            yield { type: "turn.end", reason: "done" };
          },
        };
      },
    };

    const kernel = createKernel();
    const emittedApprovals = new Map<string, Record<string, unknown> | undefined>();
    kernel.events.on<{
      readonly sessionId: string;
      readonly event: RuntimeEvent;
    }>("session.event", (payload) => {
      if (payload.event.type === "approval.request") {
        emittedApprovals.set(
          payload.event.id,
          payload.event.detail as Record<string, unknown> | undefined,
        );
      }
    });
    const configStore = new MiraConfigStore(fx.configPath);
    configStore.update((cur) => ({ ...cur, worktreeDir: fx.managedBase }));
    kernel.services.register("mira.config.store", configStore, "test");
    kernel.services.register("runtime", approvalRuntime, "test");
    const git = new GitService(configStore);
    kernel.services.register("git", git, "test");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, undefined, git);

    try {
      const parent = await sessions.createSession({
        cwd: fx.repoDir,
        model: { provider: "stub", id: "stub-model" },
        permissionMode: "auto",
        worktree: true,
        worktreeBranch: "issue-1117",
      });
      expect(parent.worktree?.branch).toBe("issue-1117");
      expect(sessions.getSessionBranches(parent.id)).toEqual(["issue-1117"]);

      const child = await sessions.createSession({
        cwd: parent.cwd,
        model: { provider: "stub", id: "stub-model" },
        permissionMode: "auto",
        metadata: { parentSessionId: parent.id },
      });
      expect(sessions.getSessionBranches(child.id)).toEqual(["issue-1117"]);

      const ownDeleteCmd = "git push origin --delete issue-1117";
      const otherDeleteCmd = "git push origin --delete other-branch";

      // Parent & child hard-gate helper checks
      expect(sessions.isHardGatedApproval(parent.id, "bash", { command: ownDeleteCmd })).toBe(false);
      expect(sessions.isHardGatedApproval(parent.id, "bash", { command: otherDeleteCmd })).toBe(true);
      expect(sessions.isHardGatedApproval(child.id, "bash", { command: ownDeleteCmd })).toBe(false);
      expect(sessions.isHardGatedApproval(child.id, "bash", { command: otherDeleteCmd })).toBe(true);

      // Approval card path: own branch delete must NOT set userOnly/hardGate; other branch MUST set them
      approvalQueues.set("rt-appr-1", [
        { id: "ap-parent-own", command: ownDeleteCmd },
        { id: "ap-parent-other", command: otherDeleteCmd },
      ]);
      approvalQueues.set("rt-appr-2", [
        { id: "ap-child-own", command: ownDeleteCmd },
        { id: "ap-child-other", command: otherDeleteCmd },
      ]);

      await runTurn(router, parent.id, "check parent approvals");
      await runTurn(router, child.id, "check child approvals");

      // Runtime permissionEvaluator checks (parent = rt-appr-1, child = rt-appr-2)
      const parentEval = evaluators.get("rt-appr-1")!;
      const childEval = evaluators.get("rt-appr-2")!;
      expect(typeof parentEval).toBe("function");
      expect(typeof childEval).toBe("function");
      expect(
        parentEval({
          mode: "auto",
          cwd: parent.cwd,
          allowedWriteRoots: [],
          toolName: "bash",
          toolClass: "exec",
          input: { command: ownDeleteCmd },
        }),
      ).toBe(false);
      expect(
        parentEval({
          mode: "auto",
          cwd: parent.cwd,
          allowedWriteRoots: [],
          toolName: "bash",
          toolClass: "exec",
          input: { command: otherDeleteCmd },
        }),
      ).toBe(true);
      expect(
        childEval({
          mode: "auto",
          cwd: child.cwd,
          allowedWriteRoots: [],
          toolName: "bash",
          toolClass: "exec",
          input: { command: ownDeleteCmd },
        }),
      ).toBe(false);
      expect(
        childEval({
          mode: "auto",
          cwd: child.cwd,
          allowedWriteRoots: [],
          toolName: "bash",
          toolClass: "exec",
          input: { command: otherDeleteCmd },
        }),
      ).toBe(true);

      const parentOwnDetail = emittedApprovals.get("ap-parent-own");
      const parentOtherDetail = emittedApprovals.get("ap-parent-other");
      expect(parentOwnDetail).toBeDefined();
      expect(parentOwnDetail?.userOnly).toBeUndefined();
      expect(parentOwnDetail?.hardGate).toBeUndefined();
      expect(parentOtherDetail).toMatchObject({
        userOnly: true,
        hardGate: true,
        hardGateCategory: "protected-branch",
      });

      const childOwnDetail = emittedApprovals.get("ap-child-own");
      const childOtherDetail = emittedApprovals.get("ap-child-other");
      expect(childOwnDetail).toBeDefined();
      expect(childOwnDetail?.userOnly).toBeUndefined();
      expect(childOwnDetail?.hardGate).toBeUndefined();
      expect(childOtherDetail).toMatchObject({
        userOnly: true,
        hardGate: true,
        hardGateCategory: "protected-branch",
      });
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });
});
