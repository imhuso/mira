import type { SessionSummary } from "../store/session-store.ts";
import { isOutcomeDeliveryMismatch } from "./delivery.ts";

export const PROJECT_VISIBLE_SESSIONS_LIMIT = 20;

export type ProjectActivityState = "waiting" | "running" | "error" | "idle";

export interface ProjectActivitySummary {
  /** Root threads (with subagents rolled up) per sidebar lane. */
  readonly runningCount: number;
  readonly stuckCount: number;
  readonly problemCount: number;
  readonly state: ProjectActivityState;
  readonly isWorking: boolean;
}

/**
 * The one answer to "what do I do with this thread?" — every sidebar surface
 * (row mark, project badge, status tabs, top-bar pill) derives from this.
 * - running:  working; leave it.
 * - stuck:    waiting on you (approval / answer / stalled / "please look" / blocked).
 * - problem:  errored, or claims done while delivery facts disagree.
 * - wrapping: finished talking, but delivery (commit/push/PR), open todos or a
 *             pending reminder remain; leave it.
 * - done:     delivered, or reported done with nothing to deliver.
 * - plain:    nothing to say (no outcome, nothing to deliver).
 */
export type SessionLane = "running" | "stuck" | "problem" | "wrapping" | "done" | "plain";

export function sessionLane(
  session: SessionSummary,
  waitingSessionIds: ReadonlySet<string>,
): SessionLane {
  if (waitingSessionIds.has(session.id)) {
    return "stuck";
  }
  const act = session.activity?.state;
  if (
    session.status === "running" ||
    act === "thinking" ||
    act === "tool" ||
    act === "waiting_agents"
  ) {
    return "running";
  }
  if (session.status === "error" || isOutcomeDeliveryMismatch(session)) return "problem";
  const outcome = session.outcome?.state;
  const d = session.delivery;
  if ((d && !d.archivable) || outcome === "background" || session.pendingWork) {
    return "wrapping";
  }
  // `none` only says there is nothing to deliver, not that the work is finished.
  if ((d && d.state !== "none") || outcome === "done" || outcome === "can_close") {
    return "done";
  }
  return "plain";
}

/**
 * Lane of a root thread with its subagents rolled up. Only a child that is
 * stuck or running lifts the root; failed subagents are the parent's job to
 * handle (same rule as `isSessionGroupCompleted`).
 */
export function sessionGroupLane(
  group: SessionWithSubagents<SessionSummary>,
  waitingSessionIds: ReadonlySet<string>,
): SessionLane {
  const rootLane = sessionLane(group.session, waitingSessionIds);
  if (rootLane === "stuck") return rootLane;
  let childRunning = false;
  for (const c of group.children) {
    const lane = sessionLane(c, waitingSessionIds);
    if (lane === "stuck") return "stuck";
    if (lane === "running") childRunning = true;
  }
  return childRunning && rootLane !== "problem" ? "running" : rootLane;
}

export interface SessionWithSubagents<T> {
  readonly session: T;
  readonly children: readonly T[];
}

/**
 * Group sessions so child subagent sessions appear nested directly beneath their
 * root parent session. Subagent sessions (`Boolean(s.parentSessionId)`) are never
 * promoted to top-level root rows, even when multi-depth nested or when their
 * parent session is absent from `sessions` (e.g. archived, filtered, or disposed).
 */
export function groupSessionsWithSubagents<
  T extends { readonly id: string; readonly parentSessionId?: string },
>(sessions: readonly T[]): Array<SessionWithSubagents<T>> {
  const byId = new Map<string, T>();
  const roots: T[] = [];
  const rootIds = new Set<string>();

  for (const s of sessions) {
    byId.set(s.id, s);
    if (!s.parentSessionId) {
      roots.push(s);
      rootIds.add(s.id);
    }
  }

  const resolveRootId = (item: T): string | null => {
    let curId = item.parentSessionId;
    const visited = new Set<string>([item.id]);
    while (curId && !visited.has(curId)) {
      if (rootIds.has(curId)) {
        return curId;
      }
      visited.add(curId);
      const parent = byId.get(curId);
      curId = parent?.parentSessionId;
    }
    return null;
  };

  const byParent = new Map<string, T[]>();
  for (const s of sessions) {
    if (!s.parentSessionId) continue;
    const rootId = resolveRootId(s);
    if (!rootId) continue;
    const list = byParent.get(rootId);
    if (list) list.push(s);
    else byParent.set(rootId, [s]);
  }

  return roots.map((session) => ({
    session,
    children: byParent.get(session.id) ?? [],
  }));
}

export function isSessionWaitingForUser(
  session: SessionSummary,
  waitingSessionIds: ReadonlySet<string>,
): boolean {
  return (
    sessionLane(session, waitingSessionIds) === "stuck" ||
    isOutcomeDeliveryMismatch(session)
  );
}

export function isSessionActivelyRunning(session: SessionSummary): boolean {
  if (session.status === "running") return true;
  const act = session.activity?.state;
  if (act === "thinking" || act === "tool" || act === "waiting_agents") {
    return true;
  }
  if (session.outcome?.state === "background") {
    return true;
  }
  return false;
}

export function isSessionInProgress(
  session: SessionSummary,
  waitingSessionIds: ReadonlySet<string>,
  options?: { readonly includeError?: boolean },
): boolean {
  if (isSessionActivelyRunning(session)) return true;
  if ((options?.includeError ?? true) && session.status === "error") {
    return true;
  }
  if (isSessionWaitingForUser(session, waitingSessionIds)) return true;
  const act = session.activity?.state;
  if (
    act === "waiting_input" ||
    act === "waiting_approval" ||
    act === "stalled"
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true when a root session and all of its subagent children have
 * finished (idle without pending approval/input/background work or root error).
 */
export function isSessionGroupCompleted(
  group: SessionWithSubagents<SessionSummary>,
  waitingSessionIds: ReadonlySet<string>,
): boolean {
  if (
    isSessionInProgress(group.session, waitingSessionIds, {
      includeError: true,
    })
  ) {
    return false;
  }
  for (const child of group.children) {
    if (
      isSessionInProgress(child, waitingSessionIds, { includeError: false })
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true when a root session group is eligible for batch project cleanup
 * (`session.clean`): non-archived, unpinned, not excluded (e.g. currently open
 * session), and neither running nor waiting for user/background attention.
 */
export function isSessionGroupCleanable(
  group: SessionWithSubagents<SessionSummary>,
  waitingSessionIds: ReadonlySet<string>,
  excludedSessionIds?: ReadonlySet<string>,
): boolean {
  if (group.session.archived || group.session.pinned) {
    return false;
  }
  if (excludedSessionIds) {
    if (excludedSessionIds.has(group.session.id)) return false;
    for (const child of group.children) {
      if (excludedSessionIds.has(child.id)) return false;
    }
  }
  if (
    isSessionInProgress(group.session, waitingSessionIds, {
      includeError: false,
    })
  ) {
    return false;
  }
  for (const child of group.children) {
    if (
      isSessionInProgress(child, waitingSessionIds, { includeError: false })
    ) {
      return false;
    }
  }
  return true;
}

export interface PartitionedSessionGroup {
  readonly session: SessionSummary;
  readonly children: readonly SessionSummary[];
  readonly completed: boolean;
  readonly collapsible: boolean;
}

export type SessionGroupSegment =
  | {
      readonly kind: "visible";
      readonly group: PartitionedSessionGroup;
    }
  | {
      readonly kind: "collapsed";
      readonly key: string;
      readonly groups: readonly PartitionedSessionGroup[];
    };

export interface ProjectSessionPartition {
  readonly groups: readonly PartitionedSessionGroup[];
  readonly visibleGroups: readonly PartitionedSessionGroup[];
  readonly segments: readonly SessionGroupSegment[];
  readonly hiddenCount: number;
}

/**
 * Partitions a project's sessions for sidebar display:
 * 1. Groups child subagents beneath their root parent session (subagents never
 *    appear as standalone top-level threads or count toward the limit).
 * 2. When root thread count is `<= limit` (default 20), nothing is collapsed.
 * 3. When root thread count exceeds `limit`, ONLY completed unpinned root
 *    threads beyond the visible budget are marked `collapsible`; running,
 *    waiting, errored, and pinned threads always remain visible.
 */
export function partitionProjectSessionGroups(
  sessions: readonly SessionSummary[],
  options: {
    readonly waitingSessionIds: ReadonlySet<string>;
    readonly limit?: number;
  },
): ProjectSessionPartition {
  const { waitingSessionIds, limit = PROJECT_VISIBLE_SESSIONS_LIMIT } = options;
  const rawGroups = groupSessionsWithSubagents(sessions);

  if (rawGroups.length <= limit) {
    const groups: PartitionedSessionGroup[] = rawGroups.map((g) => ({
      session: g.session,
      children: g.children,
      completed: isSessionGroupCompleted(g, waitingSessionIds),
      collapsible: false,
    }));
    return {
      groups,
      visibleGroups: groups,
      segments: groups.map((group) => ({ kind: "visible", group })),
      hiddenCount: 0,
    };
  }

  const prelim = rawGroups.map((g) => {
    const completed = isSessionGroupCompleted(g, waitingSessionIds);
    const eligibleToCollapse = completed && !g.session.pinned;
    return { ...g, completed, eligibleToCollapse };
  });

  const fixedVisibleCount = prelim.filter((g) => !g.eligibleToCollapse).length;
  const completedVisibleQuota = Math.max(0, limit - fixedVisibleCount);

  let keptCompleted = 0;
  let hiddenCount = 0;
  const groups: PartitionedSessionGroup[] = prelim.map((g) => {
    let collapsible = false;
    if (g.eligibleToCollapse) {
      if (keptCompleted < completedVisibleQuota) {
        keptCompleted++;
      } else {
        collapsible = true;
        hiddenCount++;
      }
    }
    return {
      session: g.session,
      children: g.children,
      completed: g.completed,
      collapsible,
    };
  });

  const visibleGroups = groups.filter((g) => !g.collapsible);
  const segments: SessionGroupSegment[] = [];
  let collapsedBuffer: PartitionedSessionGroup[] = [];

  const flushCollapsed = () => {
    if (collapsedBuffer.length === 0) return;
    segments.push({
      kind: "collapsed",
      key: `collapsed-${collapsedBuffer[0]!.session.id}`,
      groups: collapsedBuffer,
    });
    collapsedBuffer = [];
  };

  for (const group of groups) {
    if (group.collapsible) {
      collapsedBuffer.push(group);
    } else {
      flushCollapsed();
      segments.push({ kind: "visible", group });
    }
  }
  flushCollapsed();

  return {
    groups,
    visibleGroups,
    segments,
    hiddenCount,
  };
}

/**
 * Aggregate lane counts of a project's visible root threads (subagents rolled
 * up). Project state priority: stuck > running > problem > idle.
 */
export function computeProjectActivity(
  sessions: readonly SessionSummary[],
  waitingSessionIds: ReadonlySet<string>,
): ProjectActivitySummary {
  let runningCount = 0;
  let stuckCount = 0;
  let problemCount = 0;

  const groups = groupSessionsWithSubagents(sessions.filter((s) => !s.archived));
  for (const group of groups) {
    const lane = sessionGroupLane(group, waitingSessionIds);
    if (lane === "running") runningCount++;
    else if (lane === "stuck") stuckCount++;
    else if (lane === "problem") problemCount++;
  }

  const state: ProjectActivityState =
    stuckCount > 0
      ? "waiting"
      : runningCount > 0
        ? "running"
        : problemCount > 0
          ? "error"
          : "idle";

  return {
    runningCount,
    stuckCount,
    problemCount,
    state,
    isWorking: state === "waiting" || state === "running",
  };
}
