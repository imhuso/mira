/**
 * Generic requirement (Issue) contract. Zero dependencies.
 *
 * Providers contribute an `IssueProvider` to `ISSUE_PROVIDER_POINT`; the issue-board host
 * discovers them through `ctx.contributions(ISSUE_PROVIDER_POINT)` and branches only on
 * `capabilities`, never on a provider id.
 */
export const ISSUE_PROVIDER_POINT = "issue.provider";

/** Kernel service id exposed by the issue-board host plugin when active. */
export const ISSUE_BOARD_SERVICE_ID = "issue.board";
/** Plugin id of the built-in issue-board host plugin. */
export const ISSUE_BOARD_PLUGIN_ID = "issue-board";
/** Page id of the unified issue board view. */
export const ISSUE_BOARD_PAGE_ID = "issue.board";
/** Standard `source.kind` for issue-bound session sources. */
export const ISSUE_SOURCE_KIND = "issue";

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

const REPO_SLUG_RE = /^[^/\s#:]+\/[^/\s#]+$/;
const REPO_SCOPED_ISSUE_KEY_RE = /^[^/\s#:]+(?:\/[^/\s#:]+)+#(\d+)\s*$/;

/**
 * Returns true if a session source binding object represents an issue source
 * (the standard `kind: "issue"`, a legacy `*-issue` kind, the issue board page,
 * an issue-board or `*-issues` plugin id, or an `itemId` carrying a valid
 * `providerId:key` issue id).
 */
export function isIssueSourceRecord(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.kind === "string") {
    if (rec.kind === ISSUE_SOURCE_KIND || rec.kind.endsWith("-issue")) {
      return true;
    }
  }
  if (rec.pageId === ISSUE_BOARD_PAGE_ID) {
    return true;
  }
  if (
    typeof rec.pluginId === "string" &&
    (rec.pluginId === ISSUE_BOARD_PLUGIN_ID || rec.pluginId.endsWith("-issues"))
  ) {
    return true;
  }
  if (typeof rec.itemId === "string" && rec.itemId.trim().length > 0) {
    if (parseIssueId(rec.itemId) !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if session metadata indicates the session is bound to an issue
 * from any registered issue provider (or legacy persisted issue metadata).
 */
export function isIssueSessionMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!metadata) {
    return false;
  }
  if (isIssueSourceRecord(metadata.source)) {
    return true;
  }
  if (Array.isArray(metadata.sources) && metadata.sources.some(isIssueSourceRecord)) {
    return true;
  }
  if (
    typeof metadata.issueProviderId === "string" &&
    metadata.issueProviderId.trim().length > 0
  ) {
    return true;
  }
  if (typeof metadata.issueId === "string" && parseIssueId(metadata.issueId) !== undefined) {
    return true;
  }
  if (
    Array.isArray(metadata.issueIds) &&
    metadata.issueIds.some(
      (id) => typeof id === "string" && parseIssueId(id) !== undefined,
    )
  ) {
    return true;
  }
  if (typeof metadata.issueKey === "string" && metadata.issueKey.trim().length > 0) {
    return true;
  }
  if (
    Array.isArray(metadata.issueKeys) &&
    metadata.issueKeys.some((k) => typeof k === "string" && k.trim().length > 0)
  ) {
    return true;
  }
  if (
    Array.isArray(metadata.issueNumbers) &&
    metadata.issueNumbers.some((n) => {
      const num = Number(n);
      return Number.isInteger(num) && num > 0;
    })
  ) {
    return true;
  }
  return false;
}

export interface SessionIssueReference {
  readonly providerId?: string;
  readonly key: string;
  readonly number?: number;
}

function trailingIssueNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  const hashMatch = /#(\d+)\s*$/.exec(trimmed);
  if (hashMatch) {
    const n = Number(hashMatch[1]);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  }
  const bare = Number(trimmed);
  if (/^\d+$/.test(trimmed) && Number.isInteger(bare) && bare > 0) {
    return bare;
  }
  return undefined;
}

/**
 * Extract provider-agnostic issue references, numeric issue numbers, and an optional
 * fallback title from session metadata.
 */
export function extractSessionIssueSignals(
  metadata: Readonly<Record<string, unknown>> | undefined,
): {
  readonly refs: readonly SessionIssueReference[];
  readonly issueNumbers: readonly number[];
  readonly sourceTitle?: string;
} {
  if (!metadata) {
    return { refs: [], issueNumbers: [] };
  }
  const refs: SessionIssueReference[] = [];
  const seenRefKeys = new Set<string>();
  const issueNumbers: number[] = [];
  const pushNum = (val: unknown) => {
    const n = Number(val);
    if (Number.isInteger(n) && n > 0 && !issueNumbers.includes(n)) {
      issueNumbers.push(n);
    }
  };
  const pushRef = (providerId: string | undefined, key: string, num?: number) => {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    const resolvedNum = num ?? trailingIssueNumber(cleanKey);
    if (resolvedNum !== undefined) {
      pushNum(resolvedNum);
    }
    const dedupeKey = `${providerId ?? ""}:${cleanKey}`;
    if (seenRefKeys.has(dedupeKey)) return;
    if (providerId) {
      const bareIdx = refs.findIndex(
        (existing) => !existing.providerId && existing.key === cleanKey,
      );
      if (bareIdx >= 0) {
        refs[bareIdx] = {
          providerId,
          key: cleanKey,
          ...(resolvedNum !== undefined ? { number: resolvedNum } : {}),
        };
        seenRefKeys.add(dedupeKey);
        return;
      }
    } else if (refs.some((existing) => existing.key === cleanKey)) {
      return;
    }
    seenRefKeys.add(dedupeKey);
    refs.push({
      ...(providerId ? { providerId } : {}),
      key: cleanKey,
      ...(resolvedNum !== undefined ? { number: resolvedNum } : {}),
    });
  };
  const pushIssueId = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const parsed = parseIssueId(raw);
    if (!parsed) return;
    pushRef(parsed.providerId, parsed.key);
  };
  const metaProvider =
    typeof metadata.issueProviderId === "string" && metadata.issueProviderId.trim()
      ? metadata.issueProviderId.trim()
      : undefined;
  const pushIssueKey = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const parsed = parseIssueId(raw);
    if (parsed) {
      pushRef(parsed.providerId, parsed.key);
    } else {
      pushRef(metaProvider, raw.trim());
    }
  };

  pushIssueId(metadata.issueId);
  if (Array.isArray(metadata.issueIds)) {
    for (const item of metadata.issueIds) pushIssueId(item);
  }
  pushIssueKey(metadata.issueKey);
  if (Array.isArray(metadata.issueKeys)) {
    for (const item of metadata.issueKeys) pushIssueKey(item);
  }

  const rawSources: unknown[] = Array.isArray(metadata.sources)
    ? metadata.sources
    : metadata.source
      ? [metadata.source]
      : [];
  let sourceTitle: string | undefined;
  for (const src of rawSources) {
    if (!isIssueSourceRecord(src)) continue;
    const rec = src as Record<string, unknown>;
    const hasIssueKind =
      typeof rec.kind === "string" &&
      (rec.kind === ISSUE_SOURCE_KIND || rec.kind.endsWith("-issue"));
    let addedFromSource = false;
    const pushSourceRef = (raw: string, isItemId: boolean) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      if (
        isItemId &&
        !hasIssueKind &&
        parseIssueId(trimmed) === undefined &&
        trailingIssueNumber(trimmed) === undefined
      ) {
        return;
      }
      pushIssueKey(trimmed);
      addedFromSource = true;
    };
    for (const [field, rawRef] of [
      ["itemId", rec.itemId],
      ["issueId", rec.issueId],
      ["issueKey", rec.issueKey],
      ["issueKeys", rec.issueKeys],
    ] as const) {
      if (Array.isArray(rawRef)) {
        for (const item of rawRef) {
          if (typeof item === "string") {
            pushSourceRef(item, field === "itemId");
          }
        }
      } else if (typeof rawRef === "string") {
        pushSourceRef(rawRef, field === "itemId");
      }
    }
    if (rec.number !== undefined) {
      const n = Number(rec.number);
      if (Number.isInteger(n) && n > 0) {
        pushNum(n);
        if (!addedFromSource && !refs.some((r) => r.number === n)) {
          const repoSlug =
            typeof rec.repo === "string" && REPO_SLUG_RE.test(rec.repo.trim())
              ? rec.repo.trim()
              : undefined;
          pushRef(metaProvider, repoSlug ? `${repoSlug}#${n}` : String(n), n);
        }
      }
    }
    if (!sourceTitle && typeof rec.title === "string" && rec.title.trim()) {
      sourceTitle = rec.title.trim();
    }
  }

  if (metadata.issueNumber !== undefined) {
    const n = Number(metadata.issueNumber);
    if (Number.isInteger(n) && n > 0) {
      pushNum(n);
      if (refs.length === 0) {
        pushRef(metaProvider, String(n), n);
      }
    }
  }
  if (Array.isArray(metadata.issueNumbers)) {
    for (const item of metadata.issueNumbers) {
      const n = Number(item);
      if (Number.isInteger(n) && n > 0) {
        pushNum(n);
        if (!refs.some((r) => r.number === n)) {
          pushRef(metaProvider, String(n), n);
        }
      }
    }
  }

  if (
    !sourceTitle &&
    typeof metadata.issueTitle === "string" &&
    metadata.issueTitle.trim()
  ) {
    sourceTitle = metadata.issueTitle.trim();
  }

  return {
    refs,
    issueNumbers,
    ...(sourceTitle ? { sourceTitle } : {}),
  };
}

export interface RepoIssueNumberOptions {
  /**
   * Provider IDs whose issue numbers must not match repository pull requests
   * (for example, registered providers with `capabilities.delivery !== "pr"`).
   */
  readonly excludeProviderIds?: ReadonlySet<string>;
}

/**
 * Extract repository-scoped `owner/repo#<number>` issue numbers from session metadata
 * (used when matching pull-request issue numbers without coupling to a specific provider id).
 * Callers that know the registered providers should pass `excludeProviderIds` for providers
 * that do not use PR delivery so their numbers cannot collide with repository PRs even when
 * they share the `owner/repo#N` key format.
 */
export function extractRepoIssueNumbersFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  options?: RepoIssueNumberOptions,
): number[] {
  if (!metadata) {
    return [];
  }
  const excluded = options?.excludeProviderIds;
  const metaProvider =
    typeof metadata.issueProviderId === "string" && metadata.issueProviderId.trim()
      ? metadata.issueProviderId.trim()
      : undefined;
  const found = new Set<number>();
  let sawRef = false;
  let sawIneligibleRef = false;

  const recordRepoKey = (providerId: string | undefined, key: string) => {
    sawRef = true;
    if (providerId && excluded?.has(providerId)) {
      sawIneligibleRef = true;
      return;
    }
    const match = REPO_SCOPED_ISSUE_KEY_RE.exec(key.trim());
    if (!match) {
      sawIneligibleRef = true;
      return;
    }
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0) {
      found.add(n);
    } else {
      sawIneligibleRef = true;
    }
  };

  const pushId = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const parsed = parseIssueId(raw);
    if (!parsed) {
      sawRef = true;
      sawIneligibleRef = true;
      return;
    }
    recordRepoKey(parsed.providerId, parsed.key);
  };

  const pushKey = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const parsed = parseIssueId(raw);
    if (parsed) {
      recordRepoKey(parsed.providerId, parsed.key);
    } else {
      recordRepoKey(metaProvider, raw);
    }
  };

  pushId(metadata.issueId);
  if (Array.isArray(metadata.issueIds)) {
    for (const item of metadata.issueIds) pushId(item);
  }
  pushKey(metadata.issueKey);
  if (Array.isArray(metadata.issueKeys)) {
    for (const item of metadata.issueKeys) pushKey(item);
  }

  if (!sawRef) {
    const rawSources: unknown[] = Array.isArray(metadata.sources)
      ? metadata.sources
      : metadata.source
        ? [metadata.source]
        : [];
    for (const src of rawSources) {
      if (!isIssueSourceRecord(src)) continue;
      const rec = src as Record<string, unknown>;
      if (typeof rec.itemId === "string" && rec.itemId.trim()) {
        const parsed = parseIssueId(rec.itemId);
        if (parsed) {
          if (
            excluded?.has(parsed.providerId) ||
            !REPO_SCOPED_ISSUE_KEY_RE.test(parsed.key.trim())
          ) {
            sawIneligibleRef = true;
          }
        }
      }
    }
  }

  const metaExcluded = metaProvider !== undefined && excluded?.has(metaProvider) === true;
  const direct = Array.isArray(metadata.issueNumbers)
    ? metadata.issueNumbers
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (direct.length > 0 && !sawIneligibleRef && !metaExcluded) {
    return direct;
  }
  return [...found];
}
