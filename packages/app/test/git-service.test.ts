import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import type { EventAppendInput, Store, StoredEvent } from "@mira/store-api";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  DEFAULT_WORKTREE_DIR,
  GitService,
  MiraConfigStore,
  type GitWorktreeConfigView,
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

function initRepo(dir: string): string {
  runGitSync(dir, ["init", "-b", "main"]);
  runGitSync(dir, ["config", "user.email", "test@example.com"]);
  runGitSync(dir, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  runGitSync(dir, ["add", "README.md"]);
  runGitSync(dir, ["commit", "-m", "initial commit"]);
  return runGitSync(dir, ["rev-parse", "--short", "HEAD"]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitService & git RPC commands", () => {
  it("does not report a branch without its own commits as merged", async () => {
    const dir = makeTempDir("mira-inspect-merged-");
    initRepo(dir);
    const shared = { defaultBranch: { ref: "main", localName: "main" } };
    const git = new GitService();

    // Fresh branch forked from main, which then moves ahead.
    runGitSync(dir, ["branch", "fresh"]);
    runGitSync(dir, ["commit", "--allow-empty", "-m", "main moves on"]);
    const freshWt = path.join(makeTempDir("mira-wt-"), "fresh");
    runGitSync(dir, ["worktree", "add", freshWt, "fresh"]);
    expect((await git.worktreeInspect(freshWt, shared)).merged).toBe(false);

    // Branch with its own commit merged into main via a merge commit.
    const featWt = path.join(makeTempDir("mira-wt-"), "feat");
    runGitSync(dir, ["worktree", "add", "-b", "feat", featWt, "main"]);
    runGitSync(featWt, ["commit", "--allow-empty", "-m", "feature work"]);
    expect((await git.worktreeInspect(featWt, shared)).merged).toBe(false);
    runGitSync(dir, ["merge", "--no-ff", "-m", "merge feat", "feat"]);
    expect((await git.worktreeInspect(featWt, shared)).merged).toBe(true);
  });

  it("snapshots dirty files asynchronously without blocking the event loop", async () => {
    const dir = makeTempDir("mira-dirty-snapshot-");
    initRepo(dir);
    fs.writeFileSync(path.join(dir, "dirty.txt"), "dirty\n", "utf8");
    const git = new GitService();
    let ticked = false;
    setImmediate(() => {
      ticked = true;
    });
    const snapshot = await git.dirtyFilesSnapshot(dir);
    expect(ticked).toBe(true);
    expect(snapshot?.files).toEqual(["dirty.txt"]);
  });

  it("returns isRepo: false and empty local branches for non-repo directory", async () => {
    const dir = makeTempDir("mira-non-repo-");
    const git = new GitService();

    const status = await git.status(dir);
    expect(status).toEqual({ isRepo: false });

    const branches = await git.branches(dir);
    expect(branches).toEqual({ local: [] });
  });

  it("returns branch, head, dirty state, and local branches for normal repo", async () => {
    const dir = makeTempDir("mira-repo-");
    const head = initRepo(dir);
    const git = new GitService();

    const cleanStatus = await git.status(dir);
    expect(cleanStatus).toEqual({
      isRepo: true,
      branch: "main",
      detached: false,
      head,
      dirty: false,
    });

    // Make working tree dirty
    fs.writeFileSync(path.join(dir, "README.md"), "# modified\n", "utf8");
    const dirtyStatus = await git.status(dir);
    expect(dirtyStatus).toEqual({
      isRepo: true,
      branch: "main",
      detached: false,
      head,
      dirty: true,
      dirtyCount: 1,
      unstagedCount: 1,
    });

    // Create a second branch with a newer commit
    runGitSync(dir, ["checkout", "-b", "feat/branch-chip"]);
    fs.writeFileSync(path.join(dir, "feature.txt"), "hi\n", "utf8");
    runGitSync(dir, ["add", "feature.txt"]);
    runGitSync(dir, ["commit", "-m", "feature commit"]);

    const branches = await git.branches(dir);
    expect(branches.current).toBe("feat/branch-chip");
    expect(branches.local).toEqual(["feat/branch-chip", "main"]);
  });

  it("returns detached: true and head without branch when HEAD is detached", async () => {
    const dir = makeTempDir("mira-detached-");
    const head = initRepo(dir);
    runGitSync(dir, ["checkout", "--detach", "HEAD"]);

    const git = new GitService();
    const status = await git.status(dir);
    expect(status).toEqual({
      isRepo: true,
      detached: true,
      head,
      dirty: false,
    });

    const branches = await git.branches(dir);
    expect(branches.current).toBeUndefined();
    expect(branches.local).toEqual(["main"]);
  });

  it("registers git.status and git.branches in CoreRpcRouter", async () => {
    const dir = makeTempDir("mira-rpc-git-");
    const head = initRepo(dir);
    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);

    const listRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 1,
      method: "commands.list",
    });
    expect(listRes && "result" in listRes).toBe(true);
    if (listRes && "result" in listRes) {
      const ids = (listRes.result as Array<{ id: string }>).map((c) => c.id);
      expect(ids).toContain("git.status");
      expect(ids).toContain("git.branches");
    }

    const statusRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 2,
      method: "git.status",
      params: { cwd: dir },
    });
    expect(statusRes && "result" in statusRes).toBe(true);
    if (statusRes && "result" in statusRes) {
      expect(statusRes.result).toEqual({
        isRepo: true,
        branch: "main",
        detached: false,
        head,
        dirty: false,
      });
    }

    const branchesRes = await router.handleRaw({
      jsonrpc: "2.0",
      id: 3,
      method: "git.branches",
      params: { cwd: dir },
    });
    expect(branchesRes && "result" in branchesRes).toBe(true);
    if (branchesRes && "result" in branchesRes) {
      expect(branchesRes.result).toEqual({
        current: "main",
        local: ["main"],
      });
    }
  });

  it("creates isolated git worktrees inside per-project subdirectory without touching main checkout", async () => {
    const root = makeTempDir("mira-wt-root-");
    const repoDir = path.join(root, "demo-repo");
    const globalWtDir = path.join(root, "global-worktrees");
    fs.mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir);

    const cfgStore = new MiraConfigStore(path.join(root, "config.yml"));
    const kernel = createKernel();
    kernel.services.register("mira.config.store", cfgStore, "test");
    const router = new CoreRpcRouter(kernel);

    // Default global worktreeDir exposes DEFAULT_WORKTREE_DIR (~/.mira/worktrees).
    const defaultGlobal = (await router.dispatch("config.get", {
      key: "worktreeDir",
    })) as { value: string; defaultValue: string; customized: boolean };
    expect(defaultGlobal.value).toBe(DEFAULT_WORKTREE_DIR);
    expect(defaultGlobal.defaultValue).toBe(DEFAULT_WORKTREE_DIR);
    expect(defaultGlobal.customized).toBe(false);

    // Configure global worktreeDir in temp root so tests stay isolated.
    await router.dispatch("config.set", {
      key: "worktreeDir",
      value: globalWtDir,
    });

    const created = (await router.dispatch("git.worktree.create", {
      cwd: repoDir,
      branch: "mira/task-a",
    })) as { path: string; branch: string };

    expect(created.branch).toBe("mira/task-a");
    expect(fs.realpathSync(path.dirname(created.path))).toBe(
      path.join(fs.realpathSync(globalWtDir), "demo-repo"),
    );
    expect(fs.existsSync(path.join(created.path, "README.md"))).toBe(true);

    // Main checkout remains untouched on branch "main" with clean git status.
    const mainStatus = await router.git.status(repoDir);
    expect(mainStatus.branch).toBe("main");
    expect(mainStatus.dirty).toBe(false);

    // Duplicate worktree directory returns business error WORKTREE_EXISTS.
    await expect(
      router.dispatch("git.worktree.create", {
        cwd: repoDir,
        branch: "mira/task-a",
      }),
    ).rejects.toMatchObject({ code: "WORKTREE_EXISTS" });

    const listed = (await router.dispatch("git.worktree.list", {
      cwd: repoDir,
    })) as {
      worktrees: Array<{ path: string; branch?: string; isMain: boolean }>;
    };
    expect(listed.worktrees.length).toBe(2);
    expect(listed.worktrees[0]?.isMain).toBe(true);
    expect(listed.worktrees[0]?.branch).toBe("main");
    expect(listed.worktrees.some((w) => w.branch === "mira/task-a")).toBe(true);
  });

  it("supports per-project worktree path override organized by project subdirectory", async () => {
    const root = makeTempDir("mira-wt-cfg-");
    const repoDir = path.join(root, "alpha-app");
    const globalWtDir = path.join(root, "global-wt");
    const projectWtDir = path.join(root, "project-custom-wt");
    fs.mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir);

    const cfgStore = new MiraConfigStore(path.join(root, "config.yml"));
    const kernel = createKernel();
    kernel.services.register("mira.config.store", cfgStore, "test");
    const router = new CoreRpcRouter(kernel);

    await router.dispatch("config.set", {
      key: "worktreeDir",
      value: globalWtDir,
    });

    const inherited = (await router.dispatch("git.worktree.config.get", {
      cwd: repoDir,
    })) as GitWorktreeConfigView;
    expect(inherited.source).toBe("global");
    expect(inherited.projectWorktreeDir).toBe(
      path.join(path.resolve(globalWtDir), "alpha-app"),
    );

    // Set project-specific worktree base path; must still group under <baseDir>/alpha-app
    // and must NOT pollute git status of repoDir.
    const overridden = (await router.dispatch("git.worktree.config.set", {
      cwd: repoDir,
      worktreeDir: projectWtDir,
    })) as GitWorktreeConfigView;
    expect(overridden.source).toBe("project");
    expect(overridden.projectOverride).toBe(projectWtDir);
    expect(overridden.projectWorktreeDir).toBe(
      path.join(path.resolve(projectWtDir), "alpha-app"),
    );
    expect((await router.git.status(repoDir)).dirty).toBe(false);

    const created = (await router.dispatch("git.worktree.create", {
      cwd: repoDir,
      branch: "mira/custom-proj",
    })) as { path: string; branch: string };
    expect(created.path).toBe(
      path.join(path.resolve(projectWtDir), "alpha-app", "mira-custom-proj"),
    );

    // Clearing project override falls back to global setting.
    const resetView = (await router.dispatch("git.worktree.config.set", {
      cwd: repoDir,
      worktreeDir: null,
    })) as GitWorktreeConfigView;
    expect(resetView.source).toBe("global");
    expect(resetView.projectOverride).toBeUndefined();
    expect(resetView.projectWorktreeDir).toBe(
      path.join(path.resolve(globalWtDir), "alpha-app"),
    );
  });

  it("defers worktree creation to the Agent when starting a worktree-enabled session", async () => {
    const root = makeTempDir("mira-agent-wt-");
    const repoDir = path.join(root, "service-repo");
    const customWtBase = path.join(root, "wt-store");
    fs.mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir);

    const receivedPrompts: string[] = [];
    const allowedWriteRootsSeen: Array<readonly string[]> = [];

    const stubRuntime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      listModels: async () => [{ id: "m1", name: "Model 1" }],
      supportedApis: () => [],
      resumeSession: async () => {
        throw new Error("not implemented");
      },
      createSession: async (opts) => {
        if (opts.allowedWriteRoots) {
          allowedWriteRootsSeen.push(opts.allowedWriteRoots);
        }
        return {
          ref: { runtimeId: "stub", sessionId: "sess-wt-1" },
          setModel: async () => {},
          setAllowedWriteRoots: async (roots) => {
            allowedWriteRootsSeen.push(roots);
          },
          abort: async () => {},
          respond: async () => {},
          dispose: async () => {},
          async *prompt(input): AsyncIterable<RuntimeEvent> {
            receivedPrompts.push(input.text);
            // Simulate Agent creating the git worktree inside <customWtBase>/service-repo/fix-bug
            const agentTargetDir = path.join(
              customWtBase,
              "service-repo",
              "fix-bug",
            );
            fs.mkdirSync(path.dirname(agentTargetDir), { recursive: true });
            yield {
              type: "tool.start",
              id: "tc-1",
              name: "bash",
              input: {
                cmd: `git -C "${repoDir}" worktree add -b mira/fix-bug "${agentTargetDir}" HEAD`,
              },
            };
            runGitSync(repoDir, [
              "worktree",
              "add",
              "-b",
              "mira/fix-bug",
              agentTargetDir,
              "HEAD",
            ]);
            yield { type: "tool.end", id: "tc-1", output: "ok" };
            yield { type: "text.delta", text: "Created worktree and ready." };
            yield { type: "turn.end", reason: "done" };
          },
        };
      },
    };

    const cfgStore = new MiraConfigStore(path.join(root, "config.yml"));
    const kernel = createKernel();
    kernel.services.register("mira.config.store", cfgStore, "test");
    kernel.services.register("runtime", stubRuntime, "test");
    const router = new CoreRpcRouter(kernel);

    await router.dispatch("git.worktree.config.set", {
      cwd: repoDir,
      worktreeDir: customWtBase,
    });

    // 1. Creating session with worktree: true MUST NOT create a worktree on disk yet!
    const session = (await router.dispatch("session.create", {
      cwd: repoDir,
      model: { id: "m1" },
      worktree: true,
    })) as SessionSummary;

    expect(session.worktree?.enabled).toBe(true);
    expect(session.worktree?.path).toBeUndefined();
    expect(session.worktree?.projectWorktreeDir).toBe(
      path.join(path.resolve(customWtBase), "service-repo"),
    );
    expect(fs.existsSync(customWtBase)).toBe(false);
    expect(allowedWriteRootsSeen[0]).toContain(
      path.join(path.resolve(customWtBase), "service-repo"),
    );
    // Sibling `<repo>-worktrees` is auto-registered as a write root
    expect(allowedWriteRootsSeen[0]).toContain(
      path.join(path.dirname(fs.realpathSync(repoDir)), `${path.basename(repoDir)}-worktrees`),
    );

    // 2. Starting the conversation instructs the Agent, which creates the worktree;
    //    SessionService detects it and binds session.worktree.path + preserves projectCwd.
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "Please fix the login bug",
      wait: true,
    });

    expect(receivedPrompts[0]).toContain("<mira_worktree_instruction>");
    expect(receivedPrompts[0]).toContain(
      path.join(path.resolve(customWtBase), "service-repo"),
    );
    expect(receivedPrompts[0]).toContain("Please fix the login bug");

    const updated = (await router.dispatch("session.get", {
      sessionId: session.id,
    })) as SessionSummary;
    expect(updated.worktree?.branch).toBe("mira/fix-bug");
    expect(fs.realpathSync(updated.worktree?.path ?? "")).toBe(
      fs.realpathSync(path.join(customWtBase, "service-repo", "fix-bug")),
    );
    expect(fs.realpathSync(updated.cwd)).toBe(
      fs.realpathSync(path.join(customWtBase, "service-repo", "fix-bug")),
    );
    expect(updated.projectCwd).toBe(repoDir);
  });

  it("inspects working tree file stats and unified diff via git.diff", async () => {
    const dir = makeTempDir("mira-diff-repo-");
    initRepo(dir);
    fs.writeFileSync(path.join(dir, "README.md"), "# test\nsecond line\n", "utf8");
    fs.writeFileSync(path.join(dir, "new-file.ts"), "export const x = 1;\n", "utf8");

    const git = new GitService();
    const diffAll = await git.diff(dir);
    expect(diffAll.isRepo).toBe(true);
    expect(diffAll.files).toEqual([
      {
        path: "README.md",
        status: "modified",
        additions: 1,
        deletions: 0,
        staged: false,
        unstaged: true,
      },
      {
        path: "new-file.ts",
        status: "untracked",
        additions: 1,
        deletions: 0,
        staged: false,
        unstaged: true,
      },
    ]);
    expect(diffAll.patch).toContain("+second line");
    expect(diffAll.patch).toContain("+export const x = 1;");

    const diffSingle = await git.diff(dir, { path: "README.md" });
    expect(diffSingle.files).toHaveLength(1);
    expect(diffSingle.files[0]?.path).toBe("README.md");
    expect(diffSingle.patch).not.toContain("new-file.ts");
  });

  it("captures turn checkpoints and rolls back conversation history + workspace files via session.rollback", async () => {
    const dir = makeTempDir("mira-rollback-repo-");
    initRepo(dir);
    fs.writeFileSync(path.join(dir, ".gitignore"), ".env\nnode_modules/\n", "utf8");
    runGitSync(dir, ["add", ".gitignore"]);
    runGitSync(dir, ["commit", "-m", "add gitignore"]);

    // Ignored file and pre-existing dirty/untracked state before Turn 0
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=keep-me\n", "utf8");
    fs.writeFileSync(path.join(dir, "draft.txt"), "draft-v0\n", "utf8");

    const rewoundTurns: number[] = [];
    let turnNum = 0;

    const stubRuntime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      listModels: async () => [{ id: "m1", name: "Model 1" }],
      supportedApis: () => [],
      resumeSession: async () => {
        throw new Error("not implemented");
      },
      createSession: async () => ({
        ref: { runtimeId: "stub", sessionId: "sess-rb-1" },
        setModel: async () => {},
        abort: async () => {},
        respond: async () => {},
        dispose: async () => {},
        rewindToTurn: async (keepTurns) => {
          rewoundTurns.push(keepTurns);
        },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          const current = turnNum++;
          if (current === 0) {
            fs.writeFileSync(path.join(dir, "README.md"), "# turn-0\n", "utf8");
            fs.writeFileSync(path.join(dir, "turn0-added.ts"), "export const t0 = true;\n", "utf8");
          } else if (current === 1) {
            fs.writeFileSync(path.join(dir, "README.md"), "# turn-1\n", "utf8");
            fs.mkdirSync(path.join(dir, "src/nested"), { recursive: true });
            fs.writeFileSync(
              path.join(dir, "src/nested/turn1-added.ts"),
              "export const t1 = true;\n",
              "utf8",
            );
            fs.rmSync(path.join(dir, "draft.txt"));
          }
          yield { type: "text.delta", text: `Reply ${current}` };
          yield { type: "turn.end", reason: "done" };
        },
      }),
    };

    const rows: Array<{
      seq: number;
      id: string;
      type: string;
      timestamp: number;
      streamId?: string;
      payload: unknown;
    }> = [];
    let seq = 0;
    const kvMap = new Map<string, unknown>();

    const kernel = createKernel();
    kernel.services.register(
      "store",
      {
        kv: {
          get: async (k: string) => kvMap.get(k) as any,
          set: async (k: string, v: unknown) => {
            kvMap.set(k, v);
          },
          delete: async (k: string) => kvMap.delete(k),
          list: async (prefix?: string) =>
            [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)),
        },
        events: {
          append: async (ev: any) => {
            const stored = {
              seq: ++seq,
              id: `ev-${seq}`,
              type: ev.type,
              timestamp: Date.now(),
              ...(ev.streamId ? { streamId: ev.streamId } : {}),
              payload: ev.payload,
            };
            rows.push(stored);
            return stored;
          },
          read: async (q?: any) =>
            rows.filter(
              (r) =>
                (!q?.streamId || r.streamId === q.streamId) &&
                (!q?.type || r.type === q.type) &&
                (q?.afterSeq === undefined || r.seq > q.afterSeq),
            ) as any,
          deleteFromSeq: async (streamId: string, fromSeq: number) => {
            const before = rows.length;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (rows[i]!.streamId === streamId && rows[i]!.seq >= fromSeq) {
                rows.splice(i, 1);
              }
            }
            return before - rows.length;
          },
        },
        close: async () => {},
      },
      "test",
    );
    kernel.services.register("runtime", stubRuntime, "test");
    const router = new CoreRpcRouter(kernel);

    const session = (await router.dispatch("session.create", {
      cwd: dir,
      model: { id: "m1" },
    })) as SessionSummary;

    // Turn 0 & Turn 1
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "First prompt",
      wait: true,
    });
    await router.dispatch("session.prompt", {
      sessionId: session.id,
      text: "Second prompt",
      wait: true,
    });

    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# turn-1\n");
    expect(fs.existsSync(path.join(dir, "src/nested/turn1-added.ts"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "draft.txt"))).toBe(false);

    // Roll back Turn 1 (keep Turn 0) WITH file restoration:
    const rb1 = (await router.dispatch("session.rollback", {
      sessionId: session.id,
      turnIndex: 1,
      restoreFiles: true,
    })) as {
      ok: boolean;
      turnIndex: number;
      promptText: string;
      filesRestored: boolean;
    };

    expect(rb1).toEqual({
      ok: true,
      sessionId: session.id,
      turnIndex: 1,
      promptText: "Second prompt",
      filesRestored: true,
      rewindMode: "in-place",
      droppedTurns: 1,
    });
    expect(rewoundTurns).toEqual([1]);

    // Turn 0 edits remain, Turn 1 edits & deletions are reverted, and .env is untouched!
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# turn-0\n");
    expect(fs.existsSync(path.join(dir, "turn0-added.ts"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "src/nested/turn1-added.ts"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "src"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "draft.txt"), "utf8")).toBe("draft-v0\n");
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe("SECRET=keep-me\n");

    const historyAfterRb1 = (await router.dispatch("session.history", {
      sessionId: session.id,
    })) as { events: Array<{ type: string; payload: any }> };
    const promptsAfterRb1 = historyAfterRb1.events.filter(
      (e) => e.type === "session.user_prompt",
    );
    expect(promptsAfterRb1).toHaveLength(1);
    expect(promptsAfterRb1[0]?.payload.text).toBe("First prompt");

    // Roll back Turn 0 WITHOUT file restoration (conversation-only):
    const rb0 = (await router.dispatch("session.rollback", {
      sessionId: session.id,
      turnIndex: 0,
      restoreFiles: false,
    })) as {
      ok: boolean;
      turnIndex: number;
      promptText: string;
      filesRestored: boolean;
    };
    expect(rb0).toEqual({
      ok: true,
      sessionId: session.id,
      turnIndex: 0,
      promptText: "First prompt",
      filesRestored: false,
      rewindMode: "in-place",
      droppedTurns: 1,
    });
    expect(rewoundTurns).toEqual([1, 0]);
    // Files stay at Turn 0's end state because restoreFiles was false
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# turn-0\n");
    const historyAfterRb0 = (await router.dispatch("session.history", {
      sessionId: session.id,
    })) as { events: unknown[] };
    expect(historyAfterRb0.events).toHaveLength(0);
  });

  it("undoes a rollback and an edit: turns, runtime position and files come back until the next turn", async () => {
    const dir = makeTempDir("mira-rollback-undo-repo-");
    initRepo(dir);
    const leaf = { id: "leaf-0" };
    const restored: string[] = [];
    let turnNum = 0;
    // Settled when the runtime finishes a turn, so the test can await the edit's resend.
    // (Executor form: this package's TS lib predates Promise.withResolvers.)
    let endTurn = () => {};
    let turnEnded = new Promise<void>((resolve) => (endTurn = resolve));
    const stubRuntime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      listModels: async () => [{ id: "m1", name: "Model 1" }],
      supportedApis: () => [],
      resumeSession: async () => {
        throw new Error("not implemented");
      },
      createSession: async () => ({
        ref: { runtimeId: "stub", sessionId: "sess-undo-1" },
        setModel: async () => {},
        abort: async () => {},
        respond: async () => {},
        dispose: async () => {},
        rewindToTurn: async (keepTurns) => {
          leaf.id = `rewound-to-${keepTurns}`;
        },
        rewindPosition: () => ({ leafId: leaf.id }),
        restoreRewindPosition: async (pos) => {
          restored.push(pos.leafId);
          leaf.id = pos.leafId;
        },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          const current = turnNum++;
          fs.writeFileSync(path.join(dir, "README.md"), `# turn-${current}\n`, "utf8");
          leaf.id = `leaf-after-${current}`;
          yield { type: "text.delta", text: `Reply ${current}` };
          yield { type: "turn.end", reason: "done" };
          endTurn();
        },
      }),
    };

    const rows: StoredEvent[] = [];
    let seq = 0;
    const kv = new Map<string, string>();
    const store: Store = {
      kv: {
        get: async <T>(k: string) => (kv.has(k) ? (JSON.parse(kv.get(k)!) as T) : undefined),
        set: async (k, v) => {
          kv.set(k, JSON.stringify(v));
        },
        delete: async (k) => kv.delete(k),
        list: async (prefix) => [...kv.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      },
      events: {
        append: async <T>(ev: EventAppendInput<T>) => {
          const row: StoredEvent<T> = {
            seq: ++seq,
            id: ev.id ?? `ev-${seq}`,
            type: ev.type,
            timestamp: ev.timestamp ?? Date.now(),
            ...(ev.streamId ? { streamId: ev.streamId } : {}),
            payload: ev.payload,
          };
          rows.push(row);
          return row;
        },
        read: async <T>(q?: { streamId?: string; type?: string; afterSeq?: number }) =>
          rows.filter(
            (r) =>
              (!q?.streamId || r.streamId === q.streamId) &&
              (!q?.type || r.type === q.type) &&
              (q?.afterSeq === undefined || r.seq > q.afterSeq),
          ) as StoredEvent<T>[],
        deleteFromSeq: async (streamId, fromSeq) => {
          const before = rows.length;
          for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i]!.streamId === streamId && rows[i]!.seq >= fromSeq) {
              rows.splice(i, 1);
            }
          }
          return before - rows.length;
        },
      },
      close: async () => {},
    };
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("runtime", stubRuntime, "test");
    const router = new CoreRpcRouter(kernel);
    const session = (await router.dispatch("session.create", {
      cwd: dir,
      model: { id: "m1" },
    })) as SessionSummary;
    const prompts = async () =>
      (
        (await router.dispatch("session.history", { sessionId: session.id })) as {
          events: Array<{ type: string; payload: any }>;
        }
      ).events
        .filter((e) => e.type === "session.user_prompt")
        .map((e) => e.payload.text as string);

    await router.dispatch("session.prompt", { sessionId: session.id, text: "First", wait: true });
    await router.dispatch("session.prompt", { sessionId: session.id, text: "Second", wait: true });
    const leafBefore = leaf.id;

    // Rollback with files, then undo: both turns, the runtime leaf and turn-1's file come back.
    const rb = (await router.dispatch("session.rollback", {
      sessionId: session.id,
      turnIndex: 1,
      restoreFiles: true,
    })) as { undoToken?: string; droppedTurns: number };
    expect(rb.droppedTurns).toBe(1);
    expect(typeof rb.undoToken).toBe("string");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# turn-0\n");
    expect(await prompts()).toEqual(["First"]);

    const undone = await router.dispatch("session.rollbackUndo", {
      sessionId: session.id,
      undoToken: rb.undoToken,
    });
    expect(undone).toEqual({ ok: true, sessionId: session.id, filesRestored: true });
    expect(await prompts()).toEqual(["First", "Second"]);
    expect(restored).toEqual([leafBefore]);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# turn-1\n");
    // The restored checkpoints point at the rewritten events: rolling back again still works.
    const again = (await router.dispatch("session.rollback", {
      sessionId: session.id,
      turnIndex: 1,
    })) as { promptText: string; undoToken?: string };
    expect(again.promptText).toBe("Second");
    await router.dispatch("session.rollbackUndo", {
      sessionId: session.id,
      undoToken: again.undoToken,
    });

    // Edit turn 1 and resend; undo drops the resend and brings the original turn back.
    turnEnded = new Promise<void>((resolve) => (endTurn = resolve));
    const edited = (await router.dispatch("session.edit", {
      sessionId: session.id,
      turnIndex: 1,
      text: "Second (fixed typo)",
    })) as { undoToken?: string };
    await turnEnded;
    expect(await prompts()).toEqual(["First", "Second (fixed typo)"]);
    await router.dispatch("session.rollbackUndo", {
      sessionId: session.id,
      undoToken: edited.undoToken,
    });
    expect(await prompts()).toEqual(["First", "Second"]);

    // A new turn moves on: the previous undo token expires.
    const last = (await router.dispatch("session.rollback", {
      sessionId: session.id,
      turnIndex: 1,
    })) as { undoToken?: string };
    await router.dispatch("session.prompt", { sessionId: session.id, text: "Third", wait: true });
    await expect(
      router.dispatch("session.rollbackUndo", {
        sessionId: session.id,
        undoToken: last.undoToken,
      }),
    ).rejects.toMatchObject({ code: "ROLLBACK_UNDO_EXPIRED" });
  });

  it("reads workspace files safely via workspace.readFile and rejects path traversal or .git access", async () => {
    const dir = makeTempDir("mira-readfile-repo-");
    initRepo(dir);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/demo.ts"),
      "const a = 1;\nconst b = 2;\nexport { a, b };\n",
      "utf8",
    );

    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);

    const okRes = (await router.dispatch("workspace.readFile", {
      cwd: dir,
      path: "src/demo.ts",
    })) as { exists: boolean; totalLines: number; content: string };
    expect(okRes.exists).toBe(true);
    expect(okRes.totalLines).toBe(3);
    expect(okRes.content).toContain("const b = 2;");

    await expect(
      router.dispatch("workspace.readFile", {
        cwd: dir,
        path: "../outside.txt",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CONFIG_VALUE" });

    await expect(
      router.dispatch("workspace.readFile", {
        cwd: dir,
        path: ".git/HEAD",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CONFIG_VALUE" });
  });

  it("filters workspace.files by query across the full repo before applying limit", async () => {
    const dir = makeTempDir("mira-files-query-");
    initRepo(dir);
    for (let i = 0; i < 15; i++) {
      const name = `a-${String(i).padStart(2, "0")}.txt`;
      fs.writeFileSync(path.join(dir, name), `file ${i}\n`, "utf8");
    }
    const deepDir = path.join(
      dir,
      "mall-service/src/main/java/com/demo/service/impl",
    );
    fs.mkdirSync(deepDir, { recursive: true });
    fs.writeFileSync(
      path.join(deepDir, "MallStockReleaseRetryApiServiceImpl.java"),
      "public class MallStockReleaseRetryApiServiceImpl {}\n",
      "utf8",
    );

    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);

    // Without query, limit=5 truncates before the deep file
    const truncated = (await router.dispatch("workspace.files", {
      cwd: dir,
      limit: 5,
    })) as { files: string[] };
    expect(truncated.files.length).toBe(5);
    expect(
      truncated.files.some((f) =>
        f.endsWith("MallStockReleaseRetryApiServiceImpl.java"),
      ),
    ).toBe(false);

    // With query, full repo is searched before applying limit
    const matched = (await router.dispatch("workspace.files", {
      cwd: dir,
      limit: 5,
      query: "MallStockReleaseRetryApiServiceImpl.java",
    })) as { files: string[] };
    expect(matched.files).toEqual([
      "mall-service/src/main/java/com/demo/service/impl/MallStockReleaseRetryApiServiceImpl.java",
    ]);

    // Single-RPC workspace.readFile with resolve:true finds & reads the deep file directly
    const resolvedRead = (await router.dispatch("workspace.readFile", {
      cwd: dir,
      path: "MallStockReleaseRetryApiServiceImpl.java",
      resolve: true,
    })) as { exists: boolean; resolvedPath?: string; content: string };
    expect(resolvedRead.exists).toBe(true);
    expect(resolvedRead.resolvedPath).toBe(
      "mall-service/src/main/java/com/demo/service/impl/MallStockReleaseRetryApiServiceImpl.java",
    );
    expect(resolvedRead.content).toContain("MallStockReleaseRetryApiServiceImpl");
  });

  it("supports in-place git stage, unstage, discard, commit, and branch checkout with git.updated events", async () => {
    const dir = makeTempDir("mira-git-review-");
    initRepo(dir);
    fs.writeFileSync(path.join(dir, "tracked.txt"), "v1\n", "utf8");
    runGitSync(dir, ["add", "tracked.txt"]);
    runGitSync(dir, ["commit", "-m", "init tracked"]);

    const kernel = createKernel();
    const router = new CoreRpcRouter(kernel);
    const updatedCwds: string[] = [];
    kernel.events.on<{ cwd?: string }>("git.updated", (ev) => {
      if (ev.cwd) updatedCwds.push(ev.cwd);
    });

    // Modify tracked + add untracked
    fs.writeFileSync(path.join(dir, "tracked.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(dir, "scratch.txt"), "temp\n", "utf8");

    // Stage single file and inspect diff staged flags
    const stagedRes = (await router.dispatch("git.stage", {
      cwd: dir,
      path: "tracked.txt",
    })) as { ok: boolean; status: { stagedCount?: number } };
    expect(stagedRes.ok).toBe(true);
    expect(stagedRes.status.stagedCount).toBe(1);

    const diffAll = await router.git.diff(dir);
    expect(diffAll.files.find((f) => f.path === "tracked.txt")?.staged).toBe(
      true,
    );
    expect(diffAll.files.find((f) => f.path === "scratch.txt")?.staged).toBe(
      false,
    );

    // Unstage tracked.txt
    const unstagedRes = (await router.dispatch("git.unstage", {
      cwd: dir,
      path: "tracked.txt",
    })) as { ok: boolean; status: { stagedCount?: number } };
    expect(unstagedRes.status.stagedCount ?? 0).toBe(0);

    // Discard scratch.txt (untracked)
    await router.dispatch("git.discard", {
      cwd: dir,
      path: "scratch.txt",
    });
    expect(fs.existsSync(path.join(dir, "scratch.txt"))).toBe(false);

    // Commit with stageAll
    const commitRes = (await router.dispatch("git.commit", {
      cwd: dir,
      message: "feat: update tracked to v2",
      stageAll: true,
    })) as { ok: boolean; commit: string; status: { dirty?: boolean } };
    expect(commitRes.ok).toBe(true);
    expect(commitRes.commit.length).toBeGreaterThanOrEqual(4);
    expect(commitRes.status.dirty).toBe(false);

    // Create and switch branch via git.checkout
    const coRes = (await router.dispatch("git.checkout", {
      cwd: dir,
      branch: "feature/review-test",
      create: true,
    })) as { ok: boolean; branch: string; status: { branch?: string } };
    expect(coRes.ok).toBe(true);
    expect(coRes.status.branch).toBe("feature/review-test");
    expect(updatedCwds.length).toBeGreaterThanOrEqual(5);
  });

  it("includes subagent non-Git temporary files (.gitignore and external tmp) in git.diff and workspace.readFile, and reconstructs them after worktree cleanup", async () => {
    const repoDir = makeTempDir("mira-subagent-nongit-repo-");
    const externalTmpDir = makeTempDir("mira-subagent-ext-tmp-");
    initRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "temp/\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "committed.ts"), "export const ok = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "dirty.ts"), "export const v = 1;\n", "utf8");
    runGitSync(repoDir, ["add", ".gitignore", "committed.ts", "dirty.ts"]);
    runGitSync(repoDir, ["commit", "-m", "setup repo with gitignore"]);

    // Create a worktree simulating an issue branch
    const wtBase = makeTempDir("mira-subagent-wt-base-");
    const wtDir = path.join(wtBase, "issue-2313");
    runGitSync(repoDir, ["worktree", "add", "-b", "feature/2313", wtDir, "HEAD"]);

    // Minimal in-memory Store for event_log persistence
    const kv = new Map<string, string>();
    const events: StoredEvent[] = [];
    let seq = 0;
    const memStore: Store = {
      kv: {
        get: async <T>(k: string) => (kv.has(k) ? (JSON.parse(kv.get(k)!) as T) : undefined),
        set: async (k, v) => {
          kv.set(k, JSON.stringify(v));
        },
        delete: async (k) => kv.delete(k),
        list: async (prefix) => [...kv.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      },
      events: {
        append: async <T>(ev: EventAppendInput<T>) => {
          const row: StoredEvent<T> = {
            seq: ++seq,
            id: ev.id ?? `ev-${seq}`,
            type: ev.type,
            timestamp: ev.timestamp ?? Date.now(),
            ...(ev.streamId ? { streamId: ev.streamId } : {}),
            payload: ev.payload,
          };
          events.push(row);
          return row;
        },
        read: async <T>(q?: { streamId?: string; afterSeq?: number; limit?: number }) => {
          let rows = events.filter(
            (e) =>
              (!q?.streamId || e.streamId === q.streamId) &&
              (q?.afterSeq === undefined || e.seq > q.afterSeq),
          ) as StoredEvent<T>[];
          if (q?.limit !== undefined) rows = rows.slice(0, q.limit);
          return rows;
        },
        deleteFromSeq: async () => 0,
      },
      close: async () => {},
    };

    const ignoredReportAbs = path.join(wtDir, "temp", "2313", "qa-1.md");
    const externalReportAbs = path.join(externalTmpDir, "qa-external.md");
    const secretUntouchedAbs = path.join(externalTmpDir, "untouched-secret.txt");
    fs.writeFileSync(secretUntouchedAbs, "top-secret\n", "utf8");

    let sessionSeq = 0;
    const stubRuntime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      listModels: async () => [{ id: "m1", name: "Model 1" }],
      supportedApis: () => [],
      resumeSession: async () => {
        throw new Error("not implemented");
      },
      createSession: async () => {
        const refId = `rt-${++sessionSeq}`;
        return {
          ref: { runtimeId: "stub", sessionId: refId },
          setModel: async () => {},
          abort: async () => {},
          respond: async () => {},
          dispose: async () => {},
          async *prompt(input): AsyncIterable<RuntimeEvent> {
            if (input.text === "run-qa-subagent") {
              fs.mkdirSync(path.dirname(ignoredReportAbs), { recursive: true });
              const initialQa = "# #2313 QA Report\n\nVerdict: pending\n";
              fs.writeFileSync(ignoredReportAbs, initialQa, "utf8");
              yield {
                type: "tool.start",
                id: "tc-write-qa",
                name: "write",
                input: { path: ignoredReportAbs, content: initialQa },
              };
              yield { type: "tool.end", id: "tc-write-qa", output: "ok" };
              yield { type: "file.changed", path: ignoredReportAbs };

              // Hashline structured edit updating line 3
              const finalQa = "# #2313 QA Report\n\nVerdict: pass\n";
              fs.writeFileSync(ignoredReportAbs, finalQa, "utf8");
              yield {
                type: "tool.start",
                id: "tc-edit-qa",
                name: "edit",
                input: {
                  path: "temp/2313/qa-1.md",
                  edits: [{ op: "put", start: 3, end: 3, content: "Verdict: pass" }],
                },
              };
              yield { type: "tool.end", id: "tc-edit-qa", output: "ok" };
              yield { type: "file.changed", path: "temp/2313/qa-1.md" };

              // External temporary file outside git repo
              const extContent = "External temp summary\nLine 2\n";
              fs.writeFileSync(externalReportAbs, extContent, "utf8");
              yield {
                type: "tool.start",
                id: "tc-write-ext",
                name: "write",
                input: { path: externalReportAbs, content: extContent },
              };
              yield { type: "tool.end", id: "tc-write-ext", output: "ok" };
              yield { type: "file.changed", path: externalReportAbs };

              // Also record a committed file touch that is clean in git
              yield { type: "file.changed", path: path.join(wtDir, "committed.ts") };
            }
            yield { type: "text.delta", text: "done" };
            yield { type: "turn.end", reason: "done" };
          },
        };
      },
    };

    const kernel = createKernel();
    kernel.services.register("store", memStore, "test");
    kernel.services.register("runtime", stubRuntime, "test");
    const router = new CoreRpcRouter(kernel);

    const parentSession = await router.sessions.createSession({
      cwd: wtDir,
      model: { id: "m1" },
    });
    await router.sessions.updateSession(parentSession.id, {
      projectCwd: repoDir,
    });
    const childSession = await router.sessions.createSession({
      cwd: wtDir,
      model: { id: "m1" },
      metadata: { parentSessionId: parentSession.id },
    });

    // Make dirty.ts modified in the worktree so git.diff already has live tracked changes
    fs.writeFileSync(path.join(wtDir, "dirty.ts"), "export const v = 2;\n", "utf8");

    await router.dispatch("session.prompt", {
      sessionId: childSession.id,
      text: "run-qa-subagent",
      wait: true,
    });

    // 1. Both child session and parent session git.diff include dirty.ts + .gitignored qa-1.md + external temp file,
    //    while excluding clean git-tracked committed.ts!
    for (const sid of [childSession.id, parentSession.id]) {
      const diffRes = (await router.dispatch("git.diff", {
        cwd: wtDir,
        sessionId: sid,
      })) as {
        isRepo: boolean;
        files: Array<{ path: string; nonGit?: boolean; additions: number }>;
        patch: string;
      };
      expect(diffRes.isRepo).toBe(true);
      const paths = diffRes.files.map((f) => f.path);
      expect(paths).toContain("dirty.ts");
      expect(paths).toContain("temp/2313/qa-1.md");
      expect(paths).toContain(externalReportAbs);
      expect(paths).not.toContain("committed.ts");

      const qaEntry = diffRes.files.find((f) => f.path === "temp/2313/qa-1.md");
      expect(qaEntry?.nonGit).toBe(true);
      expect(qaEntry?.additions).toBe(3);
      expect(diffRes.patch).toContain("+Verdict: pass");
      expect(diffRes.patch).toContain("+External temp summary");
    }

    // 2. workspace.readFile with parent sessionId reads child subagent's external temp file,
    //    while STILL blocking untouched files outside the workspace!
    const readExt = (await router.dispatch("workspace.readFile", {
      cwd: wtDir,
      path: externalReportAbs,
      sessionId: parentSession.id,
    })) as { exists: boolean; content: string };
    expect(readExt.exists).toBe(true);
    expect(readExt.content).toContain("External temp summary");

    await expect(
      router.dispatch("workspace.readFile", {
        cwd: wtDir,
        path: secretUntouchedAbs,
        sessionId: parentSession.id,
      }),
    ).rejects.toThrow(/within the workspace directory/);

    // 3. Simulate end-of-issue PR merge & worktree cleanup (`final review`):
    //    dirty.ts is merged into repoDir, and BOTH wtDir and externalReportAbs are removed!
    runGitSync(wtDir, ["add", "dirty.ts"]);
    runGitSync(wtDir, ["commit", "-m", "feat: merge 2313"]);
    runGitSync(repoDir, ["merge", "feature/2313"]);
    runGitSync(repoDir, ["worktree", "remove", "--force", wtDir]);
    fs.rmSync(externalReportAbs, { force: true });
    expect(fs.existsSync(wtDir)).toBe(false);

    // Reviewing from parent session after worktree deletion STILL reconstructs temp/2313/qa-1.md and externalReportAbs!
    const postCleanupDiff = (await router.dispatch("git.diff", {
      cwd: wtDir,
      sessionId: parentSession.id,
    })) as {
      isRepo: boolean;
      files: Array<{ path: string; nonGit?: boolean }>;
      patch: string;
    };
    expect(postCleanupDiff.files.map((f) => f.path)).toContain("temp/2313/qa-1.md");
    expect(postCleanupDiff.files.map((f) => f.path)).toContain(externalReportAbs);
    expect(postCleanupDiff.files.map((f) => f.path)).not.toContain("committed.ts");
    expect(postCleanupDiff.patch).toContain("+Verdict: pass");

    // Reading `temp/2313/qa-1.md` via workspace.readFile reconstructs the edited report!
    const reconstructedQa = (await router.dispatch("workspace.readFile", {
      cwd: wtDir,
      path: "temp/2313/qa-1.md",
      sessionId: parentSession.id,
    })) as { exists: boolean; reconstructed?: boolean; content: string };
    expect(reconstructedQa.exists).toBe(true);
    expect(reconstructedQa.reconstructed).toBe(true);
    expect(reconstructedQa.content).toBe("# #2313 QA Report\n\nVerdict: pass\n");
  });
});
