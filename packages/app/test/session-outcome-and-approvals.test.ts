import { describe, expect, it, vi } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type { SessionDeliveryStatus, SessionOutcome } from "@mira/ui-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  RoleRegistry,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SessionService,
  type SessionOutcomeChangedPayload,
} from "../src/index.ts";

function setup() {
  const kernel = createKernel();
  const decisions: Decision[] = [];
  const waiting = new Map<ApprovalRequestId, () => void>();
  const hooks: { onPrompt?: (input: UserInput) => void } = {};
  let seq = 0;
  const runtime: AgentRuntime = {
    id: "fake",
    supportedApis: () => [],
    capabilities: () => ({
      subagents: true,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      const sessionId = `rt_${++seq}`;
      return {
        ref: { runtimeId: "fake", sessionId, cwd: opts.cwd },
        async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
          hooks.onPrompt?.(input);
          if (input.text.includes("NEEDS_APPROVAL")) {
            const id = `apr_${sessionId}`;
            const answered = new Promise<void>((resolve) => waiting.set(id, resolve));
            yield {
              type: "approval.request",
              id,
              action: "bash",
              detail: { command: "rm -rf /opt/demo" },
            };
            await answered;
          }
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async setPermissionMode() {},
        async respond(req: ApprovalRequestId, decision: Decision) {
          decisions.push(decision);
          waiting.get(req)?.();
        },
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
  };
  kernel.services.register("runtime", runtime);
  const sessions = new SessionService(kernel);
  return { kernel, sessions, decisions, hooks };
}

const reported: SessionOutcome = {
  state: "done",
  summary: "PR merged",
  userTodo: ["release the service"],
  source: "reported",
  updatedAt: 1,
};

describe("reported outcome across background notice turns", () => {
  it("keeps the reported outcome through consecutive notices and marks it as restored", async () => {
    const { kernel, sessions } = setup();
    const s = await sessions.createSession({ cwd: "/tmp" });
    sessions.setSessionOutcome(s.id, reported);
    const events: SessionOutcomeChangedPayload[] = [];
    kernel.events.on(SESSION_OUTCOME_CHANGED_TOPIC, (p) => {
      events.push(p as SessionOutcomeChangedPayload);
    });

    await sessions.prompt(s.id, { text: "notice 1" }, { source: "inbox" });
    await sessions.prompt(s.id, { text: "notice 2" }, { source: "inbox" });

    expect(sessions.getSession(s.id)?.outcome).toEqual(reported);
    const announced = events.filter((e) => e.outcome);
    expect(announced).toHaveLength(2);
    expect(announced.every((e) => e.restored)).toBe(true);
  });

  it("lets a new report win and drops the old outcome on a user turn", async () => {
    const { sessions, hooks } = setup();
    const s = await sessions.createSession({ cwd: "/tmp" });
    sessions.setSessionOutcome(s.id, reported);
    const blocked: SessionOutcome = {
      state: "blocked",
      summary: "deploy failed",
      source: "reported",
      updatedAt: 2,
    };
    hooks.onPrompt = () => sessions.setSessionOutcome(s.id, blocked);
    await sessions.prompt(s.id, { text: "notice" }, { source: "inbox" });
    expect(sessions.getSession(s.id)?.outcome).toEqual(blocked);

    hooks.onPrompt = undefined;
    sessions.setSessionOutcome(s.id, reported);
    await sessions.prompt(s.id, { text: "do more" });
    expect(sessions.getSession(s.id)?.outcome).toBeUndefined();
  });

  it("does not restore when the notice turn starts new background work, and still falls back without a report", async () => {
    const { kernel, sessions, hooks } = setup();
    let running = 0;
    kernel.services.register("bashJobs", {
      listJobs: () => Array.from({ length: running }, () => ({ status: "running" })),
    });
    const s = await sessions.createSession({ cwd: "/tmp" });
    sessions.setSessionOutcome(s.id, reported);
    hooks.onPrompt = () => {
      running = 1;
    };
    await sessions.prompt(s.id, { text: "notice" }, { source: "inbox" });
    expect(sessions.getSession(s.id)?.outcome).toMatchObject({
      state: "background",
      source: "fallback",
    });

    const fresh = await sessions.createSession({ cwd: "/tmp" });
    await sessions.prompt(fresh.id, { text: "notice" }, { source: "inbox" });
    expect(sessions.getSession(fresh.id)?.outcome).toMatchObject({
      state: "background",
      source: "fallback",
    });
  });
});

describe("teammate approvals seen from the lead session", () => {
  async function spawnWaitingTeammate() {
    const h = setup();
    const agents = new AgentService(h.kernel, h.sessions, new RoleRegistry(h.kernel), undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG, yieldReminderMax: 0 }),
    });
    h.kernel.services.register("agents", agents);
    const lead = await h.sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: lead.id,
      tasks: [{ agent: "scout", name: "worker", task: "NEEDS_APPROVAL" }],
    });
    await vi.waitFor(() =>
      expect(h.sessions.getSession(lead.id)?.activity?.state).toBe("waiting_approval"),
    );
    return { ...h, agents, lead, agent: spawned[0]! };
  }

  it("shows waiting_approval with the teammate's request, then leaves it once answered", async () => {
    const h = await spawnWaitingTeammate();
    try {
      const pending = h.sessions.listPendingApprovals(h.lead.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.sessionId).toBe(h.agent.childSessionId);
      expect(h.sessions.listPendingApprovals()).toHaveLength(1);
      expect(h.sessions.getSession(h.lead.id)?.waitingAgentNames).toEqual(["worker"]);

      await h.sessions.respond(h.lead.id, pending[0]!.id, { kind: "allow" });
      await vi.waitFor(() =>
        expect(h.sessions.getSession(h.lead.id)?.activity?.state).toBe("idle"),
      );
    } finally {
      h.agents.dispose();
    }
  });

  it("denies leftover approvals only once the lead is done and its PR is merged", async () => {
    const h = await spawnWaitingTeammate();
    try {
      // Private members: delivery facts are injected without a real git checkout and PR host.
      const internals = h.sessions as unknown as {
        storeSessionDelivery(managed: unknown, delivery: SessionDeliveryStatus): void;
        readonly sessions: ReadonlyMap<string, unknown>;
      };
      const store = (state: "open" | "merged") =>
        internals.storeSessionDelivery(internals.sessions.get(h.lead.id), {
          sessionId: h.lead.id,
          target: "worktree",
          state: state === "merged" ? "delivered" : "pr_open",
          archivable: state === "merged",
          shared: false,
          pr: { number: 7, state },
          checkedAt: Date.now(),
        });

      store("merged");
      h.sessions.setSessionOutcome(h.lead.id, reported);
      store("open");
      expect(h.sessions.listPendingApprovals(h.lead.id)).toHaveLength(1);

      store("merged");
      await vi.waitFor(() =>
        expect(h.sessions.getSession(h.lead.id)?.activity?.state).toBe("idle"),
      );
      expect(h.decisions).toEqual([expect.objectContaining({ kind: "deny" })]);
      expect(h.sessions.listPendingApprovals()).toHaveLength(0);
    } finally {
      h.agents.dispose();
    }
  });
});
