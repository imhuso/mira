import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Api,
  AuthInteraction,
  AuthPrompt,
  Model as PiModel,
  Provider as PiProvider,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionFactory,
  McpServerConfig as PiMcpServerConfig,
  McpServerEntry as PiMcpServerEntry,
  ModelRuntime as PiModelRuntime,
  ProviderConfig,
  ProviderModelConfig,
  Skill as PiSkill,
  ToolDefinition as PiToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { setBedrockProviderModule } from "@earendil-works/pi-ai/compat";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import {
  formatMiraClientUserAgent,
  resolveMiraProductVersionFromEnv,
} from "@mira/model-api";
import { MCP_SIGN_IN_TOOL_NAME } from "@mira/runtime-api";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  Disposable,
  ExpectedPrefixResetReason,
  ModelInfo,
  ModelPriceTier,
  ModelRef,
  OutboundPrivacyFilter,
  PermissionMode,
  PromptCacheRetention,
  RuntimeAddToTurnOptions,
  RuntimeAddToTurnResult,
  RuntimeBuiltinProviderInfo,
  RuntimeCapabilities,
  RuntimeCompletionRequest,
  RuntimeCompletionResult,
  RuntimeContextFile,
  RuntimeDescriptor,
  RuntimeEvent,
  RuntimeMcpLoginOptions,
  RuntimeMcpLoginResult,
  RuntimeMcpProbeResult,
  RuntimeMcpServerSpec,
  RuntimeModelProvider,
  RuntimeModelProviderLoginOptions,
  RuntimeModelProviderLoginResult,
  RuntimeModelQueryOptions,
  RuntimeModelSpec,
  RuntimePromptContextUpdate,
  RuntimeRewindPosition,
  RuntimeSession,
  RuntimeSessionTool,
  RuntimeSkillSpec,
  SessionOptions,
  SessionPromptCacheConfig,
  SessionRef,
  SessionShakeOptions,
  SessionShakeResult,
  ThinkingLevel,
  TokenUsage,
  ToolClass,
  ToolPermissionEvaluator,
  ToolProgress,
  TurnContext,
  UserInput,
  UserShellExecutionRecord,
} from "@mira/runtime-api";
import type { StorageArea } from "@mira/storage-api";
import { AsyncEventQueue } from "./async-queue.ts";
import {
  extractOutboundUsageCounts,
  PromptCacheInvalidationTracker,
} from "./cache-invalidation.ts";
import {
  DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS,
  hasExplicitCacheDollarPricing,
  isClaudeAdaptiveThinkingModelId,
  PromptCacheWarmer,
  resolveCacheUnitRates,
  type CacheWarmerAssistantMessageLike,
  type CacheWarmerModelLike,
  type CacheWarmerRequestOptionsLike,
  type CacheWarmerStreamLike,
} from "./cache-warmer.ts";
import {
  collectAddedToTurnEntryIds,
  PI_ADDED_TO_TURN_CUSTOM_TYPE,
  shakePiSession,
  type PiShakeAgentLike,
  type PiShakeSessionManager,
} from "./context-shake.ts";
import {
  createEventMapperState,
  mapPiEvent,
  sanitizeInflatedAssistantUsage,
  stripTurnContextBlocks,
  type AssistantUsageBounds,
  type EventMapperLogger,
  type EventMapperOptions,
} from "./event-mapper.ts";
import { installOutboundPrivacy } from "./outbound-privacy.ts";
import {
  hasStoredPiMcpAuth,
  loginPiMcpServer,
  MIRA_MCP_OAUTH_CLIENT_NAME,
  PiMcpCredentialStore,
  probePiMcpServer,
} from "./pi-mcp-oauth.ts";
import {
  createMcpSignInGuidanceExtension,
  McpSignInTracker,
  waitForMcpTools,
} from "./pi-mcp-sign-in.ts";
import { PiSharedStdioMcpPool } from "./pi-mcp-pool.ts";
import { createPiStorageArea, readPiSessionHeader } from "./storage-area.ts";

export function defaultMiraPiAgentDir(): string {
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return path.join(miraHome, "pi");
}

export const DEFAULT_MIRA_PI_AGENT_DIR = defaultMiraPiAgentDir();

function isStatefulCliBridgeModelId(modelId?: string): boolean {
  if (!modelId) return false;
  return /(?:^|\/)(?:native|acp)[-/]/i.test(modelId.trim());
}

export function deriveEphemeralSessionId(affinityKey: string): string {
  const hex = createHash("sha256")
    .update(`mira-ephemeral:${affinityKey}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// pi-ai loads OAuth flows and Bedrock via variable-specifier `import()`,
// which cannot resolve inside the compiled `mira-core` Bun binary ($bunfs).
// Register the statically bundled flows so account sign-in / OAuth refresh
// (e.g. Google AI Ultra plan) and Bedrock work in packaged builds as well as from source.
registerBunOAuthFlows();
setBedrockProviderModule(bedrockProviderModule);

/** Headers read at once; one at a time, every file waits for several thread-pool round trips. */
const SESSION_HEADER_SCAN_CONCURRENCY = 32;

/**
 * Scans `sessionsDir` flat for a `*.jsonl` transcript whose session header ID
 * matches `sessionId`. Tries filenames containing `sessionId` first as a cheap
 * shortcut, then falls back to scanning the remaining headers. Unreadable or
 * corrupt files are skipped.
 */
async function findSessionFileByHeaderId(
  sessionsDir: string,
  sessionId: string,
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(sessionsDir);
  } catch {
    return undefined;
  }

  const preferred: string[] = [];
  const rest: string[] = [];
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) {
      continue;
    }
    const fullPath = path.join(sessionsDir, name);
    if (name.includes(sessionId)) {
      preferred.push(fullPath);
    } else {
      rest.push(fullPath);
    }
  }

  for (const fullPath of preferred) {
    const header = await readPiSessionHeader(fullPath);
    if (header?.id === sessionId) {
      return fullPath;
    }
  }
  for (let start = 0; start < rest.length; start += SESSION_HEADER_SCAN_CONCURRENCY) {
    const batch = rest.slice(start, start + SESSION_HEADER_SCAN_CONCURRENCY);
    const headers = await Promise.all(batch.map(readPiSessionHeader));
    const match = headers.findIndex((header) => header?.id === sessionId);
    if (match !== -1) {
      return batch[match];
    }
  }
  return undefined;
}

const SANITIZE_TAIL_WINDOWS = [64 * 1024, 256 * 1024, 1024 * 1024] as const;

/**
 * Repairs a PI JSONL session file whose trailing line(s) were truncated mid-write
 * during a force-quit or crash. Preserves all valid leading lines (including the
 * session header) and rewrites the file only when corruption is detected.
 *
 * Fast path: reads exponentially growing tail windows (64KB -> 256KB -> 1MB) to
 * verify the trailing JSONL entry in O(1), avoiding full-file read + JSON.parse
 * even when the final tool output or image entry exceeds 64KB.
 */
export function sanitizeTruncatedSessionFile(filePath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size === 0) {
    return false;
  }

  // Fast path: check only the tail of the file for a valid final JSONL line.
  if (stat.size > SANITIZE_TAIL_WINDOWS[0]) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(filePath, "r");
      for (const windowBytes of SANITIZE_TAIL_WINDOWS) {
        const readSize = Math.min(windowBytes, stat.size);
        const buf = Buffer.allocUnsafe(readSize);
        const offset = stat.size - readSize;
        const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
        if (bytesRead <= 0) break;
        const tail = buf.subarray(0, bytesRead).toString("utf8");
        const trimmedEnd = tail.replace(/[\r\n\s]+$/, "");
        const lastNl = trimmedEnd.lastIndexOf("\n");
        if (lastNl !== -1 || offset === 0) {
          const lastLine = (
            lastNl !== -1 ? trimmedEnd.slice(lastNl + 1) : trimmedEnd
          ).trim();
          if (lastLine.length > 0) {
            try {
              JSON.parse(lastLine);
              return false;
            } catch {
              // Tail line is corrupted — fall through to full-file repair.
              break;
            }
          }
        }
        if (offset === 0) break;
      }
    } catch {
      // Fall through to full-file scan.
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    return false;
  }
  const rawLines = raw.split(/\r?\n/);
  const validLines: string[] = [];
  let repaired = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (line.trim().length === 0) {
      continue;
    }
    try {
      JSON.parse(line);
      validLines.push(line);
    } catch {
      repaired = true;
      // Stop at the first corrupted trailing entry to avoid breaking parentId chains.
      break;
    }
  }

  if (!repaired || validLines.length === 0) {
    return false;
  }

  const tmpPath = `${filePath}.repair-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${validLines.join("\n")}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
  return true;
}

/**
 * Sentinel API key passed alongside `authHeader: false` for keyless local
 * providers (`requiresApiKey === false`) so PI's ModelRuntime marks the
 * provider as configured without attaching an Authorization header.
 */
const KEYLESS_PROVIDER_SENTINEL = "unused";

declare const __MIRA_BUILD_VERSION__: string | undefined;

/**
 * Mira product version used in outbound identity strings. Bundled builds carry
 * `__MIRA_BUILD_VERSION__`; Core/CLI registers the source release version in
 * memory at startup without polluting `process.env`.
 */
export function resolveMiraProductVersion(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveMiraProductVersionFromEnv(env, {
    buildVersion:
      typeof __MIRA_BUILD_VERSION__ === "string"
        ? __MIRA_BUILD_VERSION__
        : undefined,
  });
}

export const MIRA_PI_CLIENT_USER_AGENT: string = `Mira/${resolveMiraProductVersion()}`;
export const MIRA_PI_DEV_CLIENT_USER_AGENT: string = `Mira-Dev/${resolveMiraProductVersion()}`;
export const MIRA_BASE_SYSTEM_PREAMBLE =
  "You are Mira, a coding agent. Help users inspect files, run commands, and modify code accurately and concisely." as const;

/**
 * Resolves the outbound HTTP `User-Agent` for Mira's runtime requests:
 * - Production home (`~/.mira` or unset `MIRA_HOME`) -> `"Mira/<version>"`
 * - Non-production isolated home (`~/.mira-dev`, smoke temp dirs) -> `"Mira-Dev/<version>"`
 * - Explicit `MIRA_USER_AGENT` env override wins when non-empty.
 */
export function resolveMiraClientUserAgent(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const miraHome = env.MIRA_HOME?.trim();
  const isDevHome = Boolean(
    miraHome && path.resolve(miraHome) !== path.resolve(homeDir, ".mira"),
  );
  return formatMiraClientUserAgent({
    env,
    isDevHome,
    version: resolveMiraProductVersion(env),
  });
}

export function withDefaultMiraUserAgent(
  headers?: Readonly<Record<string, string>>,
  userAgent: string = resolveMiraClientUserAgent(),
): Record<string, string> {
  const result: Record<string, string> = headers ? { ...headers } : {};
  const hasUserAgent = Object.keys(result).some(
    (k) => k.toLowerCase() === "user-agent",
  );
  if (!hasUserAgent) {
    result["User-Agent"] = userAgent;
  }
  return result;
}

export interface PiPromptImage {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export type PiAgentThinkingLevel = Exclude<ThinkingLevel, "none">;

function toPiThinkingLevel(level: ThinkingLevel): PiAgentThinkingLevel {
  return level === "none" ? "off" : level;
}

/**
 * Minimal structural contract over PI's AgentSession used internally by PiRuntime
 * so unit tests can inject a deterministic stub without touching live LLM APIs.
 */
export interface PiSessionLike {
  readonly sessionId: string;
  readonly model?: { readonly id?: string };
  readonly agent?: PiShakeAgentLike;
  readonly sessionManager?: PiShakeSessionManager;
  readonly isStreaming?: boolean;
  readonly isCompacting?: boolean;
  readonly isIdle?: boolean;
  waitForIdle?(): Promise<void>;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  prompt(
    text: string,
    options?: {
      readonly images?: readonly PiPromptImage[];
      readonly streamingBehavior?: "steer" | "followUp";
    },
  ): Promise<unknown>;
  steer?(
    text: string,
    images?: readonly PiPromptImage[],
    options?: { readonly source?: string },
  ): Promise<"handled" | "queued">;
  clearQueue?(): {
    readonly steering: readonly string[];
    readonly followUp: readonly string[];
  };
  getFollowUpMessages?(): readonly string[];
  abort(): Promise<void>;
  abortRetry?(): void;
  setModel(model: unknown): Promise<void>;
  setThinkingLevel?(level: PiAgentThinkingLevel): void;
  updateTools?(tools: readonly RuntimeSessionTool[]): Promise<void> | void;
  updateMcpServers?(
    mcpServers: readonly RuntimeMcpServerSpec[],
  ): Promise<void> | void;
  navigateTree?(
    targetId: string,
    options?: { readonly summarize?: boolean },
  ): Promise<{ readonly cancelled: boolean }>;
  rewindToTurn?(keepTurns: number): Promise<void>;
  compact?(customInstructions?: string): Promise<{
    readonly summary?: string;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
  }>;
  shake?(options?: SessionShakeOptions): Promise<SessionShakeResult>;
  recordBashResult?(
    command: string,
    result: {
      readonly output: string;
      readonly exitCode: number | undefined;
      readonly cancelled: boolean;
      readonly truncated: boolean;
    },
    options?: {
      readonly excludeFromContext?: boolean;
    },
  ): void;
  dispose(): Promise<void> | void;
}

export type ToolCallGateResult =
  | { readonly block: true; readonly reason: string }
  | undefined;

export type ToolCallGateFn = (
  toolCallId: string,
  toolName: string,
  input: Readonly<Record<string, unknown>>,
) => Promise<ToolCallGateResult>;

export interface PiRuntimeOptions {
  /** Isolated directory for PI auth/models/sessions (defaults to ~/.mira/pi). */
  readonly agentDir?: string;
  /** Optional logger for dropped events or adapter diagnostics. */
  readonly logger?: EventMapperLogger;
  /** Internal seam for testing without live PI sessions. */
  readonly sessionFactory?: (
    opts: SessionOptions,
    gateToolCall: ToolCallGateFn,
  ) => Promise<{
    session: PiSessionLike;
    resolveModel?: (ref: ModelRef) => unknown;
    onModelChanged?: (model: unknown) => void;
  }>;
  /** Internal seam for testing model listing without live PI registry. */
  readonly listModelsFactory?: () => Promise<readonly ModelInfo[]>;
  /** Internal seam for testing supportedApis without loading PI SDK. */
  readonly supportedApis?: readonly string[];
  /** Internal seam for overriding built-in PI global skill directories in tests. */
  readonly builtinSkillDirs?: readonly string[];
  /** Internal seam for overriding built-in PI global mcp.json paths in tests. */
  readonly builtinMcpConfigPaths?: readonly string[];
  /** Idle timeout (ms) before shared stdio MCP child processes hibernate (default 90s). */
  readonly mcpStdioIdleTimeoutMs?: number;
}

interface RegisteredProviderEntry {
  readonly provider: RuntimeModelProvider;
  readonly sourceId: string;
  disposed: boolean;
}

const PI_CAPABILITIES: RuntimeCapabilities = {
  subagents: false,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  approvalDenyReason: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: true,
  costTracking: true,
  rewind: "in-place",
  steer: true,
  listModels: true,
  modelRefresh: true,
  modelSwitchInTurn: true,
  addToTurn: true,
  addToTurnAttachments: true,
  permissionModes: ["review", "default", "auto", "turbo"],
  inProcessTools: true,
  builtinToolsOverridable: true,
  contextShake: true,
  userShellContext: true,
  turnContext: true,
  modelProviderLogin: true,
  resumeAfterFailure: true,
  outboundPrivacy: true,
};

/** PI default built-in tools enabled automatically unless disabled with `-name`. */
const PI_DEFAULT_BUILTIN_TOOLS = ["read", "bash", "edit", "write"] as const;

const DEFAULT_MODEL_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

function hasAccountSignIn(provider: PiProvider | undefined): boolean {
  const oauth = provider?.auth?.oauth;
  return Boolean(
    oauth && oauth.isSubscription === true && typeof oauth.login === "function",
  );
}

/**
 * PI's OAuth flows race a loopback callback against a `manual_code` prompt for
 * browsers that cannot reach this machine. Mira completes the loopback callback
 * itself, so the prompt only stays pending until the callback wins or the flow
 * is aborted.
 */
function waitForManualCode(
  prompt: AuthPrompt,
  signal: AbortSignal,
): Promise<string> {
  if (prompt.type !== "manual_code") {
    return Promise.reject(
      new Error(`Unsupported sign-in prompt: ${prompt.type}`),
    );
  }
  return new Promise<string>((_resolve, reject) => {
    const abort = () => reject(new Error("Sign-in cancelled"));
    if (prompt.signal?.aborted || signal.aborted) {
      abort();
      return;
    }
    prompt.signal?.addEventListener("abort", abort, { once: true });
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Compute PI `tools` modifier entries (`-name`) so PI built-in tools never run
 * in a Core-managed session: a built-in is either overridden by a Core-injected
 * `RuntimeSessionTool` of the same name, or deliberately absent from the Core
 * tool surface (e.g. `edit`/`write` stripped from a team lead), and must stay
 * off either way. Without a Core tool list, only read-only / allowlisted
 * subagent metadata disables built-ins.
 */
export function computePiToolModifiers(
  customTools?: readonly RuntimeSessionTool[],
  metadata?: Readonly<Record<string, unknown>>,
): string[] | undefined {
  if (customTools !== undefined || metadata?.untrustedOrigin === true) {
    return PI_DEFAULT_BUILTIN_TOOLS.map((builtin) => `-${builtin}`);
  }
  const isReadOnly = metadata?.readOnly === true;
  const allowedSet = Array.isArray(metadata?.allowedTools)
    ? new Set(
        metadata.allowedTools
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim().toLowerCase()),
      )
    : undefined;
  const modifiers: string[] = [];
  for (const builtin of PI_DEFAULT_BUILTIN_TOOLS) {
    const blockedByReadOnly = isReadOnly && builtin !== "read";
    const blockedByAllowlist = allowedSet !== undefined && !allowedSet.has(builtin);
    if (blockedByReadOnly || blockedByAllowlist) {
      modifiers.push(`-${builtin}`);
    }
  }
  return modifiers.length > 0 ? modifiers : undefined;
}

/** Matches the exact error text PI's agent core emits for unknown tool calls. */
export const TOOL_NOT_FOUND_RE = /^Tool (\S+) not found/;

const MAX_TOOL_NAME_SUGGESTIONS = 3;

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  let curr: number[] = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const deletion = (prev[j] ?? 0) + 1;
      const insertion = (curr[j - 1] ?? 0) + 1;
      const substitution = (prev[j - 1] ?? 0) + cost;
      curr[j] = Math.min(deletion, insertion, substitution);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] ?? 0;
}

/**
 * Builds corrective guidance appended to a `Tool X not found` result so the
 * model self-corrects in one step instead of blindly retrying (recurring
 * error `Tool bash not found`). Distinguishes "tool does not exist" from
 * "tool exists but is disabled in this session context" and lists the closest
 * available tool names.
 */
export function buildToolNotFoundGuidance(
  requestedName: string,
  availableTools: readonly string[],
  unavailableTools: readonly string[],
): string {
  const normalized = requestedName.trim().toLowerCase();
  const lines: string[] = [];
  const unavailable = unavailableTools.find(
    (t) => t.trim().toLowerCase() === normalized,
  );
  if (unavailable) {
    lines.push(
      `Note: the tool \`${unavailable}\` exists but is not available in this session (the session is read-only or uses a restricted tool set). Do not retry it; accomplish the task with the tools below.`,
    );
  } else {
    lines.push(
      `Note: there is no tool named \`${requestedName}\` in this session. Tool names are case-sensitive and exact; do not retry the same name.`,
    );
  }
  const ciMatch = availableTools.find(
    (t) => t.trim().toLowerCase() === normalized,
  );
  const ranked = availableTools
    .map((name) => ({ name, dist: levenshtein(normalized, name.toLowerCase()) }))
    .sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name));
  const suggestions: string[] = [];
  if (ciMatch) {
    suggestions.push(
      `\`${ciMatch}\` (exact match — the requested name likely had wrong casing or formatting)`,
    );
  }
  for (const candidate of ranked) {
    if (suggestions.length >= MAX_TOOL_NAME_SUGGESTIONS) break;
    if (candidate.name === ciMatch) continue;
    const maxDist = Math.max(2, Math.floor(candidate.name.length / 2));
    if (candidate.dist <= maxDist) {
      suggestions.push(`\`${candidate.name}\``);
    }
  }
  if (suggestions.length > 0) {
    lines.push(`Closest available tools: ${suggestions.join(", ")}.`);
  }
  if (availableTools.length > 0) {
    lines.push(
      `Available tools in this session: ${availableTools.map((t) => `\`${t}\``).join(", ")}.`,
    );
  } else {
    lines.push("No tools are available in this session.");
  }
  lines.push(
    "Re-issue the call with an exact available tool name, or answer without tools if none fit.",
  );
  return lines.join("\n");
}

/**
 * PI extension factory that rewrites `Tool X not found` tool-result messages
 * before they are persisted to the session transcript (PI's `message_end`
 * hook runs before `sessionManager.appendMessage`), so the corrective guidance
 * actually reaches the model on the next turn.
 */
export function createToolNotFoundGuidanceExtension(options: {
  getAvailableToolNames: () => readonly string[];
  getUnavailableToolNames: () => readonly string[];
}): ExtensionFactory {
  return (pi) => {
    pi.on("message_end", (event) => {
      const message = event.message;
      if (!message || typeof message !== "object") {
        return undefined;
      }
      const record = message as {
        role?: unknown;
        isError?: unknown;
        content?: unknown;
      };
      if (record.role !== "toolResult" || record.isError !== true) {
        return undefined;
      }
      if (!Array.isArray(record.content)) {
        return undefined;
      }
      let changed = false;
      const content = record.content.map((part) => {
        if (
          !part ||
          typeof part !== "object" ||
          (part as { type?: unknown }).type !== "text"
        ) {
          return part;
        }
        const textPart = part as { type: "text"; text: string };
        if (typeof textPart.text !== "string") {
          return part;
        }
        if (
          textPart.text.includes("Closest available tools") ||
          textPart.text.includes("Available tools in this session")
        ) {
          return part;
        }
        const match = TOOL_NOT_FOUND_RE.exec(textPart.text);
        if (!match?.[1]) {
          return part;
        }
        const guidance = buildToolNotFoundGuidance(
          match[1],
          options.getAvailableToolNames(),
          options.getUnavailableToolNames(),
        );
        changed = true;
        return { ...textPart, text: `${textPart.text}\n\n${guidance}` };
      });
      if (!changed) {
        return undefined;
      }
      return { message: { ...(message as object), content } as typeof message };
    });
  };
}

/**
 * Resolves PI built-in tool names that stay enabled for a session, mirroring
 * {@link computePiToolModifiers} plus the explicit tool-less case. Disabled
 * built-ins mean "unavailable in this session context" rather than
 * "does not exist".
 */
export function resolveEnabledPiBuiltinTools(
  customTools: readonly RuntimeSessionTool[] | undefined,
  metadata: Readonly<Record<string, unknown>> | undefined,
  explicitToolless: boolean,
): { enabled: string[]; disabled: string[] } {
  if (explicitToolless) {
    return { enabled: [], disabled: [...PI_DEFAULT_BUILTIN_TOOLS] };
  }
  const modifiers = computePiToolModifiers(customTools, metadata) ?? [];
  const disabled = new Set(
    modifiers
      .filter((m) => m.startsWith("-"))
      .map((m) => m.slice(1).trim().toLowerCase()),
  );
  const enabled = PI_DEFAULT_BUILTIN_TOOLS.filter((t) => !disabled.has(t));
  return { enabled: [...enabled], disabled: [...disabled] };
}

/**
 * Fallback classification for PI's own built-in tools before Core replaces them.
 * Core-injected tools declare `toolClass` directly on `RuntimeSessionTool`.
 */
function resolvePiBuiltinToolClass(normalizedName: string): ToolClass | undefined {
  switch (normalizedName) {
    case "read":
    case "grep":
    case "find":
    case "ls":
      return "read-only";
    case "write":
    case "edit":
      return "workspace-write";
    case "bash":
    case "powershell":
      return "exec";
    default:
      return undefined;
  }
}

function resolveSessionToolClass(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  injectedTools: ReadonlyMap<string, RuntimeSessionTool>,
): ToolClass | undefined {
  const normalized = toolName.trim().toLowerCase();
  const injected = injectedTools.get(normalized);
  if (injected) {
    if (typeof injected.toolClass === "function") {
      return injected.toolClass(input);
    }
    if (injected.toolClass) {
      return injected.toolClass;
    }
    if (injected.readOnlyHint === true) {
      return "read-only";
    }
    return undefined;
  }
  return resolvePiBuiltinToolClass(normalized);
}

const PI_PATCH_HEADER_PATH_RE =
  /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]\s*$/gm;
const PI_PATCH_MV_DIRECTIVE_RE = /^\s*MV\s+(.+?)\s*$/gim;
const PI_APPLY_PATCH_FILE_RE =
  /^\s*\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/gim;

function extractTargetPaths(input: Readonly<Record<string, unknown>>): string[] {
  const paths: string[] = [];
  for (const key of [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "rename",
    "move",
    "destination",
    "dest",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  }
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) {
      if (typeof item === "string" && item.trim().length > 0) {
        paths.push(item.trim());
      }
    }
  }
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (edit && typeof edit === "object") {
        const rec = edit as Record<string, unknown>;
        for (const k of ["path", "rename", "move"]) {
          const p = rec[k];
          if (typeof p === "string" && p.trim().length > 0) {
            paths.push(p.trim());
          }
        }
      }
    }
  }
  for (const patchKey of ["patch", "input", "diff"]) {
    const rawPatch = input[patchKey];
    if (typeof rawPatch === "string" && rawPatch.trim().length > 0) {
      for (const m of rawPatch.matchAll(PI_PATCH_HEADER_PATH_RE)) {
        const candidate = m[1]?.trim();
        if (candidate) paths.push(candidate);
      }
      for (const m of rawPatch.matchAll(PI_PATCH_MV_DIRECTIVE_RE)) {
        const candidate = m[1]?.trim();
        if (candidate) paths.push(candidate);
      }
      for (const m of rawPatch.matchAll(PI_APPLY_PATCH_FILE_RE)) {
        const candidate = m[1]?.trim();
        if (candidate && candidate !== "/dev/null") paths.push(candidate);
      }
    }
  }
  return paths;
}

function resolveRealPathOrAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let cur = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tailSegments.length > 0
        ? path.join(real, ...tailSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
      tailSegments.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSensitiveRelativePath(rel: string, fullTarget: string): boolean {
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return true;
  }
  const segments = rel.split(path.sep);
  if (segments.includes(".git")) {
    return true;
  }
  const base = path.basename(fullTarget);
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  return false;
}

function isPathInsideAllowedRoot(
  allowedRoot: string,
  resolvedTarget: string,
): boolean {
  const lexicalRoot = path.resolve(allowedRoot);
  const lexicalTarget = path.resolve(resolvedTarget);
  if (isSensitiveRelativePath(path.relative(lexicalRoot, lexicalTarget), lexicalTarget)) {
    return false;
  }
  const realRoot = resolveRealPathOrAncestor(lexicalRoot);
  const realTarget = resolveRealPathOrAncestor(lexicalTarget);
  return !isSensitiveRelativePath(path.relative(realRoot, realTarget), realTarget);
}

function isConfinedWorkspaceWrite(
  cwd: string,
  allowedWriteRoots: readonly string[],
  input: Readonly<Record<string, unknown>>,
): boolean {
  const targets = extractTargetPaths(input);
  if (targets.length === 0) {
    return false;
  }
  const baseRoot = path.resolve(cwd);
  const allRoots = [baseRoot, ...allowedWriteRoots.map((r) => path.resolve(r))];
  for (const rawTarget of targets) {
    const resolved = path.resolve(baseRoot, rawTarget);
    if (!allRoots.some((allowed) => isPathInsideAllowedRoot(allowed, resolved))) {
      return false;
    }
  }
  return true;
}

const FALLBACK_DANGEROUS_EXEC_RE =
  /\b(?:drop\s+table|truncate\s+table|sudo|mkfs(?:\.[a-z0-9]+)?|chmod\s+777)\b|\bdd\b[^;&|]*\bof=\/dev\/(?:disk|sd|nvme|hd)|\bgit(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=|\s+)\S+))*\s+(?:reset\b[^\n]*\s--hard\b|clean\b[^\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\s|$)|push\b[^\n]*\s(?:--force(?!-with-lease)(?=\s|$)|-f(?=\s|$)|\+[^\s]+))/i;
const FALLBACK_RM_R_RE = /(?:^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$)/;
const FALLBACK_RM_F_RE = /(?:^|\s)(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\s|$)/;

function isDangerousExecInputFallback(
  input: Readonly<Record<string, unknown>>,
): boolean {
  const text = [
    typeof input.command === "string" ? input.command : "",
    typeof input.code === "string" ? input.code : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (!text) return false;
  if (FALLBACK_DANGEROUS_EXEC_RE.test(text)) return true;
  return text.split(/(?:&&|\|\||[;|\n])/).some((seg) => {
    const s = seg.trim();
    return /\brm\b/.test(s) && FALLBACK_RM_R_RE.test(s) && FALLBACK_RM_F_RE.test(s);
  });
}

function requiresApprovalForToolClassFallback(
  mode: PermissionMode,
  cwd: string,
  allowedWriteRoots: readonly string[],
  toolClass: ToolClass | undefined,
  input: Readonly<Record<string, unknown>>,
  toolAllowlisted = false,
): boolean {
  switch (mode) {
    case "turbo":
      return false;
    case "review":
      return true;
    case "default": {
      if (toolClass === "read-only") return false;
      if (toolClass === "exec" && isDangerousExecInputFallback(input)) return true;
      if (toolClass === "workspace-write" && !isConfinedWorkspaceWrite(cwd, allowedWriteRoots, input)) {
        return true;
      }
      return !toolAllowlisted;
    }
    case "auto": {
      switch (toolClass) {
        case "read-only":
        case "network":
        case "spawn":
          return false;
        case "workspace-write":
          return !isConfinedWorkspaceWrite(cwd, allowedWriteRoots, input);
        case "exec":
          return isDangerousExecInputFallback(input);
        default:
          return !toolAllowlisted;
      }
    }
  }
}

function derivePriceTier(
  input?: number,
  output?: number,
): ModelPriceTier | undefined {
  if (typeof input !== "number" && typeof output !== "number") {
    return undefined;
  }
  const inp = input ?? 0;
  const out = output ?? 0;
  if (inp === 0 && out === 0) {
    return "free";
  }
  if (inp <= 1) {
    return "low";
  }
  if (inp <= 5) {
    return "medium";
  }
  return "high";
}

const PI_MODEL_THINKING_KEYS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export interface ToPiModelEntryOptions {
  readonly defaultApi?: string;
  readonly sessionAffinity?: boolean;
}

const PI_SESSION_AFFINITY_COMPAT_APIS = new Set([
  "openai-completions",
  "anthropic-messages",
]);

const OPENAI_FAMILY_MODEL_RE =
  /^(?:openai\/|codex\/|auto\/|group\/)?(?:auto-)?(?:gpt|o1|o3|o4|codex|chatgpt)/i;

function isOpenRouterHostUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

/**
 * Prevents `openai-completions` from forwarding OpenAI-only
 * `prompt_cache_retention: "24h"` to non-OpenAI upstream models (DeepSeek,
 * Devin SWE, Gemini, Qwen, etc.) when the user selects `"long"` cache retention.
 */
export function resolveEffectiveCacheRetention(
  model: {
    readonly id?: string;
    readonly api?: string;
    readonly baseUrl?: string;
  },
  requested: PromptCacheRetention,
): PromptCacheRetention {
  if (requested !== "long") {
    return "short";
  }
  const api = (model.api ?? "").trim();
  if (api === "anthropic-messages" || api === "openai-responses") {
    return "long";
  }
  if (api === "openai-completions") {
    const baseUrl = (model.baseUrl ?? "").toLowerCase();
    if (
      baseUrl.includes("api.openai.com") ||
      OPENAI_FAMILY_MODEL_RE.test((model.id ?? "").trim())
    ) {
      return "long";
    }
    return "short";
  }
  return "short";
}

function deriveFallbackCacheReadMultiplier(
  modelId: string,
  effectiveApi: string,
): number {
  if (
    effectiveApi === "anthropic-messages" ||
    /claude|deepseek|gemini/i.test(modelId)
  ) {
    return 0.1;
  }
  if (
    effectiveApi === "openai-responses" ||
    OPENAI_FAMILY_MODEL_RE.test(modelId.trim())
  ) {
    return 0.5;
  }
  return 0.25;
}

/**
 * Providers advertise an OpenAI-style base ending in `/v1`; the Anthropic SDK used by
 * PI's `anthropic-messages` API appends `/v1/messages` itself, so a `/v1` base becomes
 * `/v1/v1/messages` (404). Strip the trailing `/v1` for that API only.
 */
export function anthropicSafeBaseUrl(baseUrl: string, api: string): string {
  if (api !== "anthropic-messages") return baseUrl;
  return baseUrl.replace(/\/v1\/*$/, "");
}

const MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS = 128_000;
const INFLATED_OUTPUT_TOKENS_FALLBACK = 65_536;
const INFLATED_CONTEXT_WINDOW_FLOOR = 32_768;

export function sanitizeDeclaredMaxOutputTokens(
  rawMaxOutput: number | undefined,
  contextWindow?: number,
): number | undefined {
  if (
    typeof rawMaxOutput !== "number" ||
    !Number.isFinite(rawMaxOutput) ||
    rawMaxOutput <= 0
  ) {
    return undefined;
  }
  const floored = Math.floor(rawMaxOutput);
  if (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > INFLATED_CONTEXT_WINDOW_FLOOR &&
    floored >= Math.floor(contextWindow)
  ) {
    return Math.min(INFLATED_OUTPUT_TOKENS_FALLBACK, Math.floor(contextWindow));
  }
  if (floored > MAX_DECLARED_SINGLE_TURN_OUTPUT_TOKENS) {
    return INFLATED_OUTPUT_TOKENS_FALLBACK;
  }
  return floored;
}

export const THINKING_BINDING_CONTROLS_BETA =
  "thinking-binding-controls-2026-08-01";

/**
 * Ensures Anthropic adaptive-thinking payloads opt into `drop_block` on prefix
 * mismatch and carry the `thinking-binding-controls` beta flag so lossless
 * context shaking does not trigger HTTP 400 on Claude Opus 5.6+.
 * Idempotent and exception-safe: leaves disabled/non-adaptive payloads untouched.
 */
export function ensureThinkingPrefixDropPayload(payload: unknown): unknown {
  try {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return payload;
    }
    const rec = payload as Record<string, unknown>;
    const thinking = rec.thinking;
    if (!thinking || typeof thinking !== "object" || Array.isArray(thinking)) {
      return payload;
    }
    const thinkingRec = thinking as Record<string, unknown>;
    if (thinkingRec.type !== "adaptive") {
      return payload;
    }
    const existingBinding = thinkingRec.block_binding;
    const hasDropBlock =
      existingBinding !== null &&
      typeof existingBinding === "object" &&
      !Array.isArray(existingBinding) &&
      (existingBinding as Record<string, unknown>).prefix_mismatch_behavior ===
        "drop_block";
    const rawBetas = Array.isArray(rec.betas) ? rec.betas : [];
    const dedupedBetas: string[] = [];
    for (const item of rawBetas) {
      if (typeof item === "string" && item.trim().length > 0 && !dedupedBetas.includes(item)) {
        dedupedBetas.push(item);
      }
    }
    const hasBeta = dedupedBetas.includes(THINKING_BINDING_CONTROLS_BETA);
    if (hasDropBlock && hasBeta && dedupedBetas.length === rawBetas.length) {
      return payload;
    }
    const nextBetas = hasBeta
      ? dedupedBetas
      : [...dedupedBetas, THINKING_BINDING_CONTROLS_BETA];
    return {
      ...rec,
      thinking: {
        ...thinkingRec,
        block_binding: {
          ...(existingBinding &&
          typeof existingBinding === "object" &&
          !Array.isArray(existingBinding)
            ? (existingBinding as Record<string, unknown>)
            : {}),
          prefix_mismatch_behavior: "drop_block",
        },
      },
      betas: nextBetas,
    };
  } catch {
    return payload;
  }
}

export function toPiModelEntry(
  m: ModelInfo,
  defaultBaseUrl: string,
  options?: ToPiModelEntryOptions,
): ProviderModelConfig {
  const normalizedLevels = (m.reasoningLevels ?? [])
    .map((lvl) => lvl.trim().toLowerCase())
    .filter((lvl) => lvl.length > 0);
  const levelSet = new Set(normalizedLevels);
  const thinkingLevelMap =
    levelSet.size > 0
      ? {
          off: levelSet.has("off")
            ? "off"
            : levelSet.has("none")
              ? "none"
              : null,
          minimal: levelSet.has("minimal") ? "minimal" : null,
          low: levelSet.has("low") ? "low" : null,
          medium: levelSet.has("medium") ? "medium" : null,
          high: levelSet.has("high") ? "high" : null,
          xhigh: levelSet.has("xhigh") ? "xhigh" : null,
          max: levelSet.has("max") ? "max" : null,
        }
      : undefined;

  const normalizedModalities = (m.inputModalities ?? [])
    .map((mod) => mod.trim().toLowerCase())
    .filter((mod): mod is "text" | "image" => mod === "text" || mod === "image");
  const input: ("text" | "image")[] =
    normalizedModalities.length > 0
      ? normalizedModalities.includes("text")
        ? [...new Set(normalizedModalities)]
        : ["text", ...new Set(normalizedModalities)]
      : ["text", "image"];

  const effectiveApi = (m.api ?? options?.defaultApi ?? "").trim();
  const isAnthropicApi = effectiveApi === "anthropic-messages";
  const enableSessionAffinityCompat =
    options?.sessionAffinity === true &&
    PI_SESSION_AFFINITY_COMPAT_APIS.has(effectiveApi);
  const forceAdaptiveThinking =
    isAnthropicApi &&
    (isClaudeAdaptiveThinkingModelId(m.id) ||
      (m.cliBridge === true && levelSet.size > 0));
  const enableOpenRouterAnthropicCache =
    effectiveApi === "openai-completions" &&
    isOpenRouterHostUrl(defaultBaseUrl) &&
    m.id.trim().toLowerCase().startsWith("anthropic/");
  const compatObj =
    enableSessionAffinityCompat ||
    forceAdaptiveThinking ||
    enableOpenRouterAnthropicCache
      ? ({
          ...(enableSessionAffinityCompat
            ? { sendSessionAffinityHeaders: true }
            : {}),
          ...(forceAdaptiveThinking ? { forceAdaptiveThinking: true } : {}),
          ...(enableOpenRouterAnthropicCache
            ? { cacheControlFormat: "anthropic" }
            : {}),
        } as ProviderModelConfig extends { compat?: infer C } ? C : never)
      : undefined;
  const baseUrl = defaultBaseUrl
    ? anthropicSafeBaseUrl(defaultBaseUrl, effectiveApi)
    : undefined;
  const declaredCacheWrite = m.cost?.cacheWrite ?? 0;
  // PI bills 1h cache writes at `input * 2`; when only the (5m) cache-write
  // price is declared, derive Anthropic's base input (`cacheWrite / 1.25`) so
  // 1h writes are never billed at zero.
  const inputCost =
    m.cost?.input ??
    (isAnthropicApi && declaredCacheWrite > 0
      ? Number((declaredCacheWrite / 1.25).toPrecision(12))
      : 0);
  const outputCost = m.cost?.output ?? 0;
  const cacheReadCost =
    m.cost?.cacheRead ??
    (inputCost > 0
      ? Number(
          (
            inputCost * deriveFallbackCacheReadMultiplier(m.id, effectiveApi)
          ).toPrecision(12),
        )
      : 0);
  const cacheWriteCost =
    m.cost?.cacheWrite ??
    (isAnthropicApi && inputCost > 0
      ? Number((inputCost * 1.25).toPrecision(12))
      : 0);

  return {
    type: "chat",
    id: m.id,
    name: m.name || m.id,
    ...(m.api ? { api: m.api as Api } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    reasoning: Boolean(m.supportsThinking || levelSet.size > 0),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(compatObj ? { compat: compatObj } : {}),
    ...(isAnthropicApi
      ? {
          // Empty = no cache lifetime, which keeps the cache warmer off.
          promptCache: m.cliBridge
            ? {}
            : { ...DEFAULT_ANTHROPIC_PROMPT_CACHE_TTL_SECONDS },
        }
      : {}),
    input,
    cost: {
      input: inputCost,
      output: outputCost,
      cacheRead: cacheReadCost,
      cacheWrite: cacheWriteCost,
    },
    contextWindow: m.contextWindow ?? 128_000,
    maxTokens:
      sanitizeDeclaredMaxOutputTokens(m.maxOutputTokens, m.contextWindow) ??
      8192,
  };
}

export function fromPiModel(
  m: {
    id: string;
    name?: string | null;
    provider?: string | null;
    api?: string | null;
    input?: readonly string[] | null;
    contextWindow?: number | null;
    maxTokens?: number | null;
    reasoning?: boolean | null;
    thinkingLevelMap?: Partial<
      Record<(typeof PI_MODEL_THINKING_KEYS)[number], string | null | undefined>
    > | null;
    supportsTools?: boolean | null;
    cost?: {
      input?: number | null;
      output?: number | null;
      cacheRead?: number | null;
      cacheWrite?: number | null;
    } | null;
  },
  isRegisteredProvider = false,
): ModelInfo {
  const cost =
    m.cost &&
    (typeof m.cost.input === "number" ||
      typeof m.cost.output === "number" ||
      typeof m.cost.cacheRead === "number" ||
      typeof m.cost.cacheWrite === "number")
      ? {
          ...(typeof m.cost.input === "number" ? { input: m.cost.input } : {}),
          ...(typeof m.cost.output === "number" ? { output: m.cost.output } : {}),
          ...(typeof m.cost.cacheRead === "number"
            ? { cacheRead: m.cost.cacheRead }
            : {}),
          ...(typeof m.cost.cacheWrite === "number"
            ? { cacheWrite: m.cost.cacheWrite }
            : {}),
        }
      : undefined;
  const priceTier = derivePriceTier(cost?.input, cost?.output);

  let reasoningLevels: string[] | undefined;
  if (m.reasoning === true) {
    if (m.thinkingLevelMap && typeof m.thinkingLevelMap === "object") {
      const extracted: string[] = [];
      for (const key of PI_MODEL_THINKING_KEYS) {
        const mapped = m.thinkingLevelMap[key];
        if (mapped === null) {
          continue;
        }
        if ((key === "xhigh" || key === "max") && mapped === undefined) {
          continue;
        }
        extracted.push(key === "off" && mapped === "none" ? "none" : key);
      }
      if (extracted.length > 0) {
        reasoningLevels = extracted;
      }
    } else if (!isRegisteredProvider) {
      reasoningLevels = ["off", "minimal", "low", "medium", "high"];
    }
  }

  return {
    id: m.id,
    name: m.name ?? m.id,
    ...(m.provider ? { provider: m.provider } : {}),
    ...(m.api ? { api: m.api } : {}),
    ...(typeof m.contextWindow === "number"
      ? { contextWindow: m.contextWindow }
      : {}),
    ...(typeof m.maxTokens === "number" ? { maxOutputTokens: m.maxTokens } : {}),
    ...(typeof m.reasoning === "boolean"
      ? { supportsThinking: m.reasoning }
      : {}),
    ...(reasoningLevels ? { reasoningLevels } : {}),
    ...(Array.isArray(m.input) && m.input.length > 0
      ? { inputModalities: [...m.input] }
      : {}),
    supportsTools:
      typeof m.supportsTools === "boolean" ? m.supportsTools : true,
    ...(cost ? { cost } : {}),
    ...(priceTier ? { priceTier } : {}),
  };
}

/** Specifications published for models the bundled PI catalog does not list yet. */
const SUPPLEMENTAL_MODEL_SPECS: Readonly<Record<string, RuntimeModelSpec>> = {
  "claude-opus-5-6": {
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
  },
};

export function knownModelSpec(
  api: string,
  modelId: string,
): RuntimeModelSpec | undefined {
  if (api !== "anthropic-messages") {
    return undefined;
  }
  const id = modelId.trim().toLowerCase().replace(/^anthropic\//, "");
  for (const key of [id, id.replace(/-\d{8}$/, "")]) {
    if (Object.hasOwn(SUPPLEMENTAL_MODEL_SPECS, key)) {
      return SUPPLEMENTAL_MODEL_SPECS[key];
    }
    if (Object.hasOwn(ANTHROPIC_MODELS, key)) {
      const model = ANTHROPIC_MODELS[key as keyof typeof ANTHROPIC_MODELS];
      const { reasoningLevels } = fromPiModel(model);
      return {
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxTokens,
        ...(reasoningLevels ? { reasoningLevels } : {}),
      };
    }
  }
  return undefined;
}

function extractDistinctApis(modelRuntime: PiModelRuntime): readonly string[] {
  const apis = new Set<string>();
  for (const model of modelRuntime.getModels()) {
    if (typeof model.api === "string" && model.api.length > 0) {
      apis.add(model.api);
    }
  }
  return [...apis].sort();
}

let cachedSyncPiApis: readonly string[] | undefined;

function discoverPiApisSync(): readonly string[] {
  if (cachedSyncPiApis) {
    return cachedSyncPiApis;
  }
  try {
    const resolved = import.meta.resolve("@earendil-works/pi-ai/compat");
    const entryPath = resolved.startsWith("file://")
      ? fileURLToPath(resolved)
      : resolved;
    const req = createRequire(import.meta.url);
    const compat = req(entryPath) as {
      registerBuiltInApiProviders?: () => void;
      getApiProviders?: () => ReadonlyArray<{ readonly api: string }>;
    };
    compat.registerBuiltInApiProviders?.();
    const providers = compat.getApiProviders?.() ?? [];
    const apis = [...new Set(providers.map((p) => p.api).filter(Boolean))].sort();
    if (apis.length > 0) {
      cachedSyncPiApis = apis;
      return apis;
    }
  } catch {
    // Host cannot synchronously require ESM — fall through until ModelRuntime initializes.
  }
  return [];
}

function normalizeSourceId(providerId: string, sourceId?: string): string {
  if (!sourceId || sourceId.trim().length === 0) {
    return `mira:${providerId}`;
  }
  return sourceId.startsWith("mira:") ? sourceId : `mira:${sourceId}`;
}

/**
 * Translates standard agent `/<skill-name> [args]` slash invocations into PI's
 * internal `/skill:<skill-name> [args]` format strictly inside `adapters/runtime-pi`,
 * keeping PI command prefixes completely hidden above `runtime-api`.
 */
function rewriteLeadingSlashSkill(
  text: string,
  skillNames: ReadonlySet<string>,
): string {
  if (skillNames.size === 0) return text;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("/") || trimmed.startsWith("/skill:")) {
    return text;
  }
  const match = /^\/([^\s/]+)(?:[\s]+([\s\S]*))?$/.exec(trimmed);
  if (!match) return text;
  const name = match[1]!;
  if (!skillNames.has(name)) return text;
  const rest = match[2]?.trim();
  return rest ? `/skill:${name} ${rest}` : `/skill:${name}`;
}

const RASTER_VISION_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
]);

function expandAttachmentPath(rawPath: string, cwd: string): string {
  let cleaned = rawPath.trim();
  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }
  return path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(cwd, cleaned);
}

function sniffImageMime(buf: Buffer): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }
  const head = buf.subarray(0, 512).toString("utf8").trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  return undefined;
}

function inferImageMimeFromExt(filePath?: string, rawMime?: string): string | undefined {
  if (rawMime) {
    const base = rawMime.split(";")[0]?.trim().toLowerCase();
    if (base === "image/jpg") return "image/jpeg";
    if (base?.startsWith("image/")) return base;
  }
  if (!filePath) return undefined;
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".svg":
      return "image/svg+xml";
    case ".avif":
      return "image/avif";
    case ".ico":
      return "image/x-icon";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    default:
      return undefined;
  }
}

function decodeBase64Payload(raw: string): {
  readonly bytes: Buffer;
  readonly mimeType?: string;
} {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(raw.trim());
  if (match) {
    return {
      mimeType: match[1]?.trim().toLowerCase(),
      bytes: Buffer.from(match[2] ?? "", "base64"),
    };
  }
  return { bytes: Buffer.from(raw.trim(), "base64") };
}

async function preparePiPromptInput(
  input: UserInput,
  cwd: string,
  skillNames: ReadonlySet<string>,
): Promise<{
  readonly text: string;
  readonly images?: readonly PiPromptImage[];
}> {
  const baseText = rewriteLeadingSlashSkill(input.text, skillNames);
  if (!input.attachments || input.attachments.length === 0) {
    return { text: baseText };
  }

  const parts: string[] = baseText.length > 0 ? [baseText] : [];
  const images: PiPromptImage[] = [];

  for (const att of input.attachments) {
    if (att.type === "file" && att.path) {
      parts.push(`@${att.path}`);
      continue;
    }
    if (att.type === "text" && att.content) {
      parts.push(att.content);
      continue;
    }
    if (att.type === "image") {
      const resolvedPath = att.path
        ? expandAttachmentPath(att.path, cwd)
        : undefined;
      let bytes: Buffer | undefined;
      let dataUrlMime: string | undefined;

      if (resolvedPath) {
        try {
          const st = await fs.promises.stat(resolvedPath);
          if (st.isFile()) {
            bytes = await fs.promises.readFile(resolvedPath);
          }
        } catch {
          // Fall back to inline content or path reference below.
        }
      }
      if (!bytes && att.content) {
        try {
          const decoded = decodeBase64Payload(att.content);
          if (decoded.bytes.length > 0) {
            bytes = decoded.bytes;
            dataUrlMime = decoded.mimeType;
          }
        } catch {
          // Ignore malformed base64 payload.
        }
      }

      const detectedMime =
        (bytes ? sniffImageMime(bytes) : undefined) ??
        inferImageMimeFromExt(resolvedPath ?? att.name, att.mimeType ?? dataUrlMime);

      if (bytes && detectedMime && RASTER_VISION_MIME_TYPES.has(detectedMime)) {
        images.push({
          type: "image",
          data: bytes.toString("base64"),
          mimeType: detectedMime,
        });
        if (resolvedPath) {
          parts.push(`<file name="${resolvedPath}"></file>`);
        }
      } else if (bytes && detectedMime === "image/svg+xml" && bytes.length <= 64 * 1024) {
        const label = resolvedPath ?? att.name ?? "image.svg";
        parts.push(`<file name="${label}">\n${bytes.toString("utf8")}\n</file>`);
      } else if (resolvedPath) {
        parts.push(`<file name="${resolvedPath}"></file>`);
      }
    }
  }

  const text =
    parts.length > 0
      ? parts.join("\n")
      : images.length > 0
        ? "[Attached image]"
        : baseText;

  return images.length > 0 ? { text, images } : { text };
}

const LEADING_TURN_CONTEXT_RE =
  /^(?:<skill\b[\s\S]*?<\/skill>\n\n)?(<turn_context>\n[\s\S]*?\n<\/turn_context>)(?:\n\n|$)/;

function extractLeadingMessageText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        return (part as { text: string }).text;
      }
    }
  }
  return undefined;
}

/**
 * Formats structured per-turn context into a compact `<turn_context>` block for
 * LLM context delivery. Returns `undefined` when no entries are defined.
 */
export function formatTurnContextBlock(
  turnContext: TurnContext | undefined,
): string | undefined {
  if (!turnContext) return undefined;
  const lines: string[] = [];
  for (const [key, raw] of Object.entries(turnContext)) {
    if (raw === undefined) continue;
    const formatted = Array.isArray(raw)
      ? raw.length > 0
        ? raw.join(", ")
        : "none"
      : String(raw);
    lines.push(`${key}: ${formatted}`);
  }
  if (lines.length === 0) return undefined;
  return `<turn_context>\n${lines.join("\n")}\n</turn_context>`;
}

/**
 * Extracts the most recent runtime-injected `<turn_context>` block from the
 * active LLM message list. Only matches a leading block on `role === "user"`
 * messages (directly or immediately after an expanded `<skill>...</skill>`
 * preamble), so assistant replies, tool outputs, or quoted snippets never spoof
 * the persisted turn-context state. User text that itself opens with a
 * `<turn_context>` block always gets the real block prepended by
 * {@link attachTurnContextToPromptText}, so a leading match is runtime-authored.
 */
export function extractLatestTurnContextBlock(
  messages: readonly unknown[] | undefined,
): string | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const rec = msg as { role?: unknown; content?: unknown };
    if (rec.role !== "user") continue;
    const text = extractLeadingMessageText(rec.content);
    if (!text) continue;
    const match = LEADING_TURN_CONTEXT_RE.exec(text);
    if (match?.[1]) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * Attaches `turnContext` to the outgoing prompt text so it is persisted once in
 * the runtime session transcript instead of retroactively rewriting historical
 * messages on later turns (which would break prompt-cache prefix matching).
 *
 * - Omits the block when identical to `previousBlock` already present in active
 *   LLM context, avoiding redundant per-turn token growth (e.g. `team_rules`).
 * - Always emits when the user's own text opens with a `<turn_context>` block:
 *   otherwise that user-authored block would be stored in the runtime-injected
 *   position and later read back as the persisted context. Prepending the real
 *   block keeps "leading block ⇒ runtime-authored" true for every stored
 *   message, at the cost of one extra block only when a user writes one.
 * - Preserves a leading `/skill:<name>` prefix so PI's skill expansion executes
 *   before the combined message is stored.
 */
export function attachTurnContextToPromptText(
  text: string,
  turnContext: TurnContext | undefined,
  previousBlock?: string,
): { readonly text: string; readonly emittedBlock?: string } {
  const block = formatTurnContextBlock(turnContext);
  if (!block) {
    return { text };
  }
  const skillMatch = /^\/skill:([^\s]+)(?:[\s]+([\s\S]*))?$/.exec(text);
  const rest = skillMatch ? skillMatch[2]?.trim() : text;
  const userWritesLeadingBlock =
    rest !== undefined && LEADING_TURN_CONTEXT_RE.test(rest);
  if (block === previousBlock && !userWritesLeadingBlock) {
    return { text };
  }
  if (skillMatch) {
    const skillName = skillMatch[1]!;
    return {
      text: rest
        ? `/skill:${skillName} ${block}\n\n${rest}`
        : `/skill:${skillName} ${block}`,
      emittedBlock: block,
    };
  }
  return {
    text: text.length > 0 ? `${block}\n\n${text}` : block,
    emittedBlock: block,
  };
}

interface PendingApproval {
  readonly toolName: string;
  readonly resolve: (decision: Decision) => void;
}

const PI_PER_MINUTE_LIMIT_RE =
  /\b(?:per[- ]?(?:minute|second)|rpm|tpm|requests?\s+per\s+(?:minute|second)|tokens?\s+per\s+(?:minute|second))\b/i;

const PI_NON_RETRYABLE_QUOTA_OR_AUTH_RE =
  /\b(?:insufficient_quota|insufficient[_\s-]*balance|quota[_\s-]*exceeded|quota[_\s-]*exhausted|exceeded\s+your\s+current\s+quota|credit\s+balance|billing[_\s-]*(?:hard[_\s-]*)?limit|monthly\s+quota|weekly\s+quota|daily\s+quota|account\s+quota|out\s+of\s+credits|no\s+available\s+accounts?|all\s+accounts?\s+(?:are\s+)?(?:exhausted|unavailable|depleted|rate[- ]?limited)|allowance\s+in\s+third[- ]?party\s+apps|(?:monthly|weekly|daily|5[- ]?hours?|5h)[^.\n]{0,80}(?:allowance|usage\s+limit|spend(?:ing)?\s+limit|quota|limit)|reached\s+your\s+[^.\n]{0,80}(?:allowance|usage\s+limit|quota|limit)|allowance[^.\n]{0,40}(?:exhausted|exceeded|used\s+up|depleted)|exhausted\s+your\s+capacity(?:\s+on\s+this\s+model)?|resource[_\s-]*exhausted|invalid[_\s-]*api[_\s-]*key|incorrect\s+api\s+key|authentication[_\s-]*(?:error|failed)|unauthorized|forbidden|permission[_\s-]*denied|(?:user\s+)?(?:location|region|country)\s+is\s+not\s+supported|not\s+available\s+in\s+your\s+(?:region|country)|geo[- ]?(?:blocked|restricted)|account\s+(?:suspended|disabled|deactivated)|oauth\s+refresh\s+failed|oauth\s+refresh\s+returned\s+a\s+token\s+that\s+expires\s+too\s+soon|oauth\s+auth\s+derivation\s+failed|(?:google\s+)?token\s+refresh\s+failed|sign[- ]?in\s+is\s+no\s+longer\s+valid|sign\s+in\s+again|re[- ]?authenticate|invalid_grant|unauthorized_client|credential\s+store\s+(?:modify|read)\s+failed|api\s+key\s+auth\s+failed\s+for\s+provider|oauth\s+(?:token|credentials?)\s+(?:expired|invalid|revoked))\b|(?:月度|每月|每周|每日|今日).*?(?:额度|配额).*?(?:已用尽|已耗尽|用完|超限)/i;

const PI_LONG_RESET_DURATION_RE =
  /(?:reset(?:s)?\s+(?:in|after)|available\s+(?:again\s+)?in|try\s+again\s+in|(?:please\s+)?retry\s+in|retry[- ]?after:?\s*)\s*(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|d|day|days|m|min|mins|minute|minutes|s|sec|secs|second|seconds)?\b/i;

/**
 * Identifies provider errors that PI's built-in exponential auto-retry (2s -> 4s -> 8s)
 * cannot resolve: hard/long-window quota exhaustion, auth/region blocks, or explicit
 * reset waits exceeding 5 minutes. Short-circuiting these in the adapter hands control
 * immediately to Mira Core's global cooldown & fallback-chain routing.
 */
export function isNonRetryableQuotaOrAuthError(errorMessage: string): boolean {
  if (!errorMessage) return false;
  if (PI_PER_MINUTE_LIMIT_RE.test(errorMessage)) return false;
  if (PI_NON_RETRYABLE_QUOTA_OR_AUTH_RE.test(errorMessage)) return true;
  const dur = PI_LONG_RESET_DURATION_RE.exec(errorMessage);
  if (dur) {
    const num = Number.parseFloat(dur[1]!);
    const unit = (dur[2] ?? "s").toLowerCase();
    const mult =
      unit.startsWith("d")
        ? 86_400_000
        : unit.startsWith("h")
          ? 3_600_000
          : unit.startsWith("m")
            ? 60_000
            : 1_000;
    if (Number.isFinite(num) && num * mult > 300_000) {
      return true;
    }
  }
  return false;
}

/**
 * Decides whether to short-circuit a PI internal `auto_retry_start` event:
 * - Hard quota / pool exhaustion / auth / region errors: short-circuit immediately on attempt 1.
 * - Gateway routing groups (`group/*`): the gateway already tried healthy pool members per HTTP
 *   call, so allow at most 1 quick PI retry (attempt 1) and short-circuit `attempt >= 2` to prevent
 *   Core × PI multiplicative retry storms (e.g. 6 × 4 = 24 failures per session).
 */
export function shouldShortCircuitPiAutoRetry(
  errorMessage: string,
  options?: { readonly attempt?: number; readonly modelId?: string },
): boolean {
  if (isNonRetryableQuotaOrAuthError(errorMessage)) {
    return true;
  }
  const modelId = options?.modelId?.trim();
  const attempt =
    typeof options?.attempt === "number" && Number.isFinite(options.attempt)
      ? options.attempt
      : 1;
  if (modelId?.startsWith("group/") && attempt >= 2) {
    return true;
  }
  return false;
}

/**
 * PI's native compaction reserveTokens keeps a high-water safety margin for the
 * active model's context window. Reused on session start and after `setModel`.
 */
export function resolvePiCompactionReserveTokens(
  contextWindow?: number,
): number {
  return typeof contextWindow === "number" && contextWindow > 0
    ? Math.min(16_384, Math.max(4_096, Math.round(contextWindow * 0.05)))
    : 8_192;
}

class PiRuntimeSession implements RuntimeSession {
  readonly ref: SessionRef;
  private readonly session: PiSessionLike;
  private readonly cwd: string;

  getCwd(): string {
    return this.cwd;
  }
  private readonly skillNames: Set<string>;
  private readonly injectedTools: Map<string, RuntimeSessionTool>;
  private readonly evaluateToolPermission?: ToolPermissionEvaluator;
  private readonly onUpdateTools?: (tools: readonly RuntimeSessionTool[]) => void;
  private readonly onUpdateMcpServers?: (
    mcpServers: readonly RuntimeMcpServerSpec[],
  ) => void;
  private readonly onUpdatePromptContext?: (
    patch: RuntimePromptContextUpdate,
  ) => Promise<void> | void;
  private readonly onMarkExpectedPrefixReset?: (
    reason: ExpectedPrefixResetReason,
  ) => void;
  private readonly onReconnectMcpServer?: (name: string) => Promise<readonly string[]>;
  private readonly onUpdatePromptCache?: (
    config: SessionPromptCacheConfig,
  ) => void;
  private readonly getBackgroundHoldUntil?: () => number | undefined;
  private readonly onPromptFinished?: () => void;
  private readonly mapperOptions?: EventMapperOptions;
  private readonly onModelChanged?: (model: unknown) => void;
  private readonly resolveModel?: (ref: ModelRef) => unknown;
  private readonly logger?: EventMapperLogger;
  private readonly onDispose?: (sessionId: string) => void;
  private permissionMode: PermissionMode;
  private allowedWriteRoots: readonly string[];
  private readonly sessionAllowedTools = new Set<string>();
  private readonly pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
  private activeQueue?: AsyncEventQueue<RuntimeEvent>;
  private activeTurnToken?: object;
  private addToTurnSeq = 0;
  private readonly pendingMarkerFlushers: Array<() => void> = [];
  private readonly pendingAddedMessages: Array<{
    readonly messageId: string;
    readonly piText: string;
    readonly turnToken: object;
    state: "pending" | "consumed" | "cleared";
  }> = [];
  private activeModelId?: string;
  private fallbackPersistedTurnContextBlock?: string;
  private nextApprovalSeq = 0;
  private disposed = false;

  constructor(
    session: PiSessionLike,
    cwd: string,
    initialMode: PermissionMode,
    resolveModel?: (ref: ModelRef) => unknown,
    logger?: EventMapperLogger,
    onDispose?: (sessionId: string) => void,
    initialAllowedWriteRoots: readonly string[] = [],
    skillNames: ReadonlySet<string> = new Set(),
    injectedTools: ReadonlyMap<string, RuntimeSessionTool> = new Map(),
    evaluateToolPermission?: ToolPermissionEvaluator,
    onUpdateTools?: (tools: readonly RuntimeSessionTool[]) => void,
    onUpdateMcpServers?: (mcpServers: readonly RuntimeMcpServerSpec[]) => void,
    onUpdatePromptCache?: (config: SessionPromptCacheConfig) => void,
    getBackgroundHoldUntil?: () => number | undefined,
    mapperOptions?: EventMapperOptions,
    onModelChanged?: (model: unknown) => void,
    initialModelId?: string,
    onPromptFinished?: () => void,
    onUpdatePromptContext?: (
      patch: RuntimePromptContextUpdate,
    ) => Promise<void> | void,
    onMarkExpectedPrefixReset?: (reason: ExpectedPrefixResetReason) => void,
    onReconnectMcpServer?: (name: string) => Promise<readonly string[]>,
  ) {
    this.session = session;
    this.cwd = cwd;
    this.permissionMode = initialMode;
    this.allowedWriteRoots = [...initialAllowedWriteRoots];
    this.skillNames = new Set(skillNames);
    this.injectedTools = new Map(injectedTools);
    this.evaluateToolPermission = evaluateToolPermission;
    this.onUpdateTools = onUpdateTools;
    this.onUpdateMcpServers = onUpdateMcpServers;
    this.onUpdatePromptContext = onUpdatePromptContext;
    this.onMarkExpectedPrefixReset = onMarkExpectedPrefixReset;
    this.onReconnectMcpServer = onReconnectMcpServer;
    this.onUpdatePromptCache = onUpdatePromptCache;
    this.getBackgroundHoldUntil = getBackgroundHoldUntil;
    this.onPromptFinished = onPromptFinished;
    this.mapperOptions = mapperOptions;
    this.onModelChanged = onModelChanged;
    this.activeModelId = initialModelId ?? session.model?.id;
    this.resolveModel = resolveModel;
    this.logger = logger;
    this.onDispose = onDispose;
    this.ref = {
      runtimeId: "pi",
      sessionId: session.sessionId,
    };
  }

  readonly evaluateToolCall: ToolCallGateFn = async (
    toolCallId,
    toolName,
    input,
  ) => {
    if (this.disposed) {
      return { block: true, reason: "Session is disposed" };
    }
    const normalized = toolName.trim().toLowerCase();
    const toolAllowlisted = this.sessionAllowedTools.has(normalized);

    const toolClass = resolveSessionToolClass(
      toolName,
      input,
      this.injectedTools,
    );
    const preparing = this.evaluateToolPermission?.prepare?.(input);
    if (preparing) await preparing;
    const needsApproval = this.evaluateToolPermission
      ? this.evaluateToolPermission({
          mode: this.permissionMode,
          cwd: this.cwd,
          allowedWriteRoots: this.allowedWriteRoots,
          toolName,
          ...(toolClass !== undefined ? { toolClass } : {}),
          input,
          toolAllowlisted,
        })
      : requiresApprovalForToolClassFallback(
          this.permissionMode,
          this.cwd,
          this.allowedWriteRoots,
          toolClass,
          input,
          toolAllowlisted,
        );
    if (!needsApproval) {
      return undefined;
    }

    const queue = this.activeQueue;
    if (!queue) {
      return {
        block: true,
        reason: `Tool "${toolName}" requires approval, but no active prompt stream is listening`,
      };
    }

    const reqId =
      toolCallId && !this.pendingApprovals.has(toolCallId)
        ? toolCallId
        : `approval-${this.ref.sessionId}-${++this.nextApprovalSeq}`;

    const decision = await new Promise<Decision>((resolve) => {
      this.pendingApprovals.set(reqId, { toolName: normalized, resolve });
      queue.push({
        type: "approval.request",
        id: reqId,
        action: `${toolName}`,
        detail: {
          toolCallId,
          toolName,
          input,
          mode: this.permissionMode,
        },
      });
    });

    if (decision.kind === "allow") {
      if (decision.scope === "session" || decision.scope === "always") {
        this.sessionAllowedTools.add(normalized);
      }
      return undefined;
    }

    return {
      block: true,
      reason: decision.reason ?? `User denied "${toolName}" execution`,
    };
  };

  private clearPendingApprovals(reason: string): void {
    for (const [id, pending] of this.pendingApprovals) {
      this.pendingApprovals.delete(id);
      pending.resolve({ kind: "deny", reason });
    }
  }

  private resolvePreviousTurnContextBlock(): string | undefined {
    const contextFromManager = this.session.sessionManager?.buildSessionContext?.();
    if (contextFromManager && Array.isArray(contextFromManager.messages)) {
      return extractLatestTurnContextBlock(contextFromManager.messages);
    }
    const agentMessages = this.session.agent?.state?.messages;
    if (Array.isArray(agentMessages)) {
      return extractLatestTurnContextBlock(agentMessages);
    }
    return this.fallbackPersistedTurnContextBlock;
  }

  private isPiEmittingSettled(): boolean {
    return (
      (this.session as unknown as { readonly _isEmittingAgentSettled?: boolean })
        ._isEmittingAgentSettled === true
    );
  }

  private isPiStreamingNow(): boolean {
    return Boolean(this.session.isStreaming);
  }

  private async waitUntilPiSessionReadyForPrompt(): Promise<void> {
    // Wait out PI's `_isEmittingAgentSettled` window (during which `session.prompt()`
    // would push into `_deferredSettledActions` and return `undefined` immediately,
    // detaching the run from `PiRuntimeSession`) and any active compaction.
    for (let i = 0; i < 60 && !this.disposed; i++) {
      if (this.isPiEmittingSettled()) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        continue;
      }
      if (
        Boolean(this.session.isCompacting) &&
        typeof this.session.waitForIdle === "function"
      ) {
        await this.session.waitForIdle();
        continue;
      }
      break;
    }
  }

  private clearPiSteeringQueue(): void {
    const followUps = this.session.getFollowUpMessages?.();
    if ((!followUps || followUps.length === 0) && typeof this.session.clearQueue === "function") {
      this.session.clearQueue();
      return;
    }
    const agent = this.session.agent as
      | { clearSteeringQueue?(): void }
      | undefined;
    agent?.clearSteeringQueue?.();
  }

  private extractPiMessageText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        parts.push((block as { text: string }).text);
      }
    }
    return parts.join("");
  }

  private flushPendingAddedMarkers(): void {
    while (this.pendingMarkerFlushers.length > 0) {
      const flush = this.pendingMarkerFlushers.shift()!;
      flush();
    }
  }

  private recordAddedToTurnMarker(consumedId: string, msg: object): void {
    const sessionManager = this.session.sessionManager;
    if (
      !sessionManager ||
      typeof sessionManager.appendCustomEntry !== "function"
    ) {
      return;
    }
    const writeMarker = (allowRoleFallback: boolean): boolean => {
      const branch = sessionManager.getBranch();
      const alreadyMarked = collectAddedToTurnEntryIds(branch);
      let targetId: string | undefined;
      // Match by message object identity first so identical texts never collide.
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i]!;
        if (
          entry.type === "message" &&
          entry.message === msg &&
          !alreadyMarked.has(entry.id)
        ) {
          targetId = entry.id;
          break;
        }
      }
      if (!targetId && allowRoleFallback) {
        const firstUserId = branch.find(
          (entry) => entry.type === "message" && entry.message?.role === "user",
        )?.id;
        for (let i = branch.length - 1; i >= 0; i--) {
          const entry = branch[i]!;
          if (
            entry.type === "message" &&
            entry.message?.role === "user" &&
            entry.id !== firstUserId &&
            !alreadyMarked.has(entry.id)
          ) {
            targetId = entry.id;
            break;
          }
        }
      }
      if (!targetId) return false;
      sessionManager.appendCustomEntry!(PI_ADDED_TO_TURN_CUSTOM_TYPE, {
        messageId: consumedId,
        targetEntryId: targetId,
      });
      return true;
    };

    // Real AgentSession appends the message synchronously right after emitting `message_end`.
    // Only allow role-based fallback after the microtask so an unappended stub cannot match turn 0.
    if (!writeMarker(false)) {
      let done = false;
      const flush = () => {
        if (done) return;
        done = true;
        writeMarker(true);
        const idx = this.pendingMarkerFlushers.indexOf(flush);
        if (idx >= 0) this.pendingMarkerFlushers.splice(idx, 1);
      };
      this.pendingMarkerFlushers.push(flush);
      queueMicrotask(flush);
    }
  }

  private consumeMatchingAddedMessage(
    turnToken: object,
    content: unknown,
  ): string | undefined {
    const messageText = this.extractPiMessageText(content);
    let idx = this.pendingAddedMessages.findIndex(
      (entry) =>
        entry.turnToken === turnToken &&
        entry.state === "pending" &&
        entry.piText === messageText,
    );
    if (idx === -1 && messageText.includes("\n\n")) {
      idx = this.pendingAddedMessages.findIndex(
        (entry) =>
          entry.turnToken === turnToken &&
          entry.state === "pending" &&
          messageText.startsWith(`${entry.piText}\n\n`),
      );
    }
    if (idx === -1) return undefined;
    const [entry] = this.pendingAddedMessages.splice(idx, 1);
    if (!entry) return undefined;
    entry.state = "consumed";
    return entry.messageId;
  }

  async addToTurn(
    input: UserInput,
    options?: RuntimeAddToTurnOptions,
  ): Promise<RuntimeAddToTurnResult> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (typeof this.session.steer !== "function") {
      throw new Error(`Runtime session "${this.ref.sessionId}" does not support addToTurn`);
    }
    const turnToken = this.activeTurnToken;
    if (
      !turnToken ||
      !this.isPiStreamingNow() ||
      this.isPiEmittingSettled() ||
      Boolean(this.session.isCompacting)
    ) {
      return { status: "not_running" };
    }
    const prepared = await preparePiPromptInput(
      input,
      this.cwd,
      this.skillNames,
    );
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (
      this.activeTurnToken !== turnToken ||
      !this.isPiStreamingNow() ||
      this.isPiEmittingSettled() ||
      Boolean(this.session.isCompacting)
    ) {
      return { status: "not_running" };
    }
    const messageId =
      options?.messageId ?? `pi-add-${++this.addToTurnSeq}-${Date.now()}`;
    const entry = {
      messageId,
      piText: prepared.text,
      turnToken,
      state: "pending" as "pending" | "consumed" | "cleared",
    };
    this.pendingAddedMessages.push(entry);
    try {
      const outcome = await this.session.steer(
        prepared.text,
        prepared.images,
        { source: "interactive" },
      );
      if (outcome === "handled") {
        entry.state = "consumed";
        const idx = this.pendingAddedMessages.indexOf(entry);
        if (idx >= 0) this.pendingAddedMessages.splice(idx, 1);
        return { status: "handled" };
      }
      if (entry.state === "consumed") {
        return { status: "queued", messageId, emitsConsumedEvent: true };
      }
      if (
        entry.state === "cleared" ||
        this.activeTurnToken !== turnToken ||
        !this.isPiStreamingNow()
      ) {
        const idx = this.pendingAddedMessages.indexOf(entry);
        if (idx >= 0) this.pendingAddedMessages.splice(idx, 1);
        entry.state = "cleared";
        if (!this.isPiStreamingNow()) {
          this.clearPiSteeringQueue();
        }
        return { status: "not_running" };
      }
      return { status: "queued", messageId, emitsConsumedEvent: true };
    } catch (err: unknown) {
      if (entry.state === "pending") {
        const idx = this.pendingAddedMessages.indexOf(entry);
        if (idx >= 0) this.pendingAddedMessages.splice(idx, 1);
        entry.state = "cleared";
      }
      throw err;
    }
  }

  prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }

    const queue = new AsyncEventQueue<RuntimeEvent>();
    const turnToken = {};
    this.activeQueue = queue;
    this.activeTurnToken = turnToken;
    const mapperState = createEventMapperState();
    let sawTurnEnd = false;
    let initialUserMessageSeen = false;
    let initialUserMessageRef: object | undefined;
    const consumedUserMessages = new WeakMap<object, string>();
    const pendingConsumedForEnd: string[] = [];
    let shortCircuitedRetryError: string | undefined;
    let emittedRetryStart = false;

    const unsubscribe = this.session.subscribe((rawEvent) => {
      const rawRec = rawEvent as unknown as Record<string, unknown>;
      if (rawRec?.type === "message_start") {
        const msg = rawRec.message as Record<string, unknown> | undefined;
        if (msg?.role === "user") {
          if (!initialUserMessageSeen) {
            initialUserMessageSeen = true;
            initialUserMessageRef = msg;
          } else {
            const consumedId = this.consumeMatchingAddedMessage(
              turnToken,
              msg.content,
            );
            if (consumedId) {
              consumedUserMessages.set(msg, consumedId);
              pendingConsumedForEnd.push(consumedId);
              queue.push({ type: "input.consumed", messageId: consumedId });
            }
          }
        }
      }
      if (rawRec?.type === "message_end") {
        const msg = rawRec.message as Record<string, unknown> | undefined;
        if (msg?.role === "user" && msg !== initialUserMessageRef) {
          const consumedId =
            consumedUserMessages.get(msg) ?? pendingConsumedForEnd.shift();
          if (consumedId) {
            consumedUserMessages.delete(msg);
            this.recordAddedToTurnMarker(consumedId, msg);
          }
        }
      }
      if (rawRec?.type === "auto_retry_start") {
        const retryMsg =
          typeof rawRec.errorMessage === "string"
            ? rawRec.errorMessage
            : typeof rawRec.reason === "string"
              ? rawRec.reason
              : "";
        const retryAttempt =
          typeof rawRec.attempt === "number" && Number.isFinite(rawRec.attempt)
            ? rawRec.attempt
            : 1;
        const activeModelId = this.activeModelId ?? this.session.model?.id;
        if (
          shouldShortCircuitPiAutoRetry(retryMsg, {
            attempt: retryAttempt,
            modelId: activeModelId,
          }) &&
          typeof this.session.abortRetry === "function"
        ) {
          shortCircuitedRetryError = retryMsg;
          if (emittedRetryStart) {
            emittedRetryStart = false;
            queue.push({
              type: "retry.end",
              attempt: Math.max(1, retryAttempt - 1),
              succeeded: false,
              ...(retryMsg ? { error: retryMsg } : {}),
            });
          }
          // PI creates `_retryAbortController` immediately after emitting `auto_retry_start`;
          // abort on the next microtask (with a 0ms timer fallback) so sleep terminates at 0ms.
          queueMicrotask(() => {
            try {
              this.session.abortRetry?.();
            } catch {
              // ignore
            }
          });
          const fallbackTimer = setTimeout(() => {
            try {
              this.session.abortRetry?.();
            } catch {
              // ignore
            }
          }, 0);
          fallbackTimer.unref?.();
          return;
        }
        emittedRetryStart = true;
      }
      if (rawRec?.type === "auto_retry_end") {
        emittedRetryStart = false;
        if (shortCircuitedRetryError !== undefined) {
          return;
        }
      }

      const mapped = mapPiEvent(
        rawEvent,
        mapperState,
        this.logger,
        this.mapperOptions,
      );
      for (const ev of mapped) {
        if (ev.type === "turn.end") {
          sawTurnEnd = true;
        }
        queue.push(ev);
      }
    });

    void Promise.resolve()
      .then(async () => {
        await this.waitUntilPiSessionReadyForPrompt();
        if (this.disposed) return;
        const prepared = await preparePiPromptInput(
          input,
          this.cwd,
          this.skillNames,
        );
        const previousBlock = this.resolvePreviousTurnContextBlock();
        const withTurnContext = attachTurnContextToPromptText(
          prepared.text,
          input.turnContext,
          previousBlock,
        );
        const queueAsFollowUp = this.isPiStreamingNow();
        const promptOptions: {
          images?: Array<{
            type: "image";
            data: string;
            mimeType: string;
          }>;
          streamingBehavior?: "followUp";
        } = {};
        if (prepared.images) {
          promptOptions.images = prepared.images as Array<{
            type: "image";
            data: string;
            mimeType: string;
          }>;
        }
        if (queueAsFollowUp) {
          promptOptions.streamingBehavior = "followUp";
        }
        await (Object.keys(promptOptions).length > 0
          ? this.session.prompt(withTurnContext.text, promptOptions)
          : this.session.prompt(withTurnContext.text));
        if (
          (queueAsFollowUp ||
            this.isPiStreamingNow() ||
            this.isPiEmittingSettled()) &&
          typeof this.session.waitForIdle === "function"
        ) {
          await this.session.waitForIdle();
        }
        // Only a prompt PI accepted persists the block; a failed prompt must
        // not suppress injection on the next turn.
        if (withTurnContext.emittedBlock !== undefined) {
          this.fallbackPersistedTurnContextBlock = withTurnContext.emittedBlock;
        }
      })
      .then(() => {
        if (!sawTurnEnd) {
          if (shortCircuitedRetryError !== undefined) {
            queue.push({
              type: "turn.end",
              reason: "error",
              error: shortCircuitedRetryError,
            });
          } else {
            queue.push({ type: "turn.end", reason: "done" });
          }
        }
      })
      .catch((err: unknown) => {
        if (!sawTurnEnd) {
          const message = err instanceof Error ? err.message : String(err);
          const isAbort =
            err instanceof Error &&
            (err.name === "AbortError" || /abort/i.test(err.message));
          queue.push({
            type: "turn.end",
            reason: isAbort ? "aborted" : "error",
            ...(isAbort ? {} : { error: message || "Turn failed" }),
          });
        }
      })
      .finally(() => {
        this.clearPendingApprovals("Turn ended before approval decision");
        if (this.activeQueue === queue) {
          this.activeQueue = undefined;
        }
        if (this.activeTurnToken === turnToken) {
          this.activeTurnToken = undefined;
        }
        let clearedAnyAdded = false;
        for (let i = this.pendingAddedMessages.length - 1; i >= 0; i--) {
          const entry = this.pendingAddedMessages[i]!;
          if (entry.turnToken === turnToken) {
            if (entry.state === "pending") {
              entry.state = "cleared";
              clearedAnyAdded = true;
            }
            this.pendingAddedMessages.splice(i, 1);
          }
        }
        if (clearedAnyAdded && !this.isPiStreamingNow()) {
          this.clearPiSteeringQueue();
        }
        this.flushPendingAddedMarkers();
        try {
          this.onPromptFinished?.();
        } catch {
          // ignore
        }
        unsubscribe();
        queue.close();
      });

    return queue;
  }

  async abort(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.clearPendingApprovals("Turn aborted");
    await this.session.abort();
  }

  async setModel(model: ModelRef): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    const resolved = this.resolveModel?.(model);
    if (!resolved) {
      throw new Error(
        `Model "${model.provider ? `${model.provider}/${model.id}` : model.id}" not found in PI model registry`,
      );
    }
    await this.session.setModel(resolved);
    this.activeModelId = model.id;
    this.onModelChanged?.(resolved);
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    this.session.setThinkingLevel?.(toPiThinkingLevel(level));
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    this.permissionMode = mode;
  }

  async setAllowedWriteRoots(roots: readonly string[]): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    this.allowedWriteRoots = [...roots];
  }

  setPromptCacheConfig(config: SessionPromptCacheConfig): void {
    if (this.disposed) {
      return;
    }
    this.onUpdatePromptCache?.(config);
  }

  backgroundHoldUntil(): number | undefined {
    return this.disposed ? undefined : this.getBackgroundHoldUntil?.();
  }

  async updateTools(tools: readonly RuntimeSessionTool[]): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    this.injectedTools.clear();
    for (const t of tools) {
      this.injectedTools.set(t.name.trim().toLowerCase(), t);
    }
    this.onUpdateTools?.(tools);
    await this.session.updateTools?.(tools);
  }

  async updateMcpServers(
    mcpServers: readonly RuntimeMcpServerSpec[],
  ): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    this.onUpdateMcpServers?.(mcpServers);
    await this.session.updateMcpServers?.(mcpServers);
  }

  async reconnectMcpServer(name: string): Promise<readonly string[]> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    return (await this.onReconnectMcpServer?.(name)) ?? [];
  }

  async updatePromptContext(patch: RuntimePromptContextUpdate): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (patch.skills !== undefined) {
      this.skillNames.clear();
      for (const s of patch.skills) {
        this.skillNames.add(s.name);
      }
    }
    await this.onUpdatePromptContext?.(patch);
  }

  markExpectedPrefixReset(reason: ExpectedPrefixResetReason): void {
    if (this.disposed) {
      return;
    }
    this.onMarkExpectedPrefixReset?.(reason);
  }

  async rewindToTurn(keepTurns: number): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    const normalizedKeep = Math.max(0, Math.floor(keepTurns));
    this.fallbackPersistedTurnContextBlock = undefined;
    this.flushPendingAddedMarkers();
    const branch = this.session.sessionManager?.getBranch?.();
    const addedEntryIds = branch
      ? collectAddedToTurnEntryIds(branch)
      : new Set<string>();
    // If added-to-turn entries exist on the branch, navigate directly using Mira's persisted
    // markers so a generic `session.rewindToTurn` cannot miscount them as new turns.
    if (
      typeof this.session.rewindToTurn === "function" &&
      !(
        addedEntryIds.size > 0 &&
        branch &&
        typeof this.session.navigateTree === "function"
      )
    ) {
      await this.session.rewindToTurn(normalizedKeep);
      return;
    }
    if (branch && typeof this.session.navigateTree === "function") {
      const userEntries = branch.filter(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "user" &&
          !addedEntryIds.has(entry.id),
      );
      if (normalizedKeep < userEntries.length) {
        const target = userEntries[normalizedKeep]!;
        await this.session.navigateTree(target.id, { summarize: false });
      }
    }
  }

  rewindPosition(): RuntimeRewindPosition | undefined {
    if (typeof this.session.navigateTree !== "function") return undefined;
    const leafId = this.session.sessionManager?.getLeafId?.();
    return leafId ? { leafId } : undefined;
  }

  async restoreRewindPosition(position: RuntimeRewindPosition): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (typeof this.session.navigateTree !== "function") {
      throw new Error("Runtime session cannot navigate its history tree");
    }
    this.fallbackPersistedTurnContextBlock = undefined;
    // The abandoned path stays in PI's tree; navigating to its old leaf (a non-user entry) makes it
    // the active branch again.
    await this.session.navigateTree(position.leafId, { summarize: false });
  }

  async compact(
    instructions?: string,
  ): Promise<{
    readonly summary?: string;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
  }> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (typeof this.session.compact !== "function") {
      throw new Error("Compaction is not supported by this runtime session");
    }
    const result = await this.session.compact(
      instructions?.trim() ? instructions.trim() : undefined,
    );
    this.fallbackPersistedTurnContextBlock = undefined;
    this.onMarkExpectedPrefixReset?.("compaction");
    return {
      ...(typeof result?.summary === "string"
        ? { summary: stripTurnContextBlocks(result.summary) }
        : {}),
      ...(typeof result?.tokensBefore === "number"
        ? { tokensBefore: result.tokensBefore }
        : {}),
      ...(typeof result?.tokensAfter === "number"
        ? { tokensAfter: result.tokensAfter }
        : {}),
    };
  }

  async shake(options?: SessionShakeOptions): Promise<SessionShakeResult> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (typeof this.session.shake === "function") {
      return await this.session.shake(options);
    }
    if (!this.session.sessionManager) {
      return {
        target: options?.target === "images" ? "images" : "all",
        shakenCount: 0,
        freedChars: 0,
        freedTokens: 0,
      };
    }
    return await shakePiSession(this.session.sessionManager, this.session.agent, options);
  }

  recordUserShellExecution(record: UserShellExecutionRecord): void {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    if (typeof this.session.recordBashResult === "function") {
      this.session.recordBashResult(
        record.command,
        {
          output: record.output,
          exitCode: record.exitCode === null ? undefined : record.exitCode,
          cancelled: Boolean(record.cancelled),
          truncated: Boolean(record.truncated),
        },
        record.excludeFromContext === true
          ? { excludeFromContext: true }
          : undefined,
      );
      return;
    }
    if (this.session.sessionManager) {
      (
        this.session.sessionManager as unknown as {
          appendMessage?: (msg: unknown) => void;
        }
      ).appendMessage?.({
        role: "bashExecution",
        command: record.command,
        output: record.output,
        exitCode: record.exitCode === null ? undefined : record.exitCode,
        cancelled: Boolean(record.cancelled),
        truncated: Boolean(record.truncated),
        timestamp: Date.now(),
        ...(record.excludeFromContext === true
          ? { excludeFromContext: true }
          : {}),
      });
    }
  }

  async respond(req: ApprovalRequestId, decision: Decision): Promise<void> {
    if (this.disposed) {
      throw new Error(`Session "${this.ref.sessionId}" is already disposed`);
    }
    const pending = this.pendingApprovals.get(req);
    if (!pending) {
      throw new Error(
        `Approval request "${req}" is not pending in session "${this.ref.sessionId}"`,
      );
    }
    this.pendingApprovals.delete(req);
    pending.resolve(decision);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearPendingApprovals("Session disposed");
    try {
      try {
        await this.session.abort();
      } catch {
        // Best-effort abort before extension shutdown.
      }
      const runner = (
        this.session as {
          readonly extensionRunner?: {
            hasHandlers(eventType: string): boolean;
            emit(event: {
              readonly type: "session_shutdown";
              readonly reason: "quit";
            }): Promise<unknown>;
          };
        }
      ).extensionRunner;
      if (runner?.hasHandlers("session_shutdown")) {
        await runner
          .emit({ type: "session_shutdown", reason: "quit" })
          .catch(() => undefined);
      }
      await this.session.dispose();
    } finally {
      this.onDispose?.(this.ref.sessionId);
    }
  }
}

export class PiRuntime implements AgentRuntime {
  readonly id = "pi";
  readonly isBuiltin = true;
  readonly displayName = "PI";
  readonly agentDir: string;
  private readonly mcpCredentials: PiMcpCredentialStore;
  private readonly mcpStdioPool: PiSharedStdioMcpPool;
  private readonly options: PiRuntimeOptions;
  private readonly activeSessions = new Map<string, PiRuntimeSession>();
  private readonly registeredProviders = new Set<RegisteredProviderEntry>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly cacheTracker: PromptCacheInvalidationTracker;
  private outboundPrivacyFilter?: OutboundPrivacyFilter;

  private modelRuntimePromise?: Promise<PiModelRuntime>;
  private modelRuntime?: PiModelRuntime;
  private discoveredApis?: readonly string[];
  private syncChain: Promise<void> = Promise.resolve();

  constructor(options: PiRuntimeOptions = {}) {
    this.options = options;
    this.agentDir = options.agentDir ?? defaultMiraPiAgentDir();
    this.mcpCredentials = new PiMcpCredentialStore(this.agentDir);
    this.mcpStdioPool = new PiSharedStdioMcpPool({
      ...(options.mcpStdioIdleTimeoutMs !== undefined
        ? { idleTimeoutMs: options.mcpStdioIdleTimeoutMs }
        : {}),
    });
    this.cacheTracker = new PromptCacheInvalidationTracker({
      agentDir: this.agentDir,
    });
  }

  capabilities(): RuntimeCapabilities {
    return {
      ...PI_CAPABILITIES,
      permissionModes: [...PI_CAPABILITIES.permissionModes],
    };
  }

  setOutboundPrivacyFilter(filter: OutboundPrivacyFilter | undefined): void {
    this.outboundPrivacyFilter = filter;
  }

  describe(): RuntimeDescriptor {
    return {
      id: this.id,
      label: "PI",
      description: "Built-in coding engine",
      source: "bundled",
      state: "ready",
    };
  }

  storageArea(): StorageArea {
    return createPiStorageArea({
      runtimeId: this.id,
      agentDir: this.agentDir,
      isActiveSession: (sessionId, fullPath, realPath) => {
        if (this.activeSessions.has(sessionId)) {
          return true;
        }
        for (const activeId of this.activeSessions.keys()) {
          const activeFile = this.sessionFileById.get(activeId);
          if (!activeFile) continue;
          const resolvedActive = path.resolve(activeFile);
          if (resolvedActive === fullPath || resolvedActive === realPath) {
            return true;
          }
        }
        return false;
      },
      getCachedSessionFile: (sessionId) => this.sessionFileById.get(sessionId),
      clearSessionFileCache: (sessionId, removedPath) => {
        this.sessionFileById.delete(sessionId);
        if (removedPath) {
          const normalized = path.resolve(removedPath);
          for (const [id, cached] of this.sessionFileById) {
            if (path.resolve(cached) === normalized) {
              this.sessionFileById.delete(id);
            }
          }
        }
      },
    });
  }

  async dispose(): Promise<void> {
    const active = [...this.activeSessions.values()];
    this.activeSessions.clear();
    await Promise.allSettled(active.map((session) => session.dispose()));
    this.sessionCwds.clear();
    await this.mcpStdioPool.dispose();
  }

  supportedApis(): readonly string[] {
    if (this.options.supportedApis) {
      return [...this.options.supportedApis];
    }
    if (this.discoveredApis) {
      return [...this.discoveredApis];
    }
    const apis = discoverPiApisSync();
    if (apis.length > 0) {
      this.discoveredApis = apis;
    }
    return [...apis];
  }

  modelSpec(api: string, modelId: string): RuntimeModelSpec | undefined {
    return knownModelSpec(api, modelId);
  }

  registerModelProvider(
    provider: RuntimeModelProvider,
    sourceId?: string,
  ): Disposable {
    const effectiveSourceId = normalizeSourceId(provider.id, sourceId);
    const entry: RegisteredProviderEntry = {
      provider,
      sourceId: effectiveSourceId,
      disposed: false,
    };
    this.registeredProviders.add(entry);

    if (this.modelRuntimePromise) {
      this.enqueueSync(async () => {
        const rt = await this.modelRuntimePromise!;
        await this.applyEntryToRuntime(rt, entry);
      });
    }

    return {
      dispose: () => {
        if (entry.disposed) {
          return;
        }
        entry.disposed = true;
        this.registeredProviders.delete(entry);

        const removeAndRestore = async (rt: PiModelRuntime) => {
          rt.unregisterProvider(entry.provider.id);
          const replacement = [...this.registeredProviders].find(
            (e) => !e.disposed && e.provider.id === entry.provider.id,
          );
          if (replacement) {
            await this.applyEntryToRuntime(rt, replacement);
          } else {
            await rt.refresh({
              allowNetwork: false,
              providers: [entry.provider.id],
            });
          }
        };

        if (this.modelRuntime) {
          this.modelRuntime.unregisterProvider(entry.provider.id);
          this.enqueueSync(async () => {
            const rt = await this.ensureModelRuntimeRaw();
            await removeAndRestore(rt);
          });
        } else if (this.modelRuntimePromise) {
          this.enqueueSync(async () => {
            const rt = await this.modelRuntimePromise!;
            await removeAndRestore(rt);
          });
        }
      },
    };
  }

  private enqueueSync(task: () => Promise<void>): void {
    this.syncChain = this.syncChain.then(task, task).catch((err) => {
      this.options.logger?.debug?.(
        `[runtime-pi] Provider sync error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private async ensureModelRuntimeRaw(): Promise<PiModelRuntime> {
    if (!this.modelRuntimePromise) {
      this.modelRuntimePromise = (async () => {
        fs.mkdirSync(this.agentDir, { recursive: true });
        const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
        const authPath = path.join(this.agentDir, "auth.json");
        const modelsPath = path.join(this.agentDir, "models.json");
        const modelsStorePath = path.join(this.agentDir, "models-store.json");
        const rt = await ModelRuntime.create({
          authPath,
          modelsPath,
          modelsStorePath,
          allowModelNetwork: false,
        });
        installOutboundPrivacy(rt, {
          filter: () => this.outboundPrivacyFilter,
          cwdOf: (id) => (id ? this.sessionCwds.get(id) : undefined),
          onOutboundCompleted: ({
            model,
            context,
            options,
            policyFingerprint,
            message,
            timestamp,
          }) => {
            const sid = options?.sessionId;
            if (!sid) return;
            const summary = this.cacheTracker.fingerprintContext(context, sid);
            const usage = extractOutboundUsageCounts(message);
            const retention =
              options?.cacheRetention === "long" || options?.cacheRetention === "short"
                ? options.cacheRetention
                : undefined;
            this.cacheTracker.recordCompletedOutbound({
              sessionId: sid,
              provider: model.provider,
              model: model.id,
              ...(retention ? { retention } : {}),
              privacyPolicyHash: policyFingerprint,
              summary,
              usage,
              timestamp,
            });
          },
        });
        this.modelRuntime = rt;
        const syncApis = discoverPiApisSync();
        const catalogApis = extractDistinctApis(rt);
        this.discoveredApis = [...new Set([...syncApis, ...catalogApis])].sort();

        await Promise.allSettled(
          [...this.registeredProviders].map((entry) =>
            this.applyEntryToRuntime(rt, entry),
          ),
        );
        return rt;
      })();
    }
    return this.modelRuntimePromise;
  }

  private async ensureModelRuntime(): Promise<PiModelRuntime> {
    const rt = await this.ensureModelRuntimeRaw();
    await this.syncChain;
    return rt;
  }

  private async applyEntryToRuntime(
    rt: PiModelRuntime,
    entry: RegisteredProviderEntry,
  ): Promise<void> {
    if (entry.disposed) {
      return;
    }
    const { provider } = entry;
    const apiKey = await provider.apiKey();
    const rawHeaders = provider.headers ? await provider.headers() : undefined;
    // Only Mira-registered providers (manual, or plugins such as models-magpie)
    // carry Mira's User-Agent. PI built-in providers are never registered here,
    // so they keep PI's own request identity (pi/<version>), and third parties
    // see those requests as PI. Provider headers always win over the default.
    const headers = withDefaultMiraUserAgent(rawHeaders);
    if (entry.disposed) {
      return;
    }

    const isKeyless = apiKey === undefined && provider.requiresApiKey === false;
    const effectiveApiKey = isKeyless ? KEYLESS_PROVIDER_SENTINEL : apiKey;

    const entryOptions: ToPiModelEntryOptions = {
      defaultApi: provider.api,
      ...(provider.sessionAffinity ? { sessionAffinity: true } : {}),
    };

    const config: ProviderConfig = {
      name: provider.label || provider.id,
      baseUrl: provider.baseUrl,
      api: provider.api as Api,
      ...(effectiveApiKey !== undefined ? { apiKey: effectiveApiKey } : {}),
      ...(isKeyless ? { authHeader: false } : {}),
      headers,
      ...(provider.models && provider.models.length > 0
        ? {
            models: provider.models.map((m) =>
              toPiModelEntry(m, provider.baseUrl, entryOptions),
            ),
          }
        : {}),
      ...(provider.listModels
        ? {
            refreshModels: async () => {
              const discovered = await provider.listModels!();
              return discovered.map((m) =>
                toPiModelEntry(m, provider.baseUrl, entryOptions),
              );
            },
          }
        : {}),
    };

    rt.registerProvider(provider.id, config);

    try {
      await rt.refresh({
        allowNetwork: Boolean(provider.listModels),
        providers: [provider.id],
        force: Boolean(provider.listModels),
      });
    } catch (err) {
      this.options.logger?.debug?.(
        `[runtime-pi] Dynamic model discovery failed for "${provider.id}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async createSession(opts: SessionOptions): Promise<RuntimeSession> {
    const initialMode: PermissionMode = opts.permissionMode ?? "default";
    const skillNames = new Set((opts.skills ?? []).map((s) => s.name));

    if (this.options.sessionFactory) {
      let wrappedRef: PiRuntimeSession | undefined;
      const gateProxy: ToolCallGateFn = (toolCallId, toolName, input) => {
        if (!wrappedRef) {
          return Promise.resolve(undefined);
        }
        return wrappedRef.evaluateToolCall(toolCallId, toolName, input);
      };
      const created = await this.options.sessionFactory(opts, gateProxy);
      if (opts.thinkingLevel) {
        created.session.setThinkingLevel?.(
          opts.thinkingLevel === "none" ? "off" : opts.thinkingLevel,
        );
      }
      const injectedTools = new Map<string, RuntimeSessionTool>();
      for (const t of opts.tools ?? []) {
        injectedTools.set(t.name.trim().toLowerCase(), t);
      }
      const wrapped = new PiRuntimeSession(
        created.session,
        opts.cwd,
        initialMode,
        created.resolveModel,
        this.options.logger,
        (id) => {
          this.sessionCwds.delete(id);
          this.activeSessions.delete(id);
        },
        opts.allowedWriteRoots,
        skillNames,
        injectedTools,
        opts.evaluateToolPermission,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        created.onModelChanged,
        opts.model?.id,
      );
      wrappedRef = wrapped;
      this.activeSessions.set(wrapped.ref.sessionId, wrapped);
      return wrapped;
    }

    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    if (opts.ephemeral) {
      const canShareAffinity =
        Boolean(opts.affinityKey?.trim()) &&
        !isStatefulCliBridgeModelId(opts.model?.id);
      const preferredId = canShareAffinity
        ? deriveEphemeralSessionId(opts.affinityKey!.trim())
        : undefined;
      const reusableId =
        preferredId && !this.activeSessions.has(preferredId)
          ? preferredId
          : undefined;
      const inMemoryManager = reusableId
        ? SessionManager.inMemory(opts.cwd, { id: reusableId })
        : SessionManager.inMemory(opts.cwd);
      return this.initPiAgentSession(inMemoryManager, opts, initialMode, skillNames);
    }
    const sessionsDir = path.join(this.agentDir, "sessions");
    if (!this.dirsEnsured) {
      fs.mkdirSync(this.agentDir, { recursive: true });
      fs.mkdirSync(sessionsDir, { recursive: true });
      this.dirsEnsured = true;
    }
    const sessionManager = SessionManager.create(opts.cwd, sessionsDir);
    const createdFile = (sessionManager as { getSessionFile?: () => string | undefined })
      .getSessionFile?.();

    const wrapped = await this.initPiAgentSession(
      sessionManager,
      opts,
      initialMode,
      skillNames,
    );
    if (createdFile) {
      this.rememberSessionFile(wrapped.ref.sessionId, createdFile);
    }
    return wrapped;
  }

  private dirsEnsured = false;
  private readonly sessionFileById = new Map<string, string>();
  private readonly builtinSkillsCache = new Map<
    string,
    { readonly at: number; readonly mtimeMs: number; readonly skills: readonly RuntimeSkillSpec[] }
  >();

  private rememberSessionFile(sessionId: string, filePath: string): void {
    if (!sessionId || !filePath) return;
    if (this.sessionFileById.size >= 4096 && !this.sessionFileById.has(sessionId)) {
      const oldest = this.sessionFileById.keys().next().value;
      if (oldest !== undefined) {
        this.sessionFileById.delete(oldest);
      }
    }
    this.sessionFileById.set(sessionId, filePath);
  }

  async complete(req: RuntimeCompletionRequest): Promise<RuntimeCompletionResult> {
    if (this.options.sessionFactory || isStatefulCliBridgeModelId(req.model.id)) {
      const session = await this.createSession({
        cwd: req.cwd ?? os.homedir(),
        model: req.model,
        ...(req.thinkingLevel ? { thinkingLevel: req.thinkingLevel } : {}),
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        ephemeral: true,
        affinityKey: req.affinityKey ?? "aux:complete",
        tools: [],
        mcpServers: [],
        skills: [],
        contextFiles: [],
        permissionMode: "review",
      });
      const onAbort = () => {
        void session.abort().catch(() => {});
      };
      req.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        let text = "";
        for await (const ev of session.prompt({ text: req.prompt })) {
          if (ev.type === "text.delta" && ev.text) {
            text += ev.text;
          } else if (ev.type === "turn.end" && ev.reason === "error") {
            throw new Error(ev.error ?? "Auxiliary model completion failed");
          }
        }
        return { text: text.trim() };
      } finally {
        req.signal?.removeEventListener("abort", onAbort);
        await session.dispose().catch(() => {});
      }
    }

    const modelRuntime = await this.ensureModelRuntime();
    const piModel = req.model.provider
      ? modelRuntime.getModel(req.model.provider, req.model.id)
      : modelRuntime.getModels().find((m) => m.id === req.model.id);
    if (!piModel) {
      throw new Error(
        `Model "${req.model.provider ? `${req.model.provider}/${req.model.id}` : req.model.id}" is not registered in PI runtime`,
      );
    }

    const trimmedSystem = req.systemPrompt?.trim();
    const reasoning =
      req.thinkingLevel && req.thinkingLevel !== "none"
        ? toPiThinkingLevel(req.thinkingLevel)
        : undefined;
    const affinitySessionId = req.affinityKey?.trim()
      ? deriveEphemeralSessionId(req.affinityKey.trim())
      : undefined;

    const response = await modelRuntime.completeSimple(
      piModel,
      {
        ...(trimmedSystem ? { systemPrompt: trimmedSystem } : {}),
        messages: [
          {
            role: "user",
            content: req.prompt,
            timestamp: Date.now(),
          },
        ],
      },
      {
        ...(reasoning && reasoning !== "off" ? { reasoning } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(affinitySessionId ? { sessionId: affinitySessionId } : {}),
      },
    );

    if (response.stopReason === "error") {
      throw new Error(
        response.errorMessage || "Auxiliary model completion failed",
      );
    }

    let text = "";
    for (const block of response.content) {
      if (block.type === "text") {
        text += block.text;
      }
    }
    return { text: text.trim() };
  }

  private async initPiAgentSession(
    sessionManager: import("@earendil-works/pi-coding-agent").SessionManager,
    opts: SessionOptions,
    initialMode: PermissionMode,
    skillNames: ReadonlySet<string>,
  ): Promise<PiRuntimeSession> {
    const {
      createAgentSession,
      createMcpExtension,
      createSyntheticSourceInfo,
      DefaultResourceLoader,
      estimateTokens,
      SettingsManager,
    } = await import("@earendil-works/pi-coding-agent");

    if (!this.dirsEnsured) {
      fs.mkdirSync(this.agentDir, { recursive: true });
      this.dirsEnsured = true;
    }
    const modelRuntime = await this.ensureModelRuntime();

    const resolveModel = (ref: ModelRef): PiModel<Api> | undefined => {
      if (ref.provider) {
        return modelRuntime.getModel(ref.provider, ref.id);
      }
      return modelRuntime.getModels().find((m) => m.id === ref.id);
    };

    const resolvedInitialModel = opts.model
      ? resolveModel(opts.model)
      : undefined;
    // Keep PI's built-in auto-compaction as a high-water overflow safety valve (~95%
    // of the model's context window) so Mira Core's `compaction.methodOrder` (e.g.
    // auto-shake -> cascade to remote/handoff) runs first at the user's configured
    // threshold without being preempted by PI's native LLM compaction.
    const compactionSettings = opts.compaction
      ? {
          enabled: opts.compaction.enabled,
          reserveTokens: resolvePiCompactionReserveTokens(
            resolvedInitialModel?.contextWindow,
          ),
          keepRecentTokens: opts.compaction.keepRecentTokens,
        }
      : undefined;
    // Disable PI's built-in naive cache warmer (`cacheWarming: "off"`) so Mira's
    // `PromptCacheWarmer` owns retention injection, 1-token streaming replay
    // warming (`maxTokens: 1`, `stream: true`), and ski-rental spend bounding
    // without double-warming conflicts.
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: "off",
      ...(compactionSettings ? { compaction: compactionSettings } : {}),
    });
    const onModelChanged = opts.compaction
      ? (model: unknown) => {
          const contextWindow = (
            model as { readonly contextWindow?: unknown } | undefined
          )?.contextWindow;
          settingsManager.applyOverrides({
            compaction: {
              reserveTokens: resolvePiCompactionReserveTokens(
                typeof contextWindow === "number" ? contextWindow : undefined,
              ),
            },
          });
        }
      : undefined;

    let wrappedRef: PiRuntimeSession | undefined;
    const permissionExtension: ExtensionFactory = (pi) => {
      pi.on("tool_call", async (event) => {
        if (!wrappedRef) {
          return undefined;
        }
        return wrappedRef.evaluateToolCall(
          event.toolCallId,
          event.toolName,
          (event.input ?? {}) as Record<string, unknown>,
        );
      });
    };
    // Holds the resolved tool inventory once `createAgentSession` returns; the
    // guidance extension reads it lazily when a "Tool X not found" result is
    // finalized so its suggestions reflect MCP and dynamically added tools too.
    const toolInventory = {
      available: [] as string[],
      unavailable: [] as string[],
    };
    const toolNotFoundExtension = createToolNotFoundGuidanceExtension({
      getAvailableToolNames: () => toolInventory.available,
      getUnavailableToolNames: () => toolInventory.unavailable,
    });

    const extensionFactories: ExtensionFactory[] = [
      permissionExtension,
      toolNotFoundExtension,
    ];
    const staticPromptCwd =
      typeof opts.metadata?.promptCwd === "string" &&
      opts.metadata.promptCwd.trim().length > 0
        ? opts.metadata.promptCwd.trim()
        : undefined;
    if (staticPromptCwd) {
      const staticPromptCwdExtension: ExtensionFactory = (pi) => {
        pi.on("before_agent_start", (event) => {
          if (event.systemPromptOptions) {
            event.systemPromptOptions.cwd = staticPromptCwd;
          }
        });
      };
      extensionFactories.push(staticPromptCwdExtension);
    }
    const isExplicitToolless =
      opts.tools !== undefined && opts.tools.length === 0;

    let applyMcpServersUpdate:
      | ((nextSpecs: readonly RuntimeMcpServerSpec[]) => void)
      | undefined;
    let reconnectMcpServer:
      | ((name: string) => Promise<readonly string[]>)
      | undefined;
    if (!isExplicitToolless && !opts.ephemeral) {
      const signInTracker = new McpSignInTracker();
      const canRequestSignIn = Boolean(
        opts.tools?.some((t) => t.name === MCP_SIGN_IN_TOOL_NAME),
      );
      extensionFactories.push(
        createMcpExtension({
          loadConfig: () => ({
            servers: [],
            autoEnableCodemode: false,
            errors: [],
          }),
          createTransport: signInTracker.wrap(this.mcpStdioPool.createTransport),
          credentials: this.mcpCredentials.asExtensionCredentials(),
          logPath: path.join(this.agentDir, "mcp.log"),
        }),
      );
      if (canRequestSignIn) {
        extensionFactories.push(createMcpSignInGuidanceExtension(signInTracker));
      }
      const miraMcpBridgeExtension: ExtensionFactory = (pi) => {
        const currentConfigs = new Map<string, string>();
        const configs = new Map<string, PiMcpServerConfig>();
        const syncSpecs = (specs: readonly RuntimeMcpServerSpec[]) => {
          const nextEntries = new Map<string, PiMcpServerEntry>();
          for (const spec of specs) {
            const mapped = toPiMcpEntry(spec);
            if (mapped) {
              nextEntries.set(mapped.name, mapped);
            }
          }
          for (const prevName of [...currentConfigs.keys()]) {
            if (!nextEntries.has(prevName)) {
              pi.unregisterMcpServer(prevName);
              currentConfigs.delete(prevName);
              configs.delete(prevName);
              signInTracker.delete(prevName);
            }
          }
          for (const [name, entry] of nextEntries) {
            const serialized = JSON.stringify(entry.config);
            if (currentConfigs.get(name) !== serialized) {
              pi.registerMcpServer(name, entry.config);
              currentConfigs.set(name, serialized);
              configs.set(name, entry.config);
            }
          }
        };
        reconnectMcpServer = async (name) => {
          const config = configs.get(name);
          if (!config) return [];
          signInTracker.delete(name);
          pi.unregisterMcpServer(name);
          // PI compares the registered servers when it handles the change, so
          // the removal must be handled before the server is registered again.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (configs.get(name) !== config) return [];
          pi.registerMcpServer(name, config);
          return waitForMcpTools(pi, name, () => signInTracker.has(name));
        };
        syncSpecs(opts.mcpServers ?? []);
        applyMcpServersUpdate = syncSpecs;
      };
      extensionFactories.push(miraMcpBridgeExtension);
    } else if ((opts.mcpServers?.length ?? 0) > 0) {
      const piMcpEntries: PiMcpServerEntry[] = [];
      for (const spec of opts.mcpServers ?? []) {
        const mapped = toPiMcpEntry(spec);
        if (mapped) {
          piMcpEntries.push(mapped);
        }
      }
      if (piMcpEntries.length > 0) {
        extensionFactories.push(
          createMcpExtension({
            loadConfig: () => ({
              servers: piMcpEntries,
              autoEnableCodemode: false,
              errors: [],
            }),
            createTransport: this.mcpStdioPool.createTransport,
            credentials: this.mcpCredentials.asExtensionCredentials(),
            logPath: path.join(this.agentDir, "mcp.log"),
          }),
        );
      }
    }

    const toPiSkills = (
      specs: readonly RuntimeSkillSpec[] | undefined,
    ): PiSkill[] | undefined =>
      specs
        ? specs.map((s) => ({
            name: s.name,
            description: s.description,
            filePath: s.filePath,
            baseDir: s.baseDir,
            disableModelInvocation: Boolean(s.hide),
            sourceInfo: createSyntheticSourceInfo(s.filePath, {
              source: s.source ?? "mira",
              scope: s.source === "project" ? "project" : "user",
              origin: "top-level",
              baseDir: s.baseDir,
            }),
          }))
        : undefined;

    let activePiSkills: PiSkill[] | undefined = toPiSkills(opts.skills);
    let activeContextFiles: readonly RuntimeContextFile[] | undefined =
      opts.contextFiles
        ? opts.contextFiles.map((f) => ({ path: f.path, content: f.content }))
        : undefined;
    let activeTrimmedSystemPrompt = opts.systemPrompt?.trim();

    const prefixContextExtension: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => {
        if (!event.systemPromptOptions) return;
        if (activePiSkills !== undefined) {
          event.systemPromptOptions.skills = activePiSkills;
        }
        if (activeContextFiles !== undefined) {
          event.systemPromptOptions.contextFiles = activeContextFiles.map((f) => ({
            path: f.path,
            content: f.content,
          }));
        }
        if (!isExplicitToolless && activeTrimmedSystemPrompt !== undefined) {
          event.systemPromptOptions.appendSystemPrompt = activeTrimmedSystemPrompt;
        }
      });
    };
    extensionFactories.push(prefixContextExtension);

    const thinkingPrefixDropExtension: ExtensionFactory = (pi) => {
      pi.on("before_provider_request", (event) => {
        try {
          return ensureThinkingPrefixDropPayload(event?.payload);
        } catch {
          return event?.payload;
        }
      });
    };
    extensionFactories.push(thinkingPrefixDropExtension);

    const getSessionId = () => wrappedRef?.ref.sessionId ?? sessionManager.getSessionId();

    let applyToolsUpdate:
      | ((nextTools: readonly RuntimeSessionTool[]) => void)
      | undefined;
    if (!isExplicitToolless && opts.tools !== undefined) {
      const fingerprintTool = (t: RuntimeSessionTool): string =>
        JSON.stringify([
          t.name,
          t.label ?? t.name,
          t.description,
          t.inputSchema,
          t.readOnlyHint ?? null,
        ]);
      const miraToolsExtension: ExtensionFactory = (pi) => {
        let currentInjectedNames = new Set<string>();
        const registeredFingerprints = new Map<string, string>();
        for (const t of opts.tools ?? []) {
          pi.registerTool(toPiToolDefinition(t, getSessionId));
          currentInjectedNames.add(t.name);
          registeredFingerprints.set(t.name, fingerprintTool(t));
        }
        applyToolsUpdate = (nextTools) => {
          const nextNames = new Set<string>();
          for (const t of nextTools) {
            nextNames.add(t.name);
            const fp = fingerprintTool(t);
            if (registeredFingerprints.get(t.name) !== fp) {
              pi.registerTool(toPiToolDefinition(t, getSessionId));
              registeredFingerprints.set(t.name, fp);
            }
          }
          for (const prevName of currentInjectedNames) {
            if (!nextNames.has(prevName)) {
              registeredFingerprints.delete(prevName);
            }
          }
          const activeNow = pi.getActiveTools();
          // Preserve relative ordering of already-active tools so unchanged tool
          // updates never reorder `tools` or invalidate the tools cache breakpoint.
          const preserved = activeNow.filter(
            (name) => !currentInjectedNames.has(name) || nextNames.has(name),
          );
          const preservedSet = new Set(preserved);
          const appended = [...nextNames].filter((name) => !preservedSet.has(name));
          const nextActive = [...preserved, ...appended];
          const sameOrder =
            nextActive.length === activeNow.length &&
            nextActive.every((name, idx) => activeNow[idx] === name);
          if (!sameOrder) {
            pi.setActiveTools(nextActive);
          }
          currentInjectedNames = nextNames;
        };
      };
      extensionFactories.push(miraToolsExtension);
    }

    const resourceLoader = new DefaultResourceLoader({
      cwd: opts.cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: true,
      disabledBuiltinExtensions: ["mcp"],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories,
    });
    // Serve prompt context live. Calling `reload()` after the session is bound would
    // re-run the extension factories against a runtime PI never initializes, which
    // breaks the tool and MCP update closures they capture.
    resourceLoader.getSkills = () => ({
      skills: activePiSkills ?? [],
      diagnostics: [],
    });
    resourceLoader.getAgentsFiles = () => ({
      agentsFiles: (activeContextFiles ?? []).map((f) => ({
        path: f.path,
        content: f.content,
      })),
    });
    resourceLoader.getSystemPrompt = () =>
      isExplicitToolless && activeTrimmedSystemPrompt
        ? activeTrimmedSystemPrompt
        : MIRA_BASE_SYSTEM_PREAMBLE;
    resourceLoader.getAppendSystemPrompt = () =>
      !isExplicitToolless && activeTrimmedSystemPrompt
        ? [activeTrimmedSystemPrompt]
        : [];
    await resourceLoader.reload();

    const toolModifiers = isExplicitToolless
      ? undefined
      : computePiToolModifiers(opts.tools, opts.metadata);
    const initialModel = opts.model ? resolveModel(opts.model) : undefined;
    const isSubagent = opts.metadata?.isSubagent === true;
    const resolveIdleWarming = (cfg?: SessionPromptCacheConfig): boolean =>
      opts.ephemeral
        ? false
        : (cfg?.idleWarming ?? (isSubagent ? false : (cfg?.warming ?? true)));
    let promptCacheConfig: SessionPromptCacheConfig = {
      retention: opts.promptCache?.retention === "long" ? "long" : "short",
      warming: opts.ephemeral
        ? false
        : (opts.promptCache?.warming ?? true),
      idleWarming: resolveIdleWarming(opts.promptCache),
      ...(opts.promptCache?.idleMaxMinutes !== undefined
        ? { idleMaxMinutes: opts.promptCache.idleMaxMinutes }
        : {}),
    };
    let latestObservedPromptTokens = 0;

    const findPricedModelForMessage = (params: {
      readonly provider?: string;
      readonly modelId?: string;
      readonly servedModelId?: string;
    }): PiModel<Api> | undefined => {
      const allModels = modelRuntime.getModels();
      const hasDollarRates = (candidate: PiModel<Api> | undefined): candidate is PiModel<Api> =>
        Boolean(
          candidate &&
            hasExplicitCacheDollarPricing(
              candidate as unknown as CacheWarmerModelLike,
            ),
        );

      const direct =
        params.provider && params.modelId
          ? modelRuntime.getModel(params.provider, params.modelId)
          : params.modelId
            ? allModels.find((m) => m.id === params.modelId)
            : undefined;
      if (hasDollarRates(direct)) {
        return direct;
      }

      const served = params.servedModelId?.trim();
      if (!served) {
        return undefined;
      }
      if (params.provider) {
        const sameProviderExact = modelRuntime.getModel(params.provider, served);
        if (hasDollarRates(sameProviderExact)) {
          return sameProviderExact;
        }
      }
      const slashIdx = served.indexOf("/");
      if (slashIdx > 0) {
        const subProvider = served.slice(0, slashIdx);
        const subId = served.slice(slashIdx + 1);
        const splitMatch = modelRuntime.getModel(subProvider, subId);
        if (hasDollarRates(splitMatch)) {
          return splitMatch;
        }
        if (params.provider) {
          const sameProviderTail = allModels.find(
            (m) =>
              m.provider === params.provider &&
              (m.id === subId || m.id.endsWith(`/${subId}`)),
          );
          if (hasDollarRates(sameProviderTail)) {
            return sameProviderTail;
          }
        }
      }
      return allModels.find(
        (m) =>
          (m.id === served ||
            `${m.provider}/${m.id}` === served ||
            (slashIdx > 0 && m.id === served.slice(slashIdx + 1))) &&
          hasDollarRates(m),
      );
    };

    const computePricedUsageCost = (
      pricedModel: CacheWarmerModelLike,
      tier: PromptCacheRetention,
      tokens: TokenUsage,
    ): number => {
      const rates = resolveCacheUnitRates(pricedModel, tier);
      return (
        (tokens.inputTokens * rates.inputPerMTok +
          tokens.outputTokens * rates.outputPerMTok +
          (tokens.cacheReadTokens ?? 0) * rates.cacheReadPerMTok +
          (tokens.cacheWriteTokens ?? 0) * rates.cacheWritePerMTok) /
        1_000_000
      );
    };

    const readBranchLastPromptTokens = (): number => {
      if (latestObservedPromptTokens > 0) {
        return latestObservedPromptTokens;
      }
      const branch = sessionManager.getBranch();
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i] as {
          type?: unknown;
          message?: {
            role?: unknown;
            usage?: {
              input?: number;
              cacheRead?: number;
              cacheWrite?: number;
            };
          };
        };
        if (
          entry?.type === "message" &&
          entry.message?.role === "assistant" &&
          entry.message.usage
        ) {
          const u = entry.message.usage;
          return (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
        }
      }
      return 0;
    };
    const rawSessionId = sessionManager.getSessionId();
    this.sessionCwds.set(rawSessionId, opts.cwd);
    if (
      !opts.ephemeral &&
      (opts.initialCacheFingerprint ||
        opts.onCacheFingerprint ||
        opts.onCacheInvalidation)
    ) {
      this.cacheTracker.registerSession(rawSessionId, {
        ...(opts.initialCacheFingerprint
          ? { initialFingerprint: opts.initialCacheFingerprint }
          : {}),
        ...(opts.onCacheFingerprint
          ? { onFingerprint: opts.onCacheFingerprint }
          : {}),
        ...(opts.onCacheInvalidation
          ? { onInvalidation: opts.onCacheInvalidation }
          : {}),
      });
    }
    const cacheWarmer = new PromptCacheWarmer({
      stream: (model, context, reqOptions) =>
        modelRuntime.streamSimple(
          model as Parameters<PiModelRuntime["streamSimple"]>[0],
          context as Parameters<PiModelRuntime["streamSimple"]>[1],
          reqOptions as Parameters<PiModelRuntime["streamSimple"]>[2],
        ) as unknown as CacheWarmerStreamLike,
      getPromptTokens: readBranchLastPromptTokens,
      getConfig: () => promptCacheConfig,
      onRefreshEnd: (rec) => {
        const u = rec.usage;
        const tokens = u
          ? ` input=${u.input} output=${u.output} cacheRead=${u.cacheRead} cacheWrite=${u.cacheWrite}`
          : "";
        const logLine = `[runtime-pi] ${new Date().toISOString()} cache-warmer session=${sessionManager.getSessionId()} ${rec.phase}/${rec.method} ${rec.provider}/${rec.model} outcome=${rec.outcome}${tokens}${rec.stopReason ? ` stop="${rec.stopReason}"` : ""}`;
        if (rec.outcome === "hit") {
          this.options.logger?.debug?.(logLine);
        } else {
          this.options.logger?.info?.(logLine);
        }
        if (u && opts.onBackgroundUsage) {
          const tokenUsage: TokenUsage = {
            inputTokens: Math.max(0, u.input ?? 0),
            outputTokens: Math.max(0, u.output ?? 0),
            ...(typeof u.cacheRead === "number"
              ? { cacheReadTokens: Math.max(0, u.cacheRead) }
              : {}),
            ...(typeof u.cacheWrite === "number"
              ? { cacheWriteTokens: Math.max(0, u.cacheWrite) }
              : {}),
          };
          let bgCost = rec.cost;
          if (bgCost === undefined) {
            const priced = findPricedModelForMessage({
              provider: rec.provider,
              modelId: rec.model,
              servedModelId: rec.responseModel,
            });
            if (priced) {
              bgCost = computePricedUsageCost(
                priced as unknown as CacheWarmerModelLike,
                rec.tier,
                tokenUsage,
              );
            }
          }
          try {
            opts.onBackgroundUsage({
              tokens: tokenUsage,
              ...(bgCost !== undefined ? { cost: bgCost } : {}),
            });
          } catch {
            // Never let metrics callback disrupt background warming.
          }
        }
      },
    });

    let piSessionRef: AgentSession | undefined;
    const boundProxyMethods = new Map<PropertyKey, unknown>();
    const sessionModelRuntime = new Proxy(modelRuntime, {
      get(target, prop) {
        if (prop === "streamSimple") {
          return (
            model: Parameters<PiModelRuntime["streamSimple"]>[0],
            context: Parameters<PiModelRuntime["streamSimple"]>[1],
            reqOptions?: Parameters<PiModelRuntime["streamSimple"]>[2],
          ) => {
            const resolvedRetention = resolveEffectiveCacheRetention(
              model,
              promptCacheConfig.retention,
            );
            const effectiveOptions =
              reqOptions?.cacheRetention !== undefined
                ? reqOptions
                : ({
                    ...reqOptions,
                    cacheRetention: resolvedRetention,
                  } as Parameters<PiModelRuntime["streamSimple"]>[2]);
            if (reqOptions?.sessionId === sessionManager.getSessionId()) {
              const snapshotMessages =
                piSessionRef?.agent?.state?.messages?.slice() ?? [];
              const appliedRetention = effectiveOptions?.cacheRetention;
              cacheWarmer.start(
                {
                  model: model as unknown as CacheWarmerModelLike,
                  context,
                  options: (effectiveOptions ??
                    {}) as unknown as CacheWarmerRequestOptionsLike,
                },
                () => {
                  const curModel = piSessionRef?.agent?.state?.model as
                    | { provider?: string; id?: string; api?: string; baseUrl?: string }
                    | undefined;
                  const curMessages =
                    piSessionRef?.agent?.state?.messages ?? [];
                  const expectedRetention = curModel
                    ? resolveEffectiveCacheRetention(
                        curModel,
                        promptCacheConfig.retention,
                      )
                    : promptCacheConfig.retention;
                  return (
                    curModel?.provider === model.provider &&
                    curModel?.id === model.id &&
                    expectedRetention === appliedRetention &&
                    snapshotMessages.length <= curMessages.length &&
                    snapshotMessages.every(
                      (msg, idx) => curMessages[idx] === msg,
                    )
                  );
                },
              );
            }
            return target.streamSimple(model, context, effectiveOptions);
          };
        }
        if (boundProxyMethods.has(prop)) {
          return boundProxyMethods.get(prop);
        }
        const val = Reflect.get(target, prop, target);
        if (typeof val === "function") {
          const bound = val.bind(target);
          boundProxyMethods.set(prop, bound);
          return bound;
        }
        return val;
      },
    });

    const result = await createAgentSession({
      cwd: opts.cwd,
      agentDir: this.agentDir,
      modelRuntime: sessionModelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      ...(isExplicitToolless ? { noTools: "all" as const } : {}),
      // PI enables only read/bash/edit/write by default; disable any PI built-in
      // overridden by Core tools or blocked by subagent permissions.
      ...(toolModifiers ? { tools: toolModifiers } : {}),
      ...(initialModel ? { model: initialModel } : {}),
      ...(opts.thinkingLevel
        ? { thinkingLevel: toPiThinkingLevel(opts.thinkingLevel) }
        : {}),
    });

    const piSession: AgentSession = result.session;
    piSessionRef = piSession;
    const resolveMessageContextWindow = (
      msg: Record<string, unknown>,
    ): number | undefined => {
      const msgProvider =
        typeof msg.provider === "string" ? msg.provider : undefined;
      const msgModelId = typeof msg.model === "string" ? msg.model : undefined;
      const registered =
        msgProvider && msgModelId
          ? modelRuntime.getModel(msgProvider, msgModelId)
          : undefined;
      const curStateModel = piSession.agent?.state?.model as
        | { contextWindow?: number }
        | undefined;
      const win = registered?.contextWindow ?? curStateModel?.contextWindow;
      return typeof win === "number" && Number.isFinite(win) && win > 0
        ? win
        : undefined;
    };

    // Incremental O(1) prompt token estimator backed by per-message WeakMap cache
    // so long multi-turn sessions avoid O(T^2) re-tokenization on every message_end.
    const msgTokenCache = new WeakMap<object, number>();
    let estLastLen = 0;
    let estLastFirst: unknown = undefined;
    let estLastTail: unknown = undefined;
    let estRunningTotal = 0;

    const estimateSingleMessageTokens = (m: unknown): number => {
      if (m && typeof m === "object") {
        const cached = msgTokenCache.get(m);
        if (cached !== undefined) return cached;
        const computed = estimateTokens(m as Parameters<typeof estimateTokens>[0]);
        msgTokenCache.set(m, computed);
        return computed;
      }
      return estimateTokens(m as Parameters<typeof estimateTokens>[0]);
    };

    const estimateLivePromptTokens = (): number => {
      const messages = piSession.agent?.state?.messages;
      if (!messages || messages.length === 0) {
        estLastLen = 0;
        estLastFirst = undefined;
        estLastTail = undefined;
        estRunningTotal = 0;
        return 0;
      }
      if (
        estLastLen > 0 &&
        messages.length >= estLastLen &&
        messages[0] === estLastFirst &&
        messages[estLastLen - 1] === estLastTail
      ) {
        for (let i = estLastLen; i < messages.length; i += 1) {
          estRunningTotal += estimateSingleMessageTokens(messages[i]);
        }
        estLastLen = messages.length;
        estLastTail = messages[messages.length - 1];
        return estRunningTotal;
      }
      let total = 0;
      for (const m of messages) {
        total += estimateSingleMessageTokens(m);
      }
      estLastLen = messages.length;
      estLastFirst = messages[0];
      estLastTail = messages[messages.length - 1];
      estRunningTotal = total;
      return total;
    };
    const resolveUsageBounds = (
      msg: Record<string, unknown>,
    ): AssistantUsageBounds | undefined => {
      const contextWindow = resolveMessageContextWindow(msg);
      if (!contextWindow) return undefined;
      return {
        contextWindow,
        ...(latestObservedPromptTokens > 0
          ? { baselinePromptTokens: latestObservedPromptTokens }
          : {}),
        estimatePromptTokens: estimateLivePromptTokens,
      };
    };

    const mapperOptions: EventMapperOptions = {
      resolveContextBounds: resolveUsageBounds,
      supportsThinking: (message) =>
        typeof message.provider === "string" && typeof message.model === "string"
          ? modelRuntime.getModel(message.provider, message.model)?.reasoning
          : undefined,
      resolveUsageCost: ({ message, tokens, reportedCost, cacheWrite1h }) => {
        const provider =
          typeof message.provider === "string" ? message.provider : undefined;
        const modelId =
          typeof message.model === "string" ? message.model : undefined;
        const servedModelId =
          typeof message.servedModel === "string" && message.servedModel.trim()
            ? message.servedModel.trim()
            : typeof message.responseModel === "string" &&
                message.responseModel.trim()
              ? message.responseModel.trim()
              : undefined;
        const priced = findPricedModelForMessage({
          provider,
          modelId,
          servedModelId,
        });
        if (!priced) {
          return reportedCost;
        }
        const effectiveTier = resolveEffectiveCacheRetention(
          priced,
          promptCacheConfig.retention,
        );
        const needsServedBackfill =
          reportedCost === undefined || reportedCost <= 0;
        const needs1hWriteAdjustment =
          effectiveTier === "long" &&
          priced.api === "anthropic-messages" &&
          (tokens.cacheWriteTokens ?? 0) > 0 &&
          !(typeof cacheWrite1h === "number" && cacheWrite1h > 0);
        if (!needsServedBackfill && !needs1hWriteAdjustment) {
          return reportedCost;
        }
        const computed = computePricedUsageCost(
          priced as unknown as CacheWarmerModelLike,
          effectiveTier,
          tokens,
        );
        return reportedCost !== undefined
          ? Math.max(reportedCost, computed)
          : computed;
      },
    };

    const unsubWarmerEvents = piSession.subscribe((rawEvent) => {
      if (!rawEvent || typeof rawEvent !== "object") return;
      const ev = rawEvent as {
        type?: unknown;
        message?: CacheWarmerAssistantMessageLike &
          Record<string, unknown> & { role?: unknown };
      };
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        const u = ev.message.usage;
        if (u && typeof u === "object") {
          const bounds = resolveUsageBounds(ev.message);
          if (bounds) {
            sanitizeInflatedAssistantUsage(
              u as unknown as Record<string, unknown>,
              bounds,
              this.options.logger,
            );
          }
          const total =
            (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          if (total > 0) {
            latestObservedPromptTokens = total;
          }
        }
        cacheWarmer.onResponse(ev.message);
      } else if (ev.type === "compaction_end") {
        const compEv = ev as { aborted?: unknown; errorMessage?: unknown };
        if (!compEv.aborted && !compEv.errorMessage) {
          this.cacheTracker.markExpectedReset(rawSessionId, "compaction");
        }
      } else if (ev.type === "agent_settled") {
        cacheWarmer.onAgentSettled();
      }
    });
    try {
      await piSession.bindExtensions({ mode: "rpc" });
    } catch (err) {
      try {
        unsubWarmerEvents();
      } catch {
        // ignore unsubscribe errors during cleanup
      }
      try {
        piSession.dispose();
      } catch {
        // ignore dispose errors during cleanup
      }
      throw err;
    }
    // PI replays the transcript's tool loadout on resume and applies `toolModifiers` to it.
    // The `-read`/`-bash`/… entries meant for PI built-ins also strip the Core-injected
    // tools sharing those names. Re-activate every Core tool; MCP/extension tools stay.
    if (!isExplicitToolless && opts.tools && opts.tools.length > 0) {
      const active = piSession.getActiveToolNames();
      if (opts.tools.some((t) => !active.includes(t.name))) {
        piSession.setActiveToolsByName([
          ...new Set([...active, ...opts.tools.map((t) => t.name)]),
        ]);
      }
    }
    const syncToolInventory = (
      currentTools: readonly RuntimeSessionTool[] | undefined,
    ) => {
      const agentTools = (
        piSession.agent?.state as
          | { tools?: ReadonlyArray<{ name?: unknown }> }
          | undefined
      )?.tools;
      const builtinResolution = resolveEnabledPiBuiltinTools(
        currentTools,
        opts.metadata,
        isExplicitToolless,
      );
      if (Array.isArray(agentTools) && agentTools.length > 0) {
        const names = new Set<string>();
        for (const tool of agentTools) {
          if (typeof tool?.name === "string" && tool.name.trim().length > 0) {
            names.add(tool.name);
          }
        }
        toolInventory.available = [...names].sort();
        toolInventory.unavailable = builtinResolution.disabled.filter(
          (name) => !names.has(name),
        );
      } else {
        const names = new Set<string>(builtinResolution.enabled);
        for (const t of currentTools ?? []) {
          names.add(t.name);
        }
        toolInventory.available = isExplicitToolless ? [] : [...names].sort();
        toolInventory.unavailable = builtinResolution.disabled;
      }
    };
    syncToolInventory(opts.tools);

    const injectedTools = new Map<string, RuntimeSessionTool>();
    for (const t of opts.tools ?? []) {
      injectedTools.set(t.name.trim().toLowerCase(), t);
    }

    const applyPromptContextUpdate = async (
      patch: RuntimePromptContextUpdate,
    ): Promise<void> => {
      if (patch.skills !== undefined) {
        activePiSkills = toPiSkills(patch.skills);
      }
      if (patch.contextFiles !== undefined) {
        activeContextFiles = patch.contextFiles.map((f) => ({
          path: f.path,
          content: f.content,
        }));
      }
      if (patch.systemPrompt !== undefined) {
        activeTrimmedSystemPrompt = patch.systemPrompt.trim();
      }
      const internalPi = piSession as unknown as {
        _rebuildSystemPrompt?: (toolNames: string[]) => void;
        _refreshFinalizedContext?: () => void;
      };
      // If the leaf entry is a fresh compaction entry that captured the pre-compaction
      // systemMessage, clear that stale snapshot so the next prompt emits a clean,
      // up-to-date leading system message with the refreshed contextFiles & skills.
      const leaf = sessionManager.getLeafEntry?.() as
        | { type?: unknown; systemMessage?: unknown }
        | undefined;
      if (leaf && leaf.type === "compaction" && "systemMessage" in leaf) {
        delete leaf.systemMessage;
        internalPi._refreshFinalizedContext?.();
      }
      internalPi._rebuildSystemPrompt?.(piSession.getActiveToolNames());
    };

    const wrapped = new PiRuntimeSession(
      piSession,
      opts.cwd,
      initialMode,
      resolveModel,
      this.options.logger,
      (id) => {
        unsubWarmerEvents();
        cacheWarmer.cancel();
        this.sessionCwds.delete(id);
        this.cacheTracker.unregisterSession(id);
        this.activeSessions.delete(id);
      },
      opts.allowedWriteRoots,
      skillNames,
      injectedTools,
      opts.evaluateToolPermission,
      applyToolsUpdate
        ? (nextTools) => {
            applyToolsUpdate!(nextTools);
            syncToolInventory(nextTools);
          }
        : undefined,
      applyMcpServersUpdate,
      (nextCacheCfg) => {
        promptCacheConfig = {
          retention: nextCacheCfg.retention === "long" ? "long" : "short",
          warming: opts.ephemeral ? false : Boolean(nextCacheCfg.warming),
          idleWarming: resolveIdleWarming(nextCacheCfg),
          ...(nextCacheCfg.idleMaxMinutes !== undefined
            ? { idleMaxMinutes: nextCacheCfg.idleMaxMinutes }
            : {}),
        };
        cacheWarmer.onConfigChanged();
      },
      () => cacheWarmer.holdUntil,
      mapperOptions,
      onModelChanged,
      opts.model?.id,
      () => cacheWarmer.onAgentSettled(),
      applyPromptContextUpdate,
      (reason) => {
        this.cacheTracker.markExpectedReset(rawSessionId, reason);
      },
      reconnectMcpServer,
    );
    wrappedRef = wrapped;
    this.activeSessions.set(wrapped.ref.sessionId, wrapped);
    return wrapped;
  }

  async resumeSession(
    ref: SessionRef,
    opts?: Partial<SessionOptions>,
  ): Promise<RuntimeSession> {
    if (ref.runtimeId !== this.id) {
      throw new Error(
        `Cannot resume session from runtime "${ref.runtimeId}" with PI runtime`,
      );
    }
    const requestedCwd = opts?.cwd ?? ref.cwd;
    const existing = this.activeSessions.get(ref.sessionId);
    if (existing) {
      const sameCwd =
        !requestedCwd ||
        (() => {
          const ra = path.resolve(existing.getCwd());
          const rb = path.resolve(requestedCwd);
          if (ra === rb) return true;
          try {
            return fs.realpathSync(ra) === fs.realpathSync(rb);
          } catch {
            return false;
          }
        })();
      if (sameCwd) {
        return existing;
      }
      // Never return an active session bound to a different working directory
      // (e.g. if a previous dispose failed during a directory move).
      this.activeSessions.delete(ref.sessionId);
      await existing.dispose().catch(() => undefined);
    }
    if (this.options.sessionFactory) {
      throw new Error(`Session "${ref.sessionId}" is not active`);
    }

    const sessionsDir = path.join(this.agentDir, "sessions");
    if (!fs.existsSync(sessionsDir)) {
      throw new Error(
        `Session "${ref.sessionId}" is not active and no session directory exists on disk`,
      );
    }

    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const targetCwd = requestedCwd ?? process.cwd();
    const cachedFile = this.sessionFileById.get(ref.sessionId);
    let sessionFile =
      cachedFile && fs.existsSync(cachedFile)
        ? cachedFile
        : SessionManager.findById(targetCwd, ref.sessionId, sessionsDir);
    if (!sessionFile) {
      sessionFile = await findSessionFileByHeaderId(sessionsDir, ref.sessionId);
    }
    if (!sessionFile || !fs.existsSync(sessionFile)) {
      this.sessionFileById.delete(ref.sessionId);
      throw new Error(
        `Session "${ref.sessionId}" could not be found on disk for resume`,
      );
    }
    this.rememberSessionFile(ref.sessionId, sessionFile);

    try {
      const repaired = sanitizeTruncatedSessionFile(sessionFile);
      if (repaired) {
        this.options.logger?.debug?.(
          `[runtime-pi] Repaired truncated trailing entry in session file "${sessionFile}"`,
        );
      }
    } catch (err) {
      this.options.logger?.debug?.(
        `[runtime-pi] Failed to inspect session file "${sessionFile}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const sessionManager = SessionManager.open(sessionFile, sessionsDir, targetCwd);
    const mergedOpts: SessionOptions = {
      ...opts,
      cwd: targetCwd,
    };
    const initialMode: PermissionMode = mergedOpts.permissionMode ?? "default";
    const skillNames = new Set((mergedOpts.skills ?? []).map((s) => s.name));

    return this.initPiAgentSession(
      sessionManager,
      mergedOpts,
      initialMode,
      skillNames,
    );
  }

  async listModels(options?: RuntimeModelQueryOptions): Promise<readonly ModelInfo[]> {
    if (this.options.listModelsFactory) {
      return this.options.listModelsFactory();
    }
    const miraRegisteredIds = new Set(
      [...this.registeredProviders]
        .filter((e) => !e.disposed)
        .map((e) => e.provider.id),
    );
    const modelRuntime = await this.ensureModelRuntime();
    if (options?.refresh) {
      await modelRuntime.refresh({ allowNetwork: false }).catch(() => undefined);
    }
    const models = await modelRuntime.getAvailable();
    return models.map((m) =>
      fromPiModel(m, Boolean(m.provider && miraRegisteredIds.has(m.provider))),
    );
  }

  async listBuiltinProviders(
    options?: RuntimeModelQueryOptions,
  ): Promise<readonly RuntimeBuiltinProviderInfo[]> {
    const miraRegisteredIds = new Set(
      [...this.registeredProviders]
        .filter((e) => !e.disposed)
        .map((e) => e.provider.id),
    );
    const modelRuntime = await this.ensureModelRuntime();
    const models = await this.listModels(options);
    const byProvider = new Map<string, ModelInfo[]>();
    for (const model of models) {
      const providerId = model.provider;
      if (!providerId || miraRegisteredIds.has(providerId)) {
        continue;
      }
      let list = byProvider.get(providerId);
      if (!list) {
        list = [];
        byProvider.set(providerId, list);
      }
      list.push(model);
    }
    const result: RuntimeBuiltinProviderInfo[] = [];
    for (const [id, providerModels] of byProvider) {
      const providerDef = modelRuntime.getProvider(id);
      const firstApi =
        providerModels.find((m) => m.api)?.api ??
        providerDef?.getModels?.()[0]?.api ??
        "openai-completions";
      const hasCredentials = modelRuntime.hasConfiguredAuth(id);
      result.push({
        id,
        label: providerDef?.name || id,
        api: firstApi,
        baseUrl: providerDef?.baseUrl ?? "",
        models: providerModels,
        hasCredentials,
        accountSignIn: hasAccountSignIn(providerDef),
        requiresApiKey: Boolean(providerDef?.auth?.apiKey),
      });
    }
    // Expose all unconfigured builtin providers (both API-key and account sign-in)
    // so Core's `model.provider.catalog` can list every addable runtime provider.
    for (const providerDef of modelRuntime.getProviders()) {
      if (byProvider.has(providerDef.id) || miraRegisteredIds.has(providerDef.id)) {
        continue;
      }
      result.push({
        id: providerDef.id,
        label: providerDef.name || providerDef.id,
        api: providerDef.getModels?.()[0]?.api ?? "openai-completions",
        baseUrl: providerDef.baseUrl ?? "",
        models: [],
        hasCredentials: modelRuntime.hasConfiguredAuth(providerDef.id),
        accountSignIn: hasAccountSignIn(providerDef),
        requiresApiKey: Boolean(providerDef.auth?.apiKey),
      });
    }
    return result.sort((a, b) => a.id.localeCompare(b.id));
  }

  hasModelProviderAuth(providerId: string): boolean {
    return this.modelRuntime?.hasConfiguredAuth(providerId) ?? false;
  }

  async setModelProviderApiKey(providerId: string, apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("API key must not be empty");
    }
    const modelRuntime = await this.ensureModelRuntime();
    const providerDef = modelRuntime.getProvider(providerId);
    if (!providerDef) {
      throw new Error(`Unknown model provider "${providerId}"`);
    }
    if (!providerDef.auth?.apiKey) {
      throw new Error(`Model provider "${providerId}" does not accept an API key`);
    }
    let prompted = false;
    const interaction: AuthInteraction = {
      signal: AbortSignal.timeout(15_000),
      notify: () => {},
      prompt: async (prompt: AuthPrompt) => {
        if (prompted || prompt.type === "select") {
          throw new Error(
            `Model provider "${providerId}" requires interactive multi-field configuration`,
          );
        }
        prompted = true;
        return trimmed;
      },
    };
    await modelRuntime.login(providerId, "api_key", interaction);
    await modelRuntime
      .refresh({ providers: [providerId], allowNetwork: false })
      .catch(() => undefined);
  }

  async loginModelProvider(
    providerId: string,
    options?: RuntimeModelProviderLoginOptions,
  ): Promise<RuntimeModelProviderLoginResult> {
    const modelRuntime = await this.ensureModelRuntime();
    const providerDef = modelRuntime.getProvider(providerId);
    if (!providerDef) {
      throw new Error(`Unknown model provider "${providerId}"`);
    }
    if (!hasAccountSignIn(providerDef)) {
      throw new Error(`Model provider "${providerId}" does not support account sign-in`);
    }

    const countModels = async (): Promise<number> => {
      const models = await modelRuntime.getAvailable();
      return models.filter((m) => m.provider === providerId).length;
    };

    if (modelRuntime.hasConfiguredAuth(providerId)) {
      return {
        providerId,
        alreadySignedIn: true,
        modelCount: await countModels(),
      };
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_MODEL_LOGIN_TIMEOUT_MS;
    const signal = options?.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    const interaction: AuthInteraction = {
      signal,
      notify: (event) => {
        if (event.type === "auth_url") {
          options?.onAuthorizationUrl?.(event.url);
          return;
        }
        if (event.type === "device_code") {
          if (event.verificationUri) {
            options?.onAuthorizationUrl?.(event.verificationUri);
          }
          options?.onProgress?.(
            `Open ${event.verificationUri} and enter the code ${event.userCode}`,
          );
          return;
        }
        options?.onProgress?.(event.message);
      },
      prompt: (prompt: AuthPrompt) => waitForManualCode(prompt, signal),
    };

    try {
      await modelRuntime.login(providerId, "oauth", interaction);
    } catch (err) {
      if (signal.aborted) {
        throw new Error("Sign-in timed out or was cancelled");
      }
      throw err;
    }
    await modelRuntime
      .refresh({ providers: [providerId], allowNetwork: false })
      .catch(() => undefined);

    return {
      providerId,
      alreadySignedIn: false,
      modelCount: await countModels(),
    };
  }

  async logoutModelProvider(
    providerId: string,
  ): Promise<{ readonly removed: boolean }> {
    const modelRuntime = await this.ensureModelRuntime();
    const providerDef = modelRuntime.getProvider(providerId);
    if (!providerDef) {
      throw new Error(`Unknown model provider "${providerId}"`);
    }
    if (!hasAccountSignIn(providerDef)) {
      throw new Error(
        `Model provider "${providerId}" does not support account sign-in`,
      );
    }
    if (!modelRuntime.hasConfiguredAuth(providerId)) {
      return { removed: false };
    }
    await modelRuntime.logout(providerId);
    return { removed: true };
  }

  async listBuiltinSkills(cwd: string): Promise<readonly RuntimeSkillSpec[]> {
    const { getAgentDir, loadSkillsFromDir } = await import(
      "@earendil-works/pi-coding-agent"
    );

    const globalDirs = this.options.builtinSkillDirs ?? [
      path.join(getAgentDir(), "skills"),
    ];
    const candidateDirs: Array<{ dir: string; source: string }> = [
      ...globalDirs.map((dir) => ({ dir, source: "pi-user" })),
    ];
    if (cwd && cwd.trim().length > 0) {
      const resolvedCwd = path.resolve(cwd);
      candidateDirs.push({
        dir: path.join(resolvedCwd, ".pi", "skills"),
        source: "pi-project",
      });
    }

    const byName = new Map<string, RuntimeSkillSpec>();
    const now = Date.now();
    for (const { dir, source } of candidateDirs) {
      let dirStat: fs.Stats;
      try {
        dirStat = fs.statSync(dir);
        if (!dirStat.isDirectory()) continue;
      } catch {
        continue;
      }
      const cacheKey = `${source}::${dir}`;
      const cached = this.builtinSkillsCache.get(cacheKey);
      if (cached && cached.mtimeMs === dirStat.mtimeMs && now - cached.at < 5_000) {
        for (const s of cached.skills) {
          byName.set(s.name, s);
        }
        continue;
      }
      try {
        const loaded = loadSkillsFromDir({ dir, source });
        const dirSkills: RuntimeSkillSpec[] = [];
        for (const s of loaded.skills) {
          const mapped: RuntimeSkillSpec = {
            name: s.name,
            description: s.description,
            filePath: s.filePath,
            baseDir: s.baseDir,
            source: "runtime",
            ...(s.disableModelInvocation ? { hide: true } : {}),
          };
          dirSkills.push(mapped);
          byName.set(s.name, mapped);
        }
        if (this.builtinSkillsCache.size >= 128 && !this.builtinSkillsCache.has(cacheKey)) {
          const oldest = this.builtinSkillsCache.keys().next().value;
          if (oldest !== undefined) this.builtinSkillsCache.delete(oldest);
        }
        this.builtinSkillsCache.set(cacheKey, {
          at: now,
          mtimeMs: dirStat.mtimeMs,
          skills: dirSkills,
        });
      } catch (err) {
        this.options.logger?.debug?.(
          `[runtime-pi] Failed to load skills from "${dir}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private readonly builtinMcpCache = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number; readonly specs: readonly RuntimeMcpServerSpec[] }
  >();

  listBuiltinMcpServers(_cwd: string): readonly RuntimeMcpServerSpec[] {
    const paths = this.options.builtinMcpConfigPaths ?? [
      path.join(os.homedir(), ".pi", "agent", "mcp.json"),
    ];
    const byName = new Map<string, RuntimeMcpServerSpec>();
    for (const filePath of paths) {
      if (!filePath) continue;
      let st: fs.Stats;
      try {
        st = fs.statSync(filePath);
        if (!st.isFile()) continue;
      } catch {
        this.builtinMcpCache.delete(filePath);
        continue;
      }
      const cached = this.builtinMcpCache.get(filePath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        for (const spec of cached.specs) {
          byName.set(spec.name, spec);
        }
        continue;
      }
      const fileSpecs: RuntimeMcpServerSpec[] = [];
      try {
        const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          this.builtinMcpCache.set(filePath, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            specs: fileSpecs,
          });
          continue;
        }
        const servers = (parsed as Record<string, unknown>).mcpServers;
        if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
          this.builtinMcpCache.set(filePath, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            specs: fileSpecs,
          });
          continue;
        }
        for (const [name, val] of Object.entries(
          servers as Record<string, unknown>,
        )) {
          if (!val || typeof val !== "object" || Array.isArray(val)) continue;
          const obj = val as Record<string, unknown>;
          if (obj.enabled === false) continue;
          if (typeof obj.url === "string" && obj.url.trim().length > 0) {
            const headers: Record<string, string> = {};
            if (
              obj.headers &&
              typeof obj.headers === "object" &&
              !Array.isArray(obj.headers)
            ) {
              for (const [hk, hv] of Object.entries(
                obj.headers as Record<string, unknown>,
              )) {
                if (typeof hv === "string") headers[hk] = hv;
              }
            }
            const spec: RuntimeMcpServerSpec = {
              name,
              transport: "http",
              url: obj.url.trim(),
              ...(Object.keys(headers).length > 0 ? { headers } : {}),
            };
            fileSpecs.push(spec);
            byName.set(name, spec);
          } else if (
            typeof obj.command === "string" &&
            obj.command.trim().length > 0
          ) {
            const args = Array.isArray(obj.args)
              ? obj.args.filter((a): a is string => typeof a === "string")
              : undefined;
            const env: Record<string, string> = {};
            if (
              obj.env &&
              typeof obj.env === "object" &&
              !Array.isArray(obj.env)
            ) {
              for (const [ek, ev] of Object.entries(
                obj.env as Record<string, unknown>,
              )) {
                if (typeof ev === "string") env[ek] = ev;
              }
            }
            const spec: RuntimeMcpServerSpec = {
              name,
              transport: "stdio",
              command: obj.command.trim(),
              ...(args && args.length > 0 ? { args } : {}),
              ...(Object.keys(env).length > 0 ? { env } : {}),
              ...(typeof obj.cwd === "string" && obj.cwd.trim()
                ? { cwd: obj.cwd.trim() }
                : {}),
            };
            fileSpecs.push(spec);
            byName.set(name, spec);
          }
        }
        this.builtinMcpCache.set(filePath, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          specs: fileSpecs,
        });
      } catch {
        // Ignore invalid builtin mcp.json file.
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  hasMcpAuth(spec: RuntimeMcpServerSpec): boolean {
    return hasStoredPiMcpAuth(this.mcpCredentials, spec);
  }

  async probeMcpServer(
    spec: RuntimeMcpServerSpec,
    options?: { readonly cwd?: string; readonly signal?: AbortSignal },
  ): Promise<RuntimeMcpProbeResult> {
    return probePiMcpServer(this.mcpCredentials, spec, options);
  }

  async loginMcpServer(
    spec: RuntimeMcpServerSpec,
    options?: RuntimeMcpLoginOptions,
  ): Promise<RuntimeMcpLoginResult> {
    return loginPiMcpServer(this.mcpCredentials, spec, options);
  }

  async logoutMcpServer(
    spec: RuntimeMcpServerSpec,
  ): Promise<{ readonly removed: boolean }> {
    if (!spec.url) {
      return { removed: false };
    }
    return { removed: this.mcpCredentials.remove(spec.name, spec.url) };
  }
}

export function toPiMcpEntry(spec: RuntimeMcpServerSpec): PiMcpServerEntry | null {
  const isHttp =
    spec.transport === "http" ||
    (!spec.transport && typeof spec.url === "string" && spec.url.length > 0);

  const toolExposure =
    spec.disabledTools && spec.disabledTools.length > 0
      ? Object.fromEntries(
          spec.disabledTools
            .map((t) => t.trim())
            .filter(Boolean)
            .map((toolName) => [toolName, "hidden" as const]),
        )
      : undefined;

  let config: PiMcpServerConfig;
  if (isHttp) {
    if (!spec.url) {
      return null;
    }
    const hasStaticAuthHeader = Object.keys(spec.headers ?? {}).some(
      (h) => h.toLowerCase() === "authorization",
    );
    config = {
      url: spec.url,
      enabled: true,
      exposure: "direct",
      ...(toolExposure && Object.keys(toolExposure).length > 0
        ? { toolExposure }
        : {}),
      ...(spec.headers ? { headers: { ...spec.headers } } : {}),
      ...(!hasStaticAuthHeader
        ? {
             oauth: {
               clientName: MIRA_MCP_OAUTH_CLIENT_NAME,
               clientRegistration: "dcr",
             },
          }
        : {}),
    };
  } else {
    if (!spec.command) {
      return null;
    }
    config = {
      command: spec.command,
      enabled: true,
      exposure: "direct",
      ...(toolExposure && Object.keys(toolExposure).length > 0
        ? { toolExposure }
        : {}),
      ...(spec.args ? { args: [...spec.args] } : {}),
      ...(spec.env ? { env: { ...spec.env } } : {}),
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
    };
  }

  return {
    name: spec.name,
    config,
    source: `mira:${spec.name}`,
    scope: "extension",
  };
}

/**
 * Extracts a concise single-line summary for PI's `<tools>` system-prompt index
 * instead of duplicating the full multi-paragraph tool `description` (which the
 * model already receives in the structured JSON `tools` schema).
 */
export function summarizeToolPromptSnippet(description: string): string {
  const firstLine =
    description
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (!firstLine) return "";
  const sentenceMatch = /^(.+?[。！？.!?])(?:\s|$)/.exec(firstLine);
  const concise = sentenceMatch ? sentenceMatch[1]!.trim() : firstLine;
  return concise.length > 180 ? `${concise.slice(0, 177).trimEnd()}...` : concise;
}

export function toPiToolDefinition(
  tool: RuntimeSessionTool,
  getSessionId?: () => string | undefined,
): PiToolDefinition {
  return {
    name: tool.name,
    label: tool.label ?? tool.name,
    description: tool.description,
    promptSnippet: summarizeToolPromptSnippet(tool.description),
    parameters: tool.inputSchema as unknown as PiToolDefinition["parameters"],
    exposure: "direct",
    ...(tool.readOnlyHint !== undefined
      ? { annotations: { readOnlyHint: tool.readOnlyHint } }
      : {}),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const sessionId = getSessionId?.();
      const res = await tool.execute(
        {
          id: toolCallId,
          arguments:
            params && typeof params === "object" && !Array.isArray(params)
              ? (params as Record<string, unknown>)
              : {},
        },
        {
          cwd: ctx.cwd,
          ...(sessionId ? { sessionId } : {}),
          ...(signal ? { signal } : {}),
          report: (progress: ToolProgress) => {
            onUpdate?.({
              content:
                progress.kind === "stream"
                  ? [{ type: "text" as const, text: progress.chunk }]
                  : [],
              details: { __miraProgress: progress },
            });
          },
        },
      );
      const contentBlocks = res.content.map((block) => {
        if (block.type === "text") {
          return { type: "text" as const, text: block.text };
        }
        if (block.type === "json") {
          return {
            type: "text" as const,
            text: JSON.stringify(block.data, null, 2),
          };
        }
        if (block.type === "image") {
          const mimeType = block.mimeType.trim().toLowerCase();
          if (RASTER_VISION_MIME_TYPES.has(mimeType)) {
            return {
              type: "image" as const,
              data: block.data,
              mimeType,
            };
          }
          return {
            type: "text" as const,
            text: `[Image (${mimeType}) omitted: unsupported format for vision]`,
          };
        }
        return {
          type: "text" as const,
          text: block.text ? `${block.uri}\n${block.text}` : block.uri,
        };
      });
      if (res.isError) {
        const errMsg =
          contentBlocks
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n") || `Tool "${tool.name}" failed`;
        throw new Error(errMsg);
      }
      return {
        content:
          contentBlocks.length > 0
            ? contentBlocks
            : [{ type: "text" as const, text: "" }],
        details: res.details,
      };
    },
  };
}

export function createPiRuntime(options?: PiRuntimeOptions): PiRuntime {
  return new PiRuntime(options);
}
