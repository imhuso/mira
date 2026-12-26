import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import type { LayeredConfigService } from "../config/index.ts";

export const RTK_SERVICE_NAME = "rtk";
export const MIN_SUPPORTED_RTK_MINOR = 23;
const REWRITE_TIMEOUT_MS = 2_000;
const GAIN_TIMEOUT_MS = 2_500;
const DEFAULT_GAIN_CACHE_TTL_MS = 15_000;

/**
 * Git subcommands that mutate or discard working-tree state: never rewrite these
 * to `rtk git ...` so Git/worktree safety guards always observe the native `git` call.
 */
const GIT_GUARDED_SUBCOMMAND_RE =
  /\bgit\b[^|;&\n]*\s(checkout|switch|restore|stash|reset|clean)\b/;

const LEADING_RTK_INVOCATION_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*rtk(?:\s|$)/;

export interface RtkExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export type RtkExecRunner = (
  binaryPath: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
  },
) => Promise<RtkExecResult>;

export interface RtkSavingsSummary {
  readonly totalCommands: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly savedTokens: number;
  readonly savingsPct: number;
}

export interface RtkStatusSnapshot {
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly supported: boolean;
  readonly active: boolean;
  readonly disabledByEnv: boolean;
  readonly version: string | null;
  readonly binaryPath: string | null;
  readonly savings: RtkSavingsSummary | null;
  readonly projectSavings?: RtkSavingsSummary | null;
}

export interface RtkRewriteResult {
  readonly command: string;
  readonly rewritten: boolean;
  readonly binDir?: string;
}

/** Per-invocation rtk outcome attached to `bash` tool results as `details.rtk`. */
export interface RtkCommandSavings {
  readonly rewritten: true;
  /** Present only when rtk's local ledger recorded this invocation. */
  readonly savedTokens?: number;
  readonly savingsPct?: number;
}

type SqliteRow = Record<string, unknown>;
type LedgerQuery = (sql: string, params: readonly unknown[]) => SqliteRow[];

/** rtk's tracking database (`[tracking]` in `rtk config`), per platform data dir. */
export function defaultRtkHistoryDbPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "rtk", "history.db");
  }
  if (process.platform === "win32") {
    return path.join(env.APPDATA ?? path.join(homeDir, "AppData", "Roaming"), "rtk", "history.db");
  }
  return path.join(env.XDG_DATA_HOME ?? path.join(homeDir, ".local", "share"), "rtk", "history.db");
}

/** Opens rtk's ledger read-only, runs `run`, closes. Returns null when unreadable. */
function queryRtkLedger<T>(
  dbPath: string,
  run: (query: LedgerQuery) => T,
): T | null {
  if (!fs.existsSync(dbPath)) return null;
  const req = createRequire(import.meta.url);
  try {
    if ("Bun" in globalThis) {
      const { Database } = req("bun:sqlite") as {
        Database: new (
          f: string,
          o?: { readonly?: boolean },
        ) => {
          query(sql: string): { all(...p: unknown[]): SqliteRow[] };
          close(): void;
        };
      };
      const db = new Database(dbPath, { readonly: true });
      try {
        return run((sql, params) => db.query(sql).all(...params));
      } finally {
        db.close();
      }
    }
    const { DatabaseSync } = req("node:sqlite") as {
      DatabaseSync: new (
        f: string,
        o?: { readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(...p: unknown[]): SqliteRow[] };
        close(): void;
      };
    };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return run((sql, params) => db.prepare(sql).all(...params));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function toCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
}

function summarizeLedgerRow(row: SqliteRow | undefined): RtkSavingsSummary {
  const inputTokens = toCount(row?.input);
  const savedTokens = toCount(row?.saved);
  return {
    totalCommands: toCount(row?.commands),
    inputTokens,
    outputTokens: toCount(row?.output),
    savedTokens,
    savingsPct:
      inputTokens > 0 ? Number(((savedTokens / inputTokens) * 100).toFixed(1)) : 0,
  };
}

const GIT_WORKTREE_ROOTS_CACHE_TTL_MS = 30_000;
const gitWorktreeRootsCache = new Map<
  string,
  { readonly at: number; readonly roots: string[] }
>();

/** Main checkout plus every linked worktree of the git repo containing `cwd`. */
export function listGitWorktreeRoots(cwd: string): string[] {
  const resolved = path.resolve(cwd);
  const now = Date.now();
  const cached = gitWorktreeRootsCache.get(resolved);
  if (cached && now - cached.at < GIT_WORKTREE_ROOTS_CACHE_TTL_MS) {
    return cached.roots;
  }
  let result: string[];
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: resolved,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const roots = out
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice("worktree ".length).trim())
      .filter(Boolean);
    result = roots.length > 0 ? roots : [resolved];
  } catch {
    result = [resolved];
  }
  if (gitWorktreeRootsCache.size >= 128) {
    const oldest = gitWorktreeRootsCache.keys().next().value;
    if (oldest !== undefined) gitWorktreeRootsCache.delete(oldest);
  }
  gitWorktreeRootsCache.set(resolved, { at: now, roots: result });
  return result;
}

export interface RtkServiceOptions {
  readonly kernel?: Kernel;
  readonly execRunner?: RtkExecRunner;
  readonly resolveBinaryPath?: () => string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly gainCacheTtlMs?: number;
  /** rtk tracking database; defaults to {@link defaultRtkHistoryDbPath}. */
  readonly historyDbPath?: string;
  /** Worktree roots for project savings; defaults to {@link listGitWorktreeRoots}. */
  readonly resolveProjectRoots?: (cwd: string) => readonly string[];
}

interface BinaryProbeResult {
  readonly binaryPath: string | null;
  readonly version: string | null;
  readonly supported: boolean;
}

export function parseRtkSemver(raw: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
  ];
}

export function isSupportedRtkVersion(version: string | null): boolean {
  if (!version) return false;
  const parsed = parseRtkSemver(version);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > 0 || (major === 0 && minor >= MIN_SUPPORTED_RTK_MINOR);
}

function defaultExecRunner(
  binaryPath: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<RtkExecResult> {
  return new Promise((resolve) => {
    const timeoutMs = options?.timeoutMs ?? REWRITE_TIMEOUT_MS;
    let settled = false;
    const finish = (res: RtkExecResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      const child = execFile(
        binaryPath,
        [...args],
        {
          cwd: options?.cwd,
          env: options?.env ?? process.env,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          signal: options?.signal,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (!err) {
            finish({
              code: 0,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
            });
            return;
          }
          const anyErr = err as NodeJS.ErrnoException & {
            code?: number | string;
            killed?: boolean;
          };
          const numericCode =
            typeof anyErr.code === "number" ? anyErr.code : 127;
          finish({
            code: numericCode,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? anyErr.message ?? ""),
            ...(anyErr.killed ? { timedOut: true } : {}),
          });
        },
      );
      child.on("error", (err) => {
        finish({
          code: 127,
          stdout: "",
          stderr: err.message,
        });
      });
    } catch (err) {
      finish({
        code: 127,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function discoverRtkBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string | null {
  const binNames =
    process.platform === "win32" ? ["rtk.exe", "rtk.cmd", "rtk"] : ["rtk"];

  const rawPath = env.PATH ?? "";
  const pathDirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  const fallbackDirs =
    process.platform === "win32"
      ? [path.join(homeDir, ".cargo", "bin"), path.join(homeDir, ".local", "bin")]
      : [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(homeDir, ".cargo", "bin"),
          path.join(homeDir, ".local", "bin"),
          "/home/linuxbrew/.linuxbrew/bin",
        ];

  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function parseRtkGainJson(raw: string): RtkSavingsSummary | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      summary?: {
        total_commands?: unknown;
        total_input?: unknown;
        total_output?: unknown;
        total_saved?: unknown;
        avg_savings_pct?: unknown;
      };
    };
    const s = parsed?.summary;
    if (!s || typeof s !== "object") return null;
    const totalCommands =
      typeof s.total_commands === "number" && Number.isFinite(s.total_commands)
        ? Math.max(0, Math.floor(s.total_commands))
        : 0;
    const inputTokens =
      typeof s.total_input === "number" && Number.isFinite(s.total_input)
        ? Math.max(0, Math.floor(s.total_input))
        : 0;
    const outputTokens =
      typeof s.total_output === "number" && Number.isFinite(s.total_output)
        ? Math.max(0, Math.floor(s.total_output))
        : 0;
    const savedTokens =
      typeof s.total_saved === "number" && Number.isFinite(s.total_saved)
        ? Math.max(0, Math.floor(s.total_saved))
        : 0;
    const savingsPct =
      typeof s.avg_savings_pct === "number" && Number.isFinite(s.avg_savings_pct)
        ? Math.max(0, Math.min(100, Number(s.avg_savings_pct.toFixed(1))))
        : 0;
    return {
      totalCommands,
      inputTokens,
      outputTokens,
      savedTokens,
      savingsPct,
    };
  } catch {
    return null;
  }
}

export class RtkService {
  private readonly kernel?: Kernel;
  private readonly execRunner: RtkExecRunner;
  private readonly useLedgerForGlobalGain: boolean;
  private readonly resolveBinaryOverride?: () => string | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly gainCacheTtlMs: number;
  private readonly historyDbPath: string;
  private readonly resolveProjectRoots: (cwd: string) => readonly string[];

  private probePromise: Promise<BinaryProbeResult> | null = null;
  private gainCache = new Map<
    string,
    { readonly fetchedAt: number; readonly summary: RtkSavingsSummary | null }
  >();

  constructor(options: RtkServiceOptions = {}) {
    this.kernel = options.kernel;
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.useLedgerForGlobalGain =
      !options.execRunner || Boolean(options.historyDbPath);
    this.resolveBinaryOverride = options.resolveBinaryPath;
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? os.homedir();
    this.gainCacheTtlMs = options.gainCacheTtlMs ?? DEFAULT_GAIN_CACHE_TTL_MS;
    this.historyDbPath =
      options.historyDbPath ?? defaultRtkHistoryDbPath(this.env, this.homeDir);
    this.resolveProjectRoots = options.resolveProjectRoots ?? listGitWorktreeRoots;
  }

  private getConfigService(): LayeredConfigService | undefined {
    return this.kernel?.services.tryGet<LayeredConfigService>("config.layered");
  }

  isEnabled(cwd?: string): boolean {
    const cfg = this.getConfigService();
    if (!cfg) return true;
    return cfg.getEffectiveConfig(cwd).tools.bash.rtk !== false;
  }

  isDisabledByEnv(): boolean {
    return this.env.RTK_DISABLED === "1";
  }

  invalidateCache(): void {
    this.probePromise = null;
    this.gainCache.clear();
  }

  private async probeBinary(forceRefresh = false): Promise<BinaryProbeResult> {
    if (forceRefresh) {
      this.probePromise = null;
    }
    if (this.probePromise) {
      return this.probePromise;
    }

    this.probePromise = (async (): Promise<BinaryProbeResult> => {
      const binaryPath = this.resolveBinaryOverride
        ? this.resolveBinaryOverride()
        : discoverRtkBinaryPath(this.env, this.homeDir);
      if (!binaryPath) {
        return { binaryPath: null, version: null, supported: false };
      }

      const verRes = await this.execRunner(binaryPath, ["--version"], {
        timeoutMs: REWRITE_TIMEOUT_MS,
        env: this.env,
      });
      if (verRes.code !== 0) {
        return { binaryPath: null, version: null, supported: false };
      }

      const parsed = parseRtkSemver(verRes.stdout.replace(/^rtk\s+/i, ""));
      const version = parsed ? parsed.join(".") : verRes.stdout.trim() || null;
      const supported = isSupportedRtkVersion(version);
      return { binaryPath, version, supported };
    })();

    return this.probePromise;
  }

  private async readCachedGain(
    cacheKey: string,
    forceRefresh: boolean | undefined,
    load: () => Promise<RtkSavingsSummary | null>,
  ): Promise<RtkSavingsSummary | null> {
    const now = Date.now();
    if (!forceRefresh && this.gainCacheTtlMs > 0) {
      const cached = this.gainCache.get(cacheKey);
      if (cached && now - cached.fetchedAt < this.gainCacheTtlMs) {
        return cached.summary;
      }
    }
    const summary = await load();
    this.gainCache.set(cacheKey, { fetchedAt: now, summary });
    return summary;
  }

  /**
   * Savings for the repo containing `cwd`, aggregated across the main checkout
   * and all linked worktrees (agent sessions mostly run inside worktrees).
   * Falls back to `rtk gain --project` (cwd prefix only) when the ledger is unreadable.
   */
  private readProjectGain(
    binaryPath: string,
    projectCwd: string,
    forceRefresh?: boolean,
  ): Promise<RtkSavingsSummary | null> {
    const cacheKey = `project:${path.resolve(projectCwd)}`;
    return this.readCachedGain(cacheKey, forceRefresh, async () => {
      const roots = this.resolveProjectRoots(projectCwd);
      const fromLedger = queryRtkLedger(this.historyDbPath, (query) => {
        const where = roots
          .map(() => "(project_path = ? OR project_path LIKE ? ESCAPE '\\')")
          .join(" OR ");
        const params = roots.flatMap((r) => [
          r,
          `${r.replace(/[\\%_]/g, "\\$&")}${path.sep}%`,
        ]);
        return summarizeLedgerRow(
          query(
            `SELECT COUNT(*) AS commands, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(saved_tokens) AS saved FROM commands WHERE ${where}`,
            params,
          )[0],
        );
      });
      if (fromLedger) return fromLedger;
      const res = await this.execRunner(
        binaryPath,
        ["gain", "--project", "--format", "json"],
        { cwd: projectCwd, timeoutMs: GAIN_TIMEOUT_MS, env: this.env },
      );
      return res.code === 0 ? parseRtkGainJson(res.stdout) : null;
    });
  }

  /**
   * Savings rtk recorded for a rewritten command run in `cwd` during
   * [startedAt, endedAt]. Pipelines record one ledger row per rewritten segment.
   */
  readCommandSavings(
    cwd: string,
    startedAt: number,
    endedAt: number,
  ): RtkCommandSavings {
    const row = queryRtkLedger(this.historyDbPath, (query) =>
      query(
        "SELECT COUNT(*) AS commands, SUM(input_tokens) AS input, SUM(saved_tokens) AS saved FROM commands WHERE project_path = ? AND julianday(timestamp) BETWEEN julianday(?) AND julianday(?)",
        [
          path.resolve(cwd),
          new Date(startedAt).toISOString(),
          new Date(endedAt + 1_000).toISOString(),
        ],
      )[0],
    );
    const summary = summarizeLedgerRow(row ?? undefined);
    if (summary.totalCommands === 0) return { rewritten: true };
    return {
      rewritten: true,
      savedTokens: summary.savedTokens,
      savingsPct: summary.savingsPct,
    };
  }

  async getStatus(options?: {
    readonly cwd?: string;
    readonly refresh?: boolean;
  }): Promise<RtkStatusSnapshot> {
    const enabled = this.isEnabled(options?.cwd);
    const disabledByEnv = this.isDisabledByEnv();
    const probe = await this.probeBinary(Boolean(options?.refresh));
    const installed = probe.binaryPath !== null;
    const active = enabled && installed && probe.supported && !disabledByEnv;

    let savings: RtkSavingsSummary | null = null;
    let projectSavings: RtkSavingsSummary | null | undefined;

    if (probe.binaryPath && probe.supported) {
      const validProjectCwd =
        options?.cwd && fs.existsSync(options.cwd) ? options.cwd : undefined;
      const [globalSum, projSum] = await Promise.all([
        this.readCachedGain("global", options?.refresh, async () => {
          const fromLedger = this.useLedgerForGlobalGain
            ? queryRtkLedger(this.historyDbPath, (query) =>
                summarizeLedgerRow(
                  query(
                    "SELECT COUNT(*) AS commands, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(saved_tokens) AS saved FROM commands",
                    [],
                  )[0],
                ),
              )
            : null;
          if (fromLedger) return fromLedger;
          const res = await this.execRunner(
            probe.binaryPath!,
            ["gain", "--format", "json"],
            { timeoutMs: GAIN_TIMEOUT_MS, env: this.env },
          );
          return res.code === 0 ? parseRtkGainJson(res.stdout) : null;
        }),
        validProjectCwd
          ? this.readProjectGain(probe.binaryPath, validProjectCwd, options?.refresh)
          : Promise.resolve(undefined),
      ]);
      savings = globalSum;
      projectSavings = projSum;
    }

    return {
      enabled,
      installed,
      supported: probe.supported,
      active,
      disabledByEnv,
      version: probe.version,
      binaryPath: probe.binaryPath,
      savings,
      ...(projectSavings !== undefined ? { projectSavings } : {}),
    };
  }

  /**
   * Rewrites an agent `bash` tool command through `rtk rewrite` when enabled and
   * supported. Strictly fail-open: returns the original command unchanged on
   * timeout, error, unsupported construct, or guarded git subcommands.
   */
  async rewriteCommand(
    command: string,
    options?: {
      readonly cwd?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<RtkRewriteResult> {
    const trimmed = command.trim();
    if (!trimmed) {
      return { command, rewritten: false };
    }
    if (this.isDisabledByEnv() || !this.isEnabled(options?.cwd)) {
      return { command, rewritten: false };
    }
    if (LEADING_RTK_INVOCATION_RE.test(trimmed)) {
      return { command, rewritten: false };
    }
    if (GIT_GUARDED_SUBCOMMAND_RE.test(command)) {
      return { command, rewritten: false };
    }

    try {
      const probe = await this.probeBinary(false);
      if (!probe.binaryPath || !probe.supported) {
        return { command, rewritten: false };
      }

      const childEnv: NodeJS.ProcessEnv = { ...this.env };
      delete childEnv.RTK_REWRITE_HOST;

      const res = await this.execRunner(
        probe.binaryPath,
        ["rewrite", command],
        {
          cwd:
            options?.cwd && fs.existsSync(options.cwd)
              ? options.cwd
              : undefined,
          timeoutMs: REWRITE_TIMEOUT_MS,
          signal: options?.signal,
          env: childEnv,
        },
      );

      if (res.timedOut || (res.code !== 0 && res.code !== 3)) {
        return { command, rewritten: false };
      }

      const rewritten = res.stdout.trim();
      if (!rewritten || rewritten === trimmed) {
        return { command, rewritten: false };
      }

      return {
        command: rewritten,
        rewritten: true,
        binDir: path.dirname(probe.binaryPath),
      };
    } catch {
      return { command, rewritten: false };
    }
  }
}
