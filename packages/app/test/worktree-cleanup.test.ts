import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import {
  SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  type SessionDeliveryPrChecker,
} from "@mira/ui-api";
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
  store?: Store,
) {
  const kernel = createKernel();
  const configStore = new MiraConfigStore(configPath);
  configStore.update((cur) => ({
    ...cur,
    worktreeDir: managedBase,
  }));
  kernel.services.register("mira.config.store", configStore, "test");
  kernel.services.register("runtime", runtime ?? createStubRuntime(), "test");
  if (store) kernel.services.register("store", store, "test");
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

// Real clones, pushes and fetches: slow when many test files run at once.
describe("Worktree cleanup after a merge (#205)", { timeout: 60_000 }, () => {
  const model = { provider: "stub", id: "stub-model" };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createKvStore(): Store {
    const kv = new Map<string, unknown>();
    return {
      kv: {
        async get<T>(key: string) {
          return structuredClone(kv.get(key)) as T | undefined;
        },
        async set<T>(key: string, value: T) {
          kv.set(key, structuredClone(value));
        },
        async delete(key: string) {
          return kv.delete(key);
        },
        async list(prefix = "") {
          return [...kv.keys()].filter((key) => key.startsWith(prefix));
        },
      },
      events: {
        async append(input) {
          return { seq: 1, id: "ev", timestamp: 0, ...input };
        },
        async deleteFromSeq() {
          return 0;
        },
        async read() {
          return [];
        },
      },
      async close() {},
    };
  }

  function commitFile(cwd: string, file: string): string {
    fs.writeFileSync(path.join(cwd, file), `${file}\n`, "utf8");
    runGitSync(cwd, ["add", file]);
    runGitSync(cwd, ["commit", "-m", file]);
    return runGitSync(cwd, ["rev-parse", "HEAD"]);
  }

  function setupMerge(options?: { readonly store?: Store }) {
    const repo = initRepoWithRemote();
    const harness = setupHarness(repo.configPath, repo.managedBase, undefined, options?.store);

    const newBranch = async (branch: string) => {
      const wt = await harness.git.worktreeCreate(repo.repoDir, branch);
      const file = `${path.basename(branch)}.txt`;
      commitFile(wt.path, file);
      const headSha = commitFile(wt.path, `second-${file}`);
      runGitSync(wt.path, ["push", "-u", "origin", branch]);
      const session = await harness.sessions.createSession({ cwd: wt.path, model });
      return { path: wt.path, branch, file, headSha, id: session.id };
    };

    /** Squash-merges from another clone, then deletes the remote branch. */
    const squashMerge = (branch: string, options?: { readonly edited?: boolean }) => {
      const clone = makeTempDir("mira-wt-merger-");
      runGitSync(clone, ["clone", "--quiet", repo.remoteDir, "."]);
      runGitSync(clone, ["config", "user.email", "merger@example.com"]);
      runGitSync(clone, ["config", "user.name", "Merger"]);
      runGitSync(clone, ["merge", "--squash", `origin/${branch}`]);
      if (options?.edited) {
        // The landed content differs, so only the PR can prove the merge.
        const file = `${path.basename(branch)}.txt`;
        fs.writeFileSync(path.join(clone, file), "resolved differently\n", "utf8");
        runGitSync(clone, ["add", file]);
      }
      runGitSync(clone, ["commit", "-m", `squash ${branch}`]);
      runGitSync(clone, ["push", "origin", "main"]);
      // Also drops the local origin/<branch> ref; origin/main stays stale.
      runGitSync(repo.repoDir, ["push", "origin", "--delete", branch]);
      return runGitSync(repo.remoteDir, ["rev-parse", "main"]);
    };

    const setChecker = (check: SessionDeliveryPrChecker["check"]) =>
      harness.kernel.contributions.add(
        SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
        { id: "test.pr", check } satisfies SessionDeliveryPrChecker,
        "test",
      );
    const archive = (sessionId: string) =>
      harness.sessions.archiveSession(sessionId, { force: true });
    const cleanup = async () => {
      await harness.git.drainPendingTrashDeletions();
      await harness.router.dispose();
      await harness.sessions.disposeAll();
    };
    return { ...repo, ...harness, newBranch, squashMerge, setChecker, archive, cleanup };
  }

  function shortenDeadline(ms: number) {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    return vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(ms));
  }

  function keptLogs(spy: { readonly mock: { readonly calls: readonly unknown[][] } }): string[] {
    return spy.mock.calls.map(([line]) => String(line)).filter((l) => l.includes("kept worktree"));
  }

  it("removes a squash-merged worktree although the local origin/<default> is stale", async () => {
    const h = setupMerge();
    try {
      const s = await h.newBranch("feat/stale-default");
      const remoteMain = h.squashMerge(s.branch);
      const originMain = () => runGitSync(h.repoDir, ["rev-parse", "origin/main"]);
      const localMain = runGitSync(h.repoDir, ["rev-parse", "main"]);
      expect(originMain()).not.toBe(remoteMain);
      const removeSpy = vi.spyOn(h.git, "worktreeRemove");

      const archived = await h.archive(s.id);

      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained).toBeUndefined();
      expect(fs.existsSync(s.path)).toBe(false);
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(removeSpy.mock.calls[0]![2]?.approvedHeadSha).toBe(s.headSha);
      expect(originMain()).toBe(remoteMain);
      expect(runGitSync(h.repoDir, ["rev-parse", "main"])).toBe(localMain);
    } finally {
      await h.cleanup();
    }
  });

  it("accepts a merged PR only when its head is exactly the local HEAD", async () => {
    const h = setupMerge();
    try {
      const exact = await h.newBranch("feat/pr-exact");
      const ahead = await h.newBranch("feat/pr-ahead");
      const unknown = await h.newBranch("feat/pr-no-sha");
      const open = await h.newBranch("feat/pr-open");
      for (const s of [exact, ahead, unknown, open]) h.squashMerge(s.branch, { edited: true });
      commitFile(ahead.path, "late.txt");
      h.setChecker(async ({ branch }) => ({
        number: 1,
        state: branch === open.branch ? "open" : "merged",
        ...(branch === unknown.branch
          ? {}
          : { headSha: [exact, ahead, open].find((s) => s.branch === branch)!.headSha }),
      }));

      expect((await h.archive(exact.id)).worktreeRetained).toBeUndefined();
      expect(fs.existsSync(exact.path)).toBe(false);
      for (const s of [ahead, unknown, open]) {
        const archived = await h.archive(s.id);
        expect(archived.archived).toBe(true);
        expect(archived.worktreeRetained?.reason).toBe("unpushed");
        expect(fs.existsSync(s.path)).toBe(true);
      }
      expect(fs.existsSync(path.join(ahead.path, "late.txt"))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  for (const change of ["commit", "dirty", "untracked"] as const) {
    it(`keeps the worktree when a ${change} change appears between the evidence and the removal`, async () => {
      const h = setupMerge();
      try {
        const s = await h.newBranch(`feat/moved-${change}`);
        h.squashMerge(s.branch);
        const remove = h.git.worktreeRemove.bind(h.git);
        vi.spyOn(h.git, "worktreeRemove").mockImplementationOnce(async (...args) => {
          if (change === "commit") commitFile(s.path, "late.txt");
          else if (change === "dirty") fs.writeFileSync(path.join(s.path, s.file), "edit\n");
          else fs.writeFileSync(path.join(s.path, "late.txt"), "new\n");
          return remove(...args);
        });

        const archived = await h.archive(s.id);

        expect(archived.worktreeRetained?.reason).toBe(change === "commit" ? "unpushed" : change);
        expect(fs.existsSync(s.path)).toBe(true);
      } finally {
        await h.cleanup();
      }
    });
  }

  it("keeps the worktree and still archives when the fetch or the PR lookup fails", async () => {
    const h = setupMerge();
    try {
      const noFetch = await h.newBranch("feat/fetch-fails");
      const noLookup = await h.newBranch("feat/lookup-fails");
      h.squashMerge(noFetch.branch);
      h.squashMerge(noLookup.branch, { edited: true });
      h.setChecker(async () => {
        throw new Error("offline");
      });

      expect((await h.archive(noLookup.id)).worktreeRetained?.reason).toBe("unpushed");

      runGitSync(h.repoDir, ["update-ref", "refs/remotes/origin/main", "main"]);
      runGitSync(h.repoDir, ["remote", "set-url", "origin", path.join(h.remoteDir, "missing")]);
      const archived = await h.archive(noFetch.id);
      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained?.reason).toBe("unpushed");
      expect(fs.existsSync(noFetch.path)).toBe(true);
      expect(fs.existsSync(noLookup.path)).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("stops waiting for a PR checker that never resolves", async () => {
    const h = setupMerge();
    try {
      const s = await h.newBranch("feat/hung-checker");
      h.squashMerge(s.branch, { edited: true });
      const check = vi.fn(() => new Promise<never>(() => {}));
      h.setChecker(check);
      const deadline = shortenDeadline(1_500);

      const archived = await h.archive(s.id);

      expect(deadline).toHaveBeenCalledWith(5_000);
      expect(check).toHaveBeenCalledTimes(1);
      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained?.reason).toBe("unpushed");
      expect(fs.existsSync(s.path)).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")("kills a fetch that hangs", async () => {
    const h = setupMerge();
    try {
      const s = await h.newBranch("feat/hung-fetch");
      h.squashMerge(s.branch);
      const dir = makeTempDir("mira-wt-ssh-");
      const pidFile = path.join(dir, "pid");
      const ssh = path.join(dir, "ssh.sh");
      fs.writeFileSync(ssh, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`, { mode: 0o755 });
      runGitSync(h.repoDir, ["config", "core.sshCommand", ssh]);
      runGitSync(h.repoDir, ["remote", "set-url", "origin", "ssh://git@example.invalid/repo.git"]);
      shortenDeadline(1_500);

      const archived = await h.archive(s.id);

      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained?.reason).toBe("unpushed");
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    } finally {
      await h.cleanup();
    }
  });

  it("retries a retained worktree on the next daily scan without waiting for archivedDays", async () => {
    const h = setupMerge();
    try {
      const retried = await h.newBranch("feat/retry-a");
      const second = await h.newBranch("feat/retry-b");
      const unmerged = await h.newBranch("feat/retry-unmerged");
      h.squashMerge(retried.branch);
      h.squashMerge(second.branch);
      runGitSync(h.repoDir, ["push", "origin", "--delete", unmerged.branch]);
      runGitSync(h.repoDir, ["remote", "set-url", "origin", path.join(h.remoteDir, "missing")]);
      for (const s of [retried, second, unmerged]) {
        expect((await h.archive(s.id)).worktreeRetained?.reason).toBe("unpushed");
      }
      // Archived without a cleanup attempt, so the normal wait applies.
      h.configStore.update((cur) => ({ ...cur, worktree: { cleanup: { onArchive: false } } }));
      runGitSync(h.repoDir, ["remote", "set-url", "origin", h.remoteDir]);
      const recent = await h.newBranch("feat/retry-recent");
      await h.archive(recent.id);

      h.configStore.update((cur) => ({
        ...cur,
        worktree: { cleanup: { onArchive: true, archivedDays: 0 } },
      }));
      await h.sessions.pruneWorktrees({ project: h.repoDir, respectArchivedAge: true });
      expect(fs.existsSync(retried.path)).toBe(true);

      h.configStore.update((cur) => ({ ...cur, worktree: { cleanup: { archivedDays: 7 } } }));
      const fetchSpy = vi.spyOn(h.git, "refreshOriginDefaultBranch");
      for (let scan = 0; scan < 2; scan++) {
        await h.sessions.pruneWorktrees({ project: h.repoDir, respectArchivedAge: true });
        expect(fetchSpy).toHaveBeenCalledTimes(scan + 1);
        for (const s of [retried, second]) {
          expect(fs.existsSync(s.path)).toBe(false);
          expect(h.sessions.getSession(s.id)?.worktreeRetained).toBeUndefined();
        }
        expect(fs.existsSync(unmerged.path)).toBe(true);
        expect(h.sessions.getSession(unmerged.id)?.worktreeRetained?.reason).toBe("unpushed");
        // Being scanned early must not start counting as an attempt.
        expect(fs.existsSync(recent.path)).toBe(true);
        expect(h.sessions.getSession(recent.id)?.worktreeRetained).toBeUndefined();
      }
    } finally {
      await h.cleanup();
    }
  });

  it("restores the retain reason after a restart and logs it once per change", async () => {
    const store = createKvStore();
    const h = setupMerge({ store });
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const s = await h.newBranch("feat/reason");
      runGitSync(h.repoDir, ["push", "origin", "--delete", s.branch]);
      fs.writeFileSync(path.join(s.path, s.file), "edited\n", "utf8");
      const scan = (sessions: SessionService) =>
        sessions.pruneWorktrees({ project: h.repoDir, respectArchivedAge: true });

      const retained = (await h.archive(s.id)).worktreeRetained;
      expect(retained?.reason).toBe("dirty");
      await scan(h.sessions);
      expect(keptLogs(debug)).toHaveLength(1);
      await h.sessions.disposeAll();

      const restarted = setupHarness(h.configPath, h.managedBase, undefined, store);
      await restarted.sessions.hydrateFromStore();
      expect(restarted.sessions.getSession(s.id)?.worktreeRetained).toEqual(retained);
      await scan(restarted.sessions);
      expect(keptLogs(debug)).toHaveLength(1);

      runGitSync(s.path, ["commit", "-am", "keep the edit"]);
      await scan(restarted.sessions);
      expect(restarted.sessions.getSession(s.id)?.worktreeRetained?.reason).toBe("unpushed");
      expect(keptLogs(debug)).toHaveLength(2);
      expect(keptLogs(debug)[1]).toContain("unpushed");
      await restarted.router.dispose();
      await restarted.sessions.disposeAll();

      const [key] = (await store.kv.list("")).filter((k) => k.endsWith(s.id));
      const saved = await store.kv.get<Record<string, unknown>>(key!);
      await store.kv.set(key!, { ...saved, worktreeRetained: { path: s.path, reason: "bogus" } });
      const invalid = setupHarness(h.configPath, h.managedBase, undefined, store);
      await invalid.sessions.hydrateFromStore();
      expect(invalid.sessions.getSession(s.id)?.archived).toBe(true);
      expect(invalid.sessions.getSession(s.id)?.worktreeRetained).toBeUndefined();
      await invalid.router.dispose();
      await invalid.sessions.disposeAll();
    } finally {
      await h.cleanup();
    }
  });

  for (const kept of [false, true]) {
    it(`cleans a worktree shared by a root and its subagents once (${kept ? "kept" : "removed"})`, async () => {
      const h = setupMerge();
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      try {
        const root = await h.newBranch("feat/shared");
        const ids = [root.id];
        for (let i = 0; i < 3; i++) {
          const child = await h.sessions.createSession({
            cwd: root.path,
            model,
            metadata: { parentSessionId: root.id, isSubagent: true },
          });
          ids.push(child.id);
        }
        for (const id of ids) await h.sessions.updateSession(id, { projectCwd: root.path });
        if (kept) fs.writeFileSync(path.join(root.path, root.file), "edited\n", "utf8");
        const removeSpy = vi.spyOn(h.git, "worktreeRemove");

        await h.archive(root.id);

        expect(removeSpy).toHaveBeenCalledTimes(kept ? 0 : 1);
        expect(fs.existsSync(root.path)).toBe(kept);
        expect(keptLogs(debug)).toHaveLength(kept ? 1 : 0);
        for (const id of ids) {
          const summary = h.sessions.getSession(id);
          expect(summary?.archived).toBe(true);
          expect(summary?.worktreeRetained?.reason).toBe(kept ? "dirty" : undefined);
          if (!kept) {
            expect(fs.realpathSync(summary!.projectCwd ?? summary!.cwd)).toBe(
              fs.realpathSync(h.repoDir),
            );
          }
        }
      } finally {
        await h.cleanup();
      }
    });
  }

  it("does not report remove_failed when a scan removed the worktree first", async () => {
    const h = setupMerge();
    try {
      const s = await h.newBranch("feat/raced");
      const remove = h.git.worktreeRemove.bind(h.git);
      vi.spyOn(h.git, "worktreeRemove").mockImplementationOnce(async (...args) => {
        await remove(h.repoDir, s.path);
        return remove(...args);
      });
      const archived = await h.archive(s.id);
      expect(archived.archived).toBe(true);
      expect(archived.worktreeRetained).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });
});
