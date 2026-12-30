import {
  getCoreClient,
  useSessionStore,
  type ToolCallItem,
} from "../store/session-store.ts";
import { BoundedCache } from "./bounded-cache.ts";
import { parseFenceInfo } from "./markdown-utils.ts";
import {
  buildCompactPatch,
  extractToolEditInfo,
  toWorkspaceRelativePath,
} from "./tool-display.ts";

export interface GitDiffFileEntry {
  readonly path: string;
  readonly status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  readonly additions: number;
  readonly deletions: number;
  readonly staged?: boolean;
  readonly unstaged?: boolean;
  readonly nonGit?: boolean;
}

export interface GitDiffResult {
  readonly isRepo: boolean;
  readonly files: readonly GitDiffFileEntry[];
  readonly patch: string;
}

export interface WorkspaceReadFileResult {
  readonly exists: boolean;
  readonly resolvedPath?: string;
  readonly binary?: boolean;
  readonly truncated?: boolean;
  readonly reconstructed?: boolean;
  readonly totalLines: number;
  readonly content: string;
}

export interface ParsedDiffLine {
  readonly kind: "hunk" | "add" | "del" | "context";
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly content: string;
}

export interface ParsedDiffContentLine {
  readonly kind: "add" | "del" | "context";
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly content: string;
}

export interface ParsedDiffHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly header: string;
  readonly lines: readonly ParsedDiffContentLine[];
}

export interface ParsedFileDiff {
  readonly path: string;
  readonly lines: readonly ParsedDiffLine[];
  readonly hunks?: readonly ParsedDiffHunk[];
  readonly additions: number;
  readonly deletions: number;
}

export const OPEN_DIFF_EVENT = "mira:open-diff";
export const OPEN_FILE_EVENT = "mira:open-file";

/** 1-based, inclusive line range in a file. */
export interface FileLineRange {
  readonly start: number;
  readonly end: number;
}

export interface OpenFileRequest {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly nonce?: number;
  /** Every range of this file the source message refers to; the viewer steps through them. */
  readonly ranges?: readonly FileLineRange[];
  /** Index in `ranges` to land on first. */
  readonly activeRangeIndex?: number;
}

let openFileNonce = 0;

/** What the code review tab shows. */
export type ReviewView = "changes" | "history";

interface OpenDiffDetail {
  readonly filePath?: string;
  readonly view?: ReviewView;
}

function dispatchOpenDiff(detail: OpenDiffDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenDiffDetail>(OPEN_DIFF_EVENT, { detail }));
}

export function requestOpenDiff(filePath?: string): void {
  dispatchOpenDiff(filePath ? { filePath } : {});
}

export function requestOpenHistory(): void {
  dispatchOpenDiff({ view: "history" });
}

export function onOpenDiffRequest(
  handler: (filePath: string | undefined, view: ReviewView) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<OpenDiffDetail>).detail;
    handler(detail?.filePath, detail?.view ?? "changes");
  };
  window.addEventListener(OPEN_DIFF_EVENT, listener);
  return () => window.removeEventListener(OPEN_DIFF_EVENT, listener);
}

export function requestOpenFile(req: string | OpenFileRequest): void {
  if (typeof window === "undefined") return;
  const parsed: OpenFileRequest =
    typeof req === "string"
      ? (parseFileLocation(req) ?? { path: req })
      : req;
  let cleanPath = parsed.path.trim();
  if (!cleanPath) return;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(cleanPath);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "local") {
      cleanPath = (schemeMatch[2] ?? "").replace(/^\/+/, "");
      if (!cleanPath) return;
    } else if (scheme !== "file") {
      return;
    }
  }
  window.dispatchEvent(
    new CustomEvent<OpenFileRequest>(OPEN_FILE_EVENT, {
      detail: { ...parsed, path: cleanPath, nonce: ++openFileNonce },
    }),
  );
}

export function onOpenFileRequest(
  handler: (req: OpenFileRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: Event) => {
    const detail = (ev as CustomEvent<OpenFileRequest>).detail;
    if (detail?.path) {
      handler(detail);
    }
  };
  window.addEventListener(OPEN_FILE_EVENT, listener);
  return () => window.removeEventListener(OPEN_FILE_EVENT, listener);
}

const CLICKABLE_FILE_EXTS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "jsonl",
  "json5",
  "rs",
  "py",
  "pyi",
  "go",
  "java",
  "kt",
  "kts",
  "groovy",
  "gradle",
  "scala",
  "sbt",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cc",
  "cxx",
  "cs",
  "csproj",
  "sln",
  "rb",
  "php",
  "dart",
  "lua",
  "zig",
  "ex",
  "exs",
  "r",
  "pl",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "vue",
  "svelte",
  "astro",
  "md",
  "mdx",
  "markdown",
  "yml",
  "yaml",
  "toml",
  "ini",
  "properties",
  "env",
  "conf",
  "cfg",
  "sql",
  "sh",
  "zsh",
  "bash",
  "fish",
  "ps1",
  "graphql",
  "gql",
  "proto",
  "prisma",
  "tf",
  "tfvars",
  "hcl",
  "cmake",
  "mk",
  "lock",
  "xml",
  "svg",
  "csv",
  "tsv",
  "txt",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "ico",
]);

const EXACT_CLICKABLE_BASENAMES = new Set([
  "Dockerfile",
  "Makefile",
  "GNUmakefile",
  "CMakeLists.txt",
  "Jenkinsfile",
  "Procfile",
  "Vagrantfile",
  "Brewfile",
  "Gemfile",
  "Rakefile",
  "Podfile",
  "Justfile",
  "LICENSE",
  "gradlew",
  "mvnw",
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".dockerignore",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".env",
]);

/**
 * Parses `file:///abs/path#L10-L25`, `rel/path.ts#L10-25`, or `rel/path.ts:10–25`
 * into a clean `{ path, startLine?, endLine? }`.
 */
export function parseFileLocation(raw: string): OpenFileRequest | null {
  const s = raw.trim();
  if (!s) return null;

  if (s.startsWith("file://")) {
    const withoutScheme = s.slice("file://".length);
    const hashIdx = withoutScheme.indexOf("#");
    const rawPathPart =
      hashIdx !== -1 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
    const frag = hashIdx !== -1 ? withoutScheme.slice(hashIdx + 1) : "";
    let decodedPath = rawPathPart;
    try {
      decodedPath = decodeURIComponent(rawPathPart);
    } catch {
      // Keep undecoded fallback
    }
    const fragMatch = /^L?(\d+)(?:[-–]L?(\d+))?$/i.exec(frag.trim());
    if (fragMatch) {
      const startLine = Number.parseInt(fragMatch[1]!, 10);
      const endLine = fragMatch[2]
        ? Number.parseInt(fragMatch[2], 10)
        : undefined;
      return {
        path: decodedPath,
        ...(startLine > 0 ? { startLine } : {}),
        ...(endLine && endLine >= startLine ? { endLine } : {}),
      };
    }
    return { path: decodedPath };
  }

  // Handle `#L10-L25` or `#L10-25`
  const hashMatch = /^(.+?)#L?(\d+)(?:[-–]L?(\d+))?$/i.exec(s);
  if (hashMatch?.[1]) {
    const startLine = Number.parseInt(hashMatch[2]!, 10);
    const endLine = hashMatch[3]
      ? Number.parseInt(hashMatch[3], 10)
      : undefined;
    return {
      path: hashMatch[1],
      ...(startLine > 0 ? { startLine } : {}),
      ...(endLine && endLine >= startLine ? { endLine } : {}),
    };
  }

  // Handle `:10-25`, `:10–25`, or `:10:4`
  const colonMatch = /^(.+?):(\d+)(?:[-–](\d+)|:\d+)?$/.exec(s);
  if (colonMatch?.[1] && !colonMatch[1].endsWith(":")) {
    const startLine = Number.parseInt(colonMatch[2]!, 10);
    const endLine = colonMatch[3]
      ? Number.parseInt(colonMatch[3], 10)
      : undefined;
    return {
      path: colonMatch[1],
      ...(startLine > 0 ? { startLine } : {}),
      ...(endLine && endLine >= startLine ? { endLine } : {}),
    };
  }

  return { path: s };
}

/**
 * Conservatively detects whether an inline code token (e.g. `packages/app/src/git-service.ts:80`
 * or `ChangedFilesCard.tsx`) refers to a workspace file rather than a CSS class, CLI flag,
 * bare extension (`.tsx`), or JS property (`console.log`).
 */
export function parseInlineCodeFileRef(raw: string): OpenFileRequest | null {
  let trimmed = raw.trim();
  if (!trimmed || trimmed.length > 220) return null;
  if (trimmed.startsWith("@")) {
    trimmed = trimmed.slice(1);
  }
  if (/[\s"'`(){}<>;|$*?=]/.test(trimmed)) {
    return null;
  }
  if (trimmed.includes("://") && !trimmed.startsWith("file://")) {
    return null;
  }
  if (trimmed.startsWith("-")) {
    return null;
  }

  const loc = parseFileLocation(trimmed);
  if (!loc?.path) return null;
  const p = loc.path;

  if (
    p.startsWith(".") &&
    !p.startsWith("./") &&
    !EXACT_CLICKABLE_BASENAMES.has(p) &&
    !/^\.env\.[A-Za-z0-9_.-]+$/.test(p)
  ) {
    return null;
  }

  const base = p.split("/").pop() ?? "";
  if (!base) return null;
  if (
    EXACT_CLICKABLE_BASENAMES.has(base) ||
    /^Dockerfile\.[A-Za-z0-9_.-]+$/.test(base) ||
    /^\.env\.[A-Za-z0-9_.-]+$/.test(base)
  ) {
    return loc;
  }

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return null;
  }
  const stem = base.slice(0, dotIdx);
  const ext = base.slice(dotIdx + 1).toLowerCase();
  const isPathQualifiedLog = ext === "log" && p.includes("/");
  if (!CLICKABLE_FILE_EXTS.has(ext) && !isPathQualifiedLog) {
    return null;
  }
  // Reject object property access lookalikes without slashes unless stem looks like a filename
  if (!p.includes("/") && !/^[a-zA-Z0-9_.-]+$/.test(stem)) {
    return null;
  }
  return loc;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function inferGrammarFromFilePath(filePath: string): string | null {
  const clean = filePath.trim();
  if (!clean) return null;
  const base = (clean.split("/").pop() ?? clean).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) {
    return "dockerfile";
  }
  if (base === "makefile" || base === "gnumakefile") {
    return "make";
  }
  if (base === "cmakelists.txt") {
    return "cmake";
  }
  if (base === "gemfile" || base === "rakefile" || base === "podfile") {
    return "ruby";
  }
  if (base.startsWith(".env")) {
    return "dotenv";
  }
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx === -1 || dotIdx === base.length - 1) {
    return null;
  }
  const ext = base.slice(dotIdx + 1);
  return parseFenceInfo(`language-${ext}`).grammar;
}

export function parseUnifiedDiff(patch: string): readonly ParsedFileDiff[] {
  if (!patch.trim()) {
    return [];
  }

  const rawLines = patch.split(/\r?\n/);
  const files: {
    path: string;
    lines: ParsedDiffLine[];
    hunks: {
      oldStart: number;
      oldCount: number;
      newStart: number;
      newCount: number;
      header: string;
      lines: ParsedDiffContentLine[];
    }[];
    additions: number;
    deletions: number;
  }[] = [];

  let current: (typeof files)[number] | null = null;
  let currentHunk: (typeof files)[number]["hunks"][number] | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const normalizeHeaderPath = (raw: string): string => {
    const trimmed = raw.trim();
    if (trimmed === "/dev/null") return "";
    if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
      return trimmed.slice(2);
    }
    return trimmed;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      currentHunk = null;
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const filePath = match?.[2] ?? match?.[1] ?? line.slice("diff --git ".length);
      current = {
        path: filePath,
        lines: [],
        hunks: [],
        additions: 0,
        deletions: 0,
      };
      files.push(current);
      continue;
    }

    if (!current) {
      continue;
    }

    if (!inHunk) {
      if (line.startsWith("+++ ")) {
        const nextPath = normalizeHeaderPath(line.slice(4));
        if (nextPath) {
          current.path = nextPath;
        }
        continue;
      }
      if (
        line.startsWith("--- ") ||
        line.startsWith("index ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("similarity index ") ||
        line.startsWith("rename from ") ||
        line.startsWith("rename to ") ||
        line.startsWith("Binary files ")
      ) {
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      const oldCount =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      const newCount =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      current.lines.push({
        kind: "hunk",
        content: line,
      });
      currentHunk = {
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        header: line,
        lines: [],
      };
      current.hunks.push(currentHunk);
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    if (line.startsWith("+")) {
      current.additions++;
      const entry: ParsedDiffContentLine = {
        kind: "add",
        newLine: newLine++,
        content: line.slice(1),
      };
      current.lines.push(entry);
      currentHunk?.lines.push(entry);
    } else if (line.startsWith("-")) {
      current.deletions++;
      const entry: ParsedDiffContentLine = {
        kind: "del",
        oldLine: oldLine++,
        content: line.slice(1),
      };
      current.lines.push(entry);
      currentHunk?.lines.push(entry);
    } else if (line.startsWith(" ")) {
      const entry: ParsedDiffContentLine = {
        kind: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        content: line.slice(1),
      };
      current.lines.push(entry);
      currentHunk?.lines.push(entry);
    }
  }

  return files;
}

function isFixtureMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("fixture") === "demo"
  );
}

const FIXTURE_DIFF: GitDiffResult = {
  isRepo: true,
  files: [
    { path: "packages/kernel/src/kernel.ts", status: "modified", additions: 4, deletions: 1 },
    { path: "packages/app/src/session-service.ts", status: "modified", additions: 2, deletions: 0 },
  ],
  patch: [
    "diff --git a/packages/kernel/src/kernel.ts b/packages/kernel/src/kernel.ts",
    "--- a/packages/kernel/src/kernel.ts",
    "+++ b/packages/kernel/src/kernel.ts",
    "@@ -230,4 +230,7 @@ export class Kernel {",
    "   reconcile(): Promise<void> {",
    "-    return this.runReconcile();",
    "+    return this.enqueueLifecycle(() => this.runReconcile());",
    "+  }",
    "+",
    "+  dispose(): Promise<void> {",
    "+    return this.enqueueLifecycle(() => this.runDispose());",
    "   }",
    "diff --git a/packages/app/src/session-service.ts b/packages/app/src/session-service.ts",
    "--- a/packages/app/src/session-service.ts",
    "+++ b/packages/app/src/session-service.ts",
    "@@ -160,2 +160,4 @@ export class SessionService {",
    "   async hydrateFromStore(): Promise<void> {",
    "+    const store = this.getStore();",
    "+    if (!store) return;",
  ].join("\n"),
};

export async function fetchGitDiff(
  cwd: string,
  options?: {
    readonly path?: string;
    readonly staged?: boolean;
    readonly sessionId?: string;
  },
): Promise<GitDiffResult> {
  if (isFixtureMode()) {
    if (options?.path) {
      return {
        isRepo: true,
        files: FIXTURE_DIFF.files.filter((f) => f.path === options.path),
        patch: FIXTURE_DIFF.patch,
      };
    }
    return FIXTURE_DIFF;
  }

  try {
    return await getCoreClient().query<
      { cwd: string; path?: string; staged?: boolean; sessionId?: string },
      GitDiffResult
    >({
      name: "git.diff",
      params: {
        cwd,
        ...(options?.path ? { path: options.path } : {}),
        ...(options?.staged !== undefined ? { staged: options.staged } : {}),
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      },
    });
  } catch {
    return { isRepo: false, files: [], patch: "" };
  }
}

export async function stageGitChanges(
  cwd: string,
  paths?: readonly string[],
): Promise<void> {
  if (isFixtureMode()) return;
  await getCoreClient().dispatch({
    name: "git.stage",
    payload: {
      cwd,
      ...(paths && paths.length > 0 ? { paths } : {}),
    },
  });
}

export async function unstageGitChanges(
  cwd: string,
  paths?: readonly string[],
): Promise<void> {
  if (isFixtureMode()) return;
  await getCoreClient().dispatch({
    name: "git.unstage",
    payload: {
      cwd,
      ...(paths && paths.length > 0 ? { paths } : {}),
    },
  });
}

export async function discardGitChanges(
  cwd: string,
  options: { readonly paths?: readonly string[]; readonly all?: boolean },
): Promise<void> {
  if (isFixtureMode()) return;
  await getCoreClient().dispatch({
    name: "git.discard",
    payload: {
      cwd,
      ...(options.paths && options.paths.length > 0
        ? { paths: options.paths }
        : {}),
      ...(options.all ? { all: true } : {}),
    },
  });
}

export async function commitGitChanges(
  cwd: string,
  options: { readonly message: string; readonly stageAll?: boolean },
): Promise<{ readonly commit: string; readonly message: string }> {
  if (isFixtureMode()) {
    return { commit: "demo123", message: options.message };
  }
  return getCoreClient().dispatch<
    { cwd: string; message: string; stageAll?: boolean },
    { commit: string; message: string }
  >({
    name: "git.commit",
    payload: {
      cwd,
      message: options.message,
      ...(options.stageAll ? { stageAll: true } : {}),
    },
  });
}

export async function checkoutGitBranch(
  cwd: string,
  branch: string,
  create = false,
): Promise<void> {
  if (isFixtureMode()) return;
  await getCoreClient().dispatch({
    name: "git.checkout",
    payload: {
      cwd,
      branch,
      ...(create ? { create: true } : {}),
    },
  });
}

const MAX_WORKSPACE_FILES_CACHE_ENTRIES = 16;
const MAX_WORKSPACE_FILES_TOTAL_PATHS = 32_000;
const MAX_PATH_RESOLUTION_CACHE_ENTRIES = 512;
const workspaceFilesCache = new BoundedCache<string, Promise<readonly string[]>>({
  maxCost: MAX_WORKSPACE_FILES_CACHE_ENTRIES,
  maxEntries: MAX_WORKSPACE_FILES_CACHE_ENTRIES,
});
const workspaceFilesSyncCache = new BoundedCache<string, readonly string[]>({
  maxCost: MAX_WORKSPACE_FILES_TOTAL_PATHS,
  maxEntries: MAX_WORKSPACE_FILES_CACHE_ENTRIES,
});
const pathResolutionCache = new BoundedCache<string, string>({
  maxCost: MAX_PATH_RESOLUTION_CACHE_ENTRIES,
  maxEntries: MAX_PATH_RESOLUTION_CACHE_ENTRIES,
});
const MAX_FILE_CACHE_ENTRIES = 64;
/** Approximate retained source characters across cached workspace files. */
const MAX_FILE_CACHE_CHARS = 2_000_000;
const fileContentCache = new BoundedCache<string, WorkspaceReadFileResult>({
  maxCost: MAX_FILE_CACHE_CHARS,
  maxEntries: MAX_FILE_CACHE_ENTRIES,
});
const fileInflightCache = new Map<string, Promise<WorkspaceReadFileResult>>();

function makeFileCacheKey(cwd: string, filePath: string): string {
  return `${cwd.replace(/\/+$/, "")}\0${filePath.replace(/^\.\//, "")}`;
}

function rememberFileCache(key: string, value: WorkspaceReadFileResult): void {
  fileContentCache.set(key, value, value.content.length);
}

export function getCachedWorkspaceFile(
  cwd: string,
  filePath: string,
): WorkspaceReadFileResult | undefined {
  if (!cwd || cwd === "." || !filePath) return undefined;
  return fileContentCache.get(makeFileCacheKey(cwd, filePath));
}

export function invalidateWorkspaceFileCache(filePath?: string): void {
  if (!filePath) {
    fileContentCache.clear();
    fileInflightCache.clear();
    workspaceFilesCache.clear();
    workspaceFilesSyncCache.clear();
    pathResolutionCache.clear();
    return;
  }
  const clean = filePath.trim().replace(/^\.\//, "");
  for (const key of [...fileContentCache.keys()]) {
    const sep = key.indexOf("\0");
    const rel = sep !== -1 ? key.slice(sep + 1) : key;
    if (
      rel === clean ||
      clean.endsWith(`/${rel}`) ||
      rel.endsWith(`/${clean}`)
    ) {
      fileContentCache.delete(key);
    }
  }
}

export async function fetchWorkspaceFilesList(
  cwd: string,
): Promise<readonly string[]> {
  if (!cwd || cwd === "." || isFixtureMode()) {
    return [];
  }
  const cleanCwd = cwd.replace(/\/+$/, "");
  const syncHit = workspaceFilesSyncCache.get(cleanCwd);
  if (syncHit) {
    return syncHit;
  }
  const cached = workspaceFilesCache.get(cleanCwd);
  if (cached) {
    return cached;
  }
  const req = getCoreClient()
    .query<{ cwd: string; limit?: number }, { files: readonly string[] }>({
      name: "workspace.files",
      params: { cwd: cleanCwd, limit: 2000 },
    })
    .then((res) => {
      const list = res.files ?? [];
      workspaceFilesSyncCache.set(cleanCwd, list, Math.max(1, list.length));
      return list;
    })
    .catch(() => [] as readonly string[])
    .finally(() => {
      if (workspaceFilesCache.peek(cleanCwd) === req) {
        workspaceFilesCache.delete(cleanCwd);
      }
    });
  workspaceFilesCache.set(cleanCwd, req, 1);
  return req;
}

export function normalizeCandidateAgainstRoots(
  rawPath: string,
  cwd?: string,
  projectCwd?: string,
): { root: string; relPath: string } | null {
  const cleanRaw = rawPath.trim().replace(/^\.\//, "");
  if (!cleanRaw) return null;

  const roots = [cwd, projectCwd]
    .filter((r): r is string => Boolean(r && r !== "."))
    .map((r) => r.replace(/\/+$/, ""));

  if (roots.length === 0) return null;

  for (const root of roots) {
    if (cleanRaw.startsWith(`${root}/`)) {
      return { root, relPath: cleanRaw.slice(root.length + 1) };
    }
  }

  if (!cleanRaw.startsWith("/")) {
    return { root: roots[0]!, relPath: cleanRaw };
  }

  const parts = cleanRaw.split("/").filter(Boolean);
  const tail = parts.slice(-4).join("/");
  return { root: roots[0]!, relPath: tail || cleanRaw };
}

export function getCachedResolvedWorkspaceFile(
  rawPath: string,
  cwd?: string,
  projectCwd?: string,
): { resolvedPath: string; result: WorkspaceReadFileResult } | undefined {
  const cleanRaw = rawPath.trim().replace(/^\.\//, "");
  const roots = [cwd, projectCwd]
    .filter((r): r is string => Boolean(r && r !== "."))
    .map((r) => r.replace(/\/+$/, ""));
  if (cleanRaw.startsWith("/") && roots[0]) {
    const directResKey = makeFileCacheKey(roots[0], cleanRaw);
    const mappedDirect = pathResolutionCache.get(directResKey) ?? cleanRaw;
    const directHit = getCachedWorkspaceFile(roots[0], mappedDirect);
    if (directHit) {
      return { resolvedPath: mappedDirect, result: directHit };
    }
  }

  const candidates: Array<{ root: string; relPath: string }> = [];
  const primary = normalizeCandidateAgainstRoots(rawPath, cwd, projectCwd);
  if (primary) {
    candidates.push(primary);
  }
  const cleanProject = projectCwd?.trim().replace(/\/+$/, "");
  if (cleanProject && cleanProject !== "." && primary && primary.root !== cleanProject) {
    const secondary = normalizeCandidateAgainstRoots(rawPath, cleanProject);
    if (secondary) {
      candidates.push(secondary);
    }
  }
  for (const norm of candidates) {
    const resKey = makeFileCacheKey(norm.root, norm.relPath);
    const mappedRel = pathResolutionCache.get(resKey) ?? norm.relPath;
    const hit = getCachedWorkspaceFile(norm.root, mappedRel);
    if (hit) {
      return { resolvedPath: mappedRel, result: hit };
    }
  }
  return undefined;
}

const workspaceFileSearchCache = new Map<string, Promise<readonly string[]>>();

async function searchWorkspaceFiles(
  cwd: string,
  query: string,
  limit = 20,
): Promise<readonly string[]> {
  const cleanCwd = cwd.replace(/\/+$/, "");
  const cleanQuery = query.trim();
  if (!cleanCwd || cleanCwd === "." || !cleanQuery || isFixtureMode()) {
    return [];
  }
  const cacheKey = `${cleanCwd}\0${cleanQuery}\0${limit}`;
  const cached = workspaceFileSearchCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const req = getCoreClient()
    .query<
      { cwd: string; query: string; limit: number },
      { files: readonly string[] }
    >({
      name: "workspace.files",
      params: { cwd: cleanCwd, query: cleanQuery, limit },
    })
    .then((res) => res.files ?? [])
    .catch(() => {
      workspaceFileSearchCache.delete(cacheKey);
      return [] as readonly string[];
    });
  workspaceFileSearchCache.set(cacheKey, req);
  if (workspaceFileSearchCache.size > 200) {
    const oldest = workspaceFileSearchCache.keys().next().value;
    if (oldest) workspaceFileSearchCache.delete(oldest);
  }
  return req;
}

function pickBestPathMatch(
  candidates: readonly string[],
  relPath: string,
  baseOnly: string,
): string | undefined {
  const lowerRel = relPath.toLowerCase();
  const lowerBase = baseOnly.toLowerCase();
  return (
    candidates.find((f) => f === relPath || f.endsWith(`/${relPath}`)) ??
    candidates.find((f) => {
      const l = f.toLowerCase();
      return l === lowerRel || l.endsWith(`/${lowerRel}`);
    }) ??
    (baseOnly
      ? candidates.find((f) => f === baseOnly || f.endsWith(`/${baseOnly}`)) ??
        candidates.find((f) => {
          const l = f.toLowerCase();
          return l === lowerBase || l.endsWith(`/${lowerBase}`);
        })
      : undefined)
  );
}

const warmedIndexCwds = new Set<string>();

/**
 * Warms Core's in-memory O(1) workspace file index in the background when
 * opening an issue detail view, so the very first file click resolves in <1ms.
 */
export function warmWorkspaceFileIndex(cwd?: string): void {
  if (!cwd || cwd === "." || isFixtureMode()) return;
  const cleanCwd = cwd.trim().replace(/\/+$/, "");
  if (!cleanCwd || warmedIndexCwds.has(cleanCwd)) return;
  warmedIndexCwds.add(cleanCwd);
  void getCoreClient()
    .query<{ cwd: string; limit: number }, { files: readonly string[] }>({
      name: "workspace.files",
      params: { cwd: cleanCwd, limit: 1 },
    })
    .catch(() => {
      warmedIndexCwds.delete(cleanCwd);
    });
}

async function resolveInRoot(
  root: string,
  relPath: string,
  options?: { readonly force?: boolean; readonly sessionId?: string },
): Promise<{ resolvedPath: string; result: WorkspaceReadFileResult }> {
  const resKey = makeFileCacheKey(root, relPath);
  let effectiveRel = pathResolutionCache.get(resKey) ?? relPath;
  let res = await fetchWorkspaceFile(root, effectiveRel, {
    ...options,
    resolve: true,
  });

  if (res.exists && res.resolvedPath) {
    effectiveRel = res.resolvedPath;
  }

  if (!res.exists) {
    const baseOnly = relPath.split("/").pop() ?? "";
    const queried = await searchWorkspaceFiles(root, relPath, 20);
    let bestMatch = pickBestPathMatch(queried, relPath, baseOnly);

    if (!bestMatch && baseOnly && baseOnly !== relPath) {
      const baseQueried = await searchWorkspaceFiles(root, baseOnly, 20);
      bestMatch = pickBestPathMatch(baseQueried, relPath, baseOnly);
    }

    if (!bestMatch) {
      // Fallback for older Core instances that do not yet support `query` filtering.
      const allFiles = await fetchWorkspaceFilesList(root);
      bestMatch = pickBestPathMatch(allFiles, relPath, baseOnly);
    }

    if (bestMatch && bestMatch !== effectiveRel) {
      effectiveRel = bestMatch;
      res = await fetchWorkspaceFile(root, effectiveRel, options);
    }
  }

  if (res.exists) {
    pathResolutionCache.set(resKey, effectiveRel, 1);
    rememberFileCache(makeFileCacheKey(root, effectiveRel), res);
  }
  return { resolvedPath: effectiveRel, result: res };
}

export async function resolveAndFetchWorkspaceFile(
  rawPath: string,
  cwd?: string,
  projectCwd?: string,
  options?: { readonly force?: boolean; readonly sessionId?: string },
): Promise<{
  resolvedPath: string;
  result: WorkspaceReadFileResult;
} | null> {
  const effectiveSessionId =
    options?.sessionId ??
    useSessionStore.getState().activeSessionId ??
    undefined;
  const mergedOpts = {
    ...(options?.force ? { force: true } : {}),
    ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
  };

  // If `rawPath` is an absolute path outside `cwd`/`projectCwd` (e.g. `/tmp/qa-1.md` or a
  // cleaned-up worktree path), try session-authorized direct lookup before stripping segments.
  const cleanRaw = rawPath.trim().replace(/^\.\//, "");
  const roots = [cwd, projectCwd]
    .filter((r): r is string => Boolean(r && r !== "."))
    .map((r) => r.replace(/\/+$/, ""));
  const isInsideAnyRoot = roots.some(
    (r) => cleanRaw === r || cleanRaw.startsWith(`${r}/`),
  );
  if (cleanRaw.startsWith("/") && !isInsideAnyRoot && roots[0] && effectiveSessionId) {
    const directRes = await fetchWorkspaceFile(roots[0], cleanRaw, {
      ...mergedOpts,
      resolve: true,
    });
    if (directRes.exists) {
      const resolvedPath = directRes.resolvedPath ?? cleanRaw;
      pathResolutionCache.set(makeFileCacheKey(roots[0], cleanRaw), resolvedPath, 1);
      rememberFileCache(makeFileCacheKey(roots[0], resolvedPath), directRes);
      return { resolvedPath, result: directRes };
    }
  }

  const norm = normalizeCandidateAgainstRoots(rawPath, cwd, projectCwd);
  if (!norm) return null;

  const first = await resolveInRoot(norm.root, norm.relPath, mergedOpts);
  if (first.result.exists) {
    return first;
  }

  const cleanProject = projectCwd?.trim().replace(/\/+$/, "");
  if (cleanProject && cleanProject !== "." && cleanProject !== norm.root) {
    const fallbackNorm = normalizeCandidateAgainstRoots(rawPath, cleanProject);
    if (fallbackNorm) {
      const second = await resolveInRoot(
        fallbackNorm.root,
        fallbackNorm.relPath,
        mergedOpts,
      );
      if (second.result.exists) {
        return second;
      }
    }
  }

  return first;
}

export async function fetchWorkspaceFile(
  cwd: string,
  filePath: string,
  options?: {
    readonly force?: boolean;
    readonly resolve?: boolean;
    readonly sessionId?: string;
  },
): Promise<WorkspaceReadFileResult> {
  if (!cwd || cwd === "." || !filePath || isFixtureMode()) {
    return { exists: false, totalLines: 0, content: "" };
  }
  const key = makeFileCacheKey(cwd, filePath);
  if (!options?.force) {
    const hit = fileContentCache.get(key);
    if (hit) {
      return hit;
    }
    const inflight = fileInflightCache.get(key);
    if (inflight) {
      return inflight;
    }
  }

  const effectiveSessionId =
    options?.sessionId ??
    useSessionStore.getState().activeSessionId ??
    undefined;

  const req = getCoreClient()
    .query<
      { cwd: string; path: string; resolve?: boolean; sessionId?: string },
      WorkspaceReadFileResult
    >({
      name: "workspace.readFile",
      params: {
        cwd,
        path: filePath,
        ...(options?.resolve ? { resolve: true } : {}),
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      },
    })
    .then((res) => {
      if (res.exists) {
        rememberFileCache(key, res);
        if (res.resolvedPath && res.resolvedPath !== filePath) {
          rememberFileCache(makeFileCacheKey(cwd, res.resolvedPath), res);
        }
      }
      return res;
    })
    .catch(() => ({ exists: false, totalLines: 0, content: "" }))
    .finally(() => {
      fileInflightCache.delete(key);
    });

  fileInflightCache.set(key, req);
  return req;
}

export function prefetchWorkspaceFile(
  rawPath: string,
  cwd?: string,
  projectCwd?: string,
  sessionId?: string,
): void {
  if (!rawPath || isFixtureMode()) return;
  const parsed = parseFileLocation(rawPath);
  let cleanPath = (parsed ? parsed.path : rawPath).trim();
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(cleanPath);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "local") {
      cleanPath = (schemeMatch[2] ?? "").replace(/^\/+/, "");
    } else if (scheme !== "file") {
      return;
    }
  }
  if (!cleanPath) return;
  void import("./codemirror-setup.ts")
    .then((m) => m.loadCmLanguageSupportAsync(cleanPath))
    .catch(() => {});
  void resolveAndFetchWorkspaceFile(
    cleanPath,
    cwd,
    projectCwd,
    sessionId ? { sessionId } : undefined,
  );
}

/**
 * Fallback diff synthesizer from session tool calls (`edit` / `write` / `multiedit`)
 * when a modified file was already committed in git or is outside git tracking.
 */
export function synthesizeDiffFromToolCalls(
  targetPath: string,
  toolCalls: readonly ToolCallItem[],
  cwd?: string,
): ParsedFileDiff | undefined {
  const normTarget = toWorkspaceRelativePath(targetPath, cwd);
  const hunks: ParsedDiffHunk[] = [];
  const allLines: ParsedDiffLine[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  const pushPatch = (oldText: string, newText: string) => {
    const patch = buildCompactPatch(oldText, newText);
    if (patch.lines.length === 0) return;
    let oldNo = 1;
    let newNo = 1;
    const hunkLines: ParsedDiffContentLine[] = [];
    const header = `@@ -1,${Math.max(1, patch.deletions)} +1,${Math.max(1, patch.additions)} @@`;
    allLines.push({ kind: "hunk", content: header });
    for (const pl of patch.lines) {
      if (pl.kind === "skip") {
        continue;
      }
      if (pl.kind === "add") {
        totalAdditions++;
        const entry: ParsedDiffContentLine = {
          kind: "add",
          newLine: newNo++,
          content: pl.content,
        };
        hunkLines.push(entry);
        allLines.push(entry);
      } else if (pl.kind === "del") {
        totalDeletions++;
        const entry: ParsedDiffContentLine = {
          kind: "del",
          oldLine: oldNo++,
          content: pl.content,
        };
        hunkLines.push(entry);
        allLines.push(entry);
      } else {
        const entry: ParsedDiffContentLine = {
          kind: "context",
          oldLine: oldNo++,
          newLine: newNo++,
          content: pl.content,
        };
        hunkLines.push(entry);
        allLines.push(entry);
      }
    }
    hunks.push({
      oldStart: 1,
      oldCount: oldNo - 1,
      newStart: 1,
      newCount: newNo - 1,
      header,
      lines: hunkLines,
    });
  };

  let latestFullWrite: string | null = null;
  const pendingPairs: Array<{ oldStr: string; newStr: string }> = [];
  const fallbackInlineLines: Array<{ kind: "add" | "del" | "ctx"; content: string }> = [];

  for (const tc of toolCalls) {
    if (tc.status === "error") continue;
    const editInfo = extractToolEditInfo(tc.name, tc.input);
    const inp =
      tc.input && typeof tc.input === "object" && !Array.isArray(tc.input)
        ? (tc.input as Record<string, unknown>)
        : null;
    const rawPath =
      editInfo?.filePath ??
      (inp &&
        ((typeof inp.path === "string" && inp.path) ||
          (typeof inp.file_path === "string" && inp.file_path) ||
          (typeof inp.filePath === "string" && inp.filePath))) ??
      "";
    if (!rawPath) continue;
    const rel = toWorkspaceRelativePath(rawPath, cwd);
    const matches =
      rel === normTarget ||
      rawPath === targetPath ||
      normTarget.endsWith(`/${rel}`) ||
      rel.endsWith(`/${normTarget}`);
    if (!matches) continue;

    if (editInfo?.isFullWrite && inp) {
      const fullContent =
        typeof inp.content === "string"
          ? inp.content
          : typeof inp.Content === "string"
            ? inp.Content
            : null;
      if (fullContent !== null) {
        latestFullWrite = fullContent;
        pendingPairs.length = 0;
        fallbackInlineLines.length = 0;
        continue;
      }
    }

    if (inp) {
      if (Array.isArray(inp.edits)) {
        let handledPair = false;
        for (const ed of inp.edits) {
          if (!ed || typeof ed !== "object") continue;
          const rec = ed as Record<string, unknown>;
          const o =
            typeof rec.oldText === "string"
              ? rec.oldText
              : typeof rec.old_string === "string"
                ? rec.old_string
                : typeof rec.Target === "string"
                  ? rec.Target
                  : null;
          const n =
            typeof rec.newText === "string"
              ? rec.newText
              : typeof rec.new_string === "string"
                ? rec.new_string
                : typeof rec.Replacement === "string"
                  ? rec.Replacement
                  : null;
          if (o !== null && n !== null) {
            handledPair = true;
            if (
              latestFullWrite !== null &&
              o.length > 0 &&
              latestFullWrite.includes(o)
            ) {
              latestFullWrite = latestFullWrite.replace(o, n);
            } else {
              pendingPairs.push({ oldStr: o, newStr: n });
            }
          }
        }
        if (handledPair) continue;
      }

      const oldStr =
        typeof inp.oldText === "string"
          ? inp.oldText
          : typeof inp.old_string === "string"
            ? inp.old_string
            : typeof inp.Target === "string"
              ? inp.Target
              : undefined;
      const newStr =
        typeof inp.newText === "string"
          ? inp.newText
          : typeof inp.new_string === "string"
            ? inp.new_string
            : typeof inp.Replacement === "string"
              ? inp.Replacement
              : typeof inp.content === "string"
                ? inp.content
                : typeof inp.Content === "string"
                  ? inp.Content
                  : undefined;
      if (newStr !== undefined) {
        if (
          latestFullWrite !== null &&
          oldStr &&
          latestFullWrite.includes(oldStr)
        ) {
          latestFullWrite = latestFullWrite.replace(oldStr, newStr);
        } else {
          pendingPairs.push({ oldStr: oldStr ?? "", newStr });
        }
        continue;
      }
    }

    if (editInfo && editInfo.lines.length > 0) {
      for (const ln of editInfo.lines) {
        if (ln.kind === "add" || ln.kind === "del" || ln.kind === "ctx") {
          fallbackInlineLines.push({ kind: ln.kind, content: ln.content });
        }
      }
    }
  }

  if (latestFullWrite !== null) {
    pushPatch("", latestFullWrite);
  }
  for (const pair of pendingPairs) {
    pushPatch(pair.oldStr, pair.newStr);
  }
  if (hunks.length === 0 && fallbackInlineLines.length > 0) {
    let oldNo = 1;
    let newNo = 1;
    const hunkLines: ParsedDiffContentLine[] = [];
    for (const ln of fallbackInlineLines) {
      if (ln.kind === "add") {
        totalAdditions++;
        const entry: ParsedDiffContentLine = {
          kind: "add",
          newLine: newNo++,
          content: ln.content,
        };
        hunkLines.push(entry);
        allLines.push(entry);
      } else if (ln.kind === "del") {
        totalDeletions++;
        const entry: ParsedDiffContentLine = {
          kind: "del",
          oldLine: oldNo++,
          content: ln.content,
        };
        hunkLines.push(entry);
        allLines.push(entry);
      } else {
        const entry: ParsedDiffContentLine = {
          kind: "context",
          oldLine: oldNo++,
          newLine: newNo++,
          content: ln.content,
        };
        hunkLines.push(entry);
        allLines.push(entry);
      }
    }
    const header = `@@ -1,${Math.max(1, oldNo - 1)} +1,${Math.max(1, newNo - 1)} @@`;
    allLines.unshift({ kind: "hunk", content: header });
    hunks.push({
      oldStart: 1,
      oldCount: oldNo - 1,
      newStart: 1,
      newCount: newNo - 1,
      header,
      lines: hunkLines,
    });
  }

  if (hunks.length === 0) return undefined;
  return {
    path: normTarget,
    lines: allLines,
    hunks,
    additions: totalAdditions,
    deletions: totalDeletions,
  };
}
