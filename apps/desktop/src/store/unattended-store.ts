import { create } from "zustand";
import { getCoreClient } from "./session-store.ts";

export type UnattendedAlertKind = "stalled";

export type PresenceStateView = "present" | "away";
export type PresenceSourceView = "manual" | "system" | "default";
export type PresenceModeView = "present" | "away" | "auto";

export interface PresenceView {
  readonly state: PresenceStateView;
  readonly source: PresenceSourceView;
  readonly since: number;
  readonly manualOverride?: PresenceStateView;
}

export interface BriefingView {
  readonly generatedAt: number;
  readonly since: number;
  readonly completed: readonly { readonly sessionId: string }[];
  readonly merged: readonly { readonly sessionId: string }[];
  readonly prOpen: readonly { readonly sessionId: string }[];
  readonly pending: readonly UnattendedLedgerItemView[];
  readonly decisions: readonly UnattendedLedgerItemView[];
}

export interface UnattendedOptionView {
  readonly label: string;
  readonly consequence?: string;
}

export type UnattendedDeciderKindView = "user" | "secretary" | "external" | "session";

export interface UnattendedDeciderView {
  readonly kind: UnattendedDeciderKindView;
  readonly id?: string;
  readonly label?: string;
}

export type UnattendedDecisionStatusView = "active" | "reversed" | "withdrawn";
export type UnattendedDeliveryStateView = "pending" | "delivered" | "undelivered";

export interface UnattendedDeliveryView {
  readonly state: UnattendedDeliveryStateView;
  readonly attempts: number;
  readonly error?: string;
  readonly sessionId?: string;
  readonly updatedAt?: number;
}

export interface UnattendedLedgerItemView {
  readonly id: string;
  readonly code?: string;
  readonly batchId?: string;
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly kind: "decision" | "blocker" | "incident";
  readonly occurrences?: number;
  readonly summary: string;
  readonly detail?: string;
  readonly topic?: string;
  readonly choice?: string;
  readonly basis?: string;
  readonly decider?: UnattendedDeciderView;
  readonly eventKey?: string;
  readonly reversible?: boolean;
  readonly irreversibleReason?: string;
  readonly status?: UnattendedDecisionStatusView;
  readonly reversesId?: string;
  readonly reversedById?: string;
  readonly delivery?: UnattendedDeliveryView;
  readonly seenAt?: number;
  readonly point?: string;
  readonly question?: string;
  readonly options?: readonly UnattendedOptionView[];
  readonly recommend?: string;
  readonly resume?: string;
  readonly scene?: string;
  readonly issue?: string;
  readonly source: string;
  readonly resolved: boolean;
  readonly resolvedChoice?: string;
  readonly resolvedNote?: string;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface UnattendedStatusView {
  readonly globalOn: boolean;
  readonly activeForSession: boolean;
  readonly runningManagedCount: number;
  readonly unresolvedBlockerCount: number;
  readonly decisionCount: number;
  readonly alert?: UnattendedAlertKind;
  readonly globalState?: {
    readonly scope: string;
    readonly note?: string;
    readonly startedAt?: number;
    readonly autoContinueCount: number;
  };
}

export interface UnattendedReportView {
  readonly scope: string;
  readonly batchId?: string;
  readonly repoRoot?: string;
  readonly generatedAt: number;
  readonly durationMs: number;
  readonly autoContinueCount: number;
  readonly decisions: readonly UnattendedLedgerItemView[];
  readonly unresolvedBlockers: readonly UnattendedLedgerItemView[];
  readonly resolvedBlockers: readonly UnattendedLedgerItemView[];
  readonly incidents?: readonly UnattendedLedgerItemView[];
  readonly clearedLedger: boolean;
  readonly markdown: string;
}

interface UnattendedStoreState {
  status: UnattendedStatusView;
  blockers: readonly UnattendedLedgerItemView[];
  resolvedBlockers: readonly UnattendedLedgerItemView[];
  decisions: readonly UnattendedLedgerItemView[];
  incidents: readonly UnattendedLedgerItemView[];
  lastReport: UnattendedReportView | null;
  busy: boolean;
  presence: PresenceView;
  setPresence: (mode: PresenceModeView) => Promise<void>;
  refreshAll: () => Promise<void>;
  setGlobal: (on: boolean, options?: { note?: string; cwd?: string }) => Promise<UnattendedReportView | undefined>;
  toggleGlobal: (cwd?: string) => Promise<UnattendedReportView | undefined>;
  resolveBlocker: (
    id: string,
    options?: { choice?: string; note?: string; resumeSession?: boolean },
  ) => Promise<{
    readonly resolved: boolean;
    readonly resumedSession: boolean;
    readonly resumedSessionId?: string;
    readonly createdHandoffSession?: boolean;
  }>;
  resolveBlockersBatch: (ids: readonly string[], choice?: string) => Promise<number>;
  resumeInSession: (sessionId?: string, repoRoot?: string) => Promise<{
    readonly started: boolean;
    readonly sessionId?: string;
  }>;
  reverseDecision: (
    id: string,
    options: { choice?: string; note?: string; withdraw?: boolean },
  ) => Promise<{
    readonly reversed: boolean;
    readonly status?: UnattendedDecisionStatusView;
    readonly delivered?: boolean;
    readonly deliveryError?: string;
    readonly reversalId?: string;
  }>;
  redeliverDecision: (id: string) => Promise<{
    readonly delivered: boolean;
    readonly error?: string;
  }>;
  markDecisionsSeen: (options: {
    ids?: readonly string[];
    all?: boolean;
  }) => Promise<number>;
}

const DEFAULT_STATUS: UnattendedStatusView = {
  globalOn: false,
  activeForSession: false,
  runningManagedCount: 0,
  unresolvedBlockerCount: 0,
  decisionCount: 0,
};

export const useUnattendedStore = create<UnattendedStoreState>((set, get) => ({
  status: DEFAULT_STATUS,
  blockers: [],
  resolvedBlockers: [],
  decisions: [],
  incidents: [],
  lastReport: null,
  busy: false,
  presence: { state: "present", source: "default", since: 0 },

  setPresence: async (mode) => {
    if (get().busy) return;
    set({ busy: true });
    try {
      const presence = await getCoreClient().dispatch<{ mode: PresenceModeView }, PresenceView>({
        name: "presence.set",
        payload: { mode },
      });
      if (presence) set({ presence });
      await get().refreshAll();
    } finally {
      set({ busy: false });
    }
  },

  refreshAll: async () => {
    const client = getCoreClient();
    try {
      const [status, allBlockers, decisions, incidents, presence] = await Promise.all([
        client.query<Record<string, never>, UnattendedStatusView>({
          name: "unattended.status",
          params: {},
        }),
        client.query<{ all: boolean }, readonly UnattendedLedgerItemView[]>({
          name: "unattended.blockers",
          params: { all: true },
        }),
        client
          .query<Record<string, never>, readonly UnattendedLedgerItemView[]>({
            name: "unattended.decisions",
            params: {},
          })
          .catch(() => [] as readonly UnattendedLedgerItemView[]),
        client
          .query<Record<string, never>, readonly UnattendedLedgerItemView[]>({
            name: "unattended.incidents",
            params: {},
          })
          .catch(() => [] as readonly UnattendedLedgerItemView[]),
        client.query<Record<string, never>, PresenceView>({
          name: "presence.get",
          params: {},
        }),
      ]);
      const list = allBlockers ?? [];
      set({
        ...(status ? { status } : {}),
        ...(presence ? { presence } : {}),
        blockers: list.filter((b) => !b.resolved),
        resolvedBlockers: list
          .filter((b) => b.resolved)
          .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt)),
        decisions: [...(decisions ?? [])].sort((a, b) => b.createdAt - a.createdAt),
        incidents: [...(incidents ?? [])].sort((a, b) => b.createdAt - a.createdAt),
      });
    } catch {
      // Ignore transient query errors during reconnect
    }
  },

  setGlobal: async (on, options) => {
    if (get().busy) return undefined;
    set({ busy: true });
    try {
      const res = await getCoreClient().dispatch<
        { scope: "all"; on: boolean; note?: string; cwd?: string },
        {
          status?: UnattendedStatusView;
          report?: UnattendedReportView;
        }
      >({
        name: "unattended.set",
        payload: {
          scope: "all",
          on,
          ...(options?.note ? { note: options.note } : {}),
          ...(options?.cwd ? { cwd: options.cwd } : {}),
        },
      });
      if (res?.report) {
        set({ lastReport: res.report });
      } else if (on) {
        set({ lastReport: null });
      }
      await get().refreshAll();
      return res?.report;
    } finally {
      set({ busy: false });
    }
  },

  toggleGlobal: async (cwd) => {
    const nextOn = !get().status.globalOn;
    return get().setGlobal(nextOn, cwd ? { cwd } : undefined);
  },

  resolveBlocker: async (id, options) => {
    try {
      const res = await getCoreClient().dispatch<
        { id: string; choice?: string; note?: string; resumeSession?: boolean },
        {
          resolved: boolean;
          resumedSession?: boolean;
          resumedSessionId?: string;
          createdHandoffSession?: boolean;
        }
      >({
        name: "unattended.resolve",
        payload: {
          id,
          ...(options?.choice ? { choice: options.choice } : {}),
          ...(options?.note ? { note: options.note } : {}),
          ...(options?.resumeSession ? { resumeSession: true } : {}),
        },
      });
      await get().refreshAll();
      return {
        resolved: Boolean(res?.resolved),
        resumedSession: Boolean(res?.resumedSession),
        ...(res?.resumedSessionId ? { resumedSessionId: res.resumedSessionId } : {}),
        ...(res?.createdHandoffSession ? { createdHandoffSession: true } : {}),
      };
    } catch {
      return { resolved: false, resumedSession: false };
    }
  },

  resolveBlockersBatch: async (ids, choice) => {
    if (ids.length === 0) return 0;
    try {
      const res = await getCoreClient().dispatch<
        { ids: readonly string[]; choice?: string },
        { resolvedCount?: number }
      >({
        name: "unattended.resolve-batch",
        payload: {
          ids,
          ...(choice ? { choice } : {}),
        },
      });
      await get().refreshAll();
      return res?.resolvedCount ?? 0;
    } catch {
      await get().refreshAll();
      return 0;
    }
  },

  resumeInSession: async (sessionId, repoRoot) => {
    try {
      const res = await getCoreClient().dispatch<
        { sessionId?: string; repoRoot?: string },
        { started: boolean; sessionId?: string }
      >({
        name: "unattended.resume",
        payload: {
          ...(sessionId ? { sessionId } : {}),
          ...(repoRoot ? { repoRoot } : {}),
        },
      });
      return {
        started: Boolean(res?.started),
        ...(res?.sessionId ? { sessionId: res.sessionId } : {}),
      };
    } catch {
      return { started: false };
    }
  },

  reverseDecision: async (id, options) => {
    const res = await getCoreClient().dispatch<
      { id: string; choice?: string; note?: string; withdraw?: boolean },
      {
        reversed: boolean;
        status: UnattendedDecisionStatusView;
        delivered: boolean;
        deliveryError?: string;
        reversal?: { id?: string };
      }
    >({
      name: "unattended.reverse",
      payload: {
        id,
        ...(options.choice ? { choice: options.choice } : {}),
        ...(options.note ? { note: options.note } : {}),
        ...(options.withdraw ? { withdraw: true } : {}),
      },
    });
    await get().refreshAll();
    return {
      reversed: Boolean(res?.reversed),
      status: res?.status,
      delivered: Boolean(res?.delivered),
      ...(res?.deliveryError ? { deliveryError: res.deliveryError } : {}),
      ...(res?.reversal?.id ? { reversalId: res.reversal.id } : {}),
    };
  },

  redeliverDecision: async (id) => {
    const res = await getCoreClient().dispatch<
      { id: string },
      { delivered: boolean; error?: string }
    >({
      name: "unattended.redeliver",
      payload: { id },
    });
    await get().refreshAll();
    return {
      delivered: Boolean(res?.delivered),
      ...(res?.error ? { error: res.error } : {}),
    };
  },

  markDecisionsSeen: async (options) => {
    const res = await getCoreClient().dispatch<
      { ids?: readonly string[]; all?: boolean },
      { updatedCount?: number }
    >({
      name: "unattended.seen",
      payload: {
        ...(options.ids && options.ids.length > 0 ? { ids: options.ids } : {}),
        ...(options.all ? { all: true } : {}),
      },
    });
    await get().refreshAll();
    return res?.updatedCount ?? 0;
  },
}));
