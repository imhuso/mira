/**
 * Generic requirement (Issue) contract. Zero dependencies.
 *
 * Providers contribute an `IssueProvider` to `ISSUE_PROVIDER_POINT`; the issue-board host
 * discovers them through `ctx.contributions(ISSUE_PROVIDER_POINT)` and branches only on
 * `capabilities`, never on a provider id.
 */
export const ISSUE_PROVIDER_POINT = "issue.provider";

/** Five-state status model shared by all providers. */
export type IssueStatus = "ready" | "in_progress" | "review" | "blocked" | "done";

export const ISSUE_STATUSES: readonly IssueStatus[] = [
  "ready",
  "in_progress",
  "review",
  "blocked",
  "done",
];

export interface IssueRef {
  readonly providerId: string;
  /** Provider-local human key (local provider: decimal number, e.g. `"12"`). */
  readonly key: string;
}

/** Unique issue id: `${providerId}:${key}`. */
export function issueId(ref: IssueRef): string {
  return `${ref.providerId}:${ref.key}`;
}

export function parseIssueId(id: string): IssueRef | undefined {
  const trimmed = id.trim();
  const sep = trimmed.indexOf(":");
  if (sep <= 0 || sep === trimmed.length - 1) {
    return undefined;
  }
  const providerId = trimmed.slice(0, sep).trim();
  const key = trimmed.slice(sep + 1).trim();
  if (!providerId || !key) {
    return undefined;
  }
  return { providerId, key };
}

export type IssueLinkedPrState = "open" | "draft" | "merged" | "closed";

export interface IssueLinkedPr {
  readonly url: string;
  readonly number: number;
  readonly state: IssueLinkedPrState;
  /** ISO 8601 merge timestamp when known. */
  readonly mergedAt?: string;
}

export type IssueCloseReason = "completed" | "not_planned";

export type IssueDependencyState = "open" | "completed" | "not_planned" | "unknown";

export interface IssueDependency {
  readonly id: string;
  readonly key: string;
  readonly title?: string;
  readonly state: IssueDependencyState;
  /** Linked pull request state when known (e.g. `"closed"` without merging). */
  readonly linkedPrState?: IssueLinkedPrState;
  /** Where this dependency was declared. */
  readonly source?: "body" | "native" | "both";
}

export interface IssueDependenciesResult {
  readonly ok: boolean;
  /** True when the provider could not authoritatively verify all dependencies or their states. */
  readonly unknown?: boolean;
  readonly dependencies: readonly IssueDependency[];
  readonly message?: string;
}

export interface IssueSummary {
  readonly id: string;
  readonly ref: IssueRef;
  readonly title: string;
  readonly status: IssueStatus;
  readonly labels: readonly string[];
  readonly assignee?: string;
  readonly parent?: string;
  readonly blockedBy: readonly string[];
  /** Label that puts the issue on hold, reported even while it is in progress. */
  readonly blockingLabel?: string;
  /** ISO 8601 creation timestamp (optional; UI falls back to `updatedAt`). */
  readonly createdAt?: string;
  /** ISO 8601 timestamp. */
  readonly updatedAt: string;
  /** ISO 8601 completion timestamp when the issue is completed. */
  readonly completedAt?: string;
  /** Why a closed issue was closed (`completed` or `not_planned`). */
  readonly closeReason?: IssueCloseReason;
  /** Stable provider-derived completion identity (changes after reopen + complete). */
  readonly completionKey?: string;
  readonly url?: string;
  /** Linked pull request, if the provider tracks PR delivery. */
  readonly linkedPr?: IssueLinkedPr;
  /** Number of comments on the issue, if known at list time. */
  readonly commentCount?: number;
  /** Associated Mira session id, if an agent session is working on this issue. */
  readonly sessionId?: string;
  /** Active claim snapshot populated by the issue-board host when available. */
  readonly claim?: IssueClaimSnapshot;
  /** Human number shown in lists (`#12`); mirrors `ref.key`. */
  readonly key?: string;
  readonly providerId?: string;
  /** Set when the provider detected an integrity problem (e.g. duplicate local number). */
  readonly conflict?: string;
}

export interface IssueComment {
  readonly author: string;
  readonly createdAt: string;
  readonly body: string;
}

export interface IssueDetail extends IssueSummary {
  readonly body: string;
  readonly comments: readonly IssueComment[];
}

export interface IssueProviderCapabilities {
  readonly create: boolean;
  readonly edit: boolean;
  readonly comment: boolean;
  readonly dependencies: boolean;
  /** Whether the provider supports explicit remote/cache synchronization. */
  readonly sync?: boolean;
  /** Claim mechanism the host should use: git refs, local lock, or no claim. */
  readonly claim: "git-ref" | "local" | "none";
  /** Delivery verification path: PR checker or git-only checks. */
  readonly delivery: "pr" | "git";
}

export interface IssueProviderSettingsTarget {
  readonly pluginId: string;
  readonly label?: string;
}

export interface IssueProviderScopeInfo {
  /** Optional scope-specific label shown in headers (e.g. `owner/repo`). */
  readonly displayLabel?: string;
  /** Optional external URL for the provider in this scope (e.g. GitHub issues list). */
  readonly externalUrl?: string;
  /** ISO 8601 timestamp of the most recent sync in this scope. */
  readonly lastSyncedAt?: string;
}

export interface IssueSyncResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly syncedAt?: string;
  readonly count?: number;
}

export interface IssueScope {
  /** Project directory (workspace or session cwd). */
  readonly cwd: string;
  readonly projectId?: string;
  readonly gitRemote?: string;
}

export interface IssueDetectInput {
  readonly cwd: string;
  readonly gitRemote?: string;
}

export interface IssueFilter {
  readonly status?: IssueStatus;
  readonly label?: string;
  readonly query?: string;
}

export interface IssueCreateInput {
  readonly title: string;
  readonly body?: string;
  readonly labels?: readonly string[];
  readonly status?: IssueStatus;
  readonly assignee?: string;
  readonly parent?: string;
  readonly blockedBy?: readonly string[];
}

export interface IssueWritePatch {
  readonly title?: string;
  readonly body?: string;
  readonly status?: IssueStatus;
  readonly labels?: readonly string[];
  /** `null` or empty string clears the value. */
  readonly assignee?: string | null;
  readonly parent?: string | null;
  readonly blockedBy?: readonly string[];
}

export interface IssueCommentOptions {
  readonly author?: string;
}

export type IssueStartAction = "start" | "triage" | "claim";

export interface IssueStartCheckInput {
  readonly action: IssueStartAction;
  readonly mode?: "single" | "batch" | "smart";
  readonly cwd: string;
  readonly sessionId?: string;
  readonly ignoreBlocked?: boolean;
  readonly ignoreParent?: boolean;
  readonly forceClaim?: boolean;
  readonly takeover?: boolean;
  readonly paths?: readonly string[];
  readonly allowOverlap?: string;
  readonly fromTriage?: string;
  readonly worktree?: boolean;
  readonly branch?: string;
}

export interface IssueBlockerRef {
  readonly id: string;
  readonly title?: string;
}

export interface IssueStartCheckResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  /** Structured open prerequisite issues when `code === "blocked_dependency"`. */
  readonly blockers?: readonly IssueBlockerRef[];
  /** Instructions for a read-only triage session that can make a refused issue startable. */
  readonly preparePrompt?: string;
  /** Provider has claim locking disabled for this policy (start/triage proceed without a claim). */
  readonly claimsDisabled?: boolean;
}

/** Cross-provider claim snapshot used to mirror legacy provider claim storage. */
export interface IssueClaimSnapshot {
  readonly ownerToken: string;
  readonly sessionId: string;
  readonly holder: string;
  readonly host?: string;
  readonly mode: "git-ref" | "local";
  readonly acquiredAt: string;
  readonly since?: string;
  readonly expiresAt?: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly takeoverFrom?: string;
  readonly kind?: "work" | "triage";
  readonly commitSha?: string;
  readonly objectType?: "commit" | "tag";
  readonly tool?: string;
}

export interface IssueProviderClaim {
  readonly key: string;
  readonly claim: IssueClaimSnapshot;
}

export interface IssueClaimMirrorInput {
  readonly action: "acquire" | "handover" | "bind" | "release";
  readonly claim?: IssueClaimSnapshot;
  readonly previous?: IssueClaimSnapshot;
}

/** Provider-authoritative claim mutation forwarded to legacy/provider claim storage. */
export interface IssueClaimWriteInput {
  readonly action: "acquire" | "handover" | "release" | "bind";
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly holder?: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly takeover?: boolean;
  readonly force?: boolean;
  readonly fromToken?: string;
  readonly ownerToken?: string;
  readonly ignoreBlocked?: string;
  readonly ignoreParent?: string;
  readonly allowOverlap?: string;
  readonly kind?: "work" | "triage";
  readonly targetSessionId?: string;
  /** Require compare-and-delete when releasing; never fall back to unconditional delete. */
  readonly compareAndDelete?: boolean;
  readonly expectedCommitSha?: string;
  readonly expectedOwnerToken?: string;
  readonly expectedSessionId?: string;
  readonly expectedExpiresAt?: string;
}

export interface IssueClaimWriteResult {
  readonly ok: boolean;
  readonly message: string;
  readonly code?: string;
  readonly claim?: IssueClaimSnapshot;
  readonly previousClaim?: IssueClaimSnapshot;
  readonly conflictHolder?: IssueClaimSnapshot;
  readonly takenOverFrom?: IssueClaimSnapshot;
  /** Extra legacy result fields (blockers, subIssues, overlap, ...). */
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface IssueSessionStartedInput {
  readonly sessionId: string;
  readonly cwd: string;
  readonly worktree?: boolean;
  readonly branch?: string;
  readonly mode?: "work" | "triage";
  readonly fromTriage?: string;
}

export interface IssueProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: IssueProviderCapabilities;
  /** Optional plugin settings destination (e.g. configure GitHub repo/token). */
  readonly settingsTarget?: IssueProviderSettingsTarget;
  detect(project: IssueDetectInput): Promise<boolean>;
  /** Optional scope-dependent metadata (display label, external URL, last sync time). */
  scopeInfo?(
    scope: IssueScope,
  ): Promise<IssueProviderScopeInfo | undefined> | IssueProviderScopeInfo | undefined;
  /** Optional remote/cache sync for the whole scope or a single issue key. */
  sync?(scope: IssueScope, key?: string): Promise<IssueSyncResult>;
  /** Optional authoritative dependency resolution with each dependency's state. */
  dependencies?(
    scope: IssueScope,
    key: string,
    options?: { readonly fresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<IssueDependenciesResult>;
  list(scope: IssueScope, filter?: IssueFilter): Promise<readonly IssueSummary[]>;
  get(scope: IssueScope, key: string): Promise<IssueDetail>;
  create?(scope: IssueScope, input: IssueCreateInput): Promise<IssueDetail>;
  update?(
    scope: IssueScope,
    key: string,
    patch: IssueWritePatch,
  ): Promise<IssueDetail>;
  comment?(
    scope: IssueScope,
    key: string,
    body: string,
    options?: IssueCommentOptions,
  ): Promise<void>;
  /** Optional change subscription; returns an unsubscribe function. */
  watch?(scope: IssueScope, onChange: () => void): () => void;
  /** Optional provider-specific pre-flight checks before starting/claiming. */
  checkStart?(
    scope: IssueScope,
    key: string,
    input: IssueStartCheckInput,
  ): Promise<IssueStartCheckResult | void>;
  /** Optional hook so the provider can record the started session on its side. */
  onSessionStarted?(
    scope: IssueScope,
    key: string,
    input: IssueSessionStartedInput,
  ): Promise<void>;
  /** Optional per-provider claim lease override in minutes (e.g. 30-minute triage). */
  claimLeaseMinutes?(action: "work" | "triage"): number | undefined;
  /** Optional provider-specific claim ref naming (kept compatible with legacy refs). */
  claimRef?(key: string):
    | { readonly refKey: string; readonly refName: string }
    | undefined;
  /** Optional runtime claim mechanism override (e.g. GitHub claimMode local vs remote). */
  claimMechanism?(
    scope: IssueScope,
    key: string,
  ): Promise<"git-ref" | "local" | "none"> | "git-ref" | "local" | "none";
  /** Optional claim storage bridge: read a legacy/provider-held claim for this key. */
  loadClaim?(
    scope: IssueScope,
    key: string,
  ): Promise<IssueClaimSnapshot | null | undefined>;
  /** Optional claim storage bridge: list legacy/provider-held claims in this scope. */
  listClaims?(
    scope: IssueScope,
  ): Promise<readonly IssueProviderClaim[] | undefined>;
  /** Optional claim storage bridge: mirror an issue-board claim mutation to provider storage. */
  mirrorClaim?(
    scope: IssueScope,
    key: string,
    input: IssueClaimMirrorInput,
  ): Promise<void>;
  /** Optional claim storage bridge: delegate claim writes to the provider's legacy engine. */
  writeClaim?(
    scope: IssueScope,
    key: string,
    input: IssueClaimWriteInput,
  ): Promise<IssueClaimWriteResult>;
}

export type IssuePriority = "high" | "medium" | "low";

const PRIORITY_WORDS: Readonly<Record<string, IssuePriority>> = {
  高: "high",
  紧急: "high",
  high: "high",
  urgent: "high",
  critical: "high",
  p0: "high",
  p1: "high",
  中: "medium",
  medium: "medium",
  p2: "medium",
  低: "low",
  low: "low",
  p3: "low",
  p4: "low",
};

const PRIORITY_RANK: Readonly<Record<IssuePriority, number>> = { high: 0, medium: 1, low: 2 };

/** Highest priority named by labels such as `优先级:高`, `priority/high` or `P1`. */
export function issuePriorityOf(labels: readonly string[]): IssuePriority | undefined {
  let best: IssuePriority | undefined;
  for (const label of labels) {
    const text = label.trim().toLowerCase();
    const word = /^(?:优先级|priority)\s*[:：/]\s*(.+)$/.exec(text)?.[1] ?? /^p[0-4]$/.exec(text)?.[0];
    const priority = word ? PRIORITY_WORDS[word] : undefined;
    if (priority && (!best || PRIORITY_RANK[priority] < PRIORITY_RANK[best])) best = priority;
  }
  return best;
}

/** Start order: priority high to low, unlabelled last, then the lowest issue number. */
export function compareIssueStartOrder(
  a: Pick<IssueSummary, "id" | "ref" | "labels">,
  b: Pick<IssueSummary, "id" | "ref" | "labels">,
): number {
  const rank = (labels: readonly string[]): number => {
    const priority = issuePriorityOf(labels);
    return priority ? PRIORITY_RANK[priority] : 3;
  };
  const numberOf = (key: string): number => Number(/(\d+)$/.exec(key)?.[1] ?? Number.MAX_SAFE_INTEGER);
  return (
    rank(a.labels) - rank(b.labels) ||
    numberOf(a.ref.key) - numberOf(b.ref.key) ||
    a.id.localeCompare(b.id)
  );
}

/** Normalize a label list: trim, drop empties, keep first occurrence order. */
export function normalizeIssueLabels(labels: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of labels ?? []) {
    const label = raw.trim();
    if (!label || seen.has(label)) {
      continue;
    }
    seen.add(label);
    out.push(label);
  }
  return out;
}

/** Case-insensitive search over id, key, title, labels and assignee. */
export function matchesIssueFilter(
  issue: IssueSummary,
  filter: IssueFilter | undefined,
): boolean {
  if (!filter) {
    return true;
  }
  if (filter.status && issue.status !== filter.status) {
    return false;
  }
  if (filter.label && !issue.labels.includes(filter.label)) {
    return false;
  }
  const q = filter.query?.trim().toLowerCase();
  if (q) {
    const haystack = [
      issue.id,
      issue.ref.key,
      `#${issue.ref.key}`,
      issue.title,
      issue.assignee ?? "",
      ...issue.labels,
    ]
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(q)) {
      return false;
    }
  }
  return true;
}
