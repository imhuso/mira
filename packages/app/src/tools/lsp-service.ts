import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_LSP_SERVER_POINT,
  type FileWriteDiagnosticItem,
  type LspServerSpec,
  type MutatedFileRecord,
} from "@mira/tool-api";
import type { LayeredConfigService } from "../config/layered-config-service.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import { commitFileMutations, type StagedFileMutation } from "./file-pipeline.ts";
import {
  lineColToOffset,
  offsetToLineCol,
  type TsWorkerActionParams,
  type TsWorkerActionResult,
  type TsWorkerDiagnosticsParams,
  type TsWorkerDiagnosticsResult,
  type TsWorkerResponse,
} from "./ts-lsp-worker.ts";

export { lineColToOffset, offsetToLineCol };

export interface ToolsLspConfig {
  readonly enabled: boolean;
  readonly idleTimeoutSec: number;
  readonly servers: Readonly<Record<string, Omit<LspServerSpec, "id">>>;
}

export const DEFAULT_TOOLS_LSP_CONFIG: ToolsLspConfig = {
  enabled: true,
  idleTimeoutSec: 300,
  servers: {},
};

export const BUILTIN_STDIO_LSP_SERVERS: readonly LspServerSpec[] = [
  {
    id: "rust-analyzer",
    label: "Rust Analyzer",
    languageId: "rust",
    extensions: [".rs"],
    command: "rust-analyzer",
    args: [],
    rootMarkers: ["Cargo.toml"],
  },
  {
    id: "basedpyright",
    label: "BasedPyright (Python)",
    languageId: "python",
    extensions: [".py", ".pyi"],
    command: "basedpyright-langserver",
    args: ["--stdio"],
    rootMarkers: ["pyproject.toml", "pyrightconfig.json", "setup.py"],
  },
  {
    id: "pyright",
    label: "Pyright (Python)",
    languageId: "python",
    extensions: [".py", ".pyi"],
    command: "pyright-langserver",
    args: ["--stdio"],
    rootMarkers: ["pyproject.toml", "pyrightconfig.json", "setup.py"],
  },
  {
    id: "gopls",
    label: "gopls (Go)",
    languageId: "go",
    extensions: [".go"],
    command: "gopls",
    args: [],
    rootMarkers: ["go.mod", "go.work"],
  },
];

const TS_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
]);

const binaryAvailabilityCache = new Map<
  string,
  { readonly ok: boolean; readonly pathEnv: string }
>();

function resolveExecutableOnPath(cmd: string): string | null {
  const g = globalThis as {
    readonly Bun?: { readonly which?: (bin: string) => string | null };
  };
  if (typeof g.Bun?.which === "function") {
    return g.Bun.which(cmd);
  }
  const pathEnv = process.env.PATH ?? "";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${cmd}${ext}`);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== "win32") {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function isCommandOnPath(cmd: string): boolean {
  if (path.isAbsolute(cmd)) {
    return fs.existsSync(cmd);
  }
  const pathEnv = process.env.PATH ?? "";
  const cached = binaryAvailabilityCache.get(cmd);
  if (cached !== undefined && cached.pathEnv === pathEnv) return cached.ok;
  const ok = resolveExecutableOnPath(cmd) !== null;
  binaryAvailabilityCache.set(cmd, { ok, pathEnv });
  return ok;
}

export function readEffectiveLspConfig(
  kernel: Kernel | undefined,
  cwd?: string,
): ToolsLspConfig {
  if (!kernel) return DEFAULT_TOOLS_LSP_CONFIG;

  const layered = kernel.services.tryGet<LayeredConfigService>("config.layered");
  if (layered) {
    try {
      const resolved = layered.getEffectiveConfig(cwd);
      if (resolved.tools?.lsp) {
        const raw = resolved.tools.lsp;
        return {
          enabled:
            typeof raw.enabled === "boolean"
              ? raw.enabled
              : DEFAULT_TOOLS_LSP_CONFIG.enabled,
          idleTimeoutSec:
            typeof raw.idleTimeoutSec === "number" && raw.idleTimeoutSec > 0
              ? raw.idleTimeoutSec
              : DEFAULT_TOOLS_LSP_CONFIG.idleTimeoutSec,
          servers: raw.servers ?? {},
        };
      }
    } catch {
      // fall through
    }
  }

  const store = kernel.services.tryGet<MiraConfigStore>("config");
  const raw = (
    store?.read().tools as { readonly lsp?: Partial<ToolsLspConfig> } | undefined
  )?.lsp;
  if (!raw) return DEFAULT_TOOLS_LSP_CONFIG;

  return {
    enabled:
      typeof raw.enabled === "boolean"
        ? raw.enabled
        : DEFAULT_TOOLS_LSP_CONFIG.enabled,
    idleTimeoutSec:
      typeof raw.idleTimeoutSec === "number" && raw.idleTimeoutSec > 0
        ? raw.idleTimeoutSec
        : DEFAULT_TOOLS_LSP_CONFIG.idleTimeoutSec,
    servers: raw.servers ?? {},
  };
}

function findWorkspaceRoot(
  startFile: string,
  fallbackCwd: string,
  markers: readonly string[],
): string {
  if (markers.length === 0) return path.resolve(fallbackCwd);
  let dir = path.dirname(path.resolve(startFile));
  const stopRoot = path.parse(dir).root;
  while (true) {
    for (const marker of markers) {
      if (fs.existsSync(path.join(dir, marker))) {
        return dir;
      }
    }
    if (dir === stopRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(fallbackCwd);
}

let cachedTsAvailable: boolean | undefined;

function isTypeScriptInstalled(): boolean {
  if (cachedTsAvailable !== undefined) return cachedTsAvailable;
  if (import.meta.url.includes("/$bunfs/")) {
    cachedTsAvailable = true;
    return true;
  }
  try {
    const req = createRequire(import.meta.url);
    req.resolve("typescript");
    cachedTsAvailable = true;
  } catch {
    cachedTsAvailable = false;
  }
  return cachedTsAvailable;
}

function resolveTsWorkerSpawnSpec(): {
  readonly command: string;
  readonly args: readonly string[];
} {
  if (!import.meta.url.includes("/$bunfs/")) {
    try {
      const entryPath = fileURLToPath(
        new URL("./ts-lsp-worker-entry.ts", import.meta.url),
      );
      if (fs.existsSync(entryPath)) {
        return { command: process.execPath, args: [entryPath] };
      }
    } catch {
      // Fall back to compiled binary worker subcommand.
    }
  }
  return { command: process.execPath, args: ["__ts-lsp-worker"] };
}

const TS_WORKER_MAX_IDLE_SEC = 60;
const MAX_STDIO_LSP_CLIENTS = 3;
const TS_WORKER_REQUEST_TIMEOUT_MS = 25_000;

class TsLspSubprocessClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private stdoutBuf = "";
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  activeProjects = 0;
  idleTimer?: ReturnType<typeof setTimeout>;

  isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  private ensureSpawned(): ChildProcessWithoutNullStreams {
    if (this.proc && this.isAlive()) {
      return this.proc;
    }
    const spec = resolveTsWorkerSpawnSpec();
    const child = spawn(spec.command, [...spec.args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.proc = child;
    this.stdoutBuf = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line) {
          this.handleResponseLine(line);
        }
        nl = this.stdoutBuf.indexOf("\n");
      }
    });
    child.stderr.on("data", () => {
      // Drain stderr to prevent pipe backpressure.
    });

    const onExitOrError = (err?: Error) => {
      if (this.proc === child) {
        this.proc = null;
        this.activeProjects = 0;
      }
      const reason =
        err ?? new Error("TypeScript LSP worker exited before responding");
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(reason);
      }
    };
    child.on("error", (err) => onExitOrError(err));
    child.on("exit", () => onExitOrError());
    return child;
  }

  private handleResponseLine(line: string): void {
    let parsed: TsWorkerResponse;
    try {
      parsed = JSON.parse(line) as TsWorkerResponse;
    } catch {
      return;
    }
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    if ("error" in parsed) {
      entry.reject(new Error(parsed.error));
      return;
    }
    if (typeof parsed.result.activeProjects === "number") {
      this.activeProjects = parsed.result.activeProjects;
    }
    entry.resolve(parsed.result);
  }

  request<T>(
    method: "diagnostics" | "action",
    params: TsWorkerDiagnosticsParams | TsWorkerActionParams,
    timeoutMs = TS_WORKER_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const child = this.ensureSpawned();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`TypeScript LSP worker timed out on "${method}" (${timeoutMs}ms)`),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  disposeProcess(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.activeProjects = 0;
    const child = this.proc;
    this.proc = null;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error("TypeScript LSP worker disposed"));
    }
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

interface LspPublishDiagnostic {
  readonly range?: {
    readonly start?: { readonly line?: number; readonly character?: number };
  };
  readonly severity?: number;
  readonly code?: string | number;
  readonly source?: string;
  readonly message?: string;
}

class StdioLspClient {
  readonly key: string;
  readonly spec: LspServerSpec;
  readonly rootDir: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private buf = Buffer.alloc(0);
  private procError: Error | null = null;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly openVersions = new Map<string, number>();
  private readonly publishedDiagnostics = new Map<
    string,
    readonly LspPublishDiagnostic[]
  >();
  lastUsedAt = Date.now();
  idleTimer?: ReturnType<typeof setTimeout>;

  constructor(key: string, spec: LspServerSpec, rootDir: string) {
    this.key = key;
    this.spec = spec;
    this.rootDir = rootDir;
  }

  isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && !this.procError);
  }

  async ensureStarted(): Promise<void> {
    if (this.isAlive() && this.initPromise) {
      return this.initPromise;
    }
    this.disposeProcess();
    this.procError = null;
    this.buf = Buffer.alloc(0);

    const proc = spawn(this.spec.command, [...(this.spec.args ?? [])], {
      cwd: this.rootDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.spec.env ?? {}) },
    });
    this.proc = proc;

    const failAll = (err: Error) => {
      this.procError = this.procError ?? err;
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        p.reject(err);
      }
    };

    proc.once("error", (err: Error) => {
      failAll(new Error(`${this.spec.id} process error: ${err.message}`));
    });
    proc.once("exit", (code) => {
      failAll(
        new Error(`${this.spec.id} exited unexpectedly (code ${String(code)})`),
      );
    });
    proc.stdin.on("error", (err: Error) => {
      failAll(new Error(`${this.spec.id} stdin error: ${err.message}`));
    });
    proc.stderr.resume();

    proc.stdout.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      while (true) {
        const sep = this.buf.indexOf("\r\n\r\n");
        if (sep === -1) break;
        const header = this.buf.subarray(0, sep).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) break;
        const len = Number.parseInt(m[1]!, 10);
        const total = sep + 4 + len;
        if (this.buf.length < total) break;
        const body = this.buf.subarray(sep + 4, total).toString("utf8");
        this.buf = this.buf.subarray(total);
        try {
          const parsed = JSON.parse(body) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { message?: string };
          };
          if (
            parsed.method === "textDocument/publishDiagnostics" &&
            parsed.params &&
            typeof parsed.params.uri === "string" &&
            Array.isArray(parsed.params.diagnostics)
          ) {
            this.publishedDiagnostics.set(
              parsed.params.uri,
              parsed.params.diagnostics as readonly LspPublishDiagnostic[],
            );
          }
          if (typeof parsed.id === "number") {
            const req = this.pending.get(parsed.id);
            if (req) {
              this.pending.delete(parsed.id);
              if (parsed.error) {
                req.reject(new Error(parsed.error.message ?? "LSP error"));
              } else {
                req.resolve(parsed.result);
              }
            }
          }
        } catch {
          // Ignore malformed JSON-RPC frame
        }
      }
    });

    this.initPromise = (async () => {
      const rootUri = pathToFileURL(this.rootDir).href;
      await this.request(
        "initialize",
        {
          processId: process.pid,
          rootUri,
          workspaceFolders: [
            { uri: rootUri, name: path.basename(this.rootDir) },
          ],
          initializationOptions: this.spec.initializationOptions ?? {},
          capabilities: {
            textDocument: {
              publishDiagnostics: { relatedInformation: true },
              synchronization: { didSave: true },
              rename: { prepareSupport: false },
            },
          },
        },
        12_000,
      );
      this.notify("initialized", {});
    })();

    return this.initPromise;
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (this.procError) throw this.procError;
    if (!this.proc || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
      throw new Error(`${this.spec.id} stdin is not writable`);
    }
    const json = JSON.stringify({ jsonrpc: "2.0", ...payload });
    const frame = `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
    this.proc.stdin.write(frame);
  }

  notify(method: string, params: unknown): void {
    this.lastUsedAt = Date.now();
    this.sendRaw({ method, params });
  }

  request(method: string, params: unknown, timeoutMs = 6_000): Promise<unknown> {
    this.lastUsedAt = Date.now();
    if (this.procError) return Promise.reject(this.procError);
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.spec.id} request "${method}" timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.sendRaw({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  syncDocument(absPath: string, text: string): string {
    const uri = pathToFileURL(absPath).href;
    const prevVer = this.openVersions.get(uri);
    if (prevVer === undefined) {
      this.openVersions.set(uri, 1);
      this.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: this.spec.languageId,
          version: 1,
          text,
        },
      });
    } else {
      const nextVer = prevVer + 1;
      this.openVersions.set(uri, nextVer);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: nextVer },
        contentChanges: [{ text }],
      });
      this.notify("textDocument/didSave", {
        textDocument: { uri },
        text,
      });
    }
    return uri;
  }

  getCachedDiagnostics(uri: string): readonly LspPublishDiagnostic[] {
    return this.publishedDiagnostics.get(uri) ?? [];
  }

  disposeProcess(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.openVersions.clear();
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      this.initPromise = null;
      try {
        p.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          try {
            if (!p.killed && p.exitCode === null) {
              p.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
        }, 2_000);
        killTimer.unref?.();
      } catch {
        // ignore
      }
    }
  }
}

export interface LspServerStatusEntry {
  readonly id: string;
  readonly label: string;
  readonly languageId: string;
  readonly extensions: readonly string[];
  readonly source: "core" | "plugin" | "config";
  readonly status: "running" | "idle" | "not-installed";
  readonly activeWorkspaces: number;
}

/**
 * Warm workspace-scoped Language Intelligence Service (`LspWorkspaceService`).
 *
 * - Keeps TypeScript `LanguageService` instances warm per `tsconfig.json` with incremental version bumps.
 * - Pools stdio JSON-RPC language servers (`rust-analyzer`, `basedpyright`/`pyright`, `gopls`, + plugin/config specs).
 * - Powers both the interactive `lsp` tool and millisecond post-`edit`/`write` diagnostics.
 */
export class LspWorkspaceService {
  private readonly kernel?: Kernel;
  private tsWorker: TsLspSubprocessClient | null = null;
  private readonly stdioClients = new Map<string, StdioLspClient>();

  constructor(kernel?: Kernel) {
    this.kernel = kernel;
  }

  private getOrCreateTsWorker(idleTimeoutSec: number): TsLspSubprocessClient {
    if (!this.tsWorker) {
      this.tsWorker = new TsLspSubprocessClient();
    }
    const effectiveIdleSec = Math.max(
      5,
      Math.min(idleTimeoutSec, TS_WORKER_MAX_IDLE_SEC),
    );
    if (this.tsWorker.idleTimer) {
      clearTimeout(this.tsWorker.idleTimer);
    }
    const worker = this.tsWorker;
    const timer = setTimeout(() => {
      worker.disposeProcess();
      if (this.tsWorker === worker) {
        this.tsWorker = null;
      }
    }, effectiveIdleSec * 1000);
    timer.unref?.();
    this.tsWorker.idleTimer = timer;
    return this.tsWorker;
  }

  private scheduleStdioIdleReap(client: StdioLspClient, idleSec: number): void {
    if (client.idleTimer) clearTimeout(client.idleTimer);
    const timer = setTimeout(() => {
      client.disposeProcess();
      this.stdioClients.delete(client.key);
    }, idleSec * 1000);
    timer.unref?.();
    client.idleTimer = timer;
  }

  getEffectiveStdioSpecs(cwd?: string): readonly (LspServerSpec & {
    readonly source: "core" | "plugin" | "config";
  })[] {
    const cfg = readEffectiveLspConfig(this.kernel, cwd);
    const configSpecs: (LspServerSpec & { readonly source: "config" })[] =
      Object.entries(cfg.servers).map(([id, s]) => ({
        id,
        ...s,
        source: "config" as const,
      }));
    const pluginSpecs: (LspServerSpec & { readonly source: "plugin" })[] =
      this.kernel
        ? this.kernel.contributions
            .getAll<LspServerSpec>(TOOL_LSP_SERVER_POINT)
            .map((s) => ({ ...s, source: "plugin" as const }))
        : [];
    const builtins: (LspServerSpec & { readonly source: "core" })[] =
      BUILTIN_STDIO_LSP_SERVERS.map((s) => ({ ...s, source: "core" as const }));

    const seenIds = new Set<string>();
    const merged: (LspServerSpec & {
      readonly source: "core" | "plugin" | "config";
    })[] = [];
    for (const spec of [...configSpecs, ...pluginSpecs, ...builtins]) {
      if (seenIds.has(spec.id)) continue;
      seenIds.add(spec.id);
      merged.push(spec);
    }
    return merged;
  }

  async listServerStatuses(cwd?: string): Promise<readonly LspServerStatusEntry[]> {
    const tsInstalled = isTypeScriptInstalled();
    const tsRunningCount =
      this.tsWorker?.isAlive() ? this.tsWorker.activeProjects : 0;
    const entries: LspServerStatusEntry[] = [
      {
        id: "typescript",
        label: "TypeScript / JavaScript Language Service",
        languageId: "typescript",
        extensions: [...TS_EXTENSIONS],
        source: "core",
        status: !tsInstalled
          ? "not-installed"
          : tsRunningCount > 0
            ? "running"
            : "idle",
        activeWorkspaces: tsRunningCount,
      },
    ];

    for (const spec of this.getEffectiveStdioSpecs(cwd)) {
      const runningCount = [...this.stdioClients.values()].filter(
        (c) => c.spec.id === spec.id && c.isAlive(),
      ).length;
      const installed = runningCount > 0 || isCommandOnPath(spec.command);
      entries.push({
        id: spec.id,
        label: spec.label ?? spec.id,
        languageId: spec.languageId,
        extensions: spec.extensions,
        source: spec.source,
        status: runningCount > 0 ? "running" : installed ? "idle" : "not-installed",
        activeWorkspaces: runningCount,
      });
    }
    return entries;
  }

  private resolveStdioSpecForExt(
    ext: string,
    cwd?: string,
  ): LspServerSpec | undefined {
    for (const spec of this.getEffectiveStdioSpecs(cwd)) {
      if (
        spec.extensions.some((e) => e.toLowerCase() === ext) &&
        isCommandOnPath(spec.command)
      ) {
        return spec;
      }
    }
    return undefined;
  }

  private async getWarmStdioClient(
    spec: LspServerSpec,
    absPath: string,
    cwd: string,
    idleTimeoutSec: number,
  ): Promise<StdioLspClient> {
    const rootDir = findWorkspaceRoot(
      absPath,
      cwd,
      spec.rootMarkers ?? [],
    );
    const key = `${spec.id}::${rootDir}`;
    let client = this.stdioClients.get(key);
    if (client) {
      // Refresh LRU order
      this.stdioClients.delete(key);
      this.stdioClients.set(key, client);
    } else {
      while (this.stdioClients.size >= MAX_STDIO_LSP_CLIENTS) {
        const oldestKey = this.stdioClients.keys().next().value;
        if (!oldestKey) break;
        const oldest = this.stdioClients.get(oldestKey);
        this.stdioClients.delete(oldestKey);
        oldest?.disposeProcess();
      }
      client = new StdioLspClient(key, spec, rootDir);
      this.stdioClients.set(key, client);
    }
    await client.ensureStarted();
    this.scheduleStdioIdleReap(client, idleTimeoutSec);
    return client;
  }

  /**
   * Collects fast post-write diagnostics on mutated workspace files for `FileMutationPipeline`.
   */
  async collectPostWriteDiagnostics(params: {
    readonly cwd: string;
    readonly files: readonly MutatedFileRecord[];
    readonly sessionId?: string;
  }): Promise<readonly FileWriteDiagnosticItem[]> {
    const cfg = readEffectiveLspConfig(this.kernel, params.cwd);
    if (!cfg.enabled) return [];

    const out: FileWriteDiagnosticItem[] = [];

    for (const file of params.files) {
      if (file.operation === "delete" || !fs.existsSync(file.absPath)) continue;
      const ext = path.extname(file.absPath).toLowerCase();

      if (TS_EXTENSIONS.has(ext)) {
        if (!isTypeScriptInstalled()) continue;
        try {
          const worker = this.getOrCreateTsWorker(cfg.idleTimeoutSec);
          const res = await worker.request<TsWorkerDiagnosticsResult>(
            "diagnostics",
            {
              absPath: file.absPath,
              displayPath: file.displayPath,
              cwd: params.cwd,
              ...(file.newContent !== undefined
                ? { newContent: file.newContent }
                : {}),
            },
          );
          out.push(...res.items);
        } catch {
          // Fail-open on worker diagnostic errors
        }
        continue;
      }

      const spec = this.resolveStdioSpecForExt(ext, params.cwd);
      if (!spec) continue;
      const existingKey = `${spec.id}::${findWorkspaceRoot(file.absPath, params.cwd, spec.rootMarkers ?? [])}`;
      // Only query external stdio servers on write if already warm OR fast-starting (like pyright/gopls)
      const shouldQuery =
        this.stdioClients.has(existingKey) || spec.id !== "rust-analyzer";
      if (!shouldQuery) continue;

      try {
        const client = await this.getWarmStdioClient(
          spec,
          file.absPath,
          params.cwd,
          cfg.idleTimeoutSec,
        );
        const content = file.newContent ?? fs.readFileSync(file.absPath, "utf8");
        const uri = client.syncDocument(file.absPath, content);
        let rawDiags: readonly LspPublishDiagnostic[] = [];
        try {
          const pullRes = (await client.request(
            "textDocument/diagnostic",
            { textDocument: { uri } },
            1_000,
          )) as { readonly items?: readonly LspPublishDiagnostic[] } | null;
          if (pullRes && Array.isArray(pullRes.items)) {
            rawDiags = pullRes.items;
          }
        } catch {
          await new Promise((r) => setTimeout(r, 120));
          rawDiags = client.getCachedDiagnostics(uri);
        }
        for (const d of rawDiags) {
          if (d.severity !== undefined && d.severity !== 1) continue;
          out.push({
            path: file.displayPath,
            line: (d.range?.start?.line ?? 0) + 1,
            column: (d.range?.start?.character ?? 0) + 1,
            severity: "error",
            source: d.source ?? spec.id,
            ...(d.code !== undefined ? { code: d.code } : {}),
            message: d.message ?? "Diagnostic error",
          });
        }
      } catch {
        // Fail-open on external LSP errors
      }
    }

    return out;
  }

  async executeAction(params: {
    readonly action: string;
    readonly absPath: string;
    readonly cwd: string;
    readonly line: number;
    readonly col: number;
    readonly query?: string;
    readonly newName?: string;
    readonly apply?: boolean;
    readonly sessionId?: string;
  }): Promise<{ readonly text: string; readonly isError?: boolean }> {
    const cfg = readEffectiveLspConfig(this.kernel, params.cwd);
    const isEn = isEnglishUiLanguage(
      this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );
    const ext = path.extname(params.absPath).toLowerCase();
    const rel = (f: string) => {
      const r = path.relative(params.cwd, f) || f;
      return r.startsWith("..") ? f : r.replace(/\\/g, "/");
    };

    if (TS_EXTENSIONS.has(ext)) {
      if (!isTypeScriptInstalled()) {
        return {
          text: isEn
            ? "TypeScript compiler package is not installed."
            : "未安装 TypeScript 编译器包。",
          isError: true,
        };
      }
      try {
        const worker = this.getOrCreateTsWorker(cfg.idleTimeoutSec);
        const res = await worker.request<TsWorkerActionResult>("action", {
          action: params.action,
          absPath: params.absPath,
          cwd: params.cwd,
          line: params.line,
          col: params.col,
          isEn,
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(params.newName !== undefined ? { newName: params.newName } : {}),
          ...(params.apply !== undefined ? { apply: params.apply } : {}),
        });
        if (res.mutations && res.mutations.length > 0) {
          await commitFileMutations({
            cwd: params.cwd,
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
            toolName: "lsp",
            mutations: [...res.mutations] as StagedFileMutation[],
            ...(this.kernel ? { kernel: this.kernel } : {}),
            runWriteProcessors: false,
          });
        }
        return {
          text: res.text,
          ...(res.isError ? { isError: true } : {}),
        };
      } catch (err) {
        return {
          text: `ts-lsp error: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    }

    // External stdio language server path (Rust, Python, Go, or custom configured/plugin server)
    const spec = this.resolveStdioSpecForExt(ext, params.cwd);
    if (!spec) {
      const candidateSpecs = this.getEffectiveStdioSpecs(params.cwd).filter(
        (s) => s.extensions.some((e) => e.toLowerCase() === ext),
      );
      if (candidateSpecs.length > 0) {
        const cmds = candidateSpecs.map((s) => `\`${s.command}\``).join(isEn ? " or " : " 或 ");
        return {
          text: isEn
            ? `Language server for "${ext}" (${cmds}) is not installed on PATH.`
            : `"${ext}" 的语言服务器（${cmds}）未安装在 PATH 中。`,
          isError: true,
        };
      }
      return {
        text: isEn
          ? `Unsupported file extension "${ext}" for lsp. Use \`grep\`/\`glob\` for this file type, or configure \`tools.lsp.servers\` / install a language server plugin.`
          : `lsp 不支持文件扩展名 "${ext}"。请对该类型文件改用 \`grep\`/\`glob\`，或配置 \`tools.lsp.servers\` / 安装语言服务器插件。`,
        isError: true,
      };
    }

    try {
      const client = await this.getWarmStdioClient(
        spec,
        params.absPath,
        params.cwd,
        cfg.idleTimeoutSec,
      );
      const content = fs.readFileSync(params.absPath, "utf8");
      const fileUri = client.syncDocument(params.absPath, content);
      const position = {
        line: Math.max(0, params.line - 1),
        character: Math.max(0, params.col - 1),
      };

      if (params.action === "definition") {
        const res = await client.request("textDocument/definition", {
          textDocument: { uri: fileUri },
          position,
        });
        return { text: JSON.stringify(res ?? null, null, 2) };
      }
      if (params.action === "references") {
        const res = await client.request("textDocument/references", {
          textDocument: { uri: fileUri },
          position,
          context: { includeDeclaration: true },
        });
        return { text: JSON.stringify(res ?? null, null, 2) };
      }
      if (params.action === "hover") {
        const res = await client.request("textDocument/hover", {
          textDocument: { uri: fileUri },
          position,
        });
        return { text: JSON.stringify(res ?? null, null, 2) };
      }
      if (params.action === "symbols") {
        const res = params.query?.trim()
          ? await client.request("workspace/symbol", {
              query: params.query.trim(),
            })
          : await client.request("textDocument/documentSymbol", {
              textDocument: { uri: fileUri },
            });
        return { text: JSON.stringify(res ?? null, null, 2) };
      }
      if (params.action === "codeAction") {
        const res = await client.request("textDocument/codeAction", {
          textDocument: { uri: fileUri },
          range: { start: position, end: position },
          context: { diagnostics: client.getCachedDiagnostics(fileUri) },
        });
        return { text: JSON.stringify(res ?? null, null, 2) };
      }
      if (params.action === "diagnostics") {
        try {
          const res = await client.request("textDocument/diagnostic", {
            textDocument: { uri: fileUri },
          });
          return { text: JSON.stringify(res ?? null, null, 2) };
        } catch {
          await new Promise((r) => setTimeout(r, 200));
          const cached = client.getCachedDiagnostics(fileUri);
          return { text: JSON.stringify(cached, null, 2) };
        }
      }
      if (params.action === "rename") {
        if (!params.newName) {
          return {
            text: 'Missing required parameter "newName" for rename.',
            isError: true,
          };
        }
        const editRes = (await client.request("textDocument/rename", {
          textDocument: { uri: fileUri },
          position,
          newName: params.newName,
        })) as {
          readonly changes?: Readonly<
            Record<
              string,
              ReadonlyArray<{
                readonly range: {
                  readonly start: { readonly line: number; readonly character: number };
                  readonly end: { readonly line: number; readonly character: number };
                };
                readonly newText: string;
              }>
            >
          >;
        } | null;

        if (!editRes?.changes) {
          return { text: JSON.stringify(editRes ?? null, null, 2) };
        }

        const mutations: StagedFileMutation[] = [];
        const summary: string[] = [];
        for (const [uri, edits] of Object.entries(editRes.changes)) {
          const targetFile = uri.startsWith("file://")
            ? fileURLToPath(uri)
            : path.resolve(params.cwd, uri);
          const orig = fs.readFileSync(targetFile, "utf8");
          summary.push(
            `${rel(targetFile)}: ${edits.length} occurrence(s) -> "${params.newName}"`,
          );
          if (params.apply) {
            const spans = edits
              .map((e) => ({
                start: lineColToOffset(
                  orig,
                  e.range.start.line + 1,
                  e.range.start.character + 1,
                ),
                end: lineColToOffset(
                  orig,
                  e.range.end.line + 1,
                  e.range.end.character + 1,
                ),
                newText: e.newText,
              }))
              .sort((a, b) => b.start - a.start);
            let updated = orig;
            for (const sp of spans) {
              updated =
                updated.slice(0, sp.start) +
                sp.newText +
                updated.slice(sp.end);
            }
            mutations.push({
              operation: "update",
              absPath: targetFile,
              displayPath: rel(targetFile),
              oldContent: orig,
              newContent: updated,
            });
          }
        }
        if (params.apply && mutations.length > 0) {
          await commitFileMutations({
            cwd: params.cwd,
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
            toolName: "lsp",
            mutations,
            ...(this.kernel ? { kernel: this.kernel } : {}),
            runWriteProcessors: false,
          });
        }
        return {
          text: `${params.apply ? "Applied rename" : "Rename preview (pass apply=true to apply)"}:\n${summary.join("\n")}`,
        };
      }

      return {
        text: isEn
          ? `Unsupported LSP action: "${params.action}"`
          : `不支持的 LSP 操作："${params.action}"`,
        isError: true,
      };
    } catch (err) {
      return {
        text: `${spec.id} error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
  }

  dispose(): void {
    if (this.tsWorker) {
      this.tsWorker.disposeProcess();
      this.tsWorker = null;
    }
    for (const client of this.stdioClients.values()) {
      client.disposeProcess();
    }
    this.stdioClients.clear();
  }
}
