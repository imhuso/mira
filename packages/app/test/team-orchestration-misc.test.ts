import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  Decision,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { KvStore, Store, StoredEvent } from "@mira/store-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  MiraConfigStore,
  RoleRegistry,
  SESSION_EVENT_TOPIC,
  SessionInboxService,
  SessionService,
  TeamModeService,
  evaluateMergeReadiness,
} from "../src/index.ts";

function initTempRepoWithChange(): { readonly dir: string; readonly headSha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@mira.local"]);
  git(["config", "user.name", "Mira Test"]);
  fs.mkdirSync(path.join(dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "auth", "login.ts"), "export const v = 1;\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  const headSha = git(["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(dir, "src", "auth", "login.ts"), "export const v = 2;\n", "utf8");
  return { dir, headSha };
}

function makeMemoryKvStore(): KvStore {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set<T>(key: string, value: T): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return map.delete(key);
    },
    async list(prefix?: string): Promise<readonly string[]> {
      const keys = [...map.keys()];
      return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
    },
  };
}

function makeFakeStore(kv: KvStore): Store {
  return {
    kv,
    events: {
      async append<TPayload = unknown>(): Promise<StoredEvent<TPayload>> {
        throw new Error("not used");
      },
      async read() {
        return [];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    async close() {},
  };
}

function makeRuntime(eventsPerTurn?: () => readonly RuntimeEvent[]): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => ({
    ref,
    async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
      const events = eventsPerTurn
        ? eventsPerTurn()
        : [{ type: "text.delta" as const, text: "ok" }];
      for (const ev of events) {
        yield ev;
      }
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

async function waitForIdle(agents: AgentService, agentId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const cur = agents.findAgent(agentId);
    if (cur && cur.status === "idle") return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("orchestration 3.0 misc fixes", () => {
  it("records servedModel on model.resolved even when equal to configured model and backfills direct concrete model on idle", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-served-home-"));
    const { dir: repoDir } = initTempRepoWithChange();
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          perCallModelEnabled: true,
          perCallModelAllow: ["magpie/devin/swe-2-1"],
        }),
      });

      const parent = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        model: { provider: "magpie", id: "devin/swe-2-1" },
      });

      // 1. Direct concrete model without model.resolved event (e.g. chore/task teammate) -> backfilled on idle
      const spawnedDirect = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            task: "run quick chore",
            agent: "task",
            name: "打杂-直连",
            model: "magpie/devin/swe-2-1",
            operatorModel: true,
          },
        ],
      });
      const directId = spawnedDirect.agents[0]!.id;
      await waitForIdle(agents, directId);
      const directRec = agents.findAgent(directId);
      expect(directRec?.status).toBe("idle");
      expect(directRec?.servedModel).toBe("magpie/devin/swe-2-1");
      expect(directRec?.servedModels).toEqual(["magpie/devin/swe-2-1"]);

      // 2. model.resolved matching currentRec.model (or switching A -> B -> A) must still update servedModel
      const childSid = directRec!.childSessionId!;
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: childSid,
        event: {
          type: "model.resolved",
          servedModel: "google/gemini-4-neon",
        },
      });
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: childSid,
        event: {
          type: "model.resolved",
          servedModel: "magpie/devin/swe-2-1",
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      const switchedBack = agents.findAgent(directId);
      expect(switchedBack?.servedModel).toBe("magpie/devin/swe-2-1");
      expect(switchedBack?.servedModels).toEqual([
        "magpie/devin/swe-2-1",
        "google/gemini-4-neon",
        "magpie/devin/swe-2-1",
      ]);

      await agents.dispose();
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("takes the served model from the child session when a routing group runs on a runtime that never emits model.resolved", async () => {
    const { dir: repoDir } = initTempRepoWithChange();
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      const agents = new AgentService(kernel, sessions, new RoleRegistry(kernel), inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });
      const parent = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        model: { provider: "magpie", id: "group/team-reviewer" },
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "review", agent: "task", name: "评审-分组" }],
      });
      const id = spawned.agents[0]!.id;
      await waitForIdle(agents, id);
      // A routing group is not a served model
      expect(agents.findAgent(id)?.servedModel).toBeUndefined();

      await sessions.setModel(agents.findAgent(id)!.childSessionId!, {
        provider: "antigravity",
        id: "gemini-4-neon",
      });
      await agents.message(id, "continue");
      await waitForIdle(agents, id);
      expect(agents.findAgent(id)?.model).toBe("magpie/group/team-reviewer");
      expect(agents.findAgent(id)?.servedModel).toBe("antigravity/gemini-4-neon");

      await agents.dispose();
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("derives google vendor on review verdict from child session model and satisfies cross-vendor merge check", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const { dir: repoDir, headSha } = initTempRepoWithChange();
    execFileSync("git", ["checkout", "--", "."], { cwd: repoDir });
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
      });
      layered.set("team.perCallModel.enabled", true, { scope: "global" });
      layered.set("team.perCallModel.allow", ["magpie/group/team-reviewer"], {
        scope: "global",
      });
      kernel.services.register("config.layered", layered);
      kernel.services.register("models", {
        resolveModelTarget: async (ref: { provider?: string; id: string }) =>
          ref.provider === "magpie" && ref.id === "group/team-reviewer"
            ? "antigravity/gemini-4-neon"
            : undefined,
      });
      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      const configStore = new MiraConfigStore(path.join(homeDir, ".mira", "config.yml"));
      const agents = new AgentService(
        kernel,
        sessions,
        new RoleRegistry(kernel, { homeDir, configStore }),
        inbox,
        {
          getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
        },
      );
      const parent = await sessions.createSession({
        cwd: repoDir,
        permissionMode: "auto",
        model: { provider: "anthropic", id: "claude-opus-5-5" },
      });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [
          {
            task: "review auth change",
            agent: "reviewer",
            name: "评审-antigravity",
            model: "magpie/group/team-reviewer",
            operatorModel: true,
          },
        ],
      });
      const revId = spawned.agents[0]!.id;
      await waitForIdle(agents, revId);
      const childSid = agents.findAgent(revId)!.childSessionId!;
      expect(agents.findAgent(revId)?.model).toBe("magpie/group/team-reviewer");
      expect(agents.findAgent(revId)?.servedModel).toBeUndefined();

      await sessions.setModel(childSid, {
        provider: "antigravity",
        id: "gemini-4-neon",
      });
      const yieldRes = await agents.recordYield(childSid, {
        data: { summary: "looks good" },
        verdict: { outcome: "pass", findings: [] },
      });
      expect(yieldRes.ok).toBe(true);
      const verdict = agents.findAgent(revId)?.verdict;
      expect(verdict?.kind).toBe("review");
      expect(verdict?.servedModel).toBe("antigravity/gemini-4-neon");
      expect(verdict?.vendor).toBe("google");
      expect(verdict?.commit).toBe(headSha);

      const readiness = evaluateMergeReadiness({
        headSha,
        files: ["src/auth/login.ts"],
        config: { strict: { paths: ["src/auth/**"] } },
        verdicts: [
          {
            agentId: "qa-1",
            agentName: "qa",
            role: "qa",
            verdict: {
              outcome: "pass",
              kind: "gate",
              commit: headSha,
              findings: [],
              role: "qa",
              at: Date.now(),
            },
          },
          {
            agentId: revId,
            agentName: "评审-antigravity",
            role: "reviewer",
            verdict: verdict!,
          },
        ],
        availableGateRoles: ["qa"],
        availableReviewRoles: ["reviewer"],
        authorVendors: ["anthropic"],
      });
      expect(readiness.ok).toBe(true);
      expect(readiness.present.find((p) => p.kind === "review")?.vendor).toBe("google");

      await agents.dispose();
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("persists silence-watch dedupe fingerprints in kv store across AgentService restarts", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-silence-home-"));
    const { dir: repoDir } = initTempRepoWithChange();
    const sharedKv = makeMemoryKvStore();
    try {
      const setupInstance = () => {
        const kernel = createKernel();
        kernel.services.register("runtime", makeRuntime());
        kernel.services.register("store", makeFakeStore(sharedKv));
        const layered = new LayeredConfigService({
          homeDir,
          globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
        });
        layered.set("team.rigor.strict.paths", ["src/auth/**"], {
          scope: "project",
          cwd: repoDir,
        });
        kernel.services.register("config.layered", layered);
        const sessions = new SessionService(kernel);
        const inbox = new SessionInboxService(kernel, sessions);
        const roles = new RoleRegistry(kernel);
        const teamMode = new TeamModeService(kernel);
        if (!kernel.services.has("teamMode")) {
          kernel.services.register("teamMode", teamMode);
        }
        const agents = new AgentService(kernel, sessions, roles, inbox, {
          getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
        });
        return { kernel, sessions, inbox, agents };
      };

      // Boot 1: spawn worker, wait idle, fire silence watch once
      const boot1 = setupInstance();
      const parent1 = await boot1.sessions.createSession({ cwd: repoDir, permissionMode: "auto" });
      const spawned1 = await boot1.agents.spawn({
        parentSessionId: parent1.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-1" }],
      });
      await waitForIdle(boot1.agents, spawned1.agents[0]!.id);
      await boot1.agents.checkSilenceWatch(parent1.id);
      const storedAfterBoot1 = await sharedKv.get<string[]>(`agent:silence_watch:${parent1.id}`);
      expect(storedAfterBoot1?.length).toBeGreaterThanOrEqual(1);
      await boot1.agents.dispose();

      // Boot 2 (simulated Core restart): fresh AgentService with same rootSessionId & shared kv
      const boot2 = setupInstance();
      // Recreate parent session with same ID in boot2's SessionService via createSession + seed agent
      const parent2 = await boot2.sessions.createSession({ cwd: repoDir, permissionMode: "auto" });
      // Copy persisted fingerprint to parent2's key to simulate exact same rootSessionId restored on restart
      await sharedKv.set(`agent:silence_watch:${parent2.id}`, storedAfterBoot1);
      const spawned2 = await boot2.agents.spawn({
        parentSessionId: parent2.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-2" }],
      });
      await waitForIdle(boot2.agents, spawned2.agents[0]!.id);

      const resAfterRestart = await boot2.agents.checkSilenceWatch(parent2.id);
      expect(resAfterRestart.woken).toBe(false);
      const noticesAfterRestart = (
        await boot2.inbox.list(parent2.id, { includeDelivered: true })
      ).filter((i) => i.sourceId.startsWith("silence:"));
      expect(noticesAfterRestart).toHaveLength(0);
      await boot2.agents.dispose();
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("requestRigorLower with wait=false returns pending_approval immediately and applies override once user approves", async () => {
    const { dir: repoDir, headSha } = initTempRepoWithChange();
    try {
      const kernel = createKernel();
      let resolveApproval!: (decision: Decision) => void;
      const approvalRequests: Array<{ sessionId: string; action: string; detail?: Record<string, unknown> }> = [];
      kernel.services.register("sessions", {
        getSession: (id: string) => (id === "lead-621" ? { id, cwd: repoDir, status: "idle" } : undefined),
        requestInteractiveApproval: (
          sessionId: string,
          req: { action: string; detail?: Record<string, unknown> },
        ) => {
          approvalRequests.push({ sessionId, action: req.action, detail: req.detail });
          return new Promise<Decision>((resolve) => {
            resolveApproval = resolve;
          });
        },
      });

      const teamMode = new TeamModeService(kernel);
      teamMode.raiseRigor("lead-621", "strict");

      // Non-blocking call returns immediately without waiting for user click
      const res = await teamMode.requestRigorLower({
        sessionId: "lead-621",
        to: "standard",
        reason: "docs tweak verified locally",
        wait: false,
      });
      expect(res.ok).toBe(true);
      expect(res.approved).toBe(false);
      expect("pending" in res && res.pending).toBe(true);
      expect("status" in res && res.status).toBe("pending_approval");
      expect(approvalRequests).toHaveLength(1);
      expect(approvalRequests[0]!.detail).toMatchObject({
        kind: "rigor-lower",
        userOnly: true,
        to: "standard",
        headSha,
      });

      // Override is not applied before user approves
      expect(teamMode.getRigorStatus({ sessionId: "lead-621" }).override).toBeUndefined();

      // Simulate user clicking approve asynchronously
      resolveApproval({ kind: "allow" });
      await new Promise((r) => setTimeout(r, 20));

      const override = teamMode.getRigorStatus({ sessionId: "lead-621" }).override;
      expect(override?.to).toBe("standard");
      expect(override?.headSha).toBe(headSha);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
