import * as crypto from "node:crypto";
import type {
  AgentQueueHolder,
  AgentQueueInfo,
  AgentQueueReason,
  AgentQueueWaitingTarget,
} from "@mira/store-api";

export const SCHEDULER_STATE_KV_KEY = "agent:scheduler_state";
export const HELD_APPROVAL_KV_PREFIX = "agent:held_approval:";
export const APPROVAL_GRANT_KV_PREFIX = "agent:approval_grant:";
export const APPROVAL_GRANT_USED_KV_PREFIX = "agent:approval_grant_used:";
export const QUEUE_TUNING_SHOW_DELAY_MS = 5 * 60_000;
export const VERIFIER_CONSECUTIVE_LIMIT = 2;
export const DEFAULT_TEAM_MAX_CONCURRENT: number | null = null;

/**
 * Single source of truth for resolving a configured `team.maxConcurrent` value
 * to an internal concurrency limit. `null` or `"unlimited"` means unlimited;
 * positive finite integers >= 1 become integer caps.
 */
export function resolveTeamMaxConcurrent(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw === "string" && raw.trim().toLowerCase() === "unlimited") {
    return null;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return DEFAULT_TEAM_MAX_CONCURRENT;
}

export type ApprovalRiskClassification = "standard" | "high_risk" | "unknown";

export interface ApprovalGrantUsedMarker {
  readonly agentId: string;
  readonly fromRequestId: string;
  readonly childSessionId: string;
  readonly toolName: string;
  readonly argsHash: string;
  readonly effectiveCwd: string;
  readonly usedAt: number;
}

export function makeApprovalGrantUsedKey(agentId: string, requestId: string): string {
  return `${APPROVAL_GRANT_USED_KV_PREFIX}${agentId}:${requestId}`;
}

export interface SessionAgentCounts {
  readonly running: number;
  readonly waitingApproval: number;
  readonly queued: number;
  readonly total: number;
}

/**
 * Shared counting helper for `SessionAgentQueueSummary` (`agentQueue`) and
 * `StatusItem.agentCounts` (`team.agents`).
 * - `waitingApproval`: `waiting_approval` without `queue`
 * - `queued`: `queued` plus `waiting_approval` with `queue` (held resumers)
 * - `running`: strictly `status === "running"` (excludes both)
 */
export function countSessionAgents<
  T extends { readonly status: string; readonly queue?: unknown },
>(agents: Iterable<T>, isQueuedResumer?: (agent: T) => boolean): SessionAgentCounts {
  let running = 0;
  let waitingApproval = 0;
  let queued = 0;
  let total = 0;
  for (const agent of agents) {
    total += 1;
    if (agent.status === "running") {
      running += 1;
    } else if (agent.status === "queued") {
      queued += 1;
    } else if (agent.status === "waiting_approval") {
      const heldAsQueued = isQueuedResumer
        ? isQueuedResumer(agent)
        : agent.queue !== undefined;
      if (heldAsQueued) {
        queued += 1;
      } else {
        waitingApproval += 1;
      }
    }
  }
  return { running, waitingApproval, queued, total };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deterministic JSON serialization (sorted object keys) for exact argument
 * matching. Returns `undefined` for non-JSON-serializable values or cycles.
 */
export function canonicalJsonStringify(
  value: unknown,
  seen = new WeakSet<object>(),
): string | undefined {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean" || t === "string") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (t !== "object") return undefined;
  const obj = value as object;
  if (seen.has(obj)) return undefined;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (const item of obj) {
        if (item === undefined) {
          parts.push("null");
          continue;
        }
        const s = canonicalJsonStringify(item, seen);
        if (s === undefined) return undefined;
        parts.push(s);
      }
      return `[${parts.join(",")}]`;
    }
    if (!isPlainJsonObject(obj)) return undefined;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      if (v === undefined) continue;
      const s = canonicalJsonStringify(v, seen);
      if (s === undefined) return undefined;
      parts.push(`${JSON.stringify(key)}:${s}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

export function computeCanonicalArgsHash(args: unknown): string | undefined {
  const canonical = canonicalJsonStringify(args);
  if (canonical === undefined) return undefined;
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Extracts exact untruncated tool arguments from an `approval.request` detail
 * payload. Only runtimes that supply an explicit `detail.input` field qualify
 * for one-time restart approval grants (e.g. `runtime-pi`, `runtime-agy`);
 * runtimes that omit `detail.input` or mix metadata into `detail` (e.g.
 * `runtime-dim`) return `{ exact: false }` and always re-prompt the user.
 */
export function extractExactApprovalInput(
  detail: Readonly<Record<string, unknown>> | undefined,
): { readonly exact: true; readonly input: unknown } | { readonly exact: false } {
  if (!detail || !Object.hasOwn(detail, "input")) {
    return { exact: false };
  }
  const input = detail.input;
  if (input === undefined) {
    return { exact: false };
  }
  if (canonicalJsonStringify(input) === undefined) {
    return { exact: false };
  }
  return { exact: true, input };
}

export interface PersistedSchedulerState {
  readonly turnSeq: number;
  readonly projectLastServed: Record<string, number>;
  readonly rootLastServed: Record<string, number>;
  readonly consecutiveVerifierStarts: Record<string, number>;
  readonly fullSince?: number;
  readonly projectFullSince: Record<string, number>;
  readonly queueOrder: string[];
  readonly queuedAtByAgentId: Record<string, number>;
}

export function createEmptySchedulerState(): PersistedSchedulerState {
  return {
    turnSeq: 0,
    projectLastServed: {},
    rootLastServed: {},
    consecutiveVerifierStarts: {},
    projectFullSince: {},
    queueOrder: [],
    queuedAtByAgentId: {},
  };
}

export interface SchedulerHolder extends AgentQueueHolder {
  readonly projectKey: string;
}

export interface SchedulerCandidate {
  readonly agentId: string;
  readonly name: string;
  readonly role: string;
  readonly parentSessionId: string;
  readonly rootSessionId: string;
  readonly projectKey: string;
  readonly projectCap: number | null;
  readonly queueIndex: number;
  readonly queuedAt: number;
  readonly reviewsPeers: boolean;
  readonly isResumer: boolean;
  readonly resolvedAt?: number;
  readonly waitingFor: readonly AgentQueueWaitingTarget[];
}

export interface SchedulerFairStateView {
  readonly turnSeq: number;
  readonly projectLastServed: Readonly<Record<string, number>>;
  readonly rootLastServed: Readonly<Record<string, number>>;
  readonly consecutiveVerifierStarts: Readonly<Record<string, number>>;
  readonly fullSince?: number;
  readonly projectFullSince: Readonly<Record<string, number>>;
}

export interface SchedulerSnapshot {
  readonly globalCap: number | null;
  readonly totalInUse: number;
  readonly projectInUse: ReadonlyMap<string, number>;
  readonly holders: readonly SchedulerHolder[];
  readonly candidates: readonly SchedulerCandidate[];
  readonly fairState: SchedulerFairStateView;
}

export function compareResumers(a: SchedulerCandidate, b: SchedulerCandidate): number {
  const at = a.resolvedAt ?? a.queuedAt;
  const bt = b.resolvedAt ?? b.queuedAt;
  return at - bt || a.agentId.localeCompare(b.agentId);
}

/**
 * True when a candidate is blocked by its own project cap specifically
 * (rather than simply hitting the global cap with all running slots in the same project).
 */
export function isBlockedByProjectCap(
  cand: SchedulerCandidate,
  snapshot: Pick<SchedulerSnapshot, "globalCap" | "totalInUse" | "projectInUse">,
): boolean {
  if (cand.projectCap === null) return false;
  const pInUse = snapshot.projectInUse.get(cand.projectKey) ?? 0;
  if (pInUse < cand.projectCap) return false;
  if (snapshot.globalCap === null) return true;
  return cand.projectCap < snapshot.globalCap || pInUse < snapshot.totalInUse;
}

function hasOtherProjectWaitingSolelyOnGlobal(
  excludeProjectKey: string,
  snapshot: Pick<SchedulerSnapshot, "projectInUse" | "candidates">,
): boolean {
  for (const c of snapshot.candidates) {
    if (c.projectKey === excludeProjectKey) continue;
    if (c.waitingFor.length > 0) continue;
    if (c.projectCap === null) return true;
    const pInUse = snapshot.projectInUse.get(c.projectKey) ?? 0;
    if (pInUse < c.projectCap) {
      return true;
    }
  }
  return false;
}

export function isCandidateStartable(
  cand: SchedulerCandidate,
  snapshot: Pick<
    SchedulerSnapshot,
    "globalCap" | "totalInUse" | "projectInUse" | "candidates"
  >,
): boolean {
  if (cand.waitingFor.length > 0) return false;
  const pInUse = snapshot.projectInUse.get(cand.projectKey) ?? 0;
  if (cand.projectCap !== null && pInUse >= cand.projectCap) return false;
  if (snapshot.globalCap === null || snapshot.totalInUse < snapshot.globalCap) {
    return true;
  }
  // Global is capped and full: unlimited project behaves like a project cap above global.
  if (cand.projectCap !== null && cand.projectCap <= snapshot.globalCap) {
    return false;
  }
  return !hasOtherProjectWaitingSolelyOnGlobal(cand.projectKey, snapshot);
}

/**
 * Single source of truth for picking the next teammate to start or resume.
 * Shared by both `promoteQueuedAgents` and `computeQueueInfoMap` (`ahead`).
 */
export function selectNextCandidate(
  snapshot: SchedulerSnapshot,
): SchedulerCandidate | undefined {
  if (snapshot.candidates.length === 0) return undefined;

  // 1. Resumers (resolved approvals held for a slot) always go ahead of normal
  //    queue entries and turn rotation, FIFO by resolution time.
  const resumers = snapshot.candidates
    .filter((c) => c.isResumer)
    .sort(compareResumers);
  for (const r of resumers) {
    if (isCandidateStartable(r, snapshot)) {
      return r;
    }
  }

  // 2. Eligible normal queued candidates.
  const eligible = snapshot.candidates.filter(
    (c) => !c.isResumer && isCandidateStartable(c, snapshot),
  );
  if (eligible.length === 0) return undefined;

  // 3. Round-robin across projects (least recently served first, FIFO tie-break).
  const byProject = new Map<string, SchedulerCandidate[]>();
  for (const c of eligible) {
    let list = byProject.get(c.projectKey);
    if (!list) {
      list = [];
      byProject.set(c.projectKey, list);
    }
    list.push(c);
  }

  let chosenProjectKey = "";
  let bestProjServed = Number.POSITIVE_INFINITY;
  let bestProjQueueIdx = Number.POSITIVE_INFINITY;
  for (const [projKey, list] of byProject) {
    const lastServed = snapshot.fairState.projectLastServed[projKey] ?? 0;
    const minQueueIdx = list.reduce(
      (min, c) => Math.min(c.queueIndex, min),
      Number.POSITIVE_INFINITY,
    );
    if (
      lastServed < bestProjServed ||
      (lastServed === bestProjServed && minQueueIdx < bestProjQueueIdx)
    ) {
      bestProjServed = lastServed;
      bestProjQueueIdx = minQueueIdx;
      chosenProjectKey = projKey;
    }
  }

  const projectCandidates = byProject.get(chosenProjectKey);
  if (!projectCandidates || projectCandidates.length === 0) return undefined;

  // 4. Round-robin across root sessions within the chosen project.
  const byRoot = new Map<string, SchedulerCandidate[]>();
  for (const c of projectCandidates) {
    let list = byRoot.get(c.rootSessionId);
    if (!list) {
      list = [];
      byRoot.set(c.rootSessionId, list);
    }
    list.push(c);
  }

  let chosenRootId = "";
  let bestRootServed = Number.POSITIVE_INFINITY;
  let bestRootQueueIdx = Number.POSITIVE_INFINITY;
  for (const [rootId, list] of byRoot) {
    const lastServed = snapshot.fairState.rootLastServed[rootId] ?? 0;
    const minQueueIdx = list.reduce(
      (min, c) => Math.min(c.queueIndex, min),
      Number.POSITIVE_INFINITY,
    );
    if (
      lastServed < bestRootServed ||
      (lastServed === bestRootServed && minQueueIdx < bestRootQueueIdx)
    ) {
      bestRootServed = lastServed;
      bestRootQueueIdx = minQueueIdx;
      chosenRootId = rootId;
    }
  }

  const rootCandidates = byRoot.get(chosenRootId);
  if (!rootCandidates || rootCandidates.length === 0) return undefined;

  // 5. Within one root session: reviewers (`reviewsPeers`) go ahead of authors,
  //    except after 2 consecutive verifier starts an eligible author goes next.
  const verifiers = rootCandidates
    .filter((c) => c.reviewsPeers)
    .sort((a, b) => a.queueIndex - b.queueIndex);
  const authors = rootCandidates
    .filter((c) => !c.reviewsPeers)
    .sort((a, b) => a.queueIndex - b.queueIndex);

  if (verifiers.length > 0 && authors.length > 0) {
    const consec = snapshot.fairState.consecutiveVerifierStarts[chosenRootId] ?? 0;
    return consec < VERIFIER_CONSECUTIVE_LIMIT ? verifiers[0] : authors[0];
  }
  return verifiers[0] ?? authors[0];
}

export function advanceFairState(
  state: PersistedSchedulerState,
  chosen: SchedulerCandidate,
): void {
  // Resumers bypass turn rotation and verifier streak tracking.
  if (chosen.isResumer) return;
  const nextSeq = state.turnSeq + 1;
  (state as { turnSeq: number }).turnSeq = nextSeq;
  state.projectLastServed[chosen.projectKey] = nextSeq;
  state.rootLastServed[chosen.rootSessionId] = nextSeq;
  const prevConsec = state.consecutiveVerifierStarts[chosen.rootSessionId] ?? 0;
  state.consecutiveVerifierStarts[chosen.rootSessionId] = chosen.reviewsPeers
    ? prevConsec + 1
    : 0;
}

function cloneFairState(view: SchedulerFairStateView): PersistedSchedulerState {
  return {
    turnSeq: view.turnSeq,
    projectLastServed: { ...view.projectLastServed },
    rootLastServed: { ...view.rootLastServed },
    consecutiveVerifierStarts: { ...view.consecutiveVerifierStarts },
    ...(view.fullSince !== undefined ? { fullSince: view.fullSince } : {}),
    projectFullSince: { ...view.projectFullSince },
    queueOrder: [],
    queuedAtByAgentId: {},
  };
}

/**
 * Computes exact `ahead` count for `target` by repeatedly calling the shared
 * `selectNextCandidate` function. Returns `undefined` whenever the position
 * would depend on which running teammate finishes first or on a pending review
 * target.
 */
export function computeExactAhead(
  target: SchedulerCandidate,
  snapshot: SchedulerSnapshot,
): number | undefined {
  if (target.waitingFor.length > 0) return undefined;
  if (isBlockedByProjectCap(target, snapshot)) return undefined;
  if (snapshot.globalCap !== null && snapshot.totalInUse > snapshot.globalCap) {
    return undefined;
  }

  if (target.isResumer) {
    const resumers = snapshot.candidates
      .filter((c) => c.isResumer)
      .sort(compareResumers);
    let ahead = 0;
    for (const r of resumers) {
      if (r.agentId === target.agentId) return ahead;
      if (isBlockedByProjectCap(r, snapshot)) {
        return undefined;
      }
      ahead += 1;
    }
    return undefined;
  }

  // Normal queued candidate: omit if any candidate waits on a review target
  // or is blocked specifically by its project cap (finish order matters).
  for (const c of snapshot.candidates) {
    if (c.waitingFor.length > 0) return undefined;
    if (isBlockedByProjectCap(c, snapshot)) return undefined;
  }

  const simFair = cloneFairState(snapshot.fairState);
  let remaining = [...snapshot.candidates];
  const simProjectInUse = new Map<string, number>();
  for (const c of remaining) {
    const pInUse = snapshot.projectInUse.get(c.projectKey) ?? 0;
    // With global slots freeing one at a time and no candidate blocked by a
    // lower project cap, every project eligible for the next global slot has
    // at least one free slot below its cap.
    simProjectInUse.set(
      c.projectKey,
      c.projectCap === null
        ? pInUse
        : Math.min(pInUse, Math.max(0, c.projectCap - 1)),
    );
  }
  const simTotalInUse =
    snapshot.globalCap === null
      ? snapshot.totalInUse
      : Math.max(0, snapshot.globalCap - 1);

  let steps = 0;
  const maxSteps = remaining.length;
  while (steps < maxSteps) {
    const pick = selectNextCandidate({
      globalCap: snapshot.globalCap,
      totalInUse: simTotalInUse,
      projectInUse: simProjectInUse,
      holders: snapshot.holders,
      candidates: remaining,
      fairState: simFair,
    });
    if (!pick) return undefined;
    if (pick.agentId === target.agentId) return steps;
    advanceFairState(simFair, pick);
    remaining = remaining.filter((c) => c.agentId !== pick.agentId);
    steps += 1;
  }
  return undefined;
}

function stripHolderProjectKey(holder: SchedulerHolder): AgentQueueHolder {
  return {
    agentId: holder.agentId,
    name: holder.name,
    role: holder.role,
    parentSessionId: holder.parentSessionId,
    rootSessionId: holder.rootSessionId,
    ...(holder.sessionTitle ? { sessionTitle: holder.sessionTitle } : {}),
    ...(holder.projectName ? { projectName: holder.projectName } : {}),
  };
}

export function computeQueueInfoMap(
  snapshot: SchedulerSnapshot,
): Map<string, AgentQueueInfo> {
  const out = new Map<string, AgentQueueInfo>();
  const totalQueued = snapshot.candidates.length;
  if (totalQueued === 0) return out;

  // Precompute exact ahead positions once per snapshot (O(N^2) instead of O(N^3)
  // when many candidates are queued) whenever normal queue ordering is deterministic.
  const canSimulateNormalAhead =
    (snapshot.globalCap === null || snapshot.totalInUse <= snapshot.globalCap) &&
    snapshot.candidates.every(
      (c) => c.waitingFor.length === 0 && !isBlockedByProjectCap(c, snapshot),
    );
  const simulatedAheadById = new Map<string, number>();
  if (canSimulateNormalAhead) {
    const simFair = cloneFairState(snapshot.fairState);
    let remaining = [...snapshot.candidates];
    const simProjectInUse = new Map<string, number>();
    for (const c of remaining) {
      const pInUse = snapshot.projectInUse.get(c.projectKey) ?? 0;
      simProjectInUse.set(
        c.projectKey,
        c.projectCap === null
          ? pInUse
          : Math.min(pInUse, Math.max(0, c.projectCap - 1)),
      );
    }
    const simTotalInUse =
      snapshot.globalCap === null
        ? snapshot.totalInUse
        : Math.max(0, snapshot.globalCap - 1);
    let steps = 0;
    const maxSteps = remaining.length;
    while (steps < maxSteps) {
      const pick = selectNextCandidate({
        globalCap: snapshot.globalCap,
        totalInUse: simTotalInUse,
        projectInUse: simProjectInUse,
        holders: snapshot.holders,
        candidates: remaining,
        fairState: simFair,
      });
      if (!pick) break;
      simulatedAheadById.set(pick.agentId, steps);
      advanceFairState(simFair, pick);
      remaining = remaining.filter((c) => c.agentId !== pick.agentId);
      steps += 1;
    }
  }

  const globalHolders = snapshot.holders.map(stripHolderProjectKey);
  const projectHoldersCache = new Map<string, AgentQueueHolder[]>();
  const getProjectHolders = (projectKey: string): AgentQueueHolder[] => {
    let cached = projectHoldersCache.get(projectKey);
    if (!cached) {
      cached = snapshot.holders
        .filter((h) => h.projectKey === projectKey)
        .map(stripHolderProjectKey);
      projectHoldersCache.set(projectKey, cached);
    }
    return cached;
  };

  for (const cand of snapshot.candidates) {
    const queuedAt = cand.isResumer ? (cand.resolvedAt ?? cand.queuedAt) : cand.queuedAt;
    let reason: AgentQueueReason;
    let inUse: number;
    let limit: number | null;
    let holders: readonly AgentQueueHolder[];
    let fullSince: number | undefined;

    if (cand.waitingFor.length > 0) {
      reason = "waiting_review_target";
      inUse = snapshot.totalInUse;
      limit = snapshot.globalCap;
      holders = globalHolders;
    } else if (isBlockedByProjectCap(cand, snapshot)) {
      reason = "project_capacity";
      inUse = snapshot.projectInUse.get(cand.projectKey) ?? 0;
      limit = cand.projectCap;
      holders = getProjectHolders(cand.projectKey);
      fullSince = snapshot.fairState.projectFullSince[cand.projectKey];
    } else if (snapshot.globalCap !== null) {
      reason = "global_capacity";
      inUse = snapshot.totalInUse;
      limit = snapshot.globalCap;
      holders = globalHolders;
      fullSince = snapshot.fairState.fullSince;
    } else {
      // Unlimited scope with no project cap block or review target wait:
      // never yield a capacity reason or tuning hint.
      continue;
    }

    const ahead = canSimulateNormalAhead
      ? simulatedAheadById.get(cand.agentId)
      : cand.isResumer
        ? computeExactAhead(cand, snapshot)
        : undefined;
    const info: AgentQueueInfo = {
      reason,
      ...(cand.isResumer ? { resuming: true as const } : {}),
      queuedAt,
      inUse,
      limit,
      totalQueued,
      ...(ahead !== undefined ? { ahead } : {}),
      ...(reason === "waiting_review_target" ? { waitingFor: cand.waitingFor } : {}),
      holders,
      ...(reason !== "waiting_review_target"
        ? {
            tuning: {
              configKey: "team.maxConcurrent" as const,
              showAt:
                Math.max(queuedAt, fullSince ?? queuedAt) +
                QUEUE_TUNING_SHOW_DELAY_MS,
            },
          }
        : {}),
    };
    out.set(cand.agentId, info);
  }

  return out;
}

export interface AgentQueueSnapshot {
  readonly queued: number;
  readonly inUse: number;
  readonly limit: number | null;
}

/**
 * Counts teammates genuinely waiting for a concurrency slot (including held
 * approval resumers) from a scheduler snapshot, for autopilot backpressure:
 * - Excludes teammates waiting only on a review target (`waitingFor.length > 0`).
 * - Excludes teammates blocked specifically by ANOTHER project's own lower cap;
 *   those blocked by `projectKey`'s own cap ARE counted.
 * - When `globalCap === null`, only teammates blocked by `projectKey`'s own cap count.
 */
export function computeAgentQueueSnapshot(
  snapshot: Pick<
    SchedulerSnapshot,
    "globalCap" | "totalInUse" | "projectInUse" | "candidates"
  >,
  projectKey?: string,
): AgentQueueSnapshot {
  let queued = 0;
  for (const cand of snapshot.candidates) {
    if (cand.waitingFor.length > 0) continue;
    if (isBlockedByProjectCap(cand, snapshot)) {
      if (projectKey !== undefined && cand.projectKey === projectKey) {
        queued += 1;
      }
      continue;
    }
    if (snapshot.globalCap !== null) {
      queued += 1;
    }
  }
  return {
    queued,
    inUse: snapshot.totalInUse,
    limit: snapshot.globalCap,
  };
}

/**
 * Deterministic fingerprint for detecting meaningful queue changes without
 * re-emitting `agent.updated` on unchanged checks.
 */
export function fingerprintAgentQueueInfo(info: AgentQueueInfo): string {
  return JSON.stringify({
    r: info.reason,
    rs: info.resuming ?? false,
    q: info.queuedAt,
    u: info.inUse,
    l: info.limit,
    t: info.totalQueued,
    a: info.ahead ?? null,
    w: info.waitingFor?.map((w) => w.agentId) ?? [],
    h: info.holders.map((h) => h.agentId),
    tu: info.tuning?.showAt ?? null,
  });
}

/**
 * Updates continuous-full timestamps (`fullSince` and per-project `projectFullSince`)
 * when occupancy crosses capacity boundaries. Returns true if any timestamp changed.
 */
export function reconcileFullSinceTimestamps(
  state: PersistedSchedulerState,
  input: {
    readonly now: number;
    readonly globalCap: number | null;
    readonly totalInUse: number;
    readonly projectInUse: ReadonlyMap<string, number>;
    readonly projectCaps: ReadonlyMap<string, number | null>;
  },
): boolean {
  let changed = false;
  if (input.globalCap !== null && input.totalInUse >= input.globalCap) {
    if (state.fullSince === undefined) {
      (state as { fullSince?: number }).fullSince = input.now;
      changed = true;
    }
  } else if (state.fullSince !== undefined) {
    delete (state as { fullSince?: number }).fullSince;
    changed = true;
  }

  const seenProjects = new Set<string>([
    ...Object.keys(state.projectFullSince),
    ...input.projectCaps.keys(),
  ]);
  for (const projectKey of seenProjects) {
    const cap = input.projectCaps.get(projectKey);
    if (cap === undefined || cap === null) {
      if (state.projectFullSince[projectKey] !== undefined) {
        delete state.projectFullSince[projectKey];
        changed = true;
      }
      continue;
    }
    const inUse = input.projectInUse.get(projectKey) ?? 0;
    if (inUse >= cap) {
      if (state.projectFullSince[projectKey] === undefined) {
        state.projectFullSince[projectKey] = input.now;
        changed = true;
      }
    } else if (state.projectFullSince[projectKey] !== undefined) {
      delete state.projectFullSince[projectKey];
      changed = true;
    }
  }
  return changed;
}
