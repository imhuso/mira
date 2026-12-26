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
  WORKTREE_TRASH_DIR,
  type GitWorktreeListResult,
} from "../src/git-service.ts";
import type {
  SessionDisposeResult,
  WorktreePruneResult,
} from "../src/session-service.ts";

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

function initRepoWithRemote(): {
  readonly repoDir: string;
  readonly remoteDir: string;
  readonly managedBase: string;
  readonly configPath: string;
} {
  const root = makeTempDir("mira-wt-cleanup-");
  const remoteDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  const managedBase = path.join(root, "managed-worktrees");
  const configPath = path.join(root, "config.yml");
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(managedBase, { recursive: true });

  runGitSync(remoteDir, ["init", "--bare", "-b", "main"]);
  runGitSync(repoDir, ["init", "-b", "main"]);
  runGitSync(repoDir, ["config", "user.email", "test@example.com"]);
  runGitSync(repoDir, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# repo\n", "utf8");
  runGitSync(repoDir, ["add", "README.md"]);
  runGitSync(repoDir, ["commit", "-m", "initial commit"]);
  runGitSync(repoDir, ["remote", "add", "origin", remoteDir]);
  runGitSync(repoDir, ["push", "-u", "origin", "main"]);
  runGitSync(repoDir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

  return { repoDir, remoteDir, managedBase, configPath };
}

function createStubRuntime(options?: {
  readonly holdPrompt?: () => Promise<void>;
}): AgentRuntime {
  let seq = 0;
  return {
    id: "stub",
    capabilities() {
      return {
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
      };
    },
    async listModels() {
      return [
        {
          provider: "stub",
          id: "stub-model",
          name: "Stub Model",
          contextWindow: 128_000,
        },
      ];
    },
    supportedApis() {
      return [];
    },
    async resumeSession() {
      throw new Error("resumeSession not implemented in stub");
    },
    async createSession() {
      const id = `rt-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          if (options?.holdPrompt) {
            await options.holdPrompt();
          }
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
  };
}

function setupHarness(
  configPath: string,
  managedBase: string,
  runtime?: AgentRuntime,
) {
  const kernel = createKernel();
  const configStore = new MiraConfigStore(configPath);
  configStore.update((cur) => ({
    ...cur,
    worktreeDir: managedBase,
  }));
  kernel.services.register("mira.config.store", configStore, "test");
  kernel.services.register("runtime", runtime ?? createStubRuntime(), "test");
  const git = new GitService(configStore);
  kernel.services.register("git", git, "test");
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, undefined, git);
  return { kernel, configStore, git, sessions, router };
}

function localBranchExists(repoDir: string, branch: string): boolean {
  try {
    runGitSync(repoDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Session worktree lifecycle cleanup", () => {
  it("removes managed worktree directory and local branch on dispose when clean and pushed", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/pushed-clean");
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const wtPath = wt.path;
      expect(fs.existsSync(wtPath)).toBe(true);

      // Make a commit and push it to origin so branch exists remotely with 0 unpushed commits.
      fs.writeFileSync(path.join(wtPath, "pushed.txt"), "ok\n", "utf8");
      runGitSync(wtPath, ["add", "pushed.txt"]);
      runGitSync(wtPath, ["commit", "-m", "pushed work"]);
      runGitSync(wtPath, ["push", "-u", "origin", "feat/pushed-clean"]);

      const disposeRes = (await router.dispatch("session.dispose", {
        sessionId: created.id,
      })) as SessionDisposeResult;

      expect(disposeRes.ok).toBe(true);
      expect(disposeRes.worktreeRemoved).toBe(true);
      expect(disposeRes.worktreeBranchDeleted).toBe(true);
      expect(disposeRes.worktreeRetained).toBeUndefined();
      expect(fs.existsSync(wtPath)).toBe(false);
      expect(localBranchExists(repoDir, "feat/pushed-clean")).toBe(false);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("retains worktree and reports reason when uncommitted tracked or untracked changes exist", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      // Case 1: dirty tracked modification
      const dirtyCreated = await git.worktreeCreate(repoDir, "feat/dirty-check");
      const dirtySess = await sessions.createSession({
        cwd: dirtyCreated.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const dirtyWt = dirtyCreated.path;
      fs.writeFileSync(path.join(dirtyWt, "README.md"), "# modified\n", "utf8");

      const dirtyRes = (await router.dispatch("session.dispose", {
        sessionId: dirtySess.id,
      })) as SessionDisposeResult;

      expect(dirtyRes.ok).toBe(true);
      expect(dirtyRes.worktreeRemoved).toBeUndefined();
      expect(dirtyRes.worktreeRetained?.reason).toBe("dirty");
      expect(fs.existsSync(dirtyWt)).toBe(true);
      expect(localBranchExists(repoDir, "feat/dirty-check")).toBe(true);

      // Case 2: untracked file
      const untrackedCreated = await git.worktreeCreate(
        repoDir,
        "feat/untracked-check",
      );
      const untrackedSess = await sessions.createSession({
        cwd: untrackedCreated.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const untrackedWt = untrackedCreated.path;
      fs.writeFileSync(path.join(untrackedWt, "scratch.tmp"), "wip\n", "utf8");

      const untrackedRes = (await router.dispatch("session.dispose", {
        sessionId: untrackedSess.id,
      })) as SessionDisposeResult;

      expect(untrackedRes.ok).toBe(true);
      expect(untrackedRes.worktreeRemoved).toBeUndefined();
      expect(untrackedRes.worktreeRetained?.reason).toBe("untracked");
      expect(fs.existsSync(untrackedWt)).toBe(true);
      expect(localBranchExists(repoDir, "feat/untracked-check")).toBe(true);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("retains worktree directory and local branch when unpushed commits exist", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/unpushed-only");
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const wtPath = wt.path;

      // Commit locally without pushing (no upstream and not merged to main)
      fs.writeFileSync(path.join(wtPath, "local.txt"), "local commit\n", "utf8");
      runGitSync(wtPath, ["add", "local.txt"]);
      runGitSync(wtPath, ["commit", "-m", "unpushed commit"]);

      const disposeRes = (await router.dispatch("session.dispose", {
        sessionId: created.id,
      })) as SessionDisposeResult;

      expect(disposeRes.ok).toBe(true);
      expect(disposeRes.worktreeRemoved).toBeUndefined();
      expect(disposeRes.worktreeRetained?.reason).toBe("unpushed");
      expect(fs.existsSync(wtPath)).toBe(true);
      expect(localBranchExists(repoDir, "feat/unpushed-only")).toBe(true);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("skips running sessions during scheduled/manual prune scan", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    let releasePrompt!: () => void;
    const holdPromise = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const { git, sessions, router } = setupHarness(
      configPath,
      managedBase,
      createStubRuntime({ holdPrompt: () => holdPromise }),
    );
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/running-session");
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const wtPath = wt.path;

      // Start a prompt so the session is actively running
      const promptPromise = sessions.prompt(created.id, { text: "hello" });

      const pruneRes = await sessions.pruneWorktrees({
        dryRun: false,
        project: repoDir,
        respectArchivedAge: true,
      });

      const item = pruneRes.items.find(
        (i) => fs.realpathSync(i.path) === fs.realpathSync(wtPath),
      );
      expect(item).toBeDefined();
      expect(item?.action).toBe("retained");
      expect(item?.retainReason).toBe("running");
      expect(fs.existsSync(wtPath)).toBe(true);

      releasePrompt();
      await promptPromise;
    } finally {
      releasePrompt();
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("prunes orphan managed worktrees while never touching user manually created worktrees", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      // Create an orphan managed worktree (not attached to any session)
      const orphanWt = await git.worktreeCreate(repoDir, "feat/orphan-managed");
      expect(fs.existsSync(orphanWt.path)).toBe(true);

      // Create a user-manual external worktree outside managedBase
      const manualRoot = makeTempDir("mira-manual-wt-");
      const manualWtPath = path.join(manualRoot, "my-manual-wt");
      runGitSync(repoDir, ["worktree", "add", "-b", "feat/manual-ext", manualWtPath, "HEAD"]);
      expect(fs.existsSync(manualWtPath)).toBe(true);

      // git.worktree.list reports orphan & managed flags
      const listed = (await router.dispatch("git.worktree.list", {
        cwd: repoDir,
      })) as GitWorktreeListResult;
      const orphanEntry = listed.worktrees.find(
        (w) => fs.realpathSync(w.path) === fs.realpathSync(orphanWt.path),
      );
      const manualEntry = listed.worktrees.find(
        (w) => fs.realpathSync(w.path) === fs.realpathSync(manualWtPath),
      );
      expect(orphanEntry?.managed).toBe(true);
      expect(orphanEntry?.orphan).toBe(true);
      expect(orphanEntry?.retainReason).toBeUndefined();
      expect(manualEntry?.managed).toBe(false);
      expect(manualEntry?.retainReason).toBe("not_managed");

      // Dry-run lists orphan as would_remove and does not delete anything
      const dryRes = (await router.dispatch("git.worktree.prune", {
        dryRun: true,
        project: repoDir,
      })) as WorktreePruneResult;
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.removed).toBe(0);
      expect(
        dryRes.items.some(
          (i) =>
            fs.realpathSync(i.path) === fs.realpathSync(orphanWt.path) &&
            i.action === "would_remove" &&
            i.orphan === true,
        ),
      ).toBe(true);
      expect(
        dryRes.items.some(
          (i) => fs.realpathSync(i.path) === fs.realpathSync(manualWtPath),
        ),
      ).toBe(false);
      expect(fs.existsSync(orphanWt.path)).toBe(true);

      // Real prune deletes orphan managed worktree + merged branch, leaves manual worktree untouched
      const realRes = (await router.dispatch("git.worktree.prune", {
        dryRun: false,
        project: repoDir,
      })) as WorktreePruneResult;
      expect(realRes.dryRun).toBe(false);
      expect(realRes.removed).toBe(1);
      expect(fs.existsSync(orphanWt.path)).toBe(false);
      expect(localBranchExists(repoDir, "feat/orphan-managed")).toBe(false);

      // Manual external worktree and its branch are completely untouched
      expect(fs.existsSync(manualWtPath)).toBe(true);
      expect(localBranchExists(repoDir, "feat/manual-ext")).toBe(true);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("cleans up clean worktree on archive and falls back cwd to main checkout on unarchive", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/archive-fallback");
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const wtPath = wt.path;
      expect(fs.existsSync(wtPath)).toBe(true);

      const archived = (await router.dispatch("session.archive", {
        sessionId: created.id,
      })) as SessionSummary;
      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained).toBeUndefined();
      expect(fs.existsSync(wtPath)).toBe(false);

      // Unarchive should recover missing cwd back to repoRoot
      const restored = (await router.dispatch("session.unarchive", {
        sessionId: created.id,
      })) as SessionSummary;
      expect(restored.archived).toBeUndefined();
      expect(fs.realpathSync(restored.cwd)).toBe(fs.realpathSync(repoDir));
      expect(restored.worktree?.path).toBeUndefined();

      // Session remains usable for new prompts after unarchive
      await expect(
        sessions.prompt(created.id, { text: "continue on main" }),
      ).resolves.toBeUndefined();
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("recovers a deleted nested worktree cwd to the enclosing repository even without worktree metadata", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { sessions, router } = setupHarness(configPath, managedBase);
    try {
      const nestedPath = path.join(repoDir, ".worktrees", "issue-821");
      runGitSync(repoDir, ["worktree", "add", "-b", "feat/nested-821", nestedPath]);
      // Session opened directly inside the worktree (no worktree metadata;
      // projectCwd points at the worktree itself).
      const created = await sessions.createSession({
        cwd: nestedPath,
        model: { provider: "stub", id: "stub-model" },
      });
      expect(created.worktree).toBeUndefined();

      fs.rmSync(nestedPath, { recursive: true, force: true });
      runGitSync(repoDir, ["worktree", "prune"]);

      const recovered = sessions.ensureValidCwd(created.id);
      expect(recovered).toBeTruthy();
      expect(fs.realpathSync(recovered!)).toBe(fs.realpathSync(repoDir));
      const summary = sessions.getSession(created.id);
      expect(fs.realpathSync(summary?.cwd ?? "")).toBe(fs.realpathSync(repoDir));
      // projectCwd is omitted from the summary when it equals cwd.
      expect(
        summary?.projectCwd === undefined ||
          fs.realpathSync(summary.projectCwd) === fs.realpathSync(repoDir),
      ).toBe(true);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("prunes a squash-merged worktree whose remote branch is gone but keeps later local commits", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const merged = await git.worktreeCreate(repoDir, "feat/squashed");
      const extra = await git.worktreeCreate(repoDir, "feat/squashed-plus-local");
      for (const [wt, name] of [
        [merged.path, "a"],
        [extra.path, "b"],
      ] as const) {
        for (const step of ["1", "2"]) {
          fs.writeFileSync(path.join(wt, `${name}${step}.txt`), `${step}\n`, "utf8");
          runGitSync(wt, ["add", "."]);
          runGitSync(wt, ["commit", "-m", `${name}${step}`]);
        }
      }
      for (const branch of ["feat/squashed", "feat/squashed-plus-local"]) {
        runGitSync(repoDir, ["merge", "--squash", branch]);
        runGitSync(repoDir, ["commit", "-m", `squash ${branch}`]);
      }
      runGitSync(repoDir, ["push", "origin", "main"]);
      fs.writeFileSync(path.join(extra.path, "late.txt"), "unsaved work\n", "utf8");
      runGitSync(extra.path, ["add", "."]);
      runGitSync(extra.path, ["commit", "-m", "late"]);

      const res = await sessions.pruneWorktrees({ project: repoDir });
      expect(res.removed).toBe(1);
      expect(fs.existsSync(merged.path)).toBe(false);
      expect(fs.existsSync(path.join(extra.path, "late.txt"))).toBe(true);
      expect(res.items.find((i) => i.action === "retained")?.retainReason).toBe("unpushed");
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("reports managed worktrees with missing git metadata without deleting them", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/broken");
      fs.writeFileSync(path.join(wt.path, "notes.txt"), "maybe unsaved\n", "utf8");
      const gitDir = fs
        .readFileSync(path.join(wt.path, ".git"), "utf8")
        .replace(/^gitdir:\s*/, "")
        .trim();
      fs.rmSync(gitDir, { recursive: true, force: true });

      const res = await sessions.pruneWorktrees({ project: repoDir });
      expect(res.removed).toBe(0);
      expect(res.retained).toBe(1);
      expect(res.items[0]?.retainReason).toBe("broken_metadata");
      expect(fs.realpathSync(res.items[0]!.path)).toBe(fs.realpathSync(wt.path));
      expect(fs.existsSync(path.join(wt.path, "notes.txt"))).toBe(true);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("recovers a subagent's deleted cwd to its parent session's project", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { sessions, router } = setupHarness(configPath, managedBase);
    try {
      const model = { provider: "stub", id: "stub-model" };
      const parent = await sessions.createSession({ cwd: repoDir, model });
      const gone = path.join(managedBase, "gone");
      fs.mkdirSync(gone);
      const child = await sessions.createSession({
        cwd: gone,
        model,
        metadata: { parentSessionId: parent.id, isSubagent: true },
      });
      fs.rmSync(gone, { recursive: true, force: true });

      const recovered = sessions.ensureValidCwd(child.id);
      expect(fs.realpathSync(recovered!)).toBe(fs.realpathSync(repoDir));
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("supports worktree.cleanup.* config keys via config.get/set/unset/explain", async () => {
    const { managedBase, configPath } = initRepoWithRemote();
    const { sessions, router } = setupHarness(configPath, managedBase);
    try {
      const defOnDispose = (await router.dispatch("config.get", {
        key: "worktree.cleanup.onDispose",
      })) as { value: unknown };
      expect(defOnDispose.value).toBe(true);

      const defDays = (await router.dispatch("config.get", {
        key: "worktree.cleanup.archivedDays",
      })) as { value: unknown };
      expect(defDays.value).toBe(7);

      await router.dispatch("config.set", {
        key: "worktree.cleanup.onDispose",
        value: false,
      });
      await router.dispatch("config.set", {
        key: "worktree.cleanup.archivedDays",
        value: 14,
      });

      const updated = (await router.dispatch("config.get", {
        key: "worktree.cleanup.onDispose",
      })) as { value: unknown };
      expect(updated.value).toBe(false);

      const explained = (await router.dispatch("config.explain", {
        key: "worktree.cleanup.archivedDays",
      })) as { value: unknown; source: string; defaultValue: unknown };
      expect(explained.value).toBe(14);
      expect(explained.source).toBe("global");
      expect(explained.defaultValue).toBe(7);

      await router.dispatch("config.unset", {
        key: "worktree.cleanup.onDispose",
      });
      const reset = (await router.dispatch("config.get", {
        key: "worktree.cleanup.onDispose",
      })) as { value: unknown };
      expect(reset.value).toBe(true);
    } finally {
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("removes archived worktree via fast rename-to-trash and cleans up trash asynchronously", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/fast-trash-archive");
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const trashRoot = path.join(path.dirname(wt.path), WORKTREE_TRASH_DIR);

      const archived = (await router.dispatch("session.archive", {
        sessionId: created.id,
      })) as SessionSummary;
      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained).toBeUndefined();
      expect(fs.existsSync(wt.path)).toBe(false);
      expect(localBranchExists(repoDir, "feat/fast-trash-archive")).toBe(false);

      await git.drainPendingTrashDeletions();
      expect(fs.existsSync(trashRoot)).toBe(false);
    } finally {
      await git.drainPendingTrashDeletions();
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("ignores .mira-trash entries as broken_metadata and sweeps them on non-dry-run prune", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/trash-sweep-anchor");
      const projectWtDir = path.dirname(wt.path);
      const staleTrashRoot = path.join(projectWtDir, WORKTREE_TRASH_DIR);
      const staleTrashEntry = path.join(staleTrashRoot, "stale-1");
      fs.mkdirSync(staleTrashEntry, { recursive: true });
      fs.writeFileSync(
        path.join(staleTrashEntry, ".git"),
        `gitdir: ${path.join(repoDir, ".git", "worktrees", "missing-stale")}\n`,
        "utf8",
      );

      // Dry-run must ignore .mira-trash (never reported as broken_metadata) and not delete it.
      const dryRes = await sessions.pruneWorktrees({
        dryRun: true,
        project: repoDir,
      });
      expect(
        dryRes.items.some((i) => i.retainReason === "broken_metadata"),
      ).toBe(false);
      expect(fs.existsSync(staleTrashEntry)).toBe(true);

      // Non-dry-run prune must ignore it in broken_metadata and sweep it in the background.
      const realRes = await sessions.pruneWorktrees({
        dryRun: false,
        project: repoDir,
      });
      expect(
        realRes.items.some((i) => i.retainReason === "broken_metadata"),
      ).toBe(false);
      await vi.waitFor(() => {
        expect(fs.existsSync(staleTrashEntry)).toBe(false);
      });
      expect(fs.existsSync(staleTrashRoot)).toBe(false);
    } finally {
      await git.drainPendingTrashDeletions();
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("archives multiple worktree sessions concurrently in session.clean without double worktreeInspect", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    try {
      const wtPaths: string[] = [];
      const branches: string[] = [];
      const sessionIds: string[] = [];
      for (let i = 1; i <= 5; i++) {
        const branch = `feat/batch-clean-${i}`;
        const wt = await git.worktreeCreate(repoDir, branch);
        const created = await sessions.createSession({
          cwd: wt.path,
          model: { provider: "stub", id: "stub-model" },
        });
        wtPaths.push(wt.path);
        branches.push(branch);
        sessionIds.push(created.id);
      }

      const inspectSpy = vi.spyOn(git, "worktreeInspect");
      const cleanRes = (await router.dispatch("session.clean", {
        projectCwd: fs.realpathSync(repoDir),
        mode: "archive",
        keepRecent: 0,
        sessionIds,
        includeUndelivered: true,
      })) as {
        readonly ok: boolean;
        readonly cleanedCount: number;
        readonly sessionIds: readonly string[];
        readonly archivedSessionIds?: readonly string[];
      };

      expect(cleanRes.ok).toBe(true);
      expect(cleanRes.cleanedCount).toBe(5);
      expect(cleanRes.archivedSessionIds?.length).toBe(5);
      // 5 initial inspections + 5 pre-removal re-checks inside worktreeRemove.
      expect(inspectSpy).toHaveBeenCalledTimes(10);
      for (const wtPath of wtPaths) {
        expect(fs.existsSync(wtPath)).toBe(false);
      }
      for (const branch of branches) {
        expect(localBranchExists(repoDir, branch)).toBe(false);
      }
      await git.drainPendingTrashDeletions();
    } finally {
      await git.drainPendingTrashDeletions();
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("never renames a locked worktree to trash", async () => {
    const { repoDir, managedBase, configPath } = initRepoWithRemote();
    const { git, sessions, router } = setupHarness(configPath, managedBase);
    let lockedWtPath: string | undefined;
    try {
      const wt = await git.worktreeCreate(repoDir, "feat/locked-wt");
      lockedWtPath = wt.path;
      runGitSync(repoDir, ["worktree", "lock", wt.path]);
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });

      const archived = (await router.dispatch("session.archive", {
        sessionId: created.id,
      })) as SessionSummary;
      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained?.reason).toBe("locked");
      expect(fs.existsSync(wt.path)).toBe(true);
      expect(localBranchExists(repoDir, "feat/locked-wt")).toBe(true);

      // Even calling git.worktreeRemove directly must NOT fast-trash a locked worktree.
      const trashRoot = path.join(path.dirname(wt.path), WORKTREE_TRASH_DIR);
      const rmRes = await git.worktreeRemove(repoDir, wt.path);
      expect(rmRes.removed).toBe(false);
      expect(fs.existsSync(wt.path)).toBe(true);
      expect(fs.existsSync(trashRoot)).toBe(false);
    } finally {
      if (lockedWtPath) {
        try {
          runGitSync(repoDir, ["worktree", "unlock", lockedWtPath]);
        } catch {
          // Already unlocked or removed.
        }
      }
      await git.drainPendingTrashDeletions();
      await router.dispose();
      await sessions.disposeAll();
    }
  });
});

describe("Worktree cleanup pre-removal re-check (P2-1)", () => {
  const originalMiraHome = process.env.MIRA_HOME;

  afterEach(() => {
    if (originalMiraHome === undefined) {
      delete process.env.MIRA_HOME;
    } else {
      process.env.MIRA_HOME = originalMiraHome;
    }
  });

  function setupIsolatedHarness() {
    process.env.MIRA_HOME = makeTempDir("mira-wt-recheck-home-");
    const env = initRepoWithRemote();
    const harness = setupHarness(env.configPath, env.managedBase);
    return { ...env, ...harness };
  }

  for (const kind of ["untracked", "dirty", "unpushed"] as const) {
    it(`cleanupSessionWorktree retains worktree and branch when ${kind} work is written after inspection`, async () => {
      const { repoDir, git, sessions, router } = setupIsolatedHarness();
      try {
        const branch = `feat/recheck-dispose-${kind}`;
        const wt = await git.worktreeCreate(repoDir, branch);
        const created = await sessions.createSession({
          cwd: wt.path,
          model: { provider: "stub", id: "stub-model" },
        });

        const origInspect = git.worktreeInspect.bind(git);
        vi.spyOn(git, "worktreeInspect").mockImplementationOnce(async (...args) => {
          const res = await origInspect(...args);
          if (kind === "untracked") {
            fs.writeFileSync(path.join(wt.path, "late-untracked.txt"), "precious\n", "utf8");
          } else if (kind === "dirty") {
            fs.writeFileSync(path.join(wt.path, "README.md"), "# late edit\n", "utf8");
          } else {
            fs.writeFileSync(path.join(wt.path, "late-commit.txt"), "committed\n", "utf8");
            runGitSync(wt.path, ["add", "late-commit.txt"]);
            runGitSync(wt.path, ["commit", "-m", "late unpushed commit"]);
          }
          return res;
        });

        const disposeRes = (await router.dispatch("session.dispose", {
          sessionId: created.id,
        })) as SessionDisposeResult;

        expect(disposeRes.ok).toBe(true);
        expect(disposeRes.worktreeRemoved).toBeUndefined();
        expect(disposeRes.worktreeBranchDeleted).toBeUndefined();
        expect(disposeRes.worktreeRetained?.reason).toBe(kind);
        expect(fs.existsSync(wt.path)).toBe(true);
        expect(localBranchExists(repoDir, branch)).toBe(true);
        if (kind === "untracked") {
          expect(fs.readFileSync(path.join(wt.path, "late-untracked.txt"), "utf8")).toBe("precious\n");
        } else if (kind === "dirty") {
          expect(fs.readFileSync(path.join(wt.path, "README.md"), "utf8")).toBe("# late edit\n");
        } else {
          expect(fs.readFileSync(path.join(wt.path, "late-commit.txt"), "utf8")).toBe("committed\n");
        }
      } finally {
        await git.drainPendingTrashDeletions();
        await router.dispose();
        await sessions.disposeAll();
      }
    });

    it(`pruneWorktrees retains worktree and branch when ${kind} work is written after inspection`, async () => {
      const { repoDir, git, sessions, router } = setupIsolatedHarness();
      try {
        const branch = `feat/recheck-prune-${kind}`;
        const wt = await git.worktreeCreate(repoDir, branch);

        const origInspect = git.worktreeInspect.bind(git);
        vi.spyOn(git, "worktreeInspect").mockImplementationOnce(async (...args) => {
          const res = await origInspect(...args);
          if (kind === "untracked") {
            fs.writeFileSync(path.join(wt.path, "late-untracked.txt"), "precious\n", "utf8");
          } else if (kind === "dirty") {
            fs.writeFileSync(path.join(wt.path, "README.md"), "# late edit\n", "utf8");
          } else {
            fs.writeFileSync(path.join(wt.path, "late-commit.txt"), "committed\n", "utf8");
            runGitSync(wt.path, ["add", "late-commit.txt"]);
            runGitSync(wt.path, ["commit", "-m", "late unpushed commit"]);
          }
          return res;
        });

        const pruneRes = await sessions.pruneWorktrees({
          project: repoDir,
        });

        expect(pruneRes.removed).toBe(0);
        expect(pruneRes.retained).toBe(1);
        const item = pruneRes.items.find((i) => fs.realpathSync(i.path) === fs.realpathSync(wt.path));
        expect(item?.action).toBe("retained");
        expect(item?.retainReason).toBe(kind);
        expect(fs.existsSync(wt.path)).toBe(true);
        expect(localBranchExists(repoDir, branch)).toBe(true);
        if (kind === "untracked") {
          expect(fs.readFileSync(path.join(wt.path, "late-untracked.txt"), "utf8")).toBe("precious\n");
        } else if (kind === "dirty") {
          expect(fs.readFileSync(path.join(wt.path, "README.md"), "utf8")).toBe("# late edit\n");
        } else {
          expect(fs.readFileSync(path.join(wt.path, "late-commit.txt"), "utf8")).toBe("committed\n");
        }
      } finally {
        await git.drainPendingTrashDeletions();
        await router.dispose();
        await sessions.disposeAll();
      }
    });
  }

  it("cleanupSessionWorktree retains worktree when another session starts using it after inspection", async () => {
    const { repoDir, git, sessions, router } = setupIsolatedHarness();
    try {
      const branch = "feat/recheck-late-session";
      const wt = await git.worktreeCreate(repoDir, branch);
      const created = await sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "stub-model" },
      });

      const origInspect = git.worktreeInspect.bind(git);
      vi.spyOn(git, "worktreeInspect").mockImplementationOnce(async (...args) => {
        const res = await origInspect(...args);
        await sessions.createSession({
          cwd: wt.path,
          model: { provider: "stub", id: "stub-model" },
        });
        return res;
      });

      const disposeRes = (await router.dispatch("session.dispose", {
        sessionId: created.id,
      })) as SessionDisposeResult;

      expect(disposeRes.ok).toBe(true);
      expect(disposeRes.worktreeRemoved).toBeUndefined();
      expect(disposeRes.worktreeRetained?.reason).toBe("in_use");
      expect(fs.existsSync(wt.path)).toBe(true);
      expect(localBranchExists(repoDir, branch)).toBe(true);
    } finally {
      await git.drainPendingTrashDeletions();
      await router.dispose();
      await sessions.disposeAll();
    }
  });

  it("still removes an unchanged clean worktree in both cleanupSessionWorktree and pruneWorktrees", async () => {
    const { repoDir, git, sessions, router } = setupIsolatedHarness();
    try {
      const wt1 = await git.worktreeCreate(repoDir, "feat/recheck-clean-dispose");
      const s1 = await sessions.createSession({
        cwd: wt1.path,
        model: { provider: "stub", id: "stub-model" },
      });
      const disposeRes = (await router.dispatch("session.dispose", {
        sessionId: s1.id,
      })) as SessionDisposeResult;
      expect(disposeRes.ok).toBe(true);
      expect(disposeRes.worktreeRemoved).toBe(true);
      expect(disposeRes.worktreeBranchDeleted).toBe(true);
      expect(fs.existsSync(wt1.path)).toBe(false);
      expect(localBranchExists(repoDir, "feat/recheck-clean-dispose")).toBe(false);

      const wt2 = await git.worktreeCreate(repoDir, "feat/recheck-clean-prune");
      const pruneRes = await sessions.pruneWorktrees({
        project: repoDir,
      });
      expect(pruneRes.removed).toBe(1);
      expect(fs.existsSync(wt2.path)).toBe(false);
      expect(localBranchExists(repoDir, "feat/recheck-clean-prune")).toBe(false);
    } finally {
      await git.drainPendingTrashDeletions();
      await router.dispose();
      await sessions.disposeAll();
    }
  });
});
