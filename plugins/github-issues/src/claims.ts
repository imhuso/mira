import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  resolveGithubDependencies,
  type GithubDependencyCachedIssue,
  type ResolveGithubDependenciesResult,
} from "./dependencies.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const GITHUB_API_CONCURRENCY = 5;
/** Issues per aliased GraphQL query when checking for tracking parents. */
const SUB_ISSUES_BATCH_SIZE = 50;
const OBJECT_MESSAGE_CACHE_MAX = 1000;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  };
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
import {
  allConfiguredStatusLabels,
  DEFAULT_CLAIM_LEASE_MINUTES,
  findMatchingBlockingLabel,
  type ClaimMode,
  type GithubIssueWorkflowPolicy,
  type IssueLifecycleStage,
} from "./policy.ts";
import { defaultTranslate, type PluginTranslator } from "./i18n.ts";

export interface ParsedRepo {
  readonly owner: string;
  readonly repo: string;
  readonly slug: string;
}

export interface SessionLineageNode {
  readonly id: string;
  readonly parentSessionId?: string;
  readonly status?: "idle" | "running" | "error" | "disposed";
  readonly cwd?: string;
  readonly projectCwd?: string;
  readonly worktree?: {
    readonly enabled: boolean;
    readonly path?: string;
    readonly branch?: string;
  };
}

export interface IssueClaimRecord {
  readonly issueNumber: number;
  readonly repoSlug: string;
  readonly mode: Exclude<ClaimMode, "off">;
  readonly ownerToken: string;
  readonly holderLabel: string;
  readonly sessionId: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly acquiredAt: string;
  readonly since: string;
  readonly commitSha?: string;
  readonly objectType?: "commit" | "tag";
  /** Tool that wrote the claim (`mira`, `claude`, `codex`, …). */
  readonly tool?: string;
  /** Short host name of the holder machine. */
  readonly host?: string;
  /** Lease expiry (ISO). Claims without it are legacy and never expire. */
  readonly expiresAt?: string;
  /** `<owner>@<session>` of the holder this claim took over after its lease expired. */
  readonly takeoverFrom?: string;
  /** Lock kind (serialized as a `mode=` line): triage (`triage`) or work (`work`); defaults to `work`. */
  readonly kind?: ClaimKind;
}

/** Claim kind: the triage lock only reserves a slot against concurrent triage, while the work lock follows all existing rules. */
export type ClaimKind = "triage" | "work";

/** The triage lock has a fixed 30-minute lease, independent of the work lock's `claimLeaseMinutes`. */
export const TRIAGE_CLAIM_LEASE_MINUTES = 30;

/** Legacy records without a `mode=` line are treated as work locks. */
export function claimKindOf(claim: Pick<IssueClaimRecord, "kind">): ClaimKind {
  return claim.kind === "triage" ? "triage" : "work";
}

export type ClaimConflictCode =
  | "ALREADY_CLAIMED"
  | "LEASE_EXPIRED"
  | "CLAIM_CHANGED"
  | "CLAIM_CAS_UNAVAILABLE"
  | "BLOCKED_DEPENDENCY"
  | "PARENT_ISSUE"
  | "BLOCKING_LABEL"
  | "PATH_OVERLAP"
  | "SESSION_LIMIT_REACHED"
  | "NOT_CLAIMED"
  | "NOT_OWNER"
  | "CLAIMS_DISABLED"
  | "REMOTE_ERROR";

export interface BlockedIssueRef {
  readonly number: number;
  readonly title: string;
}

/** GitHub native sub-issue progress of an issue (`subIssuesSummary`). */
export interface SubIssuesSummary {
  readonly total: number;
  readonly completed: number;
}

/** An issue with open native sub-issues is a tracking parent, not a unit of work. */
export function openSubIssueCount(summary: SubIssuesSummary | null): number {
  return summary ? Math.max(0, summary.total - summary.completed) : 0;
}

/** Linear alternative to `/[chars]+$/`, which backtracks on long runs. */
export function trimTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1]!)) end--;
  return value.slice(0, end);
}

/** Run-record / rejection wording shared by every parent-issue skip. */
export function formatParentIssueReason(
  issueNumber: number,
  summary: SubIssuesSummary,
  t: PluginTranslator = defaultTranslate,
): string {
  return t("claims.parentIssueReason", {
    number: issueNumber,
    count: openSubIssueCount(summary),
  });
}

export interface PathOverlapConflict {
  readonly source: "pr" | "worktree";
  readonly label: string;
  readonly files: readonly string[];
}

export interface PathOverlapReport {
  readonly checkedPrefixes: readonly string[];
  readonly hasOverlap: boolean;
  readonly conflicts: readonly PathOverlapConflict[];
}

export interface ClaimOperationResult {
  readonly ok: boolean;
  readonly code?: ClaimConflictCode;
  readonly message: string;
  readonly claim?: IssueClaimRecord;
  readonly conflictHolder?: IssueClaimRecord;
  readonly blockers?: readonly BlockedIssueRef[];
  readonly subIssues?: SubIssuesSummary;
  readonly overlap?: PathOverlapReport;
  /** Previous holder whose expired lease this operation took over. */
  readonly takenOverFrom?: IssueClaimRecord;
  /** Set by `renewClaim`: whether a new lease was actually written. */
  readonly renewed?: boolean;
}

export interface AcquireClaimInput {
  readonly repo: ParsedRepo;
  readonly issueNumber: number;
  readonly sessionId: string;
  readonly policy: GithubIssueWorkflowPolicy;
  readonly issueLabels?: readonly string[];
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly holderPrefix?: string;
  readonly allowOverlap?: string;
  readonly ignoreBlocked?: string;
  /** Explicit justification to claim a parent issue that still has open sub-issues. */
  readonly ignoreParent?: string;
  readonly ignoreLabels?: boolean;
  readonly maxBatchOverride?: number;
  readonly force?: boolean;
  /** Explicitly take over a claim whose lease has expired (logged as `takeover-from`). */
  readonly takeover?: boolean;
  readonly cwd?: string;
  /** `triage`: triage lock; skips label, dependency, tracker, path-overlap, and in-flight limit checks; 30-minute lease. */
  readonly kind?: ClaimKind;
}

export interface HandoverClaimInput {
  readonly repo: ParsedRepo;
  readonly issueNumber: number;
  readonly sessionId: string;
  readonly policy: GithubIssueWorkflowPolicy;
  readonly fromToken?: string;
  /** Expected current session id before binding/handover (prevents overwriting a reassigned claim). */
  readonly expectedSessionId?: string;
  /** Expected current commit SHA before remote handover. */
  readonly expectedCommitSha?: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly holderPrefix?: string;
  readonly force?: boolean;
  readonly cwd?: string;
  /** Previous holder taken over after lease expiry; recorded in the payload. */
  readonly takeoverFrom?: IssueClaimRecord;
  /** Keep the current owner token/holder (lease renewal by the same session). */
  readonly preserveOwnerToken?: boolean;
  /** Rewritten claim kind; omitted keeps the existing record. Pass `work` to upgrade triage to work. */
  readonly kind?: ClaimKind;
}

export interface RenewClaimInput {
  readonly repo: ParsedRepo;
  readonly issueNumber: number;
  readonly sessionId: string;
  readonly policy: GithubIssueWorkflowPolicy;
  readonly cwd?: string;
}

export interface ReleaseClaimInput {
  readonly repo: ParsedRepo;
  readonly issueNumber: number;
  readonly sessionId?: string;
  readonly ownerToken?: string;
  readonly policy: GithubIssueWorkflowPolicy;
  readonly force?: boolean;
  readonly cwd?: string;
  /** Require compare-and-delete; never fall back to an unconditional DELETE. */
  readonly compareAndDelete?: boolean;
  readonly expectedCommitSha?: string;
  readonly expectedOwnerToken?: string;
  readonly expectedSessionId?: string;
  readonly expectedExpiresAt?: string;
}

export interface StatusLabelSyncResult {
  readonly ok: boolean;
  readonly labels?: readonly string[];
  readonly message: string;
}

export interface ClaimStorageAdapter {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
}

export interface GithubClaimEngineOptions {
  readonly fetchImpl: typeof fetch;
  readonly getApiBaseUrl: () => string;
  readonly buildHeaders: () => Record<string, string>;
  readonly storage: ClaimStorageAdapter;
  readonly getSession?: (sessionId: string) => SessionLineageNode | undefined;
  readonly resolveLinkedPrState?: (
    repo: ParsedRepo,
    issueNumber: number,
    cached: GithubDependencyCachedIssue | undefined,
  ) => Promise<"open" | "draft" | "merged" | "closed" | undefined>;
  readonly cacheTtlMs?: number;
  readonly t?: PluginTranslator;
}

const LOCAL_CLAIMS_STORAGE_PREFIX = "localClaims:";
const REMOTE_TOKENS_STORAGE_PREFIX = "claimTokens:";
const DEFAULT_CACHE_TTL_MS = 10_000;
const DEFAULT_DEPENDENCY_CACHE_TTL_MS = 60_000;
const GIT_ZERO_OID = "0000000000000000000000000000000000000000";

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function generateOwnerToken(prefix = "mira"): {
  readonly ownerToken: string;
  readonly holderLabel: string;
  readonly tool: string;
  readonly host: string;
} {
  const host = os.hostname().split(".")[0] || "local";
  const safePrefix = prefix.trim() || "mira";
  const holderLabel = `${safePrefix}@${host}`;
  const nonce = crypto.randomBytes(4).toString("hex");
  return {
    ownerToken: `${holderLabel}:${nonce}`,
    holderLabel,
    tool: safePrefix,
    host,
  };
}

function leaseMs(policy: GithubIssueWorkflowPolicy, kind?: ClaimKind): number {
  if (kind === "triage") return TRIAGE_CLAIM_LEASE_MINUTES * 60_000;
  const minutes =
    typeof policy.claimLeaseMinutes === "number" && policy.claimLeaseMinutes > 0
      ? policy.claimLeaseMinutes
      : DEFAULT_CLAIM_LEASE_MINUTES;
  return minutes * 60_000;
}

/** Lease expiry for a claim written at `nowMs` under `policy`. */
export function computeClaimLeaseExpiry(
  policy: GithubIssueWorkflowPolicy,
  nowMs: number = Date.now(),
  kind?: ClaimKind,
): string {
  return new Date(nowMs + leaseMs(policy, kind)).toISOString();
}

/** A claim without `expiresAt` (legacy payload) never expires. */
export function isClaimLeaseExpired(
  claim: Pick<IssueClaimRecord, "expiresAt">,
  nowMs: number = Date.now(),
): boolean {
  if (!claim.expiresAt) return false;
  const at = Date.parse(claim.expiresAt);
  return Number.isFinite(at) && at <= nowMs;
}

/** Renewal is due once less than half of the lease remains. Legacy claims are always due. */
export function isClaimLeaseRenewalDue(
  claim: Pick<IssueClaimRecord, "expiresAt" | "kind">,
  policy: GithubIssueWorkflowPolicy,
  nowMs: number = Date.now(),
): boolean {
  if (!claim.expiresAt) return true;
  const at = Date.parse(claim.expiresAt);
  if (!Number.isFinite(at)) return true;
  return at - nowMs < leaseMs(policy, claim.kind) / 2;
}

function formatTakeoverFrom(prev: IssueClaimRecord): string {
  return `${prev.ownerToken}@${prev.sessionId}`;
}

export function extractHolderLabelFromOwner(ownerToken: string): string {
  const colonIdx = ownerToken.lastIndexOf(":");
  if (colonIdx > 0) {
    return ownerToken.slice(0, colonIdx);
  }
  return ownerToken;
}

export function resolveRootSessionId(
  sessionId: string | undefined,
  getSession?: (id: string) => SessionLineageNode | undefined,
): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  if (!getSession) return trimmed;

  let current = trimmed;
  const visited = new Set<string>([current]);
  while (true) {
    const snap = getSession(current);
    if (snap?.id && snap.id !== current) {
      current = snap.id;
      visited.add(current);
    }
    const parent = snap?.parentSessionId?.trim();
    if (!parent || visited.has(parent)) {
      return current;
    }
    visited.add(parent);
    current = parent;
  }
}

export function parsePathsInput(raw: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        items.push(...item.split(","));
      }
    }
  } else if (typeof raw === "string") {
    items.push(...raw.split(","));
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    const cleaned = trimTrailingChars(entry.trim().replace(/^\.\//, ""), "/");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
  }
  return normalized;
}

export function formatClaimMessage(record: {
  readonly ownerToken: string;
  readonly holderLabel: string;
  readonly sessionId: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly paths?: readonly string[];
  readonly acquiredAt: string;
  readonly since: string;
  readonly tool?: string;
  readonly host?: string;
  readonly expiresAt?: string;
  readonly takeoverFrom?: string;
  readonly kind?: ClaimKind;
}): string {
  const lines = [
    `owner=${record.ownerToken}`,
    `holder=${record.holderLabel}`,
    `session=${record.sessionId}`,
    `mode=${claimKindOf(record)}`,
  ];
  if (record.tool) lines.push(`tool=${record.tool}`);
  if (record.host) lines.push(`host=${record.host}`);
  if (record.worktree) lines.push(`worktree=${record.worktree}`);
  if (record.branch) lines.push(`branch=${record.branch}`);
  if (record.paths && record.paths.length > 0) {
    lines.push(`paths=${record.paths.join(",")}`);
  }
  lines.push(`at=${record.acquiredAt}`);
  lines.push(`since=${record.since}`);
  if (record.expiresAt) lines.push(`expires=${record.expiresAt}`);
  if (record.takeoverFrom) lines.push(`takeover-from=${record.takeoverFrom}`);
  return `${lines.join("\n")}\n`;
}

export function parseClaimMessage(
  rawMessage: string,
  meta: {
    readonly issueNumber: number;
    readonly repoSlug: string;
    readonly commitSha?: string;
    readonly objectType?: "commit" | "tag";
  },
): IssueClaimRecord | null {
  const fields = new Map<string, string>();
  for (const line of rawMessage.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key && !fields.has(key)) {
      fields.set(key, val);
    }
  }
  const ownerToken = fields.get("owner") ?? "";
  const sessionId = fields.get("session") ?? "external";
  if (!ownerToken && sessionId === "external") {
    return null;
  }
  const holderLabel =
    fields.get("holder") ||
    (ownerToken ? extractHolderLabelFromOwner(ownerToken) : sessionId);
  const acquiredAt = fields.get("at") || new Date().toISOString();
  const since = fields.get("since") || acquiredAt;
  const worktree = fields.get("worktree") || undefined;
  const branch = fields.get("branch") || undefined;
  const pathsRaw = fields.get("paths");
  const paths = pathsRaw ? parsePathsInput(pathsRaw) : undefined;
  const tool = fields.get("tool") || undefined;
  const host = fields.get("host") || undefined;
  const expiresRaw = fields.get("expires");
  const expiresAt =
    expiresRaw && Number.isFinite(Date.parse(expiresRaw)) ? expiresRaw : undefined;
  const takeoverFrom = fields.get("takeover-from") || undefined;
  const kind: ClaimKind = fields.get("mode") === "triage" ? "triage" : "work";

  return {
    issueNumber: meta.issueNumber,
    repoSlug: meta.repoSlug,
    mode: "remote",
    ownerToken: ownerToken || holderLabel,
    holderLabel,
    sessionId,
    ...(worktree ? { worktree } : {}),
    ...(branch ? { branch } : {}),
    ...(paths && paths.length > 0 ? { paths } : {}),
    acquiredAt,
    since,
    ...(meta.commitSha ? { commitSha: meta.commitSha } : {}),
    ...(meta.objectType ? { objectType: meta.objectType } : {}),
    ...(tool ? { tool } : {}),
    ...(host ? { host } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(takeoverFrom ? { takeoverFrom } : {}),
    kind,
  };
}

function matchesAnyPrefix(filePath: string, prefixes: readonly string[]): boolean {
  const cleanFile = filePath.replace(/^\.\//, "");
  return prefixes.some(
    (prefix) => cleanFile === prefix || cleanFile.startsWith(`${prefix}/`),
  );
}

function safeRealpath(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

async function tryExecGitAsync(
  args: readonly string[],
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

function isSafeClaimDirSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function repoSlugToDirSegment(repoSlug?: string): string | undefined {
  const clean = repoSlug?.trim().toLowerCase();
  if (!clean) return undefined;
  const encoded = clean.replace(/[^a-z0-9._-]+/g, "__");
  return isSafeClaimDirSegment(encoded) ? encoded : undefined;
}

export function resolveGitCommonClaimsDir(cwd?: string): string | null {
  const targetCwd = cwd?.trim();
  if (!targetCwd || !fs.existsSync(targetCwd)) return null;
  // Walk up from targetCwd to find `.git` directory or worktree `.git` pointer file without blocking on `git`.
  let dir = path.resolve(targetCwd);
  while (true) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      try {
        const stat = fs.statSync(dotGit);
        if (stat.isDirectory()) {
          return path.join(dotGit, "issue-claims");
        }
        if (stat.isFile()) {
          const content = fs.readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/im.exec(content);
          if (match?.[1]) {
            const gitDir = path.resolve(dir, match[1].trim());
            const commonDirFile = path.join(gitDir, "commondir");
            if (fs.existsSync(commonDirFile)) {
              const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
              if (relCommon) {
                return path.join(path.resolve(gitDir, relCommon), "issue-claims");
              }
            }
            return path.join(gitDir, "issue-claims");
          }
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function writeGitCommonClaimToken(
  cwd: string | undefined,
  sessionId: string,
  issueNumber: number,
  ownerToken: string,
  repoSlug?: string,
): void {
  if (!isSafeClaimDirSegment(sessionId)) return;
  const claimsDir = resolveGitCommonClaimsDir(cwd);
  if (!claimsDir) return;
  const repoSegment = repoSlugToDirSegment(repoSlug);
  try {
    const repoDir = repoSegment ? path.join(claimsDir, repoSegment) : claimsDir;
    const sessionDir = path.join(repoDir, sessionId);
    fs.mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
    if (repoSegment) {
      fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
    }
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(sessionDir, String(issueNumber));
    fs.writeFileSync(tokenPath, `${ownerToken}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(claimsDir, 0o700);
      if (repoSegment) fs.chmodSync(repoDir, 0o700);
      fs.chmodSync(sessionDir, 0o700);
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
  } catch {
    // Best-effort token bridge for external git-ref claim scripts
  }
}

function readGitCommonClaimToken(
  cwd: string | undefined,
  sessionId: string | undefined,
  issueNumber: number,
  repoSlug?: string,
): string | undefined {
  const claimsDir = resolveGitCommonClaimsDir(cwd);
  if (!claimsDir) return undefined;
  const issueFile = String(issueNumber);
  const repoSegment = repoSlugToDirSegment(repoSlug);
  const candidates: string[] = [];
  if (repoSegment && sessionId && isSafeClaimDirSegment(sessionId) && sessionId !== "external") {
    candidates.push(path.join(claimsDir, repoSegment, sessionId, issueFile));
  }
  if (repoSegment) {
    candidates.push(path.join(claimsDir, repoSegment, issueFile));
  }
  if (sessionId && isSafeClaimDirSegment(sessionId) && sessionId !== "external") {
    candidates.push(path.join(claimsDir, sessionId, issueFile));
  }
  candidates.push(path.join(claimsDir, issueFile));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const token = fs.readFileSync(candidate, "utf8").trim();
        if (token) return token;
      }
    } catch {
      // Ignore unreadable token files
    }
  }
  return undefined;
}

function removeGitCommonClaimToken(
  cwd: string | undefined,
  sessionIds: readonly (string | undefined)[],
  issueNumber: number,
  removeLegacyFlat = false,
  repoSlug?: string,
): void {
  const claimsDir = resolveGitCommonClaimsDir(cwd);
  if (!claimsDir) return;
  const issueFile = String(issueNumber);
  const repoSegment = repoSlugToDirSegment(repoSlug);
  for (const sessionId of sessionIds) {
    if (!sessionId || !isSafeClaimDirSegment(sessionId)) continue;
    if (repoSegment) {
      try {
        fs.rmSync(path.join(claimsDir, repoSegment, sessionId, issueFile), {
          force: true,
        });
      } catch {
        // Best-effort cleanup
      }
    }
    try {
      fs.rmSync(path.join(claimsDir, sessionId, issueFile), { force: true });
    } catch {
      // Best-effort cleanup
    }
  }
  if (removeLegacyFlat) {
    if (repoSegment) {
      try {
        fs.rmSync(path.join(claimsDir, repoSegment, issueFile), { force: true });
      } catch {
        // Best-effort cleanup
      }
    }
    try {
      fs.rmSync(path.join(claimsDir, issueFile), { force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

export function formatHoldDuration(
  sinceIso: string,
  nowMs = Date.now(),
  t: PluginTranslator = defaultTranslate,
): string {
  const parsed = Date.parse(sinceIso);
  if (!Number.isFinite(parsed)) return t("claims.hold.justNow");
  const diffMin = Math.max(0, Math.floor((nowMs - parsed) / 60_000));
  if (diffMin < 1) return t("claims.hold.justNow");
  if (diffMin < 60) return t("claims.hold.minutes", { minutes: diffMin });
  const hours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (hours < 24) {
    return remMin > 0
      ? t("claims.hold.hoursMinutes", { hours, minutes: remMin })
      : t("claims.hold.hours", { hours });
  }
  const days = Math.floor(hours / 24);
  return t("claims.hold.days", { days });
}

export class GithubClaimEngine {
  private readonly fetchFn: typeof fetch;
  private readonly getApiBaseUrl: () => string;
  private readonly buildHeaders: () => Record<string, string>;
  private readonly storage: ClaimStorageAdapter;
  private readonly getSession?: (sessionId: string) => SessionLineageNode | undefined;
  private readonly resolveLinkedPrState?: GithubClaimEngineOptions["resolveLinkedPrState"];
  private readonly cacheTtlMs: number;
  private readonly t: PluginTranslator;

  private readonly singleClaimCache = new Map<
    string,
    { readonly at: number; readonly claim: IssueClaimRecord | null }
  >();
  private readonly repoClaimsCache = new Map<
    string,
    { readonly at: number; readonly claims: ReadonlyMap<number, IssueClaimRecord> }
  >();
  private readonly repoTreeShaCache = new Map<
    string,
    { readonly at: number; readonly treeSha: string; readonly nodeId?: string }
  >();
  private readonly issueStateCache = new Map<
    string,
    { readonly at: number; readonly state: "open" | "closed"; readonly isPullRequest?: boolean }
  >();
  /** Git objects are immutable: a claim ref's message is fetched once per sha. */
  private readonly objectMessageCache = new Map<
    string,
    { readonly message: string; readonly kind: "commit" | "tag" }
  >();
  private readonly dependencyCache = new Map<
    string,
    { readonly at: number; readonly result: ResolveGithubDependenciesResult }
  >();
  private readonly dependencyInFlight = new Map<
    string,
    Promise<ResolveGithubDependenciesResult>
  >();
  private readonly storageLocks = new Map<string, Promise<unknown>>();

  constructor(options: GithubClaimEngineOptions) {
    this.fetchFn = (input, init) => {
      const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;
      return options.fetchImpl(input, { ...init, signal });
    };
    this.getApiBaseUrl = options.getApiBaseUrl;
    this.buildHeaders = options.buildHeaders;
    this.storage = options.storage;
    this.getSession = options.getSession;
    this.resolveLinkedPrState = options.resolveLinkedPrState;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.t = options.t ?? defaultTranslate;
  }

  private withStorageLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.storageLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.finally(() => {
      if (this.storageLocks.get(key) === cleanup) {
        this.storageLocks.delete(key);
      }
    });
    this.storageLocks.set(key, cleanup);
    return run;
  }

  resolveSessionOwnerId(sessionId?: string): string | undefined {
    return resolveRootSessionId(sessionId, this.getSession);
  }

  invalidateCache(repoSlug?: string, issueNumber?: number): void {
    if (!repoSlug) {
      this.singleClaimCache.clear();
      this.repoClaimsCache.clear();
      this.dependencyCache.clear();
      return;
    }
    const keySlug = repoSlug.toLowerCase();
    this.repoClaimsCache.delete(keySlug);
    if (issueNumber !== undefined) {
      for (const k of this.singleClaimCache.keys()) {
        if (k.startsWith(`${keySlug}#${issueNumber}:`)) {
          this.singleClaimCache.delete(k);
        }
      }
      for (const k of this.dependencyCache.keys()) {
        if (k.startsWith(`${keySlug}#${issueNumber}:`)) {
          this.dependencyCache.delete(k);
        }
      }
    } else {
      for (const k of this.singleClaimCache.keys()) {
        if (k.startsWith(`${keySlug}#`)) {
          this.singleClaimCache.delete(k);
        }
      }
      for (const k of this.dependencyCache.keys()) {
        if (k.startsWith(`${keySlug}#`)) {
          this.dependencyCache.delete(k);
        }
      }
    }
  }

  async upsertStoredClaimRecord(
    repoSlug: string,
    record: IssueClaimRecord,
  ): Promise<void> {
    const slugKey = repoSlug.toLowerCase();
    await this.withStorageLock(`local:${slugKey}`, async () => {
      const map = await this.loadLocalClaimsMap(repoSlug);
      map[String(record.issueNumber)] = record;
      await this.saveLocalClaimsMap(repoSlug, map);
    });
    this.invalidateCache(repoSlug, record.issueNumber);
  }

  async removeStoredClaimRecord(
    repoSlug: string,
    issueNumber: number,
  ): Promise<void> {
    const slugKey = repoSlug.toLowerCase();
    await this.withStorageLock(`local:${slugKey}`, async () => {
      const map = await this.loadLocalClaimsMap(repoSlug);
      delete map[String(issueNumber)];
      await this.saveLocalClaimsMap(repoSlug, map);
    });
    this.invalidateCache(repoSlug, issueNumber);
  }

  async setStoredClaimToken(
    repoSlug: string,
    issueNumber: number,
    entry: { readonly ownerToken: string; readonly sessionId: string },
    options?: { readonly cwd?: string; readonly previousSessionId?: string },
  ): Promise<void> {
    await this.saveStoredRemoteToken(repoSlug, issueNumber, entry);
    writeGitCommonClaimToken(
      options?.cwd,
      entry.sessionId,
      issueNumber,
      entry.ownerToken,
      repoSlug,
    );
    if (
      options?.previousSessionId &&
      options.previousSessionId !== entry.sessionId
    ) {
      removeGitCommonClaimToken(
        options.cwd,
        [options.previousSessionId],
        issueNumber,
        true,
        repoSlug,
      );
    }
    this.invalidateCache(repoSlug, issueNumber);
  }

  async clearStoredClaimToken(
    repoSlug: string,
    issueNumber: number,
    options?: {
      readonly cwd?: string;
      readonly sessionIds?: readonly (string | undefined)[];
    },
  ): Promise<void> {
    await this.saveStoredRemoteToken(repoSlug, issueNumber, null);
    removeGitCommonClaimToken(
      options?.cwd,
      options?.sessionIds ?? [],
      issueNumber,
      true,
      repoSlug,
    );
    this.invalidateCache(repoSlug, issueNumber);
  }

  private async loadLocalClaimsMap(
    repoSlug: string,
  ): Promise<Record<string, IssueClaimRecord>> {
    const key = `${LOCAL_CLAIMS_STORAGE_PREFIX}${repoSlug.toLowerCase()}`;
    const raw = await this.storage.get<Record<string, IssueClaimRecord>>(key);
    return raw && typeof raw === "object" ? { ...raw } : {};
  }

  private async saveLocalClaimsMap(
    repoSlug: string,
    map: Record<string, IssueClaimRecord>,
  ): Promise<void> {
    const key = `${LOCAL_CLAIMS_STORAGE_PREFIX}${repoSlug.toLowerCase()}`;
    await this.storage.set(key, map);
  }

  private async loadStoredRemoteTokens(
    repoSlug: string,
  ): Promise<Record<string, { readonly ownerToken: string; readonly sessionId: string }>> {
    const key = `${REMOTE_TOKENS_STORAGE_PREFIX}${repoSlug.toLowerCase()}`;
    const raw = await this.storage.get<
      Record<string, { readonly ownerToken: string; readonly sessionId: string }>
    >(key);
    return raw && typeof raw === "object" ? { ...raw } : {};
  }

  private async saveStoredRemoteToken(
    repoSlug: string,
    issueNumber: number,
    entry: { readonly ownerToken: string; readonly sessionId: string } | null,
  ): Promise<void> {
    const slugKey = repoSlug.toLowerCase();
    await this.withStorageLock(`tokens:${slugKey}`, async () => {
      const map = await this.loadStoredRemoteTokens(repoSlug);
      const k = String(issueNumber);
      if (entry === null) {
        delete map[k];
      } else {
        map[k] = entry;
      }
      const storageKey = `${REMOTE_TOKENS_STORAGE_PREFIX}${slugKey}`;
      await this.storage.set(storageKey, map);
    });
  }

  async getStoredToken(
    repoSlug: string,
    issueNumber: number,
    options?: { readonly cwd?: string; readonly sessionId?: string },
  ): Promise<{ readonly ownerToken: string; readonly sessionId: string } | undefined> {
    const map = await this.loadStoredRemoteTokens(repoSlug);
    const stored = map[String(issueNumber)];
    if (stored) return stored;
    const bridgedToken = readGitCommonClaimToken(
      options?.cwd,
      options?.sessionId,
      issueNumber,
      repoSlug,
    );
    if (bridgedToken) {
      return {
        ownerToken: bridgedToken,
        sessionId: options?.sessionId ?? "external",
      };
    }
    return undefined;
  }

  private async fetchRemoteObjectMessage(
    repo: ParsedRepo,
    objectType: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly message?: string; readonly kind?: "commit" | "tag" }> {
    if (signal?.aborted) return { ok: false };
    const kind =
      objectType === "commit"
        ? "commits"
        : objectType === "tag"
          ? "tags"
          : undefined;
    if (!kind) return { ok: false };
    const cacheKey = `${repo.slug.toLowerCase()}:${kind}:${sha}`;
    const cached = this.objectMessageCache.get(cacheKey);
    if (cached) return { ok: true, ...cached };
    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const url = `${apiBase}/repos/${repo.owner}/${repo.repo}/git/${kind}/${sha}`;
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: this.buildHeaders(),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) return { ok: false };
      const data = (await res.json()) as { readonly message?: string };
      const entry = {
        message: typeof data.message === "string" ? data.message : "",
        kind: objectType === "commit" ? ("commit" as const) : ("tag" as const),
      };
      if (this.objectMessageCache.size >= OBJECT_MESSAGE_CACHE_MAX) {
        const oldest = this.objectMessageCache.keys().next().value;
        if (oldest !== undefined) this.objectMessageCache.delete(oldest);
      }
      this.objectMessageCache.set(cacheKey, entry);
      return { ok: true, ...entry };
    } catch {
      return { ok: false };
    }
  }

  async getClaim(
    repo: ParsedRepo,
    issueNumber: number,
    policy: GithubIssueWorkflowPolicy,
    options?: { readonly fresh?: boolean },
  ): Promise<{
    readonly ok: boolean;
    readonly claim: IssueClaimRecord | null;
    readonly error?: string;
  }> {
    if (policy.claimMode === "off") {
      return { ok: true, claim: null };
    }

    if (policy.claimMode === "local") {
      const map = await this.loadLocalClaimsMap(repo.slug);
      return { ok: true, claim: map[String(issueNumber)] ?? null };
    }

    const cacheKey = `${repo.slug.toLowerCase()}#${issueNumber}:${policy.claimRefPrefix}`;
    const now = Date.now();
    if (!options?.fresh) {
      const cached = this.singleClaimCache.get(cacheKey);
      if (cached && now - cached.at < this.cacheTtlMs) {
        return { ok: true, claim: cached.claim };
      }
      const repoCached = this.repoClaimsCache.get(repo.slug.toLowerCase());
      if (repoCached && now - repoCached.at < this.cacheTtlMs) {
        return { ok: true, claim: repoCached.claims.get(issueNumber) ?? null };
      }
    }

    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const refShort = `${policy.claimRefPrefix}${issueNumber}`;
    const url = `${apiBase}/repos/${repo.owner}/${repo.repo}/git/ref/${refShort}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers: this.buildHeaders(),
      });
    } catch (err) {
      return {
        ok: false,
        claim: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (res.status === 404) {
      this.singleClaimCache.set(cacheKey, { at: now, claim: null });
      return { ok: true, claim: null };
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).trim().slice(0, 180);
      return {
        ok: false,
        claim: null,
        error: `HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      };
    }

    const refBody = (await res.json()) as {
      readonly object?: { readonly type?: string; readonly sha?: string };
    };
    const objType = refBody.object?.type ?? "";
    const objSha = refBody.object?.sha ?? "";
    if (!objType || !objSha) {
      return { ok: false, claim: null, error: this.t("claims.remoteMissingObject") };
    }

    const obj = await this.fetchRemoteObjectMessage(repo, objType, objSha);
    if (!obj.ok || obj.message === undefined) {
      return { ok: false, claim: null, error: this.t("claims.remoteReadObjectFailed") };
    }

    const parsed = parseClaimMessage(obj.message, {
      issueNumber,
      repoSlug: repo.slug,
      commitSha: objSha,
      objectType: obj.kind,
    });
    this.singleClaimCache.set(cacheKey, { at: now, claim: parsed });
    return { ok: true, claim: parsed };
  }

  /**
   * Fetch the current state ("open" | "closed") of a GitHub issue, with short-lived caching.
   * Used by the claim guard to avoid blocking on incidental references to already-closed issues.
   */
  async getIssueState(
    repo: ParsedRepo,
    issueNumber: number,
  ): Promise<{
    readonly ok: boolean;
    readonly state?: "open" | "closed";
    readonly isPullRequest?: boolean;
    readonly error?: string;
  }> {
    const cacheKey = `${repo.slug.toLowerCase()}#${issueNumber}`;
    const now = Date.now();
    const cached = this.issueStateCache.get(cacheKey);
    if (cached && now - cached.at < this.cacheTtlMs) {
      return {
        ok: true,
        state: cached.state,
        ...(cached.isPullRequest ? { isPullRequest: true } : {}),
      };
    }

    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const url = `${apiBase}/repos/${repo.owner}/${repo.repo}/issues/${issueNumber}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers: this.buildHeaders(),
      });
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).trim().slice(0, 180);
      return {
        ok: false,
        error: `HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      };
    }

    try {
      const data = (await res.json()) as {
        state?: unknown;
        pull_request?: unknown;
      };
      if (data?.state === "open" || data?.state === "closed") {
        const isPullRequest = Boolean(data.pull_request);
        this.issueStateCache.set(cacheKey, {
          at: now,
          state: data.state,
          ...(isPullRequest ? { isPullRequest: true } : {}),
        });
        return {
          ok: true,
          state: data.state,
          ...(isPullRequest ? { isPullRequest: true } : {}),
        };
      }
      return { ok: false, error: "unexpected issue state" };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listClaims(
    repo: ParsedRepo,
    policy: GithubIssueWorkflowPolicy,
    options?: { readonly fresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<{
    readonly ok: boolean;
    readonly claims: ReadonlyMap<number, IssueClaimRecord>;
    readonly error?: string;
  }> {
    if (policy.claimMode === "off") {
      return { ok: true, claims: new Map() };
    }

    if (policy.claimMode === "local") {
      const map = await this.loadLocalClaimsMap(repo.slug);
      const out = new Map<number, IssueClaimRecord>();
      for (const record of Object.values(map)) {
        if (record && typeof record.issueNumber === "number") {
          out.set(record.issueNumber, record);
        }
      }
      return { ok: true, claims: out };
    }

    const slugKey = repo.slug.toLowerCase();
    const now = Date.now();
    if (!options?.fresh) {
      const cached = this.repoClaimsCache.get(slugKey);
      if (cached && now - cached.at < this.cacheTtlMs) {
        return { ok: true, claims: cached.claims };
      }
    }

    if (options?.signal?.aborted) {
      return { ok: false, claims: new Map(), error: "Aborted" };
    }

    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const url = `${apiBase}/repos/${repo.owner}/${repo.repo}/git/matching-refs/${policy.claimRefPrefix}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers: this.buildHeaders(),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        claims: new Map(),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (res.status === 404) {
      const empty = new Map<number, IssueClaimRecord>();
      this.repoClaimsCache.set(slugKey, { at: now, claims: empty });
      return { ok: true, claims: empty };
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).trim().slice(0, 180);
      return {
        ok: false,
        claims: new Map(),
        error: `HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      };
    }

    const items = (await res.json()) as ReadonlyArray<{
      readonly ref?: string;
      readonly object?: { readonly type?: string; readonly sha?: string };
    }>;

    const fullPrefix = `refs/${policy.claimRefPrefix}`;
    const hydrated = await mapWithConcurrency(
      Array.isArray(items) ? items : [],
      GITHUB_API_CONCURRENCY,
      async (item) => {
        if (options?.signal?.aborted) return null;
        const ref = item.ref ?? "";
        if (!ref.startsWith(fullPrefix)) return null;
        const suffix = ref.slice(fullPrefix.length);
        if (!/^\d+$/.test(suffix)) return null;
        const issueNumber = Number(suffix);
        const objType = item.object?.type ?? "";
        const objSha = item.object?.sha ?? "";
        if (!objType || !objSha) return null;
        const obj = await this.fetchRemoteObjectMessage(repo, objType, objSha, options?.signal);
        if (!obj.ok || obj.message === undefined) return null;
        return parseClaimMessage(obj.message, {
          issueNumber,
          repoSlug: repo.slug,
          commitSha: objSha,
          objectType: obj.kind,
        });
      },
    );

    const out = new Map<number, IssueClaimRecord>();
    for (const rec of hydrated) {
      if (!rec) continue;
      out.set(rec.issueNumber, rec);
      const singleKey = `${slugKey}#${rec.issueNumber}:${policy.claimRefPrefix}`;
      this.singleClaimCache.set(singleKey, { at: now, claim: rec });
    }
    this.repoClaimsCache.set(slugKey, { at: now, claims: out });
    return { ok: true, claims: out };
  }

  async resolveDependencies(
    repo: ParsedRepo,
    issueNumber: number,
    options?: {
      readonly body?: string;
      readonly cachedIssues?: readonly GithubDependencyCachedIssue[];
      readonly fresh?: boolean;
      readonly signal?: AbortSignal;
      readonly resolveLinkedPrState?: (
        issueNumber: number,
        cached: GithubDependencyCachedIssue | undefined,
      ) => Promise<"open" | "draft" | "merged" | "closed" | undefined>;
    },
  ): Promise<ResolveGithubDependenciesResult> {
    const effectiveResolveLinkedPrState =
      options?.resolveLinkedPrState ??
      (this.resolveLinkedPrState
        ? (depNum: number, cached: GithubDependencyCachedIssue | undefined) =>
            this.resolveLinkedPrState!(repo, depNum, cached)
        : undefined);
    const run = () =>
      resolveGithubDependencies({
        repo,
        issueNumber,
        ...(options?.body !== undefined ? { body: options.body } : {}),
        ...(options?.cachedIssues ? { cachedIssues: options.cachedIssues } : {}),
        getApiBaseUrl: this.getApiBaseUrl,
        buildHeaders: this.buildHeaders,
        fetchImpl: this.fetchFn,
        ...(effectiveResolveLinkedPrState
          ? { resolveLinkedPrState: effectiveResolveLinkedPrState }
          : {}),
        ...(options?.fresh !== undefined ? { fresh: options.fresh } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });

    if (options?.fresh) {
      return run();
    }

    const bodyKey = options?.body ?? "";
    const cacheKey = `${repo.slug.toLowerCase()}#${issueNumber}:${bodyKey}`;
    const cached = this.dependencyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < DEFAULT_DEPENDENCY_CACHE_TTL_MS) {
      return cached.result;
    }
    const existing = this.dependencyInFlight.get(cacheKey);
    if (existing) {
      return existing;
    }
    const promise = run()
      .then((result) => {
        if (result.ok) {
          this.dependencyCache.set(cacheKey, { at: Date.now(), result });
        }
        return result;
      })
      .finally(() => {
        if (this.dependencyInFlight.get(cacheKey) === promise) {
          this.dependencyInFlight.delete(cacheKey);
        }
      });
    this.dependencyInFlight.set(cacheKey, promise);
    return promise;
  }

  async fetchOpenBlockers(
    repo: ParsedRepo,
    issueNumber: number,
    options?: {
      readonly body?: string;
    },
  ): Promise<readonly BlockedIssueRef[]> {
    // Gate decisions must always query live dependency state and never rely on cachedIssues or dependencyCache.
    const resolved = await this.resolveDependencies(repo, issueNumber, {
      ...(options?.body !== undefined ? { body: options.body } : {}),
      fresh: true,
    });
    const blockers: BlockedIssueRef[] = [];
    for (const dep of resolved.dependencies) {
      // Closed dependencies (including not_planned/duplicate) never block claims or manual starts.
      if (dep.state === "open") {
        blockers.push({ number: dep.number, title: dep.title ?? "" });
      }
    }
    return blockers;
  }

  /**
   * Native sub-issue progress; `null` when the query fails (same fail-open
   * handling as {@link fetchOpenBlockers}).
   */
  async fetchSubIssuesSummary(
    repo: ParsedRepo,
    issueNumber: number,
  ): Promise<SubIssuesSummary | null> {
    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const query = `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          subIssuesSummary {
            total
            completed
          }
        }
      }
    }`;
    try {
      const res = await this.fetchFn(`${apiBase}/graphql`, {
        method: "POST",
        headers: {
          ...this.buildHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query,
          variables: { owner: repo.owner, repo: repo.repo, number: issueNumber },
        }),
      });
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        readonly data?: {
          readonly repository?: {
            readonly issue?: {
              readonly subIssuesSummary?: {
                readonly total?: number;
                readonly completed?: number;
              } | null;
            } | null;
          } | null;
        };
      };
      const summary = payload.data?.repository?.issue?.subIssuesSummary;
      if (
        !summary ||
        typeof summary.total !== "number" ||
        typeof summary.completed !== "number"
      ) {
        return null;
      }
      return { total: summary.total, completed: summary.completed };
    } catch {
      return null;
    }
  }

  /** One aliased query for many issues; an empty map when it fails (fail-open). */
  private async fetchSubIssuesSummaries(
    repo: ParsedRepo,
    issueNumbers: readonly number[],
  ): Promise<Map<number, SubIssuesSummary>> {
    const out = new Map<number, SubIssuesSummary>();
    const fields = issueNumbers
      .map((n) => `i${n}: issue(number: ${n}) { subIssuesSummary { total completed } }`)
      .join("\n");
    const query = `query($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        ${fields}
      }
    }`;
    try {
      const res = await this.fetchFn(`${normalizeBaseUrl(this.getApiBaseUrl())}/graphql`, {
        method: "POST",
        headers: { ...this.buildHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables: { owner: repo.owner, repo: repo.repo } }),
      });
      if (!res.ok) return out;
      const payload = (await res.json()) as {
        readonly data?: {
          readonly repository?: Readonly<
            Record<
              string,
              {
                readonly subIssuesSummary?: {
                  readonly total?: number;
                  readonly completed?: number;
                } | null;
              } | null
            >
          > | null;
        } | null;
      };
      for (const n of issueNumbers) {
        const summary = payload.data?.repository?.[`i${n}`]?.subIssuesSummary;
        if (typeof summary?.total === "number" && typeof summary.completed === "number") {
          out.set(n, { total: summary.total, completed: summary.completed });
        }
      }
    } catch {
      // Same fail-open handling as fetchSubIssuesSummary.
    }
    return out;
  }

  /** Issue numbers among `issueNumbers` that still have open native sub-issues. */
  async findParentIssues(
    repo: ParsedRepo,
    issueNumbers: readonly number[],
  ): Promise<Map<number, SubIssuesSummary>> {
    const batches: number[][] = [];
    for (let i = 0; i < issueNumbers.length; i += SUB_ISSUES_BATCH_SIZE) {
      batches.push(issueNumbers.slice(i, i + SUB_ISSUES_BATCH_SIZE));
    }
    const results = await mapWithConcurrency(batches, GITHUB_API_CONCURRENCY, (batch) =>
      this.fetchSubIssuesSummaries(repo, batch),
    );
    const out = new Map<number, SubIssuesSummary>();
    for (const summaries of results) {
      for (const [n, summary] of summaries) {
        if (openSubIssueCount(summary) > 0) out.set(n, summary);
      }
    }
    return out;
  }

  async checkPathOverlap(options: {
    readonly repo?: ParsedRepo | null;
    readonly prefixes: readonly string[];
    readonly cwd?: string;
    readonly excludeWorktree?: string;
    readonly baseBranch?: string;
  }): Promise<PathOverlapReport> {
    const prefixes = parsePathsInput(options.prefixes);
    if (prefixes.length === 0) {
      return { checkedPrefixes: [], hasOverlap: false, conflicts: [] };
    }

    const conflicts: PathOverlapConflict[] = [];

    // 1. Check remote open Pull Requests when repo is available
    if (options.repo) {
      // One GraphQL round-trip instead of 1 + N REST calls (list + files per PR).
      const query = `query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
          pullRequests(states: OPEN, first: 40) {
            nodes { number title headRefName files(first: 100) { nodes { path } } }
          }
        }
      }`;
      try {
        const res = await this.fetchFn(`${normalizeBaseUrl(this.getApiBaseUrl())}/graphql`, {
          method: "POST",
          headers: { ...this.buildHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            query,
            variables: { owner: options.repo.owner, repo: options.repo.repo },
          }),
        });
        if (res.ok) {
          const payload = (await res.json()) as {
            readonly data?: {
              readonly repository?: {
                readonly pullRequests?: {
                  readonly nodes?: ReadonlyArray<{
                    readonly number?: number;
                    readonly title?: string;
                    readonly headRefName?: string;
                    readonly files?: {
                      readonly nodes?: ReadonlyArray<{ readonly path?: string } | null>;
                    } | null;
                  } | null>;
                };
              };
            };
          };
          for (const pr of payload.data?.repository?.pullRequests?.nodes ?? []) {
            if (!pr || typeof pr.number !== "number") continue;
            const matched = (pr.files?.nodes ?? [])
              .map((f) => f?.path ?? "")
              .filter((f) => f && matchesAnyPrefix(f, prefixes));
            if (matched.length === 0) continue;
            const headRef = pr.headRefName ? ` [${pr.headRefName}]` : "";
            conflicts.push({
              source: "pr",
              label: `PR #${pr.number}${headRef}${pr.title ? ` ${pr.title}` : ""}`,
              files: [...new Set(matched)].sort(),
            });
          }
        }
      } catch {
        // Best-effort remote PR scan; continue to local worktree scan.
      }
    }

    // 2. Check local git worktrees (unmerged commits + uncommitted edits)
    if (options.cwd && fs.existsSync(options.cwd)) {
      const excluded = options.excludeWorktree
        ? safeRealpath(options.excludeWorktree)
        : undefined;
      const wtRaw = await tryExecGitAsync(
        ["worktree", "list", "--porcelain"],
        options.cwd,
      );
      if (wtRaw) {
        const worktrees: string[] = [];
        for (const line of wtRaw.split(/\r?\n/)) {
          if (line.startsWith("worktree ")) {
            worktrees.push(line.slice("worktree ".length).trim());
          }
        }
        const detectedBase =
          options.baseBranch?.trim() ||
          (await this.detectLocalBaseRef(options.cwd, worktrees[0]));
        for (const wt of worktrees) {
          if (!wt || !fs.existsSync(wt)) continue;
          const realWt = safeRealpath(wt);
          if (excluded && realWt === excluded) continue;

          const branch = (
            (await tryExecGitAsync(["branch", "--show-current"], realWt)) ?? ""
          ).trim();
          if (
            branch === "main" ||
            branch === "master" ||
            branch === "dev" ||
            (options.baseBranch && branch === options.baseBranch.trim())
          ) {
            continue;
          }

          const candidateFiles = new Set<string>();
          if (detectedBase && !detectedBase.startsWith("-")) {
            const aheadRaw = (
              (await tryExecGitAsync(
                ["rev-list", "--count", `${detectedBase}..HEAD`],
                realWt,
              )) ?? ""
            ).trim();
            const aheadCount = Number.parseInt(aheadRaw, 10);
            if (Number.isFinite(aheadCount) && aheadCount > 0) {
              const branchChanged = (
                (await tryExecGitAsync(
                  ["diff", "--name-only", `${detectedBase}...HEAD`, "--"],
                  realWt,
                )) ?? ""
              )
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean);
              const stillDiffFromBase = new Set(
                ((await tryExecGitAsync(
                  ["diff", "--name-only", detectedBase, "--"],
                  realWt,
                )) ?? "")
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(Boolean),
              );
              for (const f of branchChanged) {
                if (stillDiffFromBase.has(f)) candidateFiles.add(f);
              }
            }
          }

          const statusLines = (
            (await tryExecGitAsync(["status", "--porcelain"], realWt)) ?? ""
          ).split(/\r?\n/);
          for (const line of statusLines) {
            if (line.length < 4) continue;
            const rawFile = line.slice(3).trim();
            const arrowIdx = rawFile.indexOf(" -> ");
            const targetFile =
              arrowIdx >= 0 ? rawFile.slice(arrowIdx + 4).trim() : rawFile;
            if (targetFile) candidateFiles.add(targetFile);
          }

          const matched = [...candidateFiles]
            .filter((f) => matchesAnyPrefix(f, prefixes))
            .sort();
          if (matched.length > 0) {
            conflicts.push({
              source: "worktree",
              label: `Worktree ${realWt}${branch ? ` [${branch}]` : ""}`,
              files: matched,
            });
          }
        }
      }
    }

    return {
      checkedPrefixes: prefixes,
      hasOverlap: conflicts.length > 0,
      conflicts,
    };
  }

  private async resolveTrackingRefForBaseBranch(
    dir: string,
  ): Promise<string | null> {
    const currentBranch = (
      (await tryExecGitAsync(["branch", "--show-current"], dir)) ?? ""
    ).trim();
    if (
      currentBranch !== "main" &&
      currentBranch !== "dev" &&
      currentBranch !== "master"
    ) {
      return null;
    }

    const upstream = (
      (await tryExecGitAsync(
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        dir,
      )) ?? ""
    ).trim();
    if (upstream && !upstream.startsWith("-")) {
      return upstream;
    }
    const originBranch = `origin/${currentBranch}`;
    const rev = await tryExecGitAsync(["rev-parse", "--verify", originBranch], dir);
    if (rev?.trim()) return originBranch;
    return null;
  }

  private async detectLocalBaseRef(
    cwd: string,
    primaryWorktree?: string,
  ): Promise<string | null> {
    const cwdRef = await this.resolveTrackingRefForBaseBranch(cwd);
    if (cwdRef) return cwdRef;

    if (primaryWorktree && fs.existsSync(primaryWorktree)) {
      const primaryRef = await this.resolveTrackingRefForBaseBranch(primaryWorktree);
      if (primaryRef) return primaryRef;
    }

    for (const candidate of [
      "origin/HEAD",
      "origin/main",
      "origin/dev",
      "origin/master",
      "main",
      "dev",
      "master",
    ]) {
      const rev = await tryExecGitAsync(["rev-parse", "--verify", candidate], cwd);
      if (rev?.trim()) return candidate;
    }
    return null;
  }

  private async resolveRemoteBaseMetadata(
    repo: ParsedRepo,
    preferredBranch?: string,
  ): Promise<{ readonly treeSha: string; readonly repoNodeId?: string }> {
    const slugKey = repo.slug.toLowerCase();
    const now = Date.now();
    const cached = this.repoTreeShaCache.get(slugKey);
    if (cached && now - cached.at < 60_000) {
      return { treeSha: cached.treeSha, repoNodeId: cached.nodeId };
    }

    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const headers = this.buildHeaders();

    let defaultBranch = preferredBranch?.trim() || "";
    let repoNodeId: string | undefined;

    const repoRes = await this.fetchFn(
      `${apiBase}/repos/${repo.owner}/${repo.repo}`,
      { method: "GET", headers },
    );
    if (repoRes.ok) {
      const repoJson = (await repoRes.json()) as {
        readonly default_branch?: string;
        readonly node_id?: string;
      };
      if (!defaultBranch && repoJson.default_branch) {
        defaultBranch = repoJson.default_branch;
      }
      if (repoJson.node_id) {
        repoNodeId = repoJson.node_id;
      }
    }
    if (!defaultBranch) defaultBranch = "main";

    const commitRes = await this.fetchFn(
      `${apiBase}/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(defaultBranch)}`,
      { method: "GET", headers },
    );
    if (!commitRes.ok) {
      const detail = (await commitRes.text().catch(() => "")).trim().slice(0, 180);
      throw new Error(
        this.t("claims.baseTreeFailed", {
          branch: defaultBranch,
          status: commitRes.status,
          detail: detail ? `: ${detail}` : "",
        }),
      );
    }
    const commitJson = (await commitRes.json()) as {
      readonly commit?: { readonly tree?: { readonly sha?: string } };
      readonly tree?: { readonly sha?: string };
    };
    const treeSha = commitJson.commit?.tree?.sha ?? commitJson.tree?.sha;
    if (!treeSha) {
      throw new Error(this.t("claims.baseMissingTreeSha"));
    }

    this.repoTreeShaCache.set(slugKey, {
      at: now,
      treeSha,
      ...(repoNodeId ? { nodeId: repoNodeId } : {}),
    });
    return { treeSha, ...(repoNodeId ? { repoNodeId } : {}) };
  }

  private async resolveRepoNodeId(repo: ParsedRepo): Promise<string | undefined> {
    const slugKey = repo.slug.toLowerCase();
    const now = Date.now();
    const cached = this.repoTreeShaCache.get(slugKey);
    if (cached?.nodeId && now - cached.at < 60_000) {
      return cached.nodeId;
    }
    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const headers = this.buildHeaders();
    try {
      const repoRes = await this.fetchFn(
        `${apiBase}/repos/${repo.owner}/${repo.repo}`,
        { method: "GET", headers },
      );
      if (!repoRes.ok) return undefined;
      const repoJson = (await repoRes.json()) as { readonly node_id?: string };
      const nodeId = typeof repoJson.node_id === "string" ? repoJson.node_id.trim() : "";
      if (!nodeId) return undefined;
      if (cached) {
        this.repoTreeShaCache.set(slugKey, { ...cached, nodeId });
      }
      return nodeId;
    } catch {
      return undefined;
    }
  }

  private async createRemoteClaimCommit(options: {
    readonly repo: ParsedRepo;
    readonly treeSha: string;
    readonly message: string;
    readonly parentSha?: string;
  }): Promise<string> {
    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const res = await this.fetchFn(
      `${apiBase}/repos/${options.repo.owner}/${options.repo.repo}/git/commits`,
      {
        method: "POST",
        headers: {
          ...this.buildHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: options.message,
          tree: options.treeSha,
          parents: options.parentSha ? [options.parentSha] : [],
          author: {
            name: "mira-issue-claim",
            email: "claim@mira.local",
            date: new Date().toISOString(),
          },
        }),
      },
    );
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).trim().slice(0, 180);
      throw new Error(
        this.t("claims.createCommitFailed", {
          status: res.status,
          detail: detail ? `: ${detail}` : "",
        }),
      );
    }
    const body = (await res.json()) as { readonly sha?: string };
    if (!body.sha) {
      throw new Error(this.t("claims.createCommitNoSha"));
    }
    return body.sha;
  }

  private isClaimOwnedByDisposedLocalSession(claim: IssueClaimRecord): boolean {
    if (!this.getSession) return false;
    const snap = this.getSession(claim.sessionId);
    return snap?.status === "disposed";
  }

  async acquireClaim(input: AcquireClaimInput): Promise<ClaimOperationResult> {
    const { policy, repo, issueNumber } = input;
    if (policy.claimMode === "off") {
      return {
        ok: false,
        code: "CLAIMS_DISABLED",
        message: this.t("claims.disabled"),
      };
    }

    const rootSessionId =
      this.resolveSessionOwnerId(input.sessionId) ?? input.sessionId.trim();
    if (!rootSessionId) {
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: this.t("claims.missingSessionId"),
      };
    }

    // Check existing claim first: idempotent if already owned by the same root session!
    const existingLookup = await this.getClaim(repo, issueNumber, policy, {
      fresh: true,
    });
    if (!existingLookup.ok) {
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: this.t("claims.queryFailed", {
          number: issueNumber,
          error: existingLookup.error ?? this.t("common.unknownError"),
        }),
      };
    }
    const kind: ClaimKind = input.kind === "triage" ? "triage" : "work";
    const isTriage = kind === "triage";
    if (existingLookup.claim) {
      const existing = existingLookup.claim;
      if (existing.sessionId === rootSessionId) {
        // Same session requests work while holding the triage lock: CAS to work in place without releasing
        const upgradeToWork = !isTriage && claimKindOf(existing) === "triage";
        // Update worktree/branch metadata if changed, otherwise idempotent success
        const nextWt = input.worktree?.trim() || existing.worktree;
        const nextBr = input.branch?.trim() || existing.branch;
        if (
          upgradeToWork ||
          nextWt !== existing.worktree ||
          nextBr !== existing.branch
        ) {
          return this.handoverClaim({
            repo,
            issueNumber,
            sessionId: rootSessionId,
            policy,
            fromToken: existing.ownerToken,
            ...(nextWt ? { worktree: nextWt } : {}),
            ...(nextBr ? { branch: nextBr } : {}),
            ...(input.paths ? { paths: input.paths } : {}),
            holderPrefix: input.holderPrefix,
            force: true,
            ...(upgradeToWork ? { kind: "work" as const } : {}),
          });
        }
        return {
          ok: true,
          claim: existing,
          message: this.t("claims.alreadyOwned", { number: issueNumber }),
        };
      }

      // A triage lock can only take over an expired triage lock; an expired work lock reports LEASE_EXPIRED, anything else counts as already claimed
      if (isTriage) {
        const existingExpired = isClaimLeaseExpired(existing);
        const takeable = claimKindOf(existing) === "triage" && existingExpired;
        if (!takeable) {
          if (existingExpired) {
            return {
              ok: false,
              code: "LEASE_EXPIRED",
              conflictHolder: existing,
              message: this.t("claims.triageExpired", {
                number: issueNumber,
                holder: existing.holderLabel,
                sessionId: existing.sessionId,
                expiresAt: existing.expiresAt ?? "",
              }),
            };
          }
          return {
            ok: false,
            code: "ALREADY_CLAIMED",
            conflictHolder: existing,
            message: this.t("claims.triageAlreadyHeld", {
              number: issueNumber,
              holder: existing.holderLabel,
              sessionId: existing.sessionId,
              kind: this.t(
                claimKindOf(existing) === "triage"
                  ? "claims.kind.triage"
                  : "claims.kind.work",
              ),
            }),
          };
        }
        return this.handoverClaim({
          repo,
          issueNumber,
          sessionId: rootSessionId,
          policy,
          fromToken: existing.ownerToken,
          holderPrefix: input.holderPrefix,
          force: true,
          kind: "triage",
          takeoverFrom: existing,
        });
      }

      // Auto-handover if forced or if the previous holder is a disposed session on this machine with stored token
      const storedToken = await this.getStoredToken(repo.slug, issueNumber);
      const leaseExpired = isClaimLeaseExpired(existing);
      const canSeamlessReclaim =
        input.force === true ||
        (leaseExpired && input.takeover === true) ||
        (this.isClaimOwnedByDisposedLocalSession(existing) &&
          (policy.claimMode === "local" ||
            storedToken?.ownerToken === existing.ownerToken));
      if (!canSeamlessReclaim) {
        if (leaseExpired) {
          return {
            ok: false,
            code: "LEASE_EXPIRED",
            conflictHolder: existing,
            message: this.t("claims.leaseExpired", {
              number: issueNumber,
              holder: existing.holderLabel,
              sessionId: existing.sessionId,
              expiresAt: existing.expiresAt ?? "",
            }),
          };
        }
        return {
          ok: false,
          code: "ALREADY_CLAIMED",
          conflictHolder: existing,
          message: this.t("claims.alreadyHeld", {
            number: issueNumber,
            holder: existing.holderLabel,
            sessionId: existing.sessionId,
            kind: this.t(
              claimKindOf(existing) === "triage"
                ? "claims.kind.triage"
                : "claims.kind.work",
            ),
            duration: formatHoldDuration(existing.since, Date.now(), this.t),
            expiry: existing.expiresAt
              ? this.t("claims.leaseUntil", { expiresAt: existing.expiresAt })
              : "",
          }),
        };
      }
    }

    // The triage lock skips the following preflight checks (labels, dependencies, tracker, path overlap, in-flight limit)
    const skipPreflight = input.force === true || isTriage;

    // Pre-flight 1: Blocking labels check
    if (!skipPreflight && !input.ignoreLabels && input.issueLabels) {
      const hitLabel = findMatchingBlockingLabel(
        input.issueLabels,
        policy.blockingLabels,
      );
      if (hitLabel) {
        return {
          ok: false,
          code: "BLOCKING_LABEL",
          message: this.t("claims.blockingLabel", {
            number: issueNumber,
            label: hitLabel,
          }),
        };
      }
    }

    // Pre-flight 2: Native blockedBy check (when enabled & remote/token available)
    if (
      !skipPreflight &&
      !input.ignoreBlocked &&
      policy.checkBlockedDependencies &&
      policy.claimMode === "remote"
    ) {
      const blockers = await this.fetchOpenBlockers(repo, issueNumber);
      if (blockers.length > 0) {
        const summary = blockers
          .map((b) => `#${b.number}${b.title ? ` ${b.title}` : ""}`)
          .join(this.t("common.listSeparator"));
        return {
          ok: false,
          code: "BLOCKED_DEPENDENCY",
          blockers,
          message: this.t("claims.blockedDependency", {
            number: issueNumber,
            summary,
          }),
        };
      }
    }

    // Pre-flight 2b: Native sub-issues — a parent with open sub-issues is a tracker, not work
    if (
      !skipPreflight &&
      !input.ignoreParent &&
      policy.skipParentIssues &&
      policy.claimMode === "remote"
    ) {
      const subIssues = await this.fetchSubIssuesSummary(repo, issueNumber);
      if (subIssues && openSubIssueCount(subIssues) > 0) {
        return {
          ok: false,
          code: "PARENT_ISSUE",
          subIssues,
          message: this.t("claims.parentIssue", {
            reason: formatParentIssueReason(issueNumber, subIssues, this.t),
          }),
        };
      }
    }

    // Pre-flight 3: Path overlap check (when paths are provided)
    const normalizedPaths = isTriage ? [] : parsePathsInput(input.paths);
    if (normalizedPaths.length > 0 && !skipPreflight && !input.allowOverlap) {
      const overlap = await this.checkPathOverlap({
        repo,
        prefixes: normalizedPaths,
        cwd: input.cwd ?? input.worktree,
        excludeWorktree: input.worktree,
        baseBranch: policy.overlapBaseBranch || undefined,
      });
      if (overlap.hasOverlap) {
        const sources = overlap.conflicts
          .map((c) => c.label)
          .join(this.t("common.semicolon"));
        return {
          ok: false,
          code: "PATH_OVERLAP",
          overlap,
          message: this.t("claims.pathOverlap", {
            number: issueNumber,
            sources,
          }),
        };
      }
    }

    // Pre-flight 4: Per-session active claim limit
    const effectiveCap = input.maxBatchOverride ?? policy.maxActiveClaimsPerSession;
    if (!skipPreflight && effectiveCap > 0) {
      const listed = await this.listClaims(repo, policy, { fresh: true });
      if (listed.ok) {
        // Triage locks do not count toward the in-flight limit
        const heldBySession = [...listed.claims.values()].filter(
          (c) =>
            c.sessionId === rootSessionId &&
            c.issueNumber !== issueNumber &&
            claimKindOf(c) === "work",
        );
        if (heldBySession.length >= effectiveCap) {
          const heldList = heldBySession
            .map((c) => `#${c.issueNumber}`)
            .join(this.t("common.listSeparator"));
          return {
            ok: false,
            code: "SESSION_LIMIT_REACHED",
            message: this.t("claims.sessionLimit", {
              count: heldBySession.length,
              cap: effectiveCap,
              heldList,
            }),
          };
        }
      }
    }

    // If seamless reclaim of an existing claim is needed, delegate to handoverClaim
    if (existingLookup.claim) {
      const previous = existingLookup.claim;
      return this.handoverClaim({
        repo,
        issueNumber,
        sessionId: rootSessionId,
        policy,
        fromToken: previous.ownerToken,
        ...(input.worktree ? { worktree: input.worktree } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(normalizedPaths.length > 0 ? { paths: normalizedPaths } : {}),
        holderPrefix: input.holderPrefix,
        force: true,
        kind,
        ...(isClaimLeaseExpired(previous) ? { takeoverFrom: previous } : {}),
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = computeClaimLeaseExpiry(policy, nowMs, kind);
    const { ownerToken, holderLabel, tool, host } = generateOwnerToken(
      input.holderPrefix,
    );

    if (policy.claimMode === "local") {
      const record: IssueClaimRecord = {
        issueNumber,
        repoSlug: repo.slug,
        mode: "local",
        ownerToken,
        holderLabel,
        sessionId: rootSessionId,
        ...(input.worktree?.trim() ? { worktree: input.worktree.trim() } : {}),
        ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
        ...(normalizedPaths.length > 0 ? { paths: normalizedPaths } : {}),
        acquiredAt: nowIso,
        since: nowIso,
        tool,
        host,
        expiresAt,
        kind,
      };
      const slugKey = repo.slug.toLowerCase();
      await this.withStorageLock(`local:${slugKey}`, async () => {
        const map = await this.loadLocalClaimsMap(repo.slug);
        map[String(issueNumber)] = record;
        await this.saveLocalClaimsMap(repo.slug, map);
      });
      this.invalidateCache(repo.slug, issueNumber);
      return {
        ok: true,
        claim: record,
        message: this.t("claims.acquiredLocal", {
          number: issueNumber,
          holder: holderLabel,
        }),
      };
    }

    // Remote atomic Git ref creation
    try {
      const { treeSha } = await this.resolveRemoteBaseMetadata(
        repo,
        policy.overlapBaseBranch || undefined,
      );
      const message = formatClaimMessage({
        ownerToken,
        holderLabel,
        sessionId: rootSessionId,
        ...(input.worktree?.trim() ? { worktree: input.worktree.trim() } : {}),
        ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
        ...(normalizedPaths.length > 0 ? { paths: normalizedPaths } : {}),
        acquiredAt: nowIso,
        since: nowIso,
        tool,
        host,
        expiresAt,
        kind,
      });
      const commitSha = await this.createRemoteClaimCommit({
        repo,
        treeSha,
        message,
      });

      const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
      const refFull = `refs/${policy.claimRefPrefix}${issueNumber}`;
      const createRes = await this.fetchFn(
        `${apiBase}/repos/${repo.owner}/${repo.repo}/git/refs`,
        {
          method: "POST",
          headers: {
            ...this.buildHeaders(),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ref: refFull,
            sha: commitSha,
          }),
        },
      );

      if (!createRes.ok) {
        const errBody = await createRes.text().catch(() => "");
        if (
          createRes.status === 422 ||
          errBody.includes("Reference already exists")
        ) {
          const raceWinner = await this.getClaim(repo, issueNumber, policy, {
            fresh: true,
          });
          return {
            ok: false,
            code: "ALREADY_CLAIMED",
            ...(raceWinner.claim ? { conflictHolder: raceWinner.claim } : {}),
            message: raceWinner.claim
              ? this.t("claims.raceWinner", {
                  number: issueNumber,
                  holder: raceWinner.claim.holderLabel,
                })
              : this.t("claims.remoteRefExists", { number: issueNumber }),
          };
        }
        return {
          ok: false,
          code: "REMOTE_ERROR",
          message: this.t("claims.createRemoteFailed", {
            status: createRes.status,
            detail: errBody ? `: ${errBody.trim().slice(0, 180)}` : "",
          }),
        };
      }

      const record: IssueClaimRecord = {
        issueNumber,
        repoSlug: repo.slug,
        mode: "remote",
        ownerToken,
        holderLabel,
        sessionId: rootSessionId,
        ...(input.worktree?.trim() ? { worktree: input.worktree.trim() } : {}),
        ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
        ...(normalizedPaths.length > 0 ? { paths: normalizedPaths } : {}),
        acquiredAt: nowIso,
        since: nowIso,
        commitSha,
        objectType: "commit",
        tool,
        host,
        expiresAt,
        kind,
      };
      await this.saveStoredRemoteToken(repo.slug, issueNumber, {
        ownerToken,
        sessionId: rootSessionId,
      });
      writeGitCommonClaimToken(
        input.cwd ?? input.worktree,
        rootSessionId,
        issueNumber,
        ownerToken,
        repo.slug,
      );
      this.invalidateCache(repo.slug, issueNumber);
      return {
        ok: true,
        claim: record,
        message: this.t("claims.acquiredRemote", {
          number: issueNumber,
          holder: holderLabel,
        }),
      };
    } catch (err) {
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async handoverClaim(input: HandoverClaimInput): Promise<ClaimOperationResult> {
    const { policy, repo, issueNumber } = input;
    if (policy.claimMode === "off") {
      return {
        ok: false,
        code: "CLAIMS_DISABLED",
        message: this.t("claims.disabled"),
      };
    }

    const rootSessionId =
      this.resolveSessionOwnerId(input.sessionId) ?? input.sessionId.trim();
    const currentRes = await this.getClaim(repo, issueNumber, policy, {
      fresh: true,
    });
    if (!currentRes.ok) {
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: this.t("claims.readCurrentFailed", {
          number: issueNumber,
          error: currentRes.error ?? this.t("common.unknownError"),
        }),
      };
    }
    const current = currentRes.claim;
    if (!current) {
      return {
        ok: false,
        code: "NOT_CLAIMED",
        message: this.t("claims.notClaimedAcquire", { number: issueNumber }),
      };
    }

    const expectedSessionId = input.expectedSessionId?.trim();
    const expectedCommitSha = input.expectedCommitSha?.trim();
    if (
      expectedSessionId &&
      expectedSessionId !== rootSessionId &&
      current.sessionId === rootSessionId
    ) {
      return {
        ok: true,
        claim: current,
        message: this.t("claims.boundToSession", {
          number: issueNumber,
          sessionId: rootSessionId,
        }),
      };
    }

    const tokenLookupCwd = input.cwd ?? input.worktree ?? current.worktree;
    const stored = await this.getStoredToken(repo.slug, issueNumber, {
      cwd: tokenLookupCwd,
      sessionId: current.sessionId,
    });
    const expectedToken = input.fromToken?.trim() || stored?.ownerToken;
    if (
      !input.force &&
      (expectedToken !== current.ownerToken ||
        (expectedSessionId && current.sessionId !== expectedSessionId) ||
        (expectedCommitSha && current.commitSha !== expectedCommitSha))
    ) {
      return {
        ok: false,
        code: "NOT_OWNER",
        conflictHolder: current,
        message: this.t("claims.notOwnerHandover", {
          number: issueNumber,
          holder: current.holderLabel,
          sessionId: current.sessionId,
        }),
      };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextKind: ClaimKind = input.kind ?? claimKindOf(current);
    // Renewal of a triage lock and upgrade to work both recompute the lease for the target kind
    const expiresAt = computeClaimLeaseExpiry(policy, nowMs, nextKind);
    const minted = generateOwnerToken(input.holderPrefix);
    // Renewal keeps the holder identity so tokens cached by the holder stay valid.
    const keepIdentity =
      input.preserveOwnerToken === true && current.sessionId === rootSessionId;
    const ownerToken = keepIdentity ? current.ownerToken : minted.ownerToken;
    const holderLabel = keepIdentity ? current.holderLabel : minted.holderLabel;
    const tool = keepIdentity ? (current.tool ?? minted.tool) : minted.tool;
    const host = keepIdentity ? (current.host ?? minted.host) : minted.host;
    const takeoverFrom = input.takeoverFrom
      ? formatTakeoverFrom(input.takeoverFrom)
      : undefined;
    const since = input.takeoverFrom ? nowIso : current.since;
    const nextWorktree = input.worktree?.trim() || current.worktree;
    const nextBranch = input.branch?.trim() || current.branch;
    const nextPaths =
      input.paths !== undefined ? parsePathsInput(input.paths) : current.paths;

    if (policy.claimMode === "local") {
      const nextRecord: IssueClaimRecord = {
        issueNumber,
        repoSlug: repo.slug,
        mode: "local",
        ownerToken,
        holderLabel,
        sessionId: rootSessionId,
        ...(nextWorktree ? { worktree: nextWorktree } : {}),
        ...(nextBranch ? { branch: nextBranch } : {}),
        ...(nextPaths && nextPaths.length > 0 ? { paths: nextPaths } : {}),
        acquiredAt: nowIso,
        since,
        tool,
        host,
        expiresAt,
        ...(takeoverFrom ? { takeoverFrom } : {}),
        kind: nextKind,
      };
      const slugKey = repo.slug.toLowerCase();
      let localResult: ClaimOperationResult | undefined;
      await this.withStorageLock(`local:${slugKey}`, async () => {
        const map = await this.loadLocalClaimsMap(repo.slug);
        const latest = map[String(issueNumber)];
        if (!input.force) {
          if (
            expectedSessionId &&
            expectedSessionId !== rootSessionId &&
            latest?.sessionId === rootSessionId
          ) {
            localResult = {
              ok: true,
              claim: latest,
              message: this.t("claims.boundToSession", {
                number: issueNumber,
                sessionId: rootSessionId,
              }),
            };
            return;
          }
          if (
            !latest ||
            latest.ownerToken !== current.ownerToken ||
            latest.sessionId !== current.sessionId
          ) {
            localResult = {
              ok: false,
              code: latest ? "NOT_OWNER" : "NOT_CLAIMED",
              ...(latest ? { conflictHolder: latest } : {}),
              message: latest
                ? this.t("claims.takenOverByOther", {
                    number: issueNumber,
                    holder: latest.holderLabel,
                    sessionId: latest.sessionId,
                  })
                : this.t("claims.claimGone", { number: issueNumber }),
            };
            return;
          }
        }
        map[String(issueNumber)] = nextRecord;
        await this.saveLocalClaimsMap(repo.slug, map);
      });
      this.invalidateCache(repo.slug, issueNumber);
      if (localResult) {
        return localResult;
      }
      return {
        ok: true,
        claim: nextRecord,
        ...(input.takeoverFrom ? { takenOverFrom: input.takeoverFrom } : {}),
        message: input.takeoverFrom
          ? this.t("claims.takenOverExpired", {
              number: issueNumber,
              holder: input.takeoverFrom.holderLabel,
              sessionId: input.takeoverFrom.sessionId,
            })
          : this.t("claims.handedOverLocal", {
              number: issueNumber,
              sessionId: rootSessionId,
            }),
      };
    }

    // Remote CAS handover via GraphQL updateRefs(beforeOid)
    try {
      const { treeSha, repoNodeId } = await this.resolveRemoteBaseMetadata(
        repo,
        policy.overlapBaseBranch || undefined,
      );
      const message = formatClaimMessage({
        ownerToken,
        holderLabel,
        sessionId: rootSessionId,
        ...(nextWorktree ? { worktree: nextWorktree } : {}),
        ...(nextBranch ? { branch: nextBranch } : {}),
        ...(nextPaths && nextPaths.length > 0 ? { paths: nextPaths } : {}),
        acquiredAt: nowIso,
        since,
        tool,
        host,
        expiresAt,
        ...(takeoverFrom ? { takeoverFrom } : {}),
        kind: nextKind,
      });
      const newCommitSha = await this.createRemoteClaimCommit({
        repo,
        treeSha,
        message,
        ...(current.objectType === "commit" && current.commitSha
          ? { parentSha: current.commitSha }
          : {}),
      });

      const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
      const fullRefName = `refs/${policy.claimRefPrefix}${issueNumber}`;

      if (repoNodeId && current.objectType === "commit" && current.commitSha) {
        const gqlRes = await this.fetchFn(`${apiBase}/graphql`, {
          method: "POST",
          headers: {
            ...this.buildHeaders(),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `mutation($repoId: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {
              updateRefs(input: {
                repositoryId: $repoId,
                refUpdates: [{ name: $name, beforeOid: $before, afterOid: $after, force: true }]
              }) {
                clientMutationId
              }
            }`,
            variables: {
              repoId: repoNodeId,
              name: fullRefName,
              before: current.commitSha,
              after: newCommitSha,
            },
          }),
        });
        const gqlBody = (await gqlRes.json().catch(() => ({}))) as {
          readonly errors?: ReadonlyArray<{ readonly message?: string }>;
        };
        if (!gqlRes.ok || (gqlBody.errors && gqlBody.errors.length > 0)) {
          const refreshed = await this.getClaim(repo, issueNumber, policy, {
            fresh: true,
          });
          if (
            expectedSessionId &&
            expectedSessionId !== rootSessionId &&
            refreshed.claim?.sessionId === rootSessionId
          ) {
            await this.saveStoredRemoteToken(repo.slug, issueNumber, {
              ownerToken: refreshed.claim.ownerToken,
              sessionId: rootSessionId,
            });
            const handoverCwd = input.cwd ?? nextWorktree ?? current.worktree;
            writeGitCommonClaimToken(
              handoverCwd,
              rootSessionId,
              issueNumber,
              refreshed.claim.ownerToken,
              repo.slug,
            );
            removeGitCommonClaimToken(
              handoverCwd,
              [current.sessionId],
              issueNumber,
              true,
              repo.slug,
            );
            this.invalidateCache(repo.slug, issueNumber);
            return {
              ok: true,
              claim: refreshed.claim,
              message: this.t("claims.confirmedBound", {
                number: issueNumber,
                sessionId: rootSessionId,
              }),
            };
          }
          if (refreshed.claim && refreshed.claim.commitSha !== current.commitSha) {
            return {
              ok: false,
              code: "ALREADY_CLAIMED",
              conflictHolder: refreshed.claim,
              message: this.t("claims.handoverRaceLost", {
                number: issueNumber,
                holder: refreshed.claim.holderLabel,
              }),
            };
          }
          const errMsg =
            gqlBody.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
            `HTTP ${gqlRes.status}`;
          return {
            ok: false,
            code: "REMOTE_ERROR",
            message: this.t("claims.remoteHandoverFailed", { error: errMsg }),
          };
        }
      } else {
        // Fallback for non-commit legacy tag objects or mock REST servers without GraphQL node_id
        const patchRes = await this.fetchFn(
          `${apiBase}/repos/${repo.owner}/${repo.repo}/git/refs/${policy.claimRefPrefix}${issueNumber}`,
          {
            method: "PATCH",
            headers: {
              ...this.buildHeaders(),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ sha: newCommitSha, force: true }),
          },
        );
        if (!patchRes.ok) {
          const detail = (await patchRes.text().catch(() => "")).trim().slice(0, 180);
          return {
            ok: false,
            code: "REMOTE_ERROR",
            message: this.t("claims.remoteUpdateFailed", {
              status: patchRes.status,
              detail: detail ? `: ${detail}` : "",
            }),
          };
        }
      }

      const nextRecord: IssueClaimRecord = {
        issueNumber,
        repoSlug: repo.slug,
        mode: "remote",
        ownerToken,
        holderLabel,
        sessionId: rootSessionId,
        ...(nextWorktree ? { worktree: nextWorktree } : {}),
        ...(nextBranch ? { branch: nextBranch } : {}),
        ...(nextPaths && nextPaths.length > 0 ? { paths: nextPaths } : {}),
        acquiredAt: nowIso,
        since,
        commitSha: newCommitSha,
        objectType: "commit",
        tool,
        host,
        expiresAt,
        ...(takeoverFrom ? { takeoverFrom } : {}),
        kind: nextKind,
      };
      await this.saveStoredRemoteToken(repo.slug, issueNumber, {
        ownerToken,
        sessionId: rootSessionId,
      });
      const handoverCwd = input.cwd ?? nextWorktree ?? current.worktree;
      writeGitCommonClaimToken(
        handoverCwd,
        rootSessionId,
        issueNumber,
        ownerToken,
        repo.slug,
      );
      if (current.sessionId !== rootSessionId) {
        removeGitCommonClaimToken(
          handoverCwd,
          [current.sessionId],
          issueNumber,
          true,
          repo.slug,
        );
      }
      this.invalidateCache(repo.slug, issueNumber);
      return {
        ok: true,
        claim: nextRecord,
        ...(input.takeoverFrom ? { takenOverFrom: input.takeoverFrom } : {}),
        message: input.takeoverFrom
          ? this.t("claims.takenOverExpiredRemote", {
              number: issueNumber,
              holder: input.takeoverFrom.holderLabel,
              sessionId: input.takeoverFrom.sessionId,
            })
          : this.t("claims.handedOverRemote", {
              number: issueNumber,
              sessionId: rootSessionId,
            }),
      };
    } catch (err) {
      if (expectedSessionId && expectedSessionId !== rootSessionId) {
        const refreshed = await this.getClaim(repo, issueNumber, policy, {
          fresh: true,
        }).catch(() => undefined);
        if (refreshed?.ok && refreshed.claim?.sessionId === rootSessionId) {
          await this.saveStoredRemoteToken(repo.slug, issueNumber, {
            ownerToken: refreshed.claim.ownerToken,
            sessionId: rootSessionId,
          });
          const handoverCwd = input.cwd ?? nextWorktree ?? current.worktree;
          writeGitCommonClaimToken(
            handoverCwd,
            rootSessionId,
            issueNumber,
            refreshed.claim.ownerToken,
            repo.slug,
          );
          removeGitCommonClaimToken(
            handoverCwd,
            [current.sessionId],
            issueNumber,
            true,
            repo.slug,
          );
          this.invalidateCache(repo.slug, issueNumber);
          return {
            ok: true,
            claim: refreshed.claim,
            message: this.t("claims.confirmedBound", {
              number: issueNumber,
              sessionId: rootSessionId,
            }),
          };
        }
      }
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Extend the lease of a claim held by `sessionId`. A no-op (`renewed: false`) while more than
   * half of the lease remains; otherwise rewrites the payload through the same CAS path as a
   * handover, keeping the owner token so the holder's cached credentials stay valid.
   */
  async renewClaim(input: RenewClaimInput): Promise<ClaimOperationResult> {
    const { policy, repo, issueNumber } = input;
    if (policy.claimMode === "off") {
      return { ok: true, renewed: false, message: this.t("claims.notEnabled") };
    }
    const rootSessionId =
      this.resolveSessionOwnerId(input.sessionId) ?? input.sessionId.trim();
    const currentRes = await this.getClaim(repo, issueNumber, policy, {
      fresh: true,
    });
    if (!currentRes.ok) {
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: this.t("claims.queryFailed", {
          number: issueNumber,
          error: currentRes.error ?? this.t("common.unknownError"),
        }),
      };
    }
    const current = currentRes.claim;
    if (!current) {
      return {
        ok: false,
        code: "NOT_CLAIMED",
        message: this.t("claims.notClaimedRenew", { number: issueNumber }),
      };
    }
    if (current.sessionId !== rootSessionId) {
      return {
        ok: false,
        code: "NOT_OWNER",
        conflictHolder: current,
        message: this.t("claims.notOwnerRenew", {
          number: issueNumber,
          holder: current.holderLabel,
          sessionId: current.sessionId,
          sessionIdCurrent: rootSessionId,
        }),
      };
    }
    if (!isClaimLeaseRenewalDue(current, policy)) {
      return {
        ok: true,
        renewed: false,
        claim: current,
        message: this.t("claims.renewNotDue", {
          number: issueNumber,
          expiresAt: current.expiresAt ?? "",
        }),
      };
    }
    const res = await this.handoverClaim({
      repo,
      issueNumber,
      sessionId: rootSessionId,
      policy,
      fromToken: current.ownerToken,
      preserveOwnerToken: true,
      ...(input.cwd ? { cwd: input.cwd } : {}),
    });
    if (!res.ok) return res;
    return {
      ...res,
      renewed: true,
      message: this.t("claims.renewed", {
        number: issueNumber,
        expiresAt: res.claim?.expiresAt ?? this.t("common.unknown"),
      }),
    };
  }

  async releaseClaim(input: ReleaseClaimInput): Promise<ClaimOperationResult> {
    const { policy, repo, issueNumber } = input;
    if (policy.claimMode === "off") {
      return { ok: true, message: this.t("claims.notEnabled") };
    }

    const currentRes = await this.getClaim(repo, issueNumber, policy, {
      fresh: true,
    });
    if (!currentRes.ok) {
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: this.t("claims.queryFailed", {
          number: issueNumber,
          error: currentRes.error ?? this.t("common.unknownError"),
        }),
      };
    }
    const current = currentRes.claim;
    if (!current) {
      await this.saveStoredRemoteToken(repo.slug, issueNumber, null);
      removeGitCommonClaimToken(
        input.cwd,
        [this.resolveSessionOwnerId(input.sessionId)],
        issueNumber,
        true,
        repo.slug,
      );
      this.invalidateCache(repo.slug, issueNumber);
      return {
        ok: true,
        message: this.t("claims.noActiveClaim", { number: issueNumber }),
      };
    }

    const rootSessionId = this.resolveSessionOwnerId(input.sessionId);
    const releaseLookupCwd = input.cwd ?? current.worktree;

    if (input.compareAndDelete === true) {
      const expectedOwnerToken = input.expectedOwnerToken?.trim();
      const expectedSessionId = input.expectedSessionId?.trim();
      const expectedExpiresAt = input.expectedExpiresAt?.trim();
      const expectedCommitSha = input.expectedCommitSha?.trim();
      const matchesExpected = (candidate: IssueClaimRecord): boolean => {
        if (expectedOwnerToken && candidate.ownerToken !== expectedOwnerToken) return false;
        if (expectedSessionId && candidate.sessionId !== expectedSessionId) return false;
        if (expectedExpiresAt && candidate.expiresAt !== expectedExpiresAt) return false;
        if (expectedCommitSha && candidate.commitSha !== expectedCommitSha) return false;
        return true;
      };
      if (!matchesExpected(current)) {
        return {
          ok: false,
          code: "CLAIM_CHANGED",
          conflictHolder: current,
          message: this.t("claims.claimChanged", { number: issueNumber }),
        };
      }
      if (policy.claimMode === "local") {
        const slugKey = repo.slug.toLowerCase();
        let outcome: ClaimOperationResult | undefined;
        await this.withStorageLock(`local:${slugKey}`, async () => {
          const map = await this.loadLocalClaimsMap(repo.slug);
          const stored = map[String(issueNumber)];
          if (!stored) {
            outcome = {
              ok: true,
              message: this.t("claims.alreadyReleased", { number: issueNumber }),
            };
            return;
          }
          if (
            stored.ownerToken !== current.ownerToken ||
            stored.sessionId !== current.sessionId ||
            stored.expiresAt !== current.expiresAt ||
            !matchesExpected(stored)
          ) {
            outcome = {
              ok: false,
              code: "CLAIM_CHANGED",
              conflictHolder: stored,
              message: this.t("claims.claimChanged", { number: issueNumber }),
            };
            return;
          }
          delete map[String(issueNumber)];
          await this.saveLocalClaimsMap(repo.slug, map);
        });
        this.invalidateCache(repo.slug, issueNumber);
        if (outcome) return outcome;
        await this.saveStoredRemoteToken(repo.slug, issueNumber, null);
        removeGitCommonClaimToken(
          releaseLookupCwd,
          [current.sessionId, rootSessionId],
          issueNumber,
          true,
          repo.slug,
        );
        return {
          ok: true,
          message: this.t("claims.reclaimedExpiredLocal", { number: issueNumber }),
        };
      }

      const beforeOid = expectedCommitSha || current.commitSha?.trim();
      if (current.objectType !== "commit" || !beforeOid || current.commitSha !== beforeOid) {
        return {
          ok: false,
          code: "CLAIM_CAS_UNAVAILABLE",
          conflictHolder: current,
          message: this.t("claims.missingCommitSha", { number: issueNumber }),
        };
      }
      const repoNodeId = await this.resolveRepoNodeId(repo);
      if (!repoNodeId) {
        return {
          ok: false,
          code: "CLAIM_CAS_UNAVAILABLE",
          conflictHolder: current,
          message: this.t("claims.missingRepoNodeId", { number: issueNumber }),
        };
      }

      const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
      const fullRefName = `refs/${policy.claimRefPrefix}${issueNumber}`;
      try {
        const gqlRes = await this.fetchFn(`${apiBase}/graphql`, {
          method: "POST",
          headers: {
            ...this.buildHeaders(),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `mutation($repoId: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {
              updateRefs(input: {
                repositoryId: $repoId,
                refUpdates: [{ name: $name, beforeOid: $before, afterOid: $after, force: true }]
              }) {
                clientMutationId
              }
            }`,
            variables: {
              repoId: repoNodeId,
              name: fullRefName,
              before: beforeOid,
              after: GIT_ZERO_OID,
            },
          }),
        });
        const gqlBody = (await gqlRes.json().catch(() => ({}))) as {
          readonly errors?: ReadonlyArray<{ readonly message?: string }>;
        };
        if (!gqlRes.ok || (gqlBody.errors && gqlBody.errors.length > 0)) {
          const refreshed = await this.getClaim(repo, issueNumber, policy, {
            fresh: true,
          });
          if (refreshed.ok && !refreshed.claim) {
            await this.saveStoredRemoteToken(repo.slug, issueNumber, null);
            removeGitCommonClaimToken(
              releaseLookupCwd,
              [current.sessionId, rootSessionId],
              issueNumber,
              true,
              repo.slug,
            );
            this.invalidateCache(repo.slug, issueNumber);
            return {
              ok: true,
              message: this.t("claims.alreadyReleased", { number: issueNumber }),
            };
          }
          if (
            refreshed.claim &&
            (refreshed.claim.commitSha !== beforeOid || !matchesExpected(refreshed.claim))
          ) {
            return {
              ok: false,
              code: "CLAIM_CHANGED",
              conflictHolder: refreshed.claim,
              message: this.t("claims.claimChanged", { number: issueNumber }),
            };
          }
          const errMsg =
            gqlBody.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
            `HTTP ${gqlRes.status}`;
          return {
            ok: false,
            code: "REMOTE_ERROR",
            conflictHolder: refreshed.claim ?? current,
            message: this.t("claims.remoteCasDeleteFailed", { error: errMsg }),
          };
        }
      } catch (err) {
        return {
          ok: false,
          code: "REMOTE_ERROR",
          conflictHolder: current,
          message: err instanceof Error ? err.message : String(err),
        };
      }

      await this.saveStoredRemoteToken(repo.slug, issueNumber, null);
      removeGitCommonClaimToken(
        releaseLookupCwd,
        [current.sessionId, rootSessionId],
        issueNumber,
        true,
        repo.slug,
      );
      this.invalidateCache(repo.slug, issueNumber);
      return {
        ok: true,
        message: this.t("claims.reclaimedExpiredRemote", { number: issueNumber }),
      };
    }

    const stored = await this.getStoredToken(repo.slug, issueNumber, {
      cwd: releaseLookupCwd,
      sessionId: current.sessionId,
    });
    const candidateToken = input.ownerToken?.trim() || stored?.ownerToken;
    const ownsBySession =
      Boolean(rootSessionId) && current.sessionId === rootSessionId;
    const ownsByToken =
      Boolean(candidateToken) && current.ownerToken === candidateToken;

    if (!input.force && !ownsBySession && !ownsByToken) {
      return {
        ok: false,
        code: "NOT_OWNER",
        conflictHolder: current,
        message: this.t("claims.notOwnerRelease", {
          number: issueNumber,
          holder: current.holderLabel,
          sessionId: current.sessionId,
        }),
      };
    }

    if (policy.claimMode === "local") {
      const slugKey = repo.slug.toLowerCase();
      await this.withStorageLock(`local:${slugKey}`, async () => {
        const map = await this.loadLocalClaimsMap(repo.slug);
        delete map[String(issueNumber)];
        await this.saveLocalClaimsMap(repo.slug, map);
      });
      this.invalidateCache(repo.slug, issueNumber);
      return {
        ok: true,
        message: this.t("claims.releasedLocal", { number: issueNumber }),
      };
    }

    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const delRes = await this.fetchFn(
      `${apiBase}/repos/${repo.owner}/${repo.repo}/git/refs/${policy.claimRefPrefix}${issueNumber}`,
      {
        method: "DELETE",
        headers: this.buildHeaders(),
      },
    );
    if (!delRes.ok && delRes.status !== 404 && delRes.status !== 422) {
      const detail = (await delRes.text().catch(() => "")).trim().slice(0, 180);
      return {
        ok: false,
        code: "REMOTE_ERROR",
        message: this.t("claims.remoteDeleteFailed", {
          status: delRes.status,
          detail: detail ? `: ${detail}` : "",
        }),
      };
    }

    await this.saveStoredRemoteToken(repo.slug, issueNumber, null);
    removeGitCommonClaimToken(
      releaseLookupCwd,
      [current.sessionId, rootSessionId],
      issueNumber,
      true,
      repo.slug,
    );
    this.invalidateCache(repo.slug, issueNumber);
    return {
      ok: true,
      message: this.t("claims.releasedRemote", { number: issueNumber }),
    };
  }

  async syncIssueStatusLabel(options: {
    readonly repo: ParsedRepo;
    readonly issueNumber: number;
    readonly stage: IssueLifecycleStage | "clear";
    readonly policy: GithubIssueWorkflowPolicy;
  }): Promise<StatusLabelSyncResult> {
    const { repo, issueNumber, stage, policy } = options;
    const managedLabels = allConfiguredStatusLabels(policy.statusLabels);
    if (managedLabels.length === 0) {
      return { ok: false, message: this.t("claims.statusLabel.noMap") };
    }
    const targetLabel =
      stage === "clear" ? undefined : policy.statusLabels[stage]?.trim();
    if (stage !== "clear" && !targetLabel) {
      return {
        ok: false,
        message: this.t("claims.statusLabel.missingStage", { stage }),
      };
    }

    const apiBase = normalizeBaseUrl(this.getApiBaseUrl());
    const headers = this.buildHeaders();
    const issueUrl = `${apiBase}/repos/${repo.owner}/${repo.repo}/issues/${issueNumber}`;

    try {
      const getRes = await this.fetchFn(issueUrl, { method: "GET", headers });
      if (!getRes.ok) {
        return {
          ok: false,
          message: this.t("claims.statusLabel.readFailed", {
            number: issueNumber,
            status: getRes.status,
          }),
        };
      }
      const issueData = (await getRes.json()) as {
        readonly state?: string;
        readonly labels?: ReadonlyArray<string | { readonly name?: string }>;
      };
      if (stage !== "clear" && issueData.state === "closed") {
        return {
          ok: false,
          message: this.t("claims.statusLabel.closed", { number: issueNumber }),
        };
      }

      const currentLabels = (issueData.labels ?? [])
        .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
        .filter(Boolean);
      const managedLower = new Set(managedLabels.map((l) => l.toLowerCase()));
      const kept = currentLabels.filter(
        (l) => !managedLower.has(l.toLowerCase()),
      );
      const nextLabels = targetLabel ? [...kept, targetLabel] : kept;

      const unchanged =
        nextLabels.length === currentLabels.length &&
        nextLabels.every((l, i) => l === currentLabels[i]);
      if (unchanged) {
        return {
          ok: true,
          labels: nextLabels,
          message: targetLabel
            ? this.t("claims.statusLabel.alreadySet", {
                number: issueNumber,
                label: targetLabel,
              })
            : this.t("claims.statusLabel.alreadyClean", { number: issueNumber }),
        };
      }

      const patchRes = await this.fetchFn(issueUrl, {
        method: "PATCH",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ labels: nextLabels }),
      });
      if (!patchRes.ok) {
        const detail = (await patchRes.text().catch(() => "")).trim().slice(0, 180);
        return {
          ok: false,
          message: this.t("claims.statusLabel.updateFailed", {
            number: issueNumber,
            status: patchRes.status,
            detail: detail ? `: ${detail}` : "",
          }),
        };
      }
      return {
        ok: true,
        labels: nextLabels,
        message: targetLabel
          ? this.t("claims.statusLabel.updated", {
              number: issueNumber,
              label: targetLabel,
            })
          : this.t("claims.statusLabel.cleared", { number: issueNumber }),
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
