import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_GIT_DIR_CACHE_ENTRIES = 256;
const GIT_DIR_CACHE_TTL_MS = 60_000;
const gitDirCanonicalCache = new Map<
  string,
  { readonly gitDir: string; readonly expiresAt: number }
>();

function getCachedGitDir(dirKey: string): string | undefined {
  const entry = gitDirCanonicalCache.get(dirKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    gitDirCanonicalCache.delete(dirKey);
    return undefined;
  }
  return entry.gitDir;
}

function setCachedGitDir(dirKey: string, gitDir: string): void {
  if (
    !gitDirCanonicalCache.has(dirKey) &&
    gitDirCanonicalCache.size >= MAX_GIT_DIR_CACHE_ENTRIES
  ) {
    const oldest = gitDirCanonicalCache.keys().next().value;
    if (oldest !== undefined) gitDirCanonicalCache.delete(oldest);
  }
  gitDirCanonicalCache.set(dirKey, {
    gitDir,
    expiresAt: Date.now() + GIT_DIR_CACHE_TTL_MS,
  });
}

export type GitCommitCommandKind =
  | "commit"
  | "amend"
  | "merge"
  | "pull"
  | "cherry-pick"
  | "rebase"
  | "am"
  | "revert"
  | "draft";

export interface ExtractedShellCommand {
  readonly cmdText: string;
  readonly explicitCwd?: string;
}

export interface ParsedGitCommitCommand {
  readonly kinds: ReadonlySet<GitCommitCommandKind>;
  readonly messageHints: readonly string[];
  readonly hasUnresolvedMessage: boolean;
  readonly isEvalFallback: boolean;
}

export interface GitReflogEntry {
  /** 0 = newest (`HEAD@{0}`). */
  readonly index: number;
  readonly sha: string;
  readonly parents: readonly string[];
  readonly committerTime: number;
  readonly subject: string;
  readonly action: string;
  readonly isAuthored: boolean;
  readonly matchedKinds: ReadonlySet<GitCommitCommandKind>;
}

export interface GitReflogSnapshot {
  readonly totalCount: number;
  /** Ordered newest-first (`index 0` is `HEAD@{0}`). */
  readonly entries: readonly GitReflogEntry[];
  readonly headSha?: string;
}

export interface PendingGitCommitObservation {
  readonly key: string;
  readonly sessionId: string;
  readonly rootSessionId: string;
  readonly actor: string;
  readonly role: string;
  readonly servedModel?: string;
  readonly isReadOnlyOrVerifier: boolean;
  readonly dir: string;
  readonly gitDir: string;
  readonly beforeHead: string | undefined;
  readonly beforeReflogHead?: {
    readonly sha: string;
    readonly action: string;
  };
  readonly beforeReflogLength: number;
  readonly cmdText: string;
  readonly parsed: ParsedGitCommitCommand;
  readonly startedAt: number;
  toolEndedAt?: number;
  lastPolledAt: number;
  pollCount: number;
  matchedCommitCount: number;
  sawBackgroundHint?: boolean;
}

export const MAX_PENDING_GIT_COMMIT_OBSERVATIONS = 256;
export const MAX_PENDING_GIT_COMMIT_AGE_MS = 30 * 60 * 1000;
export const MAX_PENDING_GIT_COMMIT_POST_END_TTL_MS = 15 * 60 * 1000;
export const MAX_PENDING_GIT_COMMIT_POLLS = 32;
export const PENDING_GIT_COMMIT_MIN_POLL_INTERVAL_MS = 200;

const SHA_RE = /^[0-9a-f]{7,40}$/i;

const GIT_SUBCOMMAND_RE =
  /\bgit(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+(?:"[^"]*"|'[^']*'|\S+)|--(?:git-dir|work-tree)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)|--no-pager|--paginate|-P))*\s+(commit|merge|cherry-pick|rebase|pull|am|revert)\b/gi;

const EVAL_GIT_FALLBACK_RE =
  /\b(?:git\b[\s\S]{0,80}\b(?:commit|merge|cherry-pick|rebase|pull|am|revert)\b|commit\.draft)/i;

const BACKGROUND_OUTPUT_RE =
  /\b(?:still running|running in the background|background task|moved to background|continues? running in the background|task id)\b/i;

const NO_OP_OUTPUT_RE =
  /\b(?:nothing to commit|no changes added to commit|already up[- ]to[- ]date|nothing added to commit)\b/i;

const REFLOG_FAST_FORWARD_RE = /fast-forward/i;
const REFLOG_NON_AUTHOR_PREFIX_RE =
  /^(?:checkout:|reset:|branch:|clone:|(?:pull\s+)?--rebase\b[^:]*\((?:start|finish|abort)\)|(?:pull\s+)?rebase\b[^:]*\((?:start|finish|abort)\))/i;
const REFLOG_REBASE_AUTHORED_RE =
  /^(?:pull\s+)?rebase\b[^:]*\((?:pick|reword|squash|fixup|edit|continue)\)/i;

export function isSameCommitSha(a: string | undefined, b: string | undefined): boolean {
  const left = a?.trim().toLowerCase() ?? "";
  const right = b?.trim().toLowerCase() ?? "";
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 7 && right.length >= 7) {
    return left.startsWith(right) || right.startsWith(left);
  }
  return false;
}

export function extractShellCommandInput(
  toolName: string,
  input: unknown,
): ExtractedShellCommand | undefined {
  if (toolName !== "bash" && toolName !== "eval" && toolName !== "run_command") {
    return undefined;
  }
  if (!input || typeof input !== "object") return undefined;
  const raw = input as Record<string, unknown>;
  const cmdText =
    typeof raw.command === "string"
      ? raw.command
      : typeof raw.code === "string"
        ? raw.code
        : typeof raw.CommandLine === "string"
          ? raw.CommandLine
          : "";
  if (!cmdText) return undefined;
  const explicitCwd =
    typeof raw.Cwd === "string" && raw.Cwd.trim().length > 0
      ? raw.Cwd.trim()
      : typeof raw.cwd === "string" && raw.cwd.trim().length > 0
        ? raw.cwd.trim()
        : undefined;
  return { cmdText, ...(explicitCwd ? { explicitCwd } : {}) };
}

function normalizeMessageLine(raw: string): string {
  return raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function extractMessageHintsFromSegment(segment: string): {
  readonly hints: string[];
  readonly hasUnresolved: boolean;
} {
  const hints: string[] = [];
  let hasUnresolved = false;

  // Heredoc commit messages: git commit -m "$(cat <<'EOF'\nfirst line\n...\nEOF\n)"
  const heredocRe = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\r?\n([^\r\n]+)/g;
  for (const match of segment.matchAll(heredocRe)) {
    const firstLine = normalizeMessageLine(match[2] ?? "");
    if (firstLine && !firstLine.includes("$(") && !firstLine.includes("`")) {
      hints.push(firstLine);
    } else {
      hasUnresolved = true;
    }
  }

  // Flag messages: -m "msg" / -m 'msg' / --message="msg" / --message msg / -am "msg"
  const flagRe =
    /(?:^|\s)(?:--message(?:=|\s+)|-[a-zA-Z]*m\s+)(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s;&|]+))/g;
  for (const match of segment.matchAll(flagRe)) {
    const doubleQuoted = match[1];
    const singleQuoted = match[2];
    const bare = match[3];
    if (doubleQuoted !== undefined) {
      if (doubleQuoted.includes("$(") || doubleQuoted.includes("`") || /(?<!\\)\$/.test(doubleQuoted)) {
        hasUnresolved = true;
        continue;
      }
      const unescaped = doubleQuoted.replace(/\\(["\\$`])/g, "$1");
      const firstLine = normalizeMessageLine(unescaped);
      if (firstLine) hints.push(firstLine);
    } else if (singleQuoted !== undefined) {
      const firstLine = normalizeMessageLine(singleQuoted);
      if (firstLine) hints.push(firstLine);
    } else if (bare !== undefined) {
      if (bare.includes("$") || bare.includes("`")) {
        hasUnresolved = true;
        continue;
      }
      const firstLine = normalizeMessageLine(bare);
      if (firstLine) hints.push(firstLine);
    }
  }

  if (/(?:^|\s)(?:--file(?:=|\s+)|-F\s+|--reuse-message(?:=|\s+)|--no-edit\b|--fixup(?:=|\s+)|--squash(?:=|\s+))/.test(segment)) {
    hasUnresolved = true;
  }

  return { hints, hasUnresolved };
}

export function parseGitCommitCommand(
  toolName: string,
  cmdText: string,
): ParsedGitCommitCommand | undefined {
  const kinds = new Set<GitCommitCommandKind>();
  const hintSet = new Set<string>();
  let hasUnresolvedMessage = false;
  let isEvalFallback = false;

  const subMatches = Array.from(cmdText.matchAll(GIT_SUBCOMMAND_RE));
  for (let i = 0; i < subMatches.length; i++) {
    const match = subMatches[i]!;
    const sub = (match[1] ?? "").toLowerCase() as GitCommitCommandKind;
    kinds.add(sub);
    const start = (match.index ?? 0) + match[0].length;
    const nextStart =
      i + 1 < subMatches.length ? (subMatches[i + 1]!.index ?? cmdText.length) : cmdText.length;
    const slice = cmdText.slice(start, nextStart);
    // Stop at shell command separators unless a heredoc opener precedes the newline.
    const hasHeredoc = /<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?\s*\r?\n/.test(slice);
    const segment = hasHeredoc
      ? slice
      : (slice.split(/(?:&&|\|\||;|\r?\n)+/, 1)[0] ?? "");
    if (sub === "commit") {
      if (/(?:^|\s)--amend\b/.test(segment)) {
        kinds.add("amend");
      }
      const { hints, hasUnresolved } = extractMessageHintsFromSegment(segment);
      for (const h of hints) hintSet.add(h);
      if (hasUnresolved) hasUnresolvedMessage = true;
    } else if (sub === "merge" || sub === "pull") {
      const { hints, hasUnresolved } = extractMessageHintsFromSegment(segment);
      for (const h of hints) hintSet.add(h);
      if (hasUnresolved) hasUnresolvedMessage = true;
    }
  }

  if (/\bcommit\.draft\b/i.test(cmdText)) {
    kinds.add("draft");
  }

  if (kinds.size === 0 && toolName === "eval" && EVAL_GIT_FALLBACK_RE.test(cmdText)) {
    kinds.add("commit");
    kinds.add("merge");
    kinds.add("pull");
    kinds.add("cherry-pick");
    kinds.add("rebase");
    kinds.add("am");
    kinds.add("revert");
    kinds.add("draft");
    hasUnresolvedMessage = true;
    isEvalFallback = true;
  }

  if (kinds.size === 0) return undefined;

  return {
    kinds,
    messageHints: Array.from(hintSet),
    hasUnresolvedMessage,
    isEvalFallback,
  };
}

function stringifyToolOutputPreview(output: unknown): string {
  if (typeof output === "string") return output.slice(0, 2048);
  if (output === undefined || output === null) return "";
  try {
    return JSON.stringify(output).slice(0, 2048);
  } catch {
    return "";
  }
}

export function isBackgroundPendingOutput(output: unknown): boolean {
  const preview = stringifyToolOutputPreview(output);
  if (!preview) return false;
  return BACKGROUND_OUTPUT_RE.test(preview);
}

export function isNoOpGitCommitOutput(output: unknown): boolean {
  const preview = stringifyToolOutputPreview(output);
  if (!preview) return false;
  if (BACKGROUND_OUTPUT_RE.test(preview)) return false;
  return NO_OP_OUTPUT_RE.test(preview);
}

export function resolveGitCommandTargetDir(
  cmdText: string,
  baseDir: string | undefined,
  explicitCwd?: string,
): string | undefined {
  let effectiveBase = baseDir?.trim() || undefined;
  if (explicitCwd?.trim()) {
    const resolvedExplicit = effectiveBase
      ? path.resolve(effectiveBase, explicitCwd.trim())
      : path.resolve(explicitCwd.trim());
    try {
      if (fs.existsSync(resolvedExplicit)) {
        effectiveBase = resolvedExplicit;
      }
    } catch {
      // keep baseDir fallback
    }
  }

  const dashCMatch = /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/.exec(
    cmdText,
  );
  const cdMatch = /(?:^|[;&|]\s*)cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/.exec(
    cmdText,
  );
  const rawCandidate =
    dashCMatch?.[1] ??
    dashCMatch?.[2] ??
    dashCMatch?.[3] ??
    cdMatch?.[1] ??
    cdMatch?.[2] ??
    cdMatch?.[3];
  if (rawCandidate) {
    const resolved = effectiveBase
      ? path.resolve(effectiveBase, rawCandidate)
      : path.resolve(rawCandidate);
    try {
      if (fs.existsSync(resolved)) return resolved;
    } catch {
      // fall back to effectiveBase
    }
  }
  return effectiveBase;
}

export function resolveGitDirCanonicalSync(dir: string): string {
  const cacheKey = path.resolve(dir);
  const cached = getCachedGitDir(cacheKey);
  if (cached !== undefined) return cached;

  const resolvedDir = (() => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return cacheKey;
    }
  })();
  const cachedResolved =
    resolvedDir !== cacheKey ? getCachedGitDir(resolvedDir) : undefined;
  if (cachedResolved !== undefined) {
    setCachedGitDir(cacheKey, cachedResolved);
    return cachedResolved;
  }

  let canonical = resolvedDir;
  try {
    const res = spawnSync("git", ["-C", resolvedDir, "rev-parse", "--git-dir"], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (res.status === 0) {
      const rawGitDir = (res.stdout ?? "").trim();
      if (rawGitDir) {
        const absGitDir = path.isAbsolute(rawGitDir)
          ? rawGitDir
          : path.resolve(resolvedDir, rawGitDir);
        try {
          canonical = fs.realpathSync(absGitDir);
        } catch {
          canonical = path.resolve(absGitDir);
        }
      }
    }
  } catch {
    // fall back to resolvedDir
  }
  setCachedGitDir(cacheKey, canonical);
  if (resolvedDir !== cacheKey) {
    setCachedGitDir(resolvedDir, canonical);
  }
  return canonical;
}

export async function resolveGitDirCanonical(dir: string): Promise<string> {
  const cacheKey = path.resolve(dir);
  const cached = getCachedGitDir(cacheKey);
  if (cached !== undefined) return cached;

  let resolvedDir = cacheKey;
  try {
    resolvedDir = await fs.promises.realpath(dir);
  } catch {
    resolvedDir = cacheKey;
  }
  const cachedResolved =
    resolvedDir !== cacheKey ? getCachedGitDir(resolvedDir) : undefined;
  if (cachedResolved !== undefined) {
    setCachedGitDir(cacheKey, cachedResolved);
    return cachedResolved;
  }

  let canonical = resolvedDir;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", resolvedDir, "rev-parse", "--git-dir"],
      { encoding: "utf8", timeout: 1500 },
    );
    const rawGitDir = (stdout ?? "").trim();
    if (rawGitDir) {
      const absGitDir = path.isAbsolute(rawGitDir)
        ? rawGitDir
        : path.resolve(resolvedDir, rawGitDir);
      try {
        canonical = await fs.promises.realpath(absGitDir);
      } catch {
        canonical = path.resolve(absGitDir);
      }
    }
  } catch {
    // fall back to resolvedDir
  }
  setCachedGitDir(cacheKey, canonical);
  if (resolvedDir !== cacheKey) {
    setCachedGitDir(resolvedDir, canonical);
  }
  return canonical;
}

export function readGitHeadShaSync(dir: string): string | undefined {
  try {
    const res = spawnSync("git", ["-C", dir, "rev-parse", "--verify", "HEAD"], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (res.status !== 0) return undefined;
    const sha = (res.stdout ?? "").trim();
    return SHA_RE.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

export async function readGitHeadSha(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "--verify", "HEAD"],
      { encoding: "utf8", timeout: 1500 },
    );
    const sha = (stdout ?? "").trim();
    return SHA_RE.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

export function classifyReflogEntry(
  action: string,
  parents: readonly string[],
): { readonly isAuthored: boolean; readonly matchedKinds: ReadonlySet<GitCommitCommandKind> } {
  const trimmed = action.trim();
  const empty = new Set<GitCommitCommandKind>();
  if (!trimmed) {
    return { isAuthored: false, matchedKinds: empty };
  }
  if (REFLOG_FAST_FORWARD_RE.test(trimmed)) {
    return { isAuthored: false, matchedKinds: empty };
  }
  if (REFLOG_NON_AUTHOR_PREFIX_RE.test(trimmed)) {
    return { isAuthored: false, matchedKinds: empty };
  }
  if (REFLOG_REBASE_AUTHORED_RE.test(trimmed)) {
    const kinds = new Set<GitCommitCommandKind>(["rebase", "commit"]);
    if (/^pull\b/i.test(trimmed)) kinds.add("pull");
    return { isAuthored: true, matchedKinds: kinds };
  }
  if (/^commit\s*\(amend\):/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["amend", "commit"]),
    };
  }
  if (/^commit\s*\(merge\):/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["commit", "merge", "pull"]),
    };
  }
  if (/^commit(?:\s*\(initial\))?:/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["commit", "draft"]),
    };
  }
  if (/^merge\b/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["merge"]),
    };
  }
  if (/^pull\b/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["pull", "merge"]),
    };
  }
  if (/^cherry-pick:/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["cherry-pick", "commit"]),
    };
  }
  if (/^revert:/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["revert", "commit"]),
    };
  }
  if (/^am:/i.test(trimmed)) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["am", "commit"]),
    };
  }
  if (parents.length >= 2) {
    return {
      isAuthored: true,
      matchedKinds: new Set<GitCommitCommandKind>(["merge", "pull", "commit"]),
    };
  }
  return { isAuthored: false, matchedKinds: empty };
}

function parseGitReflogOutput(
  stdout: string,
  totalCount: number,
): GitReflogSnapshot {
  const rawLines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  const entries: GitReflogEntry[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const parts = rawLines[i]!.split("\x1f");
    if (parts.length < 5) continue;
    const sha = parts[0]!.trim();
    if (!SHA_RE.test(sha)) continue;
    const parents = parts[1]!
      .trim()
      .split(/\s+/)
      .filter((p) => SHA_RE.test(p));
    const committerTime = Number.parseInt(parts[2]!.trim(), 10) || 0;
    const subject = parts[3]!.trim();
    const action = parts.slice(4).join("\x1f").trim();
    const classified = classifyReflogEntry(action, parents);
    entries.push({
      index: i,
      sha,
      parents,
      committerTime,
      subject,
      action,
      isAuthored: classified.isAuthored,
      matchedKinds: classified.matchedKinds,
    });
  }
  return {
    totalCount: totalCount > 0 ? totalCount : entries.length,
    entries,
    ...(entries[0]?.sha ? { headSha: entries[0].sha } : {}),
  };
}

export function readGitReflogSnapshotSync(
  dir: string,
  maxCount = 120,
): GitReflogSnapshot | undefined {
  let totalCount = 0;
  try {
    const countRes = spawnSync(
      "git",
      ["-C", dir, "rev-list", "-g", "--count", "HEAD"],
      { encoding: "utf8", timeout: 1500 },
    );
    if (countRes.status === 0) {
      const parsed = Number.parseInt((countRes.stdout ?? "").trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        totalCount = parsed;
      }
    }
  } catch {
    // proceed with 0 totalCount
  }

  try {
    const res = spawnSync(
      "git",
      [
        "-C",
        dir,
        "reflog",
        "show",
        `--format=%H%x1f%P%x1f%at%x1f%s%x1f%gs`,
        "-n",
        String(maxCount),
        "HEAD",
      ],
      { encoding: "utf8", timeout: 1500 },
    );
    if (res.status !== 0) return undefined;
    return parseGitReflogOutput(res.stdout ?? "", totalCount);
  } catch {
    return undefined;
  }
}

export async function readGitReflogSnapshot(
  dir: string,
  maxCount = 120,
): Promise<GitReflogSnapshot | undefined> {
  let totalCount = 0;
  try {
    const { stdout: countOut } = await execFileAsync(
      "git",
      ["-C", dir, "rev-list", "-g", "--count", "HEAD"],
      { encoding: "utf8", timeout: 1500 },
    );
    const parsed = Number.parseInt((countOut ?? "").trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      totalCount = parsed;
    }
  } catch {
    // proceed with 0 totalCount
  }

  try {
    const { stdout } = await execFileAsync(
      "git",
      [
        "-C",
        dir,
        "reflog",
        "show",
        `--format=%H%x1f%P%x1f%at%x1f%s%x1f%gs`,
        "-n",
        String(maxCount),
        "HEAD",
      ],
      { encoding: "utf8", timeout: 1500 },
    );
    return parseGitReflogOutput(stdout ?? "", totalCount);
  } catch {
    return undefined;
  }
}

/**
 * Returns reflog entries strictly newer than `baseline`, ordered oldest-first.
 */
export function sliceNewReflogEntries(
  snapshot: GitReflogSnapshot,
  baseline: {
    readonly beforeReflogLength: number;
    readonly beforeReflogHead?: { readonly sha: string; readonly action: string };
  },
): GitReflogEntry[] {
  if (snapshot.entries.length === 0) return [];
  const delta = snapshot.totalCount - baseline.beforeReflogLength;
  if (
    baseline.beforeReflogLength > 0 &&
    delta >= 0 &&
    delta <= snapshot.entries.length
  ) {
    if (delta === 0) return [];
    const anchor = snapshot.entries[delta];
    if (
      !baseline.beforeReflogHead ||
      !anchor ||
      (isSameCommitSha(anchor.sha, baseline.beforeReflogHead.sha) &&
        anchor.action === baseline.beforeReflogHead.action)
    ) {
      return snapshot.entries.slice(0, delta).reverse();
    }
  }
  if (baseline.beforeReflogHead) {
    const idx = snapshot.entries.findIndex(
      (e) =>
        isSameCommitSha(e.sha, baseline.beforeReflogHead!.sha) &&
        e.action === baseline.beforeReflogHead!.action,
    );
    if (idx >= 0) {
      return snapshot.entries.slice(0, idx).reverse();
    }
  }
  return [];
}

export function isSettledNonAuthoredReflogForPending(
  newEntries: readonly GitReflogEntry[],
  pending: PendingGitCommitObservation,
): boolean {
  if (newEntries.length === 0) return false;
  if (pending.sawBackgroundHint || pending.toolEndedAt === undefined) return false;
  const hasDirectCommitKind =
    pending.parsed.kinds.has("commit") ||
    pending.parsed.kinds.has("amend") ||
    pending.parsed.kinds.has("cherry-pick") ||
    pending.parsed.kinds.has("revert") ||
    pending.parsed.kinds.has("am") ||
    pending.parsed.kinds.has("draft");
  if (hasDirectCommitKind) return false;

  const isMergeOrPull =
    pending.parsed.kinds.has("merge") || pending.parsed.kinds.has("pull");
  const isRebase = pending.parsed.kinds.has("rebase");
  for (const entry of newEntries) {
    if (entry.isAuthored) continue;
    const action = entry.action.trim();
    if (isMergeOrPull && REFLOG_FAST_FORWARD_RE.test(action)) {
      return true;
    }
    if (
      isRebase &&
      /^(?:pull\s+)?(?:--rebase\b[^:]*)?rebase\b[^:]*\((?:finish|abort)\)/i.test(action)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Lists commits authored since `beforeHead` up to `afterHead` while excluding
 * upstream commits introduced by merge, fast-forward merge/pull, or rebase.
 */
export function listAuthoredCommitsSinceBaselineSync(
  dir: string,
  beforeHead: string | undefined,
  afterHead: string,
): string[] {
  const snapshot = readGitReflogSnapshotSync(dir, 120);
  if (snapshot && snapshot.entries.length > 0 && beforeHead) {
    const baseIdx = snapshot.entries.findIndex((e) =>
      isSameCommitSha(e.sha, beforeHead),
    );
    if (baseIdx >= 0) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const entry of snapshot.entries.slice(0, baseIdx).reverse()) {
        if (!entry.isAuthored) continue;
        if (seen.has(entry.sha)) continue;
        seen.add(entry.sha);
        out.push(entry.sha);
      }
      return out;
    }
  }
  if (beforeHead) {
    try {
      const res = spawnSync(
        "git",
        ["-C", dir, "rev-list", "--first-parent", "--reverse", `${beforeHead}..${afterHead}`],
        {
          encoding: "utf8",
          timeout: 1500,
        },
      );
      if (res.status === 0) {
        return (res.stdout ?? "")
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => SHA_RE.test(s));
      }
    } catch {
      // fall through
    }
  }
  return [afterHead];
}

export async function listAuthoredCommitsSinceBaseline(
  dir: string,
  beforeHead: string | undefined,
  afterHead: string,
): Promise<string[]> {
  const snapshot = await readGitReflogSnapshot(dir, 120);
  if (snapshot && snapshot.entries.length > 0 && beforeHead) {
    const baseIdx = snapshot.entries.findIndex((e) =>
      isSameCommitSha(e.sha, beforeHead),
    );
    if (baseIdx >= 0) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const entry of snapshot.entries.slice(0, baseIdx).reverse()) {
        if (!entry.isAuthored) continue;
        if (seen.has(entry.sha)) continue;
        seen.add(entry.sha);
        out.push(entry.sha);
      }
      return out;
    }
  }
  if (beforeHead) {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["-C", dir, "rev-list", "--first-parent", "--reverse", `${beforeHead}..${afterHead}`],
        {
          encoding: "utf8",
          timeout: 1500,
        },
      );
      return (stdout ?? "")
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => SHA_RE.test(s));
    } catch {
      // fall through
    }
  }
  return [afterHead];
}

function scoreMessageMatch(
  entrySubject: string,
  parsed: ParsedGitCommitCommand,
): { readonly score: number; readonly disqualified: boolean } {
  if (parsed.messageHints.length === 0) {
    return { score: 0, disqualified: false };
  }
  const subject = entrySubject.trim().toLowerCase();
  if (!subject) {
    return { score: 0, disqualified: false };
  }
  let best = 0;
  for (const rawHint of parsed.messageHints) {
    const hint = rawHint.trim().toLowerCase();
    if (!hint) continue;
    if (subject === hint) {
      best = Math.max(best, 100);
    } else if (
      hint.length >= 4 &&
      (subject.startsWith(hint) || hint.startsWith(subject))
    ) {
      best = Math.max(best, 80);
    }
  }
  if (best > 0) {
    return { score: best, disqualified: false };
  }
  if (!parsed.hasUnresolvedMessage) {
    return { score: -100, disqualified: true };
  }
  return { score: 0, disqualified: false };
}

function scoreKindMatch(
  entry: GitReflogEntry,
  parsed: ParsedGitCommitCommand,
): { readonly score: number; readonly disqualified: boolean } {
  if (parsed.isEvalFallback) {
    return { score: 10, disqualified: false };
  }
  if (entry.matchedKinds.has("amend") && !parsed.kinds.has("amend")) {
    return { score: -100, disqualified: true };
  }
  let matched = false;
  for (const kind of entry.matchedKinds) {
    if (parsed.kinds.has(kind)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return { score: -100, disqualified: true };
  }
  const exactScore =
    entry.matchedKinds.has("amend") && parsed.kinds.has("amend")
      ? 40
      : entry.matchedKinds.has("rebase") && parsed.kinds.has("rebase")
        ? 35
        : entry.matchedKinds.has("cherry-pick") && parsed.kinds.has("cherry-pick")
          ? 35
          : entry.matchedKinds.has("merge") &&
              (parsed.kinds.has("merge") || parsed.kinds.has("pull"))
            ? 30
            : 20;
  return { score: exactScore, disqualified: false };
}

export type PendingCommitMatchResult =
  | { readonly status: "matched"; readonly candidate: PendingGitCommitObservation }
  | { readonly status: "ambiguous"; readonly candidates: readonly PendingGitCommitObservation[] }
  | { readonly status: "none" };

/**
 * Matches a single newly observed authored reflog entry against active/pending
 * git-commit tool observations in the same git worktree.
 */
export function matchReflogEntryToPending(
  entry: GitReflogEntry,
  candidates: readonly PendingGitCommitObservation[],
): PendingCommitMatchResult {
  if (!entry.isAuthored || candidates.length === 0) {
    return { status: "none" };
  }

  const scored: Array<{
    readonly candidate: PendingGitCommitObservation;
    readonly messageScore: number;
    readonly kindScore: number;
  }> = [];

  for (const candidate of candidates) {
    const kindRes = scoreKindMatch(entry, candidate.parsed);
    if (kindRes.disqualified) continue;
    const msgRes = scoreMessageMatch(entry.subject, candidate.parsed);
    if (msgRes.disqualified) continue;
    scored.push({
      candidate,
      messageScore: msgRes.score,
      kindScore: kindRes.score,
    });
  }

  if (scored.length === 0) return { status: "none" };

  // Prefer strong message-hint matches when present.
  const strongMsg = scored.filter((s) => s.messageScore >= 80);
  const pool = strongMsg.length > 0 ? strongMsg : scored;

  if (pool.length === 1) {
    return { status: "matched", candidate: pool[0]!.candidate };
  }

  // Prefer unique higher kind specificity (e.g. `merge` over `eval` fallback).
  const maxKindScore = Math.max(...pool.map((s) => s.kindScore));
  const topKind = pool.filter((s) => s.kindScore === maxKindScore);
  if (topKind.length === 1) {
    return { status: "matched", candidate: topKind[0]!.candidate };
  }

  // If competing candidates include read-only/verifier roles and exactly one writable author,
  // never misattribute an ambiguous commit to a read-only/verifier teammate.
  const writable = topKind.filter((s) => !s.candidate.isReadOnlyOrVerifier);
  if (writable.length === 1) {
    return { status: "matched", candidate: writable[0]!.candidate };
  }

  return {
    status: "ambiguous",
    candidates: topKind.map((s) => s.candidate),
  };
}
