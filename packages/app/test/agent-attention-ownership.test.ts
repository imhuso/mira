import { createKernel } from "@mira/kernel";
import type { AgentRecord } from "@mira/store-api";
import {
  classifyAgentsAttention,
  isUserAttention,
  type AttentionChangedPayload,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  ATTENTION_CHANGED_TOPIC,
  AttentionService,
  type AgentService,
  type SessionSummary,
} from "../src/index.ts";
import type { AutomationService } from "../src/automation-service.ts";
import type { SessionService } from "../src/session-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";

function makeAgentRecord(
  overrides: Partial<AgentRecord> & Pick<AgentRecord, "id" | "name" | "parentSessionId" | "status">,
): AgentRecord {
  return {
    role: "coder",
    assignment: "implement slice",
    requestCount: 5,
    tokens: 500,
    cost: 0.01,
    linesAdded: 10,
    linesRemoved: 2,
    continuationCount: 0,
    startedAt: 1_000,
    lastActivityAt: 2_000,
    depth: 1,
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<SessionSummary> & Pick<SessionSummary, "id" | "status">,
): SessionSummary {
  return {
    runtimeId: "fake",
    cwd: "/repo/a",
    title: "Lead session",
    createdAt: 1_000,
    permissionMode: "default",
    permissionSource: "settings",
    ...overrides,
  };
}

describe("Core AttentionService shared ownership rules", () => {
  it("emits 0 agent-attention items for the 6-row dataset while lead is working, then surfaces unmerged & hardCap when lead stops and removes them when lead resumes", async () => {
    const kernel = createKernel();
    let leadSession = makeSession({
      id: "lead-1",
      status: "running",
      activity: { state: "thinking", since: 1_000, lastEventAt: 4_000 },
    });

    const records: AgentRecord[] = [
      makeAgentRecord({
        id: "p1",
        name: "coder-1",
        parentSessionId: "lead-1",
        status: "idle",
        isolation: { status: "patch_ready" },
      }),
      makeAgentRecord({
        id: "p2",
        name: "coder-2",
        parentSessionId: "lead-1",
        status: "idle",
        isolation: { status: "patch_ready" },
      }),
      makeAgentRecord({
        id: "p3",
        name: "coder-3",
        parentSessionId: "lead-1",
        status: "idle",
        isolation: { status: "patch_ready" },
      }),
      makeAgentRecord({
        id: "p4",
        name: "coder-4",
        parentSessionId: "lead-1",
        status: "idle",
        isolation: { status: "patch_ready" },
      }),
      makeAgentRecord({
        id: "hc1",
        name: "coder-cap",
        parentSessionId: "lead-1",
        status: "running",
      }),
      makeAgentRecord({
        id: "rev1",
        name: "reviewer-ro",
        role: "reviewer",
        parentSessionId: "lead-1",
        status: "failed",
        failureReason: "permission",
        takenOverBy: "coder-5",
        error: "EACCES raw internal error",
        endedAt: 3_000,
      }),
    ];

    kernel.services.register(
      "teamWatch",
      {
        listAlerts: () => [{ agentId: "hc1", rule: "hardCap" }],
      },
      "core",
    );

    const svc = new AttentionService({
      kernel,
      sessions: {
        listSessions: () => [leadSession],
        getAttentionSessionMeta: (id: string) => (id === "lead-1" ? leadSession : undefined),
        listAttentionSessionCandidates: () => [],
        getSessionVisibilityFast: () => ({ hidden: false }),
        listPendingApprovals: () => [],
      } as unknown as SessionService,
      agents: {
        listAgents: () => records,
        listAttentionCandidates: () => records,
      } as unknown as AgentService,
      automations: {
        list: () => [],
        listRuns: async () => [],
      } as unknown as AutomationService,
      unattended: {
        listBlockers: async () => [],
      } as unknown as UnattendedService,
    });

    const events: AttentionChangedPayload[] = [];
    const off = kernel.events.on<AttentionChangedPayload>(
      ATTENTION_CHANGED_TOPIC,
      (ev) => events.push(ev),
    );

    try {
      // 1. Lead working -> 0 user items
      await svc.refreshAndEmit();
      expect(await svc.list({ kind: "agent-attention" })).toHaveLength(0);

      // 2. Lead stops -> 4 unmerged + 1 hard_cap appear via incremental event (rev1 stays excluded)
      events.length = 0;
      leadSession = makeSession({
        id: "lead-1",
        status: "idle",
        activity: { state: "idle", since: 5_000, lastEventAt: 5_000 },
      });
      kernel.events.emit("session.updated", leadSession);
      await new Promise((r) => setTimeout(r, 80));

      const afterStop = await svc.list({ kind: "agent-attention" });
      expect(afterStop.map((i) => i.sourceId).sort()).toEqual([
        "hc1",
        "p1",
        "p2",
        "p3",
        "p4",
      ]);
      expect(events.some((e) => e.added.length === 5)).toBe(true);
      const p1Item = afterStop.find((i) => i.sourceId === "p1")!;
      expect(p1Item.summary).not.toContain("EACCES");
      expect(p1Item.actions[0]?.command).toBe("agents.isolation");

      // 3. Lead resumes -> items disappear via incremental event
      events.length = 0;
      leadSession = makeSession({
        id: "lead-1",
        status: "running",
        activity: { state: "thinking", since: 6_000, lastEventAt: 6_000 },
      });
      kernel.events.emit("session.updated", leadSession);
      await new Promise((r) => setTimeout(r, 80));

      expect(await svc.list({ kind: "agent-attention" })).toHaveLength(0);
      expect(events.some((e) => e.removedIds.length === 5)).toBe(true);
    } finally {
      off();
      svc.dispose();
    }
  });

  it("matches classifyAgentsAttention (desktop counter rule) on the same multi-session fixture", async () => {
    const sWorking = makeSession({
      id: "s-working",
      status: "running",
      activity: { state: "thinking", since: 1_000, lastEventAt: 5_000 },
    });
    const sStopped = makeSession({
      id: "s-stopped",
      status: "idle",
      activity: { state: "idle", since: 4_000, lastEventAt: 4_000 },
      lastActiveAt: 1_500,
    });
    const sCleanAfterFail = makeSession({
      id: "s-clean",
      status: "idle",
      activity: { state: "idle", since: 6_000, lastEventAt: 6_000 },
      outcome: { state: "done", summary: "ok", source: "reported", updatedAt: 6_000 },
      lastActiveAt: 6_000,
    });
    const sessionsById = {
      "s-working": sWorking,
      "s-stopped": sStopped,
      "s-clean": sCleanAfterFail,
    };

    const records: AgentRecord[] = [
      makeAgentRecord({
        id: "w-patch",
        name: "w-patch",
        parentSessionId: "s-working",
        status: "idle",
        isolation: { status: "patch_ready" },
      }),
      makeAgentRecord({
        id: "st-patch",
        name: "st-patch",
        parentSessionId: "s-stopped",
        status: "idle",
        isolation: { status: "patch_ready" },
      }),
      makeAgentRecord({
        id: "st-cap",
        name: "st-cap",
        role: "reviewer",
        parentSessionId: "s-stopped",
        status: "failed",
        failureReason: "permission",
        endedAt: 3_000,
      }),
      makeAgentRecord({
        id: "st-stall",
        name: "st-stall",
        parentSessionId: "s-stopped",
        status: "running",
        stalled: true,
      }),
      makeAgentRecord({
        id: "cl-fail",
        name: "cl-fail",
        parentSessionId: "s-clean",
        status: "failed",
        endedAt: 2_000,
      }),
    ];

    const sharedMap = classifyAgentsAttention(records, { sessionsById });
    const sharedUserIds = [...sharedMap.entries()]
      .filter(([, att]) => isUserAttention(att))
      .map(([id]) => id)
      .sort();

    const kernel = createKernel();
    const svc = new AttentionService({
      kernel,
      sessions: {
        listSessions: () => [sWorking, sStopped, sCleanAfterFail],
        getAttentionSessionMeta: (id: string) =>
          sessionsById[id as keyof typeof sessionsById],
        listAttentionSessionCandidates: () => [],
        getSessionVisibilityFast: () => ({ hidden: false }),
        listPendingApprovals: () => [],
      } as unknown as SessionService,
      agents: {
        listAgents: () => records,
        listAttentionCandidates: () => records,
      } as unknown as AgentService,
      automations: {
        list: () => [],
        listRuns: async () => [],
      } as unknown as AutomationService,
      unattended: {
        listBlockers: async () => [],
      } as unknown as UnattendedService,
    });

    try {
      const coreItems = await svc.list({ kind: "agent-attention" });
      const coreUserIds = coreItems.map((i) => i.sourceId).sort();
      expect(coreUserIds).toEqual(["st-cap", "st-patch", "st-stall"]);
      expect(coreUserIds).toEqual(sharedUserIds);
    } finally {
      svc.dispose();
    }
  });

  it("uses agents.tellLead as primary action for failed_capability (no plain redispatch), does not duplicate approvals, and renders plain localized summaries", async () => {
    const kernel = createKernel();
    const leadSession = makeSession({
      id: "lead-1",
      status: "idle",
      activity: { state: "idle", since: 5_000, lastEventAt: 5_000 },
      lastActiveAt: 1_500,
    });
    const records: AgentRecord[] = [
      makeAgentRecord({
        id: "cap-fail",
        name: "reviewer-ro",
        role: "reviewer",
        parentSessionId: "lead-1",
        status: "failed",
        failureReason: "permission",
        error: "RAW_STACK_TRACE: read-only role cannot invoke edit tool",
        endedAt: 4_000,
      }),
      makeAgentRecord({
        id: "pending-appr",
        name: "coder-appr",
        role: "coder",
        parentSessionId: "lead-1",
        status: "waiting_approval",
      }),
      makeAgentRecord({
        id: "conflict-ag",
        name: "coder-conflict",
        role: "coder",
        parentSessionId: "lead-1",
        status: "idle",
        isolation: { status: "conflict" },
      }),
    ];

    const makeService = (lang: "zh-CN" | "en") => {
      const k = createKernel();
      k.services.register(
        "mira.config.store",
        { read: () => ({ language: lang }) },
        "core",
      );
      return new AttentionService({
        kernel: k,
        sessions: {
          listSessions: () => [leadSession],
          getAttentionSessionMeta: (id: string) =>
            id === "lead-1" ? leadSession : undefined,
          listAttentionSessionCandidates: () => [],
          getSessionVisibilityFast: () => ({ hidden: false }),
          listPendingApprovals: () => [
            {
              id: "req-1",
              sessionId: "lead-1",
              action: "bash",
              detail: { command: "git status" },
              createdAt: 4_500,
            },
          ],
        } as unknown as SessionService,
        agents: {
          listAgents: () => records,
          listAttentionCandidates: () => records,
        } as unknown as AgentService,
        automations: {
          list: () => [],
          listRuns: async () => [],
        } as unknown as AutomationService,
        unattended: {
          listBlockers: async () => [],
        } as unknown as UnattendedService,
      });
    };

    const zhSvc = makeService("zh-CN");
    const enSvc = makeService("en");
    try {
      const zhAll = await zhSvc.list();
      const zhAgentItems = zhAll.filter((i) => i.kind === "agent-attention");
      // Approval is emitted only once under kind="approval", never duplicated in agent-attention
      expect(zhAll.filter((i) => i.kind === "approval")).toHaveLength(1);
      expect(zhAgentItems.map((i) => i.sourceId).sort()).toEqual([
        "cap-fail",
        "conflict-ag",
      ]);

      const capZh = zhAgentItems.find((i) => i.sourceId === "cap-fail")!;
      expect(capZh.summary).not.toContain("RAW_STACK_TRACE");
      expect(capZh.summary).toContain("权限或工具不足");
      expect(capZh.actions.find((a) => a.primary)?.command).toBe("agents.tellLead");
      expect(capZh.actions.some((a) => a.command === "agents.redispatch")).toBe(false);

      const enAgentItems = await enSvc.list({ kind: "agent-attention" });
      const capEn = enAgentItems.find((i) => i.sourceId === "cap-fail")!;
      expect(capEn.summary).not.toContain("RAW_STACK_TRACE");
      expect(capEn.summary.toLowerCase()).toContain("permissions or tools");
      expect(capEn.actions.find((a) => a.primary)?.command).toBe("agents.tellLead");
      expect(capEn.actions.some((a) => a.command === "agents.redispatch")).toBe(false);
    } finally {
      zhSvc.dispose();
      enSvc.dispose();
      void kernel;
    }
  });
});
