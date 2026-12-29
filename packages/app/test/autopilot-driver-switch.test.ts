import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AutopilotEventQuery,
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
} from "@mira/store-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  SECRETARY_CONTRIBUTION_POINT,
  type CallerContext,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerAutopilotRpcCommands } from "../src/autopilot/autopilot-rpc.ts";
import {
  AUTOPILOT_DRIVER_POINT,
  formatSecretaryAutopilotNotice,
  registerBuiltinAutopilotDrivers,
  type AutopilotDriverContribution,
} from "../src/autopilot/autopilot-driver.ts";
import {
  AutopilotService,
  type AutopilotStartResult,
  type AutopilotStatus,
  type AutopilotSwitchDriverResult,
} from "../src/autopilot/autopilot-service.ts";
import { AppError } from "../src/errors.ts";
import { registerAgentsRpcCommands } from "../src/rpc/agents-rpc.ts";
import { registerPlanRpcCommands } from "../src/rpc/plan-rpc.ts";
import { registerReminderRpcCommands } from "../src/rpc/reminder-rpc.ts";
import { registerSessionRpcCommands } from "../src/rpc/session-rpc.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import { registerUnattendedRpcCommands } from "../src/rpc/unattended-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import type { PendingApprovalRecord, SessionSummary } from "../src/session-service.ts";
import {
  SESSION_EVENT_TOPIC,
  SESSION_OUTCOME_CHANGED_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
} from "../src/session-service.ts";
import { SessionInboxService } from "../src/session-inbox.ts";
import { createCoreTranslator } from "../src/i18n/index.ts";
import { buildSecretaryDrivingTools } from "../src/secretary/driving-tools.ts";
import {
  UNATTENDED_CHANGED_TOPIC,
  UnattendedService,
} from "../src/unattended-service.ts";
import { AskManager, SESSION_ASK_REQUEST_TOPIC, type PendingAskView } from "../src/tools/ask-tool.ts";
import { SecretaryService } from "../src/secretary/secretary-service.ts";
import type { AttentionService } from "../src/attention/attention-service.ts";
import type { LayeredConfigService } from "../src/config/layered-config-service.ts";
import { resolveCanonicalProjectRoot } from "../src/mira-config.ts";

class InMemoryAutopilotStore implements AutopilotStore {
  readonly runs = new Map<string, AutopilotRunRecord>();
  readonly items = new Map<string, AutopilotItemRecord>();
  readonly events: AutopilotEventRecord[] = [];
  nextSeq = 1;
  failNextSaveRun: Error | undefined;

  private itemKey(cwd: string, batch: number, issueId: string): string {
    return `${cwd}::${batch}::${issueId}`;
  }

  async saveRun(record: AutopilotRunRecord): Promise<void> {
    if (this.failNextSaveRun) {
      const err = this.failNextSaveRun;
      this.failNextSaveRun = undefined;
      throw err;
    }
    this.runs.set(record.cwd, { ...record });
  }

  async getRun(cwd: string): Promise<AutopilotRunRecord | undefined> {
    const found = this.runs.get(cwd);
    return found ? { ...found } : undefined;
  }

  async listRuns(): Promise<readonly AutopilotRunRecord[]> {
    return [...this.runs.values()].map((r) => ({ ...r }));
  }

  async saveItem(record: AutopilotItemRecord): Promise<void> {
    this.items.set(this.itemKey(record.cwd, record.batch, record.issueId), { ...record });
  }

  async deleteItem(cwd: string, batch: number, issueId: string): Promise<number> {
    return this.items.delete(this.itemKey(cwd, batch, issueId)) ? 1 : 0;
  }

  async listItems(cwd: string, batch?: number): Promise<readonly AutopilotItemRecord[]> {
    return [...this.items.values()]
      .filter((item) => item.cwd === cwd && (batch === undefined || item.batch === batch))
      .map((item) => ({ ...item }));
  }

  async deleteItems(cwd: string): Promise<number> {
    let removed = 0;
    for (const [k, item] of this.items) {
      if (item.cwd === cwd) {
        this.items.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  async appendEvent(
    input: Omit<AutopilotEventRecord, "seq">,
  ): Promise<AutopilotEventRecord> {
    const rec: AutopilotEventRecord = { seq: this.nextSeq++, ...input };
    this.events.push(rec);
    return rec;
  }

  async listEvents(
    cwd: string,
    options?: AutopilotEventQuery,
  ): Promise<readonly AutopilotEventRecord[]> {
    const after = options?.after ?? 0;
    const limit = options?.limit ?? 100;
    const kindSet = options?.kinds ? new Set(options.kinds) : undefined;
    return this.events
      .filter((ev) => {
        if (ev.cwd !== cwd) return false;
        if (ev.seq <= after) return false;
        if (options?.actionableOnly && !ev.actionable) return false;
        if (kindSet && !kindSet.has(ev.kind)) return false;
        return true;
      })
      .slice(0, limit);
  }

  async latestEventSeq(cwd: string): Promise<number> {
    let max = 0;
    for (const ev of this.events) {
      if (ev.cwd === cwd && ev.seq > max) max = ev.seq;
    }
    return max;
  }
}

interface Harness {
  readonly kernel: Kernel;
  readonly store: InMemoryAutopilotStore;
  service: AutopilotService;
  readonly sessions: Map<string, SessionSummary>;
  readonly asks: PendingAskView[];
  readonly approvals: PendingApprovalRecord[];
  readonly notifications: Array<{ readonly title: string; readonly message: string; readonly level?: string }>;
  readonly unattendedCalls: Array<{ readonly scope: string; readonly on: boolean }>;
  readonly issueBoard: Map<string, Array<{ readonly id: string; readonly title: string }>>;
  readonly dispatchResults: Map<string, unknown>;
  readonly dispatchCalls: Array<{ readonly cwd: string; readonly issueId: string }>;
  readonly commands: CoreCommandRegistry;
  readonly ledger: Array<{
    readonly id: string;
    readonly code?: string;
    readonly repoRoot: string;
    readonly sessionId: string;
    readonly topic?: string;
    readonly kind: "blocker";
    resolved: boolean;
  }>;
  readonly resolvedLedgerCalls: string[];
  readonly resumedSessions: string[];
  readonly sideEffects: string[];
  config: {
    maxTotalRunning: number;
    queueHoldAt: number;
    queueResumeAt: number;
    driverTakeover?: { enabled: boolean; timeoutMinutes: number };
  };
  clock: number;
  dispatchGate?: () => Promise<void>;
  onBeforeCleanExec?: () => void;
  setSession(summary: SessionSummary): void;
  updateSessionMeta(id: string, patch: { metadata?: Record<string, unknown> }): Promise<SessionSummary>;
  registerDriver(driver: AutopilotDriverContribution): void;
  disableSecretary(): void;
  emitConfigChanged(): void;
  restartService(): Promise<AutopilotService>;
}

function createHarness(options?: {
  readonly queueHoldAt?: number;
  readonly getAgentQueue?: () => { queued: number; inUse: number; limit: number | null };
  readonly isEnglish?: boolean;
  readonly notifySecretary?: Parameters<typeof registerBuiltinAutopilotDrivers>[1]["notifySecretary"];
}): Harness {
  const kernel = createKernel();
  const store = new InMemoryAutopilotStore();
  kernel.services.register("store", { autopilot: store } as unknown as Store, "core");

  const sessions = new Map<string, SessionSummary>();
  const asks: PendingAskView[] = [];
  const approvals: PendingApprovalRecord[] = [];
  const notifications: Array<{ readonly title: string; readonly message: string; readonly level?: string }> = [];
  const unattendedCalls: Array<{ readonly scope: string; readonly on: boolean }> = [];
  const issueBoard = new Map<string, Array<{ readonly id: string; readonly title: string }>>();
  const dispatchResults = new Map<string, unknown>();
  const dispatchCalls: Array<{ readonly cwd: string; readonly issueId: string }> = [];
  const ledger: Harness["ledger"] = [];
  const resolvedLedgerCalls: string[] = [];
  const resumedSessions: string[] = [];
  const sideEffects: string[] = [];
  let sessionSeq = 1;
  const disableSecretary = kernel.contributions.add(
    SECRETARY_CONTRIBUTION_POINT,
    { id: "secretary" },
    "test",
  );

  const harness: Harness = {
    disableSecretary,
    kernel,
    store,
    service: undefined as unknown as AutopilotService,
    sessions,
    asks,
    approvals,
    notifications,
    unattendedCalls,
    issueBoard,
    dispatchResults,
    dispatchCalls,
    commands: new CoreCommandRegistry(kernel),
    ledger,
    resolvedLedgerCalls,
    resumedSessions,
    sideEffects,
    config: {
      maxTotalRunning: 0,
      queueHoldAt: options?.queueHoldAt ?? 0,
      queueResumeAt: 0,
    },
    clock: 1_000_000,
    setSession(summary) {
      sessions.set(summary.id, summary);
    },
    async updateSessionMeta(id, patch) {
      const prev = sessions.get(id);
      if (!prev) throw new Error(`missing session ${id}`);
      const nextMeta = { ...(prev.metadata ?? {}), ...(patch.metadata ?? {}) };
      const updated: SessionSummary = { ...prev, metadata: nextMeta };
      sessions.set(id, updated);
      return updated;
    },
    registerDriver(driver) {
      kernel.contributions.add(AUTOPILOT_DRIVER_POINT, driver, "test");
    },
    emitConfigChanged() {
      kernel.events.emit("config.changed", { key: "autopilot.maxTotalRunning" });
    },
    async restartService() {
      harness.service.dispose();
      harness.service = makeService();
      await harness.service.hydrateFromStore();
      return harness.service;
    },
  };

  kernel.contributions.add(
    COMMAND_CONTRIBUTION_POINT,
    {
      id: "issue.start",
      domain: "issue",
      action: "start",
      description: "stub",
      inputSchema: { type: "object" },
      handler: async () => ({}),
    },
    "test",
  );

  const unattended = {
    async set(input: { scope: string; on: boolean }) {
      unattendedCalls.push({ scope: input.scope, on: input.on });
      kernel.events.emit(UNATTENDED_CHANGED_TOPIC, {
        scope: input.scope,
        on: input.on,
      });
      return { state: { scope: input.scope, on: input.on }, status: {}, unblockedCount: 0 } as never;
    },
  };

  registerBuiltinAutopilotDrivers(kernel, {
    unattended,
    ...(options?.notifySecretary ? { notifySecretary: options.notifySecretary } : {}),
  });

  const makeService = () =>
    new AutopilotService(kernel, {
      sessions: {
        getSession: (id) => sessions.get(id),
        listSessions: () => [...sessions.values()],
        listPendingApprovals: (sid) =>
          sid ? approvals.filter((a) => a.sessionId === sid) : [...approvals],
        updateSession: (id, patch) => harness.updateSessionMeta(id, patch),
        archiveSession: async (id) => {
          const prev = sessions.get(id);
          if (prev) sessions.set(id, { ...prev, archived: true });
          return sessions.get(id)!;
        },
        prompt: async () => ({}) as never,
      },
      asks: {
        listPending: (sid) => (sid ? asks.filter((a) => a.sessionId === sid) : [...asks]),
      },
      unattended,
      automations: {
        list: () => [],
        setEnabled: async () => ({}) as never,
      },
      notifications: {
        notify: async (n) => {
          notifications.push({
            title: n.title ?? "",
            message: n.message,
            level: n.level,
          });
          return {} as never;
        },
      },
      configService: {
        getEffectiveConfig: () => ({ autopilot: harness.config }) as never,
      },
      ...(options?.getAgentQueue ? { getAgentQueue: options.getAgentQueue } : {}),
      dispatchCommand: async (command, args) => {
        if (command === "issue.list") {
          const cwd = resolveCanonicalProjectRoot(String(args.cwd ?? ""));
          return { issues: issueBoard.get(cwd) ?? [] };
        }
        if (command === "issue.start") {
          const ids = (args.ids as string[]) ?? [];
          const issueId = ids[0]!;
          const cwd = resolveCanonicalProjectRoot(String(args.cwd ?? ""));
          dispatchCalls.push({ cwd, issueId });
          if (harness.dispatchGate) {
            await harness.dispatchGate();
          }
          if (dispatchResults.has(issueId)) {
            return dispatchResults.get(issueId);
          }
          const sid = `sess-${sessionSeq++}`;
          sessions.set(sid, {
            id: sid,
            runtimeId: "stub",
            permissionMode: "default",
            permissionSource: "settings",
            cwd,
            projectCwd: cwd,
            status: "running",
            createdAt: harness.clock,
            lastActiveAt: harness.clock,
            metadata: { issueId },
          } as SessionSummary);
          return { ok: true, sessionIds: [sid], actions: [{ sessionId: sid }] };
        }
        return {};
      },
      hasCommand: (id) => id === "issue.start" || id === "issue.list",
      getLanguage: () => ((options?.isEnglish ?? true) ? "en" : "zh-CN"),
      now: () => harness.clock,
      stallThresholdMs: 60_000,
      stallCheckIntervalMs: 0,
      deliveryReconcileIntervalMs: 0,
      refillCheckIntervalMs: 0,
      issueWatchIntervalMs: 0,
    });

  harness.service = makeService();

  const asksManager = {
    listPending: (sid?: string) => (sid ? asks.filter((a) => a.sessionId === sid) : [...asks]),
    getPending: (sid: string, askId: string) =>
      asks.find((a) => a.sessionId === sid && a.askId === askId),
    answer: () => true,
    supersedeForUserMessage: () => 0,
  };
  kernel.services.register("asks", asksManager, "core");

  const rpcCtx = {
    kernel,
    commands: harness.commands,
    autopilot: harness.service,
    sessions: {
      getSession: (id: string) => sessions.get(id),
      listSessions: () => [...sessions.values()],
      listPendingApprovals: (sid?: string) =>
        sid ? approvals.filter((a) => a.sessionId === sid) : [...approvals],
      respond: async () => {},
      beginPrompt: () => ({ turn: Promise.resolve() }),
      prompt: async () => {},
      steerSession: async () => ({ turn: Promise.resolve() }),
      dequeuePrompt: async () => {
        sideEffects.push("session.dequeue");
        return { ok: true };
      },
      rollbackSession: async () => {
        sideEffects.push("session.rollback");
        return { ok: true, sessionId: "sess-1", turnIndex: 0, promptText: "", filesRestored: false, droppedTurns: 1 };
      },
      undoRollback: async () => {
        sideEffects.push("session.rollbackUndo");
        return { ok: true, sessionId: "sess-1", filesRestored: false };
      },
      editSession: async () => {
        sideEffects.push("session.edit");
        return { ok: true, sessionId: "sess-1", turnIndex: 0, filesRestored: false };
      },
      archiveSession: async () => {
        sideEffects.push("session.archive");
        return { ok: true };
      },
      setSessionDeliveryRequirement: async () => {
        sideEffects.push("session.delivery.set");
        return { ok: true };
      },
      disposeSession: async () => {
        sideEffects.push("session.dispose");
        return { ok: true };
      },
      setPermissionMode: async () => {
        sideEffects.push("session.setPermissionMode");
        return { ok: true };
      },
      moveSession: async (id: string, targetCwd: string, opts?: { autoContinue?: boolean }) => {
        sideEffects.push(`session.move:${opts?.autoContinue === false ? "no-continue" : "continue"}`);
        return { ok: true, sessionId: id, previousCwd: targetCwd, cwd: targetCwd, autoContinued: false };
      },
      updateSession: async (id: string, patch: Record<string, unknown>) => {
        sideEffects.push(`session.update:${typeof patch.archived === "boolean" ? "archived" : "meta"}`);
        return { id, ...patch };
      },
      cleanSessions: async (
        opts?: { dryRun?: boolean; sessionIds?: readonly string[]; keepRecent?: number },
        hooks?: { readonly beforeExecute?: (targetIds: readonly string[]) => void },
      ) => {
        const pool = opts?.sessionIds !== undefined
          ? opts.sessionIds.filter((id) => sessions.has(id) && !sessions.get(id)?.parentSessionId)
          : [...sessions.keys()].filter((id) => !sessions.get(id)?.parentSessionId);
        const keepRecent = opts?.keepRecent ?? 0;
        const sorted = [...pool].sort((a, b) => (sessions.get(b)?.lastActiveAt ?? 0) - (sessions.get(a)?.lastActiveAt ?? 0));
        const ids = keepRecent > 0 ? sorted.slice(keepRecent) : sorted;
        if (harness.onBeforeCleanExec) {
          harness.onBeforeCleanExec();
          harness.onBeforeCleanExec = undefined;
        }
        if (opts?.dryRun !== true) {
          hooks?.beforeExecute?.(ids);
        }
        sideEffects.push(`session.clean:${opts?.dryRun ? "dry" : "exec"}`);
        return { ok: true, dryRun: opts?.dryRun === true, cleanedCount: ids.length, sessionIds: ids };
      },
      compactSession: async () => {
        sideEffects.push("session.compact");
        return { ok: true };
      },
      compactSessionByOrder: async () => {
        sideEffects.push("session.compact:autoOrder");
        return { ok: true };
      },
      continueSession: async () => ({ skipped: false, turn: Promise.resolve() }),
      continueSessionDelivery: async () => ({ ok: true }),
      abort: async () => ({ stoppedAgentsCount: 0 }),
      resolveRetryTurn: async () => undefined,
      getSessionExperienceConfig: () => ({ continueShortcut: "" }),
      isDraining: () => false,
    },
    inbox: {
      list: async () => [],
      isPaused: () => false,
      deliver: async () => ({ delivered: 0 }),
      clear: async () => ({ cleared: 0 }),
      enqueue: async () => {
        sideEffects.push("inbox.enqueue");
        return { ok: true };
      },
    },
    unattended: {
      set: async (opts: { scope: string; on: boolean; note?: string; cwd?: string }) => {
        unattendedCalls.push({ scope: opts.scope, on: opts.on });
        return {
          scope: opts.scope,
          on: opts.on,
          report: {
            batchId: "batch-1",
            unresolvedBlockers: ledger.filter((b) => !b.resolved),
          },
        };
      },
      previewResolveBlocker: async (id: string, opts?: { sessionId?: string }) =>
        ledger.find(
          (b) =>
            b.id === id ||
            (b.code === id && (!opts?.sessionId || b.sessionId === opts.sessionId)),
        ),
      resolveBlocker: async (id: string) => {
        const entry = ledger.find((b) => b.id === id || b.code === id);
        if (!entry) return { resolved: false, clearedRepo: false };
        entry.resolved = true;
        resolvedLedgerCalls.push(entry.id);
        return { resolved: true, clearedRepo: false, entry };
      },
      previewResolveBlockersBatch: async (opts: {
        ids?: readonly string[];
        topic?: string;
        sessionId?: string;
      }) =>
        ledger.filter((b) => {
          if (b.resolved) return false;
          if (opts.sessionId && b.sessionId !== opts.sessionId) return false;
          if (opts.ids?.length) {
            return opts.ids.includes(b.id) || (b.code ? opts.ids.includes(b.code) : false);
          }
          if (opts.topic) return b.topic === opts.topic;
          return true;
        }),
      resolveBlockersBatch: async (opts: {
        ids?: readonly string[];
        topic?: string;
        sessionId?: string;
      }) => {
        const targets = ledger.filter((b) => {
          if (b.resolved) return false;
          if (opts.sessionId && b.sessionId !== opts.sessionId) return false;
          if (opts.ids?.length) {
            return opts.ids.includes(b.id) || (b.code ? opts.ids.includes(b.code) : false);
          }
          if (opts.topic) return b.topic === opts.topic;
          return true;
        });
        for (const t of targets) {
          t.resolved = true;
          resolvedLedgerCalls.push(t.id);
        }
        return { resolvedCount: targets.length, resolvedIds: targets.map((t) => t.id) };
      },
      previewResumeTargetSessionId: async (opts?: { sessionId?: string }) =>
        opts?.sessionId ?? ledger.find((b) => !b.resolved)?.sessionId,
      resumeWithBlockers: async (opts?: { sessionId?: string }) => {
        if (opts?.sessionId) resumedSessions.push(opts.sessionId);
        return {
          started: true,
          blockerCount: ledger.filter((b) => !b.resolved).length,
          instruction: "resume",
        };
      },
    },
    promptHistory: { recordPrompt: async () => {} },
    slashCommands: { expandSlashPrompt: () => ({ matched: false }) },
    attachments: { resolvePaths: () => [] },
    planMode: {
      setEnabled: async (_id: string, enabled: boolean) => {
        sideEffects.push(`session.plan.set:${enabled}`);
        return { state: enabled ? "planning" : "off" };
      },
      approve: async () => {
        sideEffects.push("session.plan.approve");
        return { ok: true };
      },
      startExecution: async () => {
        sideEffects.push("session.plan.start");
        return { ok: true };
      },
      revise: async () => {
        sideEffects.push("session.plan.revise");
        return { ok: true };
      },
      reject: async () => {
        sideEffects.push("session.plan.reject");
        return { ok: true };
      },
    },
    agents: {
      trackExternalTurn: () => {},
      findAgent: (id: string) =>
        id === "ag-1"
          ? { id: "ag-1", name: "ag-1", parentSessionId: "sess-1", childSessionId: "child-1" }
          : undefined,
      listAgents: (opts?: { sessionId?: string }) => {
        const all = [{ id: "ag-1", name: "ag-1", parentSessionId: "sess-1", childSessionId: "child-1", status: "running" }];
        return opts?.sessionId ? all.filter((a) => a.parentSessionId === opts.sessionId) : all;
      },
      previewStopAllTargets: (opts?: { sessionId?: string; agentIds?: readonly string[] }) => {
        const all = [{ id: "ag-1", name: "ag-1", parentSessionId: "sess-1", childSessionId: "child-1", status: "running" }];
        const scoped = opts?.sessionId && opts.sessionId !== "all"
          ? all.filter((a) => a.parentSessionId === opts.sessionId)
          : all;
        return opts?.agentIds?.length
          ? scoped.filter((a) => opts.agentIds!.includes(a.id) || opts.agentIds!.includes(a.name))
          : scoped;
      },
      previewKillAllTargets: (opts?: { sessionId?: string; activeOnly?: boolean }) => {
        const all = [{ id: "ag-1", name: "ag-1", parentSessionId: "sess-1", childSessionId: "child-1", status: "running" }];
        const scoped = opts?.sessionId && opts.sessionId !== "all"
          ? all.filter((a) => a.parentSessionId === opts.sessionId)
          : all;
        return opts?.activeOnly ? scoped.filter((a) => a.status === "running") : scoped;
      },
      message: async () => {
        sideEffects.push("agents.message");
        return { ok: true };
      },
      stop: async () => {
        sideEffects.push("agents.stop");
        return { ok: true };
      },
      stopAll: async () => {
        sideEffects.push("agents.stopAll");
        return { stoppedCount: 1 };
      },
      kill: async () => {
        sideEffects.push("agents.kill");
        return { ok: true };
      },
      killAll: async () => {
        sideEffects.push("agents.killAll");
        return { killedCount: 1, agents: [] };
      },
      redispatch: async () => {
        sideEffects.push("agents.redispatch");
        return { ok: true };
      },
      notifyLead: async () => {
        sideEffects.push("agents.tellLead");
        return { ok: true };
      },
      spawn: async () => {
        sideEffects.push("agents.spawn");
        return { agents: [] };
      },
      switchModel: async (_id: string, _model: string, opts?: { continueTurn?: boolean }) => {
        sideEffects.push(`agents.switchModel:${opts?.continueTurn ? "continue" : "config"}`);
        return { id: "ag-1" };
      },
      handleIsolation: async (_id: string, action: string) => {
        sideEffects.push(`agents.isolation:${action}`);
        return { ok: true, action };
      },
      inspectIsolationDiff: async () => {
        sideEffects.push("agents.isolation:diff");
        return { diff: "" };
      },
    },
    userShell: {
      runShell: async (input: { includeInContext?: boolean; autoContinue?: boolean }) => {
        sideEffects.push(`session.runShell:${input.includeInContext || input.autoContinue ? "ctx" : "local"}`);
        return { ok: true, runId: "sh-1", status: "completed", output: "" };
      },
      setContextVisibility: async (input: { includeInContext: boolean }) => {
        sideEffects.push(`session.setShellContext:${input.includeInContext}`);
        return { ok: true, includeInContext: input.includeInContext, sentToModel: false };
      },
    },
    automations: {
      createReminder: async (input: { sessionId: string; prompt: string }) => {
        sideEffects.push("session.reminder.add");
        return {
          id: "rem-1",
          name: "rem",
          enabled: true,
          ownerSessionId: input.sessionId,
          trigger: { kind: "once", at: harness.clock + 300_000 },
          action: { kind: "prompt", prompt: input.prompt },
          state: { nextRunAt: harness.clock + 300_000 },
          createdAt: harness.clock,
          updatedAt: harness.clock,
        };
      },
      listReminders: () => [],
      cancelReminder: async () => {
        sideEffects.push("session.reminder.cancel");
        return true;
      },
    },
    teams: {
      getRun: (id: string) =>
        id === "tr-managed"
          ? { id: "tr-managed", parentSessionId: "sess-1", status: "running", currentStepIndex: 0, steps: [] }
          : id === "tr-unmanaged"
            ? { id: "tr-unmanaged", parentSessionId: "sess-unmanaged", status: "running", currentStepIndex: 0, steps: [] }
            : undefined,
      advanceStep: async () => {
        sideEffects.push("team.advance");
        return { id: "tr-managed", status: "running" };
      },
      passGate: async () => {
        sideEffects.push("team.gate.pass");
        return { id: "tr-managed", status: "running" };
      },
      blockGate: async () => {
        sideEffects.push("team.gate.block");
        return { id: "tr-managed", status: "blocked" };
      },
      abortRun: async () => {
        sideEffects.push("team.abort");
        return { id: "tr-managed", status: "aborted" };
      },
      startRun: async () => {
        sideEffects.push("team.start");
        return { id: "tr-new", status: "running" };
      },
    },
  } as unknown as RpcContext;

  kernel.services.register("bashJobs", {
    killJob: () => {
      sideEffects.push("session.job.kill");
      return { id: "bg_1", status: "killed" };
    },
  } as never);

  registerAutopilotRpcCommands(rpcCtx);
  registerSessionRpcCommands(rpcCtx);
  registerPlanRpcCommands(rpcCtx);
  registerReminderRpcCommands(rpcCtx);
  registerAgentsRpcCommands(rpcCtx);
  registerTeamRpcCommands(rpcCtx);
  registerUnattendedRpcCommands(rpcCtx);

  return harness;
}

const CLI_CALLER: CallerContext = { kind: "local", surface: "cli" };
const REMOTE_CLI_CALLER: CallerContext = { kind: "remote", platform: "cli" } as CallerContext;
const DESKTOP_CALLER: CallerContext = { kind: "local", surface: "desktop-ui" };
const MOBILE_CALLER: CallerContext = { kind: "remote", platform: "ios", surface: "mobile-ui" } as CallerContext;

describe("External driver takeover", () => {
  const TIMEOUT = 10 * 60_000;

  async function external(name: string, pending: "ask" | "userOnly" | "none" = "ask") {
    const h = createHarness();
    const cwd = resolveCanonicalProjectRoot(`/tmp/ap-takeover-${name}`);
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    if (pending !== "none") {
      h.asks.push({
        askId: "ask-1",
        sessionId: "sess-1",
        title: "Question",
        fields: [],
        createdAt: h.clock,
        ...(pending === "userOnly" ? { userOnly: true } : {}),
      } as unknown as PendingAskView);
    }
    const tick = async (ms: number): Promise<string | undefined> => {
      h.clock += ms;
      await h.service.checkDriverTakeovers();
      return ((await h.service.status({ cwd })) as AutopilotStatus).driver?.id;
    };
    const takeoverNotices = () =>
      h.notifications.filter((n) => n.title.includes("took over") || n.title.includes("not responding"));
    return { h, cwd, tick, takeoverNotices };
  }

  it("takes over exactly at the timeout, once, and invalidates the old epoch", async () => {
    const { h, cwd, tick, takeoverNotices } = await external("due");
    expect(await tick(TIMEOUT - 1)).toBe("external");
    expect(await tick(1)).toBe("secretary");
    await tick(TIMEOUT);
    const status = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(status.driverEpoch).toBe(2);
    expect(status.driverTakeovers).toHaveLength(1);
    expect(takeoverNotices()).toHaveLength(1);
    await expect(h.service.heartbeat({ cwd, driverEpoch: 1 })).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_SUPERSEDED",
    });
    const { events } = await h.service.events({ cwd, after: 0, limit: 100 });
    expect(
      events.filter((e) => e.kind === "ask_pending" && e.payload?.replayed === true),
    ).toHaveLength(1);
  });

  it("keeps a driver that reports it is still working", async () => {
    const { h, cwd, tick } = await external("heartbeat");
    for (let i = 0; i < 3; i += 1) {
      expect(await tick(TIMEOUT - 1)).toBe("external");
      await h.service.heartbeat({ cwd, driverEpoch: 1 });
    }
    expect(await tick(TIMEOUT)).toBe("secretary");
  });

  it("ignores user-only items and an idle wait with nothing pending", async () => {
    for (const pending of ["userOnly", "none"] as const) {
      const { tick, takeoverNotices } = await external(`quiet-${pending}`, pending);
      expect(await tick(TIMEOUT * 3)).toBe("external");
      expect(takeoverNotices()).toHaveLength(0);
    }
  });

  it("does not count a wait that only times out as activity", async () => {
    const { h, cwd, tick } = await external("dead");
    const waiting = h.service.nextEvent({
      cwd,
      after: 1_000_000,
      driverEpoch: 1,
      enforceDriverEpoch: true,
      timeoutMs: 50,
    });
    h.clock += TIMEOUT;
    await waiting;
    expect(await tick(0)).toBe("secretary");
  });

  it("keeps the delivered cursor across a Core restart and does not send an event twice", async () => {
    const { h, cwd } = await external("cursor");
    const wait = (after: number) =>
      h.service.nextEvent({ cwd, after, driverEpoch: 1, enforceDriverEpoch: true, timeoutMs: 20 });
    const delivered = await wait(0);
    expect(delivered.events.length).toBeGreaterThan(0);

    const restarted = await h.restartService();
    const run = (await h.store.listRuns()).find((r) => r.cwd === cwd);
    expect(run?.driverWatch?.cursor).toBe(delivered.cursor);

    const again = await restarted.nextEvent({
      cwd,
      after: run!.driverWatch!.cursor!,
      driverEpoch: 1,
      enforceDriverEpoch: true,
      timeoutMs: 20,
    });
    const seen = new Set(delivered.events.map((event) => event.seq));
    expect(again.events.filter((event) => seen.has(event.seq))).toEqual([]);
  });

  it("starts the full timeout again after a Core restart", async () => {
    const { h, tick } = await external("restart");
    h.clock += TIMEOUT * 2;
    await h.restartService();
    expect(await tick(TIMEOUT - 1)).toBe("external");
    expect(await tick(1)).toBe("secretary");
  });

  it("keeps the driver and notifies once while the secretary is unavailable", async () => {
    const { h, tick, takeoverNotices } = await external("nosecretary");
    h.disableSecretary();
    expect(await tick(TIMEOUT)).toBe("external");
    expect(await tick(TIMEOUT)).toBe("external");
    expect(takeoverNotices()).toHaveLength(1);
    h.asks.length = 0;
    await tick(1);
    h.asks.push({
      askId: "ask-2",
      sessionId: "sess-1",
      title: "Again",
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView);
    await tick(TIMEOUT);
    expect(takeoverNotices()).toHaveLength(2);
  });

  it("does nothing when disabled or when the user chose manual review", async () => {
    const off = await external("off");
    off.h.config.driverTakeover = { enabled: false, timeoutMinutes: 10 };
    expect(await off.tick(TIMEOUT * 2)).toBe("external");

    const manual = await external("manual");
    await manual.h.service.switchDriver({ cwd: manual.cwd, driver: "human" });
    expect(await manual.tick(TIMEOUT * 2)).toBe("human");
  });

  it("lets the former driver take the run back explicitly", async () => {
    const { h, cwd, tick } = await external("return");
    await tick(TIMEOUT);
    await h.service.switchDriver({ cwd, driver: "external" });
    await expect(h.service.heartbeat({ cwd, driverEpoch: 3 })).resolves.toMatchObject({
      driverEpoch: 3,
    });
    expect(await tick(TIMEOUT - 1)).toBe("external");
  });
});

describe("Autopilot driver switch, epoch guard, multi-wait, maxTotalRunning, startedAt", () => {
  const harnesses: Harness[] = [];
  afterEach(() => {
    while (harnesses.length > 0) harnesses.pop()!.service.dispose();
  });

  function setup(opts?: Parameters<typeof createHarness>[0]): Harness {
    const h = createHarness(opts);
    harnesses.push(h);
    return h;
  }

  it("refuses to select the secretary driver while the secretary is disabled", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-sec-off-select");
    h.disableSecretary();

    expect(h.service.listDrivers().map((d) => d.id)).not.toContain("secretary");
    await expect(
      h.service.start({ cwd, ids: ["local:1"], driver: "secretary" }),
    ).rejects.toMatchObject({ code: "AUTOPILOT_UNKNOWN_DRIVER" });

    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    await expect(h.service.switchDriver({ cwd, driver: "secretary" })).rejects.toMatchObject({
      code: "AUTOPILOT_UNKNOWN_DRIVER",
    });
    await expect(h.service.start({ cwd, driver: "secretary" })).rejects.toMatchObject({
      code: "AUTOPILOT_UNKNOWN_DRIVER",
    });
    expect(((await h.service.status({ cwd })) as AutopilotStatus).driver?.id).toBe("external");
  });

  it("keeps events of a project driven by the disabled secretary and hands them to the next driver", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-sec-off-running");
    await h.service.start({ cwd, ids: ["local:1"], driver: "secretary" });
    h.disableSecretary();
    const ask = {
      askId: "ask-1",
      sessionId: "sess-1",
      title: "Question",
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView;
    h.asks.push(ask);
    h.kernel.events.emit(SESSION_ASK_REQUEST_TOPIC, ask);
    // The undeliverable event raises a visible notice before anyone switches.
    await vi.waitFor(() =>
      expect(h.notifications.some((n) => n.message.includes("secretary"))).toBe(true),
    );
    h.unattendedCalls.length = 0;

    const res = await h.service.switchDriver({ cwd, driver: "human" });

    expect(res.ok).toBe(true);
    // The missing secretary must not be replaced by unattended's detach hook.
    expect(h.unattendedCalls).toEqual([]);
    expect(
      h.store.events.some(
        (e) =>
          e.kind === "ask_pending" &&
          e.payload?.pendingId === "ask:ask-1" &&
          e.payload?.replayed === true,
      ),
    ).toBe(true);
  });

  it("switches driver A -> B without interrupting sessions, preserves item states, updates metadata, suppresses unattended takeover, and handles same-id switch", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-switch-a");
    const hookOrder: string[] = [];

    h.registerDriver({
      id: "driver-a",
      label: "Driver A",
      description: "A",
      onAttach: () => {
        hookOrder.push("A:attach");
      },
      onSessionAttached: ({ sessionId }) => {
        hookOrder.push(`A:session:${sessionId}`);
      },
      onDetach: ({ reason }) => {
        hookOrder.push(`A:detach:${reason}`);
      },
    });
    h.registerDriver({
      id: "driver-b",
      label: "Driver B",
      description: "B",
      onAttach: () => {
        hookOrder.push("B:attach");
      },
      onSessionAttached: ({ sessionId }) => {
        hookOrder.push(`B:session:${sessionId}`);
      },
      onDetach: ({ reason }) => {
        hookOrder.push(`B:detach:${reason}`);
      },
    });

    const started = await h.service.start({
      cwd,
      ids: ["local:1", "local:2"],
      driver: "driver-a",
      driverLabel: "Alpha",
    });
    expect(started.driverEpoch).toBe(1);
    expect(started.driver).toEqual({ id: "driver-a", label: "Alpha" });
    hookOrder.length = 0;

    const switched = await h.service.switchDriver({
      cwd,
      driver: "driver-b",
      driverLabel: "Beta",
    });
    expect(switched.ok).toBe(true);
    expect(switched.succeeded).toBe(1);
    expect(switched.failed).toBe(0);
    const r = switched.results[0]!;
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.previousDriver).toEqual({ id: "driver-a", label: "Alpha" });
    expect(r.driver).toEqual({ id: "driver-b", label: "Beta" });
    expect(r.driverEpoch).toBe(2);
    expect(r.items).toHaveLength(2);
    expect(r.items.every((i) => i.state === "running")).toBe(true);
    expect(hookOrder).toEqual([
      "A:detach:driver_switched",
      "B:attach",
      "B:session:sess-1",
      "B:session:sess-2",
    ]);
    expect(h.sessions.get("sess-1")?.metadata?.autopilot).toEqual({
      projectCwd: cwd,
      batch: 1,
      driverId: "driver-b",
      driverLabel: "Beta",
    });

    // Switch to unattended, then same-id switch unattended -> unattended.
    // Must detach BEFORE attach so solo unattended stays ON and items stay running.
    await h.service.switchDriver({ cwd, driver: "unattended", driverLabel: "U1" });
    h.unattendedCalls.length = 0;
    const sameId = await h.service.switchDriver({
      cwd,
      driver: "unattended",
      driverLabel: "U2",
    });
    expect(sameId.ok).toBe(true);
    expect(h.unattendedCalls).toEqual([
      { scope: "sess-1", on: false },
      { scope: "sess-2", on: false },
      { scope: "sess-1", on: true },
      { scope: "sess-2", on: true },
    ]);
    // Give any stray scheduled tasks a turn to settle.
    await new Promise((r2) => setTimeout(r2, 10));
    const st = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(st.items.every((i) => i.state === "running")).toBe(true);
    expect(st.driverEpoch).toBe(4);
    expect(st.driver).toEqual({ id: "unattended", label: "U2" });
  });

  it("start on enabled run with different driver id or label returns alreadyRunning without switching", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-already-running");
    await h.service.start({
      cwd,
      ids: ["local:1"],
      driver: "external",
      driverLabel: "Antigravity",
    });

    const diffId = (await h.service.start({
      cwd,
      ids: ["local:1"],
      driver: "human",
    })) as AutopilotStartResult;
    expect(diffId.alreadyRunning).toBe(true);
    expect(diffId.driverSwitched).toBe(false);
    expect(diffId.driver).toEqual({ id: "external", label: "Antigravity" });
    expect(diffId.switchCommand).toContain("mira autopilot switch-driver");
    expect(diffId.switchCommand).toContain("--driver human");
    expect(diffId.message).toBeTruthy();

    const diffLabel = (await h.service.start({
      cwd,
      ids: ["local:1"],
      driver: "external",
      driverLabel: "Claude Code",
    })) as AutopilotStartResult;
    expect(diffLabel.alreadyRunning).toBe(true);
    expect(diffLabel.driverSwitched).toBe(false);
    expect(diffLabel.switchCommand).toContain("--driverLabel 'Claude Code'");

    // Same driver + label returns normal status without alreadyRunning flag.
    const same = (await h.service.start({
      cwd,
      ids: ["local:1"],
      driver: "external",
      driverLabel: "Antigravity",
    })) as AutopilotStartResult;
    expect(same.alreadyRunning).toBeUndefined();
  });

  it("enforces driverEpoch on every guarded command for CLI callers while exempting UI/in-process and preserving userOnly", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-epoch-guard");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const sid = "sess-1";
    const childId = "child-1";
    h.setSession({
      id: childId,
      parentSessionId: sid,
      cwd,
      projectCwd: cwd,
      status: "running",
      createdAt: h.clock,
      lastActiveAt: h.clock,
    } as SessionSummary);
    h.asks.push({
      askId: "ask-1",
      sessionId: childId,
      title: "Pick one",
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView);
    h.approvals.push({
      id: "apr-1" as never,
      sessionId: sid,
      action: "tool",
      detail: { userOnly: true },
      createdAt: h.clock,
    } as unknown as PendingApprovalRecord);

    // Before first switch: missing epoch is ALLOWED for CLI.
    const preOk = await h.commands.get("autopilot.set-target")!.handler(
      { cwd, target: 5 },
      CLI_CALLER,
    );
    expect((preOk as AutopilotStatus).progress.target).toBe(5);

    // Switch driver -> epoch becomes 2, driverSwitched becomes true.
    await h.service.switchDriver({ cwd, driver: "human" });

    const guardedCalls: Array<{ cmd: string; params: Record<string, unknown> }> = [
      { cmd: "autopilot.advance", params: { cwd, driverEpoch: 1 } },
      { cmd: "autopilot.stop", params: { cwd, driverEpoch: 1 } },
      { cmd: "autopilot.resume", params: { cwd, driverEpoch: 1 } },
      { cmd: "autopilot.clear-scope", params: { cwd, driverEpoch: 1 } },
      { cmd: "autopilot.set-target", params: { cwd, target: 6, driverEpoch: 1 } },
      { cmd: "autopilot.prompt", params: { sessionId: sid, text: "hi", driverEpoch: 1 } },
      { cmd: "autopilot.complete", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "autopilot.takeover", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "autopilot.adopt", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "session.answer", params: { sessionId: childId, askId: "ask-1", answers: {}, driverEpoch: 1 } },
      { cmd: "session.respond", params: { sessionId: sid, requestId: "apr-1", kind: "deny", driverEpoch: 1 } },
      { cmd: "session.prompt", params: { sessionId: sid, text: "hello", driverEpoch: 1 } },
    ];

    for (const { cmd, params } of guardedCalls) {
      let caught: unknown;
      try {
        await h.commands.get(cmd)!.handler(params, CLI_CALLER);
      } catch (err) {
        caught = err;
      }
      expect(caught, `${cmd} should reject old epoch`).toBeInstanceOf(AppError);
      const appErr = caught as AppError;
      expect(appErr.code).toBe("AUTOPILOT_DRIVER_SUPERSEDED");
      expect(appErr.rpcCode).toBe(-32054);
      expect(appErr.data).toMatchObject({
        cwd,
        driver: { id: "human" },
        driverEpoch: 2,
        yourEpoch: 1,
      });
    }

    // Remote CLI caller with missing epoch is ALSO rejected after first switch.
    await expect(
      h.commands.get("autopilot.set-target")!.handler({ cwd, target: 6 }, REMOTE_CLI_CALLER),
    ).rejects.toMatchObject({ code: "AUTOPILOT_DRIVER_SUPERSEDED", rpcCode: -32054 });

    // userOnly check still applies unchanged (even with current epoch!).
    await expect(
      h.commands.get("session.respond")!.handler(
        { sessionId: sid, requestId: "apr-1", kind: "allow", driverEpoch: 2 },
        CLI_CALLER,
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_USER_ONLY", rpcCode: -32010 });

    // Desktop UI, Mobile UI, and in-process calls are EXEMPT from epoch guard.
    await expect(
      h.commands.get("autopilot.set-target")!.handler({ cwd, target: 7, driverEpoch: 1 }, DESKTOP_CALLER),
    ).resolves.toMatchObject({ progress: { target: 7 } });
    await expect(
      h.commands.get("autopilot.set-target")!.handler({ cwd, target: 8, driverEpoch: 1 }, MOBILE_CALLER),
    ).resolves.toMatchObject({ progress: { target: 8 } });
    await expect(
      h.commands.get("autopilot.set-target")!.handler({ cwd, target: 9, driverEpoch: 1 }),
    ).resolves.toMatchObject({ progress: { target: 9 } });

    // Restarting via stop + start bumps epoch monotonically and resets driverSwitched.
    await h.service.stop({ cwd });
    const restarted = await h.service.start({ cwd, ids: ["local:2"], driver: "external" });
    expect(restarted.driverEpoch).toBe(3);
    // Missing epoch allowed again before a switch in the NEW run.
    await expect(
      h.commands.get("autopilot.set-target")!.handler({ cwd, target: 5 }, CLI_CALLER),
    ).resolves.toMatchObject({ progress: { target: 5 } });
    // Old epoch from previous run is still rejected!
    await expect(
      h.commands.get("autopilot.set-target")!.handler({ cwd, target: 5, driverEpoch: 2 }, CLI_CALLER),
    ).rejects.toMatchObject({ code: "AUTOPILOT_DRIVER_SUPERSEDED", rpcCode: -32054 });
  });

  it("wakes blocked CLI waiters immediately with superseded regardless of filter, while keeping UI/in-process waiters open", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-waiter-sup");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });

    const cliWaiter = h.service.nextEvent({
      cwd,
      after: 999,
      kinds: ["session_failed"],
      timeoutMs: 5_000,
      driverEpoch: 1,
      enforceDriverEpoch: true,
    });
    const uiWaiter = h.service.nextEvent({
      cwd,
      after: 0,
      kinds: ["driver_changed"],
      timeoutMs: 5_000,
      enforceDriverEpoch: false,
    });

    await new Promise((r) => setTimeout(r, 10));
    await h.service.switchDriver({ cwd, driver: "human", driverLabel: "Human Lead" });

    const cliRes = await cliWaiter;
    expect(cliRes.events).toEqual([]);
    expect(cliRes.timedOut).toBe(false);
    expect(cliRes.superseded).toEqual({
      driver: { id: "human", label: "Human Lead" },
      driverEpoch: 2,
    });

    const uiRes = await uiWaiter;
    expect(uiRes.superseded).toBeUndefined();
    expect(uiRes.events.some((e) => e.kind === "driver_changed")).toBe(true);
  });

  it("serializes concurrent switches on one project so each gets its own epoch and only the last is current", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-concurrent-switch");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });

    const [s1, s2, s3] = await Promise.all([
      h.service.switchDriver({ cwd, driver: "external", driverLabel: "D1" }),
      h.service.switchDriver({ cwd, driver: "human", driverLabel: "D2" }),
      h.service.switchDriver({ cwd, driver: "secretary", driverLabel: "D3" }),
    ]);

    const epochs = [s1, s2, s3].map((s) => (s.results[0]!.ok ? s.results[0]!.driverEpoch : -1));
    expect(epochs).toEqual([2, 3, 4]);
    const finalStatus = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(finalStatus.driverEpoch).toBe(4);
    expect(finalStatus.driver).toEqual({ id: "secretary", label: "D3" });
  });

  it("rolls back on onAttach, onSessionAttached, and persist failures without marking items failed, and notifies when rollback also fails", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-rollback");
    const calls: string[] = [];
    let failOldReattach = false;

    h.registerDriver({
      id: "stable",
      label: "Stable",
      description: "stable",
      onAttach: () => {
        calls.push("stable:attach");
        if (failOldReattach) throw new Error("reattach boom");
      },
      onSessionAttached: ({ sessionId }) => {
        calls.push(`stable:session:${sessionId}`);
      },
      onDetach: ({ reason }) => {
        calls.push(`stable:detach:${reason}`);
      },
    });
    h.registerDriver({
      id: "bad-attach",
      label: "Bad Attach",
      description: "bad",
      onAttach: () => {
        calls.push("bad-attach:attach");
        throw new Error("attach failed");
      },
      onDetach: ({ reason }) => {
        calls.push(`bad-attach:detach:${reason}`);
      },
    });
    h.registerDriver({
      id: "bad-session",
      label: "Bad Session",
      description: "bad",
      onAttach: () => {
        calls.push("bad-session:attach");
      },
      onSessionAttached: () => {
        calls.push("bad-session:session");
        throw new Error("session attach failed");
      },
      onDetach: ({ reason }) => {
        calls.push(`bad-session:detach:${reason}`);
      },
    });

    await h.service.start({ cwd, ids: ["local:1"], driver: "stable" });
    calls.length = 0;

    // 1. onAttach throws.
    const res1 = await h.service.switchDriver({ cwd, driver: "bad-attach" });
    expect(res1.ok).toBe(false);
    expect(res1.results[0]).toMatchObject({
      cwd,
      ok: false,
      error: { code: "AUTOPILOT_DRIVER_SWITCH_FAILED" },
      driver: { id: "stable", label: "Stable" },
      driverEpoch: 1,
    });
    if (!res1.results[0]!.ok) {
      expect(res1.results[0]!.error.message).toContain("Stable");
      expect(res1.results[0]!.error.message).not.toContain("attach failed");
    }
    expect(calls).toContain("bad-attach:detach:driver_switch_rollback");
    expect(calls).toContain("stable:attach");
    expect(calls).toContain("stable:session:sess-1");
    expect(((await h.service.status({ cwd })) as AutopilotStatus).items[0]!.state).toBe("running");

    // 2. onSessionAttached throws.
    calls.length = 0;
    const res2 = await h.service.switchDriver({ cwd, driver: "bad-session" });
    expect(res2.ok).toBe(false);
    if (!res2.results[0]!.ok) {
      expect(res2.results[0]!.error.code).toBe("AUTOPILOT_DRIVER_SWITCH_FAILED");
      expect(res2.results[0]!.error.message).toContain("Stable");
      expect(res2.results[0]!.error.message).not.toContain("session attach failed");
    }
    expect(calls).toContain("bad-session:detach:driver_switch_rollback");
    expect(calls).toContain("stable:attach");
    expect(((await h.service.status({ cwd })) as AutopilotStatus).driverEpoch).toBe(1);
    expect(((await h.service.status({ cwd })) as AutopilotStatus).items[0]!.state).toBe("running");

    // 3. Persistence throws -> rollback restores metadata and keeps old driver/epoch.
    h.store.failNextSaveRun = new Error("disk full");
    const res3 = await h.service.switchDriver({ cwd, driver: "external", driverLabel: "Ext" });
    expect(res3.ok).toBe(false);
    if (!res3.results[0]!.ok) {
      expect(res3.results[0]!.error.code).toBe("AUTOPILOT_DRIVER_SWITCH_FAILED");
      expect(res3.results[0]!.error.message).toContain("Stable");
      expect(res3.results[0]!.error.message).not.toContain("disk full");
    }
    expect(h.sessions.get("sess-1")?.metadata?.autopilot).toMatchObject({ driverId: "stable" });
    expect(((await h.service.status({ cwd })) as AutopilotStatus).driverEpoch).toBe(1);

    // 4. Rollback reattach throws -> still keep old driver recorded AND notify!
    failOldReattach = true;
    h.notifications.length = 0;
    const res4 = await h.service.switchDriver({ cwd, driver: "bad-attach" });
    expect(res4.ok).toBe(false);
    expect(((await h.service.status({ cwd })) as AutopilotStatus).driver.id).toBe("stable");
    expect(h.notifications.some((n) => n.level === "error")).toBe(true);

    // 5. Unexpected error outside switch hooks -> INTERNAL_ERROR.
    const origGetSession = h.sessions.get.bind(h.sessions);
    vi.spyOn(h.sessions, "get").mockImplementationOnce(() => {
      throw new Error("unexpected boom");
    });
    const res5 = await h.service.switchDriver({ cwd, driver: "external" });
    expect(res5.ok).toBe(false);
    if (!res5.results[0]!.ok) {
      expect(res5.results[0]!.error.code).toBe("INTERNAL_ERROR");
      expect(res5.results[0]!.error.message).not.toContain("unexpected boom");
    }
    expect(origGetSession("sess-1")).toBeDefined();
    vi.restoreAllMocks();
  });

  it("re-emits unresolved asks (including descendants), userOnly approvals, blocked sessions, and pending batch approvals with stable pendingId", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-replay");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const sid = "sess-1";
    const childId = "child-1";
    h.setSession({
      id: childId,
      parentSessionId: sid,
      cwd,
      projectCwd: cwd,
      status: "running",
      createdAt: h.clock,
      lastActiveAt: h.clock,
    } as SessionSummary);
    h.asks.push({
      askId: "ask-child",
      sessionId: childId,
      title: "Child Q",
      userOnly: true,
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView);
    h.approvals.push({
      id: "apr-1" as never,
      sessionId: sid,
      action: "danger",
      detail: { userOnly: true },
      createdAt: h.clock,
    } as unknown as PendingApprovalRecord);

    // Mark session blocked outcome.
    const blockedOutcome = {
      state: "blocked" as const,
      summary: "Need schema",
      source: "reported" as const,
      updatedAt: h.clock,
    };
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: sid,
      outcome: blockedOutcome,
    });
    h.setSession({
      ...h.sessions.get(sid)!,
      outcome: blockedOutcome,
    } as SessionSummary);
    await new Promise((r) => setTimeout(r, 10));

    const switched = await h.service.switchDriver({ cwd, driver: "human" });
    const res = switched.results[0]!;
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const pendingIds = res.pending.map((p) => p.pendingId);
    expect(pendingIds).toContain("ask:ask-child");
    expect(pendingIds).toContain("approval:apr-1");
    expect(pendingIds).toContain(`blocked:${sid}`);
    expect(res.pending.find((p) => p.pendingId === "ask:ask-child")?.payload.userOnly).toBe(true);
    expect(res.pending.find((p) => p.pendingId === "approval:apr-1")?.payload.userOnly).toBe(true);

    // Returned cursor is BEFORE driver_changed and re-emitted events.
    const replay = await h.service.nextEvent({
      cwd,
      after: res.cursor,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 100,
    });
    expect(replay.events[0]?.kind).toBe("driver_changed");
    const replayedPending = replay.events.filter((e) => e.payload?.replayed === true);
    expect(replayedPending.map((e) => e.payload?.pendingId)).toEqual(
      expect.arrayContaining(["ask:ask-child", "approval:apr-1", `blocked:${sid}`]),
    );
  });

  it("handles multi-project switch with dedupe and partial failure, and throws AUTOPILOT_NOT_RUNNING when all has none", async () => {
    const h = setup();
    await expect(
      h.service.switchDriver({ all: true, driver: "human" }),
    ).rejects.toMatchObject({ code: "AUTOPILOT_NOT_RUNNING", rpcCode: -32050 });

    const cwdA = resolveCanonicalProjectRoot("/tmp/ap-multi-a");
    const cwdB = resolveCanonicalProjectRoot("/tmp/ap-multi-b");
    await h.service.start({ cwd: cwdA, ids: ["local:1"], driver: "external" });

    const partial: AutopilotSwitchDriverResult = await h.service.switchDriver({
      cwds: [cwdA, `${cwdA}/`, cwdB],
      driver: "human",
    });
    expect(partial.ok).toBe(false);
    expect(partial.succeeded).toBe(1);
    expect(partial.failed).toBe(1);
    expect(partial.results).toHaveLength(2);
    expect(partial.results.find((r) => r.cwd === cwdA)?.ok).toBe(true);
    expect(partial.results.find((r) => r.cwd === cwdB)?.ok).toBe(false);
    expect(((await h.service.status({ cwd: cwdA })) as AutopilotStatus).driver.id).toBe("human");
  });

  it("fixes events() truncation cursor, nextEvent live wake cursor, and multi-project wait without losing events", async () => {
    const h = setup();
    const cwdA = resolveCanonicalProjectRoot("/tmp/ap-cursor-a");
    const cwdB = resolveCanonicalProjectRoot("/tmp/ap-cursor-b");
    await h.service.start({ cwd: cwdA, ids: ["local:1"], driver: "external" });
    await h.service.start({ cwd: cwdB, ids: ["local:2"], driver: "external" });

    // Append 3 events to A and query with limit=1 -> cursor must stop at first event seq.
    const e1 = await h.store.appendEvent({
      cwd: cwdA,
      kind: "ask_pending",
      actionable: true,
      batch: 1,
      createdAt: h.clock,
    });
    const e2 = await h.store.appendEvent({
      cwd: cwdA,
      kind: "ask_pending",
      actionable: true,
      batch: 1,
      createdAt: h.clock,
    });
    await h.store.appendEvent({
      cwd: cwdA,
      kind: "ask_pending",
      actionable: true,
      batch: 1,
      createdAt: h.clock,
    });
    const page1 = await h.service.events({
      cwd: cwdA,
      after: 0,
      actionableOnly: true,
      limit: 1,
    });
    expect(page1.events).toHaveLength(1);
    expect(page1.cursor).toBe(e1.seq);
    const page2 = await h.service.events({
      cwd: cwdA,
      after: page1.cursor,
      actionableOnly: true,
      limit: 1,
    });
    expect(page2.events[0]?.seq).toBe(e2.seq);

    const startCursorA = await h.store.latestEventSeq(cwdA);
    const startCursorB = await h.store.latestEventSeq(cwdB);

    // Multi-project wait receives events emitted together in both A and B.
    const multiWait = h.service.nextEventsMulti({
      all: true,
      cursors: { [cwdA]: startCursorA, [cwdB]: startCursorB },
      actionableOnly: true,
      timeoutMs: 3_000,
    });
    await new Promise((r) => setTimeout(r, 15));
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "blocked", summary: "A blocked", source: "explicit" },
    });
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-2",
      outcome: { state: "blocked", summary: "B blocked", source: "explicit" },
    });
    const multiRes = await multiWait;
    expect(multiRes.timedOut).toBe(false);
    expect(multiRes.projects.map((p) => p.cwd).sort()).toEqual([cwdA, cwdB].sort());
    expect(multiRes.active).toBe(2);

    // Stopped project included via cursors in `all` mode still delivers stop, active decreases.
    await h.service.stop({ cwd: cwdA });
    const afterStop = await h.service.nextEventsMulti({
      all: true,
      cursors: { [cwdA]: multiRes.cursors[cwdA]!, [cwdB]: multiRes.cursors[cwdB]! },
      actionableOnly: true,
      timeoutMs: 200,
    });
    expect(afterStop.projects.some((p) => p.cwd === cwdA && p.events.some((e) => e.kind === "autopilot_stopped"))).toBe(true);
    expect(afterStop.active).toBe(1);

    // Live wake cursor race: event emitted between live wake and status() must NOT be skipped.
    const beforeRace = await h.store.latestEventSeq(cwdB);
    const liveWait = h.service.nextEvent({
      cwd: cwdB,
      after: beforeRace,
      actionableOnly: true,
      timeoutMs: 3_000,
    });
    await new Promise((r) => setTimeout(r, 10));
    const origStatus = h.service.status.bind(h.service);
    let injected = false;
    vi.spyOn(h.service, "status").mockImplementation(async (arg) => {
      if (!injected) {
        injected = true;
        await h.store.appendEvent({
          cwd: cwdB,
          kind: "ask_pending",
          actionable: true,
          batch: 1,
          createdAt: h.clock,
        });
      }
      return origStatus(arg);
    });
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-2",
      outcome: { state: "blocked", summary: "first", source: "explicit", updatedAt: h.clock },
    });
    const firstWake = await liveWait;
    vi.restoreAllMocks();
    expect(firstWake.events).toHaveLength(1);
    const followUp = await h.service.events({
      cwd: cwdB,
      after: firstWake.cursor,
      actionableOnly: true,
    });
    expect(followUp.events.some((e) => e.kind === "ask_pending")).toBe(true);
  });

  it("caps queue-hold allow-one path under maxTotalRunning and refills when a userOnly wait frees a slot", async () => {
    const h = setup({
      queueHoldAt: 1,
      getAgentQueue: () => ({ queued: 5, inUse: 1, limit: 1 }),
    });
    h.config.maxTotalRunning = 1;
    const cwdA = resolveCanonicalProjectRoot("/tmp/ap-qcap-a");
    const cwdB = resolveCanonicalProjectRoot("/tmp/ap-qcap-b");
    await h.service.start({ cwd: cwdA, ids: ["local:1"], driver: "external", mode: "rolling" });
    await h.service.start({ cwd: cwdB, ids: ["local:2"], driver: "external", mode: "rolling" });

    // Even with queue-hold "always allow one", project B must NOT exceed maxTotalRunning=1.
    expect(((await h.service.status({ cwd: cwdA })) as AutopilotStatus).progress.running).toBe(1);
    expect(((await h.service.status({ cwd: cwdB })) as AutopilotStatus).progress.running).toBe(0);
    expect(((await h.service.status({ cwd: cwdB })) as AutopilotStatus).enabled).toBe(true);

    // Put project A's running item into a live userOnly ask wait -> frees a slot -> B refills!
    h.asks.push({
      askId: "ask-u1",
      sessionId: "sess-1",
      title: "Need human",
      userOnly: true,
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView);
    h.kernel.events.emit("session.ask.request", {
      sessionId: "sess-1",
      askId: "ask-u1",
      title: "Need human",
      userOnly: true,
      createdAt: h.clock,
    });
    await new Promise((r) => setTimeout(r, 30));
    const stA = (await h.service.status({ cwd: cwdA })) as AutopilotStatus;
    const stB = (await h.service.status({ cwd: cwdB })) as AutopilotStatus;
    expect(stA.progress.awaitingUser).toBe(1);
    expect(stA.progress.running).toBe(0);
    expect(stB.progress.running).toBe(1);
  });

  it("settles already-pending non-userOnly approval when switching to solo unattended driver", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-unatt-switch");
    const responded: Array<{ sessionId: string; requestId: string; kind: string }> = [];
    const realUnattended = new UnattendedService(
      h.kernel,
      {
        getSession: (id: string) => h.sessions.get(id),
        listSessions: () => [...h.sessions.values()],
        listPendingApprovals: (sid?: string) =>
          sid ? h.approvals.filter((a) => a.sessionId === sid) : [...h.approvals],
        respond: async (sessionId: string, requestId: string, decision: { kind: string }) => {
          responded.push({ sessionId, requestId, kind: decision.kind });
          const idx = h.approvals.findIndex((a) => String(a.id) === String(requestId));
          if (idx >= 0) h.approvals.splice(idx, 1);
        },
        getAllowedWriteRoots: () => [],
        getSessionBranches: () => [],
      } as never,
      { now: () => h.clock },
    );
    h.registerDriver({
      id: "unattended-real",
      label: "Real Unattended",
      description: "test",
      onSessionAttached: async (ctx) => {
        await realUnattended.set({ scope: ctx.sessionId, on: true });
      },
      onDetach: async (ctx) => {
        for (const sid of ctx.runningSessionIds) {
          await realUnattended.set({ scope: sid, on: false });
        }
      },
    });
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    h.approvals.push({
      id: "apr-safe" as never,
      sessionId: "sess-1",
      action: "edit_file",
      detail: { toolName: "edit_file", input: { path: "README.md" } },
      createdAt: h.clock,
    } as unknown as PendingApprovalRecord);

    const switched = await h.service.switchDriver({ cwd, driver: "unattended-real" });
    expect(switched.ok).toBe(true);
    expect(responded).toEqual([
      { sessionId: "sess-1", requestId: "apr-safe", kind: "allow" },
    ]);
    realUnattended.dispose();
  });

  it("enforces maxTotalRunning across concurrent projects, keeps capped candidates, and refills when a slot frees or config rises", async () => {
    const h = setup();
    h.config.maxTotalRunning = 1;

    let releaseFirstDispatch!: () => void;
    let firstEntered = false;
    h.dispatchGate = async () => {
      if (!firstEntered) {
        firstEntered = true;
        await new Promise<void>((resolve) => {
          releaseFirstDispatch = resolve;
        });
      }
    };

    const cwdA = resolveCanonicalProjectRoot("/tmp/ap-cap-a");
    const cwdB = resolveCanonicalProjectRoot("/tmp/ap-cap-b");
    const pA = h.service.start({ cwd: cwdA, ids: ["local:1"], driver: "external", mode: "rolling" });
    const pB = h.service.start({ cwd: cwdB, ids: ["local:2"], driver: "external", mode: "rolling" });
    await new Promise((r) => setTimeout(r, 15));
    releaseFirstDispatch();
    await Promise.all([pA, pB]);

    // Exactly ONE project got the single global slot; the other stayed enabled and kept its candidate!
    const stA = (await h.service.status({ cwd: cwdA })) as AutopilotStatus;
    const stB = (await h.service.status({ cwd: cwdB })) as AutopilotStatus;
    expect(stA.progress.running + stB.progress.running).toBe(1);
    expect(stA.enabled).toBe(true);
    expect(stB.enabled).toBe(true);
    const capped = stA.progress.running === 0 ? stA : stB;
    expect(capped.queuedCandidates?.length).toBeGreaterThan(0);

    // Raising maxTotalRunning promptly refills the capped project!
    h.dispatchGate = undefined;
    h.config.maxTotalRunning = 2;
    h.emitConfigChanged();
    await new Promise((r) => setTimeout(r, 30));

    const stA2 = (await h.service.status({ cwd: cwdA })) as AutopilotStatus;
    const stB2 = (await h.service.status({ cwd: cwdB })) as AutopilotStatus;
    expect(stA2.progress.running + stB2.progress.running).toBe(2);
  });

  it("enforces maxTotalRunning in batch mode without settling the batch short", async () => {
    const h = setup();
    h.config.maxTotalRunning = 1;
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-cap-batch");
    const st = await h.service.start({
      cwd,
      ids: ["local:1", "local:2"],
      batchSize: 2,
      mode: "batch",
      driver: "external",
    });
    expect(st.enabled).toBe(true);
    expect(st.progress.running).toBe(1);
    expect(st.queuedCandidates?.some((c) => c.issueId === "local:2")).toBe(true);

    // Complete item 1 -> item 2 MUST be dispatched in the same batch (not settled short).
    await h.service.completeSession({ sessionId: "sess-1" });
    await new Promise((r) => setTimeout(r, 30));
    const st2 = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(st2.batch).toBe(1);
    expect(st2.items.some((i) => i.issueId === "local:2" && i.state === "running")).toBe(true);
  });

  it("persists driverEpoch, driver, and startedAt across restart and keeps first startedAt on retry/reattach while skipping skipped items", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-persist");
    h.clock = 5_000_000;
    h.dispatchResults.set("local:skip", { ok: false, skipped: true, skipReason: "path_overlap" });

    await h.service.start({ cwd, ids: ["local:1", "local:skip"], driver: "external", driverLabel: "V1" });
    h.clock = 6_000_000;
    await h.service.switchDriver({ cwd, driver: "human", driverLabel: "V2" });

    const beforeRestart = (await h.service.status({ cwd })) as AutopilotStatus;
    const runItem = beforeRestart.items.find((i) => i.issueId === "local:1")!;
    const skipItem = beforeRestart.items.find((i) => i.issueId === "local:skip")!;
    expect(runItem.startedAt).toBe(5_000_000);
    expect(skipItem.startedAt).toBeUndefined();

    // Takeover + adopt keeps first startedAt.
    h.clock = 7_000_000;
    await h.service.takeoverSession({ sessionId: "sess-1" });
    h.clock = 8_000_000;
    await h.service.adoptSession({ sessionId: "sess-1" });
    const afterAdopt = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(afterAdopt.items.find((i) => i.issueId === "local:1")?.startedAt).toBe(5_000_000);

    // Retry via handleFailureSignal (error session.updated event) keeps the same item and first startedAt.
    h.clock = 8_500_000;
    const prevSess = h.sessions.get("sess-1")!;
    const failedSess = { ...prevSess, status: "error", lastError: "transient failure" } as SessionSummary;
    h.setSession(failedSess);
    h.kernel.events.emit("session.updated", failedSess);
    await new Promise((r) => setTimeout(r, 30));
    const afterRetry = (await h.service.status({ cwd })) as AutopilotStatus;
    const retriedItem = afterRetry.items.find((i) => i.issueId === "local:1")!;
    expect(retriedItem.retries).toBe(1);
    expect(retriedItem.startedAt).toBe(5_000_000);

    // Restart service -> driver, driverEpoch, and startedAt survive.
    const restartedSvc = await h.restartService();
    const afterRestart = (await restartedSvc.status({ cwd })) as AutopilotStatus;
    expect(afterRestart.driver).toEqual({ id: "human", label: "V2" });
    expect(afterRestart.driverEpoch).toBe(2);
    expect(afterRestart.items.find((i) => i.issueId === "local:1")?.startedAt).toBe(5_000_000);

    const batches = await restartedSvc.batches({ cwd });
    expect(batches[0]?.items.find((i) => i.issueId === "local:1")?.startedAt).toBe(5_000_000);
    const batchStartedEvent = h.store.events.find((e) => e.kind === "batch_started");
    expect(batchStartedEvent).toBeDefined();
    const batchItems = batchStartedEvent?.payload?.items as Array<{ issueId: string; startedAt?: number }> | undefined;
    expect(batchItems?.[0]?.startedAt).toBe(5_000_000);
  });

  it("checks secretary tool authority: allows autopilot_stop when secretary drives or turn is user-initiated, rejects otherwise", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-sec");
    const secSessionId = "sec-1";
    const toolText = (res: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string =>
      res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

    h.setSession({
      id: secSessionId,
      runtimeId: "stub",
      permissionMode: "default",
      permissionSource: "settings",
      cwd,
      projectCwd: cwd,
      status: "running",
      createdAt: h.clock,
      lastActiveAt: h.clock,
      metadata: { role: "secretary" },
    } as SessionSummary);

    const sec = new SecretaryService({
      listCommands: () => [],
      dispatchCommand: async () => ({}),
      kernel: h.kernel,
      configService: {
        globalConfigPath: "/tmp/mira-sec-test/config.yml",
        getEffectiveConfig: () => ({
          secretary: { visibleProjects: [cwd], trustedProjects: [], maxRunning: 3, maxGoalContinues: 3 },
          modelRoles: {},
        }),
      } as unknown as LayeredConfigService,
      sessions: {
        getSession: (id: string) => h.sessions.get(id),
        listSessions: () => [...h.sessions.values()],
        listPendingApprovals: () => [],
        beginPrompt: () => ({ turn: Promise.resolve() }),
        abort: async () => {},
      } as never,
      inbox: {} as never,
      attention: { registerProvider: () => () => {}, notifyChanged: () => {} } as unknown as AttentionService,
      automations: { list: () => [] } as never,
      autopilot: h.service,
      unattended: { isActiveForSession: () => false } as never,
      notifications: { notify: async () => ({}) } as never,
      memory: {} as never,
      git: {} as never,
      listWorkspaces: async () => [
        { id: "p1", name: "proj", path: cwd, visible: true, addedAt: h.clock },
      ],
    });

    const tools = sec.buildSessionTools();
    const stopTool = tools.find((t) => t.name === "autopilot_stop")!;
    const resumeTool = tools.find((t) => t.name === "autopilot_resume")!;
    const startTool = tools.find((t) => t.name === "autopilot_start")!;
    const sendTool = tools.find((t) => t.name === "session_send")!;
    const sessionStopTool = tools.find((t) => t.name === "session_stop")!;
    await h.service.start({ cwd, ids: ["local:1"], driver: "human" });
    await sec.dispatch.grantSession("sess-1", "user_mention");

    // Non-user turn while another driver owns autopilot -> rejected with AUTOPILOT_DRIVER_SUPERSEDED!
    h.kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: secSessionId,
      source: "secretary",
      programmatic: true,
      text: "auto notice",
    });
    const denied = await stopTool.execute(
      { id: "c1", arguments: { projectId: cwd } },
      { sessionId: secSessionId } as never,
    );
    expect(denied.isError).toBe(true);
    expect(toolText(denied)).toContain("AUTOPILOT_DRIVER_SUPERSEDED");

    const deniedResume = await resumeTool.execute(
      { id: "c1r", arguments: { projectId: cwd } },
      { sessionId: secSessionId } as never,
    );
    expect(toolText(deniedResume)).toContain("AUTOPILOT_DRIVER_SUPERSEDED");

    const deniedSend = await sendTool.execute(
      { id: "c1b", arguments: { sessionId: "sess-1", message: "ping" } },
      { sessionId: secSessionId } as never,
    );
    expect(deniedSend.isError).toBe(true);
    expect(toolText(deniedSend)).toContain("AUTOPILOT_DRIVER_SUPERSEDED");

    const deniedSessionStop = await sessionStopTool.execute(
      { id: "c1c", arguments: { sessionId: "sess-1" } },
      { sessionId: secSessionId } as never,
    );
    expect(deniedSessionStop.isError).toBe(true);
    expect(toolText(deniedSessionStop)).toContain("AUTOPILOT_DRIVER_SUPERSEDED");

    // Switching driver to secretary allows non-user turn.
    await h.service.switchDriver({ cwd, driver: "secretary" });
    const allowedAsDriver = await sendTool.execute(
      { id: "c1d", arguments: { sessionId: "sess-1", message: "ping" } },
      { sessionId: secSessionId } as never,
    );
    expect(allowedAsDriver.isError).toBeUndefined();

    // Switching away again, then user-initiated turn -> allowed!
    await h.service.switchDriver({ cwd, driver: "human" });
    h.kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: secSessionId,
      source: "user",
      programmatic: false,
      text: "please stop autopilot",
    });
    const readStatus = async () => (await h.service.status({ cwd })) as AutopilotStatus;

    // Restarting a running run is a no-op and says so instead of looking successful.
    const restarted = await startTool.execute(
      { id: "c2a", arguments: { projectId: cwd, driver: "human", ids: ["local:1"] } },
      { sessionId: secSessionId } as never,
    );
    expect(JSON.parse(toolText(restarted)).notice).toContain("afterCurrent=true");

    const bareRestart = await startTool.execute(
      { id: "c2s", arguments: { projectId: cwd, driver: "human", target: 9 } },
      { sessionId: secSessionId } as never,
    );
    const { notice } = JSON.parse(toolText(bareRestart));
    expect(notice).toContain("--target 9");
    expect(notice).toContain("autopilot_clear_scope");
    const widened = await tools
      .find((t) => t.name === "autopilot_clear_scope")!
      .execute({ id: "c2w", arguments: { projectId: cwd } }, { sessionId: secSessionId } as never);
    expect(widened.isError).toBeUndefined();
    expect(await readStatus()).toMatchObject({ enabled: true, progress: { running: 1 } });
    expect((await readStatus()).issueScope).toBeUndefined();

    // "Take no new issues" keeps the run and its work managed, and can be undone.
    const drained = await stopTool.execute(
      { id: "c2b", arguments: { projectId: cwd, afterCurrent: true } },
      { sessionId: secSessionId } as never,
    );
    expect(drained.isError).toBeUndefined();
    expect(await readStatus()).toMatchObject({ enabled: true, draining: { remaining: 1 } });
    const resumed = await resumeTool.execute(
      { id: "c2c", arguments: { projectId: cwd } },
      { sessionId: secSessionId } as never,
    );
    expect(resumed.isError).toBeUndefined();
    expect((await readStatus()).enabled).toBe(true);
    expect((await readStatus()).draining).toBeUndefined();

    const allowed = await stopTool.execute(
      { id: "c2", arguments: { projectId: cwd } },
      { sessionId: secSessionId } as never,
    );
    expect(allowed.isError).toBeUndefined();
    expect(((await h.service.status({ cwd })) as AutopilotStatus).enabled).toBe(false);
    sec.dispose();
  });

  it("never rolls back after commit when post-commit event/replay/emit listeners throw, and keeps replaying remaining pending items", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-post-commit-throw");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const sid = "sess-1";
    h.asks.push(
      {
        askId: "ask-1",
        sessionId: sid,
        title: "First ask",
        fields: [],
        createdAt: h.clock,
      } as unknown as PendingAskView,
      {
        askId: "ask-2",
        sessionId: sid,
        title: "Second ask",
        fields: [],
        createdAt: h.clock + 1,
      } as unknown as PendingAskView,
    );

    const cliWaiter = h.service.nextEvent({
      cwd,
      after: 999,
      kinds: ["session_failed"],
      timeoutMs: 5_000,
      driverEpoch: 1,
      enforceDriverEpoch: true,
    });
    await new Promise((r) => setTimeout(r, 10));

    // Spy directly on recordEvent/emitStatus (bypassing EventBus catch) so an
    // uncontained post-commit throw would genuinely trigger rollback on old code.
    const internal = h.service as unknown as {
      recordEvent: (state: unknown, input: { kind: string; payload?: Record<string, unknown> }) => Promise<unknown>;
      emitStatus: (state: unknown) => void;
    };
    const origRecordEvent = internal.recordEvent.bind(h.service);
    let threwFirstReplay = false;
    vi.spyOn(internal, "recordEvent").mockImplementation(async (state, input) => {
      if (input.kind === "driver_changed") {
        throw new Error("driver_changed recordEvent boom");
      }
      if (input.kind === "ask_pending" && input.payload?.pendingId === "ask:ask-1" && !threwFirstReplay) {
        threwFirstReplay = true;
        throw new Error("first replay recordEvent boom");
      }
      return origRecordEvent(state, input);
    });
    vi.spyOn(internal, "emitStatus").mockImplementationOnce(() => {
      throw new Error("emitStatus boom");
    });

    const switched = await h.service.switchDriver({ cwd, driver: "human", driverLabel: "Human Post" });
    vi.restoreAllMocks();

    expect(switched.ok).toBe(true);
    const res = switched.results[0]!;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.driverEpoch).toBe(2);
    expect(res.driver).toEqual({ id: "human", label: "Human Post" });
    expect(res.pending.map((p) => p.pendingId)).toEqual(["ask:ask-1", "ask:ask-2"]);
    // The second pending item was still recorded in the store even though the first replay threw.
    const replayedAskIds = h.store.events
      .filter((e) => e.kind === "ask_pending" && e.payload?.replayed === true)
      .map((e) => e.payload?.pendingId);
    expect(replayedAskIds).toEqual(["ask:ask-2"]);

    // In-memory state and persisted store record must agree on the new driver and epoch.
    const liveStatus = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(liveStatus.driver).toEqual({ id: "human", label: "Human Post" });
    expect(liveStatus.driverEpoch).toBe(2);
    const storedRun = await h.store.getRun(cwd);
    expect(storedRun?.driverId).toBe("human");
    expect(storedRun?.driverEpoch).toBe(2);

    // Waiter was still notified of superseded.
    const waiterRes = await cliWaiter;
    expect(waiterRes.superseded).toEqual({
      driver: { id: "human", label: "Human Post" },
      driverEpoch: 2,
    });
  });

  it("preserves concurrent non-driver state.record changes on both commit and rollback", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-preserve-record");
    const internalStates = (h.service as unknown as {
      states: Map<string, { record: AutopilotRunRecord }>;
    }).states;

    let mutateOkOnAttach = true;
    h.registerDriver({
      id: "mutating-ok",
      label: "Mutating OK",
      description: "ok",
      onAttach: () => {
        if (!mutateOkOnAttach) return;
        mutateOkOnAttach = false;
        const s = internalStates.get(cwd)!;
        s.record = { ...s.record, targetCount: 77 };
      },
    });
    h.registerDriver({
      id: "mutating-fail",
      label: "Mutating Fail",
      description: "fail",
      onAttach: () => {
        const s = internalStates.get(cwd)!;
        s.record = { ...s.record, targetCount: 88 };
        throw new Error("boom");
      },
    });

    await h.service.start({ cwd, ids: ["local:1"], driver: "external", target: 5 });

    // Commit preserves targetCount=77 written during onAttach.
    const okRes = await h.service.switchDriver({ cwd, driver: "mutating-ok" });
    expect(okRes.ok).toBe(true);
    expect(((await h.service.status({ cwd })) as AutopilotStatus).progress.target).toBe(77);
    expect((await h.store.getRun(cwd))?.targetCount).toBe(77);

    // Rollback preserves targetCount=88 written before failure while restoring driver & epoch.
    const failRes = await h.service.switchDriver({ cwd, driver: "mutating-fail" });
    expect(failRes.ok).toBe(false);
    const afterFail = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(afterFail.driver.id).toBe("mutating-ok");
    expect(afterFail.driverEpoch).toBe(2);
    expect(afterFail.progress.target).toBe(88);
  });

  it("does not skip earlier matching events in nextEvent when a live event arrives during a deferred backlog query", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-single-deferred");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const after = await h.store.latestEventSeq(cwd);

    // Hold ONLY the recheck listEvents call (call #2) on a deferred promise.
    const origListEvents = h.store.listEvents.bind(h.store);
    let callCount = 0;
    let releaseDeferred!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseDeferred = resolve;
    });
    vi.spyOn(h.store, "listEvents").mockImplementation(async (c, opts) => {
      callCount += 1;
      if (callCount === 2) {
        await deferred;
        // Simulate a stale recheck snapshot that saw no events yet.
        return [];
      }
      return origListEvents(c, opts);
    });

    const waitPromise = h.service.nextEvent({
      cwd,
      after,
      actionableOnly: true,
      timeoutMs: 3_000,
    });
    await new Promise((r) => setTimeout(r, 10));

    // Store an earlier event directly (not yet seen by the deferred recheck),
    // then emit a later live event while call #2 is still suspended.
    const early = await h.store.appendEvent({
      cwd,
      kind: "ask_pending",
      actionable: true,
      batch: 1,
      payload: { pendingId: "ask:early" },
      createdAt: h.clock,
    });
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "blocked", summary: "later live", source: "reported", updatedAt: h.clock },
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseDeferred();

    const res = await waitPromise;
    vi.restoreAllMocks();
    expect(res.timedOut).toBe(false);
    expect(res.events.map((e) => e.seq)).toEqual([early.seq, early.seq + 1]);
    expect(res.events.map((e) => e.kind)).toEqual(["ask_pending", "session_blocked"]);
    expect(res.cursor).toBe(early.seq + 1);
  });

  it("does not skip earlier matching events in nextEventsMulti when a live event arrives during a deferred backlog query, and keeps cursor safe on re-query failure", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-multi-deferred");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const after = await h.store.latestEventSeq(cwd);

    // Scenario A: initial backlog query is deferred and returns stale [], while
    // earlier event is already in store and a later event arrives live.
    const origListEvents = h.store.listEvents.bind(h.store);
    let callCount = 0;
    let releaseDeferred!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseDeferred = resolve;
    });
    vi.spyOn(h.store, "listEvents").mockImplementation(async (c, opts) => {
      callCount += 1;
      if (callCount === 1) {
        await deferred;
        return [];
      }
      return origListEvents(c, opts);
    });

    const multiPromise = h.service.nextEventsMulti({
      cwds: [cwd],
      cursors: { [cwd]: after },
      actionableOnly: true,
      timeoutMs: 3_000,
    });
    const early = await h.store.appendEvent({
      cwd,
      kind: "ask_pending",
      actionable: true,
      batch: 1,
      payload: { pendingId: "ask:multi-early" },
      createdAt: h.clock,
    });
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "blocked", summary: "later multi live", source: "reported", updatedAt: h.clock },
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseDeferred();

    const multiRes = await multiPromise;
    vi.restoreAllMocks();
    expect(multiRes.timedOut).toBe(false);
    const proj = multiRes.projects.find((p) => p.cwd === cwd)!;
    expect(proj.events.map((e) => e.seq)).toEqual([early.seq, early.seq + 1]);
    expect(multiRes.cursors[cwd]).toBe(early.seq + 1);

    // Scenario B: if the fresh re-query throws, fallback delivers the live event
    // without advancing cursor past an undelivered earlier event.
    const afterB = await h.store.latestEventSeq(cwd);
    const earlyB = await h.store.appendEvent({
      cwd,
      kind: "ask_pending",
      actionable: true,
      batch: 1,
      payload: { pendingId: "ask:multi-gap" },
      createdAt: h.clock,
    });
    vi.spyOn(h.store, "listEvents").mockRejectedValue(new Error("store read failed"));
    const gapPromise = h.service.nextEventsMulti({
      cwds: [cwd],
      cursors: { [cwd]: afterB },
      actionableOnly: true,
      timeoutMs: 3_000,
    });
    await new Promise((r) => setTimeout(r, 10));
    h.kernel.events.emit(SESSION_OUTCOME_CHANGED_TOPIC, {
      sessionId: "sess-1",
      outcome: { state: "blocked", summary: "after gap", source: "reported", updatedAt: h.clock },
    });
    const gapRes = await gapPromise;
    vi.restoreAllMocks();
    expect(gapRes.cursors[cwd]).toBe(afterB);
    expect(gapRes.cursors[cwd]).toBeLessThan(earlyB.seq);

    // Scenario C: superseded wake still returns immediately even while listEvents is deferred.
    let neverDone = true;
    let releaseSup!: () => void;
    const supDeferred = new Promise<void>((resolve) => {
      releaseSup = resolve;
    });
    vi.spyOn(h.store, "listEvents").mockImplementation(async () => {
      if (neverDone) await supDeferred;
      return [];
    });
    const supWait = h.service.nextEventsMulti({
      cwds: [cwd],
      cursors: { [cwd]: afterB },
      driverEpochs: { [cwd]: 1 },
      enforceDriverEpoch: true,
      timeoutMs: 5_000,
    });
    await new Promise((r) => setTimeout(r, 10));
    await h.service.switchDriver({ cwd, driver: "human", driverLabel: "Human Sup" });
    const supRes = await supWait;
    neverDone = false;
    releaseSup();
    vi.restoreAllMocks();
    expect(supRes.timedOut).toBe(false);
    expect(supRes.projects[0]?.events).toEqual([]);
    expect(supRes.projects[0]?.superseded).toEqual({
      driver: { id: "human", label: "Human Sup" },
      driverEpoch: 2,
    });
  });

  it("blocks epoch bypasses via sessionId:'default' or unmanaged sessionId, guards all additional session/unattended commands atomically for batches, and leaves unmanaged sessions untouched", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-extra-guards");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const sid = "sess-1";
    const childId = "child-guard-1";
    const unmanagedId = "sess-unmanaged";
    h.setSession({
      id: childId,
      parentSessionId: sid,
      runtimeId: "stub",
      permissionMode: "default",
      permissionSource: "settings",
      cwd,
      projectCwd: cwd,
      status: "running",
      createdAt: h.clock,
      lastActiveAt: h.clock,
    } as SessionSummary);
    h.setSession({
      id: unmanagedId,
      runtimeId: "stub",
      permissionMode: "default",
      permissionSource: "settings",
      cwd: "/tmp/other-proj",
      projectCwd: "/tmp/other-proj",
      status: "running",
      createdAt: h.clock,
      lastActiveAt: h.clock,
    } as SessionSummary);

    h.asks.push({
      askId: "ask-def",
      sessionId: sid,
      title: "Default bypass check",
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView);
    h.approvals.push({
      id: "apr-bypass" as never,
      sessionId: unmanagedId,
      action: "tool",
      detail: { childSessionId: childId },
      createdAt: h.clock,
    } as unknown as PendingApprovalRecord);
    h.ledger.push(
      {
        id: "led-unmanaged",
        code: "B1",
        repoRoot: "/tmp/other-proj",
        sessionId: unmanagedId,
        topic: "hard-gate:test",
        kind: "blocker",
        resolved: false,
      },
      {
        id: "led-managed",
        code: "B2",
        repoRoot: cwd,
        sessionId: sid,
        topic: "hard-gate:test",
        kind: "blocker",
        resolved: false,
      },
    );

    await h.service.switchDriver({ cwd, driver: "human" });

    const guardedCalls: Array<{ cmd: string; params: Record<string, unknown> }> = [
      // Bypasses fixed using actual ask/approval records instead of caller sessionId:
      { cmd: "session.answer", params: { sessionId: "default", askId: "ask-def", answers: {}, driverEpoch: 1 } },
      { cmd: "session.respond", params: { sessionId: unmanagedId, requestId: "apr-bypass", kind: "deny", driverEpoch: 1 } },
      // Additional session.* commands:
      { cmd: "session.steer", params: { sessionId: sid, text: "turn", driverEpoch: 1 } },
      { cmd: "session.continue", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "session.abort", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "session.delivery.continue", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "session.inbox", params: { sessionId: sid, deliver: true, driverEpoch: 1 } },
      { cmd: "session.inbox", params: { sessionId: sid, clear: true, driverEpoch: 1 } },
      { cmd: "session.inbox.deliver", params: { sessionId: sid, driverEpoch: 1 } },
      { cmd: "session.inbox.clear", params: { sessionId: sid, driverEpoch: 1 } },
      // Additional unattended.* commands resolved via real ledger records:
      { cmd: "unattended.resolve", params: { id: "led-managed", driverEpoch: 1 } },
      { cmd: "unattended.resolve-batch", params: { ids: ["led-unmanaged", "led-managed"], driverEpoch: 1 } },
      { cmd: "unattended.resume", params: { sessionId: sid, driverEpoch: 1 } },
    ];

    for (const { cmd, params } of guardedCalls) {
      await expect(
        Promise.resolve().then(() => h.commands.get(cmd)!.handler(params, CLI_CALLER)),
        `${cmd} should reject stale epoch`,
      ).rejects.toMatchObject({
        code: "AUTOPILOT_DRIVER_SUPERSEDED",
        rpcCode: -32054,
        data: { cwd, driver: { id: "human" }, driverEpoch: 2, yourEpoch: 1 },
      });
    }

    // Batch rejection must be atomic: neither unmanaged nor managed blocker was resolved!
    expect(h.resolvedLedgerCalls).toEqual([]);
    expect(h.ledger.every((b) => !b.resolved)).toBe(true);

    // Read-only session.inbox listing stays allowed for old epoch.
    await expect(
      h.commands.get("session.inbox")!.handler({ sessionId: sid, driverEpoch: 1 }, CLI_CALLER),
    ).resolves.toMatchObject({ sessionId: sid });

    // Unmanaged session commands remain unaffected even with stale epoch.
    await expect(
      h.commands.get("session.steer")!.handler({ sessionId: unmanagedId, text: "ok", driverEpoch: 1 }, CLI_CALLER),
    ).resolves.toMatchObject({ accepted: true });
    await expect(
      h.commands.get("unattended.resolve")!.handler({ id: "led-unmanaged", driverEpoch: 1 }, CLI_CALLER),
    ).resolves.toMatchObject({ resolved: true });

    // Desktop UI / Mobile UI / in-process remain exempt.
    await expect(
      h.commands.get("session.abort")!.handler({ sessionId: sid, driverEpoch: 1 }, DESKTOP_CALLER),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      h.commands.get("session.continue")!.handler({ sessionId: sid, driverEpoch: 1 }, MOBILE_CALLER),
    ).resolves.toMatchObject({ accepted: true });
    await expect(
      h.commands.get("session.inbox.clear")!.handler({ sessionId: sid, driverEpoch: 1 }),
    ).resolves.toMatchObject({ cleared: 0 });
  });

  it("covers pr_open bound sessions on switchDriver (detach, attach, metadata, rollback, replay) without changing item states", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-pr-open-switch");
    const hookLog: string[] = [];
    let failAttach = false;

    h.registerDriver({
      id: "drv-pr",
      label: "PR Driver",
      description: "tracks pr_open",
      onAttach: () => {
        if (failAttach) throw new Error("attach fail");
      },
      onSessionAttached: ({ sessionId }) => {
        hookLog.push(`drv-pr:attach:${sessionId}`);
      },
      onDetach: ({ runningSessionIds, reason }) => {
        hookLog.push(`drv-pr:detach:${reason}:${runningSessionIds.join(",")}`);
      },
    });

    await h.service.start({ cwd, ids: ["local:1", "local:2"], driver: "unattended" });
    // Transition sess-1 to pr_open via delivery event while keeping sess-2 running.
    h.setSession({
      ...h.sessions.get("sess-1")!,
      delivery: {
        state: "delivered",
        pr: { number: 42, url: "https://example.com/pr/42", state: "open" },
      },
    } as SessionSummary);
    h.kernel.events.emit("session.delivery.changed", {
      sessionId: "sess-1",
      delivery: {
        state: "delivered",
        pr: { number: 42, url: "https://example.com/pr/42", state: "open" },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    const before = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(before.items.find((i) => i.sessionId === "sess-1")?.state).toBe("pr_open");
    expect(before.items.find((i) => i.sessionId === "sess-2")?.state).toBe("running");

    // Put a pending ask on the pr_open session.
    h.asks.push({
      askId: "ask-pr",
      sessionId: "sess-1",
      title: "PR question",
      fields: [],
      createdAt: h.clock,
    } as unknown as PendingAskView);

    h.unattendedCalls.length = 0;
    const sw = await h.service.switchDriver({ cwd, driver: "drv-pr" });
    expect(sw.ok).toBe(true);
    const res = sw.results[0]!;
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Solo unattended must be turned OFF on BOTH pr_open (sess-1) and running (sess-2)!
    expect(h.unattendedCalls).toEqual(
      expect.arrayContaining([
        { scope: "sess-1", on: false },
        { scope: "sess-2", on: false },
      ]),
    );
    expect(hookLog).toEqual(
      expect.arrayContaining(["drv-pr:attach:sess-1", "drv-pr:attach:sess-2"]),
    );
    expect(h.sessions.get("sess-1")?.metadata?.autopilot).toMatchObject({ driverId: "drv-pr" });
    expect(res.pending.map((p) => p.pendingId)).toContain("ask:ask-pr");
    expect(res.status.items.find((i) => i.sessionId === "sess-1")?.state).toBe("pr_open");
    expect(res.status.items.find((i) => i.sessionId === "sess-2")?.state).toBe("running");

    // Rollback also covers pr_open session.
    hookLog.length = 0;
    failAttach = true;
    const rb = await h.service.switchDriver({ cwd, driver: "drv-pr", driverLabel: "Retry" });
    expect(rb.ok).toBe(false);
    expect(hookLog.some((l) => l.startsWith("drv-pr:detach:driver_switched:") && l.includes("sess-1"))).toBe(true);
    expect(h.sessions.get("sess-1")?.metadata?.autopilot).toMatchObject({ driverId: "drv-pr" });
    const afterRb = (await h.service.status({ cwd })) as AutopilotStatus;
    expect(afterRb.items.find((i) => i.sessionId === "sess-1")?.state).toBe("pr_open");
    expect(afterRb.items.find((i) => i.sessionId === "sess-2")?.state).toBe("running");
  });

  it("checks driver epoch on unattended.off (resumeSession / solo) and unattended.set (session scope, on: false) before mutating state or sending recovery prompt", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-unattended-off-epoch");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const sid = "sess-1";
    h.ledger.push({
      id: "led-off-1",
      code: "B1",
      repoRoot: cwd,
      sessionId: sid,
      topic: "hard-gate:test",
      kind: "blocker",
      resolved: false,
    });

    await h.service.switchDriver({ cwd, driver: "human" });
    h.unattendedCalls.length = 0;
    h.resumedSessions.length = 0;

    // Stale epoch on unattended.off with resumeSession: true -> rejected, no state change or prompt.
    await expect(
      Promise.resolve().then(() =>
        h.commands.get("unattended.off")!.handler(
          { sessionId: sid, resumeSession: true, driverEpoch: 1 },
          CLI_CALLER,
        ),
      ),
    ).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_SUPERSEDED",
      rpcCode: -32054,
      data: { cwd, driver: { id: "human" }, driverEpoch: 2, yourEpoch: 1 },
    });
    expect(h.unattendedCalls).toEqual([]);
    expect(h.resumedSessions).toEqual([]);

    // Missing epoch after switch on unattended.off with resumeSession: true -> rejected, no state change or prompt.
    await expect(
      Promise.resolve().then(() =>
        h.commands.get("unattended.off")!.handler(
          { sessionId: sid, resumeSession: true },
          CLI_CALLER,
        ),
      ),
    ).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_SUPERSEDED",
      rpcCode: -32054,
      data: { cwd, driver: { id: "human" }, driverEpoch: 2 },
    });
    expect(h.unattendedCalls).toEqual([]);
    expect(h.resumedSessions).toEqual([]);

    // Stale epoch on unattended.off with solo: true -> rejected, no state change or prompt.
    await expect(
      Promise.resolve().then(() =>
        h.commands.get("unattended.off")!.handler(
          { sessionId: sid, solo: true, driverEpoch: 1 },
          CLI_CALLER,
        ),
      ),
    ).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_SUPERSEDED",
      rpcCode: -32054,
    });
    expect(h.unattendedCalls).toEqual([]);
    expect(h.resumedSessions).toEqual([]);

    // Stale epoch on unattended.set with session scope and on: false -> rejected, no state change or prompt.
    await expect(
      Promise.resolve().then(() =>
        h.commands.get("unattended.set")!.handler(
          { scope: sid, on: false, driverEpoch: 1 },
          CLI_CALLER,
        ),
      ),
    ).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_SUPERSEDED",
      rpcCode: -32054,
    });
    expect(h.unattendedCalls).toEqual([]);
    expect(h.resumedSessions).toEqual([]);

    // Current epoch works and sends recovery prompt once.
    const okRes = await h.commands.get("unattended.off")!.handler(
      { sessionId: sid, resumeSession: true, driverEpoch: 2 },
      CLI_CALLER,
    );
    expect(okRes).toMatchObject({ scope: "all", on: false });
    expect(h.unattendedCalls).toEqual([{ scope: "all", on: false }]);
    expect(h.resumedSessions).toEqual([sid]);

    // Desktop caller is exempt even with stale epoch and sends recovery prompt once.
    h.unattendedCalls.length = 0;
    h.resumedSessions.length = 0;
    const deskRes = await h.commands.get("unattended.off")!.handler(
      { sessionId: sid, resumeSession: true, driverEpoch: 1 },
      DESKTOP_CALLER,
    );
    expect(deskRes).toMatchObject({ scope: "all", on: false });
    expect(h.unattendedCalls).toEqual([{ scope: "all", on: false }]);
    expect(h.resumedSessions).toEqual([sid]);

    // Global unattended.off without resumeSession stays unchecked.
    h.unattendedCalls.length = 0;
    h.resumedSessions.length = 0;
    const globalRes = await h.commands.get("unattended.off")!.handler(
      { driverEpoch: 1 },
      CLI_CALLER,
    );
    expect(globalRes).toMatchObject({ scope: "all", on: false });
    expect(h.unattendedCalls).toEqual([{ scope: "all", on: false }]);
    expect(h.resumedSessions).toEqual([]);
  });

  it("guards all additional unattended, session, plan, and agents decision commands (stale & missing epoch rejected, current & desktop pass)", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-all-guards");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    const sid = "sess-1";
    await h.service.switchDriver({ cwd, driver: "human" });

    const cases: Array<{ cmd: string; params: Record<string, unknown> }> = [
      // Group 1: unattended
      { cmd: "unattended.on", params: { solo: true, sessionId: sid } },
      { cmd: "unattended.set", params: { scope: sid, on: true } },
      { cmd: "unattended.set", params: { scope: sid, on: false } },
      // Group 2: session
      { cmd: "session.edit", params: { sessionId: sid, turnIndex: 0, text: "edited" } },
      { cmd: "session.compact", params: { sessionId: sid, instructions: "focus on tests" } },
      { cmd: "session.rollback", params: { sessionId: sid, turnIndex: 0 } },
      { cmd: "session.rollbackUndo", params: { sessionId: sid, undoToken: "tok" } },
      { cmd: "session.dequeue", params: { sessionId: sid } },
      { cmd: "session.setPermissionMode", params: { sessionId: sid, mode: "auto" } },
      { cmd: "session.archive", params: { sessionId: sid } },
      { cmd: "session.dispose", params: { sessionId: sid } },
      { cmd: "session.update", params: { sessionId: sid, archived: true } },
      { cmd: "session.update", params: { sessionId: sid, archived: false } },
      { cmd: "session.move", params: { sessionId: sid, cwd } },
      { cmd: "session.move", params: { sessionId: sid, cwd, autoContinue: true } },
      { cmd: "session.clean", params: { sessionIds: [sid] } },
      { cmd: "session.clean", params: { sessionIds: [sid], includeUndelivered: true } },
      { cmd: "session.runShell", params: { sessionId: sid, command: "echo hi" } },
      { cmd: "session.runShell", params: { sessionId: sid, command: "echo hi", includeInContext: false, autoContinue: true } },
      { cmd: "session.setShellContext", params: { sessionId: sid, runId: "sh-1", includeInContext: true } },
      { cmd: "session.runPython", params: { sessionId: sid, code: "print(1)" } },
      { cmd: "session.agent.kill", params: { sessionId: sid, agentId: "ag-1" } },
      { cmd: "session.agent.kill", params: { sessionId: sid, agentId: "all" } },
      { cmd: "session.job.kill", params: { sessionId: sid, jobId: "bg_1" } },
      { cmd: "session.delivery.set", params: { sessionId: sid, requires: "pr" } },
      // Group 3: plan
      { cmd: "session.plan.set", params: { sessionId: sid, enabled: true } },
      { cmd: "session.plan.set", params: { sessionId: sid, enabled: false } },
      { cmd: "session.plan.on", params: { sessionId: sid } },
      { cmd: "session.plan.off", params: { sessionId: sid } },
      { cmd: "session.plan.approve", params: { sessionId: sid } },
      { cmd: "session.plan.start", params: { sessionId: sid } },
      { cmd: "session.plan.revise", params: { sessionId: sid, feedback: "fix" } },
      { cmd: "session.plan.reject", params: { sessionId: sid } },
      // Group 4: reminders
      { cmd: "session.reminder.add", params: { sessionId: sid, prompt: "check back", after: "5m" } },
      { cmd: "session.reminder.cancel", params: { sessionId: sid, id: "rem-1" } },
      // Group 5: agents (real owner resolved from agent record)
      { cmd: "agents.spawn", params: { sessionId: sid, task: "subtask" } },
      { cmd: "agents.message", params: { id: "ag-1", text: "hi" } },
      { cmd: "agents.stop", params: { id: "ag-1" } },
      { cmd: "agents.stopAll", params: { sessionId: "all" } },
      { cmd: "agents.kill", params: { id: "ag-1" } },
      { cmd: "agents.killAll", params: { sessionId: "all" } },
      { cmd: "agents.redispatch", params: { id: "ag-1" } },
      { cmd: "agents.tellLead", params: { id: "ag-1" } },
      { cmd: "agents.switchModel", params: { id: "ag-1", model: "openai/gpt-4o", continue: true } },
      { cmd: "agents.switchModel", params: { id: "ag-1", model: "openai/gpt-4o", continueTurn: true, prompt: "continue" } },
      { cmd: "agents.isolation", params: { id: "ag-1", action: "apply" } },
      { cmd: "agents.isolation", params: { id: "ag-1", action: "discard" } },
      // Group 6: team runs linked to a managed parentSessionId
      { cmd: "team.start", params: { cwd, goal: "ship it", parentSessionId: sid, autoDispatch: true } },
      { cmd: "team.advance", params: { id: "tr-managed", summary: "done" } },
      { cmd: "team.gate.pass", params: { id: "tr-managed", stepId: "review" } },
      { cmd: "team.gate.block", params: { id: "tr-managed", stepId: "review" } },
      { cmd: "team.abort", params: { id: "tr-managed" } },
    ];

    for (const { cmd, params } of cases) {
      h.sideEffects.length = 0;
      h.unattendedCalls.length = 0;

      // Stale epoch rejected with no side effect.
      await expect(
        Promise.resolve().then(() =>
          h.commands.get(cmd)!.handler({ ...params, driverEpoch: 1 }, CLI_CALLER),
        ),
        `${cmd} should reject stale epoch`,
      ).rejects.toMatchObject({ code: "AUTOPILOT_DRIVER_SUPERSEDED", rpcCode: -32054 });
      expect(h.sideEffects, `${cmd} stale epoch side effect`).toEqual([]);
      expect(h.unattendedCalls, `${cmd} stale epoch unattended call`).toEqual([]);

      // Missing epoch rejected with no side effect.
      await expect(
        Promise.resolve().then(() => h.commands.get(cmd)!.handler(params, CLI_CALLER)),
        `${cmd} should reject missing epoch`,
      ).rejects.toMatchObject({ code: "AUTOPILOT_DRIVER_SUPERSEDED", rpcCode: -32054 });
      expect(h.sideEffects, `${cmd} missing epoch side effect`).toEqual([]);
      expect(h.unattendedCalls, `${cmd} missing epoch unattended call`).toEqual([]);

      // Current epoch passes.
      await expect(
        Promise.resolve().then(() =>
          h.commands.get(cmd)!.handler({ ...params, driverEpoch: 2 }, CLI_CALLER),
        ),
        `${cmd} should allow current epoch`,
      ).resolves.toBeDefined();

      // Desktop caller passes even with stale epoch.
      await expect(
        Promise.resolve().then(() =>
          h.commands.get(cmd)!.handler({ ...params, driverEpoch: 1 }, DESKTOP_CALLER),
        ),
        `${cmd} should exempt desktop caller`,
      ).resolves.toBeDefined();
    }

    // Mode-dependent guards stay open for stale epoch when invoked in their non-decision mode.
    const openModeCases: Array<{ cmd: string; params: Record<string, unknown> }> = [
      { cmd: "agents.switchModel", params: { id: "ag-1", model: "openai/gpt-4o" } },
      { cmd: "agents.isolation", params: { id: "ag-1", action: "status" } },
      { cmd: "agents.isolation", params: { id: "ag-1", action: "diff" } },
      { cmd: "session.update", params: { sessionId: sid, title: "New Title", pinned: true, sortOrder: 1 } },
      { cmd: "session.move", params: { sessionId: sid, cwd, autoContinue: false } },
      { cmd: "session.clean", params: { sessionIds: [sid], dryRun: true } },
      { cmd: "session.runShell", params: { sessionId: sid, command: "echo local", includeInContext: false, autoContinue: false } },
      { cmd: "session.setShellContext", params: { sessionId: sid, runId: "sh-1", includeInContext: false } },
      { cmd: "session.runPython", params: { sessionId: sid, code: "print(1)", includeInContext: false } },
      { cmd: "team.start", params: { cwd, goal: "plan only", parentSessionId: sid, autoDispatch: false } },
    ];
    for (const { cmd, params } of openModeCases) {
      await expect(
        Promise.resolve().then(() =>
          h.commands.get(cmd)!.handler({ ...params, driverEpoch: 1 }, CLI_CALLER),
        ),
        `${cmd} open mode should allow stale epoch`,
      ).resolves.toBeDefined();
    }
  });

  it("selects session.clean targets once, checks beforeExecute, and preserves keepRecent semantics", async () => {
    const h = setup();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-clean-lock");
    await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
    await h.service.switchDriver({ cwd, driver: "human" });

    // Two unmanaged sessions (older u1, newer u2) plus a managed session added AFTER selection.
    h.setSession({ id: "u1", cwd, projectCwd: cwd, status: "idle", createdAt: 100, lastActiveAt: 100 } as SessionSummary);
    h.setSession({ id: "u2", cwd, projectCwd: cwd, status: "idle", createdAt: 200, lastActiveAt: 200 } as SessionSummary);
    h.sessions.delete("sess-1");

    // Inject a managed session right after target selection, before beforeExecute runs.
    h.onBeforeCleanExec = () => {
      h.setSession({
        id: "sess-late-managed",
        cwd,
        projectCwd: cwd,
        status: "idle",
        createdAt: 50,
        lastActiveAt: 50,
      } as SessionSummary);
    };

    // keepRecent: 1 should keep u2 and clean u1 only (not keep u1 too, and not clean sess-late-managed).
    const res = (await h.commands.get("session.clean")!.handler(
      { keepRecent: 1, driverEpoch: 1 },
      CLI_CALLER,
    )) as { sessionIds: string[]; cleanedCount: number };
    expect(res.sessionIds).toEqual(["u1"]);
    expect(res.cleanedCount).toBe(1);
    expect(res.sessionIds).not.toContain("sess-late-managed");

    // Empty selection cleans nothing.
    h.sessions.delete("u1");
    h.sessions.delete("u2");
    h.sessions.delete("sess-late-managed");
    const emptyRes = (await h.commands.get("session.clean")!.handler(
      { driverEpoch: 1 },
      CLI_CALLER,
    )) as { sessionIds: string[]; cleanedCount: number };
    expect(emptyRes.sessionIds).toEqual([]);
    expect(emptyRes.cleanedCount).toBe(0);
  });

  it("enforces driverEpoch coverage guard for every registered command in session/agents/unattended/autopilot/team namespaces", () => {
    const h = setup();
    const exemptWithReason: Record<string, string> = {
      // session.*
      "session.create": "Creates a new session (cannot target an existing managed session)",
      "session.recap": "Generates a read-only recap summary without steering the session",
      "session.suggest": "Generates or clears follow-up prompt suggestions without sending text",
      "session.shake": "Trims bulky older tool outputs or images without calling a model or steering",
      "session.setModel": "Model configuration only",
      "session.reorder": "UI pinned sidebar ordering only",
      "session.unarchive": "Restores an archived session back to the active list",
      "session.unarchiveMany": "Restores archived sessions back to the active list",
      "session.setThinkingLevel": "Model thinking level setting only",
      "session.setWorktree": "Worktree toggle metadata on an idle session before creation",
      "session.bindWorktree": "Records which existing worktree a session works in (no turn sent)",
      "session.todo.add": "Local session checklist item",
      "session.todo.update": "Local session checklist item",
      "session.todo.remove": "Local session checklist item",
      "session.todo.clear": "Local session checklist item",
      "session.btw": "Read-only side-channel question using a snapshot, does not write back to main thread",
      "session.abortShell": "Cancels a manual local user shell subprocess (does not abort the AI turn)",
      "session.openShellInTerminal": "Opens an external terminal application locally",
      "session.note.set": "Session sticky note metadata (no turn sent)",
      "session.note.clear": "Session sticky note metadata (no turn sent)",
      "session.note": "Session sticky note wrapper (no turn sent)",
      "session.plan.dismiss": "Dismisses model suggestion banner without changing plan state",
      "session.plan.comment.add": "Adds review comment text without triggering execution (revise is guarded)",
      "session.plan.comment.remove": "Removes review comment text without triggering execution",
      "session.team": "Toggles session team-mode flag without sending text, stopping, or archiving",
      // agents.*
      "agents.dismiss": "Dismisses attention badge on a non-active failed subagent without stopping or messaging",
      // unattended.*
      "unattended.log": "Appends a ledger record without steering, answering, or stopping",
      "unattended.reverse": "User-only command; all CLI callers are unconditionally refused with UNATTENDED_USER_ONLY",
      "unattended.redeliver": "User-only command; all CLI callers are unconditionally refused with UNATTENDED_USER_ONLY",
      "unattended.seen": "User-only command; all CLI callers are unconditionally refused with UNATTENDED_USER_ONLY",
      // autopilot.* (control plane)
      "autopilot.start": "Starts a new autopilot run (no prior epoch; refuses to silently switch running driver)",
      "autopilot.switch-driver": "Explicitly switches driver and increments driverEpoch",
      // team.* (configuration, role registry, metadata, and user-only requests)
      "team.role.setEnabled": "Global/project team role configuration only",
      "team.role.reorder": "Global/project team role ordering metadata only",
      "team.role.save": "Global/project team role definition configuration only",
      "team.role.delete": "Global/project team role definition configuration only",
      "team.profile.set": "Global/project team profile configuration only",
      "team.profile.reset": "Global/project team profile configuration only",
      "team.mode.set": "Toggles session team-mode flag without sending text, stopping, or archiving",
      "team.mode": "Toggles session team-mode flag without sending text, stopping, or archiving",
      "team.guard": "Inspects or configures team guard settings without steering or stopping",
      "team.plan.set": "Updates team plan manifest resource without sending text or dispatching",
      "team.plan.clear": "Clears team plan manifest resource without sending text or dispatching",
      "team.directFix.set": "Updates direct-fix setting flag only",
      "team.import": "Imports team role/profile configuration only",
      "team.rigor.raise": "Raises rigor floor setting only (upward only)",
      "team.rigor.lower.request": "Creates a user-only approval card for lowering rigor (cannot self-approve)",
    };

    const namespaces = ["session.", "agents.", "unattended.", "autopilot.", "team."];
    const registeredCommands = new Map<string, ReturnType<typeof h.commands.list>[number]>();
    for (const cmd of h.commands.list()) {
      if (cmd.kind === "command") {
        registeredCommands.set(cmd.id, cmd);
      }
    }

    const missing: string[] = [];
    const alreadyGuarded: string[] = [];
    const staleExempt: string[] = [];

    for (const cmd of registeredCommands.values()) {
      if (!namespaces.some((ns) => cmd.id.startsWith(ns))) continue;
      const props = (cmd.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
      const hasEpoch = Boolean(props && "driverEpoch" in props);
      if (!hasEpoch && !(cmd.id in exemptWithReason)) {
        missing.push(cmd.id);
      }
      if (hasEpoch && cmd.id in exemptWithReason) {
        alreadyGuarded.push(cmd.id);
      }
    }
    for (const exemptId of Object.keys(exemptWithReason)) {
      if (!registeredCommands.has(exemptId)) {
        staleExempt.push(exemptId);
      }
    }

    expect(missing).toEqual([]);
    expect(alreadyGuarded).toEqual([]);
    expect(staleExempt).toEqual([]);
  });
});

describe("Secretary driver delivery", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Autopilot -> secretary driver -> SecretaryService.wake -> SessionInboxService -> turn. */
  function delivery(name: string) {
    vi.useFakeTimers();
    let secretary!: SecretaryService;
    const h = createHarness({
      notifySecretary: async (event) => {
        await secretary.wake(formatSecretaryAutopilotNotice(event), {
          priority: "high",
          sourceId: `autopilot:${event.seq}`,
        });
      },
    });
    const prompts: Array<{ readonly sessionId: string; readonly text: string }> = [];
    let seq = 0;
    const patch = (id: string, change: Partial<SessionSummary>) => {
      const next = { ...h.sessions.get(id)!, ...change };
      h.sessions.set(id, next);
      h.kernel.events.emit(SESSION_UPDATED_TOPIC, next);
      return next;
    };
    const sessions = {
      listSessions: () => [...h.sessions.values()].filter((s) => !s.archived),
      getSession: (id: string) => h.sessions.get(id),
      createSession: async (opts: { cwd: string; metadata?: Record<string, unknown> }) => {
        const id = `sec-${++seq}`;
        h.sessions.set(id, {
          id,
          cwd: opts.cwd,
          status: "idle",
          createdAt: h.clock,
          lastActiveAt: h.clock,
          metadata: opts.metadata,
        } as unknown as SessionSummary);
        return h.sessions.get(id)!;
      },
      updateSession: (id: string, change: Partial<SessionSummary>) => patch(id, change),
      archiveSession: async (id: string) => patch(id, { archived: true }),
      beginPrompt: (sessionId: string, input: { text: string }) => {
        prompts.push({ sessionId, text: input.text });
        return Promise.resolve();
      },
      steerSession: async () => ({ turn: Promise.resolve() }),
      isDraining: () => false,
      hasQueuedUserPrompts: () => false,
      getHistory: async () => [],
      willAutoResume: () => false,
      isSteering: () => false,
      isUserTurnActive: () => false,
      isContextHandoffInProgress: () => false,
      supportsSteer: () => false,
    } as unknown as ConstructorParameters<typeof SessionInboxService>[1];
    const inbox = new SessionInboxService(h.kernel, sessions, {
      sweepIntervalMs: 0,
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: false,
        mergeWindowMs: 5,
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const miraHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ap-sec-"));
    secretary = new SecretaryService({
      listCommands: () => [],
      dispatchCommand: async () => ({}),
      kernel: h.kernel,
      sessions: sessions as never,
      inbox,
      automations: {} as never,
      attention: {
        registerProvider: () => () => {},
        notifyChanged: () => {},
        list: async () => [],
      } as unknown as AttentionService,
      notifications: { notify: async () => ({}) } as never,
      memory: {} as never,
      unattended: { getLedger: async () => [] } as never,
      configService: {
        globalConfigPath: path.join(miraHomeDir, "config.json"),
        getEffectiveConfig: () => ({ secretary: { enabled: true }, modelRoles: {} }),
      } as unknown as LayeredConfigService,
      git: {} as never,
      listWorkspaces: async () => [],
      miraHomeDir,
      clock: () => h.clock,
    });
    const cwd = resolveCanonicalProjectRoot(`/tmp/ap-delivery-${name}`);
    const ask = () =>
      h.asks.push({
        askId: "ask-1",
        sessionId: "sess-1",
        title: "Question",
        fields: [],
        createdAt: h.clock,
      } as unknown as PendingAskView);
    const takeOver = async () => {
      await h.service.start({ cwd, ids: ["local:1"], driver: "external" });
      ask();
      h.clock += 10 * 60_000;
      await h.service.checkDriverTakeovers();
      await vi.advanceTimersByTimeAsync(50);
    };
    const askNotices = () => prompts.filter((p) => p.text.includes("kind=ask_pending"));
    const close = () => {
      h.service.dispose();
      secretary.dispose();
      inbox.dispose();
      fs.rmSync(miraHomeDir, { recursive: true, force: true });
    };
    return { h, cwd, secretary, patch, takeOver, askNotices, close };
  }

  it("delivers once when the secretary session was never opened", async () => {
    const d = delivery("unopened");
    await d.takeOver();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(d.askNotices().map((p) => p.sessionId)).toEqual(["sec-1"]);
    d.close();
  });

  it("holds the notice while the secretary is busy and delivers it once afterwards", async () => {
    const d = delivery("busy");
    const { sessionId } = await d.secretary.openSession();
    d.patch(sessionId, { status: "running" });
    await d.takeOver();
    expect(d.askNotices()).toHaveLength(0);
    d.patch(sessionId, { status: "idle" });
    d.h.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId,
      event: { type: "turn.end", reason: "completed" },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(d.askNotices().map((p) => p.sessionId)).toEqual([sessionId]);
    d.close();
  });

  it("moves an unresolved notice to the conversation that replaces a busy one, once", async () => {
    const d = delivery("rotated");
    const { sessionId } = await d.secretary.openSession();
    d.patch(sessionId, { status: "running" });
    await d.takeOver();
    const next = await d.secretary.openSession({ createNew: true, interrupt: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(next.sessionId).not.toBe(sessionId);
    expect(d.askNotices().map((p) => p.sessionId)).toEqual([next.sessionId]);
    d.close();
  });

  it("rejects a second decision on a question that was delivered twice", async () => {
    const h = createHarness();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-delivery-double");
    await h.service.start({ cwd, ids: ["local:1"], driver: "secretary" });
    const asks = new AskManager(h.kernel);
    const answered = asks.execute(
      {
        title: "Pick",
        fields: [{ name: "go", label: "Go", type: "single", options: [{ value: "yes", label: "Yes" }] }],
      },
      { metadata: { sessionId: "sess-1" } } as never,
    );
    const askId = asks.listPending("sess-1")[0]!.askId;
    const audits: unknown[] = [];
    const answer = buildSecretaryDrivingTools({
      autopilot: () => h.service,
      asks: () => asks,
      getTranslator: () => createCoreTranslator("en"),
      assertEnabled: () => {},
      sessions: {} as never,
      unattended: {} as never,
      dispatch: {
        resolveVisibleWorkspace: async () => {},
        recordAudit: async (entry: unknown) => audits.push(entry),
      } as never,
    }).find((t) => t.name === "autopilot_answer")!;
    const decide = () =>
      answer.execute(
        { arguments: { askId, answers: { go: "yes" }, driverEpoch: 1 } } as never,
        { sessionId: "sec-1" } as never,
      );
    const first = await decide();
    expect(first.isError, JSON.stringify(first.content)).toBeUndefined();
    await answered;
    const second = await decide();
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).toContain("No pending question");
    expect(audits).toHaveLength(1);
  });

  it("refuses a heartbeat that would record nothing", async () => {
    const h = createHarness();
    const cwd = resolveCanonicalProjectRoot("/tmp/ap-delivery-heartbeat");
    await h.service.start({ cwd, ids: ["local:1"], driver: "secretary" });
    await expect(h.service.heartbeat({ cwd })).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_NOT_EXTERNAL",
    });
    await expect(h.service.heartbeat({ cwd, driverEpoch: 1 })).rejects.toMatchObject({
      code: "AUTOPILOT_DRIVER_NOT_EXTERNAL",
    });
  });
});
