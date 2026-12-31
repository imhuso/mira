import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RuntimeProviderAuthError,
  type RuntimeProviderAuthFailureReason,
} from "@mira/runtime-api";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  ExecSlotAcquirer,
  ExecSlotLease,
  ModelInfo,
  ModelRef,
  PermissionMode,
  RuntimeBuiltinProviderInfo,
  RuntimeCapabilities,
  RuntimeDescriptor,
  RuntimeEvent,
  RuntimeManagedInstallSpec,
  RuntimeMcpServerSpec,
  RuntimeModelProviderLoginOptions,
  RuntimeModelProviderLoginResult,
  RuntimePlatformKey,
  RuntimeRewindResult,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  ThinkingLevel,
  TokenUsage,
  ToolClass,
  ToolPermissionEvaluator,
  ToolProgress,
  RuntimeModelQueryOptions,
  TurnContext,
  UserInput,
} from "@mira/runtime-api";
import type { StorageArea } from "@mira/storage-api";
import { AcpRpcError, AcpStdioClient } from "./acp-client.ts";
import { AsyncQueue } from "./async-queue.ts";
import { AGY_LOCKED_VERSION, AGY_MANAGED_PLATFORMS } from "./managed-install.ts";
import {
  BackgroundExecLeaseWatcher,
  findMatchingDescendant,
  listSystemProcesses,
  type ProcessEntry,
  type ProcessListProvider,
} from "./process-monitor.ts";
import { createAgyStorageArea } from "./storage-area.ts";

export const AGY_RUNTIME_ID = "agy";
export const AGY_BUILTIN_PROVIDER_ID = "antigravity";
export const AGY_API_ID = "antigravity-acp";
const MIRA_TOOLS_SERVER_NAME = "mira-tools";
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MIRA_TOOLS_TIMEOUT_SECONDS = 86_400;
const AGY_IDLE_HOLD_MS = 10 * 60 * 1000;
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
/** First release with the `agy login` / `agy logout` subcommands. */
const MIN_ACCOUNT_COMMANDS_VERSION = [1, 5, 28] as const;
const MIRA_BRIDGE_KEY_URL_RE = /\/mcp\/([a-f0-9]{8,})(?:$|[/?#])/i;

/**
 * Built-in orchestration / question tools exposed by the Antigravity CLI that
 * must be blocked when running inside Mira so team orchestration and user asks
 * always flow through Mira's `mira-tools` MCP server.
 */
const BLOCKED_AGY_BUILTIN_TOOLS = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "swarm",
  "run_workflow",
  "ask_question",
]);

const AGY_WRITE_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);

const AGY_EXEC_TOOL_NAMES = new Set(["run_command"]);

const AGY_NETWORK_TOOL_NAMES = new Set(["search_web", "read_url_content"]);

const AGY_MIRA_SCHEMA_READ_RE =
  /(?:antigravity-cli|antigravity-acp)[\\/]mcp[\\/]mira-tools(?:_[a-f0-9]+)?[\\/][^\\/]+\.json$/i;

const AGY_APP_DATA_DIR_NAME = "antigravity-acp";
const AGY_READONLY_SESSIONS_DIR_NAME = "readonly-sessions";
const AGY_SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
export const AGY_READONLY_HOOK_COMMAND = "__agy-readonly-hook";
export const AGY_DENY_BUILTIN_HOOK_COMMAND = "__agy-deny-builtin-hook";
const AGY_PRETOOL_DENY_REASON =
  "Blocked by Mira host policy: built-in Antigravity orchestration and question tools (invoke_subagent, define_subagent, manage_subagents, send_message, swarm, run_workflow, ask_question) are disabled inside Mira. Use Mira MCP tools (task, wait, team_mode, ask) instead.";
const AGY_READONLY_PRETOOL_DENY_REASON =
  "Blocked by Mira read-only policy: workspace write and shell execution tools are disabled in this read-only subagent session.";

function isSafeAgySessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    sessionId !== "." &&
    sessionId !== ".." &&
    AGY_SAFE_SESSION_ID_RE.test(sessionId)
  );
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quoteWindowsCmdArg(value: string): string {
  const escaped = value
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function buildWindowsHookCommand(
  args: readonly string[],
  sourceArgs: readonly string[],
  options?: { readonly compiled?: boolean; readonly execPath?: string },
): string {
  const execPath = options?.execPath ?? process.execPath;
  const isCompiled = options?.compiled ?? import.meta.url.includes("/$bunfs/");
  if (!isCompiled) {
    try {
      const entryPath = fileURLToPath(
        new URL("./readonly-hook-entry.ts", import.meta.url),
      );
      if (fs.existsSync(entryPath)) {
        return [execPath, entryPath, ...sourceArgs]
          .map(quoteWindowsCmdArg)
          .join(" ");
      }
    } catch {
      // Fall back to compiled binary internal subcommand.
    }
  }
  return [execPath, ...args].map(quoteWindowsCmdArg).join(" ");
}

/**
 * Pure POSIX `sh` PreToolUse hook command (no `node`/`bun`/`jq`/`python`, never
 * embeds `process.execPath`, so compiled `mira-core` and source Core behave identically).
 *
 * `agy acp` passes the session identifier in top-level JSON field `"conversationId"`
 * (verified against both `agy-customizations/docs/hooks.md` and live `agy acp` PreToolUse stdin).
 *
 * Unparseable / malformed stdin or invalid `conversationId` MUST exit 0 with no output
 * (fail open at the hook layer): this hook lives in the shared profile `config/hooks.json`
 * and runs for EVERY session (including writable sessions), so failing closed on malformed
 * input would break writable sessions. Read-only sessions are protected because:
 * 1. `createSession` / `resumeSession` fail closed if `sessionId` is invalid or the marker
 *    file cannot be written.
 * 2. `agy acp` always emits top-level `"conversationId"` matching the session ID.
 * 3. ACP `handlePermissionRequest` enforces `this.readOnly` as defense-in-depth.
 */
function buildPosixReadOnlyHookCommand(
  readOnlyDir: string,
  denyPayload: string,
): string {
  const qDir = quotePosixShellArg(readOnlyDir);
  const qDeny = quotePosixShellArg(denyPayload);
  return [
    "d=$(cat);",
    'case "$d" in *\\"conversationId\\"*)',
    'r=${d#*\\"conversationId\\"};',
    'while :; do case "$r" in [[:space:]]*) r=${r#?} ;; *) break ;; esac; done;',
    'case "$r" in :*)',
    "r=${r#:};",
    'while :; do case "$r" in [[:space:]]*) r=${r#?} ;; *) break ;; esac; done;',
    'case "$r" in \\"*)',
    'r=${r#\\"};',
    'id=${r%%\\"*};',
    'case "$id" in ""|"."|".."|*[!A-Za-z0-9._-]*) ;;',
    `*) if [ -f ${qDir}"/$id" ]; then printf '%s\\n' ${qDeny}; fi ;;`,
    "esac ;;",
    "esac ;;",
    "esac ;;",
    "esac",
  ].join(" ");
}

/**
 * Evaluates a `PreToolUse` hook stdin JSON payload against `readOnlyDir`.
 * Used by the compiled-binary Windows hook subcommand (`__agy-readonly-hook`).
 *
 * Unparseable input or missing/invalid `conversationId` returns `undefined` (allow)
 * for the same shared-profile reason documented on `buildPosixReadOnlyHookCommand`.
 */
export function evaluateAgyReadOnlyHookPayload(
  stdinText: string,
  readOnlyDir: string,
): string | undefined {
  if (!readOnlyDir) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const conversationId = (parsed as { readonly conversationId?: unknown }).conversationId;
  if (typeof conversationId !== "string" || !isSafeAgySessionId(conversationId)) {
    return undefined;
  }
  try {
    if (fs.existsSync(path.join(readOnlyDir, conversationId))) {
      return JSON.stringify({
        decision: "deny",
        reason: AGY_READONLY_PRETOOL_DENY_REASON,
      });
    }
  } catch {
    // Ignore transient fs errors on unreadable marker dir; do not break writable sessions.
  }
  return undefined;
}

export async function runAgyReadOnlyHook(readOnlyDir: string): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const stdinText = Buffer.concat(chunks).toString("utf8");
  const out = evaluateAgyReadOnlyHookPayload(stdinText, readOnlyDir);
  if (out) {
    process.stdout.write(`${out}\n`);
  }
}

export function runAgyDenyBuiltinHook(): void {
  const payload = JSON.stringify({
    decision: "deny",
    reason: AGY_PRETOOL_DENY_REASON,
  });
  process.stdout.write(`${payload}\n`);
}

/**
 * Prepares an isolated `--gemini-dir` directory owned by Mira so `agy acp`:
 * 1. Keeps Mira-internal `mira-tools` MCP schema caches and ACP logs strictly
 *    inside Mira's data directory instead of polluting `~/.gemini/antigravity-cli/`.
 * 2. Enforces `PreToolUse` hooks that hard-deny:
 *    - Antigravity's built-in subagent/swarm/ask_question tools, and
 *    - Workspace write & shell execution tools in read-only subagent sessions
 *      (marked under `config/readonly-sessions/<sessionId>`), because `agy acp`
 *      does not route in-workspace writes through ACP `session/request_permission`.
 */
export function prepareAgyProfileDir(
  dataDir: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly compiled?: boolean;
    readonly execPath?: string;
  },
): string {
  const configDir = path.join(dataDir, "config");
  const appDataDir = path.join(dataDir, AGY_APP_DATA_DIR_NAME);
  const readOnlyDir = path.join(configDir, AGY_READONLY_SESSIONS_DIR_NAME);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(readOnlyDir, { recursive: true, mode: 0o700 });

  const targetPlatform = options?.platform ?? process.platform;
  const denyPayload = JSON.stringify({
    decision: "deny",
    reason: AGY_PRETOOL_DENY_REASON,
  });
  const command =
    targetPlatform === "win32"
      ? buildWindowsHookCommand(
          [AGY_DENY_BUILTIN_HOOK_COMMAND],
          ["--deny-builtin"],
          options,
        )
      : `printf '%s\\n' ${quotePosixShellArg(denyPayload)}`;

  const readOnlyDenyPayload = JSON.stringify({
    decision: "deny",
    reason: AGY_READONLY_PRETOOL_DENY_REASON,
  });
  const readOnlyCommand =
    targetPlatform === "win32"
      ? buildWindowsHookCommand(
          [AGY_READONLY_HOOK_COMMAND, readOnlyDir],
          [readOnlyDir],
          options,
        )
      : buildPosixReadOnlyHookCommand(readOnlyDir, readOnlyDenyPayload);

  const matcher = [...BLOCKED_AGY_BUILTIN_TOOLS].join("|");
  const readOnlyMatcher = [...AGY_WRITE_TOOL_NAMES, ...AGY_EXEC_TOOL_NAMES].join("|");
  const hooksJson = {
    "mira-host-guard": {
      PreToolUse: [
        {
          matcher,
          hooks: [
            {
              type: "command",
              command,
              timeout: 5,
            },
          ],
        },
        {
          matcher: readOnlyMatcher,
          hooks: [
            {
              type: "command",
              command: readOnlyCommand,
              timeout: 5,
            },
          ],
        },
      ],
    },
  };
  const hooksPath = path.join(configDir, "hooks.json");
  fs.writeFileSync(hooksPath, `${JSON.stringify(hooksJson, null, 2)}\n`, {
    mode: 0o600,
  });
  return dataDir;
}

function resolveDefaultAgyDataDir(): string {
  const miraHome = process.env.MIRA_HOME?.trim();
  const base = miraHome
    ? path.resolve(miraHome)
    : path.join(os.homedir(), ".mira");
  return path.join(base, "runtimes", "agy");
}

function isMiraToolsServerName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  return (
    name === MIRA_TOOLS_SERVER_NAME ||
    name.startsWith(`${MIRA_TOOLS_SERVER_NAME}_`)
  );
}

const THINKING_SUFFIX_RE =
  /^(.*)-(none|minimal|low|medium|high|xhigh|max)$/i;

const DISPLAY_EFFORT_SUFFIX_RE =
  /\s*\((None|Minimal|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

const CANONICAL_REASONING_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const AGY_CAPABILITIES: RuntimeCapabilities = {
  subagents: false,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: false,
  costTracking: false,
  rewind: "fork",
  steer: false,
  listModels: true,
  modelRefresh: true,
  modelSwitchInTurn: true,
  addToTurn: false,
  addToTurnAttachments: false,
  permissionModes: ["review", "default", "auto", "turbo"],
  inProcessTools: false,
  builtinToolsOverridable: false,
  nativeWorkspaceTools: true,
  contextShake: false,
  turnContext: true,
  resumeAfterFailure: true,
  // Only reached via model-owned routing (`antigravity/*`); never a global default runtime.
  modelRoutedOnly: true,
};

export interface AgyCommandProbeResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string | number | null;
}

export type AgyCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<AgyCommandProbeResult>;

/** Runs `agy login` until it exits, streaming stdout; aborting `signal` kills it. */
export type AgyLoginRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly signal: AbortSignal;
    readonly onStdout: (chunk: string) => void;
  },
) => Promise<AgyCommandProbeResult>;

export interface AgyClientLike {
  readonly isConnected: boolean;
  readonly pid?: number;
  start(): void;
  onNotification(handler: (method: string, params: unknown) => void): () => void;
  onClose(handler: (err?: Error) => void): () => void;
  setServerRequestHandler(
    handler: ((method: string, params: unknown) => Promise<unknown> | unknown) | undefined,
  ): void;
  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<T>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void>;
}

export interface AgyRuntimeOptions {
  /** Custom executable path for `agy` (overrides auto-discovery). */
  readonly command?: string;
  /** Isolated Mira-owned data directory passed to `agy acp --gemini-dir`. */
  readonly dataDir?: string;
  /** Extra prefix arguments before `acp` / `models` (useful in tests). */
  readonly commandArgs?: readonly string[];
  /** Optional custom command probe runner (useful in tests). */
  readonly commandRunner?: AgyCommandRunner;
  /** Optional custom `agy login` runner (useful in tests). */
  readonly loginRunner?: AgyLoginRunner;
  /** Platform used for discovery, managed install and command hints (useful in tests). */
  readonly platformKey?: RuntimePlatformKey;
  /** Optional custom ACP client factory (useful in tests). */
  readonly clientFactory?: (
    command: string,
    args: readonly string[],
  ) => AgyClientLike;
  /** Optional idle timeout before closing the underlying `agy acp` process when no sessions are active (default: 3 minutes; <= 0 disables). */
  readonly idleClientTimeoutMs?: number;
  /** Optional logger for diagnostic output. */
  readonly logger?: { readonly info: (message: string) => void };
  /**
   * Backoff delay (ms) before retrying once when `setModel` fails with a transient
   * `Unknown model ID` during cold start / resume (defaults to 750ms).
   */
  readonly modelSetRetryDelayMs?: number;
  /** Optional process-list provider for tracking backgrounded `run_command` descendants (useful in tests). */
  readonly processListProvider?: ProcessListProvider;
  /** Shared low-frequency poll interval (ms) for backgrounded `run_command` processes (default 2500ms). */
  readonly backgroundPollIntervalMs?: number;
}

interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

interface AcpPermissionRequestParams {
  readonly sessionId?: string;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly name?: string;
    readonly args?: Record<string, unknown>;
    readonly rawInput?: Record<string, unknown>;
    readonly kind?: string;
    readonly title?: string;
    readonly locations?: ReadonlyArray<{ readonly path?: string }>;
  };
  readonly options?: readonly AcpPermissionOption[];
}

interface AcpSessionConfigOption {
  readonly id?: string;
  readonly currentValue?: string;
  readonly options?: ReadonlyArray<{
    readonly value?: string;
    readonly name?: string;
  }>;
}

interface AcpSessionNewResult {
  readonly sessionId: string;
  readonly models?: {
    readonly availableModels?: ReadonlyArray<{
      readonly modelId?: string;
      readonly name?: string;
    }>;
    readonly currentModelId?: string;
  };
  readonly configOptions?: readonly AcpSessionConfigOption[];
}

interface AcpPromptResult {
  readonly stopReason?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cachedReadTokens?: number;
    readonly cachedWriteTokens?: number;
    readonly thoughtTokens?: number;
  };
}

function defaultCommandRunner(
  command: string,
  args: readonly string[],
  timeoutMs = 8_000,
): Promise<AgyCommandProbeResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { status?: number };
        resolve({
          ok: false,
          stdout: stdout ?? "",
          stderr: stderr || error.message,
          code: errObj.code ?? errObj.status ?? 1,
        });
      },
    );
  });
}

const defaultLoginRunner: AgyLoginRunner = (command, args, { signal, onStdout }) =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      signal,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      onStdout(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (err: NodeJS.ErrnoException) => {
      resolve({ ok: false, stdout, stderr: stderr || err.message, code: err.code ?? 1 });
    });
    child.once("close", (code) => {
      resolve({ ok: code === 0, stdout, stderr, code });
    });
  });

function supportsAccountCommands(versionOutput: string): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  // An unreadable version is not proof of an old one: let the command itself decide.
  if (!match) return true;
  for (const [i, min] of MIN_ACCOUNT_COMMANDS_VERSION.entries()) {
    const part = Number(match[i + 1]);
    if (part !== min) return part > min;
  }
  return true;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function discoverAgyExecutable(explicitPath?: string): string | undefined {
  const explicit = explicitPath?.trim();
  if (explicit) {
    return explicit;
  }
  const fromEnv = process.env.AGY_BIN?.trim();
  if (fromEnv && isExecutableFile(fromEnv)) {
    return fromEnv;
  }
  // The official Windows installer's directory: PATH changes made by it only reach
  // processes started later, so a running Mira has to look there directly.
  const localAppData =
    process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
  const candidates =
    process.platform === "win32"
      ? [path.join(localAppData, "agy", "bin", "agy.exe")]
      : [
          path.join(os.homedir(), ".local", "bin", "agy"),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
        ];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const full = path.join(trimmed, process.platform === "win32" ? "agy.exe" : "agy");
    if (isExecutableFile(full)) {
      return full;
    }
  }
  return undefined;
}

export function splitAgyModelAndEffort(modelId: string): {
  readonly baseId: string;
  readonly effort?: ThinkingLevel;
} {
  const trimmed = modelId.trim();
  const match = THINKING_SUFFIX_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    return { baseId: trimmed };
  }
  const effort = match[2].toLowerCase() as ThinkingLevel;
  return { baseId: match[1], effort };
}

function deriveAgyPriceTier(modelId: string): ModelInfo["priceTier"] {
  const lower = modelId.toLowerCase();
  if (/(?:^|[-_/])(flash|lite|mini)(?:$|[-_/])/i.test(lower)) {
    return "low";
  }
  if (/(?:^|[-_/])(neon|opus|ultra|pro)(?:$|[-_/])/i.test(lower)) {
    return "high";
  }
  return "medium";
}

function resolveAcpMcpServerName(spec: RuntimeMcpServerSpec): string {
  if (spec.name === MIRA_TOOLS_SERVER_NAME && spec.url) {
    const match = MIRA_BRIDGE_KEY_URL_RE.exec(spec.url);
    if (match?.[1]) {
      return `${MIRA_TOOLS_SERVER_NAME}_${match[1].slice(0, 8).toLowerCase()}`;
    }
  }
  return spec.name;
}
function sortReasoningLevels(levels: Iterable<string>): string[] {
  const unique = [...new Set(levels)];
  return unique.sort((a, b) => {
    const ai = CANONICAL_REASONING_ORDER.indexOf(a);
    const bi = CANONICAL_REASONING_ORDER.indexOf(b);
    if (ai === -1 && bi === -1) return a.localeCompare(b);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
}

/**
 * Parses `agy models` stdout (`<modelId>\t<Display Name>`) into Mira `ModelInfo[]`
 * grouped by base model with aggregated `reasoningLevels`.
 */
export function parseAgyModelsOutput(stdout: string): ModelInfo[] {
  const grouped = new Map<
    string,
    {
      name: string;
      efforts: Set<string>;
    }
  >();
  const order: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching ") || !line.includes("\t")) {
      continue;
    }
    const [rawId, rawDisplay] = line.split("\t", 2);
    const id = rawId?.trim();
    const display = rawDisplay?.trim() || id || "";
    if (!id) continue;

    const { baseId, effort } = splitAgyModelAndEffort(id);
    const cleanName = effort
      ? display.replace(DISPLAY_EFFORT_SUFFIX_RE, "").trim() || baseId
      : display;

    const existing = grouped.get(baseId);
    if (!existing) {
      grouped.set(baseId, {
        name: cleanName,
        efforts: new Set(effort ? [effort] : []),
      });
      order.push(baseId);
    } else if (effort) {
      existing.efforts.add(effort);
    }
  }

  return order.map((baseId) => {
    const entry = grouped.get(baseId)!;
    const reasoningLevels = sortReasoningLevels(entry.efforts);
    return {
      id: baseId,
      name: entry.name,
      provider: AGY_BUILTIN_PROVIDER_ID,
      api: AGY_API_ID,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      supportsThinking: true,
      supportsTools: true,
      inputModalities: ["text", "image"],
      priceTier: deriveAgyPriceTier(baseId),
      ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
    };
  });
}

/**
 * Extracts Mira `ModelInfo[]` from ACP `session/new` response (`configOptions` or `models`).
 */
export function parseAgyModelsFromSessionResult(
  result: AcpSessionNewResult,
): ModelInfo[] {
  const available = result.models?.availableModels;
  if (Array.isArray(available) && available.length > 0) {
    const lines = available
      .filter((m) => typeof m.modelId === "string" && m.modelId.trim().length > 0)
      .map((m) => `${m.modelId!.trim()}\t${(m.name ?? m.modelId!).trim()}`)
      .join("\n");
    const parsed = parseAgyModelsOutput(lines);
    if (parsed.length > 0) {
      return parsed;
    }
  }

  const modelOpt = result.configOptions?.find((o) => o.id === "model");
  const thoughtOpt = result.configOptions?.find((o) => o.id === "thought_level");
  if (!modelOpt?.options?.length) {
    return [];
  }
  const reasoningLevels = sortReasoningLevels(
    (thoughtOpt?.options ?? [])
      .map((o) => o.value?.trim().toLowerCase())
      .filter((v): v is string => Boolean(v)),
  );
  return modelOpt.options
    .filter((o) => typeof o.value === "string" && o.value.trim().length > 0)
    .map((o) => ({
      id: o.value!.trim(),
      name: (o.name ?? o.value!).trim(),
      provider: AGY_BUILTIN_PROVIDER_ID,
      api: AGY_API_ID,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      supportsThinking: true,
      supportsTools: true,
      inputModalities: ["text", "image"],
      priceTier: deriveAgyPriceTier(o.value!.trim()),
      ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
    }));
}

export function toAcpMcpServers(
  specs: readonly RuntimeMcpServerSpec[] | undefined,
): Array<Record<string, unknown>> {
  if (!specs || specs.length === 0) {
    return [];
  }
  const out: Array<Record<string, unknown>> = [];
  for (const spec of specs) {
    const transport = spec.transport ?? (spec.url ? "http" : "stdio");
    const serverName = resolveAcpMcpServerName(spec);
    const timeoutSeconds =
      typeof spec.timeoutSeconds === "number" &&
      Number.isFinite(spec.timeoutSeconds) &&
      spec.timeoutSeconds > 0
        ? Math.floor(spec.timeoutSeconds)
        : isMiraToolsServerName(serverName)
          ? DEFAULT_MIRA_TOOLS_TIMEOUT_SECONDS
          : undefined;
    if (transport === "http" && spec.url) {
      const headers = Object.entries(spec.headers ?? {}).map(([name, value]) => ({
        name,
        value,
      }));
      out.push({
        type: "http",
        name: serverName,
        url: spec.url,
        headers,
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      });
    } else if (spec.command) {
      const env = Object.entries(spec.env ?? {}).map(([name, value]) => ({
        name,
        value,
      }));
      out.push({
        name: serverName,
        command: spec.command,
        args: [...(spec.args ?? [])],
        env,
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      });
    }
  }
  return out;
}

export function buildAgySystemPromptAppend(
  systemPrompt: string | undefined,
  hasMiraToolsMcp: boolean,
  readOnly = false,
): string | undefined {
  const parts: string[] = [];
  if (hasMiraToolsMcp) {
    parts.push(
      [
        "# Mira Host Integration",
        "You are running inside Mira. Mira orchestrates teammates, team mode, user questions, virtual state resources, memory, and plugins via the Mira MCP server (`mira-tools`, or the session-scoped `mira-tools_<id>` alias shown in your MCP catalog).",
        "IMPORTANT: Do NOT call Antigravity built-in orchestration or user-question tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `swarm`, `run_workflow`, `ask_question`); they are hard-blocked by Mira host policy.",
        "Always use the corresponding tools exposed by the Mira MCP server (`mira-tools` / `mira-tools_<id>`) instead. Use the exact server name listed in your active MCP catalog.",
        "Core Mira MCP tool parameter shapes (exact keys):",
        "- `mira_read_resource`: `{ \"path\": \"team://roles\" | \"team://plan\" | \"team://guard\" | \"agent://<id>/yield\" | ... }` (use `path`, NOT `uri`). Supported URI prefixes ONLY: `team://`, `agent://`, `contract://`, `proc://`, `memory://`. Do NOT call `mira_read_resource` with `git://`, `issue://`, `pr://`, `session://`, or local filesystem paths — use native `read_file` or `run_command` (`git`, `gh`) instead.",
        "- `mira_write_resource`: `{ \"path\": \"team://plan\" | \"agent://<id>\" | ..., \"content\": \"...\" }` (use `path` and `content`, NOT `uri`; for `team://plan`, `content` must be a valid JSON string). Supported URI prefixes ONLY: `team://`, `agent://`, `contract://`, `proc://`, `memory://`.",
        "- `task`: `{ \"tasks\": [{ \"agent\": \"<roleId>\", \"name\": \"<short label>\", \"task\": \"<assignment>\" }] }` (required keys inside each item are `agent`, `name`, `task` — NOT `role` or `prompt`).",
        "- `wait`: `{ \"agentIds\": [\"agent_...\"], \"timeoutMs\": 60000 }` (or omit `agentIds` to wait for any running teammate).",
        "- `team_mode`: `{ \"mode\": \"on\" | \"off\" | \"status\" }`.",
        "- `ask`: `{ \"title\": \"...\", \"fields\": [{ \"name\": \"...\", \"label\": \"...\", \"type\": \"radio\" | \"text\" | \"checkbox\", \"options\": [{ \"value\": \"...\", \"label\": \"...\" }] }] }` (or shorthand `{ \"question\": \"...\", \"options\": [...] }`).",
        "- `report_outcome`: `{ \"state\": \"done\" | \"needs_user\" | \"blocked\" | \"background\" | \"can_close\", \"summary\": \"...\", \"detail\": \"...\" }` (use `state`, NOT `outcome`).",
        "For any other `mira-tools` MCP tool, inspect its schema file before invoking.",
        readOnly
          ? "This is a read-only subagent session: workspace write tools (`write_file`, `edit_file`) and shell execution (`run_command`) are blocked by Mira host policy. Use only read-only workspace tools (e.g. `read_file`) and Mira MCP tools."
          : "Continue using your native workspace file and shell tools (`read_file`, `edit_file`, `write_file`, `run_command`) for local files and terminal commands, unless Mira team mode instructs you to delegate edits via `task`.",
      ].join("\n"),
    );
  }
  const trimmed = systemPrompt?.trim();
  if (trimmed) {
    parts.push(trimmed);
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function mapThinkingLevelToAcp(level: ThinkingLevel): ThinkingLevel | undefined {
  switch (level) {
    case "none":
    case "off":
      return undefined;
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "max":
      return "xhigh";
  }
}

function classifyAgyTool(
  toolName: string,
  kind?: string,
): ToolClass {
  const lower = toolName.toLowerCase();
  if (AGY_EXEC_TOOL_NAMES.has(lower) || kind === "execute") {
    return "exec";
  }
  if (AGY_WRITE_TOOL_NAMES.has(lower) || kind === "edit") {
    return "workspace-write";
  }
  if (AGY_NETWORK_TOOL_NAMES.has(lower) || kind === "fetch") {
    return "network";
  }
  return "read-only";
}

function pickPermissionOptionId(
  options: readonly AcpPermissionOption[] | undefined,
  allow: boolean,
): string {
  if (options && options.length > 0) {
    const match = options.find((o) =>
      allow
        ? o.kind === "allow_once" || o.optionId === "allow"
        : o.kind === "reject_once" || o.optionId === "deny",
    );
    if (match?.optionId) {
      return match.optionId;
    }
    const fallback = options.find((o) =>
      allow
        ? o.kind?.includes("allow")
        : o.kind?.includes("reject") || o.kind?.includes("deny"),
    );
    if (fallback?.optionId) {
      return fallback.optionId;
    }
  }
  return allow ? "allow" : "deny";
}

function formatTurnContextBlock(turnContext: TurnContext): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(turnContext)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      lines.push(`${key}: ${value.join(", ")}`);
    } else {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  if (lines.length === 0) {
    return "";
  }
  return `<mira_turn_context>\n${lines.join("\n")}\n</mira_turn_context>`;
}

function normalizeAdditionalDirectories(
  cwd: string,
  allowedWriteRoots?: readonly string[],
): string[] {
  if (!allowedWriteRoots || allowedWriteRoots.length === 0) {
    return [];
  }
  const resolvedCwd = path.resolve(cwd);
  const dirs: string[] = [];
  const seen = new Set<string>([resolvedCwd]);
  for (const root of allowedWriteRoots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    const abs = path.resolve(trimmed);
    if (seen.has(abs)) continue;
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        seen.add(abs);
        dirs.push(abs);
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return dirs;
}

function extractEditedPaths(
  toolName: string,
  args: Record<string, unknown> | undefined,
  locations: ReadonlyArray<{ readonly path?: string }> | undefined,
): string[] {
  const paths = new Set<string>();
  for (const loc of locations ?? []) {
    if (typeof loc.path === "string" && loc.path.trim().length > 0) {
      paths.add(loc.path.trim());
    }
  }
  if (args) {
    for (const key of ["Path", "path", "TargetFile", "targetFile", "filePath"]) {
      const val = args[key];
      if (typeof val === "string" && val.trim().length > 0) {
        paths.add(val.trim());
      }
    }
  }
  if (paths.size === 0 && AGY_WRITE_TOOL_NAMES.has(toolName.toLowerCase())) {
    return [];
  }
  return [...paths];
}

function extractToolErrorText(
  rawOutput: unknown,
  content: unknown,
): string {
  if (typeof rawOutput === "string" && rawOutput.trim().length > 0) {
    return rawOutput.trim();
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (
        typeof part === "object" &&
        part !== null &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        texts.push((part as { text: string }).text);
      }
    }
    if (texts.length > 0) {
      return texts.join("\n").trim();
    }
  }
  return "Tool execution failed";
}

interface ActiveTurnState {
  readonly queue: AsyncQueue<RuntimeEvent>;
  readonly startedToolCalls: Set<string>;
  readonly suppressedToolCalls: Set<string>;
  readonly unwrappedToolNames: Map<string, string>;
  lastUsage?: TokenUsage;
  lastContextTokens?: number;
  readonly thinkingLevel?: ThinkingLevel;
  aborted: boolean;
  ended: boolean;
}

interface ActiveExecLeaseEntry {
  readonly lease: ExecSlotLease;
  readonly commandLine: string;
  readonly allowedAtMs: number;
  readonly isDaemon: boolean;
}

const AGY_UNTRUSTED_READ_PATH_KEYS = [
  "Path",
  "path",
  "TargetFile",
  "targetFile",
  "filePath",
  "file_path",
  "SearchPath",
  "searchPath",
  "search_path",
  "SearchDirectory",
  "searchDirectory",
  "search_dir",
  "DirectoryPath",
  "directoryPath",
  "directory",
  "dir",
  "TargetDirectory",
  "targetDirectory",
  "cwd",
  "root",
  "url",
  "Url",
  "uri",
  "Uri",
] as const;

function isAgySensitiveRelativePath(relReal: string, base: string): boolean {
  const segs = relReal.split(path.sep);
  if (
    segs.includes(".git") ||
    segs.includes(".ssh") ||
    segs.includes(".aws") ||
    segs.includes(".gnupg")
  ) {
    return true;
  }
  const lower = base.toLowerCase();
  if (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".npmrc" ||
    lower === ".netrc" ||
    lower === ".git-credentials" ||
    lower === "credentials.json" ||
    lower === "id_rsa" ||
    lower === "id_ed25519" ||
    lower === "id_ecdsa" ||
    lower === "id_dsa" ||
    lower.startsWith("id_rsa.") ||
    lower.startsWith("id_ed25519.") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx")
  ) {
    return true;
  }
  return false;
}

function isAgyReadPathConfinedToRoot(
  rootDir: string,
  rawTarget: string,
): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return false;
  }
  const lexicalRoot = path.resolve(rootDir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(lexicalRoot);
  } catch {
    return false;
  }
  const lexicalTarget = path.resolve(lexicalRoot, trimmed);
  const relLex = path.relative(lexicalRoot, lexicalTarget);
  const relRealBase = path.relative(realRoot, lexicalTarget);
  const lexOk = !relLex.startsWith("..") && !path.isAbsolute(relLex);
  const realBaseOk = !relRealBase.startsWith("..") && !path.isAbsolute(relRealBase);
  if (!lexOk && !realBaseOk) return false;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(lexicalTarget);
  } catch {
    return false;
  }
  const relReal = path.relative(realRoot, realTarget);
  if (relReal.startsWith("..") || path.isAbsolute(relReal)) return false;
  if (isAgySensitiveRelativePath(relReal, path.basename(realTarget))) return false;
  return true;
}

class AgyRuntimeSession implements RuntimeSession {
  readonly ref: SessionRef;
  private readonly runtime: AgyRuntime;
  private readonly cwd: string;
  private readonly mcpServers: readonly RuntimeMcpServerSpec[];
  private permissionMode: PermissionMode;
  private readonly readOnly: boolean;
  private readonly untrustedOrigin: boolean;
  private allowedWriteRoots: readonly string[];
  private readonly evaluateToolPermission?: ToolPermissionEvaluator;
  private readonly acquireExecSlot?: ExecSlotAcquirer;
  private readonly sessionAllowlistedTools = new Set<string>();
  private readonly policyDeniedReasons = new Map<string, string>();
  private readonly activeExecLeases = new Map<string, ActiveExecLeaseEntry>();
  private readonly pendingExecSlotWaiters = new Set<AbortController>();
  private readonly pendingApprovals = new Map<
    ApprovalRequestId,
    {
      readonly resolve: (decision: Decision) => void;
      readonly toolName: string;
    }
  >();
  private activeTurn?: ActiveTurnState;
  /** Level the backend last accepted, which may differ from the requested one. */
  private appliedThinkingLevel?: ThinkingLevel;
  private lastTurnContextJson?: string;
  private lastTurnContext?: TurnContext;
  private lastTurnEndedAt?: number;
  private disposed = false;

  constructor(
    runtime: AgyRuntime,
    sessionId: string,
    opts: {
      readonly cwd: string;
      readonly mcpServers?: readonly RuntimeMcpServerSpec[];
      readonly permissionMode?: PermissionMode;
      readonly readOnly?: boolean;
      readonly untrustedOrigin?: boolean;
      readonly allowedWriteRoots?: readonly string[];
      readonly evaluateToolPermission?: ToolPermissionEvaluator;
      readonly acquireExecSlot?: ExecSlotAcquirer;
    },
  ) {
    this.runtime = runtime;
    this.cwd = opts.cwd;
    this.mcpServers = opts.mcpServers ?? [];
    this.permissionMode = opts.permissionMode ?? "default";
    this.readOnly = opts.readOnly === true;
    this.untrustedOrigin = opts.untrustedOrigin === true;
    this.allowedWriteRoots = opts.allowedWriteRoots ?? [];
    this.evaluateToolPermission = opts.evaluateToolPermission;
    this.acquireExecSlot = opts.acquireExecSlot;
    this.ref = {
      runtimeId: AGY_RUNTIME_ID,
      sessionId,
      cwd: opts.cwd,
    };
  }

  prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
    if (this.disposed) {
      const q = new AsyncQueue<RuntimeEvent>();
      q.push({ type: "turn.end", reason: "error", error: "Session is disposed" });
      q.close();
      return q;
    }

    const queue = new AsyncQueue<RuntimeEvent>();
    const turn: ActiveTurnState = {
      queue,
      startedToolCalls: new Set(),
      suppressedToolCalls: new Set(),
      unwrappedToolNames: new Map(),
      thinkingLevel: this.appliedThinkingLevel,
      aborted: false,
      ended: false,
    };
    this.activeTurn = turn;

    void this.runPromptTurn(turn, input);
    return queue;
  }

  private async runPromptTurn(
    turn: ActiveTurnState,
    input: UserInput,
  ): Promise<void> {
    const promptBlocks: Array<Record<string, unknown>> = [];

    if (input.turnContext) {
      this.lastTurnContext = input.turnContext;
      const serialized = JSON.stringify(input.turnContext);
      if (serialized !== this.lastTurnContextJson) {
        this.lastTurnContextJson = serialized;
        const blockText = formatTurnContextBlock(input.turnContext);
        if (blockText) {
          promptBlocks.push({ type: "text", text: blockText });
        }
      }
    }

    promptBlocks.push({ type: "text", text: input.text });

    for (const att of input.attachments ?? []) {
      if (att.type === "image" && att.content && att.mimeType) {
        promptBlocks.push({
          type: "image",
          data: att.content,
          mimeType: att.mimeType,
        });
      } else if (att.type === "text" && att.content) {
        const label = att.name ? `[Attachment: ${att.name}]\n` : "";
        promptBlocks.push({ type: "text", text: `${label}${att.content}` });
      } else if (att.path) {
        promptBlocks.push({
          type: "text",
          text: `[Attached file: ${att.path}]`,
        });
      }
    }

    try {
      const client = await this.runtime.ensureConnected();
      const result = await client.request<AcpPromptResult>(
        "session/prompt",
        {
          sessionId: this.ref.sessionId,
          prompt: promptBlocks,
        },
        0,
      );

      if (result?.usage) {
        turn.lastUsage = {
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
          ...(result.usage.cachedReadTokens !== undefined
            ? { cacheReadTokens: result.usage.cachedReadTokens }
            : {}),
          ...(result.usage.cachedWriteTokens !== undefined
            ? { cacheWriteTokens: result.usage.cachedWriteTokens }
            : {}),
          ...(result.usage.thoughtTokens !== undefined
            ? { reasoningTokens: result.usage.thoughtTokens }
            : {}),
        };
      }
      if (turn.lastUsage || turn.lastContextTokens !== undefined) {
        const usageTokens: TokenUsage = {
          inputTokens: turn.lastUsage?.inputTokens ?? 0,
          outputTokens: turn.lastUsage?.outputTokens ?? 0,
          ...(turn.lastUsage?.cacheReadTokens !== undefined
            ? { cacheReadTokens: turn.lastUsage.cacheReadTokens }
            : {}),
          ...(turn.lastUsage?.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: turn.lastUsage.cacheWriteTokens }
            : {}),
          ...(turn.lastUsage?.reasoningTokens !== undefined
            ? { reasoningTokens: turn.lastUsage.reasoningTokens }
            : {}),
          ...(turn.lastContextTokens !== undefined
            ? { contextTokens: turn.lastContextTokens }
            : {}),
        };
        turn.queue.push({
          type: "usage",
          tokens: usageTokens,
          ...(turn.thinkingLevel ? { thinkingLevel: turn.thinkingLevel } : {}),
        });
      }
      const stopReason = result?.stopReason;
      const reason =
        turn.aborted || stopReason === "cancelled" ? "aborted" : "done";
      this.finishTurn(turn, { type: "turn.end", reason });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (turn.aborted) {
        this.finishTurn(turn, { type: "turn.end", reason: "aborted" });
      } else {
        this.finishTurn(turn, {
          type: "turn.end",
          reason: "error",
          error: message,
        });
      }
    }
  }

  private releaseLeaseSafe(lease: ExecSlotLease): void {
    try {
      lease.release();
    } catch {
      // Idempotent best-effort release.
    }
  }

  private async settleExecLease(
    entry: ActiveExecLeaseEntry,
    rootPid: number | undefined,
  ): Promise<void> {
    // Long-running daemon services (e.g. dev servers) and Windows (no POSIX `ps`)
    // always release immediately at tool.end.
    if (entry.isDaemon || !rootPid || process.platform === "win32") {
      this.releaseLeaseSafe(entry.lease);
      return;
    }
    try {
      let processes = await this.runtime.listProcesses().catch(() => undefined);
      if (processes === undefined) {
        // Transient `ps` failure / timeout under load: retry once before falling back to release.
        await new Promise((resolve) => setTimeout(resolve, 50));
        processes = await this.runtime.listProcesses().catch(() => undefined);
      }
      if (processes) {
        const matched = findMatchingDescendant({
          rootPid,
          commandLine: entry.commandLine,
          allowedAtMs: entry.allowedAtMs,
          excludePids: this.runtime.getTrackedBackgroundPids(),
          processes,
        });
        if (matched) {
          try {
            entry.lease.attachPid?.(matched.pid);
          } catch {
            // Best-effort PID attachment.
          }
          this.runtime.trackBackgroundExecLease({
            pid: matched.pid,
            startToken: matched.startToken,
            lease: entry.lease,
          });
          return;
        }
      }
    } catch {
      // Fall through to immediate release when process inspection fails.
    }
    this.releaseLeaseSafe(entry.lease);
  }

  private handleExecToolEnd(key: string): void {
    const entry = this.activeExecLeases.get(key);
    if (!entry) return;
    this.activeExecLeases.delete(key);
    if (entry.isDaemon) {
      this.releaseLeaseSafe(entry.lease);
      return;
    }
    const rootPid = this.runtime.getClientPid();
    if (!rootPid) {
      this.releaseLeaseSafe(entry.lease);
      return;
    }
    void this.settleExecLease(entry, rootPid);
  }

  private abortPendingExecSlotWaiters(): void {
    for (const ac of [...this.pendingExecSlotWaiters]) {
      this.pendingExecSlotWaiters.delete(ac);
      ac.abort();
    }
  }

  private settleActiveExecLeasesOnExit(rootPidSnapshot: number | undefined): void {
    this.abortPendingExecSlotWaiters();
    for (const [key, entry] of [...this.activeExecLeases.entries()]) {
      this.activeExecLeases.delete(key);
      if (entry.isDaemon || !rootPidSnapshot) {
        this.releaseLeaseSafe(entry.lease);
      } else {
        void this.settleExecLease(entry, rootPidSnapshot);
      }
    }
  }

  private finishTurn(
    turn: ActiveTurnState,
    terminalEvent: Extract<RuntimeEvent, { readonly type: "turn.end" }>,
  ): void {
    if (turn.ended) {
      return;
    }
    turn.ended = true;
    this.lastTurnEndedAt = Date.now();
    // Settle any leases whose tool call never reached `tool.end`: daemon/finished
    // commands release immediately, while a still-running non-daemon descendant
    // is handed off to the shared process watcher until exit. Leases already in
    // the watcher are untouched.
    this.settleActiveExecLeasesOnExit(this.runtime.getClientPid());
    turn.queue.push(terminalEvent);
    turn.queue.close();
    if (this.activeTurn === turn) {
      this.activeTurn = undefined;
    }
  }

  handleSessionUpdate(update: Record<string, unknown>): void {
    const turn = this.activeTurn;
    if (!turn || turn.ended) {
      return;
    }
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (kind === "agent_thought_chunk") {
      const content = update.content as { readonly text?: unknown } | undefined;
      if (typeof content?.text === "string" && content.text.length > 0) {
        turn.queue.push({ type: "thinking.delta", text: content.text });
      }
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = update.content as { readonly text?: unknown } | undefined;
      if (typeof content?.text === "string" && content.text.length > 0) {
        turn.queue.push({ type: "text.delta", text: content.text });
      }
      return;
    }

    if (kind === "usage_update") {
      // Standard ACP `usage_update.used` reports the latest request's actual
      // context window occupancy (non-cumulative). Always overwrite with the
      // most recent value rather than summing across internal tool steps.
      if (
        typeof update.used === "number" &&
        Number.isFinite(update.used) &&
        update.used >= 0
      ) {
        turn.lastContextTokens = Math.floor(update.used);
      }
      const meta = update._meta as
        | {
            readonly antigravity?: {
              readonly turnUsage?: {
                readonly inputTokens?: number;
                readonly outputTokens?: number;
                readonly cachedReadTokens?: number;
                readonly cachedWriteTokens?: number;
                readonly thoughtTokens?: number;
              };
            };
          }
        | undefined;
      const tu = meta?.antigravity?.turnUsage;
      if (tu) {
        turn.lastUsage = {
          inputTokens: tu.inputTokens ?? 0,
          outputTokens: tu.outputTokens ?? 0,
          ...(tu.cachedReadTokens !== undefined
            ? { cacheReadTokens: tu.cachedReadTokens }
            : {}),
          ...(tu.cachedWriteTokens !== undefined
            ? { cacheWriteTokens: tu.cachedWriteTokens }
            : {}),
          ...(tu.thoughtTokens !== undefined
            ? { reasoningTokens: tu.thoughtTokens }
            : {}),
        };
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId =
        typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!toolCallId) {
        return;
      }
      const rawName = typeof update.name === "string" ? update.name : "";
      const rawArgs =
        typeof update.args === "object" && update.args !== null
          ? (update.args as Record<string, unknown>)
          : typeof update.rawInput === "object" && update.rawInput !== null
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
      const status = typeof update.status === "string" ? update.status : "";

      // Suppress noisy internal MCP schema self-read calls for `mira-tools`.
      if (
        rawName === "read_file" &&
        typeof rawArgs?.Path === "string" &&
        AGY_MIRA_SCHEMA_READ_RE.test(rawArgs.Path)
      ) {
        turn.suppressedToolCalls.add(toolCallId);
        if (status === "completed" || status === "failed") {
          turn.suppressedToolCalls.delete(toolCallId);
        }
        return;
      }
      if (turn.suppressedToolCalls.has(toolCallId)) {
        if (status === "completed" || status === "failed") {
          turn.suppressedToolCalls.delete(toolCallId);
        }
        return;
      }

      // Unwrap `call_mcp_tool` calls targeting `mira-tools` into native Mira tool names.
      let displayName = rawName || turn.unwrappedToolNames.get(toolCallId) || "tool";
      let displayInput: unknown = rawArgs ?? {};
      if (
        rawName === "call_mcp_tool" &&
        isMiraToolsServerName(rawArgs?.ServerName) &&
        typeof rawArgs?.ToolName === "string" &&
        rawArgs.ToolName.trim().length > 0
      ) {
        displayName = rawArgs.ToolName.trim();
        displayInput =
          typeof rawArgs.Arguments === "object" && rawArgs.Arguments !== null
            ? rawArgs.Arguments
            : {};
        turn.unwrappedToolNames.set(toolCallId, displayName);
      }

      if (!turn.startedToolCalls.has(toolCallId)) {
        turn.startedToolCalls.add(toolCallId);
        turn.queue.push({
          type: "tool.start",
          id: toolCallId,
          name: displayName,
          input: displayInput,
        });
      }

      if (status === "completed" || status === "failed") {
        this.handleExecToolEnd(toolCallId);
        const locations = Array.isArray(update.locations)
          ? (update.locations as ReadonlyArray<{ readonly path?: string }>)
          : undefined;
        if (
          status === "completed" &&
          (update.kind === "edit" || AGY_WRITE_TOOL_NAMES.has(rawName.toLowerCase()))
        ) {
          for (const changedPath of extractEditedPaths(rawName, rawArgs, locations)) {
            turn.queue.push({ type: "file.changed", path: changedPath });
          }
        }
        const policyDenialReason =
          status === "failed" ? this.policyDeniedReasons.get(toolCallId) : undefined;
        if (policyDenialReason !== undefined) {
          this.policyDeniedReasons.delete(toolCallId);
        }
        turn.queue.push({
          type: "tool.end",
          id: toolCallId,
          output: policyDenialReason ?? update.rawOutput ?? update.content ?? "",
          ...(status === "failed"
            ? {
                error:
                  policyDenialReason ??
                  extractToolErrorText(update.rawOutput, update.content),
              }
            : {}),
        });
      }
    }
  }

  async handlePermissionRequest(
    params: AcpPermissionRequestParams,
  ): Promise<{ readonly outcome: { readonly outcome: "selected"; readonly optionId: string } }> {
    const toolCall = params.toolCall;
    const rawName = toolCall?.name?.trim() ?? "";
    const args = toolCall?.args ?? toolCall?.rawInput ?? {};

    // 1. Hard-block Antigravity's built-in orchestration & user-question tools
    // so Mira remains the single source of truth for team mode and asks.
    if (BLOCKED_AGY_BUILTIN_TOOLS.has(rawName)) {
      if (toolCall?.toolCallId) {
        this.policyDeniedReasons.set(
          toolCall.toolCallId,
          `Blocked by Mira policy: built-in tool "${rawName}" is disabled inside Mira; use Mira's MCP host tools (\`task\`, \`ask\`, \`team_mode\`) instead.`,
        );
      }
      return {
        outcome: {
          outcome: "selected",
          optionId: pickPermissionOptionId(params.options, false),
        },
      };
    }

    // 2. Mira host MCP tools (`mira-tools`) enforce Mira's own permission policy
    // and hooks inside Core tool execution; allow them through ACP directly.
    if (
      rawName === "call_mcp_tool" &&
      isMiraToolsServerName(args.ServerName)
    ) {
      return {
        outcome: {
          outcome: "selected",
          optionId: pickPermissionOptionId(params.options, true),
        },
      };
    }

    // 3. In Mira team mode, refuse direct workspace file writes by the lead so
    // edits are delegated via Mira's `task` tool.
    if (
      this.lastTurnContext?.team_mode === "on" &&
      AGY_WRITE_TOOL_NAMES.has(rawName.toLowerCase())
    ) {
      if (toolCall?.toolCallId) {
        this.policyDeniedReasons.set(
          toolCall.toolCallId,
          `Blocked by Mira team mode: direct workspace write ("${rawName}") by the lead is disabled; delegate edits via Mira's \`task\` tool.`,
        );
      }
      return {
        outcome: {
          outcome: "selected",
          optionId: pickPermissionOptionId(params.options, false),
        },
      };
    }

    // 3b. Read-only subagent sessions must never execute workspace write or
    // shell execution tools, regardless of permissionMode (including turbo).
    const toolClass = classifyAgyTool(rawName, toolCall?.kind);
    if (
      this.readOnly &&
      (toolClass === "workspace-write" || toolClass === "exec")
    ) {
      if (toolCall?.toolCallId) {
        this.policyDeniedReasons.set(
          toolCall.toolCallId,
          `Blocked by Mira read-only policy: tool "${rawName}" is disabled in this read-only subagent session.`,
        );
      }
      return {
        outcome: {
          outcome: "selected",
          optionId: pickPermissionOptionId(params.options, false),
        },
      };
    }

    // 4. Evaluate native workspace tool permissions through Mira's policy.
    const normalizedName = rawName.trim().toLowerCase();
    const toolAllowlisted = this.sessionAllowlistedTools.has(normalizedName);
    const hasArgPath = [
      "Path",
      "path",
      "TargetFile",
      "targetFile",
      "filePath",
      "file_path",
      "paths",
      "Paths",
    ].some((key) => {
      const val = args[key];
      if (typeof val === "string") return val.trim().length > 0;
      if (Array.isArray(val)) {
        return val.some((item) => typeof item === "string" && item.trim().length > 0);
      }
      return false;
    });
    const locationPaths = (toolCall?.locations ?? [])
      .map((loc) => (typeof loc.path === "string" ? loc.path.trim() : ""))
      .filter((p) => p.length > 0);
    const evalInput =
      !hasArgPath && locationPaths.length > 0
        ? { ...args, paths: locationPaths }
        : args;
    if (this.untrustedOrigin && toolClass === "read-only") {
      const candidatePaths: string[] = [];
      for (const key of AGY_UNTRUSTED_READ_PATH_KEYS) {
        const val = args[key];
        if (typeof val === "string" && val.trim().length > 0) {
          candidatePaths.push(val.trim());
        }
      }
      for (const listKey of ["paths", "Paths"] as const) {
        const list = args[listKey];
        if (Array.isArray(list)) {
          for (const item of list) {
            if (typeof item === "string" && item.trim().length > 0) {
              candidatePaths.push(item.trim());
            }
          }
        }
      }
      for (const locPath of locationPaths) {
        candidatePaths.push(locPath);
      }
      if (
        candidatePaths.length === 0 ||
        candidatePaths.some((p) => !isAgyReadPathConfinedToRoot(this.cwd, p))
      ) {
        if (toolCall?.toolCallId) {
          this.policyDeniedReasons.set(
            toolCall.toolCallId,
            `Blocked by Mira untrusted-origin policy: "${rawName}" may only read files inside this session's worktree.`,
          );
        }
        return {
          outcome: {
            outcome: "selected",
            optionId: pickPermissionOptionId(params.options, false),
          },
        };
      }
    }
    const preparing = this.evaluateToolPermission?.prepare?.(evalInput);
    if (preparing) await preparing;
    const needsApproval = this.evaluateToolPermission
      ? this.evaluateToolPermission({
          mode: this.permissionMode,
          cwd: this.cwd,
          allowedWriteRoots: this.allowedWriteRoots,
          toolName: rawName,
          toolClass,
          input: evalInput,
          toolAllowlisted,
          away: this.lastTurnContext?.presence === "away",
        })
      : this.permissionMode === "review" ||
        (this.permissionMode === "default" &&
          toolClass !== "read-only" &&
          !toolAllowlisted);

    let allowed = !needsApproval;

    if (needsApproval) {
      const turn = this.activeTurn;
      if (!turn || turn.ended) {
        return {
          outcome: {
            outcome: "selected",
            optionId: pickPermissionOptionId(params.options, false),
          },
        };
      }

      const approvalId: ApprovalRequestId =
        toolCall?.toolCallId || `agy-perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const decision = await new Promise<Decision>((resolve) => {
        this.pendingApprovals.set(approvalId, { resolve, toolName: rawName });
        turn.queue.push({
          type: "approval.request",
          id: approvalId,
          action: rawName || "tool",
          detail: {
            toolName: rawName,
            toolClass,
            title: toolCall?.title,
            input: args,
          },
        });
      });

      if (decision.kind === "allow") {
        if (decision.scope === "session" || decision.scope === "always") {
          this.sessionAllowlistedTools.add(normalizedName);
        }
        allowed = true;
      } else {
        allowed = false;
      }
    }

    if (!allowed) {
      return {
        outcome: {
          outcome: "selected",
          optionId: pickPermissionOptionId(params.options, false),
        },
      };
    }

    // 5. Acquire a machine-wide heavy-task slot only AFTER permission is granted.
    // On `tool.end`, non-daemon commands that outlive `WaitMsBeforeAsync` are matched
    // against live `agy acp` descendants by command line + start time and held in the
    // shared background watcher until exit.
    if (
      this.acquireExecSlot &&
      (AGY_EXEC_TOOL_NAMES.has(normalizedName) || toolClass === "exec")
    ) {
      const command =
        typeof args.CommandLine === "string"
          ? args.CommandLine
          : typeof args.command === "string"
            ? args.command
            : "";
      if (command.trim().length > 0) {
        const isDaemon = args.IsDaemon === true || args.isDaemon === true;
        const effectiveCwd =
          typeof args.Cwd === "string" && args.Cwd.trim()
            ? args.Cwd.trim()
            : typeof args.cwd === "string" && args.cwd.trim()
              ? args.cwd.trim()
              : this.cwd;
        const toolCallId = toolCall?.toolCallId;
        const leaseKey =
          toolCallId || `agy-exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const ac = new AbortController();
        this.pendingExecSlotWaiters.add(ac);
        const turnAtRequest = this.activeTurn;
        let lease: ExecSlotLease | undefined;
        try {
          lease = await this.acquireExecSlot({
            command,
            cwd: effectiveCwd,
            ...(toolCallId ? { toolCallId } : {}),
            signal: ac.signal,
            onWait: (wait) => {
              if (!toolCallId || !turnAtRequest || turnAtRequest.ended) return;
              turnAtRequest.queue.push({
                type: "tool.update",
                id: toolCallId,
                output: "",
                progress: { kind: "waiting", wait } as unknown as ToolProgress,
              });
            },
          });
        } catch {
          return {
            outcome: {
              outcome: "selected",
              optionId: pickPermissionOptionId(params.options, false),
            },
          };
        } finally {
          this.pendingExecSlotWaiters.delete(ac);
        }

        if (
          this.disposed ||
          ac.signal.aborted ||
          (turnAtRequest && (turnAtRequest.ended || turnAtRequest.aborted))
        ) {
          if (lease) {
            this.releaseLeaseSafe(lease);
          }
          return {
            outcome: {
              outcome: "selected",
              optionId: pickPermissionOptionId(params.options, false),
            },
          };
        }

        if (lease) {
          const prev = this.activeExecLeases.get(leaseKey);
          if (prev) {
            this.activeExecLeases.delete(leaseKey);
            this.releaseLeaseSafe(prev.lease);
          }
          this.activeExecLeases.set(leaseKey, {
            lease,
            commandLine: command,
            allowedAtMs: Date.now(),
            isDaemon,
          });
        }
      }
    }

    return {
      outcome: {
        outcome: "selected",
        optionId: pickPermissionOptionId(params.options, true),
      },
    };
  }

  handleTransportDisconnected(err?: Error, lastClientPid?: number): void {
    this.settleActiveExecLeasesOnExit(lastClientPid ?? this.runtime.getClientPid());
    for (const [id, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      pending.resolve({ kind: "deny", reason: "ACP connection lost" });
    }
    if (this.activeTurn && !this.activeTurn.ended) {
      this.finishTurn(this.activeTurn, {
        type: "turn.end",
        reason: "error",
        error: err?.message ?? "Antigravity ACP process disconnected",
      });
    }
  }

  async abort(): Promise<void> {
    if (this.activeTurn) {
      this.activeTurn.aborted = true;
    }
    this.settleActiveExecLeasesOnExit(this.runtime.getClientPid());
    for (const [id, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      pending.resolve({ kind: "deny", reason: "Turn aborted" });
    }
    if (this.runtime.isClientConnected()) {
      const client = await this.runtime.ensureConnected();
      client.notify("session/cancel", { sessionId: this.ref.sessionId });
    }
  }

  async setModel(model: ModelRef): Promise<void> {
    const client = await this.runtime.ensureConnected();
    const { baseId, effort } = splitAgyModelAndEffort(model.id);
    await client.request("session/set_config_option", {
      sessionId: this.ref.sessionId,
      configId: "model",
      value: baseId,
    });
    this.appliedThinkingLevel = undefined;
    if (effort) {
      const acpEffort = mapThinkingLevelToAcp(effort);
      if (acpEffort) {
        await client
          .request("session/set_config_option", {
            sessionId: this.ref.sessionId,
            configId: "thought_level",
            value: acpEffort,
          })
          .then(() => {
            this.appliedThinkingLevel = acpEffort;
          })
          .catch(() => {});
      }
    }
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    const acpEffort = mapThinkingLevelToAcp(level);
    if (!acpEffort) {
      return;
    }
    const client = await this.runtime.ensureConnected();
    await client.request("session/set_config_option", {
      sessionId: this.ref.sessionId,
      configId: "thought_level",
      value: acpEffort,
    });
    this.appliedThinkingLevel = acpEffort;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    // Keep ACP in "default" mode so workspace tool permissions always route
    // through `session/request_permission` and obey Mira's 4-tier policy.
    if (this.runtime.isClientConnected()) {
      const client = await this.runtime.ensureConnected();
      await client
        .request("session/set_config_option", {
          sessionId: this.ref.sessionId,
          configId: "mode",
          value: "default",
        })
        .catch(() => {});
    }
  }

  async setAllowedWriteRoots(roots: readonly string[]): Promise<void> {
    this.allowedWriteRoots = [...roots];
  }

  async rewindToTurn(_keepTurns: number): Promise<RuntimeRewindResult> {
    const client = await this.runtime.ensureConnected();
    const forked = await client.request<AcpSessionNewResult>("session/fork", {
      sessionId: this.ref.sessionId,
      cwd: this.cwd,
      mcpServers: toAcpMcpServers(this.mcpServers),
    });
    return {
      forkedRef: {
        runtimeId: AGY_RUNTIME_ID,
        sessionId: forked.sessionId,
        cwd: this.cwd,
      },
    };
  }

  async respond(req: ApprovalRequestId, decision: Decision): Promise<void> {
    const pending = this.pendingApprovals.get(req);
    if (!pending) {
      return;
    }
    this.pendingApprovals.delete(req);
    pending.resolve(decision);
  }

  backgroundHoldUntil(): number | undefined {
    if (this.disposed || this.lastTurnEndedAt === undefined) {
      return undefined;
    }
    return this.lastTurnEndedAt + AGY_IDLE_HOLD_MS;
  }

  async dispose(options?: { readonly immediateLeaseRelease?: boolean }): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (options?.immediateLeaseRelease) {
      this.abortPendingExecSlotWaiters();
      for (const [key, entry] of [...this.activeExecLeases.entries()]) {
        this.activeExecLeases.delete(key);
        this.releaseLeaseSafe(entry.lease);
      }
    } else {
      this.settleActiveExecLeasesOnExit(this.runtime.getClientPid());
    }
    this.policyDeniedReasons.clear();
    for (const [id, pending] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      pending.resolve({ kind: "deny", reason: "Session disposed" });
    }
    if (this.activeTurn && !this.activeTurn.ended) {
      this.finishTurn(this.activeTurn, {
        type: "turn.end",
        reason: "aborted",
      });
    }
    if (this.runtime.isClientConnected()) {
      try {
        const client = await this.runtime.ensureConnected();
        await client.request("session/close", { sessionId: this.ref.sessionId }, 3_000);
      } catch {
        // Best-effort close.
      }
    }
    this.runtime.unregisterSession(this.ref.sessionId);
  }
}

const DEFAULT_AGY_CLIENT_IDLE_TIMEOUT_MS = 3 * 60_000;

export class AgyRuntime implements AgentRuntime {
  readonly id = AGY_RUNTIME_ID;
  readonly isBuiltin = false;
  readonly displayName = "Antigravity";
  private readonly commandRunner: AgyCommandRunner;
  private readonly loginRunner: AgyLoginRunner;
  private readonly platformKey: RuntimePlatformKey;
  private readonly commandArgs: readonly string[];
  private readonly dataDir?: string;
  private readonly clientFactory?: AgyRuntimeOptions["clientFactory"];
  private readonly logger?: AgyRuntimeOptions["logger"];
  private readonly modelSetRetryDelayMs: number;
  private readonly idleClientTimeoutMs: number;
  private readonly processListProvider: ProcessListProvider;
  private readonly backgroundWatcher: BackgroundExecLeaseWatcher;
  private customPath?: string;
  private client?: AgyClientLike;
  private lastKnownClientPid?: number;
  private connectPromise?: Promise<AgyClientLike>;
  private idleClientTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sessions = new Map<string, AgyRuntimeSession>();
  private cachedModels?: { readonly models: readonly ModelInfo[]; readonly fetchedAt: number };
  private lastKnownVersion?: string;
  private lastKnownAuth = false;
  /** Bumped on sign-in/out so a model probe started before it cannot restore old state. */
  private authEpoch = 0;
  private accountName?: string;
  /** Model snapshot `accountName` was read with; a newer snapshot means reading it again. */
  private accountReadFor?: AgyRuntime["cachedModels"];

  constructor(options: AgyRuntimeOptions = {}) {
    this.customPath = options.command?.trim() || undefined;
    this.dataDir = options.dataDir?.trim() || undefined;
    this.commandArgs = options.commandArgs ?? [];
    this.commandRunner = options.commandRunner ?? defaultCommandRunner;
    this.loginRunner = options.loginRunner ?? defaultLoginRunner;
    this.platformKey =
      options.platformKey ??
      (`${process.platform}-${process.arch}` as RuntimePlatformKey);
    this.clientFactory = options.clientFactory;
    this.logger = options.logger;
    this.modelSetRetryDelayMs = options.modelSetRetryDelayMs ?? 750;
    this.idleClientTimeoutMs =
      options.idleClientTimeoutMs ?? DEFAULT_AGY_CLIENT_IDLE_TIMEOUT_MS;
    this.processListProvider = options.processListProvider ?? listSystemProcesses;
    this.backgroundWatcher = new BackgroundExecLeaseWatcher({
      listProcesses: this.processListProvider,
      ...(options.backgroundPollIntervalMs !== undefined
        ? { pollIntervalMs: options.backgroundPollIntervalMs }
        : {}),
    });
  }

  getClientPid(): number | undefined {
    return this.client?.pid ?? this.lastKnownClientPid;
  }

  listProcesses(): Promise<readonly ProcessEntry[] | undefined> {
    return this.processListProvider();
  }

  getTrackedBackgroundPids(): ReadonlySet<number> {
    return this.backgroundWatcher.getTrackedPids();
  }

  trackBackgroundExecLease(input: {
    readonly pid: number;
    readonly startToken: string;
    readonly lease: ExecSlotLease;
  }): void {
    this.backgroundWatcher.track(input);
  }

  getBackgroundExecLeaseCount(): number {
    return this.backgroundWatcher.activeCount;
  }

  async checkBackgroundExecLeasesNow(): Promise<void> {
    await this.backgroundWatcher.checkNow();
  }

  capabilities(): RuntimeCapabilities {
    return AGY_CAPABILITIES;
  }

  storageArea(): StorageArea {
    return createAgyStorageArea({
      dataDir: this.dataDir ?? resolveDefaultAgyDataDir(),
    });
  }

  supportedApis(): readonly string[] {
    return [AGY_API_ID];
  }

  async setCustomPath(customPath: string | undefined): Promise<void> {
    const next = customPath?.trim() || undefined;
    if (this.customPath === next) {
      return;
    }
    this.customPath = next;
    this.cachedModels = undefined;
    await this.restart();
  }

  /** Executable installed by Mira; the user's own `agy` always wins over it. */
  private managedExecutable(): string | undefined {
    const asset = AGY_MANAGED_PLATFORMS[this.platformKey];
    return asset
      ? path.join(this.dataDir ?? resolveDefaultAgyDataDir(), "bin", asset.executable)
      : undefined;
  }

  private resolveCommand(): string | undefined {
    const own = discoverAgyExecutable(this.customPath);
    if (own) return own;
    const managed = this.managedExecutable();
    return managed && isExecutableFile(managed) ? managed : undefined;
  }

  installSpec(): RuntimeManagedInstallSpec | undefined {
    // A custom path takes precedence, so installing would not change anything.
    if (this.customPath || !AGY_MANAGED_PLATFORMS[this.platformKey]) {
      return undefined;
    }
    return {
      version: AGY_LOCKED_VERSION,
      platforms: AGY_MANAGED_PLATFORMS,
      homeDir: this.dataDir ?? resolveDefaultAgyDataDir(),
    };
  }

  async describe(): Promise<RuntimeDescriptor> {
    const cmd = this.resolveCommand();
    if (!cmd) {
      const spec = this.installSpec();
      return {
        id: AGY_RUNTIME_ID,
        label: "Antigravity",
        description: "Google Antigravity CLI (ACP) native runtime",
        source: spec ? "managed" : "external",
        state: "not-installed",
        ...(spec ? { requiredVersion: spec.version } : {}),
        unavailableReason:
          "Antigravity CLI (`agy`) not found. Install `agy` or set its path in Settings.",
      };
    }

    if (this.customPath && !this.clientFactory && !isExecutableFile(cmd)) {
      return {
        id: AGY_RUNTIME_ID,
        label: "Antigravity",
        description: "Google Antigravity CLI (ACP) native runtime",
        source: "external",
        state: "not-installed",
        unavailableReason: `Configured executable not found or not executable: ${cmd}`,
      };
    }

    return {
      id: AGY_RUNTIME_ID,
      label: "Antigravity",
      description: "Google Antigravity CLI (ACP) native runtime",
      source: cmd === this.managedExecutable() ? "managed" : "external",
      state: "ready",
      ...(this.lastKnownVersion ? { version: this.lastKnownVersion } : {}),
    };
  }

  isClientConnected(): boolean {
    return Boolean(this.client?.isConnected);
  }

  private clearIdleClientTimer(): void {
    if (this.idleClientTimer !== null) {
      clearTimeout(this.idleClientTimer);
      this.idleClientTimer = null;
    }
  }

  private scheduleIdleClientClose(): void {
    this.clearIdleClientTimer();
    if (this.idleClientTimeoutMs <= 0 || this.sessions.size > 0 || !this.client) {
      return;
    }
    this.idleClientTimer = setTimeout(() => {
      this.idleClientTimer = null;
      if (this.sessions.size > 0 || !this.client) {
        return;
      }
      const existing = this.client;
      this.client = undefined;
      void existing.close().catch(() => {});
    }, this.idleClientTimeoutMs);
    this.idleClientTimer.unref?.();
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    if (this.sessions.size === 0) {
      this.scheduleIdleClientClose();
    }
  }

  async ensureConnected(): Promise<AgyClientLike> {
    if (this.client?.isConnected) {
      return this.client;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.connectInternal();
    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = undefined;
    }
  }

  private async connectInternal(): Promise<AgyClientLike> {
    const cmd = this.resolveCommand();
    if (!cmd) {
      throw new Error(
        "Antigravity CLI (`agy`) is not installed or not found on PATH.",
      );
    }
    const profileArgs: string[] = [];
    if (!this.clientFactory) {
      const profileDir = prepareAgyProfileDir(
        this.dataDir ?? resolveDefaultAgyDataDir(),
      );
      profileArgs.push(
        "--gemini-dir",
        profileDir,
        "--app-data-dir",
        AGY_APP_DATA_DIR_NAME,
      );
    }
    const args = [
      ...this.commandArgs,
      "acp",
      "--stdio",
      "--disable-telemetry",
      "--include-default-customizations=false",
      ...profileArgs,
    ];
    const client = this.clientFactory
      ? this.clientFactory(cmd, args)
      : new AcpStdioClient({
          command: cmd,
          args,
          defaultTimeoutMs: 30_000,
          onStderr: (line) => {
            this.logger?.info(`[runtime-agy] ${line}`);
          },
        });

    client.onNotification((method, params) => {
      if (method !== "session/update" || typeof params !== "object" || params === null) {
        return;
      }
      const p = params as {
        readonly sessionId?: string;
        readonly update?: Record<string, unknown>;
      };
      if (!p.sessionId || !p.update) {
        return;
      }
      const session = this.sessions.get(p.sessionId);
      session?.handleSessionUpdate(p.update);
    });

    client.setServerRequestHandler(async (method, params) => {
      if (method === "session/request_permission") {
        const req = (params ?? {}) as AcpPermissionRequestParams;
        const session = req.sessionId ? this.sessions.get(req.sessionId) : undefined;
        if (!session) {
          return {
            outcome: {
              outcome: "selected",
              optionId: pickPermissionOptionId(req.options, false),
            },
          };
        }
        return session.handlePermissionRequest(req);
      }
      throw new Error(`Unsupported ACP client request method: ${method}`);
    });

    client.onClose((err) => {
      const closingPid = client.pid ?? this.lastKnownClientPid;
      if (this.client === client) {
        this.client = undefined;
      }
      for (const session of this.sessions.values()) {
        session.handleTransportDisconnected(err, closingPid);
      }
    });

    try {
      client.start();
      if (client.pid !== undefined) {
        this.lastKnownClientPid = client.pid;
      }

      const initResult = await client.request<{
        readonly agentInfo?: { readonly version?: string };
      }>("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "Mira",
          version: "1.0.0",
        },
      });
      if (initResult?.agentInfo?.version) {
        this.lastKnownVersion = initResult.agentInfo.version;
      }
      this.client = client;
      return client;
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
  }

  async listModels(options?: RuntimeModelQueryOptions): Promise<readonly ModelInfo[]> {
    const now = Date.now();
    if (
      !options?.refresh &&
      this.cachedModels &&
      now - this.cachedModels.fetchedAt < MODEL_CACHE_TTL_MS
    ) {
      return this.cachedModels.models;
    }

    const cmd = this.resolveCommand();
    if (!cmd) {
      this.lastKnownAuth = false;
      return [];
    }

    const epoch = this.authEpoch;
    const probe = await this.commandRunner(
      cmd,
      [...this.commandArgs, "models"],
      10_000,
    );
    if (!probe.ok || epoch !== this.authEpoch) {
      return this.cachedModels?.models ?? [];
    }
    const parsed = parseAgyModelsOutput(probe.stdout);
    this.lastKnownAuth = parsed.length > 0;
    this.cachedModels = { models: parsed, fetchedAt: now };
    return parsed;
  }

  async listBuiltinProviders(
    options?: RuntimeModelQueryOptions,
  ): Promise<readonly RuntimeBuiltinProviderInfo[]> {
    const cmd = this.resolveCommand();
    if (!cmd) {
      return [];
    }
    const models = await this.listModels(options);
    await this.refreshAccountName(cmd);
    return [
      {
        id: AGY_BUILTIN_PROVIDER_ID,
        label: "Antigravity",
        api: AGY_API_ID,
        baseUrl: "local://agy-acp",
        models,
        hasCredentials: this.lastKnownAuth || models.length > 0,
        accountSignIn: true,
        requiresApiKey: false,
      },
    ];
  }

  private async refreshAccountName(cmd: string): Promise<void> {
    const snapshot = this.cachedModels;
    if (!this.lastKnownAuth || !snapshot || snapshot === this.accountReadFor) {
      return;
    }
    this.accountReadFor = snapshot;
    const epoch = this.authEpoch;
    // Releases without `login` would take the arguments for something else.
    const version = await this.commandRunner(cmd, [...this.commandArgs, "--version"]);
    if (!version.ok || !supportsAccountCommands(version.stdout)) {
      return;
    }
    const status = await this.commandRunner(cmd, [
      ...this.commandArgs,
      "login",
      "--status",
    ]);
    if (epoch !== this.authEpoch) {
      return;
    }
    // "Signed in as user@example.com (Google OAuth)."
    this.accountName = status.ok
      ? /signed in as (\S+)/i.exec(status.stdout)?.[1]?.replace(/\.$/, "")
      : undefined;
  }

  modelProviderAccountName(providerId: string): string | undefined {
    return providerId === AGY_BUILTIN_PROVIDER_ID ? this.accountName : undefined;
  }

  hasModelProviderAuth(providerId: string): boolean {
    if (providerId !== AGY_BUILTIN_PROVIDER_ID) {
      return false;
    }
    return this.lastKnownAuth;
  }

  private authError(
    reason: RuntimeProviderAuthFailureReason,
    message: string,
    options: {
      readonly command?: string;
      readonly args?: readonly string[];
      readonly output?: string;
    } = {},
  ): RuntimeProviderAuthError {
    const windows = this.platformKey.startsWith("win32");
    const command = options.command
      ? [
          windows
            ? `& '${options.command.replaceAll("'", "''")}'`
            : quotePosixShellArg(options.command),
          ...(options.args ?? []),
        ].join(" ")
      : undefined;
    // The authorization URL carries one-time state; keep it out of error details.
    const detail = options.output?.replace(/https?:\/\/\S+/g, "<url>").trim();
    return new RuntimeProviderAuthError(
      command
        ? `${message}. Run this in ${windows ? "PowerShell" : "a terminal"}, then try again: ${command}`
        : message,
      {
        reason,
        ...(command
          ? { command, shell: windows ? ("powershell" as const) : ("terminal" as const) }
          : {}),
        ...(detail ? { detail } : {}),
      },
    );
  }

  private notInstalledError(output?: string): RuntimeProviderAuthError {
    return this.authError(
      "not-installed",
      "Antigravity CLI (`agy`) is not installed. Install it from Mira's runtime settings or run `mira runtime install agy`",
      output ? { output } : {},
    );
  }

  /** Resolves an `agy` that has the account subcommands, or throws what to do instead. */
  private async requireAccountCommand(providerId: string): Promise<string> {
    if (providerId !== AGY_BUILTIN_PROVIDER_ID) {
      throw new Error(`Unknown model provider "${providerId}"`);
    }
    const cmd = this.resolveCommand();
    if (!cmd) {
      throw this.notInstalledError();
    }
    const version = await this.commandRunner(cmd, [...this.commandArgs, "--version"]);
    if (version.code === "ENOENT") {
      throw this.notInstalledError(version.stderr);
    }
    if (version.ok && !supportsAccountCommands(version.stdout)) {
      throw this.authError(
        "outdated",
        "This Antigravity CLI version is too old to manage the account from Mira",
        { command: cmd, args: ["update"], output: version.stdout },
      );
    }
    return cmd;
  }

  /** Drops cached account state. A client with open sessions stays: closing it would break them. */
  private async resetAccountState(): Promise<void> {
    this.authEpoch += 1;
    this.accountName = undefined;
    this.cachedModels = undefined;
    this.lastKnownAuth = false;
    if (this.sessions.size === 0) {
      await this.restart();
    }
  }

  async loginModelProvider(
    providerId: string,
    options?: RuntimeModelProviderLoginOptions,
  ): Promise<RuntimeModelProviderLoginResult> {
    const cmd = await this.requireAccountCommand(providerId);
    const status = await this.commandRunner(
      cmd,
      [...this.commandArgs, "login", "--status"],
      10_000,
    );
    if (!status.ok) {
      const timeout = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
      const signal = options?.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout;
      let output = "";
      let urlSent = false;
      const result = await this.loginRunner(cmd, [...this.commandArgs, "login"], {
        signal,
        onStdout: (chunk) => {
          if (urlSent) return;
          output += chunk;
          // Require the trailing whitespace: a chunk may end in the middle of the URL.
          const url = /https:\/\/\S+(?=\s)/.exec(output)?.[0];
          if (url) {
            urlSent = true;
            options?.onAuthorizationUrl?.(url, { browserOpened: true });
          }
        },
      });
      if (!result.ok) {
        if (options?.signal?.aborted) {
          throw new Error("Sign-in was cancelled");
        }
        if (result.code === "ENOENT") {
          throw this.notInstalledError(result.stderr);
        }
        throw this.authError(
          timeout.aborted ? "timeout" : "failed",
          timeout.aborted
            ? "Antigravity sign-in was not finished in time"
            : "Antigravity sign-in did not complete",
          { command: cmd, args: ["login"], output: result.stderr },
        );
      }
      await this.resetAccountState();
    }
    const models = await this.listModels({ refresh: true });
    this.lastKnownAuth = true;
    return {
      providerId,
      alreadySignedIn: status.ok,
      modelCount: models.length,
    };
  }

  async logoutModelProvider(
    providerId: string,
  ): Promise<{ readonly removed: boolean }> {
    const cmd = await this.requireAccountCommand(providerId);
    const result = await this.commandRunner(
      cmd,
      [...this.commandArgs, "logout"],
      15_000,
    );
    if (!result.ok) {
      throw this.authError("failed", "Antigravity sign-out did not complete", {
        command: cmd,
        args: ["logout"],
        output: result.stderr,
      });
    }
    await this.resetAccountState();
    return {
      removed: !/not currently signed in/i.test(`${result.stdout}\n${result.stderr}`),
    };
  }

  private async applyInitialSessionModel(
    session: AgyRuntimeSession,
    model: ModelRef,
  ): Promise<void> {
    try {
      await session.setModel(model);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/\bUnknown model ID\b/i.test(msg)) {
        throw err;
      }
      // On cold start, `agy acp` may momentarily have an empty `availableModels` cache
      // if the initial `loadCodeAssist` fetch hit a transient EOF. Retry once after a short backoff.
      if (this.modelSetRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.modelSetRetryDelayMs));
      }
      await session.setModel(model);
    }
  }

  private syncReadOnlySessionMarker(sessionId: string, readOnly: boolean): void {
    const baseDir = this.dataDir ?? (!this.clientFactory ? resolveDefaultAgyDataDir() : undefined);
    if (readOnly && !isSafeAgySessionId(sessionId)) {
      throw new Error(
        `Refusing to start read-only Antigravity session: invalid session ID "${sessionId}" cannot be bound to read-only guard.`,
      );
    }
    if (!baseDir) return;
    if (!isSafeAgySessionId(sessionId)) return;
    const markerDir = path.join(baseDir, "config", AGY_READONLY_SESSIONS_DIR_NAME);
    const markerPath = path.join(markerDir, sessionId);
    if (readOnly) {
      try {
        fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(markerPath, "1\n", { mode: 0o600 });
      } catch (err) {
        throw new Error(
          `Failed to persist read-only guard marker for Antigravity session "${sessionId}" at "${markerPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    try {
      fs.unlinkSync(markerPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return;
      }
      throw new Error(
        `Failed to remove stale read-only guard marker for writable Antigravity session "${sessionId}" at "${markerPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async createSession(opts: SessionOptions): Promise<RuntimeSession> {
    const client = await this.ensureConnected();
    const hasMiraTools = Boolean(
      opts.mcpServers?.some((s) => s.name === MIRA_TOOLS_SERVER_NAME),
    );
    const readOnly = opts.metadata?.readOnly === true;
    const untrustedOrigin = opts.metadata?.untrustedOrigin === true;
    const appendPrompt = buildAgySystemPromptAppend(
      opts.systemPrompt,
      hasMiraTools,
      readOnly,
    );
    const additionalDirectories = untrustedOrigin
      ? []
      : normalizeAdditionalDirectories(
          opts.cwd,
          opts.allowedWriteRoots,
        );

    const created = await client.request<AcpSessionNewResult>("session/new", {
      cwd: opts.cwd,
      mcpServers: toAcpMcpServers(opts.mcpServers),
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(appendPrompt
        ? {
            _meta: {
              antigravity: {
                systemPrompt: {
                  append: appendPrompt,
                },
              },
            },
          }
        : {}),
    });

    const discovered = parseAgyModelsFromSessionResult(created);
    if (discovered.length > 0) {
      this.lastKnownAuth = true;
      this.cachedModels = { models: discovered, fetchedAt: Date.now() };
    }

    try {
      this.syncReadOnlySessionMarker(created.sessionId, readOnly);
    } catch (err) {
      await client
        .request("session/close", { sessionId: created.sessionId }, 3_000)
        .catch(() => {});
      throw err;
    }

    const session = new AgyRuntimeSession(this, created.sessionId, {
      cwd: opts.cwd,
      mcpServers: opts.mcpServers,
      permissionMode: opts.permissionMode,
      readOnly,
      untrustedOrigin,
      allowedWriteRoots: opts.allowedWriteRoots,
      evaluateToolPermission: opts.evaluateToolPermission,
      acquireExecSlot: opts.acquireExecSlot,
    });
    this.clearIdleClientTimer();
    this.sessions.set(created.sessionId, session);

    try {
      // Ensure ACP mode is "default" so tool permissions route through Mira's evaluator.
      await session.setPermissionMode(opts.permissionMode ?? "default");

      if (opts.model?.id) {
        await this.applyInitialSessionModel(session, opts.model);
      }
      if (opts.thinkingLevel) {
        await session.setThinkingLevel(opts.thinkingLevel);
      }
    } catch (err) {
      this.unregisterSession(created.sessionId);
      await client
        .request("session/close", { sessionId: created.sessionId }, 3_000)
        .catch(() => {});
      throw err;
    }

    return session;
  }

  async resumeSession(
    ref: SessionRef,
    opts?: Partial<SessionOptions>,
  ): Promise<RuntimeSession> {
    const client = await this.ensureConnected();
    const cwd = opts?.cwd ?? ref.cwd ?? process.cwd();
    const mcpServers = toAcpMcpServers(opts?.mcpServers);
    const readOnly = opts?.metadata?.readOnly === true;
    const untrustedOrigin = opts?.metadata?.untrustedOrigin === true;
    const additionalDirectories = untrustedOrigin
      ? []
      : normalizeAdditionalDirectories(
          cwd,
          opts?.allowedWriteRoots,
        );
    const payload = {
      sessionId: ref.sessionId,
      cwd,
      mcpServers,
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
    };
    this.syncReadOnlySessionMarker(ref.sessionId, readOnly);

    try {
      await client.request("session/resume", payload);
    } catch (err: unknown) {
      // Fall back to `session/load` if `session/resume` is unsupported on older ACP builds.
      if (err instanceof AcpRpcError && err.code === -32601) {
        await client.request("session/load", payload);
      } else {
        throw err;
      }
    }

    const session = new AgyRuntimeSession(this, ref.sessionId, {
      cwd,
      mcpServers: opts?.mcpServers,
      permissionMode: opts?.permissionMode,
      readOnly,
      untrustedOrigin,
      allowedWriteRoots: opts?.allowedWriteRoots,
      evaluateToolPermission: opts?.evaluateToolPermission,
      acquireExecSlot: opts?.acquireExecSlot,
    });
    this.clearIdleClientTimer();
    this.sessions.set(ref.sessionId, session);

    try {
      await session.setPermissionMode(opts?.permissionMode ?? "default");
      if (opts?.model?.id) {
        await this.applyInitialSessionModel(session, opts.model);
      }
      if (opts?.thinkingLevel) {
        await session.setThinkingLevel(opts.thinkingLevel);
      }
    } catch (err) {
      this.unregisterSession(ref.sessionId);
      await client
        .request("session/close", { sessionId: ref.sessionId }, 3_000)
        .catch(() => {});
      throw err;
    }
    return session;
  }

  async restart(): Promise<void> {
    this.clearIdleClientTimer();
    this.cachedModels = undefined;
    const existing = this.client;
    this.client = undefined;
    if (existing) {
      await existing.close();
    }
  }

  async dispose(): Promise<void> {
    this.clearIdleClientTimer();
    for (const session of [...this.sessions.values()]) {
      await session.dispose({ immediateLeaseRelease: true }).catch(() => {});
    }
    this.sessions.clear();
    this.clearIdleClientTimer();
    const existing = this.client;
    this.client = undefined;
    if (existing) {
      await existing.close();
    }
    this.backgroundWatcher.dispose();
  }
}

export function createAgyRuntime(options?: AgyRuntimeOptions): AgyRuntime {
  return new AgyRuntime(options);
}
