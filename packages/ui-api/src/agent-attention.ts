export type AgentAttentionOwner = "user" | "lead" | "none";

export type AgentAttentionReason =
  | "approval"          // waiting_approval and no queue
  | "failed"            // failed, other causes
  | "failed_capability" // failed with failureReason capability | permission
  | "conflict"          // isolation.status === "conflict"
  | "unmerged"          // isolation.status === "patch_ready"
  | "stalled"           // active and stalled, or stall/externalWait alert
  | "hard_cap";         // active with hardCap alert

export type LeadPhase = "working" | "stopped" | "unknown";

export interface AgentAttention {
  readonly owner: AgentAttentionOwner;
  readonly reason?: AgentAttentionReason;
}

export interface AttentionSessionLike {
  readonly id?: string;
  readonly status?: string;
  readonly activity?: {
    readonly state?: string;
    readonly since?: number;
    readonly lastEventAt?: number;
  } | null;
  readonly interrupted?: boolean;
  readonly lastError?: string | null;
  readonly outcome?: {
    readonly state?: string;
    readonly updatedAt?: number;
  } | null;
  readonly lastActiveAt?: number;
  readonly archived?: boolean;
  readonly parentSessionId?: string | null;
}

export interface AttentionAgentLike {
  readonly id: string;
  readonly parentSessionId?: string;
  readonly childSessionId?: string;
  readonly status: string;
  readonly queue?: unknown;
  readonly stalled?: boolean;
  readonly dismissedAt?: number;
  readonly takenOverBy?: string;
  readonly failureReason?: string;
  readonly endedAt?: number;
  readonly lastActivityAt?: number;
  readonly yieldData?: unknown;
  readonly reportedEarly?: boolean;
  readonly deliveryState?: string;
  readonly error?: string;
  readonly isolation?:
    | { readonly status?: unknown }
    | Readonly<Record<string, unknown>>
    | null;
}

export interface AttentionAlertLike {
  readonly agentId?: string;
  readonly rule: string;
}

export interface AttentionAlertIndex {
  readonly stallAgentIds: ReadonlySet<string>;
  readonly hardCapAgentIds: ReadonlySet<string>;
}

export interface ResolveLeadPhaseInput {
  /** Direct parent session ID of the teammate being evaluated. */
  readonly parentSessionId?: string;
  /** Optional direct parent session object when no session map/lookup is provided. */
  readonly parentSession?: AttentionSessionLike | null;
  /** Session lookup map by session ID (used for parent & ancestor resolution). */
  readonly sessionsById?: Readonly<Record<string, AttentionSessionLike | undefined>>;
  /** Optional lazy session lookup function (takes precedence over `sessionsById` if both set). */
  readonly getSession?: (sessionId: string) => AttentionSessionLike | undefined;
  /** Map from child session ID to owning teammate record (for nested teammates). */
  readonly agentByChildSession?: Readonly<Record<string, AttentionAgentLike | undefined>>;
  /** Optional lookup from child session ID to owning teammate record. */
  readonly getAgentByChildSession?: (sessionId: string) => AttentionAgentLike | undefined;
  /** Teammates indexed by `parentSessionId` (preferred O(1) lookup). */
  readonly agentsByParent?: Readonly<Record<string, readonly AttentionAgentLike[] | undefined>>;
  /** Flat list of sibling (or all) teammates when `agentsByParent` is not pre-indexed. */
  readonly siblings?: readonly AttentionAgentLike[];
  /** ID of the teammate being evaluated so it cannot keep itself "handled". */
  readonly selfAgentId?: string;
  /** Alerts (filtered to stall/externalWait/hardCap only) if `alertIndex` is omitted. */
  readonly alerts?: readonly AttentionAlertLike[];
  /** Pre-indexed stall & hardCap alert agent sets for hot loops. */
  readonly alertIndex?: AttentionAlertIndex;
}

export interface ClassifyAgentAttentionContext
  extends Omit<ResolveLeadPhaseInput, "parentSessionId" | "selfAgentId"> {
  /** Optional override for the teammate's parent session ID (defaults to `agent.parentSessionId`). */
  readonly parentSessionId?: string;
  /** Optional pre-resolved lead phase; when set, skips `resolveLeadPhase`. */
  readonly leadPhase?: LeadPhase;
}

export interface ClassifyAgentsAttentionContext {
  readonly sessionsById?: Readonly<Record<string, AttentionSessionLike | undefined>>;
  readonly getSession?: (sessionId: string) => AttentionSessionLike | undefined;
  readonly agentByChildSession?: Readonly<Record<string, AttentionAgentLike | undefined>>;
  readonly getAgentByChildSession?: (sessionId: string) => AttentionAgentLike | undefined;
  readonly agentsByParent?: Readonly<Record<string, readonly AttentionAgentLike[] | undefined>>;
  readonly alerts?: readonly AttentionAlertLike[];
  readonly alertIndex?: AttentionAlertIndex;
}

interface SiblingProgressState {
  readonly anyActive: boolean;
  readonly anyOtherProgressing: boolean;
}

interface ParentSiblingStats {
  anyActive: boolean;
  progressingCount: number;
  firstProgressingId: string | undefined;
}

const NO_ATTENTION: AgentAttention = Object.freeze({ owner: "none" });
const APPROVAL_ATTENTION: AgentAttention = Object.freeze({
  owner: "user",
  reason: "approval",
});
const EMPTY_ALERT_INDEX: AttentionAlertIndex = Object.freeze({
  stallAgentIds: new Set<string>(),
  hardCapAgentIds: new Set<string>(),
});

const ACTIVE_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "queued",
  "waiting_approval",
]);

const DIRECT_WORKING_ACTIVITIES: ReadonlySet<string> = new Set([
  "thinking",
  "tool",
  "waiting_input",
  "waiting_approval",
]);

const STOPPED_ACTIVITIES: ReadonlySet<string> = new Set([
  "idle",
  "interrupted",
  "stalled",
]);

const MAX_ANCESTOR_HOPS = 16;

function isActiveStatus(status: string): boolean {
  return ACTIVE_AGENT_STATUSES.has(status);
}

function isStallAlertRule(rule: string): boolean {
  const r = rule.toLowerCase();
  return r === "stall" || r === "stalled" || r === "externalwait" || r === "external_wait";
}

function isHardCapAlertRule(rule: string): boolean {
  const r = rule.toLowerCase();
  return r === "hardcap" || r === "hard_cap";
}

/**
 * Indexes team watch alerts into stall and hard-cap agent ID sets.
 * All other alert rules (sleepPoll, replyMaxChars, repeatLimit, budget notices, ...)
 * are ignored and never count toward attention.
 */
export function indexAttentionAlerts(
  alerts: readonly AttentionAlertLike[] | null | undefined,
): AttentionAlertIndex {
  if (!alerts || alerts.length === 0) return EMPTY_ALERT_INDEX;
  let stallAgentIds: Set<string> | undefined;
  let hardCapAgentIds: Set<string> | undefined;
  for (const al of alerts) {
    if (!al?.agentId || typeof al.rule !== "string") continue;
    if (isStallAlertRule(al.rule)) {
      (stallAgentIds ??= new Set()).add(al.agentId);
    } else if (isHardCapAlertRule(al.rule)) {
      (hardCapAgentIds ??= new Set()).add(al.agentId);
    }
  }
  if (!stallAgentIds && !hardCapAgentIds) return EMPTY_ALERT_INDEX;
  return {
    stallAgentIds: stallAgentIds ?? EMPTY_ALERT_INDEX.stallAgentIds,
    hardCapAgentIds: hardCapAgentIds ?? EMPTY_ALERT_INDEX.hardCapAgentIds,
  };
}

export function isUserAttention(a: AgentAttention | undefined): boolean {
  return a?.owner === "user";
}

function getIsolationStatus(agent: AttentionAgentLike): string | undefined {
  const iso = agent.isolation;
  if (!iso || typeof iso !== "object") return undefined;
  const status = (iso as { readonly status?: unknown }).status;
  return typeof status === "string" ? status : undefined;
}

function isAgentBlockingOrNotProgressing(
  agent: AttentionAgentLike,
  alertIndex: AttentionAlertIndex,
): boolean {
  return (
    (agent.status === "waiting_approval" && !agent.queue) ||
    agent.stalled === true ||
    alertIndex.stallAgentIds.has(agent.id) ||
    alertIndex.hardCapAgentIds.has(agent.id)
  );
}

function lookupSession(
  input: ResolveLeadPhaseInput,
  sessionId: string | undefined,
): AttentionSessionLike | undefined {
  if (!sessionId) return undefined;
  if (input.getSession) return input.getSession(sessionId);
  return input.sessionsById?.[sessionId];
}

function lookupAgentByChildSession(
  input: ResolveLeadPhaseInput,
  sessionId: string,
): AttentionAgentLike | undefined {
  if (input.getAgentByChildSession) return input.getAgentByChildSession(sessionId);
  return input.agentByChildSession?.[sessionId];
}

function resolveEffectiveLead(input: ResolveLeadPhaseInput): {
  readonly sessionId: string | undefined;
  readonly session: AttentionSessionLike | undefined;
  readonly liveOwnerAgent: AttentionAgentLike | undefined;
} {
  const directParentId = input.parentSessionId ?? input.parentSession?.id;
  if (!directParentId) {
    return {
      sessionId: undefined,
      session: input.parentSession ?? undefined,
      liveOwnerAgent: undefined,
    };
  }

  let curId = directParentId;
  const visited = new Set<string>([curId]);
  let liveOwnerAgent: AttentionAgentLike | undefined;

  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
    const owner = lookupAgentByChildSession(input, curId);
    if (!owner) {
      break;
    }
    if (isActiveStatus(owner.status)) {
      liveOwnerAgent = owner;
      break;
    }
    const nextParentId = owner.parentSessionId;
    if (!nextParentId || visited.has(nextParentId)) {
      break;
    }
    visited.add(nextParentId);
    curId = nextParentId;
  }

  const session =
    lookupSession(input, curId) ??
    (curId === directParentId ? (input.parentSession ?? undefined) : undefined);

  return { sessionId: curId, session, liveOwnerAgent };
}

function resolveSiblingCandidates(
  input: ResolveLeadPhaseInput,
  effectiveLeadSessionId: string | undefined,
): readonly AttentionAgentLike[] | undefined {
  if (effectiveLeadSessionId && input.agentsByParent) {
    return input.agentsByParent[effectiveLeadSessionId];
  }
  if (!input.siblings) return undefined;
  if (!effectiveLeadSessionId) return input.siblings;
  return input.siblings.filter(
    (s) => !s.parentSessionId || s.parentSessionId === effectiveLeadSessionId,
  );
}

function inspectSiblings(
  candidates: readonly AttentionAgentLike[] | undefined,
  selfAgentId: string | undefined,
  alertIndex: AttentionAlertIndex,
): { readonly anyActive: boolean; readonly anyOtherProgressing: boolean } {
  if (!candidates || candidates.length === 0) {
    return { anyActive: false, anyOtherProgressing: false };
  }
  let anyActive = false;
  let anyOtherProgressing = false;
  for (const sibling of candidates) {
    if (!isActiveStatus(sibling.status)) continue;
    anyActive = true;
    if (sibling.id === selfAgentId) continue;
    if (!isAgentBlockingOrNotProgressing(sibling, alertIndex)) {
      anyOtherProgressing = true;
      break;
    }
  }
  return { anyActive, anyOtherProgressing };
}

function resolvePhaseWithSiblingState(
  effective: {
    readonly sessionId: string | undefined;
    readonly session: AttentionSessionLike | undefined;
    readonly liveOwnerAgent: AttentionAgentLike | undefined;
  },
  getSiblingState: () => SiblingProgressState,
  alertIndex: AttentionAlertIndex,
): LeadPhase {
  const { session, liveOwnerAgent } = effective;
  let ownPhase: LeadPhase = "unknown";

  if (session) {
    if (session.status === "disposed" || session.status === "error") {
      ownPhase = "stopped";
    } else {
      const activityState = session.activity?.state;
      if (activityState) {
        if (DIRECT_WORKING_ACTIVITIES.has(activityState)) {
          return "working";
        }
        if (activityState === "waiting_agents") {
          if (session.status === "running") {
            return "working";
          }
          const siblingState = getSiblingState();
          if (siblingState.anyOtherProgressing) {
            return "working";
          }
          // When the lead is otherwise idle and the only active teammates are
          // self or stalled/hard-capped, nobody is progressing -> lead is stopped.
          if (siblingState.anyActive) {
            return "stopped";
          }
          return "working";
        }
        if (STOPPED_ACTIVITIES.has(activityState)) {
          ownPhase = "stopped";
        } else if (session.status === "running") {
          return "working";
        } else if (session.status === "idle") {
          ownPhase = "stopped";
        }
      } else if (session.status === "running") {
        return "working";
      } else if (session.status === "idle") {
        ownPhase = "stopped";
      }
    }
  } else if (liveOwnerAgent) {
    if (!isAgentBlockingOrNotProgressing(liveOwnerAgent, alertIndex)) {
      return "working";
    }
    ownPhase = "stopped";
  }

  if (getSiblingState().anyOtherProgressing) {
    return "working";
  }
  return ownPhase;
}

function resolvePhaseFromEffectiveLead(
  input: ResolveLeadPhaseInput,
  effective: {
    readonly sessionId: string | undefined;
    readonly session: AttentionSessionLike | undefined;
    readonly liveOwnerAgent: AttentionAgentLike | undefined;
  },
  alertIndex: AttentionAlertIndex,
): LeadPhase {
  let cachedSiblings: SiblingProgressState | undefined;
  const getSiblingState = (): SiblingProgressState => {
    if (!cachedSiblings) {
      const siblings = resolveSiblingCandidates(input, effective.sessionId);
      cachedSiblings = inspectSiblings(siblings, input.selfAgentId, alertIndex);
    }
    return cachedSiblings;
  };
  return resolvePhaseWithSiblingState(effective, getSiblingState, alertIndex);
}

export function resolveLeadPhase(input: ResolveLeadPhaseInput): LeadPhase {
  const alertIndex = input.alertIndex ?? indexAttentionAlerts(input.alerts);
  const effective = resolveEffectiveLead(input);
  return resolvePhaseFromEffectiveLead(input, effective, alertIndex);
}

function hasLeadProcessedFailure(
  agent: AttentionAgentLike,
  leadSession: AttentionSessionLike | undefined,
): boolean {
  if (!leadSession) return false;
  if (typeof agent.endedAt !== "number" || !Number.isFinite(agent.endedAt) || agent.endedAt <= 0) {
    return false;
  }
  // Lead must have finished normally: idle, not interrupted, no error, outcome not blocked/needs_user.
  if (leadSession.status !== "idle") return false;
  if (leadSession.interrupted === true) return false;
  if (typeof leadSession.lastError === "string" && leadSession.lastError.trim().length > 0) {
    return false;
  }
  const activityState = leadSession.activity?.state;
  if (activityState && activityState !== "idle") {
    return false;
  }
  const outcomeState = leadSession.outcome?.state;
  if (outcomeState === "blocked" || outcomeState === "needs_user") {
    return false;
  }

  let latestLeadActivity = 0;
  if (typeof leadSession.lastActiveAt === "number" && Number.isFinite(leadSession.lastActiveAt)) {
    latestLeadActivity = Math.max(latestLeadActivity, leadSession.lastActiveAt);
  }
  if (
    typeof leadSession.outcome?.updatedAt === "number" &&
    Number.isFinite(leadSession.outcome.updatedAt)
  ) {
    latestLeadActivity = Math.max(latestLeadActivity, leadSession.outcome.updatedAt);
  }

  return latestLeadActivity > agent.endedAt;
}

function ownerForLeadPhase(phase: LeadPhase): "user" | "lead" {
  return phase === "stopped" ? "user" : "lead";
}

function classifyWithSignals(
  agent: AttentionAgentLike,
  leadPhase: LeadPhase,
  leadSession: AttentionSessionLike | undefined,
  signals: {
    readonly isConflict: boolean;
    readonly isStalled: boolean;
    readonly isHardCap: boolean;
    readonly isFailedCandidate: boolean;
    readonly isUnmerged: boolean;
  },
): AgentAttention {
  const owner = ownerForLeadPhase(leadPhase);

  // 2. Conflict takes priority over failed and unmerged.
  if (signals.isConflict) {
    return { owner, reason: "conflict" };
  }

  // 3. Active alerts: stalled and hardCap.
  if (signals.isStalled) {
    return { owner, reason: "stalled" };
  }
  if (signals.isHardCap) {
    return { owner, reason: "hard_cap" };
  }

  // 4. Failed teammate (cleared when dismissed, taken over, or lead already processed it).
  if (signals.isFailedCandidate) {
    const isDismissed =
      typeof agent.dismissedAt === "number" && agent.dismissedAt > 0;
    const isTakenOver =
      typeof agent.takenOverBy === "string" && agent.takenOverBy.trim().length > 0;
    const isProcessedByLead =
      leadPhase === "stopped" && hasLeadProcessedFailure(agent, leadSession);

    if (!isDismissed && !isTakenOver && !isProcessedByLead) {
      const reason: AgentAttentionReason =
        agent.failureReason === "capability" || agent.failureReason === "permission"
          ? "failed_capability"
          : "failed";
      return { owner, reason };
    }
  }

  // 5. Unmerged patch_ready still surfaces even when rule 4 clears a failure.
  if (signals.isUnmerged) {
    return { owner, reason: "unmerged" };
  }

  return NO_ATTENTION;
}

export function classifyAgentAttention(
  agent: AttentionAgentLike,
  ctx: ClassifyAgentAttentionContext = {},
): AgentAttention {
  // 1. Approval always needs the user regardless of lead activity or any other state.
  if (agent.status === "waiting_approval" && !agent.queue) {
    return APPROVAL_ATTENTION;
  }

  const alertIndex = ctx.alertIndex ?? indexAttentionAlerts(ctx.alerts);
  const isolationStatus = getIsolationStatus(agent);
  const active = isActiveStatus(agent.status);

  const isConflict = isolationStatus === "conflict";
  const isStalled = active && (agent.stalled === true || alertIndex.stallAgentIds.has(agent.id));
  const isHardCap = active && !isStalled && alertIndex.hardCapAgentIds.has(agent.id);
  const isFailedCandidate = agent.status === "failed";
  const isUnmerged = isolationStatus === "patch_ready";

  if (!isConflict && !isStalled && !isHardCap && !isFailedCandidate && !isUnmerged) {
    return NO_ATTENTION;
  }

  const phaseInput: ResolveLeadPhaseInput = {
    ...ctx,
    parentSessionId: ctx.parentSessionId ?? agent.parentSessionId,
    selfAgentId: agent.id,
    alertIndex,
  };
  const effectiveLead = resolveEffectiveLead(phaseInput);
  const leadPhase =
    ctx.leadPhase ?? resolvePhaseFromEffectiveLead(phaseInput, effectiveLead, alertIndex);

  return classifyWithSignals(agent, leadPhase, effectiveLead.session, {
    isConflict,
    isStalled,
    isHardCap,
    isFailedCandidate,
    isUnmerged,
  });
}

function summarizeBucketStats(
  bucket: readonly AttentionAgentLike[] | undefined,
  alertIndex: AttentionAlertIndex,
): ParentSiblingStats {
  const stats: ParentSiblingStats = {
    anyActive: false,
    progressingCount: 0,
    firstProgressingId: undefined,
  };
  if (!bucket || bucket.length === 0) return stats;
  for (const s of bucket) {
    if (!isActiveStatus(s.status)) continue;
    stats.anyActive = true;
    if (!isAgentBlockingOrNotProgressing(s, alertIndex)) {
      stats.progressingCount += 1;
      if (stats.firstProgressingId === undefined) {
        stats.firstProgressingId = s.id;
      }
    }
  }
  return stats;
}

/**
 * Classifies a list of teammates in strict O(N) time by pre-aggregating active/progressing
 * counts per parent session. Teammates with `owner: "none"` are omitted from the returned map.
 */
export function classifyAgentsAttention(
  agents: readonly AttentionAgentLike[],
  ctx: ClassifyAgentsAttentionContext = {},
): Map<string, AgentAttention> {
  const out = new Map<string, AgentAttention>();
  if (agents.length === 0) return out;

  const alertIndex = ctx.alertIndex ?? indexAttentionAlerts(ctx.alerts);

  let agentByChildSession = ctx.agentByChildSession;
  let statsByParent: Map<string, ParentSiblingStats> | undefined;

  const ensureChildMap = (): Readonly<Record<string, AttentionAgentLike | undefined>> | undefined => {
    if (ctx.getAgentByChildSession || agentByChildSession) {
      return agentByChildSession;
    }
    const built: Record<string, AttentionAgentLike> = Object.create(null);
    for (const a of agents) {
      if (a.childSessionId) built[a.childSessionId] = a;
    }
    agentByChildSession = built;
    return built;
  };

  const getParentStats = (parentId: string | undefined): ParentSiblingStats | undefined => {
    if (!parentId) return undefined;
    if (!statsByParent) {
      statsByParent = new Map<string, ParentSiblingStats>();
      if (!ctx.agentsByParent) {
        for (const a of agents) {
          const pid = a.parentSessionId;
          if (!pid) continue;
          let st = statsByParent.get(pid);
          if (!st) {
            st = { anyActive: false, progressingCount: 0, firstProgressingId: undefined };
            statsByParent.set(pid, st);
          }
          if (!isActiveStatus(a.status)) continue;
          st.anyActive = true;
          if (!isAgentBlockingOrNotProgressing(a, alertIndex)) {
            st.progressingCount += 1;
            if (st.firstProgressingId === undefined) {
              st.firstProgressingId = a.id;
            }
          }
        }
      }
    }
    let st = statsByParent.get(parentId);
    if (!st && ctx.agentsByParent) {
      st = summarizeBucketStats(ctx.agentsByParent[parentId], alertIndex);
      statsByParent.set(parentId, st);
    }
    return st;
  };

  for (const agent of agents) {
    if (agent.status === "waiting_approval" && !agent.queue) {
      out.set(agent.id, APPROVAL_ATTENTION);
      continue;
    }

    const isolationStatus = getIsolationStatus(agent);
    const active = isActiveStatus(agent.status);
    const isConflict = isolationStatus === "conflict";
    const isStalled = active && (agent.stalled === true || alertIndex.stallAgentIds.has(agent.id));
    const isHardCap = active && !isStalled && alertIndex.hardCapAgentIds.has(agent.id);
    const isFailedCandidate = agent.status === "failed";
    const isUnmerged = isolationStatus === "patch_ready";

    if (!isConflict && !isStalled && !isHardCap && !isFailedCandidate && !isUnmerged) {
      continue;
    }

    const effectiveLead = resolveEffectiveLead({
      parentSessionId: agent.parentSessionId,
      sessionsById: ctx.sessionsById,
      getSession: ctx.getSession,
      agentByChildSession: ensureChildMap(),
      getAgentByChildSession: ctx.getAgentByChildSession,
      alertIndex,
    });

    const leadPhase = resolvePhaseWithSiblingState(
      effectiveLead,
      () => {
        const stats = getParentStats(effectiveLead.sessionId);
        if (!stats) {
          return { anyActive: false, anyOtherProgressing: false };
        }
        const anyOtherProgressing =
          stats.progressingCount > 1 ||
          (stats.progressingCount === 1 && stats.firstProgressingId !== agent.id);
        return { anyActive: stats.anyActive, anyOtherProgressing };
      },
      alertIndex,
    );

    const attention = classifyWithSignals(agent, leadPhase, effectiveLead.session, {
      isConflict,
      isStalled,
      isHardCap,
      isFailedCandidate,
      isUnmerged,
    });
    if (attention.owner !== "none") {
      out.set(agent.id, attention);
    }
  }

  return out;
}
