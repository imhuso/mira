import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type { AgentRecord } from "@mira/store-api";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addQaRole } from "../test/qa-role.ts";
import {
  applyAgentIsolation,
  captureCheckoutDiffBaseline,
  cleanupWorktreeAndBranch,
  computeCheckoutDiffDelta,
  createAgentWorktree,
  createIsolationBoundaryHook,
  discardAgentIsolation,
  extractToolResultLineDelta,
  finalizeAgentIsolation,
  haveIsolatedChangesLandedInTargetCheckout,
  inspectLiveWorktreeMutation,
  isAgentIsolationInfo,
  isEphemeralAgentWorktreeDir,
  isSameOrInsidePath,
  resolveReferencedExternalLinkedWorktree,
  shouldAutoIsolateDispatch,
  summarizeBlockedToolCall,
} from "./agent-isolation.ts";
import { AgentService, MAX_RETAINED_APPLIED_WORKTREES } from "./agent-service.ts";
import { GitService } from "./git-service.ts";
import { MiraConfigStore } from "./mira-config.ts";
import { DEFAULT_TEAM_PARITY_CONFIG } from "./parity-config.ts";
import { RoleRegistry } from "./role-registry.ts";
import { SessionInboxService } from "./session-inbox.ts";
import { SessionService } from "./session-service.ts";

function isActiveAgentStatus(status: AgentRecord["status"]): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "waiting_approval"
  );
}

async function waitForAgentSettled(
  kernel: Kernel,
  agents: AgentService,
  agentId: string,
): Promise<AgentRecord> {
  const existing = agents.findAgent(agentId);
  if (existing && !isActiveAgentStatus(existing.status)) {
    return existing;
  }
  return await new Promise<AgentRecord>((resolve) => {
    const unsub = kernel.events.on("agent.updated", (raw) => {
      if (raw && typeof raw === "object" && "id" in raw && raw.id === agentId) {
        const latest = agents.findAgent(agentId);
        if (latest && !isActiveAgentStatus(latest.status)) {
          unsub();
          resolve(latest);
        }
      }
    });
    const recheck = agents.findAgent(agentId);
    if (recheck && !isActiveAgentStatus(recheck.status)) {
      unsub();
      resolve(recheck);
    }
  });
}

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@mira.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Mira Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe("T8 Agent Isolation", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("creates an isolated worktree, captures patch without modifying main checkout, and applies cleanly", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-wt-"));
    cleanupDirs.push(repoDir, miraHome, wtBase);

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);

    const isolation = await createAgentWorktree({
      git,
      cwd: repoDir,
      agentId: "agent_12345678",
      agentName: "fix-readme",
      isolationRoot: wtBase,
      applyPolicy: "patch",
    });

    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
    expect(isolation.branch).toContain("mira/agent-fix-readme");

    // Modify existing file and create a new file inside the isolated worktree
    fs.writeFileSync(path.join(isolation.worktreePath, "README.md"), "hello isolated\n", "utf8");
    fs.writeFileSync(path.join(isolation.worktreePath, "NEW.txt"), "brand new\n", "utf8");

    // Main checkout must remain untouched
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("hello\n");
    expect(fs.existsSync(path.join(repoDir, "NEW.txt"))).toBe(false);

    const record: AgentRecord = {
      id: "agent_12345678",
      name: "fix-readme",
      parentSessionId: "s_parent",
      childSessionId: "s_child",
      role: "coder",
      status: "idle",
      assignment: "update readme",
      isolation: isolation as unknown as Record<string, unknown>,
      requestCount: 1,
      tokens: 100,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const finalized = await finalizeAgentIsolation({ git, record, configStore });
    expect(finalized).not.toBeNull();
    expect(finalized!.isolation.status).toBe("patch_ready");
    expect(finalized!.isolation.changedFiles).toContain("README.md");
    expect(finalized!.isolation.changedFiles).toContain("NEW.txt");
    expect(finalized!.deliverySection).toContain("Isolation Merge Summary");
    expect(finalized!.deliverySection).toContain("mira agents isolation agent_12345678 apply");

    // Main checkout still untouched until apply
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("hello\n");

    // Default apply into main checkout is refused and preserves worktree
    const refused = await applyAgentIsolation({
      git,
      record: {
        ...record,
        isolation: finalized!.isolation as unknown as Record<string, unknown>,
      },
      configStore,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("main checkout");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("hello\n");

    const applied = await applyAgentIsolation({
      git,
      record: {
        ...record,
        isolation: finalized!.isolation as unknown as Record<string, unknown>,
      },
      configStore,
      applyOptions: { allowMainCheckout: true },
    });
    expect(applied.ok).toBe(true);
    expect(applied.isolation.status).toBe("applied");
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("hello isolated\n");
    expect(fs.readFileSync(path.join(repoDir, "NEW.txt"), "utf8")).toBe("brand new\n");
    // Worktree is retained after apply with advanced baseline for warm rework
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
    expect(applied.isolation.diffBaseCommit).not.toBe(isolation.baseCommit);

    // Second-round warm rework inside retained worktree captures ONLY net incremental changes
    fs.writeFileSync(path.join(isolation.worktreePath, "README.md"), "hello isolated v2\n", "utf8");
    fs.writeFileSync(path.join(isolation.worktreePath, "SECOND.txt"), "incremental\n", "utf8");
    const secondFinalized = await finalizeAgentIsolation({
      git,
      record: {
        ...record,
        isolation: { ...applied.isolation, status: "active" } as unknown as Record<string, unknown>,
      },
      configStore,
    });
    expect(secondFinalized!.isolation.status).toBe("patch_ready");
    expect(secondFinalized!.isolation.changedFiles).toEqual(["README.md", "SECOND.txt"]);
    expect(secondFinalized!.isolation.changedFiles).not.toContain("NEW.txt");

    // commit first apply in main checkout or allowDirty so second net patch applies cleanly
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "land round 1"], { cwd: repoDir, stdio: "ignore" });
    const secondApplied = await applyAgentIsolation({
      git,
      record: {
        ...record,
        isolation: secondFinalized!.isolation as unknown as Record<string, unknown>,
      },
      configStore,
      applyOptions: { allowMainCheckout: true },
    });
    expect(secondApplied.ok).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("hello isolated v2\n");
    expect(fs.readFileSync(path.join(repoDir, "SECOND.txt"), "utf8")).toBe("incremental\n");

    await cleanupWorktreeAndBranch(git, secondApplied.isolation);
    expect(fs.existsSync(isolation.worktreePath)).toBe(false);
  });

  it("discards isolated worktree and branch cleanly", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-wt-"));
    cleanupDirs.push(repoDir, miraHome, wtBase);

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);

    const isolation = await createAgentWorktree({
      git,
      cwd: repoDir,
      agentId: "agent_discard1",
      agentName: "temp-work",
      isolationRoot: wtBase,
      applyPolicy: "retain",
    });
    fs.writeFileSync(path.join(isolation.worktreePath, "TMP.txt"), "discard me\n", "utf8");

    const record: AgentRecord = {
      id: "agent_discard1",
      name: "temp-work",
      parentSessionId: "s_parent",
      role: "coder",
      status: "idle",
      assignment: "tmp",
      isolation: isolation as unknown as Record<string, unknown>,
      requestCount: 1,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const res = await discardAgentIsolation({ git, record });
    expect(res.ok).toBe(true);
    expect(res.isolation.status).toBe("discarded");
    expect(fs.existsSync(isolation.worktreePath)).toBe(false);
    expect(fs.existsSync(path.join(repoDir, "TMP.txt"))).toBe(false);
  });

  it("blocks out-of-bounds writes for isolated agents and strict main-checkout writes", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-home-"));
    cleanupDirs.push(repoDir, miraHome);

    // Enable strict checkout protection in project config
    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      "git:\n  checkoutIsolation: strict\n",
      "utf8",
    );

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const wtPath = path.join(miraHome, "wt", "task-1");

    const isolatedAgent: AgentRecord = {
      id: "agent_iso",
      name: "iso-coder",
      parentSessionId: "s_p",
      childSessionId: "s_iso",
      role: "coder",
      status: "running",
      assignment: "work",
      isolation: {
        mode: "worktree",
        repoRoot: repoDir,
        worktreePath: wtPath,
        branch: "mira/agent-iso",
        baseCommit: "HEAD",
        applyPolicy: "patch",
        status: "active",
      },
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const nonIsolatedAgent: AgentRecord = {
      ...isolatedAgent,
      id: "agent_main",
      name: "main-coder",
      childSessionId: "s_main",
      isolation: undefined,
    };

    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) =>
        sid === "s_iso" ? isolatedAgent : sid === "s_main" ? nonIsolatedAgent : undefined,
      getSessionCwd: (sid) => (sid === "s_iso" ? wtPath : repoDir),
      configStore,
    });

    // Inside worktree -> allowed
    expect(
      await hook.run({
        phase: "tool.before",
        sessionId: "s_iso",
        toolName: "write",
        args: { path: "src/app.ts", content: "ok" },
      }),
    ).toEqual({ allow: true });

    // Outside worktree -> rejected
    const outRes = await hook.run({
      phase: "tool.before",
      sessionId: "s_iso",
      toolName: "write",
      args: { path: path.join(repoDir, "README.md"), content: "nope" },
    });
    expect(outRes.allow).toBe(false);
    expect(outRes.reason).toMatch(/outside its worktree root|禁止写入仓库主检出/);

    // Non-isolated agent writing to strict main checkout -> rejected
    const strictRes = await hook.run({
      phase: "tool.before",
      sessionId: "s_main",
      toolName: "write",
      args: { path: "README.md", content: "nope" },
    });
    expect(strictRes.allow).toBe(false);
    expect(strictRes.reason).toMatch(
      /strict main-checkout protection|禁止直接写入仓库主检出/,
    );

    // Isolated agent using eval / sh() to write to main checkout -> rejected
    const evalMainRes = await hook.run({
      phase: "tool.before",
      sessionId: "s_iso",
      toolName: "eval",
      args: { code: `fs.writeFileSync("${repoDir}/README.md", "escaped")` },
    });
    expect(evalMainRes.allow).toBe(false);

    const evalShRes = await hook.run({
      phase: "tool.before",
      sessionId: "s_iso",
      toolName: "eval",
      args: { code: `await sh("echo pwn > ${repoDir}/README.md")` },
    });
    expect(evalShRes.allow).toBe(false);

    // Non-isolated agent using eval/bash to mutate strict main checkout -> rejected
    const strictEvalRes = await hook.run({
      phase: "tool.before",
      sessionId: "s_main",
      toolName: "eval",
      args: { code: `fs.writeFileSync("README.md", "pwn")` },
    });
    expect(strictEvalRes.allow).toBe(false);

    const strictBashRes = await hook.run({
      phase: "tool.before",
      sessionId: "s_main",
      toolName: "bash",
      args: { command: "echo pwn > README.md" },
    });
    expect(strictBashRes.allow).toBe(false);

    // Verify kernel registration does not throw
    const kernel = createKernel();
    expect(kernel).toBeDefined();
  });

  it("remembers the new-chat worktree choice per project without touching other settings", async () => {
    const repoDir = makeTempGitRepo();
    const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-plain-"));
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-choice-"));
    cleanupDirs.push(repoDir, plainDir, miraHome);
    const configPath = path.join(miraHome, "config.yml");
    const git = new GitService(() => new MiraConfigStore(configPath));

    expect((await git.getWorktreeConfig(repoDir)).newSessionWorktree).toBe(false);

    await git.setProjectWorktreeConfig(repoDir, { defaultUseWorktree: false });
    await git.setProjectWorktreeConfig(repoDir, { newSessionWorktree: true });
    const saved = await git.getWorktreeConfig(repoDir);
    expect(saved.newSessionWorktree).toBe(true);
    expect(saved.defaultUseWorktree).toBe(false);

    await git.setProjectWorktreeConfig(repoDir, { newSessionWorktree: null });
    const cleared = await git.getWorktreeConfig(repoDir);
    expect(cleared.newSessionWorktree).toBe(false);
    expect(cleared.defaultUseWorktreeSource).toBe("project");

    // Outside Git there is nothing to create a worktree from.
    await git.setProjectWorktreeConfig(plainDir, { newSessionWorktree: true });
    expect((await git.getWorktreeConfig(plainDir)).newSessionWorktree).toBe(false);
  });

  it("persists unified strictMainCheckout in git.worktree.config and MiraConfigStore", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-strict-"));
    cleanupDirs.push(repoDir, miraHome);

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);

    const initial = await git.getWorktreeConfig(repoDir);
    expect(initial.strictMainCheckout).toBe(false);

    const updated = await git.setProjectWorktreeConfig(repoDir, {
      strictMainCheckout: true,
    });
    expect(updated.strictMainCheckout).toBe(true);

    // Reload from disk to verify MiraConfigStore does not strip strictMainCheckout
    const reloadedStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const gitReloaded = new GitService(() => reloadedStore);
    const reloadedView = await gitReloaded.getWorktreeConfig(repoDir);
    expect(reloadedView.strictMainCheckout).toBe(true);

    // Isolation hook respects unified strictMainCheckout from MiraConfigStore
    const nonIsolated: AgentRecord = {
      id: "agent_s1",
      name: "coder-strict",
      parentSessionId: "s_p",
      childSessionId: "s_strict_child",
      role: "coder",
      status: "running",
      assignment: "edit",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };
    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: () => nonIsolated,
      getSessionCwd: () => repoDir,
      configStore: reloadedStore,
    });
    const blocked = await hook.run({
      phase: "tool.before",
      sessionId: "s_strict_child",
      toolName: "write",
      args: { path: "README.md", content: "blocked" },
    });
    expect(blocked.allow).toBe(false);
  });

  it("applies into caller's linked worktree by default without touching main checkout", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-"));
    const callerWt = path.join(wtBase, "caller-wt");
    cleanupDirs.push(repoDir, miraHome, wtBase);

    execFileSync("git", ["worktree", "add", "-b", "feat/caller", callerWt, "HEAD"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);

    const isolation = await createAgentWorktree({
      git,
      cwd: callerWt,
      agentId: "agent_113_caller",
      agentName: "caller-task",
      isolationRoot: path.join(wtBase, "iso"),
      applyPolicy: "patch",
    });
    expect(fs.realpathSync(isolation.originCwd!)).toBe(fs.realpathSync(callerWt));

    fs.writeFileSync(path.join(isolation.worktreePath, "CALLER.txt"), "from isolated\n", "utf8");

    const record: AgentRecord = {
      id: "agent_113_caller",
      name: "caller-task",
      parentSessionId: "s_parent",
      role: "coder",
      status: "idle",
      assignment: "add caller file",
      isolation: isolation as unknown as Record<string, unknown>,
      requestCount: 1,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const finalized = await finalizeAgentIsolation({ git, record, configStore });
    expect(finalized!.isolation.status).toBe("patch_ready");

    // Apply without allowMainCheckout succeeds because target is caller's linked worktree
    const applied = await applyAgentIsolation({
      git,
      record: { ...record, isolation: finalized!.isolation as unknown as Record<string, unknown> },
      configStore,
    });
    expect(applied.ok).toBe(true);
    expect(fs.readFileSync(path.join(callerWt, "CALLER.txt"), "utf8")).toBe("from isolated\n");
    expect(fs.existsSync(path.join(repoDir, "CALLER.txt"))).toBe(false);
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
    await cleanupWorktreeAndBranch(git, applied.isolation);
    expect(fs.existsSync(isolation.worktreePath)).toBe(false);
  });

  it("detects reset to another branch (descendant or diverged), prevents cross-branch diff contamination, and preserves worktree", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-reset-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-reset-wt-"));
    const callerWt = path.join(wtBase, "caller-wt");
    cleanupDirs.push(repoDir, miraHome, wtBase);

    // Create a descendant branch with an extra commit ahead of main
    execFileSync("git", ["checkout", "-b", "other-branch"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "OTHER_BRANCH_ONLY.txt"), "must not leak into patch\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "other branch commit"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "ignore" });

    execFileSync("git", ["worktree", "add", "-b", "feat/caller2", callerWt, "main"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);

    const isolation = await createAgentWorktree({
      git,
      cwd: callerWt,
      agentId: "agent_113_reset",
      agentName: "reset-worker",
      isolationRoot: path.join(wtBase, "iso"),
      applyPolicy: "auto",
    });

    // Teammate resets isolated worktree to other-branch and edits a small file
    execFileSync("git", ["reset", "--hard", "other-branch"], {
      cwd: isolation.worktreePath,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(isolation.worktreePath, "LOCAL_EDIT.txt"), "local only\n", "utf8");

    const record: AgentRecord = {
      id: "agent_113_reset",
      name: "reset-worker",
      parentSessionId: "s_parent",
      role: "coder",
      status: "idle",
      assignment: "edit",
      isolation: isolation as unknown as Record<string, unknown>,
      requestCount: 1,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    // Even with applyPolicy: "auto", headDiverged must downgrade to patch_ready and NOT auto-apply
    const finalized = await finalizeAgentIsolation({ git, record, configStore });
    expect(finalized!.isolation.headDiverged).toBe(true);
    expect(finalized!.isolation.status).toBe("patch_ready");
    expect(finalized!.isolation.changedFiles).toContain("LOCAL_EDIT.txt");
    expect(finalized!.isolation.changedFiles).not.toContain("OTHER_BRANCH_ONLY.txt");
    expect(fs.existsSync(path.join(callerWt, "OTHER_BRANCH_ONLY.txt"))).toBe(false);
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);

    // Applying without force must be refused and keep the worktree intact
    const refused = await applyAgentIsolation({
      git,
      record: { ...record, isolation: finalized!.isolation as unknown as Record<string, unknown> },
      configStore,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("diverged");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
  });

  it("refuses dirty target, oversized patch, scope mismatch, and git-apply conflict without deleting worktree", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-guard-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-guard-wt-"));
    const callerWt = path.join(wtBase, "caller-wt");
    cleanupDirs.push(repoDir, miraHome, wtBase);

    execFileSync("git", ["worktree", "add", "-b", "feat/guards", callerWt, "main"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);

    const isolation = await createAgentWorktree({
      git,
      cwd: callerWt,
      agentId: "agent_113_guards",
      agentName: "guard-worker",
      isolationRoot: path.join(wtBase, "iso"),
      applyPolicy: "patch",
    });

    fs.mkdirSync(path.join(isolation.worktreePath, "docs"), { recursive: true });
    fs.writeFileSync(path.join(isolation.worktreePath, "README.md"), "line1\nline2\nline3\nline4\n", "utf8");
    fs.writeFileSync(path.join(isolation.worktreePath, "docs/extra.md"), "outside src\n", "utf8");

    const record: AgentRecord = {
      id: "agent_113_guards",
      name: "guard-worker",
      parentSessionId: "s_parent",
      role: "coder",
      status: "idle",
      assignment: "guard test",
      isolation: isolation as unknown as Record<string, unknown>,
      requestCount: 1,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const finalized = await finalizeAgentIsolation({ git, record, configStore });
    const readyRecord: AgentRecord = {
      ...record,
      isolation: finalized!.isolation as unknown as Record<string, unknown>,
    };

    // 1. Oversized file count refused -> worktree preserved
    const tooManyFiles = await applyAgentIsolation({
      git,
      record: readyRecord,
      configStore,
      applyOptions: { maxFiles: 1 },
    });
    expect(tooManyFiles.ok).toBe(false);
    expect(tooManyFiles.message).toContain("oversized");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);

    // 2. Oversized line count refused -> worktree preserved
    const tooManyLines = await applyAgentIsolation({
      git,
      record: readyRecord,
      configStore,
      applyOptions: { maxLines: 2 },
    });
    expect(tooManyLines.ok).toBe(false);
    expect(tooManyLines.message).toContain("oversized");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);

    // 3. Out-of-scope expectedPaths refused -> worktree preserved
    const outOfScope = await applyAgentIsolation({
      git,
      record: readyRecord,
      configStore,
      applyOptions: { expectedPaths: ["src/"] },
    });
    expect(outOfScope.ok).toBe(false);
    expect(outOfScope.message).toContain("outside expected scope");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);

    // 4. Dirty target checkout refused -> worktree preserved
    fs.writeFileSync(path.join(callerWt, "UNTRACKED_DIRTY.txt"), "dirty\n", "utf8");
    const dirtyTarget = await applyAgentIsolation({
      git,
      record: readyRecord,
      configStore,
    });
    expect(dirtyTarget.ok).toBe(false);
    expect(dirtyTarget.message).toContain("uncommitted changes");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
    fs.rmSync(path.join(callerWt, "UNTRACKED_DIRTY.txt"));

    // 5. Conflict during git apply -> status conflict, worktree preserved
    fs.writeFileSync(path.join(callerWt, "README.md"), "conflicting change\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: callerWt, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "conflict"], { cwd: callerWt, stdio: "ignore" });
    const conflicted = await applyAgentIsolation({
      git,
      record: readyRecord,
      configStore,
    });
    expect(conflicted.ok).toBe(false);
    expect(conflicted.isolation.status).toBe("conflict");
    expect(fs.existsSync(isolation.worktreePath)).toBe(true);
  });

  it("auto-isolates writable dispatches in strict main checkouts and escalates repeated blocks", async () => {
    const repoDir = makeTempGitRepo();
    const plainRepo = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-auto-"));
    cleanupDirs.push(repoDir, plainRepo, miraHome);
    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    await new GitService(() => configStore).setProjectWorktreeConfig(repoDir, {
      strictMainCheckout: true,
    });

    // strict + writable + unspecified -> isolate
    expect(shouldAutoIsolateDispatch({ cwd: repoDir, readOnly: false, configStore })).toBe(true);
    // explicit false -> respect opt-out
    expect(
      shouldAutoIsolateDispatch({ cwd: repoDir, readOnly: false, isolated: false, configStore }),
    ).toBe(false);
    // read-only role -> no isolation needed
    expect(shouldAutoIsolateDispatch({ cwd: repoDir, readOnly: true, configStore })).toBe(false);
    // non-strict repo -> unchanged
    expect(shouldAutoIsolateDispatch({ cwd: plainRepo, readOnly: false, configStore })).toBe(false);

    const longCmd = `echo ${"x".repeat(200)} > README.md`;
    expect(summarizeBlockedToolCall("bash", { command: longCmd }).length).toBeLessThanOrEqual(
      "bash: ".length + 80,
    );

    const agent: AgentRecord = {
      id: "agent_rep",
      name: "coder-rep",
      parentSessionId: "s_p",
      childSessionId: "s_rep",
      role: "coder",
      status: "running",
      assignment: "edit",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };
    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: () => agent,
      getSessionCwd: () => repoDir,
      configStore,
    });
    const first = await hook.run({
      phase: "tool.before",
      sessionId: "s_rep",
      toolName: "bash",
      args: { command: "echo pwn > README.md" },
    });
    expect(first.allow).toBe(false);
    expect(first.reason).toContain("echo pwn > README.md");
    expect(first.reason).toContain("isolated: true");
    // With the dash: the random part of the repository path can contain "ADR".
    expect(first.reason).not.toMatch(/ADR-/);
    expect(first.reason).not.toMatch(/2 times|重复拦截/);
    const second = await hook.run({
      phase: "tool.before",
      sessionId: "s_rep",
      toolName: "write",
      args: { path: "README.md", content: "x" },
    });
    expect(second.allow).toBe(false);
    expect(second.reason).toContain("README.md");
    expect(second.reason).toMatch(/2 times|重复拦截 2 次/);
  });

  it("enforces per-agent mutex between apply and wakeup, rejects cleaned/discarded worktrees cleanly, caps retained applied worktrees at 6, and cleans up on retirement", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-"));
    const callerWt = path.join(wtBase, "caller-wt");
    cleanupDirs.push(repoDir, miraHome, wtBase);

    execFileSync("git", ["worktree", "add", "-b", "feat/144-warm", callerWt, "main"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);
    const kernel = createKernel();

    let seq = 0;
    const turnCallbacks = new Map<string, (input: UserInput) => void>();
    const caps: RuntimeCapabilities = {
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    };
    const makeSession = (ref: SessionRef): RuntimeSession => ({
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        turnCallbacks.get(ref.cwd ?? "")?.(input);
        yield { type: "text.delta", text: "done" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {},
      async setModel() {},
      async respond() {},
      async dispose() {},
    });
    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => caps,
      async createSession(opts: SessionOptions) {
        return makeSession({ runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd });
      },
      async resumeSession(ref: SessionRef) {
        return makeSession(ref);
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    };

    kernel.services.register("runtime", runtime);
    kernel.services.register("git", git);
    const sessions = new SessionService(kernel);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: miraHome });
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      configStore,
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 10,
        yieldReminderMax: 0,
        isolationRoot: path.join(wtBase, "iso"),
      }),
    });
    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);

    const parent = await sessions.createSession({ cwd: callerWt });

    // Spawn 1 isolated agent that edits Round 1 file, applies, gets woken for Round 2, and yields net incremental patch
    const { agents: batch1 } = await agents.spawn({
      parentSessionId: parent.id,
      cwd: callerWt,
      tasks: [{ agent: "task", name: "编码-热返修", task: "round 1", isolated: true }],
    });
    const workerId = batch1[0]!.id;
    await waitForAgentSettled(kernel, agents, workerId);
    const iso1 = agents.findAgent(workerId)!.isolation as { worktreePath: string };
    fs.writeFileSync(path.join(iso1.worktreePath, "R1.txt"), "round-1\n", "utf8");
    // Re-finalize round 1 diff & apply into callerWt
    const fin1 = await finalizeAgentIsolation({
      git,
      record: agents.findAgent(workerId)!,
      configStore,
    });
    await (agents as unknown as { persist: (r: unknown, im?: boolean) => Promise<void> }).persist(
      { ...agents.findAgent(workerId)!, isolation: fin1!.isolation, yieldData: { ok: 1 } },
      true,
    );

    // Simulate per-agent lock contention: waking while isolation lock is held must reject immediately
    const lockSet = (agents as unknown as { isolationLocks: Set<string> }).isolationLocks;
    lockSet.add(workerId);
    await expect(agents.message(workerId, "wake during apply")).rejects.toThrow(
      /正在合入|currently being merged/,
    );
    lockSet.delete(workerId);

    // Apply succeeds and retains worktree
    const apply1 = await agents.handleIsolation(workerId, "apply");
    expect(apply1.ok).toBe(true);
    expect(fs.readFileSync(path.join(callerWt, "R1.txt"), "utf8")).toBe("round-1\n");
    expect(fs.existsSync(iso1.worktreePath)).toBe(true);
    execFileSync("git", ["add", "."], { cwd: callerWt, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "apply r1"], { cwd: callerWt, stdio: "ignore" });

    // Wake warm author via message() -> modifies R2.txt during turn -> yields ONLY R2.txt net patch
    turnCallbacks.set(iso1.worktreePath, () => {
      fs.writeFileSync(path.join(iso1.worktreePath, "R2.txt"), "round-2-net\n", "utf8");
    });
    await agents.message(workerId, "add R2.txt");
    await waitForAgentSettled(kernel, agents, workerId);
    const afterWake = agents.findAgent(workerId)!;
    const iso2 = afterWake.isolation as { status: string; changedFiles?: string[]; worktreePath: string };
    expect(iso2.status).toBe("patch_ready");
    expect(iso2.changedFiles).toEqual(["R2.txt"]);

    const apply2 = await agents.handleIsolation(workerId, "apply");
    expect(apply2.ok).toBe(true);
    expect(fs.readFileSync(path.join(callerWt, "R2.txt"), "utf8")).toBe("round-2-net\n");
    execFileSync("git", ["add", "."], { cwd: callerWt, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "apply r2"], { cwd: callerWt, stdio: "ignore" });

    // Spawn 6 more isolated agents and apply them so total retained > MAX_RETAINED_APPLIED_WORKTREES (6) -> oldest (`workerId`) gets LRU-cleaned
    for (let k = 1; k <= MAX_RETAINED_APPLIED_WORKTREES; k++) {
      const { agents: extra } = await agents.spawn({
        parentSessionId: parent.id,
        cwd: callerWt,
        tasks: [{ agent: "task", name: `编码-批次${k}`, task: `step ${k}`, isolated: true }],
      });
      const eid = extra[0]!.id;
      await waitForAgentSettled(kernel, agents, eid);
      const eIso = agents.findAgent(eid)!.isolation as { worktreePath: string };
      fs.writeFileSync(path.join(eIso.worktreePath, `EXTRA_${k}.txt`), `v${k}\n`, "utf8");
      const eFin = await finalizeAgentIsolation({
        git,
        record: agents.findAgent(eid)!,
        configStore,
      });
      await (agents as unknown as { persist: (r: unknown, im?: boolean) => Promise<void> }).persist(
        {
          ...agents.findAgent(eid)!,
          isolation: eFin!.isolation,
          endedAt: Date.now() + k * 1000,
          lastActivityAt: Date.now() + k * 1000,
        },
        true,
      );
      const eApp = await agents.handleIsolation(eid, "apply");
      expect(eApp.ok, eApp.message).toBe(true);
      execFileSync("git", ["add", "."], { cwd: callerWt, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", `apply extra ${k}`], { cwd: callerWt, stdio: "ignore" });
    }

    // Oldest applied worktree (`workerId`) was LRU-cleaned; waking it returns clear message (no ENOENT)
    expect(fs.existsSync(iso1.worktreePath)).toBe(false);
    await expect(agents.message(workerId, "late wake after LRU")).rejects.toThrow(
      /工作副本已清理|cleaned up/,
    );

    // Ending team batch (`team.mode.updated` -> mode: "off") cleans remaining retained worktrees
    kernel.events.emit("team.mode.updated", { sessionId: parent.id, mode: "off" });
    expect(await agents.cleanupAppliedIdleWorktrees(parent.id)).toBe(0);
    const remainingRetained = agents
      .listAgents({ sessionId: parent.id })
      .filter((a) => {
        const w = (a.isolation as { worktreePath?: string } | undefined)?.worktreePath;
        return Boolean(w && fs.existsSync(w));
      });
    expect(remainingRetained).toHaveLength(0);

    agents.dispose();
    inbox.dispose();
  }, 30_000);

  it("allows non-isolated subagents in a strictMainCheckout repo to write inside a separate linked git worktree while blocking main-checkout writes", () => {
    const mainRepo = makeTempGitRepo();
    const extBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ext-wt-"));
    const linkedWt = path.join(extBase, "issue-2716");
    const strayDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-stray-dir-"));
    cleanupDirs.push(mainRepo, extBase, strayDir);

    execFileSync(
      "git",
      ["worktree", "add", "-b", "feat/issue-2716", linkedWt, "HEAD"],
      { cwd: mainRepo, stdio: "ignore" },
    );

    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-strict-cfg-"));
    cleanupDirs.push(cfgDir);
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));
    configStore.write({
      projects: {
        [mainRepo]: { strictMainCheckout: true },
      },
    });

    const mockAgent: AgentRecord = {
      id: "agent_ext_1",
      name: "编码-排除商品表单",
      parentSessionId: "root_1",
      childSessionId: "child_ext_1",
      role: "coder-ui",
      status: "running",
      assignment: "edit inside shared feature worktree",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) => (sid === "child_ext_1" ? mockAgent : undefined),
      getSessionCwd: () => mainRepo,
      configStore,
    });

    // 1. Direct write/edit into mainRepo stays strictly blocked
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "edit",
        args: { path: "README.md", old_string: "hello", new_string: "hacked" },
      }),
    ).toMatchObject({ allow: false });

    // 2. Scratch write to a non-repo system temp directory (`os.tmpdir()`) stays allowed
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "write",
        args: { path: path.join(strayDir, "foo.txt"), content: "scratch" },
      }),
    ).toEqual({ allow: true });

    // 3. Write & hashline edit inside the external linked git worktree are allowed!
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "edit",
        args: {
          path: path.join(linkedWt, "web/form.vue"),
          old_string: "a",
          new_string: "b",
        },
      }),
    ).toEqual({ allow: true });

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "edit",
        args: {
          patch: `[${path.join(linkedWt, "server/Service.java")}#1a2b]\nPUT 1.=1:\n+ok`,
        },
      }),
    ).toEqual({ allow: true });

    // Block when `cwd` is `mainRepo` and `patch` carries a relative hashline header:
    // `executeEditTool` resolves relative patch headers against `ctx.cwd` (`mainRepo`),
    // so letting `args.path` override it would write into `mainRepo`.
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "edit",
        args: {
          path: path.join(linkedWt, ".claude/skills/backend-dev/SKILL.md"),
          patch: "[.claude/skills/backend-dev/SKILL.md#C551]\nPUT 3.=3:\n+version: 1.2.0",
        },
      }),
    ).toMatchObject({ allow: false });

    const linkedCwdHook = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) => (sid === "child_ext_1" ? mockAgent : undefined),
      getSessionCwd: () => linkedWt,
      configStore,
    });
    expect(
      linkedCwdHook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "edit",
        args: {
          path: path.join(linkedWt, ".claude/skills/backend-dev/SKILL.md"),
          patch: "[.claude/skills/backend-dev/SKILL.md#C551]\nPUT 3.=3:\n+version: 1.2.0",
        },
      }),
    ).toEqual({ allow: true });

    // 4. Bash scoped to external linked worktree (`cd <linkedWt> && ...` / `git -C <linkedWt> ...`) is allowed,
    //    whereas mutating mainRepo or escaping back to mainRepo is blocked!
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "bash",
        args: { command: `cd ${linkedWt} && mkdir -p web && touch web/ok.ts` },
      }),
    ).toEqual({ allow: true });

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "bash",
        args: { command: `git -C ${linkedWt} add -A && git -C ${linkedWt} commit -m "wip"` },
      }),
    ).toEqual({ allow: true });

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_ext_1",
        toolName: "bash",
        args: { command: `cd ${linkedWt} && rm -rf ${mainRepo}/README.md` },
      }),
    ).toMatchObject({ allow: false });

    // 5. shouldAutoIsolateDispatch skips auto-isolation when taskText/contextText already targets linkedWt
    expect(
      shouldAutoIsolateDispatch({
        cwd: mainRepo,
        readOnly: false,
        configStore,
        taskText: `Work strictly inside ${linkedWt} (branch feat/ext-wt)`,
      }),
    ).toBe(false);

    // 6. Auto-isolated agent (autoIsolated: true) allows external linkedWt while blocking mainRepo,
    //    whereas explicit isolated: true (autoIsolated undefined/false) strictly blocks even linkedWt
    const autoIsoWt = path.join(extBase, "auto-iso-wt");
    execFileSync(
      "git",
      ["worktree", "add", "-b", "mira/agent-auto", autoIsoWt, "HEAD"],
      { cwd: mainRepo, stdio: "ignore" },
    );
    const autoIsoAgent: AgentRecord = {
      ...mockAgent,
      id: "agent_auto_iso",
      childSessionId: "child_auto_iso",
      isolation: {
        mode: "worktree",
        repoRoot: mainRepo,
        worktreePath: autoIsoWt,
        branch: "mira/agent-auto",
        baseCommit: "HEAD",
        applyPolicy: "patch",
        status: "active",
        autoIsolated: true,
      },
    };
    const explicitIsoAgent: AgentRecord = {
      ...autoIsoAgent,
      id: "agent_explicit_iso",
      childSessionId: "child_explicit_iso",
      isolation: {
        ...(autoIsoAgent.isolation as Record<string, unknown>),
        autoIsolated: false,
      },
    };
    const hook2 = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) =>
        sid === "child_auto_iso"
          ? autoIsoAgent
          : sid === "child_explicit_iso"
            ? explicitIsoAgent
            : undefined,
      getSessionCwd: () => autoIsoWt,
      configStore,
    });
    expect(
      hook2.run({
        phase: "tool.before",
        sessionId: "child_auto_iso",
        toolName: "edit",
        args: { path: path.join(linkedWt, "src/fix.ts"), old_string: "a", new_string: "b" },
      }),
    ).toEqual({ allow: true });
    expect(
      hook2.run({
        phase: "tool.before",
        sessionId: "child_auto_iso",
        toolName: "edit",
        args: { path: path.join(mainRepo, "README.md"), old_string: "a", new_string: "b" },
      }),
    ).toMatchObject({ allow: false });
    expect(
      hook2.run({
        phase: "tool.before",
        sessionId: "child_explicit_iso",
        toolName: "edit",
        args: { path: path.join(linkedWt, "src/fix.ts"), old_string: "a", new_string: "b" },
      }),
    ).toMatchObject({ allow: false });

    // 7. haveIsolatedChangesLandedInTargetCheckout detects when a slice's changedFiles
    //    have been integrated directly via git into a feature worktree, while ignoring mainRepo
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: mainRepo,
      encoding: "utf8",
    }).trim();
    const patchReadyIso = {
      mode: "worktree" as const,
      repoRoot: mainRepo,
      worktreePath: autoIsoWt,
      branch: "mira/agent-auto",
      baseCommit: baseSha,
      applyPolicy: "patch" as const,
      status: "patch_ready" as const,
      changedFiles: [".rules/20-java.md", ".claude/skills/backend-dev/SKILL.md"],
    };
    return (async () => {
      expect(
        await haveIsolatedChangesLandedInTargetCheckout(patchReadyIso, linkedWt),
      ).toBe(false);

      fs.mkdirSync(path.join(linkedWt, ".rules"), { recursive: true });
      fs.writeFileSync(path.join(linkedWt, ".rules/20-java.md"), "# rules\n");
      expect(
        await haveIsolatedChangesLandedInTargetCheckout(patchReadyIso, linkedWt),
      ).toBe(false);

      fs.mkdirSync(path.join(linkedWt, ".claude/skills/backend-dev"), { recursive: true });
      fs.writeFileSync(
        path.join(linkedWt, ".claude/skills/backend-dev/SKILL.md"),
        "# skill\n",
      );
      execFileSync("git", ["add", "-A"], { cwd: linkedWt, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "merge rules slice"], {
        cwd: linkedWt,
        stdio: "ignore",
      });
      expect(
        await haveIsolatedChangesLandedInTargetCheckout(patchReadyIso, linkedWt),
      ).toBe(true);

      expect(
        await haveIsolatedChangesLandedInTargetCheckout(patchReadyIso, mainRepo),
      ).toBe(false);

      // 8. Non-isolated external-worktree diff baseline + live tool.end line delta
      expect(
        resolveReferencedExternalLinkedWorktree(
          `worktree 绝对路径：${linkedWt} （分支 feat/ext-wt）`,
          mainRepo,
        ),
      ).toBe(path.resolve(linkedWt));
      expect(
        extractToolResultLineDelta({
          content: [
            {
              type: "text",
              text: "[.rules/30-nextjs-mall-standards.md#6597] (+26 -15)\n--- a/.rules/30-nextjs-mall-standards.md",
            },
            {
              type: "text",
              text: "[src/new-rule.md#1A2B] Wrote 8 lines (120 bytes, created).",
            },
          ],
        }),
      ).toEqual({ linesAdded: 34, linesRemoved: 15 });

      // Preexisting dirty file in linkedWt before baseline capture must NOT be attributed
      fs.writeFileSync(path.join(linkedWt, ".rules/20-java.md"), "# rules\npreexisting\n");
      const baseline = await captureCheckoutDiffBaseline(linkedWt);
      expect(baseline).toBeDefined();

      // Now coder edits tracked skill file (+2/-1) and commits it inside linkedWt
      fs.writeFileSync(
        path.join(linkedWt, ".claude/skills/backend-dev/SKILL.md"),
        "# skill v2\n+line2\n",
      );
      execFileSync("git", ["add", ".claude/skills/backend-dev/SKILL.md"], {
        cwd: linkedWt,
        stdio: "ignore",
      });
      execFileSync("git", ["commit", "-m", "coder commit in feature worktree"], {
        cwd: linkedWt,
        stdio: "ignore",
      });
      // Plus 2-line untracked file in linkedWt
      fs.writeFileSync(path.join(linkedWt, "notes.txt"), "one\ntwo\n");

      const delta = await computeCheckoutDiffDelta(baseline!);
      expect(delta).toEqual({ linesAdded: 4, linesRemoved: 1 });
    })();
  });

  it("preserves live/external-worktree diff line stats when an autoIsolated scratch worktree itself has no_changes", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-"));
    cleanupDirs.push(repoDir, miraHome, wtBase);

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      projects: {
        ...cur.projects,
        [repoDir]: { strictMainCheckout: true },
        [fs.realpathSync(repoDir)]: { strictMainCheckout: true },
      },
    }));
    const git = new GitService(() => configStore);
    const kernel = createKernel();

    let seq = 0;
    const caps: RuntimeCapabilities = {
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    };
    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => caps,
      async createSession(opts: SessionOptions): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd },
          async *prompt(): AsyncIterable<RuntimeEvent> {
            // Simulate an autoIsolated coder creating/editing an external feature worktree mid-turn
            // while leaving its auto-isolated scratch worktree untouched (`no_changes`).
            yield { type: "tool.start", id: "t_edit", name: "edit", input: {} };
            yield {
              type: "tool.end",
              id: "t_edit",
              output: {
                content: [
                  {
                    type: "text",
                    text: "[server/db/V114__perm.sql#A1B2] (+114 -0)\n--- a/server/db/V114__perm.sql",
                  },
                ],
              },
            };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("unused");
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    };

    kernel.services.register("runtime", runtime);
    kernel.services.register("git", git);
    const sessions = new SessionService(kernel);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: miraHome });
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      configStore,
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
        isolationRoot: path.join(wtBase, "iso"),
      }),
    });
    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);

    try {
      const parent = await sessions.createSession({ cwd: repoDir });
      // Target external worktree does not exist yet at dispatch time -> autoIsolated: true
      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        cwd: repoDir,
        tasks: [
          {
            agent: "task",
            name: "编码-改单权限迁移",
            task: "Create and edit external worktree mid-turn",
          },
        ],
      });
      const aid = spawned[0]!.id;
      await waitForAgentSettled(kernel, agents, aid);
      const done = agents.findAgent(aid)!;
      expect(done.status).toBe("idle");
      expect((done.isolation as { status?: string })?.status).toBe("no_changes");
      expect(done.linesAdded).toBe(114);
      expect(done.linesRemoved).toBe(0);
    } finally {
      agents.dispose();
      inbox.dispose();
      await sessions.disposeAll();
    }
  });

  it("ignores ephemeral mira-agent-* handoff paths when deciding auto-isolation", () => {
    const mainRepo = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-home-"));
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-wt-"));
    cleanupDirs.push(mainRepo, miraHome, wtRoot);

    const ephemeralWt = path.join(wtRoot, "mira-agent-task-1cf04ceb");
    const featureWt = path.join(wtRoot, "issue-2743");
    execFileSync("git", ["worktree", "add", "-b", "mira/agent-task-1cf04ceb", ephemeralWt], {
      cwd: mainRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["worktree", "add", "-b", "fix/2743-refund", featureWt], {
      cwd: mainRepo,
      stdio: "ignore",
    });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      projects: {
        ...cur.projects,
        [mainRepo]: { strictMainCheckout: true },
        [fs.realpathSync(mainRepo)]: { strictMainCheckout: true },
      },
    }));

    expect(isEphemeralAgentWorktreeDir(ephemeralWt)).toBe(true);
    expect(isEphemeralAgentWorktreeDir(featureWt)).toBe(false);

    const handoffOnlyPrompt = `先读前序交接文件：${path.join(ephemeralWt, "temp/2743/handoff-coder-2.md")}，然后在你自己的隔离检出恢复补丁。`;
    expect(resolveReferencedExternalLinkedWorktree(handoffOnlyPrompt, mainRepo)).toBeUndefined();
    expect(
      shouldAutoIsolateDispatch({
        cwd: mainRepo,
        readOnly: false,
        configStore,
        taskText: handoffOnlyPrompt,
      }),
    ).toBe(true);

    const handoffPlusFeaturePrompt = `读 ${path.join(ephemeralWt, "temp/handoff.md")}，并在 ${featureWt} 提交修复。`;
    expect(resolveReferencedExternalLinkedWorktree(handoffPlusFeaturePrompt, mainRepo)).toBe(
      path.resolve(featureWt),
    );
    expect(
      shouldAutoIsolateDispatch({
        cwd: mainRepo,
        readOnly: false,
        configStore,
        taskText: handoffPlusFeaturePrompt,
      }),
    ).toBe(false);
  });

  it("guards stale no_changes worktrees against silent force-deletion on idle expiry and preserves restart-resume context", async () => {
    const repoDir = makeTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t8-wt-"));
    cleanupDirs.push(repoDir, miraHome, wtBase);

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      projects: {
        ...cur.projects,
        [repoDir]: { strictMainCheckout: true },
        [fs.realpathSync(repoDir)]: { strictMainCheckout: true },
      },
    }));
    const git = new GitService(() => configStore);

    // Part A: stale `no_changes` worktree mutated after settlement
    const iso = await createAgentWorktree({
      git,
      cwd: repoDir,
      agentId: "agent_ab074cd7",
      agentName: "编码-改单权限迁移",
      isolationRoot: wtBase,
      applyPolicy: "patch",
    });
    expect(await inspectLiveWorktreeMutation(iso)).toEqual({
      mutated: false,
      branchRenamed: false,
    });

    // Simulate a follow-up agent writing files and renaming branch inside the idle worktree
    fs.writeFileSync(path.join(iso.worktreePath, "README.md"), "repurposed work\n", "utf8");
    expect(await inspectLiveWorktreeMutation(iso)).toEqual({
      mutated: true,
      branchRenamed: false,
    });
    execFileSync("git", ["branch", "-m", "fix/2743-refund-item-paid"], {
      cwd: iso.worktreePath,
      stdio: "ignore",
    });
    expect(await inspectLiveWorktreeMutation(iso)).toEqual({
      mutated: true,
      branchRenamed: true,
    });

    const isoRunning = await createAgentWorktree({
      git,
      cwd: repoDir,
      agentId: "agent_75220828",
      agentName: "编码-网关提前关闭",
      isolationRoot: wtBase,
      applyPolicy: "patch",
    });

    const kernel = createKernel();
    const capturedPrompts: Array<{ sessionId: string; text: string }> = [];
    let seq = 0;
    const caps: RuntimeCapabilities = {
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    };
    const runtime: AgentRuntime = {
      id: "mock-538b",
      capabilities: () => caps,
      async createSession(options: SessionOptions): Promise<RuntimeSession> {
        const ref: SessionRef = {
          runtimeId: "mock-538b",
          sessionId: `rt_${++seq}`,
          cwd: options.cwd,
        };
        return {
          ref,
          async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
            capturedPrompts.push({ sessionId: ref.sessionId, text: input.text });
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("unused");
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    };

    const persistedRows = new Map<string, AgentRecord>();
    kernel.services.register("store", {
      kv: {
        async get() {
          return undefined;
        },
        async set() {},
        async delete() {
          return false;
        },
        async list() {
          return [];
        },
      },
      events: {
        async append() {},
        async list() {
          return [];
        },
        async deleteSession() {},
      },
      agents: {
        async upsert(r: AgentRecord) {
          persistedRows.set(r.id, r);
        },
        async get(id: string) {
          return persistedRows.get(id);
        },
        async getByChildSessionId(cid: string) {
          for (const r of persistedRows.values()) {
            if (r.childSessionId === cid) return r;
          }
          return undefined;
        },
        async list() {
          return [...persistedRows.values()];
        },
        async delete(id: string) {
          return persistedRows.delete(id);
        },
      },
    });
    kernel.services.register("runtime", runtime);
    kernel.services.register("git", git);
    const sessions = new SessionService(kernel);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: miraHome });
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      configStore,
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        restoreOnRestart: true,
        agentIdleTtlMs: 1_000,
        yieldReminderMax: 0,
      }),
    });
    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);

    try {
      const parent = await sessions.createSession({ cwd: repoDir });
      const childIdle = await sessions.createSession({
        cwd: iso.worktreePath,
        metadata: {
          parentSessionId: parent.id,
          agentId: "agent_ab074cd7",
          isSubagent: true,
          readOnly: false,
        },
      });
      const childRunning = await sessions.createSession({
        cwd: isoRunning.worktreePath,
        metadata: {
          parentSessionId: parent.id,
          agentId: "agent_75220828",
          isSubagent: true,
          readOnly: false,
        },
      });

      const now = Date.now();
      persistedRows.set("agent_ab074cd7", {
        id: "agent_ab074cd7",
        name: "编码-改单权限迁移",
        parentSessionId: parent.id,
        childSessionId: childIdle.id,
        role: "coder-lite",
        status: "idle",
        assignment: "V114 migration",
        requestCount: 1,
        tokens: 10,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        depth: 1,
        startedAt: now - 10_000,
        lastActivityAt: now - 5_000,
        isolation: {
          ...iso,
          status: "no_changes",
        },
      });
      persistedRows.set("agent_75220828", {
        id: "agent_75220828",
        name: "编码-网关提前关闭",
        parentSessionId: parent.id,
        childSessionId: childRunning.id,
        role: "coder-pro",
        status: "running",
        assignment: "修复 Issue #2632 网关连接池提前关闭",
        outputSchema: {
          properties: { summary: { type: "string" } },
        },
        requestCount: 5,
        tokens: 100,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        depth: 1,
        startedAt: now - 8_000,
        lastActivityAt: now - 2_000,
        isolation: {
          ...isoRunning,
          status: "active",
        },
      });

      // Part B: hydrateFromStore auto-resumes running agent with full assignment + worktree + schema in runtimeText
      await agents.hydrateFromStore();
      await waitForAgentSettled(kernel, agents, "agent_75220828");

      expect(capturedPrompts.length).toBeGreaterThanOrEqual(1);
      const resumedText = capturedPrompts[0]!.text;
      expect(resumedText).toContain("Core restarted while you were working.");
      expect(resumedText).toContain("修复 Issue #2632 网关连接池提前关闭");
      expect(resumedText).toContain(isoRunning.worktreePath);
      expect(resumedText).toContain("# Required Output Schema");

      // Part C: sweepExpiredIdleAgents expires `agent_ab074cd7` (`status: "no_changes"`),
      //         but MUST keep `iso.worktreePath` alive because its branch was renamed & mutated!
      const expired = await agents.sweepExpiredIdleAgents(now + 10_000);
      expect(expired.map((e) => e.id)).toContain("agent_ab074cd7");
      expect(fs.existsSync(iso.worktreePath)).toBe(true);
      expect(fs.readFileSync(path.join(iso.worktreePath, "README.md"), "utf8")).toBe(
        "repurposed work\n",
      );
    } finally {
      agents.dispose();
      inbox.dispose();
      await sessions.disposeAll();
    }
  });

  it("auto-isolates non-readOnly teammates in team mode (including qa) unless isolated: false is explicit", async () => {
    const repoDir = makeTempGitRepo();
    const extBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ext-"));
    const linkedWt = path.join(extBase, "issue-563");
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-team-home-"));
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-team-wt-"));
    cleanupDirs.push(repoDir, extBase, miraHome, wtBase);

    execFileSync(
      "git",
      ["worktree", "add", "-b", "fix/563-ext", linkedWt, "HEAD"],
      { cwd: repoDir, stdio: "ignore" },
    );

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    configStore.update((prev) => ({
      ...prev,
      worktreeDir: wtBase,
    }));

    // Unit-level policy checks (`strictMainCheckout` is false by default):
    expect(
      shouldAutoIsolateDispatch({
        cwd: repoDir,
        teamModeOn: true,
        readOnly: false,
        configStore,
        taskText: `Work inside ${linkedWt}`,
      }),
    ).toBe(true);
    expect(
      shouldAutoIsolateDispatch({
        cwd: linkedWt,
        teamModeOn: true,
        readOnly: false,
        configStore,
      }),
    ).toBe(true);
    expect(
      shouldAutoIsolateDispatch({
        cwd: repoDir,
        teamModeOn: true,
        isolated: false,
        readOnly: false,
        configStore,
      }),
    ).toBe(false);
    expect(
      shouldAutoIsolateDispatch({
        cwd: repoDir,
        teamModeOn: true,
        readOnly: true,
        configStore,
      }),
    ).toBe(false);

    // Spawn-level integration with `teamMode` service:
    const kernel = createKernel();
    kernel.services.register("mira.config.store", configStore, "test");
    const git = new GitService(() => configStore);
    kernel.services.register("git", git, "test");
    kernel.services.register(
      "teamMode",
      {
        isTeamModeOn: () => true,
      },
      "test",
    );

    let seq563 = 0;
    const runtime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: true,
        sessionResume: true,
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
        permissionModes: ["default"],
      }),
      async createSession(options: SessionOptions): Promise<RuntimeSession> {
        const ref: SessionRef = {
          runtimeId: "stub",
          sessionId: `rt_563_${++seq563}`,
          cwd: options.cwd,
        };
        return {
          ref,
          async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("unused");
      },
      async listModels() {
        return [{ provider: "stub", id: "stub-1", name: "Stub 1" }];
      },
      supportedApis: () => [],
    };
    kernel.services.register("runtime", runtime, "test");
    const sessions = new SessionService(kernel);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel, {
      configStore,
      homeDir: miraHome,
      miraHomeDir: miraHome,
    });
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      configStore,
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 10,
        yieldReminderMax: 0,
        isolationRoot: path.join(wtBase, "iso"),
      }),
    });

    try {
      const lead = await sessions.createSession({
        cwd: linkedWt,
        model: { provider: "stub", id: "stub-1" },
      });
      let resolveAllIdle = () => {};
      const allIdlePromise = new Promise<void>((resolve) => {
        resolveAllIdle = resolve;
      });
      let targetIds: string[] = [];
      kernel.events.on("agent.updated", () => {
        if (
          targetIds.length === 4 &&
          targetIds.every((id) => agents.findAgent(id)?.status === "idle")
        ) {
          resolveAllIdle();
        }
      });
      const spawned = await agents.spawn({
        parentSessionId: lead.id,
        cwd: linkedWt,
        tasks: [
          {
            agent: "task",
            name: "编码-默认隔离",
            task: `修改 ${linkedWt} 中的告警规则`,
          },
          {
            agent: "qa",
            name: "验收-默认隔离",
            task: "运行门禁与回归用例",
          },
          {
            agent: "scout",
            name: "侦察-只读免隔离",
            task: "检索定义",
          },
          {
            agent: "task",
            name: "编码-显式关闭隔离",
            task: "在主控副本中协作",
            isolated: false,
          },
        ],
      });
      targetIds = spawned.agents.map((a) => a.id);
      if (!targetIds.every((id) => agents.findAgent(id)?.status === "idle")) {
        await allIdlePromise;
      }

      const coderRec = agents.findAgent(targetIds[0]!);
      const qaRec = agents.findAgent(targetIds[1]!);
      const scoutRec = agents.findAgent(targetIds[2]!);
      const explicitNonIsoRec = agents.findAgent(targetIds[3]!);

      expect(coderRec?.isolation?.worktreePath).toBeTruthy();
      expect(qaRec?.isolation?.worktreePath).toBeTruthy();
      expect(scoutRec?.isolation).toBeUndefined();
      expect(explicitNonIsoRec?.isolation).toBeUndefined();
      if (typeof coderRec?.isolation?.worktreePath === "string") {
        cleanupDirs.push(coderRec.isolation.worktreePath);
      }
      if (typeof qaRec?.isolation?.worktreePath === "string") {
        cleanupDirs.push(qaRec.isolation.worktreePath);
      }
    } finally {
      agents.dispose();
      inbox.dispose();
      await sessions.disposeAll();
    }
  });

  it("unconditionally blocks non-isolated subagents from mutating any main checkout (including absolute paths) with bilingual guidance", async () => {
    const mainRepo = makeTempGitRepo();
    const extBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-linked-"));
    const linkedWt = path.join(extBase, "fix-563");
    const scratchTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-scratch-"));
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cfg-"));
    cleanupDirs.push(mainRepo, extBase, scratchTmp, cfgDir);

    execFileSync(
      "git",
      ["worktree", "add", "-b", "fix/563-linked", linkedWt, "HEAD"],
      { cwd: mainRepo, stdio: "ignore" },
    );

    // Note: `strictMainCheckout` is NOT enabled (`false` by default).
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));
    configStore.update((prev) => ({ ...prev, language: "zh-CN" }));

    const nonIsoAgent: AgentRecord = {
      id: "agent_563_non_iso",
      name: "编码-非隔离",
      parentSessionId: "root_563",
      childSessionId: "child_563",
      role: "coder-lite",
      status: "running",
      assignment: "update alert rules",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) => (sid === "child_563" ? nonIsoAgent : undefined),
      getSessionCwd: () => linkedWt,
      getExpectedWriteDir: () => linkedWt,
      configStore,
    });

    const absMainTarget = path.join(mainRepo, "alerts.json");
    const zhWriteBlock = await hook.run({
      phase: "tool.before",
      sessionId: "child_563",
      toolName: "write",
      args: { path: absMainTarget, content: "{}" },
    });
    expect(zhWriteBlock.allow).toBe(false);
    expect(zhWriteBlock.reason).toContain("cannot write directly to the main checkout");
    expect(zhWriteBlock.reason).toContain(`Write to "${linkedWt}" instead`);
    expect(zhWriteBlock.reason).not.toMatch(/OMP|omp-|ADR-/);

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_563",
        toolName: "edit",
        args: { path: absMainTarget, old_string: "a", new_string: "b" },
      }),
    ).toMatchObject({ allow: false });

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_563",
        toolName: "ast_edit",
        args: { path: absMainTarget, pattern: "foo", replacement: "bar" },
      }),
    ).toMatchObject({ allow: false });

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_563",
        toolName: "bash",
        args: { command: `cp rules.json ${absMainTarget}` },
      }),
    ).toMatchObject({ allow: false });

    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_563",
        toolName: "eval",
        args: { code: `fs.writeFileSync(${JSON.stringify(absMainTarget)}, "{}")` },
      }),
    ).toMatchObject({ allow: false });

    // Writing inside the bound linked worktree or `/tmp` scratch is allowed:
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_563",
        toolName: "write",
        args: { path: "alerts.json", content: "{}" },
      }),
    ).toEqual({ allow: true });
    expect(
      hook.run({
        phase: "tool.before",
        sessionId: "child_563",
        toolName: "write",
        args: { path: path.join(scratchTmp, "probe.txt"), content: "ok" },
      }),
    ).toEqual({ allow: true });

    // Switch UI language to English and verify English copy:
    configStore.update((prev) => ({ ...prev, language: "en" }));
    const enWriteBlock = await hook.run({
      phase: "tool.before",
      sessionId: "child_563",
      toolName: "write",
      args: { path: absMainTarget, content: "{}" },
    });
    expect(enWriteBlock.allow).toBe(false);
    expect(enWriteBlock.reason).toContain("cannot write directly to the main checkout");
    expect(enWriteBlock.reason).toContain(`Write to "${linkedWt}" instead`);
    expect(enWriteBlock.reason).not.toMatch(/OMP|omp-|ADR-/);
  });

  it("separates worktree reclamation state from merge locks and rejects message/switchModel with reclamation copy", async () => {
    const mainRepo = makeTempGitRepo();
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wt-"));
    const callerWt = path.join(wtBase, "caller-wt");
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    cleanupDirs.push(mainRepo, wtBase, miraHome);
    execFileSync("git", ["worktree", "add", "-b", "feat/637-reclaim", callerWt, "main"], {
      cwd: mainRepo,
      stdio: "ignore",
    });

    const configStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    const git = new GitService(() => configStore);
    const kernel = createKernel();

    let seq = 0;
    const caps: RuntimeCapabilities = {
      subagents: true,
      sessionResume: true,
      resumeAfterFailure: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    };
    const makeSession = (ref: SessionRef): RuntimeSession => ({
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        if (ref.cwd && ref.cwd !== callerWt) {
          if (input.text.includes("victim work")) {
            fs.writeFileSync(path.join(ref.cwd, "VICTIM.txt"), "v1\n", "utf8");
          } else if (input.text.includes("peer merge")) {
            fs.writeFileSync(path.join(ref.cwd, "PEER.txt"), "p1\n", "utf8");
          }
        }
        yield { type: "text.delta", text: "done" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {},
      async setModel() {},
      async respond() {},
      async dispose() {},
    });
    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => caps,
      async createSession(opts: SessionOptions) {
        return makeSession({ runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd });
      },
      async resumeSession(ref: SessionRef) {
        return makeSession(ref);
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    };

    kernel.services.register("runtime", runtime);
    kernel.services.register("git", git);
    const sessions = new SessionService(kernel);
    addQaRole(kernel);
    const roles = new RoleRegistry(kernel, { homeDir: miraHome });
    const inbox = new SessionInboxService(kernel, sessions);
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      configStore,
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        maxConcurrent: 10,
        yieldReminderMax: 0,
        isolationRoot: path.join(wtBase, "iso"),
      }),
    });
    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);

    try {
      const parent = await sessions.createSession({ cwd: callerWt });
      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        cwd: callerWt,
        tasks: [
          { agent: "task", name: "编码-待回收", task: "victim work", isolated: true },
          { agent: "task", name: "编码-并发合入", task: "peer merge", isolated: true },
        ],
      });
      const victimId = spawned[0]!.id;
      const peerId = spawned[1]!.id;
      await waitForAgentSettled(kernel, agents, victimId);
      await waitForAgentSettled(kernel, agents, peerId);

      const victimIso = agents.findAgent(victimId)?.isolation;
      const peerIso = agents.findAgent(peerId)?.isolation;
      if (!isAgentIsolationInfo(victimIso) || !isAgentIsolationInfo(peerIso)) {
        throw new Error("Expected isolated worktree metadata on spawned agents");
      }

      const victimApply = await agents.handleIsolation(victimId, "apply");
      expect(victimApply.ok, victimApply.message).toBe(true);
      execFileSync("git", ["add", "."], { cwd: callerWt, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "apply victim"], { cwd: callerWt, stdio: "ignore" });

      // Before reclamation starts: working copy is alive and in-place recoverable
      expect(agents.isAuthorWorkingCopyReclaimed(agents.findAgent(victimId)!)).toBe(false);
      expect(agents.isAgentInPlaceRecoverable(agents.findAgent(victimId)!)).toBe(true);

      // Pause worktreeRemove mid-reclamation while directory still exists on disk
      const origRemove = git.worktreeRemove.bind(git);
      let notifyEntered!: () => void;
      const enteredReclaim = new Promise<void>((resolve) => {
        notifyEntered = resolve;
      });
      let releaseReclaim!: () => void;
      const reclaimGate = new Promise<void>((resolve) => {
        releaseReclaim = resolve;
      });
      const removeSpy = vi
        .spyOn(git, "worktreeRemove")
        .mockImplementationOnce(async (repoRoot, worktreePath) => {
          notifyEntered();
          await reclaimGate;
          return origRemove(repoRoot, worktreePath);
        });

      const firstCleanup = agents.cleanupAppliedIdleWorktrees(parent.id);
      await enteredReclaim;

      // Directory is still on disk mid-reclamation, merge lock is NOT held
      expect(fs.existsSync(victimIso.worktreePath)).toBe(true);
      const rawLocks: unknown = Reflect.get(agents, "isolationLocks");
      expect(rawLocks instanceof Set && rawLocks.has(victimId)).toBe(false);

      // Reclaimed semantics must already be true and in-place recovery false
      expect(agents.isAuthorWorkingCopyReclaimed(agents.findAgent(victimId)!)).toBe(true);
      expect(agents.isAgentInPlaceRecoverable(agents.findAgent(victimId)!)).toBe(false);
      expect(agents.findAgent(victimId)!.inPlaceRecoverable).toBe(false);

      // Unrelated peer merge completes without waiting on worktree reclamation
      const peerApply = await agents.handleIsolation(peerId, "apply");
      expect(peerApply.ok, peerApply.message).toBe(true);
      expect(fs.readFileSync(path.join(callerWt, "PEER.txt"), "utf8")).toBe("p1\n");

      // zh-CN error messages during reclamation (never "正在合入")
      configStore.update((prev) => ({ ...prev, language: "zh-CN" }));
      await expect(agents.message(victimId, "continue during reclaim")).rejects.toThrow(
        "独立工作副本正在回收，请重新派发。",
      );
      await expect(agents.switchModel(victimId, "fake/fast")).rejects.toThrow(
        "独立工作副本正在回收，请重新派发。",
      );
      await expect(agents.handleIsolation(victimId, "discard")).rejects.toThrow(
        "独立工作副本正在回收，请稍后。",
      );

      // English i18n error messages during reclamation (never "currently being merged")
      configStore.update((prev) => ({ ...prev, language: "en" }));
      await expect(agents.message(victimId, "continue during reclaim")).rejects.toThrow(
        "Separate working copy is being reclaimed; please dispatch a new teammate.",
      );
      await expect(agents.switchModel(victimId, "fake/fast")).rejects.toThrow(
        "Separate working copy is being reclaimed; please dispatch a new teammate.",
      );
      await expect(agents.handleIsolation(victimId, "discard")).rejects.toThrow(
        "Separate working copy is being reclaimed; please retry shortly.",
      );

      // Concurrent cleanup serializes directory removal without double-claiming victimId
      const secondCleanup = agents.cleanupAppliedIdleWorktrees(parent.id);
      releaseReclaim();

      expect(await firstCleanup).toBe(1);
      expect(await secondCleanup).toBe(1);
      expect(fs.existsSync(victimIso.worktreePath)).toBe(false);
      expect(fs.existsSync(peerIso.worktreePath)).toBe(false);
      removeSpy.mockRestore();
    } finally {
      agents.dispose();
      inbox.dispose();
      await sessions.disposeAll();
    }
  });

  it("avoids path-prefix false positives and allows read-only git/gh commands & worktree redirects while blocking real main-checkout writes", () => {
    const parentBase = fs.mkdtempSync(path.join(os.tmpdir(), "mira-"));
    const mainRepo = path.join(parentBase, "demo");
    const siblingWorktreesDir = path.join(parentBase, "demo-worktrees");
    const linkedWt = path.join(siblingWorktreesDir, "42-ticket-reply-status");
    const isoWt = path.join(siblingWorktreesDir, "agent-iso-wt");
    const cfgDir = path.join(parentBase, "cfg");
    fs.mkdirSync(mainRepo, { recursive: true });
    fs.mkdirSync(siblingWorktreesDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    cleanupDirs.push(parentBase);

    execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@mira.local"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Mira Test"], { cwd: mainRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(mainRepo, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "feat/42", linkedWt, "HEAD"], {
      cwd: mainRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["worktree", "add", "-b", "mira/agent-922", isoWt, "HEAD"], {
      cwd: mainRepo,
      stdio: "ignore",
    });

    // 1. Segment-aware path containment: sibling prefix `demo-worktrees` is NOT inside `demo`
    expect(isSameOrInsidePath(linkedWt, mainRepo)).toBe(false);
    expect(isSameOrInsidePath(linkedWt, `${mainRepo}/`)).toBe(false);
    expect(isSameOrInsidePath(path.join(mainRepo, "src/a.ts"), mainRepo)).toBe(true);
    expect(isSameOrInsidePath(path.join(mainRepo, "..hidden"), mainRepo)).toBe(true);
    const symlinkToWt = path.join(parentBase, "wt-link");
    fs.symlinkSync(isoWt, symlinkToWt);
    expect(isSameOrInsidePath(path.join(symlinkToWt, "new-file.ts"), isoWt)).toBe(true);
    expect(isSameOrInsidePath(path.join(symlinkToWt, "new-file.ts"), mainRepo)).toBe(false);

    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));
    configStore.write({
      projects: {
        [mainRepo]: { strictMainCheckout: true },
      },
    });

    const baseAgent: AgentRecord = {
      id: "agent_922_non_iso",
      name: "coder-922",
      parentSessionId: "root_922",
      childSessionId: "child_922_non_iso",
      role: "coder",
      status: "running",
      assignment: `Work in ${linkedWt}`,
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const isoAgent: AgentRecord = {
      ...baseAgent,
      id: "agent_922_iso",
      childSessionId: "child_922_iso",
      isolation: {
        mode: "worktree",
        repoRoot: mainRepo,
        worktreePath: isoWt,
        branch: "mira/agent-922",
        baseCommit: "HEAD",
        applyPolicy: "patch",
        status: "active",
        autoIsolated: true,
      },
    };

    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) =>
        sid === "child_922_non_iso"
          ? baseAgent
          : sid === "child_922_iso"
            ? isoAgent
            : undefined,
      getSessionCwd: (sid) => (sid === "child_922_iso" ? isoWt : mainRepo),
      configStore,
    });

    const runBash = (sessionId: string, command: string) =>
      hook.run({
        phase: "tool.before",
        sessionId,
        toolName: "bash",
        args: { command },
      });

    // 2. Sibling worktree sharing main checkout prefix (`demo` vs `demo-worktrees/...`)
    expect(
      runBash("child_922_non_iso", `cd ${linkedWt} && mkdir -p web && touch web/ok.ts`),
    ).toEqual({ allow: true });
    expect(
      runBash("child_922_iso", `cd ${linkedWt} && mkdir -p web && touch web/ok.ts`),
    ).toEqual({ allow: true });
    expect(
      runBash("child_922_non_iso", `git -C ${linkedWt} add -A && git -C ${linkedWt} commit -m "wip"`),
    ).toEqual({ allow: true });
    expect(
      runBash("child_922_iso", `git -C ${isoWt} commit --allow-empty -m "wip"`),
    ).toEqual({ allow: true });

    // 3. Read-only git & gh commands (both from main checkout and isolated worktree)
    const readOnlyCommands = [
      "git show origin/dev:README.md",
      'git log -S "foo > bar" origin/dev',
      `git -C ${mainRepo} log --oneline -n 10`,
      "git merge-base --is-ancestor origin/dev HEAD",
      "git rev-list --count origin/dev..HEAD",
      "git diff origin/dev",
      "git status",
      "git rev-parse HEAD",
      "git ls-files",
      "git branch --list",
      "gh pr list",
      "gh pr list --json number --jq '.[] | select(.number > 10)'",
      "gh issue list",
      "gh issue view 922",
      "gh pr status",
    ];
    for (const cmd of readOnlyCommands) {
      expect(runBash("child_922_non_iso", cmd), `non-iso: ${cmd}`).toEqual({ allow: true });
      expect(runBash("child_922_iso", cmd), `iso: ${cmd}`).toEqual({ allow: true });
    }

    // 4. Redirecting read-only output into teammate's own worktree is allowed
    expect(
      runBash("child_922_iso", `git show origin/dev:README.md > ${isoWt}/README.md`),
    ).toEqual({ allow: true });
    expect(
      runBash("child_922_iso", `git -C ${mainRepo} show HEAD:README.md > ${isoWt}/copy.md`),
    ).toEqual({ allow: true });
    expect(
      runBash("child_922_iso", "git show HEAD:README.md > local-copy.md"),
    ).toEqual({ allow: true });
    expect(
      runBash("child_922_non_iso", `git show HEAD:README.md > ${linkedWt}/copy.md`),
    ).toEqual({ allow: true });

    // 5. Real writes to main checkout remain strictly blocked
    const blockedMainCommands = [
      `echo x > ${mainRepo}/file.txt`,
      `git show HEAD:README.md > ${mainRepo}/README.md`,
      `git -C ${mainRepo} commit -m "hack"`,
      `git -C ${mainRepo} checkout -- README.md`,
      `cd ${linkedWt} && rm -rf ${mainRepo}/README.md`,
    ];
    for (const cmd of blockedMainCommands) {
      expect(runBash("child_922_non_iso", cmd), `non-iso block: ${cmd}`).toMatchObject({
        allow: false,
      });
      expect(runBash("child_922_iso", cmd), `iso block: ${cmd}`).toMatchObject({
        allow: false,
      });
    }
    // Relative write / commit directly in mainRepo (cwd = mainRepo for non-iso agent)
    expect(runBash("child_922_non_iso", "echo x > README.md")).toMatchObject({ allow: false });
    expect(runBash("child_922_non_iso", 'git commit -m "hack"')).toMatchObject({ allow: false });
    expect(runBash("child_922_non_iso", "gh pr checkout 123")).toMatchObject({ allow: false });
  });

  it("avoids false-positive bash boundary blocks on read-only operands, nested cd, and temp paths while keeping writes guarded", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "mira-"));
    const mainRepo = path.join(base, "repo");
    const isoWt = path.join(base, "iso-wt");
    const extReadDir = path.join(base, "external-notes");
    fs.mkdirSync(mainRepo, { recursive: true });
    fs.mkdirSync(extReadDir, { recursive: true });
    cleanupDirs.push(base);

    execFileSync("git", ["init", "-q"], { cwd: mainRepo });
    execFileSync("git", ["config", "user.email", "test@mira.dev"], { cwd: mainRepo });
    execFileSync("git", ["config", "user.name", "Mira Test"], { cwd: mainRepo });
    fs.writeFileSync(path.join(mainRepo, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: mainRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "mira/agent-958", isoWt, "HEAD"], {
      cwd: mainRepo,
    });
    fs.mkdirSync(path.join(isoWt, "packages", "app"), { recursive: true });

    const configStore = new MiraConfigStore(path.join(base, "config.yml"));
    const isoAgent: AgentRecord = {
      id: "agent_958_iso",
      name: "coder-958",
      parentSessionId: "s_p_958",
      childSessionId: "child_958_iso",
      role: "coder",
      status: "running",
      assignment: "fix #958",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
      isolation: {
        mode: "worktree",
        repoRoot: mainRepo,
        worktreePath: isoWt,
        branch: "mira/agent-958",
        baseCommit: "HEAD",
        applyPolicy: "patch",
        status: "active",
      },
    };

    const hook = createIsolationBoundaryHook({
      getAgentByChildSession: (sid) => (sid === "child_958_iso" ? isoAgent : undefined),
      getSessionCwd: () => isoWt,
      configStore,
    });

    const runBash = (command: string) =>
      hook.run({
        phase: "tool.before",
        sessionId: "child_958_iso",
        toolName: "bash",
        args: { command },
      });

    // 1. Read-only operands mixed with mutating commands must be allowed
    const allowedCommands = [
      'git commit -m "fix(models): support /v1/models and ../relative paths"',
      `git commit -F ${extReadDir}/commit-msg.txt`,
      `git apply ${extReadDir}/fix.patch`,
      `cp ${mainRepo}/README.md ./README-copy.md`,
      `cp ${extReadDir}/ref.txt packages/app/ref.txt`,
      "sed -i '' 's|/v1/models|/v2/models|g' README.md",
      `dd if=${extReadDir}/input.bin of=./output.bin bs=1024`,
      // 2. Relative `..` resolved against clauseCwd (still inside worktree root)
      "cd packages/app && rm -f ../../README.md",
      `git -C ${path.join(isoWt, "packages", "app")} add ../../README.md`,
      // 3. Allowed non-repo temp paths (~/.mira/tmp and /tmp)
      "echo ok > /tmp/mira-958-scratch.log",
      "mkdir -p ~/.mira/tmp && echo ok > ~/.mira/tmp/mira-958.log",
      "echo ok > $TMPDIR/mira-958-env.log",
    ];
    for (const cmd of allowedCommands) {
      expect(runBash(cmd), `should allow: ${cmd}`).toEqual({ allow: true });
    }

    // 4. Real out-of-bounds writes & main-checkout writes remain strictly blocked, with clause hint
    const forbiddenNonTempDir = path.join(os.homedir(), ".mira-test-forbidden-958");
    const blockedCommands = [
      `cp ./README.md ${mainRepo}/README.md`,
      `cp ./README.md ${forbiddenNonTempDir}/leaked.md`,
      `mv ${mainRepo}/README.md ./stolen.md`,
      `mv ./README.md ${forbiddenNonTempDir}/moved.md`,
      `cd packages/app && rm -f ${forbiddenNonTempDir}/outside.txt`,
      `sed -i '' 's/a/b/g' ${mainRepo}/README.md`,
      `git -C ${mainRepo} commit --allow-empty -m "nope"`,
      `echo bad > ${forbiddenNonTempDir}/out.txt`,
    ];
    for (const cmd of blockedCommands) {
      const res = await runBash(cmd);
      expect(res.allow, `should block: ${cmd}`).toBe(false);
      expect(res.reason, `reason should include clause hint: ${cmd}`).toMatch(/触发子句|clause:/);
    }
  });
});
