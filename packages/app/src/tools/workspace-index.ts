import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 15_000;
const MAX_INDEXED_FILES = 50_000;

interface CachedWorkspaceListing {
  readonly rootDir: string;
  readonly files: readonly string[];
  readonly lowerFiles: readonly string[];
  readonly fetchedAt: number;
}

export interface SuffixResolutionResult {
  readonly kind: "exact" | "unique-suffix" | "ambiguous" | "not-found";
  readonly absPath?: string;
  readonly displayPath?: string;
  readonly candidates?: readonly string[];
  readonly suggestions?: readonly string[];
}

function normalizeSlash(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
}

function walkFallback(
  rootDir: string,
  relPrefix: string,
  out: string[],
  includeHidden = false,
): void {
  if (out.length >= MAX_INDEXED_FILES) return;
  const absDir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_INDEXED_FILES) return;
    const name = entry.name;
    if (!includeHidden && name.startsWith(".")) continue;
    if (
      name === "node_modules" ||
      name === ".git" ||
      name === "target" ||
      name === "dist" ||
      name === ".next"
    ) {
      continue;
    }
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    if (entry.isDirectory()) {
      walkFallback(rootDir, rel, out, includeHidden);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function editDistanceBounded(a: string, b: string, maxDist = 4): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const m = a.length;
  const n = b.length;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0]!;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/**
 * Lightweight per-workspace relative file path cache backed by `rg --files`
 * (with pure-Node directory walk fallback when `rg` is unavailable).
 *
 * Powers unique suffix path resolution (`tools/edit-tool.ts` -> `packages/app/src/tools/edit-tool.ts`),
 * typo suggestions on missing files, and fast `glob` matching.
 */
export class WorkspaceFileIndex {
  private readonly cache = new Map<string, CachedWorkspaceListing>();

  async listFiles(
    cwd: string,
    options?: {
      readonly includeHidden?: boolean;
      readonly respectGitignore?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<readonly string[]> {
    const rootDir = path.resolve(cwd);
    const includeHidden = options?.includeHidden === true;
    const respectGitignore = options?.respectGitignore !== false;
    const useCache = !includeHidden && respectGitignore;

    if (useCache) {
      const existing = this.cache.get(rootDir);
      if (existing && Date.now() - existing.fetchedAt < CACHE_TTL_MS) {
        return existing.files;
      }
    }

    let files: string[];
    try {
      const rgArgs = ["--files", "--color=never"];
      if (includeHidden) rgArgs.push("--hidden", "--glob", "!.git/**");
      if (!respectGitignore) rgArgs.push("--no-ignore");
      const { stdout } = await execFileAsync("rg", rgArgs, {
        cwd: rootDir,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        signal: options?.signal,
      });
      files = stdout
        .split(/\r?\n/)
        .map((line) => normalizeSlash(line.trim()))
        .filter((line) => line.length > 0)
        .slice(0, MAX_INDEXED_FILES);
    } catch {
      files = [];
      walkFallback(rootDir, "", files, includeHidden);
    }

    if (useCache) {
      const now = Date.now();
      this.pruneExpired(now);
      if (this.cache.has(rootDir)) {
        this.cache.delete(rootDir);
      } else if (this.cache.size >= 32) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(rootDir, {
        rootDir,
        files,
        lowerFiles: files.map((f) => f.toLowerCase()),
        fetchedAt: now,
      });
    }
    return files;
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.cache.entries()) {
      if (now - entry.fetchedAt >= CACHE_TTL_MS) {
        this.cache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  invalidate(cwd: string): void {
    const resolved = path.resolve(cwd);
    for (const key of this.cache.keys()) {
      if (
        key === resolved ||
        resolved.startsWith(`${key}${path.sep}`) ||
        key.startsWith(`${resolved}${path.sep}`)
      ) {
        this.cache.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }

  /**
   * Resolves a user/model-supplied path against `cwd`:
   * 1. Exact literal path if it exists on disk.
   * 2. Unique workspace suffix match (for relative non-`..` paths) when literal does not exist.
   * 3. Disambiguating candidate list if multiple files share that suffix, or typo suggestions if none match.
   */
  async resolveTargetPath(
    cwd: string,
    rawTarget: string,
    options?: {
      readonly allowSuffixMatch?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<SuffixResolutionResult> {
    const rootDir = path.resolve(cwd);
    const trimmed = rawTarget.trim();
    const absLiteral = path.resolve(rootDir, trimmed);
    const relLiteral = path.relative(rootDir, absLiteral) || ".";
    const displayLiteral = relLiteral.startsWith("..")
      ? absLiteral
      : normalizeSlash(relLiteral);

    if (fs.existsSync(absLiteral)) {
      return {
        kind: "exact",
        absPath: absLiteral,
        displayPath: displayLiteral,
      };
    }

    const normalizedQuery = normalizeSlash(trimmed);
    const canSuffixMatch =
      options?.allowSuffixMatch !== false &&
      !path.isAbsolute(trimmed) &&
      !normalizedQuery.startsWith("..") &&
      normalizedQuery.length > 0;

    if (!canSuffixMatch) {
      return { kind: "not-found" };
    }

    const files = await this.listFiles(rootDir, {
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const lowerQuery = normalizedQuery.toLowerCase();
    const suffixNeedle = `/${lowerQuery}`;

    const exactCaseMatches: string[] = [];
    const caseInsensitiveMatches: string[] = [];

    for (const file of files) {
      if (file === normalizedQuery || file.endsWith(`/${normalizedQuery}`)) {
        exactCaseMatches.push(file);
      } else {
        const lower = file.toLowerCase();
        if (lower === lowerQuery || lower.endsWith(suffixNeedle)) {
          caseInsensitiveMatches.push(file);
        }
      }
    }

    const matches =
      exactCaseMatches.length > 0 ? exactCaseMatches : caseInsensitiveMatches;

    if (matches.length === 1) {
      const matched = matches[0]!;
      return {
        kind: "unique-suffix",
        absPath: path.resolve(rootDir, matched),
        displayPath: matched,
      };
    }

    if (matches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: matches.slice(0, 8),
      };
    }

    // Build close basename suggestions for "File not found" diagnostics
    const queryBase = path.posix.basename(lowerQuery);
    const scored: { readonly file: string; readonly score: number }[] = [];
    for (const file of files) {
      const base = path.posix.basename(file).toLowerCase();
      if (base.includes(queryBase) || queryBase.includes(base)) {
        scored.push({ file, score: 1 });
        continue;
      }
      const dist = editDistanceBounded(queryBase, base, 3);
      if (dist <= 3) {
        scored.push({ file, score: 2 + dist });
      }
    }
    scored.sort((a, b) => a.score - b.score || a.file.localeCompare(b.file));
    const suggestions = scored.slice(0, 5).map((s) => s.file);

    return {
      kind: "not-found",
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  }
}

export const defaultWorkspaceFileIndex = new WorkspaceFileIndex();
