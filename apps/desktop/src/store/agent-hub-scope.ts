export type AgentHubFilter = "active" | "attention" | "all";

/** Fields of an agent record that scoping and ordering read; `AgentRecordView` satisfies it. */
interface AgentRecordView {
  readonly id: string;
  readonly parentSessionId: string;
  readonly childSessionId?: string;
  readonly lastActivityAt: number;
}

/**
 * Agent Hub range. `session` = the
 * current root session and every session its teammates spawned; `all` = every
 * session. Pure view state: no Core command.
 */
export type AgentHubScope = "session" | "all";

/** Parent of a session: the session record's own link, else the teammate that owns it. */
export function resolveRootSessionId(
  sessionId: string | null | undefined,
  parentOf: (sessionId: string) => string | undefined,
): string | null {
  if (!sessionId) return null;
  let cur = sessionId;
  const visited = new Set<string>([cur]);
  for (;;) {
    const parent = parentOf(cur);
    if (!parent || visited.has(parent)) return cur;
    visited.add(parent);
    cur = parent;
  }
}

/** Session parent lookup over session records first, then teammate child sessions. */
export function sessionParentLookup(
  sessionsById: Readonly<Record<string, { readonly parentSessionId?: string } | undefined>>,
  agentByChildSession: Readonly<Record<string, Pick<AgentRecordView, "parentSessionId"> | undefined>>,
): (sessionId: string) => string | undefined {
  return (sessionId) =>
    sessionsById[sessionId]?.parentSessionId || agentByChildSession[sessionId]?.parentSessionId || undefined;
}

/** The root session plus every descendant session reached through teammate child sessions. */
export function collectScopeSessionIds(
  rootSessionId: string,
  agents: readonly Pick<AgentRecordView, "parentSessionId" | "childSessionId">[],
): Set<string> {
  const scope = new Set<string>([rootSessionId]);
  // Agents may arrive in any order; grow the scope until stable.
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of agents) {
      if (a.childSessionId && scope.has(a.parentSessionId) && !scope.has(a.childSessionId)) {
        scope.add(a.childSessionId);
        grew = true;
      }
    }
  }
  return scope;
}

/** Teammates whose dispatching session lies inside the root session's subtree, order kept. */
export function selectScopeAgents<T extends Pick<AgentRecordView, "parentSessionId" | "childSessionId">>(
  agents: readonly T[],
  rootSessionId: string | null | undefined,
): readonly T[] {
  if (!rootSessionId) return [];
  const scope = collectScopeSessionIds(rootSessionId, agents);
  return agents.filter((a) => scope.has(a.parentSessionId));
}

/** `session` needs a current session; without one the hub can only show every session. */
export function resolveEffectiveHubScope(
  requested: AgentHubScope,
  rootSessionId: string | null | undefined,
): AgentHubScope {
  return rootSessionId ? requested : "all";
}

export interface HubOpenCounts {
  readonly hasRootSession: boolean;
  readonly sessionTotal: number;
  readonly sessionAttention: number;
  readonly globalAttention: number;
}

/**
 * Range + status filter on open. Explicit `attention` follows the pending items:
 * the current session when it has any, otherwise every session. Without an explicit
 * filter the current session wins; only a session with no teammates at all falls
 * back to every session's pending items.
 */
export function resolveHubOpenState(
  requestedFilter: AgentHubFilter | undefined,
  previousFilter: AgentHubFilter,
  counts: HubOpenCounts,
): { readonly scope: AgentHubScope; readonly filter: AgentHubFilter } {
  const restFilter: AgentHubFilter = previousFilter === "attention" ? "all" : previousFilter;
  if (!counts.hasRootSession) {
    return {
      scope: "all",
      filter: requestedFilter ?? (counts.globalAttention > 0 ? "attention" : restFilter),
    };
  }
  if (requestedFilter === "attention") {
    return {
      scope: counts.sessionAttention === 0 && counts.globalAttention > 0 ? "all" : "session",
      filter: "attention",
    };
  }
  if (requestedFilter) return { scope: "session", filter: requestedFilter };
  if (counts.sessionAttention > 0) return { scope: "session", filter: "attention" };
  if (counts.sessionTotal === 0 && counts.globalAttention > 0) {
    return { scope: "all", filter: "attention" };
  }
  return { scope: "session", filter: restFilter };
}

/** Case-insensitive substring match over name, role, task and current action. */
export function matchesHubQuery(
  query: string,
  fields: readonly (string | undefined | null)[],
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  for (const f of fields) {
    if (f?.toLowerCase().includes(q)) return true;
  }
  return false;
}

// ─── Frozen roster order ────────────────────────────────────────────────────

/** A row's rank, frozen the first time the open hub saw it. */
export interface HubFrozenRank {
  /** 0 for teammates present when the hub opened; each later dispatch batch is one lower. */
  readonly batch: number;
  readonly urgency: number;
  readonly lastActivityAt: number;
  readonly id: string;
}

export interface HubRankBook {
  readonly ranks: Map<string, HubFrozenRank>;
  batches: number;
  seeded: boolean;
}

export function createHubRankBook(): HubRankBook {
  return { ranks: new Map(), batches: 0, seeded: false };
}

/** Newer dispatch batches first, then urgency, recent activity and id. */
export function compareHubFrozenRanks(a: HubFrozenRank, b: HubFrozenRank): number {
  return (
    a.batch - b.batch ||
    a.urgency - b.urgency ||
    b.lastActivityAt - a.lastActivityAt ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Order `agents` by ranks frozen in `book`: a row keeps the position it first got
 * while the hub stays open, so status changes never make the list jump. Rows seen
 * for the first time after the opening snapshot form one new batch on top. Ranks of
 * teammates that left the registry are dropped. Mutates `book`.
 */
export function orderAgentsFrozen<T extends Pick<AgentRecordView, "id" | "lastActivityAt">>(
  book: HubRankBook,
  agents: readonly T[],
  urgencyOf: (agent: T) => number,
): T[] {
  if (book.ranks.size > 0) {
    const live = new Set<string>();
    for (const a of agents) live.add(a.id);
    for (const id of book.ranks.keys()) if (!live.has(id)) book.ranks.delete(id);
  }
  let batch: number | undefined;
  for (const a of agents) {
    if (book.ranks.has(a.id)) continue;
    book.ranks.set(a.id, {
      batch: book.seeded ? (batch ??= --book.batches) : 0,
      urgency: urgencyOf(a),
      lastActivityAt: a.lastActivityAt,
      id: a.id,
    });
  }
  if (agents.length > 0) book.seeded = true;
  return [...agents].sort((a, b) => compareHubFrozenRanks(book.ranks.get(a.id)!, book.ranks.get(b.id)!));
}

/** Group ordered rows by root session; a group sits where its first row would. */
export function groupAgentsByRootSession<T extends Pick<AgentRecordView, "parentSessionId">>(
  agents: readonly T[],
  rootOf: (sessionId: string) => string,
): { readonly rootSessionId: string; readonly items: readonly T[] }[] {
  const groups = new Map<string, T[]>();
  for (const a of agents) {
    const root = a.parentSessionId ? rootOf(a.parentSessionId) : "";
    const bucket = groups.get(root);
    if (bucket) bucket.push(a);
    else groups.set(root, [a]);
  }
  return Array.from(groups, ([rootSessionId, items]) => ({ rootSessionId, items }));
}
