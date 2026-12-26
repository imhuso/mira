import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type {
  AutomationRecord,
  AutomationRunRecord,
  UnattendedLedgerEntry,
} from "@mira/store-api";
import type { AttentionItem } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  type AgentService,
  AttentionService,
  CoreRpcRouter,
  MiraConfigStore,
  SESSION_UPDATED_TOPIC,
  type SessionSummary,
  UNATTENDED_LEDGER_UPDATED_TOPIC,
} from "../src/index.ts";
import type { AutomationService } from "../src/automation-service.ts";
import type { SessionService } from "../src/session-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";
function createFakeRuntime(): AgentRuntime {
  let seq = 0;
  return {
    id: "fake",
    supportedApis: () => [],
    capabilities: () => ({
      subagents: false,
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
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      const sid = `rt_${++seq}`;
      return {
        ref: { runtimeId: "fake", sessionId: sid },
        async *prompt() {
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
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
}

function createHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-"));
  const kernel = createKernel();
  kernel.services.register(
    "config.mira",
    new MiraConfigStore(path.join(dir, "config.yml")),
    "core",
  );
  kernel.services.register("runtime", createFakeRuntime(), "core");
  const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
    headless: true,
  });
  return {
    dir,
    kernel,
    router,
    cleanup() {
      router.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function waitForLedgerResolved(kernel: Kernel, expectedCount: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let count = 0;
    const unsub = kernel.events.on<{ action?: string }>(
      UNATTENDED_LEDGER_UPDATED_TOPIC,
      (ev) => {
        if (ev?.action === "resolved") {
          count += 1;
          if (count >= expectedCount) {
            unsub();
            resolve();
          }
        }
      },
    );
  });
}

describe("unified attention count & archive/automation linkage", () => {
  it("resolves unresolved blockers with reason 'session-archived' on archive, and unarchive does not restore", async () => {
    const h = createHarness();
    try {
      const created = await h.router.sessions.createSession({
        cwd: h.dir,
      });

      const b1 = await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: created.id,
        repoRoot: h.dir,
        summary: "Need approval for schema migration",
        detail: "Adds non-null column",
      });
      const b2 = await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: created.id,
        repoRoot: h.dir,
        summary: "Need prod credential",
      });
      await h.router.unattended.logEntry({
        kind: "decision",
        sessionId: created.id,
        repoRoot: h.dir,
        summary: "Picked default retry backoff",
      });

      const beforeStatus = await h.router.unattended.status();
      expect(beforeStatus.unresolvedBlockerCount).toBe(2);
      const beforeAttention = await h.router.attention.list({ kind: "unattended-blocker" });
      expect(beforeAttention).toHaveLength(2);

      // Archive the session -> blockers must auto-resolve with reason "session-archived"
      const resolved2 = waitForLedgerResolved(h.kernel, 2);
      await h.router.sessions.archiveSession(created.id);
      await resolved2;

      const ledgerAfterArchive = await h.router.unattended.listLedger({
        sessionId: created.id,
        kind: "blocker",
        includeResolved: true,
      });
      expect(ledgerAfterArchive).toHaveLength(2);
      for (const entry of ledgerAfterArchive) {
        expect([b1.id, b2.id]).toContain(entry.id);
        expect(entry.resolved).toBe(true);
        expect(entry.resolvedNote).toBe("session-archived");
        expect(entry.resolvedAt).toBeGreaterThan(0);
      }

      const afterArchiveStatus = await h.router.unattended.status();
      expect(afterArchiveStatus.unresolvedBlockerCount).toBe(0);
      const afterArchiveAttention = await h.router.attention.list({ kind: "unattended-blocker" });
      expect(afterArchiveAttention).toHaveLength(0);

      // Unarchive the session -> resolved blockers must NOT be restored
      await h.router.sessions.unarchiveSession(created.id);
      await Promise.resolve();

      const ledgerAfterUnarchive = await h.router.unattended.listLedger({
        sessionId: created.id,
        kind: "blocker",
        includeResolved: true,
      });
      expect(ledgerAfterUnarchive.every((e) => e.resolved && e.resolvedNote === "session-archived")).toBe(true);
      expect((await h.router.unattended.status()).unresolvedBlockerCount).toBe(0);
      expect(await h.router.attention.list({ kind: "unattended-blocker" })).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("resolves unresolved blockers with reason 'session-archived' on session dispose", async () => {
    const h = createHarness();
    try {
      const created = await h.router.sessions.createSession({
        cwd: h.dir,
      });

      const blocker = await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: created.id,
        repoRoot: h.dir,
        summary: "Waiting on user decision before dispose",
      });

      expect((await h.router.unattended.status()).unresolvedBlockerCount).toBe(1);

      const resolved1 = waitForLedgerResolved(h.kernel, 1);
      await h.router.sessions.disposeSession(created.id);
      await resolved1;

      const ledger = await h.router.unattended.listLedger({
        sessionId: created.id,
        kind: "blocker",
        includeResolved: true,
      });
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.id).toBe(blocker.id);
      expect(ledger[0]!.resolved).toBe(true);
      expect(ledger[0]!.resolvedNote).toBe("session-archived");

      expect((await h.router.unattended.status()).unresolvedBlockerCount).toBe(0);
      expect(await h.router.attention.list({ kind: "unattended-blocker" })).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("excludes blockers of archived/disposed sessions from unresolvedBlockerCount and attention while keeping entries without sessionId", async () => {
    const h = createHarness();
    try {
      const activeSession = await h.router.sessions.createSession({
        cwd: h.dir,
      });
      const archivedSession = await h.router.sessions.createSession({
        cwd: h.dir,
      });
      await h.router.sessions.archiveSession(archivedSession.id);
      await Promise.resolve();

      // Record blockers: 1 for active session, 1 without sessionId, 1 for already-archived session
      await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: activeSession.id,
        repoRoot: h.dir,
        summary: "Active session blocker",
      });
      await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: "",
        repoRoot: h.dir,
        summary: "Global ledger blocker without sessionId",
      });
      await h.router.unattended.logEntry({
        kind: "blocker",
        sessionId: archivedSession.id,
        repoRoot: h.dir,
        summary: "Stale blocker on archived session",
      });

      const status = await h.router.unattended.status();
      // Active + no-sessionId = 2; archivedSession is excluded
      expect(status.unresolvedBlockerCount).toBe(2);

      const attentionItems = await h.router.attention.list({ kind: "unattended-blocker" });
      expect(attentionItems).toHaveLength(2);
      const summaries = attentionItems.map((i) => i.summary);
      expect(summaries).toContain("Active session blocker");
      expect(summaries).toContain("Global ledger blocker without sessionId");
      expect(summaries).not.toContain("Stale blocker on archived session");
    } finally {
      h.cleanup();
    }
  });

  it("consistently excludes archived/disposed sessions across attention kinds (unattended-blocker, agent-attention, external provider)", async () => {
    const kernel = createKernel();
    const now = Date.now();
    const baseSession = {
      runtimeId: "fake",
      permissionMode: "default" as const,
      permissionSource: "settings" as const,
    };
    const sessions: SessionSummary[] = [
      {
        ...baseSession,
        id: "s-active",
        title: "Active",
        cwd: "/repo/a",
        status: "idle",
        createdAt: now,
      },
      {
        ...baseSession,
        id: "s-archived",
        title: "Archived",
        cwd: "/repo/a",
        status: "idle",
        archived: true,
        createdAt: now,
      },
      {
        ...baseSession,
        id: "s-disposed",
        title: "Disposed",
        cwd: "/repo/a",
        status: "disposed",
        createdAt: now,
      },
    ];

    const blockers: UnattendedLedgerEntry[] = [
      {
        id: "blk-active",
        code: "B-1",
        kind: "blocker",
        source: "lead",
        sessionId: "s-active",
        repoRoot: "/repo/a",
        summary: "Active blocker",
        resolved: false,
        createdAt: now,
      },
      {
        id: "blk-archived",
        code: "B-2",
        kind: "blocker",
        source: "lead",
        sessionId: "s-archived",
        repoRoot: "/repo/a",
        summary: "Archived blocker",
        resolved: false,
        createdAt: now,
      },
      {
        id: "blk-disposed",
        code: "B-3",
        kind: "blocker",
        source: "lead",
        sessionId: "s-disposed",
        repoRoot: "/repo/a",
        summary: "Disposed blocker",
        resolved: false,
        createdAt: now,
      },
      {
        id: "blk-nosess",
        code: "B-4",
        kind: "blocker",
        source: "lead",
        sessionId: "",
        repoRoot: "/repo/a",
        summary: "No session blocker",
        resolved: false,
        createdAt: now,
      },
    ];

    const mockSessions = {
      listSessions: () => sessions,
      listPendingApprovals: () => [],
      getAskManager: () => undefined,
    } as unknown as SessionService;

    const mockUnattended = {
      listBlockers: async () => blockers,
    } as unknown as UnattendedService;

    const mockAutomations = {
      list: () => [],
      listRuns: async () => [],
    } as unknown as AutomationService;

    const mockAgents = {
      listAgents: () => [
        {
          id: "ag-1",
          name: "Subagent on archived parent",
          role: "coder",
          parentSessionId: "s-archived",
          status: "failed",
          updatedAt: now,
        },
        {
          id: "ag-2",
          name: "Subagent on active parent",
          role: "coder",
          parentSessionId: "s-active",
          status: "failed",
          updatedAt: now,
        },
      ],
    } as unknown as AgentService;

    const attention = new AttentionService({
      kernel,
      sessions: mockSessions,
      unattended: mockUnattended,
      automations: mockAutomations,
      agents: mockAgents,
    });

    attention.registerProvider((): AttentionItem[] => [
      {
        id: "ext:archived",
        kind: "secretary-report",
        sessionId: "s-archived",
        title: "Archived session report",
        summary: "Archived summary",
        createdAt: now,
        actions: [],
      },
      {
        id: "ext:global",
        kind: "secretary-report",
        title: "Global report",
        summary: "Global summary",
        createdAt: now,
        actions: [],
      },
    ]);

    try {
      const items = await attention.list();
      const ids = items.map((i) => i.id);

      expect(ids).toContain("blocker:blk-active");
      expect(ids).toContain("blocker:blk-nosess");
      expect(ids).not.toContain("blocker:blk-archived");
      expect(ids).not.toContain("blocker:blk-disposed");

      expect(ids).toContain("agent-attention:ag-2");
      expect(ids).not.toContain("agent-attention:ag-1");
      const ag2Item = items.find((i) => i.id === "agent-attention:ag-2");
      expect(ag2Item?.actions.map((a) => a.command)).toEqual([
        "agents.redispatch",
        "agents.dismiss",
      ]);

      expect(ids).toContain("ext:global");
      expect(ids).not.toContain("ext:archived");
    } finally {
      attention.dispose();
    }
  });

  it("keeps only the latest automation-error per automation, suppresses duplicate failed session items, and clears on next success", async () => {
    const kernel = createKernel();
    const now = Date.now();

    let currentAuto: AutomationRecord = {
      id: "auto-daily",
      name: "Daily Sync",
      enabled: true,
      scope: { kind: "project", projectId: "proj-a", cwd: "/repo/a" },
      trigger: { kind: "interval", everySeconds: 60 },
      action: { kind: "prompt", prompt: "Sync", session: "new" },
      policy: {
        overlap: "skip",
        catchUp: "skip",
        jitterSeconds: 0,
        maxItemsPerRun: 5,
        maxActiveSessions: 2,
        runTimeoutMinutes: 30,
        maxConsecutiveFailures: 3,
        notify: { on: [] },
      },
      state: {
        baselineDone: true,
        consecutiveFailures: 2,
      },
      createdAt: now - 10_000,
      updatedAt: now - 1_000,
    };

    let currentRuns: AutomationRunRecord[] = [
      {
        id: "run-3-skipped",
        automationId: "auto-daily",
        trigger: "schedule",
        status: "skipped",
        startedAt: now - 500,
        finishedAt: now - 400,
        skipReason: "overlap",
        sessionIds: [],
        items: [],
      },
      {
        id: "run-2-err",
        automationId: "auto-daily",
        trigger: "schedule",
        status: "error",
        startedAt: now - 2_000,
        finishedAt: now - 1_500,
        error: "Rate limit 429 on second run",
        sessionIds: [],
        items: [],
      },
      {
        id: "run-1-err",
        automationId: "auto-daily",
        trigger: "schedule",
        status: "error",
        startedAt: now - 5_000,
        finishedAt: now - 4_500,
        error: "Network timeout on first run",
        sessionIds: [],
        items: [],
      },
    ];

    const baseSession = {
      runtimeId: "fake",
      permissionMode: "default" as const,
      permissionSource: "settings" as const,
    };
    const sessions: SessionSummary[] = [
      {
        ...baseSession,
        id: "sess-run-1",
        title: "Daily Sync #1",
        cwd: "/repo/a",
        status: "error",
        lastError: "Network timeout on first run",
        metadata: { automationId: "auto-daily" },
        createdAt: now - 5_000,
      },
      {
        ...baseSession,
        id: "sess-run-2",
        title: "Daily Sync #2",
        cwd: "/repo/a",
        status: "error",
        lastError: "Rate limit 429 on second run",
        metadata: { automationId: "auto-daily" },
        createdAt: now - 2_000,
      },
      {
        ...baseSession,
        id: "sess-manual-failed",
        title: "Manual failed session",
        cwd: "/repo/a",
        status: "error",
        lastError: "User prompt error",
        createdAt: now - 1_000,
      },
    ];

    const attention = new AttentionService({
      kernel,
      sessions: {
        listSessions: () => sessions,
        listPendingApprovals: () => [],
        getAskManager: () => undefined,
      } as unknown as SessionService,
      unattended: {
        listBlockers: async () => [],
      } as unknown as UnattendedService,
      automations: {
        list: () => [currentAuto],
        listRuns: async () => currentRuns,
      } as unknown as AutomationService,
      agents: {
        listAgents: () => [],
      } as unknown as AgentService,
    });

    try {
      // Two failed runs + one skipped run -> only ONE automation-error with latest error,
      // no duplicate `failed:sess-run-1` / `failed:sess-run-2` items; manual failed session still appears.
      const itemsDuringFailure = await attention.list();
      const autoErrors = itemsDuringFailure.filter((i) => i.kind === "automation-error");
      const failedItems = itemsDuringFailure.filter((i) => i.kind === "failed");

      expect(autoErrors).toHaveLength(1);
      expect(autoErrors[0]!.id).toBe("automation-error:auto-daily");
      expect(autoErrors[0]!.summary).toBe("Rate limit 429 on second run");
      expect(autoErrors[0]!.createdAt).toBe(now - 1_500);

      expect(failedItems).toHaveLength(1);
      expect(failedItems[0]!.id).toBe("failed:sess-manual-failed");

      // Next run succeeds -> even if state.consecutiveFailures were stale (> 0), latest terminal run "ok" clears it
      currentRuns = [
        {
          id: "run-4-ok",
          automationId: "auto-daily",
          trigger: "schedule",
          status: "ok",
          startedAt: now,
          finishedAt: now + 100,
          sessionIds: [],
          items: [],
        },
      ];
      kernel.events.emit(SESSION_UPDATED_TOPIC, sessions[0]!);

      const itemsAfterOkWithStaleState = await attention.list();
      expect(itemsAfterOkWithStaleState.filter((i) => i.kind === "automation-error")).toHaveLength(0);
      expect(itemsAfterOkWithStaleState.filter((i) => i.kind === "failed")).toHaveLength(1);

      // And with normal finalizeRun state reset (consecutiveFailures = 0)
      currentAuto = {
        ...currentAuto,
        state: { ...currentAuto.state, consecutiveFailures: 0, pausedReason: undefined },
      };
      const itemsAfterReset = await attention.list();
      expect(itemsAfterReset.filter((i) => i.kind === "automation-error")).toHaveLength(0);
      expect(itemsAfterReset.filter((i) => i.kind === "failed")).toHaveLength(1);
    } finally {
      attention.dispose();
    }
  });

  it("hides automation-error while its failed run's sessions are archived and restores it on unarchive", async () => {
    const kernel = createKernel();
    const now = Date.now();
    const auto: AutomationRecord = {
      id: "auto-wake",
      name: "Wake",
      enabled: false,
      scope: { kind: "global" },
      trigger: { kind: "once", at: now - 10_000 },
      action: { kind: "prompt", prompt: "Wake", session: "new" },
      policy: {
        overlap: "skip",
        catchUp: "skip",
        jitterSeconds: 0,
        maxItemsPerRun: 1,
        maxActiveSessions: 1,
        runTimeoutMinutes: 30,
        maxConsecutiveFailures: 3,
        notify: { on: [] },
      },
      state: { baselineDone: true, consecutiveFailures: 1 },
      createdAt: now - 10_000,
      updatedAt: now - 1_000,
    };
    const runs: AutomationRunRecord[] = [
      {
        id: "run-timeout",
        automationId: "auto-wake",
        trigger: "schedule",
        status: "timeout",
        startedAt: now - 5_000,
        finishedAt: now - 1_000,
        error: "Run exceeded timeout",
        sessionIds: ["sess-wake"],
        items: [],
      },
    ];
    const session: SessionSummary = {
      runtimeId: "fake",
      permissionMode: "default",
      permissionSource: "settings",
      id: "sess-wake",
      title: "Wake",
      cwd: "/repo/a",
      status: "idle",
      archived: true,
      createdAt: now - 5_000,
    };
    const sessions: SessionSummary[] = [session];

    const attention = new AttentionService({
      kernel,
      sessions: {
        listSessions: () => sessions,
        listPendingApprovals: () => [],
        getAskManager: () => undefined,
      } as unknown as SessionService,
      unattended: { listBlockers: async () => [] } as unknown as UnattendedService,
      automations: {
        list: () => [auto],
        listRuns: async () => runs,
      } as unknown as AutomationService,
      agents: { listAgents: () => [] } as unknown as AgentService,
    });

    try {
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(0);

      sessions[0] = { ...session, archived: false };
      kernel.events.emit(SESSION_UPDATED_TOPIC, sessions[0]);
      const restored = (await attention.list()).filter((i) => i.kind === "automation-error");
      expect(restored.map((i) => i.id)).toEqual(["automation-error:auto-wake"]);

      // Linked session later reports a blocking conclusion → still shown.
      sessions[0] = {
        ...session,
        archived: false,
        outcome: { state: "needs_user", summary: "x", source: "fallback", updatedAt: now },
      };
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(1);

      // Non-blocking conclusion after the failure → the error clears itself.
      sessions[0] = {
        ...session,
        archived: false,
        outcome: { state: "done", summary: "ok", source: "reported", updatedAt: now },
      };
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(0);
    } finally {
      attention.dispose();
    }
  });

  it("dismissMany only touches informational kinds and restore brings them back", async () => {
    const kernel = createKernel();
    const now = Date.now();
    const base = {
      runtimeId: "fake",
      permissionMode: "default" as const,
      permissionSource: "settings" as const,
      cwd: "/repo/a",
    };
    const sessions: SessionSummary[] = [
      { ...base, id: "s-f1", status: "error", lastError: "boom", createdAt: now - 3_000 },
      { ...base, id: "s-f2", status: "error", lastError: "boom", createdAt: now - 2_000 },
      {
        ...base,
        id: "s-out",
        status: "idle",
        createdAt: now - 1_000,
        outcome: { state: "needs_user", summary: "decide", source: "reported", updatedAt: now - 1_000 },
      },
    ];
    const attention = new AttentionService({
      kernel,
      sessions: {
        listSessions: () => sessions,
        listPendingApprovals: () => [],
        getAskManager: () => undefined,
      } as unknown as SessionService,
      unattended: { listBlockers: async () => [] } as unknown as UnattendedService,
      automations: { list: () => [], listRuns: async () => [] } as unknown as AutomationService,
      agents: { listAgents: () => [] } as unknown as AgentService,
    });
    try {
      const res = await attention.dismissMany({ ids: ["failed:s-f1", "outcome:s-out"] });
      expect(res.dismissedIds).toEqual(["failed:s-f1"]);

      const all = await attention.dismissMany({ kind: "failed" });
      expect(all.dismissedIds).toEqual(["failed:s-f2"]);
      expect((await attention.list()).map((i) => i.id)).toEqual(["outcome:s-out"]);

      const undo = await attention.restore(["failed:s-f1", "failed:s-f2", "failed:unknown"]);
      expect(undo.restoredIds).toEqual(["failed:s-f1", "failed:s-f2"]);
      expect((await attention.list()).map((i) => i.id).sort()).toEqual([
        "failed:s-f1",
        "failed:s-f2",
        "outcome:s-out",
      ]);
    } finally {
      attention.dispose();
    }
  });

  it("clears source-poll automation errors once a later healthy poll or active run succeeds and suppresses single transient scheduled poll timeouts", async () => {
    const kernel = createKernel();
    const now = Date.now();

    let currentAuto: AutomationRecord = {
      id: "auto-triage",
      name: "反馈 Issue 自动复核",
      enabled: true,
      scope: { kind: "project", projectId: "proj-demo", cwd: "/repo/demo" },
      trigger: { kind: "interval", everySeconds: 1800 },
      source: { id: "github.issues.triage", config: {} },
      action: { kind: "command", command: "github.triage", args: {} },
      policy: {
        overlap: "skip",
        catchUp: "once",
        jitterSeconds: 0,
        maxItemsPerRun: 1,
        maxActiveSessions: 1,
        runTimeoutMinutes: 90,
        maxConsecutiveFailures: 3,
        notify: { on: ["failed"] },
      },
      state: {
        baselineDone: true,
        consecutiveFailures: 1,
      },
      createdAt: now - 100_000,
      updatedAt: now - 10_000,
    };

    let currentRuns: AutomationRunRecord[] = [
      {
        id: "run-poll-timeout-1",
        automationId: "auto-triage",
        trigger: "schedule",
        status: "error",
        startedAt: now - 30_000,
        finishedAt: now - 10_000,
        error: 'Automation source "github.issues.triage" poll timed out after 30s',
        sessionIds: [],
        items: [],
      },
    ];

    const attention = new AttentionService({
      kernel,
      sessions: {
        listSessions: () => [],
        listPendingApprovals: () => [],
        getAskManager: () => undefined,
      } as unknown as SessionService,
      unattended: { listBlockers: async () => [] } as unknown as UnattendedService,
      automations: {
        list: () => [currentAuto],
        listRuns: async () => currentRuns,
      } as unknown as AutomationService,
      agents: { listAgents: () => [] } as unknown as AgentService,
    });

    try {
      // Single transient scheduled source poll timeout -> suppressed from inbox.
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(0);

      // Second consecutive poll timeout -> surfaces in inbox.
      currentAuto = {
        ...currentAuto,
        updatedAt: now - 5_000,
        state: { ...currentAuto.state, consecutiveFailures: 2 },
      };
      currentRuns = [
        {
          id: "run-poll-timeout-2",
          automationId: "auto-triage",
          trigger: "schedule",
          status: "error",
          startedAt: now - 8_000,
          finishedAt: now - 5_000,
          error: 'Automation source "github.issues.triage" poll timed out after 30s',
          sessionIds: [],
          items: [],
        },
        ...currentRuns,
      ];
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(1);

      // A later healthy no_items poll clears the stale source-poll error even if state still shows failures.
      currentRuns = [
        {
          id: "run-poll-ok-no-items",
          automationId: "auto-triage",
          trigger: "schedule",
          status: "skipped",
          skipReason: "no_items",
          startedAt: now - 2_000,
          finishedAt: now - 1_500,
          sessionIds: [],
          items: [],
        },
        ...currentRuns,
      ];
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(0);

      // A later running run that already fetched items also clears the stale source-poll error.
      currentRuns = [
        {
          id: "run-poll-running-item",
          automationId: "auto-triage",
          trigger: "schedule",
          status: "running",
          startedAt: now - 1_000,
          sessionIds: ["sess-triage-1"],
          items: [{ key: "acme/demo#3187", title: "#3187 test" }],
        },
        currentRuns[1]!,
      ];
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(0);

      // Non-transient config/auth failure on first attempt still surfaces immediately.
      currentAuto = {
        ...currentAuto,
        updatedAt: now,
        state: { ...currentAuto.state, consecutiveFailures: 1 },
      };
      currentRuns = [
        {
          id: "run-poll-config-err",
          automationId: "auto-triage",
          trigger: "schedule",
          status: "error",
          startedAt: now - 500,
          finishedAt: now,
          error: 'Invalid config for source "github.issues.triage": missing labels',
          sessionIds: [],
          items: [],
        },
      ];
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(1);

      // Manual run timeout also surfaces immediately.
      currentRuns = [
        {
          id: "run-manual-timeout",
          automationId: "auto-triage",
          trigger: "manual",
          status: "error",
          startedAt: now - 500,
          finishedAt: now,
          error: 'Automation source "github.issues.triage" poll timed out after 30s',
          sessionIds: [],
          items: [],
        },
      ];
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(1);

      // Action-stage failure (has items) is NOT cleared by a subsequent no_items skip.
      currentRuns = [
        {
          id: "run-no-items-after-action-err",
          automationId: "auto-triage",
          trigger: "schedule",
          status: "skipped",
          skipReason: "no_items",
          startedAt: now + 100,
          finishedAt: now + 200,
          sessionIds: [],
          items: [],
        },
        {
          id: "run-action-err",
          automationId: "auto-triage",
          trigger: "schedule",
          status: "error",
          startedAt: now - 500,
          finishedAt: now,
          error: "Command github.triage failed",
          sessionIds: [],
          items: [{ key: "acme/demo#3187", title: "#3187 test" }],
        },
      ];
      expect((await attention.list()).filter((i) => i.kind === "automation-error")).toHaveLength(1);
    } finally {
      attention.dispose();
    }
  });
});
