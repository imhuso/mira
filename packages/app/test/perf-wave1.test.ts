import { createKernel } from "@mira/kernel";
import type { AgentRecord, AutomationRecord, AutomationRunRecord } from "@mira/store-api";
import { describe, expect, it, vi } from "vitest";
import { AttentionService } from "../src/attention/attention-service.ts";
import { TeamModeService } from "../src/team-mode-service.ts";
import type { AgentService } from "../src/agent-service.ts";
import type { AutomationService } from "../src/automation-service.ts";
import type { SessionService } from "../src/session-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";

describe("Wave 1 streaming event-loop hotpath guards", () => {
  it("AttentionService ignores streaming deltas/tool chunks on session.event and refreshes on approval.request", async () => {
    const kernel = createKernel();
    const listSessionsSpy = vi.fn(() => []);
    const listApprovalsSpy = vi.fn(() => []);
    const listRunsSpy = vi.fn(async (): Promise<readonly AutomationRunRecord[]> => [
      {
        id: "run_1",
        automationId: "auto_1",
        trigger: "schedule",
        status: "error",
        error: "boom",
        startedAt: 1000,
        finishedAt: 1100,
        sessionIds: [],
        items: [],
      },
    ]);

    const failedAuto: AutomationRecord = {
      id: "auto_1",
      name: "Daily Sync",
      scope: { kind: "global" },
      enabled: true,
      trigger: { kind: "interval", everySeconds: 60 },
      action: { kind: "prompt", prompt: "sync", session: "new" },
      policy: {
        overlap: "skip",
        catchUp: "skip",
        jitterSeconds: 0,
        maxItemsPerRun: 5,
        maxActiveSessions: 1,
        runTimeoutMinutes: 10,
        maxConsecutiveFailures: 3,
        notify: { on: [] },
      },
      state: {
        consecutiveFailures: 2,
        lastRunId: "run_1",
        baselineDone: true,
      },
      createdAt: 500,
      updatedAt: 1100,
    };

    const svc = new AttentionService({
      kernel,
      sessions: {
        listSessions: listSessionsSpy,
        listPendingApprovals: listApprovalsSpy,
        listPendingAsks: () => [],
      } as unknown as SessionService,
      agents: {
        listAgents: () => [],
      } as unknown as AgentService,
      automations: {
        list: () => [failedAuto],
        listRuns: listRunsSpy,
      } as unknown as AutomationService,
      unattended: {
        listBlockers: async () => [],
      } as unknown as UnattendedService,
    });

    try {
      await svc.refreshAndEmit();
      expect(listSessionsSpy).toHaveBeenCalledTimes(1);
      expect(listRunsSpy).toHaveBeenCalledTimes(1);

      // Emit high-frequency streaming events: none should schedule a refresh
      for (const ev of [
        { type: "text.delta", text: "hello" },
        { type: "thinking.delta", text: "hmm" },
        { type: "tool.start", id: "t1", name: "read" },
        { type: "tool.update", id: "t1", output: "chunk" },
        { type: "tool.end", id: "t1", output: "done" },
        { type: "usage", tokens: { input: 10, output: 5 } },
      ]) {
        kernel.events.emit("session.event", { sessionId: "s1", event: ev });
      }
      await new Promise((r) => setTimeout(r, 90));
      expect(listSessionsSpy).toHaveBeenCalledTimes(1);

      // Emit approval.request: must schedule refresh (while keeping unchanged automation_runs cached)
      kernel.events.emit("session.event", {
        sessionId: "s1",
        event: { type: "approval.request", id: "ap1", action: "bash" },
      });
      await vi.waitFor(() => {
        expect(listSessionsSpy).toHaveBeenCalledTimes(2);
      });
      expect(listRunsSpy).toHaveBeenCalledTimes(1);

      // Automation state change invalidates automation_runs cache and re-queries on refresh
      kernel.events.emit("automation.run.finished", { automationId: "auto_1" });
      await vi.waitFor(() => {
        expect(listRunsSpy).toHaveBeenCalledTimes(2);
      });
    } finally {
      svc.dispose();
    }
  });

  it("TeamModeService skips evaluateAutoMode on unchanged subagent heartbeat agent.updated events", async () => {
    const kernel = createKernel();
    const svc = new TeamModeService(kernel);
    const spy = vi.spyOn(svc, "evaluateAutoMode").mockImplementation(
      async () => ({}) as Awaited<ReturnType<TeamModeService["evaluateAutoMode"]>>,
    );

    try {
      const baseAgent: AgentRecord = {
        id: "ag_1",
        name: "研究员",
        parentSessionId: "sess_root",
        childSessionId: "sess_child",
        role: "scout",
        status: "running",
        assignment: "Inspect auth module",
        requestCount: 1,
        tokens: 100,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: 1000,
        lastActivityAt: 1000,
        depth: 1,
      };

      kernel.events.emit("agent.updated", baseAgent);
      expect(spy).toHaveBeenCalledTimes(1);

      // 5s streaming heartbeats only bump lastActivityAt / tokens / lastActivity
      kernel.events.emit("agent.updated", {
        ...baseAgent,
        tokens: 250,
        lastActivityAt: 6000,
        lastActivity: "▸ Thinking",
      });
      kernel.events.emit("agent.updated", {
        ...baseAgent,
        tokens: 500,
        lastActivityAt: 11000,
      });
      expect(spy).toHaveBeenCalledTimes(1);

      // Status transition to idle triggers evaluation
      kernel.events.emit("agent.updated", {
        ...baseAgent,
        status: "idle",
        endedAt: 12000,
        lastActivityAt: 12000,
      });
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      svc.dispose();
    }
  });
});
