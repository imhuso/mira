import { useEffect } from "react";
import { create } from "zustand";
import { pathKey } from "./projects-store.ts";
import { getCoreClient, useSessionStore } from "./session-store.ts";

export type AutopilotMode = "batch" | "rolling";
export type AutopilotStoppedReason =
  | "user"
  | "no_items"
  | "failure_rate"
  | "target_reached"
  | "drained";
export type AutopilotItemState =
  | "running"
  | "merged"
  | "completed"
  | "pr_open"
  | "failed"
  | "taken_over"
  | "skipped"
  | "stopped";

/** An open question or approval only the user can answer. */
export interface AutopilotUserWaitView {
  readonly reason: "ask" | "approval";
  readonly title?: string;
  /** When the earliest open request was raised (epoch ms). */
  readonly since: number;
  /** Session holding the request; a child session when a child raised it. */
  readonly sessionId: string;
  readonly requestId: string;
  readonly count: number;
}

export interface AutopilotBlockerRefView {
  readonly id: string;
  readonly title?: string;
}

export type AutopilotTimelineKind =
  | "started"
  | "waiting"
  | "resumed"
  | "pr_opened"
  | "pr_merged"
  | "finished";

export type AutopilotEmptySlotReason =
  | "dependency"
  | "claimed"
  | "awaiting_user"
  | "awaiting_batch"
  | "queue_hold"
  | "no_candidates"
  | "scope_exhausted"
  | "target_reached"
  | "other";

/** Why one free slot has nothing running in it. */
export interface AutopilotEmptySlotView {
  readonly reason: AutopilotEmptySlotReason;
  readonly issueId?: string;
  readonly blockedBy?: readonly string[];
}

export interface AutopilotItemView {
  readonly issueId: string;
  readonly title: string;
  readonly sessionId?: string;
  readonly model?: string;
  readonly modelReason?: string;
  readonly state: AutopilotItemState;
  readonly skipReason?: string;
  readonly blockers?: readonly AutopilotBlockerRefView[];
  readonly retries: number;
  /** Set while a `running` item waits for the user; it frees its slot meanwhile. */
  readonly userWait?: AutopilotUserWaitView;
  readonly finishedAt?: number;
  /** When work on the issue first started (epoch ms); absent for older records. */
  readonly startedAt?: number;
  readonly resultSummary?: string;
  readonly currentActivity?: string;
  readonly lastActivityAt?: number;
  readonly timeline?: readonly { readonly kind: AutopilotTimelineKind; readonly at: number }[];
}

export interface AutopilotProgressView {
  readonly done: number;
  readonly failed?: number;
  /** Items being worked on, excluding `awaitingUser`. */
  readonly running: number;
  /** Items waiting for the user; missing means 0. */
  readonly awaitingUser?: number;
  readonly remaining: number;
  /** Waiting issues beyond the target. */
  readonly outOfScope?: number;
  readonly total: number;
  readonly target?: number;
  /** Really delivered items only; absent on older Core snapshots. */
  readonly delivered?: number;
  readonly takenOver?: number;
}

export interface AutopilotDriverRef {
  readonly id: string;
  readonly label: string;
}

export interface AutopilotDriverView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly builtin: boolean;
}

export interface AutopilotPlanCandidateView {
  readonly issueId: string;
  readonly title: string;
  readonly priority?: "high" | "medium" | "low";
}

export type AutopilotExcludedReason =
  | "path_overlap"
  | "branch_or_pr_exists"
  | "unreleased_claim"
  | "claim_expired"
  | "external_author"
  | "blocked_dependency"
  | "parent_issue"
  | "missing_required_comment"
  | "active_session"
  | "label_mismatch"
  | "blocking_label"
  | "other";

export interface AutopilotExcludedActionView {
  readonly kind: "release_claim" | "prune_worktrees";
  readonly command: string;
  readonly params: Readonly<Record<string, unknown>>;
}

/** An issue autopilot cannot queue right now, with the reason it was held back. */
export interface AutopilotExcludedCandidateView {
  readonly issueId: string;
  readonly title: string;
  readonly priority?: "high" | "medium" | "low";
  readonly reason: AutopilotExcludedReason | string;
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly action?: AutopilotExcludedActionView;
}

export interface AutopilotPendingBatchApprovalView {
  readonly nextBatch: number;
  readonly candidates: readonly AutopilotPlanCandidateView[];
}

export interface AutopilotQueueHoldView {
  readonly since: number;
  readonly queued: number;
  readonly inUse: number;
  readonly limit: number | null;
  readonly resumeAt: number;
}

export interface AutopilotStatusView {
  readonly cwd: string;
  readonly enabled: boolean;
  readonly mode: AutopilotMode;
  readonly batchSize: number;
  readonly batch: number;
  readonly driver?: AutopilotDriverRef;
  /** Grows each time the driver is changed; absent on older Core snapshots. */
  readonly driverEpoch?: number;
  /** When an external driver last reported in. */
  readonly driverLastActivityAt?: number;
  /** Automatic takeovers, oldest first. */
  readonly driverTakeovers?: readonly {
    readonly at: number;
    readonly fromDriverLabel: string;
    readonly idleMs: number;
    readonly pendingCount: number;
  }[];
  /** Only on a start reply for a run that was already on. */
  readonly alreadyRunning?: boolean;
  /** `false` on a start reply that asked for another driver and did not change it. */
  readonly driverSwitched?: boolean;
  readonly cursor?: number;
  readonly items: readonly AutopilotItemView[];
  /** Sessions the user took over (any batch) that can be handed back now. */
  readonly takenOver?: readonly AutopilotItemView[];
  readonly progress?: AutopilotProgressView;
  /** Set while the run only works on the issues it was started with. */
  readonly issueScope?: {
    /** Issues outside the limit that could start now; absent until known. */
    readonly outsideReady?: number;
  };
  readonly queuedCandidates?: readonly AutopilotPlanCandidateView[];
  readonly excludedCandidates?: readonly AutopilotExcludedCandidateView[];
  readonly stoppedReason?: AutopilotStoppedReason;
  /** Finishing current work before stopping; no new issues are started. */
  readonly draining?: { readonly remaining: number };
  /** Holding off starting new issues while the global teammate queue is long. */
  readonly queueHold?: AutopilotQueueHoldView;
  /** One entry per free slot, up to a preview limit. */
  readonly emptySlots?: readonly AutopilotEmptySlotView[];
  /** Nothing is ready to start; new issues are picked up automatically. */
  readonly standby?: boolean;
  readonly dispatching?: boolean;
  readonly confirmBatches?: boolean;
  readonly awaitingBatchApproval?: AutopilotPendingBatchApprovalView;
}

export interface AutopilotBatchView {
  readonly batch: number;
  readonly items: readonly AutopilotItemView[];
  readonly finishedAt?: number;
}
export interface AutopilotSwitchDriverFailure {
  readonly cwd: string;
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string };
}

export interface AutopilotSwitchDriverResult {
  /** True only when every requested project was switched. */
  readonly ok: boolean;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: readonly (
    | { readonly cwd: string; readonly ok: true; readonly status: AutopilotStatusView }
    | AutopilotSwitchDriverFailure
  )[];
}

export type AutopilotSwitchDriverInput = { readonly driver: string } & (
  | { readonly cwd: string; readonly cwds?: never; readonly all?: never }
  | { readonly cwds: readonly string[]; readonly cwd?: never; readonly all?: never }
  | { readonly all: true; readonly cwd?: never; readonly cwds?: never }
);


export const AUTOPILOT_DEFAULT_MODE: AutopilotMode = "rolling";
export const AUTOPILOT_DEFAULT_BATCH_SIZE = 4;
export const AUTOPILOT_MIN_BATCH_SIZE = 1;
/** Higher concurrency is allowed, but the user is warned first. */
export const AUTOPILOT_BATCH_SIZE_WARN_ABOVE = 8;
export const AUTOPILOT_DEFAULT_TARGET = 5;
export const AUTOPILOT_MAX_TARGET = 999;

export function autopilotKey(cwd: string): string {
  return pathKey(cwd) || ".";
}

/** Items that reached a final state (everything except `running`). */
export function autopilotDoneCount(items: readonly AutopilotItemView[]): number {
  return items.filter((i) => i.state !== "running").length;
}

/** The wait of an unfinished item; a leftover value on a finished item is ignored. */
export function autopilotUserWait(item: AutopilotItemView): AutopilotUserWaitView | undefined {
  return item.state === "running" ? item.userWait : undefined;
}

/** Resolves pool progress, falling back to local item counts for older Core snapshots. */
export function resolveAutopilotProgress(
  status: AutopilotStatusView,
): AutopilotProgressView & { readonly awaitingUser: number } {
  if (status.progress) {
    return { ...status.progress, awaitingUser: status.progress.awaitingUser ?? 0 };
  }
  let done = 0;
  let running = 0;
  let awaitingUser = 0;
  let failed = 0;
  let takenOver = 0;
  for (const item of status.items) {
    if (autopilotUserWait(item)) {
      awaitingUser += 1;
    } else if (item.state === "running") {
      running += 1;
    } else if (item.state === "failed") {
      failed += 1;
    } else if (item.state !== "skipped" && item.state !== "stopped") {
      done += 1;
      if (item.state === "taken_over") takenOver += 1;
    }
  }
  const remaining = status.enabled ? (status.queuedCandidates?.length ?? 0) : 0;
  return {
    done,
    failed,
    running,
    awaitingUser,
    remaining,
    total: done + running + awaitingUser + remaining,
    delivered: done - takenOver,
    takenOver,
  };
}

/**
 * Finds the active Autopilot run + item currently driving a given session.
 * Returns `null` once the project stops Autopilot or the item leaves `running`
 * (e.g. merged, failed, or `taken_over` by an explicit takeover; a plain user
 * message keeps the session managed).
 */
export function findRunningAutopilotForSession(
  byCwd: Readonly<Record<string, AutopilotStatusView>>,
  sessionId: string | null | undefined,
): { readonly status: AutopilotStatusView; readonly item: AutopilotItemView } | null {
  if (!sessionId) return null;
  for (const status of Object.values(byCwd)) {
    if (!status.enabled) continue;
    const item = status.items.find(
      (candidate) => candidate.sessionId === sessionId && candidate.state === "running",
    );
    if (item) return { status, item };
  }
  return null;
}

/** Finds the enabled run that can take a user-held session back. */
export function findTakenOverAutopilotForSession(
  byCwd: Readonly<Record<string, AutopilotStatusView>>,
  sessionId: string | null | undefined,
): { readonly status: AutopilotStatusView; readonly item: AutopilotItemView } | null {
  if (!sessionId) return null;
  for (const status of Object.values(byCwd)) {
    if (!status.enabled) continue;
    const item = status.takenOver?.find((candidate) => candidate.sessionId === sessionId);
    if (item) return { status, item };
  }
  return null;
}

interface AutopilotStoreState {
  readonly byCwd: Readonly<Record<string, AutopilotStatusView>>;
  readonly busyCwd: readonly string[];
  readonly drivers: readonly AutopilotDriverView[];
  apply: (status: AutopilotStatusView) => void;
  refresh: () => Promise<void>;
  fetchDrivers: () => Promise<readonly AutopilotDriverView[]>;
  start: (
    cwd: string,
    options: {
      batchSize: number;
      mode: AutopilotMode;
      driver?: string;
      driverLabel?: string;
      confirmBatches?: boolean;
      async?: boolean;
      target?: number;
    },
  ) => Promise<AutopilotStatusView>;
  /** Changes the driver of one or every managed project; running work continues. */
  switchDriver: (input: AutopilotSwitchDriverInput) => Promise<AutopilotSwitchDriverResult>;
  /** Changes the delivery target of a running autopilot; `null` removes the limit. */
  setTarget: (cwd: string, target: number | null) => Promise<AutopilotStatusView>;
  /** Changes how many issues a running autopilot works on at once. */
  setBatchSize: (cwd: string, batchSize: number) => Promise<AutopilotStatusView>;
  /** Lets a run limited to chosen issues pick up every issue; running work continues. */
  clearScope: (cwd: string) => Promise<AutopilotStatusView>;
  /** Number of issues autopilot could pick up right now. */
  fetchAvailable: (cwd: string) => Promise<number | undefined>;
  advance: (
    cwd: string,
    options?: {
      ids?: readonly string[];
      async?: boolean;
    },
  ) => Promise<AutopilotStatusView>;
  /** Stops now, or with `afterCurrent` once the work in progress is done. */
  stop: (cwd: string, options?: { afterCurrent?: boolean }) => Promise<AutopilotStatusView>;
  /** Cancels a pending "stop after current work". */
  resume: (cwd: string) => Promise<AutopilotStatusView>;
  /** Runs an unblock action, then re-reads which issues are still held back. */
  runExcludedAction: (cwd: string, action: AutopilotExcludedActionView) => Promise<void>;
  /** Hands a session the user took over back to Autopilot. */
  adopt: (cwd: string, sessionId: string) => Promise<AutopilotStatusView>;
  /** Stops Autopilot from following one managed session. */
  takeover: (cwd: string, sessionId: string) => Promise<AutopilotStatusView>;
  fetchBatches: (cwd: string, limit?: number) => Promise<readonly AutopilotBatchView[]>;
}

export const useAutopilotStore = create<AutopilotStoreState>((set, get) => {
  const setBusy = (key: string, on: boolean) => {
    const rest = get().busyCwd.filter((k) => k !== key);
    set({ busyCwd: on ? [...rest, key] : rest });
  };
  const dispatchForSession = async (
    name: "autopilot.adopt" | "autopilot.takeover",
    cwd: string,
    sessionId: string,
  ) => {
    const key = autopilotKey(cwd);
    setBusy(key, true);
    try {
      const status = await getCoreClient().dispatch<{ sessionId: string }, AutopilotStatusView>({
        name,
        payload: { sessionId },
      });
      get().apply(status);
      return status;
    } finally {
      setBusy(key, false);
    }
  };
  return {
    byCwd: {},
    busyCwd: [],
    drivers: [],

    apply(status) {
      set({ byCwd: { ...get().byCwd, [autopilotKey(status.cwd)]: status } });
    },

    async refresh() {
      const res = await getCoreClient().query<
        Record<string, never>,
        AutopilotStatusView | readonly AutopilotStatusView[]
      >({ name: "autopilot.status", params: {} });
      const list: readonly AutopilotStatusView[] = Array.isArray(res)
        ? res
        : res
          ? [res as AutopilotStatusView]
          : [];
      const next: Record<string, AutopilotStatusView> = {};
      for (const s of list) next[autopilotKey(s.cwd)] = s;
      set({ byCwd: next });
    },

    async fetchDrivers() {
      const res = await getCoreClient().query<
        Record<string, never>,
        readonly AutopilotDriverView[]
      >({ name: "autopilot.drivers", params: {} });
      const list = Array.isArray(res) ? res : [];
      set({ drivers: list });
      return list;
    },

    async start(cwd, options) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const payload: {
          cwd: string;
          batchSize: number;
          mode: AutopilotMode;
          driver?: string;
          driverLabel?: string;
          confirmBatches?: boolean;
          async?: boolean;
          target?: number;
        } = {
          cwd,
          batchSize: options.batchSize,
          mode: options.mode,
          ...(options.target !== undefined ? { target: options.target } : {}),
          ...(options.driver ? { driver: options.driver } : {}),
          ...(options.driverLabel ? { driverLabel: options.driverLabel } : {}),
          ...(options.confirmBatches ? { confirmBatches: true } : {}),
          ...(options.async ? { async: true } : {}),
        };
        const status = await getCoreClient().dispatch<typeof payload, AutopilotStatusView>({
          name: "autopilot.start",
          payload,
        });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async switchDriver(input) {
      const keys = input.all
        ? Object.values(get().byCwd)
            .filter((status) => status.enabled)
            .map((status) => autopilotKey(status.cwd))
        : (input.cwds ?? [input.cwd]).map(autopilotKey);
      for (const key of keys) setBusy(key, true);
      try {
        const result = await getCoreClient().dispatch<
          AutopilotSwitchDriverInput,
          AutopilotSwitchDriverResult
        >({ name: "autopilot.switch-driver", payload: input });
        for (const entry of result.results) {
          if (entry.ok) get().apply(entry.status);
        }
        return result;
      } finally {
        for (const key of keys) setBusy(key, false);
      }
    },

    async setTarget(cwd, target) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const payload: { cwd: string; target?: number; all?: boolean } = {
          cwd,
          ...(target === null ? { all: true } : { target }),
        };
        const status = await getCoreClient().dispatch<typeof payload, AutopilotStatusView>({
          name: "autopilot.set-target",
          payload,
        });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async setBatchSize(cwd, batchSize) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const status = await getCoreClient().dispatch<
          { cwd: string; batchSize: number },
          AutopilotStatusView
        >({ name: "autopilot.set-batch-size", payload: { cwd, batchSize } });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async clearScope(cwd) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const status = await getCoreClient().dispatch<{ cwd: string }, AutopilotStatusView>({
          name: "autopilot.clear-scope",
          payload: { cwd },
        });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async fetchAvailable(cwd) {
      const plan = await getCoreClient().query<{ cwd: string }, { available?: number }>({
        name: "autopilot.plan",
        params: { cwd },
      });
      return plan?.available;
    },

    async advance(cwd, options) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const payload: {
          cwd: string;
          ids?: readonly string[];
          async?: boolean;
        } = {
          cwd,
          ...(options?.ids && options.ids.length > 0 ? { ids: options.ids } : {}),
          ...(options?.async ? { async: true } : {}),
        };
        const status = await getCoreClient().dispatch<typeof payload, AutopilotStatusView>({
          name: "autopilot.advance",
          payload,
        });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async stop(cwd, options) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const payload: { cwd: string; afterCurrent?: boolean } = {
          cwd,
          ...(options?.afterCurrent ? { afterCurrent: true } : {}),
        };
        const status = await getCoreClient().dispatch<typeof payload, AutopilotStatusView>({
          name: "autopilot.stop",
          payload,
        });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async resume(cwd) {
      const key = autopilotKey(cwd);
      setBusy(key, true);
      try {
        const status = await getCoreClient().dispatch<{ cwd: string }, AutopilotStatusView>({
          name: "autopilot.resume",
          payload: { cwd },
        });
        get().apply(status);
        return status;
      } finally {
        setBusy(key, false);
      }
    },

    async runExcludedAction(cwd, action) {
      const client = getCoreClient();
      await client.dispatch({ name: action.command, payload: action.params });
      // The action already succeeded: a failed re-read must not be reported as its failure.
      const [plan, snapshot] = await Promise.allSettled([
        client.query<{ cwd: string }, { excluded?: readonly AutopilotExcludedCandidateView[] }>({
          name: "autopilot.plan",
          params: { cwd },
        }),
        client.query<Record<string, never>, AutopilotStatusView | readonly AutopilotStatusView[]>({
          name: "autopilot.status",
          params: {},
        }),
      ]);
      const key = autopilotKey(cwd);
      const list =
        snapshot.status === "fulfilled" && snapshot.value
          ? ([] as AutopilotStatusView[]).concat(snapshot.value)
          : [];
      const next = list.find((s) => autopilotKey(s.cwd) === key) ?? get().byCwd[key];
      if (!next) return;
      const excluded = plan.status === "fulfilled" ? plan.value?.excluded : undefined;
      get().apply(excluded ? { ...next, excludedCandidates: excluded.slice(0, 20) } : next);
    },

    adopt(cwd, sessionId) {
      return dispatchForSession("autopilot.adopt", cwd, sessionId);
    },

    takeover(cwd, sessionId) {
      return dispatchForSession("autopilot.takeover", cwd, sessionId);
    },

    async fetchBatches(cwd, limit = 20) {
      return getCoreClient().query<{ cwd: string; limit: number }, AutopilotBatchView[]>({
        name: "autopilot.batches",
        params: { cwd, limit },
      });
    },
  };
});

/** Keeps the store in sync with Core: initial snapshot plus live `autopilot.updated`. */
export function useAutopilotSync(): void {
  const connected = useSessionStore((s) => s.connectionState === "connected");
  useEffect(() => {
    if (!connected) return;
    const unsub = getCoreClient().subscribe<AutopilotStatusView>(
      "autopilot.updated",
      ({ payload }) => {
        if (payload && typeof payload.cwd === "string") {
          useAutopilotStore.getState().apply(payload);
        }
      },
    );
    void useAutopilotStore
      .getState()
      .refresh()
      .catch(() => {});
    return unsub;
  }, [connected]);
}
