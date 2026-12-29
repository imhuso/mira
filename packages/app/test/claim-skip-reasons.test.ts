import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AutomationRecord,
  AutomationRunRecord,
  AutomationStore,
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
} from "@mira/store-api";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
} from "@mira/ui-api";
import { AutomationService } from "../src/automation-service.ts";
import { AutopilotService } from "../src/autopilot/autopilot-service.ts";
import type { SessionService } from "../src/session-service.ts";

function createMemoryAutomationStore(): AutomationStore {
  const automations = new Map<string, AutomationRecord>();
  const runs = new Map<string, AutomationRunRecord[]>();
  const seen = new Set<string>();
  return {
    list: async () => [...automations.values()],
    get: async (id: string) => automations.get(id),
    upsert: async (rec: AutomationRecord) => {
      automations.set(rec.id, rec);
    },
    delete: async (id: string) => {
      automations.delete(id);
      runs.delete(id);
      return true;
    },
    listRuns: async (automationId: string) => runs.get(automationId) ?? [],
    getRun: async (runId: string) => {
      for (const list of runs.values()) {
        const hit = list.find((r) => r.id === runId);
        if (hit) return hit;
      }
      return undefined;
    },
    upsertRun: async (rec: AutomationRunRecord) => {
      const list = runs.get(rec.automationId) ?? [];
      const idx = list.findIndex((r) => r.id === rec.id);
      if (idx >= 0) list[idx] = rec;
      else list.unshift(rec);
      runs.set(rec.automationId, list);
    },
    deleteRuns: async (automationId: string) => {
      runs.delete(automationId);
      return 0;
    },
    pruneRuns: async () => 0,
    isSeen: async (automationId: string, key: string) => seen.has(`${automationId}:${key}`),
    markSeen: async (automationId: string, key: string) => {
      seen.add(`${automationId}:${key}`);
    },
    resetSeen: async () => 0,
    listSeen: async () => [],
    countRunsToday: async () => 0,
    getDailyTokenUsage: async () => ({
      tokens: 0,
      breakdown: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
    addDailyTokenUsage: async () => ({
      tokens: 0,
      breakdown: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
  } as unknown as AutomationStore;
}

function createMemoryAutopilotStore(): AutopilotStore {
  const runs = new Map<string, AutopilotRunRecord>();
  const items = new Map<string, AutopilotItemRecord>();
  const events: AutopilotEventRecord[] = [];
  let seq = 0;
  return {
    saveRun: async (record: AutopilotRunRecord) => {
      runs.set(record.cwd, record);
    },
    getRun: async (cwd: string) => runs.get(cwd),
    listRuns: async () => [...runs.values()],
    saveItem: async (record: AutopilotItemRecord) => {
      items.set(`${record.cwd}|${record.batch}|${record.issueId}`, record);
    },
    deleteItem: async (cwd: string, batch: number, issueId: string) => {
      return items.delete(`${cwd}|${batch}|${issueId}`) ? 1 : 0;
    },
    listItems: async (cwd: string, batch?: number) =>
      [...items.values()].filter(
        (item) => item.cwd === cwd && (batch === undefined || item.batch === batch),
      ),
    deleteItems: async (cwd: string) => {
      let count = 0;
      for (const key of [...items.keys()]) {
        if (key.startsWith(`${cwd}|`)) {
          items.delete(key);
          count += 1;
        }
      }
      return count;
    },
    appendEvent: async (input) => {
      seq += 1;
      const rec: AutopilotEventRecord = {
        seq,
        cwd: input.cwd,
        kind: input.kind,
        actionable: input.actionable,
        batch: input.batch,
        ...(input.issueId ? { issueId: input.issueId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.payload ? { payload: input.payload } : {}),
        createdAt: input.createdAt ?? Date.now(),
      };
      events.push(rec);
      return rec;
    },
    listEvents: async (cwd: string) => events.filter((e) => e.cwd === cwd),
    latestEventSeq: async () => seq,
  };
}

describe("AutomationService & AutopilotService skip reasons and blockers", () => {
  it("records blocked_by_dependencies (with blockers), claim_expired, and claim_bind_failed as skipped runs instead of errors", async () => {
    const kernel = createKernel();
    const automationStore = createMemoryAutomationStore();
    const store = { automations: automationStore } as unknown as Store;
    kernel.services.register("store", store);

    const responses = [
      {
        ok: false,
        skipped: true,
        skipReason: "blocked_by_dependencies",
        blockers: [{ id: "12", title: "Prerequisite" }],
        message: "需求 #20 还有未完成的依赖：#12 Prerequisite",
      },
      {
        ok: false,
        skipped: true,
        skipReason: "claim_expired",
        message: "认领已过期，需要手动接管（持有者：alice）",
      },
      {
        ok: false,
        skipped: true,
        skipReason: "claim_bind_failed",
        message: "认领锁绑定会话失败",
      },
      {
        ok: false,
        skipped: true,
        skipReason: "blocking_label",
        message: "带有暂缓处理的标签",
      },
    ];
    let idx = 0;

    const service = new AutomationService(
      kernel,
      {
        createSession: async () => {
          throw new Error("should not create session");
        },
        getSession: () => undefined,
        listSessions: () => [],
        prompt: async () => {},
        abort: async () => {},
        updateSession: async () => ({}) as never,
        archiveSession: async () => ({}) as never,
      } as unknown as SessionService,
      {
        dispatchCommand: async () => responses[idx++]!,
      },
    );

    const auto = await service.create({
      name: "Auto Start",
      scope: { kind: "project", projectId: "p1", cwd: "/tmp/proj" },
      enabled: true,
      trigger: { kind: "manual" },
      action: { kind: "command", command: "issue.start", args: { ids: ["github:20"] } },
      policy: { maxConsecutiveFailures: 3 },
    });

    const r1 = await service.runNow(auto.id);
    expect(r1.status).toBe("skipped");
    expect(r1.skipReason).toBe("blocked_by_dependencies");
    expect(r1.items[0]?.blockers).toEqual([{ id: "12", title: "Prerequisite" }]);

    const r2 = await service.runNow(auto.id);
    expect(r2.status).toBe("skipped");
    expect(r2.skipReason).toBe("claim_expired");

    const r3 = await service.runNow(auto.id);
    expect(r3.status).toBe("skipped");
    expect(r3.skipReason).toBe("claim_bind_failed");

    const r4 = await service.runNow(auto.id);
    expect(r4.status).toBe("skipped");
    expect(r4.skipReason).toBe("blocking_label");

    const updated = await service.get(auto.id);
    expect(updated?.state.consecutiveFailures).toBe(0);
    service.dispose();
  });

  it("Autopilot repicks claim_expired after lock clears without tight retry loops, and preserves structured blockers", async () => {
    const cwd = "/tmp/mira-ap-1127-test";
    const apStore = createMemoryAutopilotStore();
    const kernel = createKernel();
    kernel.services.register("store", {
      autopilot: apStore,
    } as unknown as Store);

    let pollCount = 0;
    let issue1Eligible = true;
    let issue1SkipExpired = true;
    const dispatchLog: string[] = [];

    const issueSource: AutomationSourceContribution = {
      id: "issue",
      title: "Issues",
      description: "Test issues",
      scope: "project",
      configSchema: {} as never,
      poll: async () => {
        pollCount += 1;
        return {
          items: [
            ...(issue1Eligible
              ? [
                  {
                    key: "github:1",
                    title: "#1 Expired lock issue",
                    data: { issueId: "github:1", title: "Expired lock issue" },
                  },
                ]
              : []),
            {
              key: "github:2",
              title: "#2 Blocked issue",
              data: { issueId: "github:2", title: "Blocked issue" },
            },
          ],
        };
      },
    };
    kernel.contributions.add(AUTOMATION_SOURCE_CONTRIBUTION_POINT, issueSource, "issue-board");
    kernel.contributions.add(
      COMMAND_CONTRIBUTION_POINT,
      { id: "issue.start", domain: "issue", action: "start", description: "start", handler: async () => ({}) },
      "issue-board",
    );

    const ap = new AutopilotService(kernel, {
      sessions: {
        getSession: () => undefined,
        listSessions: () => [],
        updateSession: async () => ({}) as never,
        archiveSession: async () => ({}) as never,
        prompt: async () => {},
      },
      unattended: {
        enableForSession: async () => {},
        disableForSession: async () => {},
        isSessionEnabled: () => false,
      } as never,
      automations: {
        list: () => [],
        disable: async () => ({}) as never,
        enable: async () => ({}) as never,
      } as never,
      getLanguage: () => "zh-CN",
      dispatchCommand: async (_cmd, args) => {
        const id = (args?.ids as string[])?.[0] ?? "";
        dispatchLog.push(id);
        if (id === "github:1" && issue1SkipExpired) {
          issue1Eligible = false;
          return {
            ok: false,
            skipped: true,
            skipReason: "claim_expired",
            message: "认领已过期，需要手动接管（持有者：alice）",
          };
        }
        if (id === "github:1" && !issue1SkipExpired) {
          return { ok: true, sessionId: "sess-1", sessionIds: ["sess-1"] };
        }
        return {
          ok: false,
          skipped: true,
          skipReason: "blocked_by_dependencies",
          blockers: [{ id: "9", title: "Base schema" }],
          message: "依赖未完成：#9 Base schema",
        };
      },
    });

    const status = await ap.start({ cwd, batchSize: 2, mode: "rolling" });
    // Each issue dispatched at most once in the pass (no tight retry loop)
    expect(dispatchLog).toEqual(["github:1", "github:2"]);
    const item2 = status.items.find((i) => i.issueId === "github:2");
    expect(item2?.skipReason).toBe("blocked_by_dependencies");
    expect(item2?.blockers).toEqual([{ id: "9", title: "Base schema" }]);

    // Persisted record retains structured blockers
    const persisted = await apStore.listItems(cwd);
    const persisted2 = persisted.find((i) => i.issueId === "github:2");
    expect(persisted2?.blockers).toEqual([{ id: "9", title: "Base schema" }]);

    // Once expired lock clears, github:1 is repickable in subsequent plan/poll
    issue1Eligible = true;
    issue1SkipExpired = false;
    const plan = await ap.plan({ cwd });
    expect(plan.candidates.map((c) => c.issueId)).toContain("github:1");
    expect(pollCount).toBeGreaterThanOrEqual(2);

    ap.dispose();
  });

  it("Autopilot keeps blocking_label repickable once the hold label is removed", async () => {
    const cwd = "/tmp/mira-ap-1127-hold-label";
    const apStore = createMemoryAutopilotStore();
    const kernel = createKernel();
    kernel.services.register("store", {
      autopilot: apStore,
    } as unknown as Store);

    let eligible = true;
    const issueSource: AutomationSourceContribution = {
      id: "issue",
      title: "Issues",
      description: "Test issues",
      scope: "project",
      configSchema: {} as never,
      poll: async () => ({
        items: eligible
          ? [
              {
                key: "github:3",
                title: "#3 Hold label issue",
                data: { issueId: "github:3", title: "Hold label issue" },
              },
            ]
          : [],
      }),
    };
    kernel.contributions.add(AUTOMATION_SOURCE_CONTRIBUTION_POINT, issueSource, "issue-board");
    kernel.contributions.add(
      COMMAND_CONTRIBUTION_POINT,
      { id: "issue.start", domain: "issue", action: "start", description: "start", handler: async () => ({}) },
      "issue-board",
    );

    const ap = new AutopilotService(kernel, {
      sessions: {
        getSession: () => undefined,
        listSessions: () => [],
        updateSession: async () => ({}) as never,
        archiveSession: async () => ({}) as never,
        prompt: async () => {},
      },
      unattended: {
        enableForSession: async () => {},
        disableForSession: async () => {},
        isSessionEnabled: () => false,
      } as never,
      automations: {
        list: () => [],
        disable: async () => ({}) as never,
        enable: async () => ({}) as never,
      } as never,
      getLanguage: () => "zh-CN",
      dispatchCommand: async () => {
        eligible = false;
        return {
          ok: false,
          skipped: true,
          skipReason: "blocking_label",
          message: "带有暂缓处理的标签",
        };
      },
    });

    const status = await ap.start({ cwd, batchSize: 1, mode: "rolling" });
    expect(status.items.find((i) => i.issueId === "github:3")?.skipReason).toBe("blocking_label");

    // Once hold label is removed and board offers github:3 again, autopilot can repick it
    eligible = true;
    const plan = await ap.plan({ cwd });
    expect(plan.candidates.map((c) => c.issueId)).toContain("github:3");
    ap.dispose();
  });
});
