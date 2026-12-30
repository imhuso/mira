import type { SessionLaunchOptions } from "@mira/store-api";
import type { JsonSchema } from "@mira/ui-api";
import { create } from "zustand";
import { getCoreClient } from "./session-store.ts";

export type AutomationScopeView =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly projectId: string; readonly cwd: string };

export type AutomationTriggerView =
  | { readonly kind: "interval"; readonly everySeconds: number }
  | { readonly kind: "cron"; readonly expr: string; readonly timezone?: string }
  | { readonly kind: "once"; readonly at: number }
  | {
      readonly kind: "event";
      readonly topic: string;
      readonly filter?: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "manual" };

export type AutomationPermissionModeView = "review" | "default" | "auto" | "turbo";

export type AutomationActionView =
  | {
      readonly kind: "prompt";
      readonly prompt: string;
      readonly session: "new" | { readonly reuse: string };
      readonly model?: string;
      readonly permissionMode?: AutomationPermissionModeView;
      readonly worktree?: boolean;
      readonly launch?: SessionLaunchOptions;
    }
  | {
      readonly kind: "command";
      readonly command: string;
      readonly args: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "notify";
      readonly channel?: string;
      readonly message: string;
    };

export interface AutomationPolicyView {
  readonly overlap: "skip" | "queue" | "parallel";
  readonly catchUp: "skip" | "once";
  readonly jitterSeconds: number;
  readonly maxItemsPerRun: number;
  readonly maxActiveSessions: number;
  readonly runTimeoutMinutes: number;
  readonly maxConsecutiveFailures: number;
  readonly maxRunsPerDay?: number | null;
  readonly maxTokensPerRun?: number | null;
  readonly maxTokensPerDay?: number | null;
  readonly budgetWarnRatio?: number | null;
  readonly activeWindow?: {
    readonly from: string;
    readonly to: string;
    readonly weekdays?: readonly number[];
  };
  readonly baseline?: "skip-existing" | "process-existing";
  readonly notify: {
    readonly channel?: string;
    readonly on: readonly ("started" | "finished" | "failed")[];
  };
}

export interface AutomationRunItemView {
  readonly key: string;
  readonly title: string;
  readonly url?: string;
  readonly sessionId?: string;
  readonly outcome?: string;
  /** Why this item was skipped (e.g. `branch_or_pr_exists`); localized in the UI. */
  readonly skipReason?: string;
  readonly blockers?: readonly { readonly id: string; readonly title?: string }[];
  readonly error?: string;
}

export interface AutomationRunView {
  readonly id: string;
  readonly automationId: string;
  readonly trigger: "schedule" | "catchup" | "manual" | "event" | "dryRun";
  readonly status: "running" | "ok" | "skipped" | "error" | "timeout" | "cancelled";
  readonly skipReason?: string;
  readonly skipCount?: number;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly items: readonly AutomationRunItemView[];
  readonly sessionIds: readonly string[];
  readonly tokens?: number;
  readonly cacheReadTokens?: number;
  readonly error?: string;
}

export interface AutomationBudgetItemView {
  readonly id: string;
  readonly name: string;
  readonly used: number;
  readonly limit?: number;
  readonly warnRatio: number;
  readonly paused: boolean;
}

export interface AutomationTokenBreakdownView {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface AutomationBudgetView {
  readonly day: string;
  readonly weights?: {
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
  readonly global: {
    readonly used: number;
    readonly limit?: number;
    readonly breakdown?: AutomationTokenBreakdownView;
  };
  readonly automations: readonly (AutomationBudgetItemView & {
    readonly breakdown?: AutomationTokenBreakdownView;
  })[];
}

export interface AutomationEnabledChangeView {
  readonly at: number;
  readonly enabled: boolean;
  readonly source: string;
  readonly actor?: string;
  readonly sessionId?: string;
  readonly reason?: string;
}

export interface AutomationView {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly scope: AutomationScopeView;
  readonly enabled: boolean;
  readonly trigger: AutomationTriggerView;
  readonly source?: {
    readonly id: string;
    readonly config: Readonly<Record<string, unknown>>;
  };
  readonly action: AutomationActionView;
  readonly policy: AutomationPolicyView;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Set on session reminders (`remind_me`): the session the prompt is delivered back into. */
  readonly metadata?: { readonly ownerSessionId?: string };
  readonly state: {
    readonly nextRunAt?: number;
    readonly lastRunId?: string;
    readonly consecutiveFailures: number;
    readonly pausedReason?: "failures" | "budget" | "manual" | "autopilot";
    readonly enabledChanges?: readonly AutomationEnabledChangeView[];
    readonly sourceCursor?: unknown;
    readonly baselineDone: boolean;
    readonly completedAt?: number;
  };
  readonly lastRun?: AutomationRunView;
  readonly nextRuns?: readonly number[];
  /** Plugin that owns the source (`core` = built-in). */
  readonly sourcePluginId?: string;
  /** Plugin that owns the action (`core` = built-in). */
  readonly actionPluginId?: string;
  /** Sessions derived from this automation that are still running. */
  readonly activeSessions: number;
  readonly maxActiveSessions: number;
}

export interface AutomationSourceView {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly scope: "project" | "global";
  readonly pluginId: string;
  readonly configSchema?: unknown;
  /** Why the source cannot run on this system; absent when it can. */
  readonly unavailableReason?: string;
}

export interface AutomationActionDescriptorView {
  readonly kind: "prompt" | "notify" | "command";
  readonly id: string;
  readonly description: string;
  readonly pluginId: string;
  /** `command` actions: the command's input schema, rendered as the args form. */
  readonly inputSchema?: JsonSchema;
}

interface AutomationsStoreState {
  readonly automations: readonly AutomationView[];
  readonly pausedAll: boolean;
  readonly sources: readonly AutomationSourceView[];
  readonly actions: readonly AutomationActionDescriptorView[];
  readonly budget: AutomationBudgetView | null;
  readonly runsByAutomation: Readonly<Record<string, readonly AutomationRunView[]>>;
  readonly loading: boolean;
  readonly runningIds: readonly string[];

  refresh: () => Promise<void>;
  refreshRuns: (automationId: string, limit?: number) => Promise<void>;
  setPausedAll: (paused: boolean) => Promise<void>;
  toggleEnabled: (id: string, enabled: boolean) => Promise<void>;
  runNow: (id: string, options?: { dryRun?: boolean }) => Promise<AutomationRunView>;
  cancelRun: (runId: string) => Promise<void>;
  removeAutomation: (id: string) => Promise<void>;
  pruneCompleted: (options?: {
    readonly scope?: "global" | "project";
    readonly project?: string;
  }) => Promise<{ readonly count: number; readonly removedIds: readonly string[] }>;
  saveAutomation: (payload: Record<string, unknown>, editingId?: string) => Promise<AutomationView>;
  /** Resolves with how many deduplication entries were cleared. */
  resetSeen: (id: string, key?: string) => Promise<number>;
}

let toggleSeq = 0;
const pendingEnabledById = new Map<string, { readonly enabled: boolean; readonly seq: number }>();

export const useAutomationsStore = create<AutomationsStoreState>((set, get) => ({
  automations: [],
  pausedAll: false,
  sources: [],
  actions: [],
  budget: null,
  runsByAutomation: {},
  loading: false,
  runningIds: [],

  refresh: async () => {
    set({ loading: true });
    try {
      const client = getCoreClient();
      const [list, status, sources, actions, budget] = await Promise.all([
        client.query<undefined, AutomationView[]>({ name: "automation.list" }),
        client.query<undefined, { pausedAll: boolean }>({
          name: "automation.status",
        }),
        client.query<undefined, AutomationSourceView[]>({
          name: "automation.sources",
        }),
        client
          .query<undefined, AutomationActionDescriptorView[]>({
            name: "automation.actions",
          })
          .catch(() => []),
        client
          .query<undefined, AutomationBudgetView>({
            name: "automation.budget",
          })
          .catch(() => null),
      ]);
      const rawItems = Array.isArray(list) ? list : [];
      const items = rawItems.map((item) => {
        const pending = pendingEnabledById.get(item.id);
        if (!pending || item.enabled === pending.enabled) {
          return item;
        }
        return {
          ...item,
          enabled: pending.enabled,
          state: pending.enabled
            ? { ...item.state, pausedReason: undefined }
            : { ...item.state, nextRunAt: undefined },
        };
      });
      set((state) => ({
        automations: items,
        pausedAll: Boolean(status?.pausedAll),
        sources: Array.isArray(sources) ? sources : [],
        actions: Array.isArray(actions) ? actions : [],
        budget: budget && typeof budget === "object" ? budget : state.budget,
      }));
    } catch {
      // Keep last known snapshot when disconnected transiently
    } finally {
      set({ loading: false });
    }
  },

  refreshRuns: async (automationId, limit = 25) => {
    try {
      const runs = await getCoreClient().query<{ id: string; limit: number }, AutomationRunView[]>({
        name: "automation.runs",
        params: { id: automationId, limit },
      });
      set((state) => ({
        runsByAutomation: {
          ...state.runsByAutomation,
          [automationId]: Array.isArray(runs) ? runs : [],
        },
      }));
    } catch {
      // Ignore transient query errors
    }
  },

  setPausedAll: async (paused) => {
    await getCoreClient().dispatch({
      name: paused ? "automation.pauseAll" : "automation.resumeAll",
      payload: {},
    });
    set({ pausedAll: paused });
  },

  toggleEnabled: async (id, enabled) => {
    const seq = ++toggleSeq;
    pendingEnabledById.set(id, { enabled, seq });
    set((state) => ({
      automations: state.automations.map((item) =>
        item.id === id
          ? {
              ...item,
              enabled,
              state: enabled
                ? { ...item.state, pausedReason: undefined }
                : { ...item.state, nextRunAt: undefined },
            }
          : item,
      ),
    }));
    try {
      await getCoreClient().dispatch({
        name: enabled ? "automation.enable" : "automation.disable",
        payload: { id },
      });
      if (pendingEnabledById.get(id)?.seq === seq) {
        pendingEnabledById.delete(id);
      }
      await get().refresh();
    } catch (err) {
      if (pendingEnabledById.get(id)?.seq === seq) {
        pendingEnabledById.delete(id);
        await get().refresh();
      }
      throw err;
    }
  },

  runNow: async (id, options) => {
    set((state) => ({
      runningIds: state.runningIds.includes(id) ? state.runningIds : [...state.runningIds, id],
    }));
    try {
      const run = await getCoreClient().dispatch<
        { id: string; dryRun?: boolean; wait?: boolean },
        AutomationRunView
      >({
        name: "automation.run",
        payload: {
          id,
          ...(options?.dryRun ? { dryRun: true } : {}),
          wait: Boolean(options?.dryRun),
        },
      });
      await get().refresh();
      return run;
    } finally {
      set((state) => ({
        runningIds: state.runningIds.filter((rid) => rid !== id),
      }));
    }
  },

  cancelRun: async (runId) => {
    await getCoreClient().dispatch({
      name: "automation.cancel",
      payload: { runId },
    });
    await get().refresh();
  },

  removeAutomation: async (id) => {
    await getCoreClient().dispatch({
      name: "automation.remove",
      payload: { id },
    });
    await get().refresh();
  },

  pruneCompleted: async (options) => {
    const res = await getCoreClient().dispatch<
      Record<string, unknown>,
      { readonly ok: boolean; readonly count: number; readonly removedIds: readonly string[] }
    >({
      name: "automation.prune",
      payload: {
        ...(options?.scope ? { scope: options.scope } : {}),
        ...(options?.project ? { project: options.project } : {}),
      },
    });
    await get().refresh();
    return { count: res.count ?? 0, removedIds: res.removedIds ?? [] };
  },

  saveAutomation: async (payload, editingId) => {
    const saved = await getCoreClient().dispatch<Record<string, unknown>, AutomationView>({
      name: editingId ? "automation.update" : "automation.create",
      payload: editingId ? { id: editingId, ...payload } : payload,
    });
    await get().refresh();
    return saved;
  },

  resetSeen: async (id, key) => {
    const res = await getCoreClient().dispatch<
      { id: string; key?: string },
      { readonly removed?: number }
    >({
      name: "automation.seen.reset",
      payload: { id, ...(key ? { key } : {}) },
    });
    return res?.removed ?? 0;
  },
}));
