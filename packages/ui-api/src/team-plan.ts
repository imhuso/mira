import {
  classifyAgentAttention,
  type AgentAttention,
} from "./agent-attention.ts";

export type TeamSizingProfile = "solo" | "solo+verify" | "slices";

export type TeamShape = "solo" | "delegate" | "boost" | "swarm" | "milestone";

export const VALID_TEAM_SHAPES: readonly TeamShape[] = [
  "solo",
  "delegate",
  "boost",
  "swarm",
  "milestone",
];

export function isValidTeamShape(value: unknown): value is TeamShape {
  return typeof value === "string" && (VALID_TEAM_SHAPES as readonly string[]).includes(value);
}

export interface TeamSizingSuggestion {
  readonly recommendation: TeamSizingProfile;
  readonly shape: TeamShape;
  readonly slices: number;
  readonly authors: number;
  readonly verifiers: number;
  readonly rationale: string;
  readonly rigorPreview: {
    readonly level: "self" | "standard" | "strict";
    readonly triggers: readonly string[];
  };
  readonly reason: string;
  readonly hintLine: string;
  readonly signals: {
    readonly issueNumber?: number;
    readonly labels: readonly string[];
    readonly topLevelDirs: readonly string[];
    readonly repoTopLevelDirs: readonly string[];
    readonly mentionedPaths: readonly string[];
    readonly hasMigration: boolean;
    readonly hasFrontendBackendPair: boolean;
    readonly isCopyOrConfigOrSingleFile: boolean;
    /** Set when `team.rigor.strict` matched; sizing is then at least `boost`. */
    readonly escalationReason?: string;
  };
}

export type TeamTimelineEventKind =
  | "dispatch"
  | "yield"
  | "fix"
  | "recheck"
  | "escalate"
  | "peer_routed"
  | "applied"
  | "failed"
  | "resumed"
  | "contract"
  | "user_action";

export interface TeamTimelineEvent {
  readonly at: number;
  readonly kind: TeamTimelineEventKind;
  readonly from: string;
  readonly to?: string;
  readonly summary: string;
  readonly ref: string;
}

export interface TeamTimelineResult {
  readonly sessionId: string;
  readonly events: readonly TeamTimelineEvent[];
  readonly total: number;
}

export interface TeamContractVersionSnapshot {
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly owners: readonly string[];
  readonly updatedAt: number;
}

export interface TeamContract {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly owners: readonly string[];
  readonly version: number;
  readonly updatedAt: number;
  /** Up to 5 most recent snapshots (oldest to newest, ending with current version) stored in the same plan KV record. */
  readonly history?: readonly TeamContractVersionSnapshot[];
}

export interface TeamContractLookupResult {
  readonly found: boolean;
  readonly sessionId: string;
  readonly id: string;
  readonly requestedVersion?: number;
  readonly latestVersion?: number;
  readonly availableVersions: readonly number[];
  readonly contract: TeamContractVersionSnapshot | null;
  readonly current?: TeamContract | null;
}

export interface TeamPlanThreadSpec {
  /** Thread slug matching `^[a-z0-9-]{1,40}$`. */
  readonly id: string;
  /** Outcome-oriented title (recommended <= 16 CJK chars). */
  readonly title: string;
  /** Optional outcome goal description (recommended <= 32 CJK chars). */
  readonly goal?: string;
  /** Teammate names or agent IDs assigned to this thread. */
  readonly tasks: readonly string[];
}

export interface TeamPlanBriefEntry {
  readonly agent: string;
  readonly role: string;
  readonly brief: string;
  readonly at: number;
}

export interface TeamPlanManifest {
  readonly version: 1;
  /** Root session ID owning this plan. */
  readonly sessionId: string;
  readonly shape?: TeamShape;
  readonly slices?: number;
  readonly verifiers?: number;
  readonly deviationReason?: string;
  readonly goal: {
    readonly title: string;
    readonly summary?: string;
  };
  readonly threads: readonly TeamPlanThreadSpec[];
  readonly contracts?: readonly TeamContract[];
  /** Core-appended public dispatch briefs (readable by all teammates; outside lead 32KB budget). */
  readonly briefs?: readonly TeamPlanBriefEntry[];
  readonly updatedAt: number;
}

/**
 * Deterministic zero-LLM outcome thread state (priority:
 * `blocked > active > review > done > queued`).
 */
export type TeamPlanThreadState =
  | "blocked"
  | "active"
  | "review"
  | "done"
  | "queued";

/**
 * Canonical 5 user-facing team statuses exposed across Hub, Outcome Threads,
 * stream batch cards, and sidebar indicators.
 */
export type TeamUserStatus =
  | "in_progress"
  | "attention"
  | "completed"
  | "retired"
  | "failed";

export interface TeamPlanAgentSnapshot {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly parentSessionId?: string;
  readonly childSessionId?: string;
  /** Optional outcome thread ID (`team://plan` `threads[].id`) bound at dispatch time. */
  readonly threadId?: string;
  readonly status:
    | "queued"
    | "running"
    | "waiting_approval"
    | "idle"
    | "aborted"
    | "expired"
    | "failed"
    | "killed";
  readonly queue?: unknown;
  readonly yieldData?: unknown;
  readonly reportedEarly?: boolean;
  readonly deliveryState?: "pending" | "reported_early" | "delivered";
  readonly error?: string;
  readonly failureReason?: string;
  readonly takenOverBy?: string;
  readonly stalled?: boolean;
  readonly dismissedAt?: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly lastActivityAt?: number;
  readonly isolation?: {
    readonly status:
      | "active"
      | "patch_ready"
      | "retained"
      | "applied"
      | "discarded"
      | "conflict"
      | "no_changes";
  };
}

export interface TeamPlanThreadView extends TeamPlanThreadSpec {
  readonly state: TeamPlanThreadState;
  readonly userStatus: TeamUserStatus;
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly matchedAgentIds: readonly string[];
}

export interface TeamPlanView {
  readonly found: boolean;
  readonly sessionId: string;
  readonly plan: TeamPlanManifest | null;
  readonly threads: readonly TeamPlanThreadView[];
  readonly unassignedAgentIds: readonly string[];
  readonly totalTasks: number;
  readonly completedTasks: number;
}

export const TEAM_PLAN_THREAD_ID_RE = /^[a-z0-9-]{1,40}$/;
export const TEAM_CONTRACT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const MAX_TEAM_PLAN_THREADS = 32;
export const MAX_TEAM_PLAN_TASKS_PER_THREAD = 64;
export const MAX_TEAM_CONTRACTS = 32;
export const MAX_TEAM_CONTRACT_BODY_BYTES = 4 * 1024;
export const MAX_TEAM_CONTRACT_HISTORY = 5;

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

export function validateTeamPlanInput(
  raw: unknown,
  sessionId: string,
  updatedAt = Date.now(),
  previousPlan?: TeamPlanManifest | null,
): TeamPlanManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Team plan payload must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error(`Unsupported team plan version "${String(obj.version)}"; expected 1.`);
  }

  let goalTitle = "";
  let goalSummary: string | undefined;
  if (typeof obj.goal === "string") {
    goalTitle = obj.goal.trim();
  } else if (obj.goal && typeof obj.goal === "object" && !Array.isArray(obj.goal)) {
    const g = obj.goal as Record<string, unknown>;
    if (typeof g.title === "string") {
      goalTitle = g.title.trim();
    }
    if (typeof g.summary === "string" && g.summary.trim().length > 0) {
      goalSummary = g.summary.trim();
    }
  }
  if (!goalSummary && typeof obj.summary === "string" && obj.summary.trim().length > 0) {
    goalSummary = obj.summary.trim();
  }
  if (!goalTitle) {
    throw new Error('Team plan requires a non-empty "goal.title".');
  }
  if (goalTitle.length > 240) {
    throw new Error('"goal.title" exceeds maximum length of 240 characters.');
  }
  if (goalSummary && goalSummary.length > 600) {
    throw new Error('"goal.summary" exceeds maximum length of 600 characters.');
  }

  const rawThreads = obj.threads ?? [];
  if (!Array.isArray(rawThreads)) {
    throw new Error('Team plan "threads" must be an array.');
  }
  if (rawThreads.length > MAX_TEAM_PLAN_THREADS) {
    throw new Error(
      `Team plan supports at most ${MAX_TEAM_PLAN_THREADS} threads (received ${rawThreads.length}).`,
    );
  }

  const seenIds = new Set<string>();
  const threads: TeamPlanThreadSpec[] = [];
  for (let i = 0; i < rawThreads.length; i++) {
    const item = rawThreads[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Thread at index ${i} must be an object.`);
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!TEAM_PLAN_THREAD_ID_RE.test(id)) {
      throw new Error(
        `Thread "id" at index ${i} ("${id}") must match ^[a-z0-9-]{1,40}$.`,
      );
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate thread id "${id}" in team plan.`);
    }
    seenIds.add(id);

    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    if (!title) {
      throw new Error(`Thread "${id}" requires a non-empty "title".`);
    }
    if (title.length > 160) {
      throw new Error(`Thread "${id}" title exceeds 160 characters.`);
    }

    const goal =
      typeof rec.goal === "string" && rec.goal.trim().length > 0
        ? rec.goal.trim()
        : undefined;
    if (goal && goal.length > 320) {
      throw new Error(`Thread "${id}" goal exceeds 320 characters.`);
    }

    const rawTasks = rec.tasks === undefined ? [] : rec.tasks;
    if (!Array.isArray(rawTasks)) {
      throw new Error(`Thread "${id}" requires a "tasks" array.`);
    }
    if (rawTasks.length > MAX_TEAM_PLAN_TASKS_PER_THREAD) {
      throw new Error(
        `Thread "${id}" exceeds ${MAX_TEAM_PLAN_TASKS_PER_THREAD} tasks.`,
      );
    }
    const tasks: string[] = [];
    const seenTask = new Set<string>();
    for (let j = 0; j < rawTasks.length; j++) {
      const t = rawTasks[j];
      if (typeof t !== "string" || !t.trim()) {
        throw new Error(
          `Task at index ${j} in thread "${id}" must be a non-empty string.`,
        );
      }
      const trimmed = t.trim();
      const key = trimmed.toLowerCase();
      if (!seenTask.has(key)) {
        seenTask.add(key);
        tasks.push(trimmed);
      }
    }

    threads.push({
      id,
      title,
      ...(goal ? { goal } : {}),
      tasks,
    });
  }

  let contracts: TeamContract[] | undefined;
  if (obj.contracts !== undefined) {
    if (!Array.isArray(obj.contracts)) {
      throw new Error('Team plan "contracts" must be an array.');
    }
    if (obj.contracts.length > MAX_TEAM_CONTRACTS) {
      throw new Error(
        `Team plan supports at most ${MAX_TEAM_CONTRACTS} contracts (received ${obj.contracts.length}).`,
      );
    }
    const prevById = new Map<string, TeamContract>();
    for (const prev of previousPlan?.contracts ?? []) {
      prevById.set(prev.id.toLowerCase(), prev);
    }
    const seenContractIds = new Set<string>();
    contracts = [];
    for (let i = 0; i < obj.contracts.length; i++) {
      const item = obj.contracts[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`Contract at index ${i} must be an object.`);
      }
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!TEAM_CONTRACT_ID_RE.test(id)) {
        throw new Error(
          `Contract "id" at index ${i} ("${id}") must match ^[a-z0-9][a-z0-9._-]{0,63}$.`,
        );
      }
      const idKey = id.toLowerCase();
      if (seenContractIds.has(idKey)) {
        throw new Error(`Duplicate contract id "${id}" in team plan.`);
      }
      seenContractIds.add(idKey);

      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      if (!title) {
        throw new Error(`Contract "${id}" requires a non-empty "title".`);
      }
      if (title.length > 160) {
        throw new Error(`Contract "${id}" title exceeds 160 characters.`);
      }

      if (typeof rec.body !== "string" || rec.body.trim().length === 0) {
        throw new Error(`Contract "${id}" requires a non-empty "body" string.`);
      }
      const body = rec.body;
      const bodyBytes = utf8ByteLength(body);
      if (bodyBytes > MAX_TEAM_CONTRACT_BODY_BYTES) {
        throw new Error(
          `Contract "${id}" body is ${bodyBytes} bytes, exceeding the 4096-byte (4 KB) single-contract limit. Please split it into smaller domain contracts.`,
        );
      }

      const rawOwners = rec.owners === undefined ? [] : rec.owners;
      if (!Array.isArray(rawOwners)) {
        throw new Error(`Contract "${id}" "owners" must be an array of strings.`);
      }
      const owners: string[] = [];
      const seenOwner = new Set<string>();
      for (let j = 0; j < rawOwners.length; j++) {
        const ow = rawOwners[j];
        if (typeof ow !== "string" || !ow.trim()) {
          throw new Error(
            `Owner at index ${j} in contract "${id}" must be a non-empty string.`,
          );
        }
        const trimmedOwner = ow.trim();
        const ownerKey = trimmedOwner.toLowerCase();
        if (!seenOwner.has(ownerKey)) {
          seenOwner.add(ownerKey);
          owners.push(trimmedOwner);
        }
      }

      const prev = prevById.get(idKey);
      let version: number;
      let contractUpdatedAt: number;
      let history: TeamContractVersionSnapshot[];

      if (!prev) {
        version =
          typeof rec.version === "number" &&
          Number.isInteger(rec.version) &&
          rec.version >= 1
            ? rec.version
            : 1;
        contractUpdatedAt =
          typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)
            ? rec.updatedAt
            : updatedAt;
        const incomingHistory = Array.isArray(rec.history)
          ? rec.history.filter(
              (h): h is TeamContractVersionSnapshot =>
                Boolean(h) &&
                typeof h === "object" &&
                typeof (h as TeamContractVersionSnapshot).version === "number" &&
                typeof (h as TeamContractVersionSnapshot).body === "string" &&
                typeof (h as TeamContractVersionSnapshot).title === "string",
            )
          : [];
        const withCur = [
          ...incomingHistory.filter((h) => h.version !== version),
          { version, title, body, owners, updatedAt: contractUpdatedAt },
        ];
        history = withCur.slice(-MAX_TEAM_CONTRACT_HISTORY);
      } else if (prev.body !== body) {
        version = prev.version + 1;
        contractUpdatedAt = updatedAt;
        const prevHistory =
          prev.history && prev.history.length > 0
            ? prev.history
            : [
                {
                  version: prev.version,
                  title: prev.title,
                  body: prev.body,
                  owners: prev.owners,
                  updatedAt: prev.updatedAt,
                },
              ];
        history = [
          ...prevHistory.filter((h) => h.version !== version),
          { version, title, body, owners, updatedAt: contractUpdatedAt },
        ].slice(-MAX_TEAM_CONTRACT_HISTORY);
      } else {
        version = prev.version;
        contractUpdatedAt = prev.updatedAt;
        const prevHistory =
          prev.history && prev.history.length > 0
            ? prev.history
            : [
                {
                  version: prev.version,
                  title: prev.title,
                  body: prev.body,
                  owners: prev.owners,
                  updatedAt: prev.updatedAt,
                },
              ];
        history = prevHistory.map((h) =>
          h.version === version
            ? { version, title, body, owners, updatedAt: contractUpdatedAt }
            : h,
        );
      }

      contracts.push({
        id: prev?.id ?? id,
        title,
        body,
        owners,
        version,
        updatedAt: contractUpdatedAt,
        history,
      });
    }
  } else if (previousPlan?.contracts && previousPlan.contracts.length > 0) {
    // Preserve existing contracts when updating goal/threads unless explicitly replaced with `contracts: []`
    contracts = [...previousPlan.contracts];
  }

  let shape: TeamShape | undefined = previousPlan?.shape;
  if (obj.shape !== undefined) {
    if (!isValidTeamShape(obj.shape)) {
      throw new Error(
        `Invalid team plan "shape" ("${String(obj.shape)}"); expected one of: ${VALID_TEAM_SHAPES.join(", ")}.`,
      );
    }
    shape = obj.shape;
  }
  const slices =
    typeof obj.slices === "number" && Number.isInteger(obj.slices) && obj.slices >= 0 && obj.slices <= 32
      ? obj.slices
      : previousPlan?.slices;
  const verifiers =
    typeof obj.verifiers === "number" &&
    Number.isInteger(obj.verifiers) &&
    obj.verifiers >= 0 &&
    obj.verifiers <= 16
      ? obj.verifiers
      : previousPlan?.verifiers;
  const deviationReason =
    typeof obj.deviationReason === "string" && obj.deviationReason.trim().length > 0
      ? obj.deviationReason.trim().slice(0, 600)
      : previousPlan?.deviationReason;

  return {
    version: 1,
    sessionId,
    ...(shape ? { shape } : {}),
    ...(slices !== undefined ? { slices } : {}),
    ...(verifiers !== undefined ? { verifiers } : {}),
    ...(deviationReason ? { deviationReason } : {}),
    goal: {
      title: goalTitle,
      ...(goalSummary ? { summary: goalSummary } : {}),
    },
    threads,
    ...(contracts && contracts.length > 0 ? { contracts } : {}),
    ...(previousPlan?.briefs && previousPlan.briefs.length > 0
      ? { briefs: [...previousPlan.briefs] }
      : {}),
    updatedAt,
  };
}

function isSnapshotReportedEarly(agent: TeamPlanAgentSnapshot): boolean {
  if (agent.deliveryState === "delivered" || agent.reportedEarly === false) {
    return false;
  }
  if (agent.reportedEarly === true || agent.deliveryState === "reported_early") {
    return true;
  }
  if (
    agent.yieldData &&
    typeof agent.yieldData === "object" &&
    !Array.isArray(agent.yieldData) &&
    (agent.yieldData as Record<string, unknown>).reportedEarly === true
  ) {
    return true;
  }
  return false;
}

function isSnapshotRetired(agent: TeamPlanAgentSnapshot): boolean {
  if (agent.status !== "expired" && agent.status !== "killed") return false;
  if (agent.yieldData === undefined) return false;
  if (isSnapshotReportedEarly(agent)) return false;
  if (typeof agent.error === "string" && agent.error.trim().length > 0) {
    return false;
  }
  return true;
}

function isSnapshotCompleted(agent: TeamPlanAgentSnapshot): boolean {
  if (isSnapshotRetired(agent)) return true;
  if (agent.status !== "idle") return false;
  if (isSnapshotReportedEarly(agent)) return false;
  if (typeof agent.error === "string" && agent.error.trim().length > 0) {
    return false;
  }
  return true;
}

function isReviewRoleName(role: string): boolean {
  return /^(?:reviewer|security-reviewer|browser|qa|verifier)(?:-[a-z0-9._-]+)?$/i.test(
    role.trim(),
  );
}

function normalizeRoleFamily(role: string): string {
  const lower = role.trim().toLowerCase();
  if (/^security-reviewer(?:-[a-z0-9._-]+)?$/.test(lower)) return "security-reviewer";
  if (/^reviewer(?:-[a-z0-9._-]+)?$/.test(lower)) return "reviewer";
  if (/^qa(?:-[a-z0-9._-]+)?$/.test(lower)) return "qa";
  if (/^verifier(?:-[a-z0-9._-]+)?$/.test(lower)) return "verifier";
  return lower;
}

function isVerifyThreadId(id: string): boolean {
  return /^(?:verify|verification|qa|review|gate|test|check)(?:-[a-z0-9-]+)?$/i.test(
    id.trim(),
  );
}

function isSnapshotActiveStatus(status: TeamPlanAgentSnapshot["status"]): boolean {
  return status === "running" || status === "queued" || status === "waiting_approval";
}

function isSnapshotSupersededOnThread(
  agent: TeamPlanAgentSnapshot,
  threadPool: readonly TeamPlanAgentSnapshot[],
): boolean {
  if (agent.status !== "failed" && agent.status !== "aborted") {
    return false;
  }
  if (typeof agent.takenOverBy === "string" && agent.takenOverBy.trim().length > 0) {
    return true;
  }
  const family = normalizeRoleFamily(agent.role);
  const agentStartedAt = agent.startedAt ?? 0;
  return threadPool.some((other) => {
    if (other.id === agent.id) return false;
    if (normalizeRoleFamily(other.role) !== family) return false;
    if ((other.startedAt ?? 0) < agentStartedAt) return false;
    return isSnapshotCompleted(other) || isSnapshotActiveStatus(other.status);
  });
}

export function mapPlanThreadStateToUserStatus(
  state: TeamPlanThreadState,
): TeamUserStatus {
  switch (state) {
    case "blocked":
      return "attention";
    case "done":
      return "completed";
    case "active":
    case "review":
    case "queued":
      return "in_progress";
  }
}

function hasNumericNameSuffix(rawName: string): boolean {
  return /-\d+$/.test(rawName.trim());
}

function stripAutoNameSuffix(rawName: string): string {
  return rawName.trim().toLowerCase().replace(/-\d+$/, "");
}

/**
 * Deterministically synthesizes thread states and completion counts from a
 * `TeamPlanManifest` and the session tree's current `AgentRecord`s (zero LLM).
 *
 * Binding & settlement rules:
 * 1. Explicit `threadId` (`task.tasks[].thread`) and direct ID/name/role matches
 *    from `thread.tasks` bind first.
 * 2. Unassigned review-role teammates (`qa`, `qa-*`, `reviewer`, `reviewer-*`,
 *    `security-reviewer`, `verifier`) automatically bind to a verify-type thread
 *    (`verify`, `qa`, `review`, `gate`, etc.) when present in the plan.
 * 3. `failed`/`aborted` attempts superseded by a later completed/active teammate
 *    of the same role family on the same thread (or `takenOverBy`), and cancelled
 *    ad-hoc `aborted` extra teammates on a thread with completed work, are
 *    absorbed into `assignedAgentIds` without blocking thread completion.
 * 4. Explicitly bound extra teammates on a thread absorb unmatched placeholder
 *    entries in `thread.tasks` (e.g. when one planned review task is split into
 *    two reviewers bound to `verify`).
 *
 * Priority: `blocked > active > review > done > queued`.
 */
export function synthesizeTeamPlan(
  plan: TeamPlanManifest | null | undefined,
  agents: readonly TeamPlanAgentSnapshot[],
  attention?: ReadonlyMap<string, AgentAttention>,
): TeamPlanView {
  const sessionId = plan?.sessionId ?? "";
  if (!plan) {
    return {
      found: false,
      sessionId,
      plan: null,
      threads: [],
      unassignedAgentIds: agents.map((a) => a.id),
      totalTasks: 0,
      completedTasks: 0,
    };
  }

  // Index latest instance per id, exact lowercase name, base name (stripping
  // auto-allocated `-2`/`-3` redispatch suffixes), and role fallback so plans
  // listing either `tasks[].name`, `agent.id`, or `agent.role` bind cleanly.
  const byId = new Map<string, TeamPlanAgentSnapshot>();
  const byLowerName = new Map<string, TeamPlanAgentSnapshot>();
  const byBaseLowerName = new Map<string, TeamPlanAgentSnapshot>();
  const byLowerRole = new Map<string, TeamPlanAgentSnapshot[]>();
  const byLowerThreadId = new Map<string, TeamPlanAgentSnapshot[]>();
  const knownThreadIds = new Set(plan.threads.map((t) => t.id.toLowerCase()));
  const sorted = [...agents].sort(
    (a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0),
  );
  for (const a of sorted) {
    byId.set(a.id, a);
    const lowerName = a.name.trim().toLowerCase();
    byLowerName.set(lowerName, a);
    const baseName = stripAutoNameSuffix(a.name);
    if (baseName) {
      byBaseLowerName.set(baseName, a);
    }
    const lowerRole = a.role.trim().toLowerCase();
    if (lowerRole) {
      const list = byLowerRole.get(lowerRole);
      if (list) {
        list.push(a);
      } else {
        byLowerRole.set(lowerRole, [a]);
      }
    }
    const lowerThread = a.threadId?.trim().toLowerCase();
    if (lowerThread && knownThreadIds.has(lowerThread)) {
      const list = byLowerThreadId.get(lowerThread);
      if (list) {
        list.push(a);
      } else {
        byLowerThreadId.set(lowerThread, [a]);
      }
    }
  }

  // Pre-collect agents matched directly by ID, name, or explicit `threadId` across
  // any thread so role-name fallback never steals an explicitly bound agent.
  const directlyNamedAgentIds = new Set<string>();
  const plannedTaskRefsLower = new Set<string>();
  for (const a of sorted) {
    const lowerThread = a.threadId?.trim().toLowerCase();
    if (lowerThread && knownThreadIds.has(lowerThread)) {
      directlyNamedAgentIds.add(a.id);
    }
  }
  for (const th of plan.threads) {
    for (const ref of th.tasks) {
      const trimmed = ref.trim();
      const lower = trimmed.toLowerCase();
      plannedTaskRefsLower.add(lower);
      const direct =
        byId.get(trimmed) ??
        (hasNumericNameSuffix(trimmed)
          ? byLowerName.get(lower)
          : byBaseLowerName.get(lower) ?? byLowerName.get(lower));
      if (direct) {
        directlyNamedAgentIds.add(direct.id);
      }
    }
  }

  // Auto-bind otherwise unassigned review-role teammates (qa, reviewer, reviewer-*,
  // security-reviewer, verifier) to verify-type threads so later verification
  // dispatches that omit `thread: "verify"` still reflect reality on the plan.
  const verifyFallbackByThreadId = new Map<string, TeamPlanAgentSnapshot[]>();
  const verifyThreads = plan.threads.filter((t) => isVerifyThreadId(t.id));
  if (verifyThreads.length > 0) {
    const pickVerifyThread = (role: string): TeamPlanThreadSpec | undefined => {
      if (verifyThreads.length === 1) return verifyThreads[0];
      const family = normalizeRoleFamily(role);
      if (family === "qa" || family === "verifier") {
        const qaMatch = verifyThreads.find((t) =>
          /^(?:qa|gate|test|check)(?:-[a-z0-9-]+)?$/i.test(t.id),
        );
        if (qaMatch) return qaMatch;
      } else if (family === "reviewer" || family === "security-reviewer") {
        const revMatch = verifyThreads.find((t) =>
          /^review(?:-[a-z0-9-]+)?$/i.test(t.id),
        );
        if (revMatch) return revMatch;
      }
      return verifyThreads.find((t) => /^verif/i.test(t.id)) ?? verifyThreads[0];
    };
    for (const a of sorted) {
      if (directlyNamedAgentIds.has(a.id)) continue;
      const lowerRole = a.role.trim().toLowerCase();
      if (!lowerRole || plannedTaskRefsLower.has(lowerRole)) continue;
      if (!isReviewRoleName(a.role)) continue;
      const target = pickVerifyThread(a.role);
      if (!target) continue;
      const key = target.id.toLowerCase();
      const list = verifyFallbackByThreadId.get(key);
      if (list) {
        list.push(a);
      } else {
        verifyFallbackByThreadId.set(key, [a]);
      }
      directlyNamedAgentIds.add(a.id);
    }
  }

  const assignedAgentIds = new Set<string>();
  let grandTotal = 0;
  let grandCompleted = 0;

  const threadViews: TeamPlanThreadView[] = plan.threads.map((thread) => {
    const matchedAgents: TeamPlanAgentSnapshot[] = [];
    const seenInThread = new Set<string>();
    const matchedBaseNames = new Set<string>();
    const matchedRoles = new Set<string>();
    let directOrRoleMatchedCount = 0;
    let completedTasks = 0;
    let unresolvedTasks = 0;

    // Gather all candidates explicitly bound to this thread (via `threadId` or
    // verify-thread role fallback) so superseding checks see the full thread pool.
    const threadIdCandidates = [
      ...(byLowerThreadId.get(thread.id.toLowerCase()) ?? []),
      ...(verifyFallbackByThreadId.get(thread.id.toLowerCase()) ?? []),
    ];

    const rawDirectMatches: Array<{
      readonly refLower: string;
      readonly agent: TeamPlanAgentSnapshot;
      readonly matchedViaRole: boolean;
    }> = [];

    for (const ref of thread.tasks) {
      const trimmed = ref.trim();
      const lower = trimmed.toLowerCase();
      const baseRef = stripAutoNameSuffix(trimmed);
      let matched =
        byId.get(trimmed) ??
        (hasNumericNameSuffix(trimmed)
          ? byLowerName.get(lower)
          : (baseRef ? byBaseLowerName.get(baseRef) : undefined) ??
            byLowerName.get(lower));
      let matchedViaRole = false;
      if (!matched) {
        const roleCandidates = (byLowerRole.get(lower) ?? []).filter(
          (cand) => !directlyNamedAgentIds.has(cand.id),
        );
        if (roleCandidates.length > 0) {
          matched = roleCandidates[roleCandidates.length - 1];
          matchedViaRole = true;
        }
      }
      if (!matched) {
        unresolvedTasks += 1;
        continue;
      }
      rawDirectMatches.push({ refLower: lower, agent: matched, matchedViaRole });
    }

    const threadPool: TeamPlanAgentSnapshot[] = [
      ...rawDirectMatches.map((m) => m.agent),
      ...threadIdCandidates,
    ];

    for (const { refLower, agent: matched, matchedViaRole } of rawDirectMatches) {
      assignedAgentIds.add(matched.id);
      const matchedBase = stripAutoNameSuffix(matched.name);
      if (matchedBase) {
        matchedBaseNames.add(matchedBase);
      }
      if (matchedViaRole) {
        matchedRoles.add(refLower);
      }
      if (isSnapshotSupersededOnThread(matched, threadPool)) {
        // Earlier failed/aborted planned task was superseded by a later teammate of the
        // same role family on this thread; let the replacement drive completion.
        unresolvedTasks += 1;
        continue;
      }
      directOrRoleMatchedCount += 1;
      if (!seenInThread.has(matched.id)) {
        seenInThread.add(matched.id);
        matchedAgents.push(matched);
      }
      if (
        isSnapshotCompleted(matched) &&
        matched.isolation?.status !== "conflict"
      ) {
        completedTasks += 1;
      }
    }

    // Bind teammates carrying explicit `threadId === thread.id` (`task.tasks[].thread`)
    // or verify-thread role fallback. Group by base name so `-2`/`-3` redispatch
    // attempts supersede earlier attempts while absorbing historical siblings out of "Other".
    const latestThreadBoundByStem = new Map<string, TeamPlanAgentSnapshot>();
    for (const cand of threadIdCandidates) {
      assignedAgentIds.add(cand.id);
      const stem = stripAutoNameSuffix(cand.name) || cand.id;
      latestThreadBoundByStem.set(stem, cand);
      if (stem !== cand.id) {
        matchedBaseNames.add(stem);
      }
    }
    const threadHasCompletedWork = threadPool.some(
      (a) => isSnapshotCompleted(a) && a.isolation?.status !== "conflict",
    );
    const extraThreadBoundAgents: TeamPlanAgentSnapshot[] = [];
    for (const latest of latestThreadBoundByStem.values()) {
      if (seenInThread.has(latest.id)) continue;
      if (isSnapshotSupersededOnThread(latest, threadPool)) continue;
      if (latest.status === "aborted" && threadHasCompletedWork) continue;
      seenInThread.add(latest.id);
      matchedAgents.push(latest);
      extraThreadBoundAgents.push(latest);
    }

    // Attach superseded earlier attempts (same name, `-<n>` redispatch stem, or
    // role-matched lineage) to `assignedAgentIds` so failed/replaced attempts do
    // not spill into the "Other" bucket.
    const threadNamesLower = new Set(
      thread.tasks.map((t) => t.trim().toLowerCase()),
    );
    for (const t of thread.tasks) {
      const stem = stripAutoNameSuffix(t);
      if (stem) matchedBaseNames.add(stem);
    }
    for (const a of agents) {
      const aLower = a.name.trim().toLowerCase();
      const aStem = stripAutoNameSuffix(a.name);
      const aRole = a.role.trim().toLowerCase();
      if (
        threadNamesLower.has(aLower) ||
        (aStem && matchedBaseNames.has(aStem)) ||
        (aRole && matchedRoles.has(aRole) && !directlyNamedAgentIds.has(a.id))
      ) {
        assignedAgentIds.add(a.id);
      }
    }

    let totalTasks = thread.tasks.length;
    if (extraThreadBoundAgents.length > 0) {
      const completedExtra = extraThreadBoundAgents.filter(
        (a) => isSnapshotCompleted(a) && a.isolation?.status !== "conflict",
      ).length;
      if (directOrRoleMatchedCount === 0) {
        // `thread.tasks` was empty or held human checklist items / superseded names;
        // let explicitly bound teammates drive completion cleanly.
        totalTasks = extraThreadBoundAgents.length;
        completedTasks = completedExtra;
        unresolvedTasks = 0;
      } else {
        // Extra bound teammates absorb unmatched placeholder entries in `thread.tasks`
        // (e.g. one planned review task split into two reviewers on `verify`).
        const absorbedUnresolved = Math.min(
          unresolvedTasks,
          extraThreadBoundAgents.length,
        );
        unresolvedTasks -= absorbedUnresolved;
        totalTasks =
          directOrRoleMatchedCount +
          unresolvedTasks +
          extraThreadBoundAgents.length;
        completedTasks += completedExtra;
      }
    }
    grandTotal += totalTasks;
    grandCompleted += completedTasks;

    let hasBlocked = false;
    let hasActiveAuthor = false;
    let hasActiveReviewer = false;
    let hasPendingReviewOrPatch = false;

    for (const a of matchedAgents) {
      const isDismissed =
        typeof a.dismissedAt === "number" && a.dismissedAt > 0;
      const retired = isSnapshotRetired(a);
      const memberAttention =
        attention !== undefined
          ? attention.get(a.id)
          : classifyAgentAttention(a, {});

      if (memberAttention?.owner === "user") {
        hasBlocked = true;
      } else if (
        a.status === "running" ||
        a.status === "queued" ||
        a.status === "waiting_approval"
      ) {
        if (memberAttention?.owner === "lead") {
          // Lead-owned items on a still-active teammate (stalled / hard_cap) keep thread active.
          hasActiveAuthor = true;
        } else if (isReviewRoleName(a.role)) {
          hasActiveReviewer = true;
        } else {
          hasActiveAuthor = true;
        }
      } else if (
        memberAttention?.owner === "lead" &&
        !(retired && memberAttention.reason === "unmerged")
      ) {
        // Non-active lead-owned items (unmerged / conflict / failed / failed_capability) -> review.
        hasPendingReviewOrPatch = true;
      } else if (
        !retired &&
        !isDismissed &&
        (a.isolation?.status === "patch_ready" ||
          a.isolation?.status === "conflict")
      ) {
        hasPendingReviewOrPatch = true;
      }
    }

    let state: TeamPlanThreadState;
    if (hasBlocked) {
      state = "blocked";
    } else if (hasActiveAuthor) {
      state = "active";
    } else if (hasActiveReviewer || hasPendingReviewOrPatch) {
      state = "review";
    } else if (totalTasks > 0 && unresolvedTasks === 0 && completedTasks >= totalTasks) {
      state = "done";
    } else {
      state = "queued";
    }

    return {
      ...thread,
      state,
      userStatus: mapPlanThreadStateToUserStatus(state),
      totalTasks,
      completedTasks,
      matchedAgentIds: matchedAgents.map((a) => a.id),
    };
  });

  const unassignedAgentIds = agents
    .filter((a) => !assignedAgentIds.has(a.id))
    .map((a) => a.id);

  return {
    found: true,
    sessionId: plan.sessionId,
    plan,
    threads: threadViews,
    unassignedAgentIds,
    totalTasks: grandTotal,
    completedTasks: grandCompleted,
  };
}
