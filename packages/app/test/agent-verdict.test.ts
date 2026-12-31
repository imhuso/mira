import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { addQaRole } from "./qa-role.ts";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  TeamModeService,
  captureGitTargetSnapshot,
  createCoreAgentToolsProvider,
  isMisplacedVerdictData,
  parseRawVerdictInput,
  relaxOutputSchemaForVerdictChannel,
  resolveCommitTreeHash,
  validateYieldSchema,
  verdictMatchesCommit,
} from "../src/index.ts";
import { readInternalUrl } from "../src/tools/internal-url.ts";

function initTempGitRepo(): { readonly dir: string; readonly headSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-verdict-test-"));
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@mira.local"]);
  git(["config", "user.name", "Mira Test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n", "utf8");
  git(["add", "a.txt"]);
  git(["commit", "-q", "-m", "init"]);
  const headSha = git(["rev-parse", "HEAD"]);
  return { dir, headSha };
}

function makeAgentHarness() {
  const kernel = createKernel();
  kernel.services.register("runtime", makeSimpleRuntime());
  // Reviewer dispatch requires a provable cross-vendor model.
  const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-verdict-home-"));
  const layered = new LayeredConfigService({
    homeDir: miraHome,
    globalConfigPath: path.join(miraHome, ".mira", "config.yml"),
  });
  layered.set("team.verifier.models", ["openai/gpt-5.4"], { scope: "global" });
  kernel.services.register("config.layered", layered);
  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions);
  addQaRole(kernel);
  const roles = new RoleRegistry(kernel);
  if (!kernel.services.has("teamMode")) {
    kernel.services.register("teamMode", new TeamModeService(kernel));
  }
  const agents = new AgentService(kernel, sessions, roles, inbox, {
    getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
  });
  if (!kernel.services.has("sessions")) {
    kernel.services.register("sessions", sessions);
  }
  if (!kernel.services.has("roles")) {
    kernel.services.register("roles", roles);
  }
  if (!kernel.services.has("agents")) {
    kernel.services.register("agents", agents);
  }
  return { kernel, sessions, agents };
}

/** Waits until the spawned agent has its child session (spawn starts it asynchronously). */
function childSessionOf(agents: AgentService, agentId: string): Promise<string> {
  return vi.waitFor(() => {
    const sid = agents.findAgent(agentId)?.childSessionId;
    if (!sid) throw new Error(`agent ${agentId} has no child session yet`);
    return sid;
  });
}

function makeSimpleRuntime(): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
      yield { type: "text.delta", text: "ok" };
      yield { type: "turn.end", reason: "done" };
    },
    async abort(): Promise<void> {},
    async setModel(): Promise<void> {},
    async respond(): Promise<void> {},
    async dispose(): Promise<void> {},
  });
  return {
    id: "fake",
    capabilities: () => ({
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      seq += 1;
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

describe("agent-verdict", () => {
  it("parses valid verdict inputs and rejects invalid ones", () => {
    const ok = parseRawVerdictInput({
      outcome: "pass",
      commit: "abcdef1",
      findings: [{ file: "src/a.ts", line: 12, problem: "nit", severity: "P2" }],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.verdict.outcome).toBe("pass");
      expect(ok.verdict.findings).toHaveLength(1);
    }

    const normalizedOutcome = parseRawVerdictInput({ outcome: "approved", findings: [] });
    expect(normalizedOutcome.ok).toBe(true);
    if (normalizedOutcome.ok) {
      expect(normalizedOutcome.verdict.outcome).toBe("pass");
    }

    const badOutcome = parseRawVerdictInput({ outcome: "maybe", findings: [] });
    expect(badOutcome.ok).toBe(false);

    const badFinding = parseRawVerdictInput({
      outcome: "fail",
      findings: [{ file: "a.ts" }],
    });
    expect(badFinding.ok).toBe(false);
  });

  it("captures commit on clean repo and matching treeHash on dirty repo", async () => {
    const { dir, headSha } = initTempGitRepo();
    try {
      const cleanSnap = await captureGitTargetSnapshot(dir);
      expect(cleanSnap.isGitRepo).toBe(true);
      expect(cleanSnap.clean).toBe(true);
      expect(cleanSnap.headCommit).toBe(headSha);
      expect(cleanSnap.treeHash).toBeUndefined();

      // Make dirty change and capture frozen treeHash
      fs.writeFileSync(path.join(dir, "a.txt"), "hello world\n", "utf8");
      const dirtySnap = await captureGitTargetSnapshot(dir);
      expect(dirtySnap.isGitRepo).toBe(true);
      expect(dirtySnap.clean).toBe(false);
      expect(dirtySnap.treeHash).toBeTruthy();

      // Commit the exact dirty changes and verify treeHash matches HEAD^{tree}
      execFileSync("git", ["add", "-A"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "update"], { cwd: dir });
      const newHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
      const headTree = await resolveCommitTreeHash(dir, newHead);
      expect(headTree).toBe(dirtySnap.treeHash);

      expect(
        verdictMatchesCommit(
          {
            outcome: "pass",
            kind: "review",
            treeHash: dirtySnap.treeHash,
            findings: [],
            role: "reviewer",
            at: Date.now(),
          },
          newHead,
          headTree,
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("records verdict on qa/reviewer, rejects commit mismatch and scout role, and passes guard gates", async () => {
    const { dir, headSha } = initTempGitRepo();
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-verdict-home-"));
    try {
      const kernel = createKernel();
      const rt = makeSimpleRuntime();
      kernel.services.register("runtime", rt);
      // Reviewer dispatch requires a provable cross-vendor model. Global scope
      // keeps the repo clean so the gate verdict still binds to HEAD.
      const layered = new LayeredConfigService({
        homeDir: miraHome,
        globalConfigPath: path.join(miraHome, ".mira", "config.yml"),
      });
      layered.set("team.verifier.models", ["openai/gpt-5.4"], { scope: "global" });
      kernel.services.register("config.layered", layered);
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) {
        kernel.services.register("teamMode", teamMode);
      }
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });

      const parent = await sessions.createSession({
        cwd: dir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });

      // 1. qa submits pass verdict on clean repo
      const qaSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "verify repo", agent: "qa", name: "测试-门禁" }],
      });
      const qaId = qaSpawn.agents[0]!.id;
      await new Promise((r) => setTimeout(r, 30));
      const qaRec = agents.findAgent(qaId)!;
      expect(qaRec.childSessionId).toBeTruthy();

      const qaRes = await agents.recordYield(qaRec.childSessionId!, {
        data: { summary: "all checks green" },
        verdict: { outcome: "pass", commit: headSha.slice(0, 10), findings: [] },
      });
      expect(qaRes.ok).toBe(true);
      const qaAfter = agents.findAgent(qaId)!;
      expect(qaAfter.verdict?.outcome).toBe("pass");
      expect(qaAfter.verdict?.kind).toBe("gate");
      expect(qaAfter.verdict?.commit).toBe(headSha);
      expect(qaAfter.verdict?.role).toBe("qa");

      // 2. reviewer (read-only) submits verdict with wrong commit -> rejected
      const revSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "review repo", agent: "reviewer", name: "评审-代码" }],
      });
      const revId = revSpawn.agents[0]!.id;
      await new Promise((r) => setTimeout(r, 30));
      const revRec = agents.findAgent(revId)!;

      const mismatch = await agents.recordYield(revRec.childSessionId!, {
        data: { summary: "ok" },
        verdict: { outcome: "pass", commit: "deadbeef1234", findings: [] },
      });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.error).toContain(headSha.slice(0, 12));

      // reviewer submits without writing any file -> accepted
      const revOk = await agents.recordYield(revRec.childSessionId!, {
        data: { summary: "looks good" },
        verdict: { outcome: "pass", findings: [] },
      });
      expect(revOk.ok).toBe(true);
      const revAfter = agents.findAgent(revId)!;
      expect(revAfter.verdict?.kind).toBe("review");
      expect(revAfter.verdict?.commit).toBe(headSha);

      // 3. scout (read-only, NOT reviewsPeers) tries to submit verdict -> rejected
      const scoutSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "explore", agent: "scout", name: "侦察-目录" }],
      });
      const scoutId = scoutSpawn.agents[0]!.id;
      await new Promise((r) => setTimeout(r, 30));
      const scoutRec = agents.findAgent(scoutId)!;

      const scoutRes = await agents.recordYield(scoutRec.childSessionId!, {
        data: { summary: "found files" },
        verdict: { outcome: "pass", findings: [] },
      });
      expect(scoutRes.ok).toBe(false);
      expect(scoutRes.error).toContain("reviewsPeers");

      // 4. listVerdicts returns both verdicts for the session
      const verdicts = agents.listVerdicts({ sessionId: parent.id });
      expect(verdicts).toHaveLength(2);
      expect(verdicts.map((v) => v.verdict.kind).sort()).toEqual(["gate", "review"]);

      await agents.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(miraHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("warns that a dirty-tree verdict is not bound to HEAD and shows it in agent:// views", async () => {
    const { dir, headSha } = initTempGitRepo();
    try {
      const { kernel, sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({
        cwd: dir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          { task: "verify", agent: "qa", name: "qa-clean" },
          { task: "verify after edits", agent: "qa", name: "qa-dirty" },
          { task: "explore", agent: "scout", name: "scout-plain" },
        ],
      });
      const [cleanId, dirtyId, scoutId] = spawned.agents.map((a) => a.id);
      const submit = async (agentId: string) =>
        agents.recordYield(await childSessionOf(agents, agentId), {
          data: { summary: "ok" },
          verdict: { outcome: "pass", commit: headSha, findings: [] },
        });
      const read = async (url: string) => {
        const ctx = { cwd: dir, metadata: { sessionId: parent.id } };
        const res = await readInternalUrl(url, ctx, kernel);
        return res!.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      };

      const clean = await submit(cleanId!);
      expect(clean).toEqual({ ok: true });
      expect(agents.findAgent(cleanId!)!.verdict?.commit).toBe(headSha);

      fs.writeFileSync(path.join(dir, "a.txt"), "changed\n", "utf8");
      for (let i = 0; i < 22; i++) fs.writeFileSync(path.join(dir, `new-${i}.txt`), "x\n", "utf8");
      const dirty = await submit(dirtyId!);
      expect(dirty.ok).toBe(true);
      expect(dirty.warning).toContain(`declared commit "${headSha}" was not bound`);
      expect(dirty.warning).toContain("a.txt");
      expect(dirty.warning).toContain("(and 3 more)");
      const verdict = agents.findAgent(dirtyId!)!.verdict!;
      expect(verdict.commit).toBeUndefined();
      expect(verdictMatchesCommit(verdict, headSha, await resolveCommitTreeHash(dir, headSha))).toBe(
        false,
      );

      const summary = `Verdict: outcome=pass kind=gate commit=none treeHash=${verdict.treeHash}`;
      expect(await read("agent://qa-dirty")).toContain(summary);
      const dirtyYield = await read("agent://qa-dirty/yield");
      expect(dirtyYield).not.toContain("Verdict:");
      expect(JSON.parse(dirtyYield)).toEqual({ summary: "ok" });
      await agents.recordYield(await childSessionOf(agents, scoutId!), { data: { summary: "ok" } });
      expect(await read("agent://scout-plain")).not.toContain("Verdict:");
      expect(JSON.parse(await read("agent://scout-plain/yield"))).toEqual({ summary: "ok" });

      execFileSync("git", ["add", "-A"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "same content"], { cwd: dir });
      const newHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
      expect(
        verdictMatchesCommit(verdict, newHead, await resolveCommitTreeHash(dir, newHead)),
      ).toBe(true);

      await agents.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("detects verdict-shaped data but leaves legacy string fields alone", () => {
    expect(isMisplacedVerdictData({ verdict: { outcome: "pass", findings: [] } })).toBe(true);
    expect(isMisplacedVerdictData({ outcome: "changes_requested", findings: [] })).toBe(true);
    expect(isMisplacedVerdictData({ verdict: "approved", summary: "ok" })).toBe(false);
    expect(isMisplacedVerdictData({ outcome: "done" })).toBe(false);
    expect(isMisplacedVerdictData({ summary: "ok" })).toBe(false);
    expect(isMisplacedVerdictData("pass")).toBe(false);
  });

  it("rejects a verdict placed inside yield.data with a correction, then records the top-level one", async () => {
    const { dir, headSha } = initTempGitRepo();
    try {
      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({ cwd: dir, permissionMode: "auto" });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "verify repo", agent: "qa", name: "测试-落点" }],
      });
      const qaId = spawned.agents[0]!.id;
      const child = await childSessionOf(agents, qaId);

      const misplaced = await agents.recordYield(child, {
        data: { summary: "ok", verdict: { outcome: "pass", findings: [] } },
      });
      expect(misplaced.ok).toBe(false);
      expect(misplaced.error).toContain("top-level `verdict`");
      expect(agents.findAgent(qaId)!.verdict).toBeUndefined();
      expect(agents.findAgent(qaId)!.yieldData).toBeUndefined();

      const flatOutcome = await agents.recordYield(child, {
        data: { outcome: "fail", findings: [] },
      });
      expect(flatOutcome.ok).toBe(false);

      // No verdict at all: accepted, but the reviewsPeers role is told it will not count.
      const bare = await agents.recordYield(child, { data: { summary: "checked" } });
      expect(bare.ok).toBe(true);
      expect(bare.warning).toContain("merge readiness");
      expect(agents.findAgent(qaId)!.verdict).toBeUndefined();

      const fixed = await agents.recordYield(child, {
        data: { summary: "ok" },
        verdict: { outcome: "pass", findings: [] },
      });
      expect(fixed).toEqual({ ok: true });
      expect(agents.findAgent(qaId)!.verdict?.commit).toBe(headSha);

      await agents.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("does not warn non-review roles that yield without a verdict", async () => {
    const { dir } = initTempGitRepo();
    try {
      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({ cwd: dir, permissionMode: "auto" });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "explore", agent: "scout", name: "侦察-落点" }],
      });
      const child = await childSessionOf(agents, spawned.agents[0]!.id);
      const res = await agents.recordYield(child, {
        data: { verdict: { outcome: "pass" }, summary: "scout data" },
      });
      expect(res).toEqual({ ok: true });
      await agents.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("binds a reviewer verdict without reviews to the lead working copy, not the reviewer's own cwd", async () => {
    const lead = initTempGitRepo();
    const own = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(own.dir, "b.txt"), "other\n", "utf8");
      execFileSync("git", ["add", "b.txt"], { cwd: own.dir });
      execFileSync("git", ["commit", "-q", "-m", "other"], { cwd: own.dir });
      const ownHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: own.dir,
        encoding: "utf8",
      }).trim();
      expect(ownHead).not.toBe(lead.headSha);

      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({
        cwd: lead.dir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        cwd: own.dir,
        tasks: [{ task: "review", agent: "reviewer", name: "评审-无作者" }],
      });
      const revId = spawned.agents[0]!.id;
      const child = await childSessionOf(agents, revId);
      expect(sessions.getSession(child)?.cwd).toBe(own.dir);

      const res = await agents.recordYield(child, {
        data: { summary: "ok" },
        verdict: { outcome: "pass", findings: [] },
      });
      expect(res.ok).toBe(true);
      expect(agents.findAgent(revId)!.verdict?.commit).toBe(lead.headSha);

      await agents.dispose();
    } finally {
      fs.rmSync(lead.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(own.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("binds a reviewer verdict with reviews to the author's working copy", async () => {
    const lead = initTempGitRepo();
    const author = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(author.dir, "a.txt"), "patched\n", "utf8");
      const authorSnap = await captureGitTargetSnapshot(author.dir);
      expect(authorSnap.treeHash).toBeTruthy();

      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({
        cwd: lead.dir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const authorSpawn = await agents.spawn({
        parentSessionId: parent.id,
        cwd: author.dir,
        tasks: [{ task: "patch a.txt", agent: "scout", name: "作者-补丁" }],
      });
      const revSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          { task: "review", agent: "reviewer", name: "评审-有作者", reviews: ["作者-补丁"] },
        ],
      });
      expect(
        sessions.getSession(await childSessionOf(agents, authorSpawn.agents[0]!.id))?.cwd,
      ).toBe(author.dir);
      const revId = revSpawn.agents[0]!.id;
      const res = await agents.recordYield(await childSessionOf(agents, revId), {
        data: { summary: "ok" },
        verdict: { outcome: "pass", findings: [] },
      });
      expect(res.ok).toBe(true);
      const verdict = agents.findAgent(revId)!.verdict!;
      expect(verdict.commit).toBeUndefined();
      expect(verdict.treeHash).toBe(authorSnap.treeHash);

      await agents.dispose();
    } finally {
      fs.rmSync(lead.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(author.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("accepts a declared verdict commit that matches the reviewer's own working copy but rejects unknown commits", async () => {
    const lead = initTempGitRepo();
    const own = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(own.dir, "b.txt"), "other\n", "utf8");
      execFileSync("git", ["add", "b.txt"], { cwd: own.dir });
      execFileSync("git", ["commit", "-q", "-m", "other"], { cwd: own.dir });
      const ownHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: own.dir,
        encoding: "utf8",
      }).trim();

      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({
        cwd: lead.dir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        cwd: own.dir,
        tasks: [{ task: "review", agent: "reviewer", name: "评审-自有副本" }],
      });
      const revId = spawned.agents[0]!.id;
      const child = await childSessionOf(agents, revId);

      const bogus = await agents.recordYield(child, {
        data: { summary: "ok" },
        verdict: { outcome: "pass", commit: "deadbeef1234", findings: [] },
      });
      expect(bogus.ok).toBe(false);

      const res = await agents.recordYield(child, {
        data: { summary: "ok" },
        verdict: { outcome: "pass", commit: ownHead, findings: [] },
      });
      expect(res.ok).toBe(true);
      expect(agents.findAgent(revId)!.verdict?.commit).toBe(ownHead);

      await agents.dispose();
    } finally {
      fs.rmSync(lead.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(own.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("accepts verdict commits on a linked git worktree HEAD or PR head ref while rejecting stale ancestors", async () => {
    const repo = initTempGitRepo();
    const wtDir = `${repo.dir}-wt-pr`;
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      // Create a linked worktree with a new commit ahead of main checkout.
      git(repo.dir, ["worktree", "add", "-q", "-b", "feat/worktree-pr", wtDir]);
      fs.writeFileSync(path.join(wtDir, "feature.txt"), "v1\n", "utf8");
      git(wtDir, ["add", "feature.txt"]);
      git(wtDir, ["commit", "-q", "-m", "feat v1"]);
      const staleAncestorSha = git(wtDir, ["rev-parse", "HEAD"]);
      fs.writeFileSync(path.join(wtDir, "feature.txt"), "v2\n", "utf8");
      git(wtDir, ["add", "feature.txt"]);
      git(wtDir, ["commit", "-q", "-m", "feat v2"]);
      const wtHeadSha = git(wtDir, ["rev-parse", "HEAD"]);

      // Create an un-checked-out PR head ref `refs/pull/42/head` pointing to a commit not on any worktree.
      git(wtDir, ["checkout", "-q", "--detach", wtHeadSha]);
      fs.writeFileSync(path.join(wtDir, "pr.txt"), "pr-42\n", "utf8");
      git(wtDir, ["add", "pr.txt"]);
      git(wtDir, ["commit", "-q", "-m", "pr 42 tip"]);
      const prHeadSha = git(wtDir, ["rev-parse", "HEAD"]);
      git(repo.dir, ["update-ref", "refs/pull/42/head", prHeadSha]);
      // Restore worktree back to wtHeadSha so prHeadSha only exists as refs/pull/42/head.
      git(wtDir, ["checkout", "-q", "feat/worktree-pr"]);

      // Dirty the main checkout to verify PR head ref still binds cleanly to prHeadSha.
      fs.writeFileSync(path.join(repo.dir, "dirty.txt"), "uncommitted\n", "utf8");

      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({
        cwd: repo.dir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "verify PR", agent: "qa", name: "质检-worktree与PR" }],
      });
      const qaId = spawned.agents[0]!.id;
      const child = await childSessionOf(agents, qaId);

      // Stale ancestor commit (not any worktree/branch/PR head) must still be rejected.
      const staleRes = await agents.recordYield(child, {
        data: { summary: "stale" },
        verdict: { outcome: "pass", commit: staleAncestorSha, findings: [] },
      });
      expect(staleRes.ok).toBe(false);
      expect(staleRes.error).toContain(repo.headSha.slice(0, 12));

      // Linked worktree HEAD commit is accepted and binds to wtHeadSha.
      const wtRes = await agents.recordYield(child, {
        data: { summary: "worktree verified" },
        verdict: { outcome: "pass", commit: wtHeadSha.slice(0, 10), findings: [] },
      });
      expect(wtRes.ok).toBe(true);
      expect(agents.findAgent(qaId)!.verdict?.commit).toBe(wtHeadSha);

      // PR head ref (`refs/pull/42/head`) is accepted even when main checkout is dirty.
      const prRes = await agents.recordYield(child, {
        data: { summary: "pr verified" },
        verdict: { outcome: "pass", commit: prHeadSha, findings: [] },
      });
      expect(prRes.ok).toBe(true);
      expect(agents.findAgent(qaId)!.verdict?.commit).toBe(prHeadSha);

      await agents.dispose();
    } finally {
      try {
        execFileSync("git", ["worktree", "remove", "--force", wtDir], { cwd: repo.dir });
      } catch {
        /* ignore */
      }
      fs.rmSync(wtDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("ignores a reviewed peer's stale no_changes isolation worktree in favor of originCwd", async () => {
    const repo = initTempGitRepo();
    const staleWt = `${repo.dir}-stale-wt`;
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git(repo.dir, ["worktree", "add", "-q", "--detach", staleWt, repo.headSha]);
      // Advance originCwd ahead of the stale peer worktree.
      fs.writeFileSync(path.join(repo.dir, "next.txt"), "new\n", "utf8");
      git(repo.dir, ["add", "next.txt"]);
      git(repo.dir, ["commit", "-q", "-m", "advance origin"]);
      const originHead = git(repo.dir, ["rev-parse", "HEAD"]);

      const { sessions, agents } = makeAgentHarness();
      const parent = await sessions.createSession({ cwd: repo.dir, permissionMode: "auto" });
      const coderSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "code", agent: "task", name: "编码-无改动隔离", isolated: false }],
      });
      const coderId = coderSpawn.agents[0]!.id;
      await childSessionOf(agents, coderId);
      const coderRec = agents.findAgent(coderId)!;
      (agents as unknown as { cache: Map<string, unknown> }).cache.set(coderId, {
        ...coderRec,
        isolation: {
          mode: "worktree",
          repoRoot: repo.dir,
          originCwd: repo.dir,
          worktreePath: staleWt,
          branch: "mira/stale",
          baseBranch: "main",
          baseCommit: repo.headSha,
          status: "no_changes",
        },
      });

      const qaSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "verify", agent: "qa", name: "质检-跳过旧隔离", reviews: ["编码-无改动隔离"] }],
      });
      const qaId = qaSpawn.agents[0]!.id;
      const qaChild = await childSessionOf(agents, qaId);

      const res = await agents.recordYield(qaChild, {
        data: { summary: "verified" },
        verdict: { outcome: "pass", commit: originHead, findings: [] },
      });
      expect(res.ok).toBe(true);
      expect(agents.findAgent(qaId)!.verdict?.commit).toBe(originHead);

      await agents.dispose();
    } finally {
      try {
        execFileSync("git", ["worktree", "remove", "--force", staleWt], { cwd: repo.dir });
      } catch {
        /* ignore */
      }
      fs.rmSync(staleWt, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(repo.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("relaxes top-level verdict-channel keys in JSON Schema and JTD outputSchema without weakening other fields", () => {
    const jsonSchema = {
      type: "object",
      required: ["verdict", "summary"],
      properties: {
        verdict: { enum: ["pass", "fail"] },
        summary: { type: "string" },
      },
    };
    const relaxedWithVerdict = relaxOutputSchemaForVerdictChannel(jsonSchema, {
      hasTopLevelVerdict: true,
    });
    expect(validateYieldSchema({ summary: "ok" }, relaxedWithVerdict).valid).toBe(true);
    expect(validateYieldSchema({}, relaxedWithVerdict).valid).toBe(false);

    const jtdSchema = {
      properties: {
        verdict: { enum: ["pass", "fail"] },
        summary: { type: "string" },
      },
    };
    const relaxedJtd = relaxOutputSchemaForVerdictChannel(jtdSchema, {
      hasTopLevelVerdict: true,
    });
    expect(validateYieldSchema({ summary: "ok" }, relaxedJtd).valid).toBe(true);
    expect(validateYieldSchema({}, relaxedJtd).valid).toBe(false);

    // hasTopLevelVerdict=false keeps verdict-channel property constraints optional (JSON Schema & JTD)
    const relaxedWithoutVerdict = relaxOutputSchemaForVerdictChannel(jsonSchema, {
      hasTopLevelVerdict: false,
    });
    expect(relaxedWithoutVerdict.required).toEqual(["summary"]);
    expect(validateYieldSchema({ summary: "ok" }, relaxedWithoutVerdict).valid).toBe(true);
    expect(
      validateYieldSchema({ summary: "ok", verdict: "pass" }, relaxedWithoutVerdict).valid,
    ).toBe(true);
    expect(
      validateYieldSchema({ summary: "ok", verdict: "invalid" }, relaxedWithoutVerdict).valid,
    ).toBe(false);
    expect(validateYieldSchema({}, relaxedWithoutVerdict).valid).toBe(false);

    const relaxedJtdWithoutVerdict = relaxOutputSchemaForVerdictChannel(jtdSchema, {
      hasTopLevelVerdict: false,
    });
    expect(relaxedJtdWithoutVerdict.properties).toEqual({ summary: { type: "string" } });
    expect(relaxedJtdWithoutVerdict.optionalProperties).toEqual({
      verdict: { enum: ["pass", "fail"] },
    });
    expect(validateYieldSchema({ summary: "ok" }, relaxedJtdWithoutVerdict).valid).toBe(true);
    expect(
      validateYieldSchema({ summary: "ok", verdict: "pass" }, relaxedJtdWithoutVerdict).valid,
    ).toBe(true);
    expect(
      validateYieldSchema({ summary: "ok", verdict: "invalid" }, relaxedJtdWithoutVerdict).valid,
    ).toBe(false);
    expect(validateYieldSchema({}, relaxedJtdWithoutVerdict).valid).toBe(false);

    // Without verdict-channel keys, returns the exact same object reference.
    const plain = {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    };
    expect(relaxOutputSchemaForVerdictChannel(plain, { hasTopLevelVerdict: true })).toBe(plain);
  });

  it("rejects misplaced verdict before outputSchema validation and accepts single-retry fix for both schema and non-schema roles", async () => {
    const { dir, headSha } = initTempGitRepo();
    try {
      const { kernel, sessions, agents } = makeAgentHarness();
      const provider = createCoreAgentToolsProvider(kernel);
      const parent = await sessions.createSession({ cwd: dir, permissionMode: "auto" });

      // 1. Role WITH outputSchema requiring `verdict` enum + `summary`
      const withSchemaSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            task: "verify with schema",
            agent: "qa",
            name: "测试-带格式",
            outputSchema: {
              type: "object",
              required: ["verdict", "summary"],
              properties: {
                verdict: { enum: ["pass", "fail"] },
                summary: { type: "string" },
              },
            },
          },
        ],
      });
      const schemaQaId = withSchemaSpawn.agents[0]!.id;
      const schemaChild = await childSessionOf(agents, schemaQaId);

      const firstText = (res: { readonly content: readonly unknown[] }): string => {
        const block = res.content[0];
        return block && typeof block === "object" && "text" in block && typeof block.text === "string"
          ? block.text
          : "";
      };

      // Misplaced verdict object in `data` gets the unified correction, NOT a schema error,
      // and repeated misplaced rejections do not consume schema retry budget.
      for (let i = 0; i < 3; i += 1) {
        const misplacedWithSchema = await provider.callTool(
          {
            id: `y_misplaced_schema_${i}`,
            name: "yield",
            arguments: {
              data: { summary: "ok", verdict: { outcome: "pass", findings: [] } },
            },
          },
          { metadata: { sessionId: schemaChild } },
        );
        expect(misplacedWithSchema.isError).toBe(true);
        const errText = firstText(misplacedWithSchema);
        expect(errText).toContain("top-level `verdict`");
        expect(errText).not.toContain("Output schema");
      }

      // Non-verdict required fields in outputSchema are still enforced when top-level verdict is provided,
      // and the retry counter starts at attempt 1 (misplaced verdict rejections did not burn retries).
      const missingSummary = await provider.callTool(
        {
          id: "y_missing_summary",
          name: "yield",
          arguments: {
            data: {},
            verdict: { outcome: "pass", findings: [] },
          },
        },
        { metadata: { sessionId: schemaChild } },
      );
      expect(missingSummary.isError).toBe(true);
      expect(firstText(missingSummary)).toContain("$.summary");
      expect(firstText(missingSummary)).toContain("attempt 1/");

      // Following the correction once (no duplicate `data.verdict`) passes immediately.
      const fixedWithSchema = await provider.callTool(
        {
          id: "y_fixed_schema",
          name: "yield",
          arguments: {
            data: { summary: "ok" },
            verdict: { outcome: "pass", findings: [] },
          },
        },
        { metadata: { sessionId: schemaChild } },
      );
      expect(fixedWithSchema.isError).toBeUndefined();
      expect(agents.findAgent(schemaQaId)!.verdict?.outcome).toBe("pass");
      expect(agents.findAgent(schemaQaId)!.verdict?.commit).toBe(headSha);
      expect(agents.findAgent(schemaQaId)!.yieldData).toEqual({ summary: "ok" });

      // 2. Role WITHOUT outputSchema gets the same unified correction and passes on retry.
      const noSchemaSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "verify without schema", agent: "qa", name: "测试-无格式" }],
      });
      const plainQaId = noSchemaSpawn.agents[0]!.id;
      const plainChild = await childSessionOf(agents, plainQaId);

      const misplacedPlain = await provider.callTool(
        {
          id: "y_misplaced_plain",
          name: "yield",
          arguments: {
            data: { summary: "ok", verdict: { outcome: "pass", findings: [] } },
          },
        },
        { metadata: { sessionId: plainChild } },
      );
      expect(misplacedPlain.isError).toBe(true);
      expect(firstText(misplacedPlain)).toContain("top-level `verdict`");

      const fixedPlain = await provider.callTool(
        {
          id: "y_fixed_plain",
          name: "yield",
          arguments: {
            data: { summary: "ok" },
            verdict: { outcome: "pass", findings: [] },
          },
        },
        { metadata: { sessionId: plainChild } },
      );
      expect(fixedPlain.isError).toBeUndefined();
      expect(agents.findAgent(plainQaId)!.verdict?.outcome).toBe("pass");
      expect(agents.findAgent(plainQaId)!.verdict?.commit).toBe(headSha);

      await agents.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("keeps verdict/outcome schema strict for non-reviewing roles and enforces hasTopLevelVerdict=false on qa", async () => {
    const { dir } = initTempGitRepo();
    try {
      const { kernel, sessions, agents } = makeAgentHarness();
      const provider = createCoreAgentToolsProvider(kernel);
      const parent = await sessions.createSession({ cwd: dir, permissionMode: "auto" });

      const firstText = (res: { readonly content: readonly unknown[] }): string => {
        const block = res.content[0];
        return block && typeof block === "object" && "text" in block && typeof block.text === "string"
          ? block.text
          : "";
      };

      // 1. Non-reviewing role (scout) with verdict/outcome in outputSchema is NOT relaxed
      //    and does NOT trigger misplaced-verdict rejection.
      const scoutSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            task: "gather report",
            agent: "scout",
            name: "侦察-含结论字段",
            outputSchema: {
              type: "object",
              required: ["verdict", "outcome", "summary"],
              properties: {
                verdict: {
                  type: "object",
                  required: ["outcome"],
                  properties: { outcome: { enum: ["pass", "fail"] } },
                },
                outcome: { enum: ["pass", "fail"] },
                summary: { type: "string" },
              },
            },
          },
        ],
      });
      const scoutId = scoutSpawn.agents[0]!.id;
      const scoutChild = await childSessionOf(agents, scoutId);

      // Omitting verdict/outcome must fail schema validation (not relaxed for non-reviewing role).
      const scoutMissing = await provider.callTool(
        {
          id: "y_scout_missing",
          name: "yield",
          arguments: { data: { summary: "ok" } },
        },
        { metadata: { sessionId: scoutChild } },
      );
      expect(scoutMissing.isError).toBe(true);
      expect(firstText(scoutMissing)).toContain("Output schema");
      expect(firstText(scoutMissing)).toContain("$.verdict");
      expect(firstText(scoutMissing)).toContain("$.outcome");

      // Passing verdict-shaped object & outcome in data succeeds without misplaced-verdict rejection.
      const scoutValid = await provider.callTool(
        {
          id: "y_scout_valid",
          name: "yield",
          arguments: {
            data: {
              summary: "ok",
              verdict: { outcome: "pass" },
              outcome: "pass",
            },
          },
        },
        { metadata: { sessionId: scoutChild } },
      );
      expect(scoutValid.isError).toBeUndefined();
      expect(agents.findAgent(scoutId)!.yieldData).toEqual({
        summary: "ok",
        verdict: { outcome: "pass" },
        outcome: "pass",
      });
      expect(agents.findAgent(scoutId)!.verdict).toBeUndefined();

      // 2. qa role without top-level verdict (hasTopLevelVerdict=false):
      //    illegal enum string in data.verdict fails schema validation; legal string passes.
      const qaSpawn = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            task: "verify string verdict path",
            agent: "qa",
            name: "测试-无顶层结论",
            outputSchema: {
              type: "object",
              required: ["verdict", "summary"],
              properties: {
                verdict: { enum: ["pass", "fail"] },
                summary: { type: "string" },
              },
            },
          },
        ],
      });
      const qaId = qaSpawn.agents[0]!.id;
      const qaChild = await childSessionOf(agents, qaId);

      const qaBadEnum = await provider.callTool(
        {
          id: "y_qa_bad_enum",
          name: "yield",
          arguments: { data: { summary: "ok", verdict: "maybe" } },
        },
        { metadata: { sessionId: qaChild } },
      );
      expect(qaBadEnum.isError).toBe(true);
      expect(firstText(qaBadEnum)).toContain("Output schema");
      expect(firstText(qaBadEnum)).toContain("$.verdict");

      const qaValidString = await provider.callTool(
        {
          id: "y_qa_valid_string",
          name: "yield",
          arguments: { data: { summary: "ok", verdict: "pass" } },
        },
        { metadata: { sessionId: qaChild } },
      );
      expect(qaValidString.isError).toBeUndefined();
      expect(agents.findAgent(qaId)!.yieldData).toEqual({
        summary: "ok",
        verdict: "pass",
      });
      expect(agents.findAgent(qaId)!.verdict).toBeUndefined();

      await agents.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

