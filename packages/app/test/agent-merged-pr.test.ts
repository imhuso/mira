import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import type { AgentRecord } from "@mira/store-api";
import {
  SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  type SessionDeliveryPrChecker,
  type SessionDeliveryPrInfo,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  GitService,
  MiraConfigStore,
  RoleRegistry,
  SessionService,
} from "../src/index.ts";

const MINUTE = 60_000;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Enough for a lead session to exist; no test starts a turn. */
const idleRuntime: AgentRuntime = {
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
    { provider: "stub", id: "stub-model", name: "Stub Model", contextWindow: 128_000 },
  ],
  supportedApis: () => [],
  resumeSession: async () => {
    throw new Error("not used");
  },
  createSession: async () => ({
    ref: { runtimeId: "stub", sessionId: "rt-1" },
    async *prompt() {
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  }),
};

/** A lead working in the main checkout whose subagents deliver from their own worktrees. */
async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-agent-merged-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "--quiet", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const baseCommit = git(repo, "rev-parse", "HEAD");

  const kernel = createKernel();
  const configStore = new MiraConfigStore(path.join(root, "config.yml"));
  kernel.services.register("mira.config.store", configStore, "test");
  kernel.services.register("runtime", idleRuntime, "test");
  kernel.services.register("git", new GitService(configStore), "test");
  const prs = new Map<string, SessionDeliveryPrInfo>();
  kernel.contributions.add(
    SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
    {
      id: "test.pr",
      check: async ({ branch }) => prs.get(branch) ?? null,
    } satisfies SessionDeliveryPrChecker,
    "test",
  );
  const sessions = new SessionService(kernel);
  const roles = new RoleRegistry(kernel, { homeDir: root, miraHomeDir: root });
  const agents = new AgentService(kernel, sessions, roles, undefined, {
    idleSweepIntervalMs: 0,
    getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
  });
  cleanups.push(async () => {
    agents.dispose();
    await sessions.disposeAll();
  });
  const lead = await sessions.createSession({
    cwd: repo,
    model: { provider: "stub", id: "stub-model" },
  });
  const startedAt = Date.now();

  /** Adds a finished subagent that switched to its own branch, as `patch_ready`. */
  const addAgent = (name: string, options: { readonly commit?: boolean; readonly status?: string } = {}) => {
    const worktreePath = path.join(root, name);
    git(repo, "worktree", "add", "--quiet", "-b", `agent/${name}`, worktreePath);
    git(worktreePath, "checkout", "--quiet", "-b", `fix/${name}`);
    fs.writeFileSync(path.join(worktreePath, `${name}.txt`), "change\n");
    if (options.commit !== false) {
      git(worktreePath, "add", ".");
      git(worktreePath, "commit", "--quiet", "-m", name);
      git(worktreePath, "push", "--quiet", "-u", "origin", `fix/${name}`);
    }
    const record: AgentRecord = {
      id: `agent_${name}`,
      name,
      parentSessionId: lead.id,
      role: "coder",
      status: "idle",
      assignment: name,
      requestCount: 1,
      tokens: 0,
      cost: 0,
      linesAdded: 1,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt,
      lastActivityAt: startedAt,
      endedAt: startedAt,
      depth: 1,
      isolation: {
        mode: "worktree",
        repoRoot: repo,
        worktreePath,
        branch: `agent/${name}`,
        baseCommit,
        applyPolicy: "patch",
        status: options.status ?? "patch_ready",
        changedFiles: [`${name}.txt`],
      },
    };
    const internals = agents as unknown as { indexAgentRecord(record: AgentRecord): void };
    internals.indexAgentRecord(record);
    return { id: record.id, worktreePath, branch: `fix/${name}`, headSha: git(worktreePath, "rev-parse", "HEAD") };
  };
  const setPr = (
    agent: { readonly branch: string; readonly headSha: string },
    state: SessionDeliveryPrInfo["state"],
  ) => prs.set(agent.branch, { number: 1, state, headSha: agent.headSha });
  const isolationStatus = (agent: { readonly id: string }) => agents.findAgent(agent.id)?.isolation?.status;
  return { agents, startedAt, addAgent, setPr, isolationStatus };
}

describe("subagent changes delivered through their own PR", () => {
  it("settles only changes that a merged PR contains completely", async () => {
    const h = await setup();
    const open = h.addAgent("open");
    const noPr = h.addAgent("no-pr");
    const ahead = h.addAgent("ahead");
    const dirty = h.addAgent("dirty");
    const uncommitted = h.addAgent("uncommitted", { commit: false });
    const conflict = h.addAgent("conflict", { status: "conflict" });
    // Checked last, so the others were looked at once this one is settled.
    const merged = h.addAgent("merged");
    h.setPr(open, "open");
    for (const agent of [ahead, dirty, uncommitted, conflict, merged]) h.setPr(agent, "merged");
    git(ahead.worktreePath, "commit", "--quiet", "--allow-empty", "-m", "late");
    fs.writeFileSync(path.join(dirty.worktreePath, "dirty.txt"), "edited later\n");

    await h.agents.runMaintenanceSweep(h.startedAt + MINUTE);

    await vi.waitFor(() => expect(h.isolationStatus(merged)).toBe("applied"), { timeout: 10_000 });
    for (const agent of [open, noPr, ahead, dirty, uncommitted]) {
      expect([agent.id, h.isolationStatus(agent)]).toEqual([agent.id, "patch_ready"]);
    }
    expect(h.isolationStatus(conflict)).toBe("conflict");
  });

  it("settles changes whose PR is merged after the idle worktree was removed", async () => {
    const h = await setup();
    const clean = h.addAgent("clean");
    const dirty = h.addAgent("dirty");
    fs.writeFileSync(path.join(dirty.worktreePath, "dirty.txt"), "never committed\n");
    let now = h.startedAt + DEFAULT_TEAM_PARITY_CONFIG.agentIdleTtlMs + MINUTE;

    await h.agents.runMaintenanceSweep(now);
    expect(fs.existsSync(clean.worktreePath)).toBe(false);
    expect(fs.existsSync(dirty.worktreePath)).toBe(false);
    expect(h.isolationStatus(clean)).toBe("patch_ready");

    h.setPr(clean, "merged");
    h.setPr(dirty, "merged");
    await vi.waitFor(
      async () => {
        now += 10 * MINUTE;
        await h.agents.runMaintenanceSweep(now);
        expect(h.isolationStatus(clean)).toBe("applied");
      },
      { timeout: 10_000 },
    );
    expect(h.isolationStatus(dirty)).toBe("patch_ready");
  });
});
