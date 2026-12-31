export type RuntimeRewindMode = "none" | "in-place" | "fork";

export interface RuntimeRewindResult {
  /** When `capabilities.rewind === "fork"`, the newly forked runtime session reference. */
  readonly forkedRef?: SessionRef;
}

/**
 * Where a runtime session's conversation stands, captured before a rewind so it can be returned to
 * (rewind undo). In-place runtimes keep the abandoned path in their own history tree.
 */
export interface RuntimeRewindPosition {
  readonly leafId: string;
}

export interface RuntimeCapabilities {
  readonly subagents: boolean;
  readonly sessionResume: boolean;
  readonly thinkingStream: boolean;
  readonly approvalCallback: boolean;
  /** Whether the reason given with a deny decision reaches the model. */
  readonly approvalDenyReason?: boolean;
  readonly mcp: boolean;
  readonly modelSwitching: boolean;
  readonly modelProviders: boolean;
  readonly costTracking: boolean;
  readonly rewind: RuntimeRewindMode;
  readonly steer: boolean;
  readonly listModels: boolean;
  readonly modelSwitchInTurn: boolean;
  /**
   * Whether the runtime can add a message to an already running turn without
   * aborting the turn or its current action, reading it next.
   * Distinct from `steer`, which existing callers treat as interrupting the
   * active turn or falling back to a follow-up.
   */
  readonly addToTurn?: boolean;
  /**
   * Whether `addToTurn` delivers `UserInput.attachments`. When omitted or
   * `false`, callers must reject attachments instead of silently dropping them.
   */
  readonly addToTurnAttachments?: boolean;
  readonly permissionModes: readonly PermissionMode[];
  /**
   * Whether the runtime natively executes in-process `SessionOptions.tools`.
   * When `false`, Core bridges Mira tools and memory over a local HTTP MCP server
   * passed in `SessionOptions.mcpServers`.
   */
  readonly inProcessTools?: boolean;
  /**
   * Whether runtime built-in tools with the same name as Core-injected
   * `SessionOptions.tools` can be disabled/overridden cleanly.
   */
  readonly builtinToolsOverridable?: boolean;
  /**
   * Whether an external runtime (`inProcessTools === false`) ships its own native
   * workspace file and shell primitives (e.g. `read_file`, `edit_file`, `run_command`).
   * When `true`, Core bridges only Mira host-specific tools (team orchestration,
   * ask, memory, plugins) and dedicated virtual-resource tools (`mira_read_resource`,
   * `mira_write_resource`) over MCP to avoid duplicate file/shell tool conflicts.
   */
  readonly nativeWorkspaceTools?: boolean;
  /**
   * Whether an external runtime (`inProcessTools === false`) confines its native tools to the
   * session worktree, or disables them, for sessions seeded from untrusted external content.
   * Declare it only when no native tool call can bypass that confinement. When omitted or
   * `false`, Core refuses to run such sessions on this runtime.
   */
  readonly untrustedSessionConfinement?: boolean;
  /**
   * Whether the runtime supports lossless, model-free context shaking
   * (stripping bulky older tool results or images into concise placeholders).
   */
  readonly contextShake?: boolean;
  /**
   * Whether the runtime natively records user-executed shell runs in session
   * history (sent to the model on the next turn unless `excludeFromContext`).
   */
  readonly userShellContext?: boolean;
  /**
   * Whether the runtime delivers `UserInput.turnContext` to the model in a prefix-preserving
   * manner without mutating the system prompt or rewriting already-sent history messages.
   * When `false`, Core still sends it but the runtime drops it, so presence / permission /
   * hard-gate hints do not reach the model.
   */
  readonly turnContext?: boolean;
  /**
   * Whether every model request this runtime sends passes through the filter given to
   * `AgentRuntime.setOutboundPrivacyFilter`. Absent means requests are not protected by Mira.
   */
  readonly outboundPrivacy?: boolean;
  /**
   * Whether the runtime can sign in to its own model providers (subscription
   * OAuth, e.g. Google AI Ultra plan) and report their auth state.
   */
  readonly modelProviderLogin?: boolean;
  /**
   * Whether the runtime can force-refresh its model catalog on demand by honoring
   * `RuntimeModelQueryOptions.refresh` in `listModels()` / `listBuiltinProviders()`
   * (bypassing runtime-side caches such as TTL model caches).
   */
  readonly modelRefresh?: boolean;
  /**
   * Whether a session whose previous turn ended in failure (`turn.end` with `reason: "error"`
   * or rejected prompt) can remain intact, switch model/effort if desired, and resume with a
   * follow-up turn preserving full prior conversation history.
   */
  readonly resumeAfterFailure?: boolean;
  /**
   * Whether the runtime is reachable only through model-owned routing:
   * Core starts it automatically when a session's model belongs to it, but it can never be
   * chosen as the global default runtime (`runtime.set` / `config.set runtime` reject it and a
   * stale configured value falls back to a selectable runtime). UIs must not offer it as a
   * default-runtime choice.
   */
  readonly modelRoutedOnly?: boolean;
}

export type RuntimeSource = "bundled" | "managed" | "external";

export type RuntimeState =
  | "ready"
  | "not-installed"
  | "installing"
  | "outdated"
  | "incompatible"
  | "error";

export interface RuntimeDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly source: RuntimeSource;
  readonly state: RuntimeState;
  readonly version?: string;
  readonly requiredVersion?: string;
  readonly unavailableReason?: string;
}

export type RuntimePlatformKey =
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-arm64"
  | "linux-x64"
  | "win32-x64"
  | "win32-arm64";

export interface RuntimePlatformAsset {
  /** Download URL for the platform package/archive (e.g. npm tarball URL). */
  readonly url: string;
  /** Subresource Integrity digest (e.g. `sha512-...` or `sha256-...`). */
  readonly integrity: string;
  /** Archive format (defaults to `"tgz"`). */
  readonly archive?: "tgz" | "raw";
  /** Number of leading path components to strip when extracting archives (e.g. `1` for npm `package/`). */
  readonly stripComponents?: number;
  /** Relative path to the executable inside `~/.mira/runtimes/<id>/bin/`. */
  readonly executable: string;
}

export interface RuntimeManagedInstallSpec {
  /** Locked version managed by Mira. */
  readonly version: string;
  /** Per-platform download assets keyed by `${process.platform}-${process.arch}`. */
  readonly platforms: Partial<Record<RuntimePlatformKey, RuntimePlatformAsset>>;
  /**
   * Isolated base directory for this runtime (defaults to `~/.mira/runtimes/<id>`).
   * Managed binaries are atomically installed into `<homeDir>/bin/`.
   */
  readonly homeDir?: string;
}

export interface RuntimeInstallProgress {
  readonly runtimeId: string;
  readonly phase:
    | "downloading"
    | "verifying"
    | "extracting"
    | "stopping-daemon"
    | "installing"
    | "done"
    | "error";
  readonly bytesDownloaded?: number;
  readonly totalBytes?: number;
  readonly percent?: number;
  readonly version?: string;
  readonly error?: string;
}

export interface SessionRef {
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly cwd?: string;
}

export interface ModelRef {
  readonly id: string;
  readonly provider?: string;
}

export interface RuntimeModelSpec {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly reasoningLevels?: readonly string[];
}

export interface ServedModelInfo {
  /** Actual upstream model identity that answered (e.g. `cursor/composer-2.5`). */
  readonly id: string;
  /** Requested model / routing group id through which this answer was served (e.g. `group/team-coder-medium`). */
  readonly via: string;
}

export type ModelPriceTier = "free" | "low" | "medium" | "high";

export interface ModelCost {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface ModelInfo {
  readonly id: string;
  readonly name: string;
  readonly provider?: string;
  readonly api?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly supportsThinking?: boolean;
  readonly supportsTools?: boolean;
  /** Supported input modalities (e.g. `["text", "image"]`). */
  readonly inputModalities?: readonly string[];
  readonly reasoningLevels?: readonly string[];
  /**
   * Served by a bridge that runs a vendor CLI. The runtime sends the chosen
   * effort by name instead of a token budget, and never replays requests to keep
   * a prompt cache warm, because every request starts a real CLI turn.
   */
  readonly cliBridge?: boolean;
  readonly cost?: ModelCost;
  readonly priceTier?: ModelPriceTier;
}

export interface Disposable {
  dispose(): void | Promise<void>;
}

export interface RuntimeModelProvider {
  readonly id: string;
  readonly label: string;
  readonly api: string;
  readonly baseUrl: string;
  /** Whether an API key is required; set to false for keyless local gateways (defaults to true). */
  readonly requiresApiKey?: boolean;
  /**
   * Whether the runtime should attach per-session affinity headers when calling
   * this provider so stateful gateways can correlate multi-turn requests and
   * prompt caches to the same session (defaults to false).
   */
  readonly sessionAffinity?: boolean;
  apiKey(): Promise<string | undefined>;
  headers?(): Promise<Record<string, string>>;
  listModels?(): Promise<readonly ModelInfo[]>;
  readonly models?: readonly ModelInfo[];
  test?(): Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export interface RuntimeMcpServerSpec {
  readonly name: string;
  readonly transport?: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** Raw MCP tool names (as offered by this server) hidden from the model and blocked from execution. */
  readonly disabledTools?: readonly string[];
  /** Optional per-tool call timeout in seconds for MCP clients that support it (e.g. long-waiting interactive tools). */
  readonly timeoutSeconds?: number;
}

export type RuntimeMcpConnectionState =
  | "connected"
  | "needs-auth"
  | "failed";

export interface RuntimeMcpToolParamInfo {
  readonly name: string;
  readonly type?: string;
  readonly required?: boolean;
  readonly description?: string;
}

export interface RuntimeMcpToolInfo {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly params?: readonly RuntimeMcpToolParamInfo[];
}

export interface RuntimeMcpServerInfo {
  readonly name: string;
  readonly version?: string;
  readonly title?: string;
}

export interface RuntimeMcpProbeResult {
  readonly name: string;
  readonly state: RuntimeMcpConnectionState;
  readonly toolNames: readonly string[];
  readonly tools?: readonly RuntimeMcpToolInfo[];
  readonly serverInfo?: RuntimeMcpServerInfo;
  readonly protocolVersion?: string;
  readonly instructions?: string;
  readonly hasResources?: boolean;
  readonly hasPrompts?: boolean;
  readonly hasStoredAuth?: boolean;
  readonly error?: string;
}

/**
 * Tool Core injects so the agent can ask the user to sign in to an MCP server.
 * Runtimes point the model at it (only when it is among the session tools)
 * wherever a server needs sign-in.
 */
export const MCP_SIGN_IN_TOOL_NAME = "mcp_sign_in";

export interface RuntimeMcpLoginOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /** Force a fresh browser OAuth authorization even if stored tokens already exist. */
  readonly force?: boolean;
  readonly signal?: AbortSignal;
  readonly onAuthorizationUrl?: (url: string) => void;
}

export interface RuntimeMcpLoginResult {
  readonly name: string;
  readonly alreadySignedIn: boolean;
  readonly toolNames: readonly string[];
}

export interface RuntimeSkillSpec {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
  readonly source?: string;
  readonly hide?: boolean;
}

export interface RuntimeContextFile {
  readonly path: string;
  readonly content: string;
}

export interface RuntimeSessionToolResult {
  readonly content: readonly (
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "json"; readonly data: unknown }
    | { readonly type: "image"; readonly data: string; readonly mimeType: string }
    | {
        readonly type: "resource";
        readonly uri: string;
        readonly mimeType?: string;
        readonly text?: string;
      }
  )[];
  readonly isError?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type ToolClass =
  | "read-only"
  | "workspace-write"
  | "exec"
  | "network"
  | "spawn";

export interface ToolProgressStep {
  readonly id: string;
  readonly label: string;
  readonly status: "pending" | "running" | "ok" | "error" | "skipped";
  readonly elapsedMs?: number;
  readonly timeoutMs?: number;
  readonly depth?: number;
}

export interface ToolProgressTodoItem {
  readonly id: string;
  readonly text: string;
  readonly status: "pending" | "active" | "done" | "dropped";
  readonly phase?: string;
}

export interface HeavyTaskHolder {
  readonly sessionId?: string;
  readonly sessionTitle?: string;
  readonly projectName?: string;
  /** Command summary truncated to at most 200 characters. */
  readonly command: string;
  readonly since: number;
  readonly pid?: number;
}

export interface HeavyTaskWaitInfo {
  readonly reason: "heavy_slot";
  readonly since: number;
  readonly limit: number;
  readonly ahead: number;
  readonly holders: readonly HeavyTaskHolder[];
}

export type ToolProgress =
  | {
      readonly kind: "steps";
      readonly steps: readonly ToolProgressStep[];
      readonly current?: string;
    }
  | {
      readonly kind: "stream";
      readonly stream: "stdout" | "stderr";
      readonly chunk: string;
    }
  | {
      readonly kind: "todo";
      readonly items: readonly ToolProgressTodoItem[];
    }
  | {
      readonly kind: "subagent";
      readonly agentId: string;
      readonly status: "running" | "done" | "error";
      readonly summary?: string;
    }
  | {
      readonly kind: "waiting";
      readonly wait: HeavyTaskWaitInfo | null;
    };

export interface RuntimeSessionToolContext {
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly report?: (progress: ToolProgress) => void;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RuntimeSessionTool {
  readonly name: string;
  /** Who contributed the tool. Tools without an origin are not treated as Core's own. */
  readonly origin?: "core" | "plugin";
  readonly label?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnlyHint?: boolean;
  readonly toolClass?:
    | ToolClass
    | ((input: Readonly<Record<string, unknown>>) => ToolClass);
  execute(
    call: {
      readonly id: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    },
    ctx?: RuntimeSessionToolContext,
  ): Promise<RuntimeSessionToolResult>;
}

export interface ToolPermissionRequest {
  readonly mode: PermissionMode;
  readonly cwd: string;
  readonly allowedWriteRoots: readonly string[];
  readonly toolName: string;
  readonly toolClass?: ToolClass;
  readonly input: Readonly<Record<string, unknown>>;
  /** True when the user previously approved this tool for the current session. */
  readonly toolAllowlisted?: boolean;
  /** True when PresenceService reports the user is away. */
  readonly away?: boolean;
  /**
   * Session's own bound feature branch(es) from trusted Core session metadata
   * (own worktree branch + ancestor session worktree branches).
   * Used by the `protected-branch` hard gate to exempt deleting the session's
   * own non-protected remote feature branch.
   */
  readonly sessionBranches?: readonly string[];
}

/** Returns `true` when the tool call requires explicit user approval. */
export interface ToolPermissionEvaluator {
  (req: ToolPermissionRequest): boolean;
  /**
   * Present when command analysis is asynchronous (PowerShell on Windows).
   * Runtimes await a returned promise before evaluating the same input.
   */
  prepare?(input: Readonly<Record<string, unknown>>): Promise<void> | undefined;
}

export interface ExecSlotRequest {
  readonly command: string;
  readonly cwd: string;
  readonly toolCallId?: string;
  readonly signal?: AbortSignal;
  readonly onWait?: (wait: unknown | null) => void;
}

export interface ExecSlotLease {
  attachPid?(pid: number): void;
  release(): void;
}

/**
 * Optional callback for external runtimes whose native shell tool bypasses Mira's
 * `bash` tool (e.g. `runtime-agy` `run_command`). Invoked only after permission is
 * granted; resolves to a lease when the command acquires a shared heavy-task slot,
 * or `undefined` when no slot is required.
 */
export type ExecSlotAcquirer = (
  req: ExecSlotRequest,
) => Promise<ExecSlotLease | undefined>;

export type PermissionMode = "review" | "default" | "auto" | "turbo";

export type ThinkingLevel =
  | "none"
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface SessionCompactionConfig {
  readonly enabled: boolean;
  /** Percentage of the model's context window (50-95) at which automatic compaction triggers. */
  readonly thresholdPercent: number;
  /** Approximate number of recent tokens to keep verbatim during compaction. */
  readonly keepRecentTokens: number;
}

export type PromptCacheRetention = "short" | "long";

export type PromptCacheInvalidationReason =
  | "system_prompt"
  | "tools"
  | "history_rewrite"
  | "privacy_policy"
  | "expired"
  | "upstream_miss"
  | "unknown";

export interface PromptCacheInvalidationRecord {
  readonly timestamp: number;
  readonly reason: PromptCacheInvalidationReason;
  readonly provider?: string;
  readonly model?: string;
  /** Salted SHA-256 hex prefix (never raw text, file content, or secrets). */
  readonly systemHash?: string;
  readonly systemLength?: number;
  readonly previousSystemHash?: string;
  readonly previousSystemLength?: number;
  readonly toolsHash?: string;
  readonly toolsLength?: number;
  readonly previousToolsHash?: string;
  readonly previousToolsLength?: number;
  readonly messagesPrefixHash?: string;
  readonly messagesPrefixLength?: number;
  readonly previousMessagesPrefixHash?: string;
  readonly previousMessagesPrefixLength?: number;
  readonly messageCount?: number;
  readonly previousMessageCount?: number;
  readonly privacyPolicyHash?: string;
  readonly previousPrivacyPolicyHash?: string;
  readonly elapsedMs?: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly previousCacheTokens?: number;
  /** Safe machine-readable sub-code (never raw text or secrets). */
  readonly detail?: string;
}

/**
 * Value-free salted fingerprint of the last outbound prompt prefix sent for a session.
 * Persisted by Core so cache-invalidation attribution works across idle eviction and restart.
 */
export interface PromptCacheOutboundFingerprint {
  readonly timestamp: number;
  readonly lastCacheTouchAt: number;
  readonly provider?: string;
  readonly model?: string;
  readonly retention?: PromptCacheRetention;
  readonly systemHash: string;
  readonly systemLength: number;
  readonly toolsHash: string;
  readonly toolsLength: number;
  readonly messageCount: number;
  /** O(1) salted rolling-chain digest covering messages[0..messageCount-1]. */
  readonly messagesPrefixHash: string;
  readonly messagesPrefixLength: number;
  readonly privacyPolicyHash: string;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface RuntimePromptContextUpdate {
  readonly skills?: readonly RuntimeSkillSpec[];
  readonly contextFiles?: readonly RuntimeContextFile[];
  readonly systemPrompt?: string;
}

export type ExpectedPrefixResetReason =
  | "compaction"
  | "handoff"
  | "model-switch"
  | "cwd-move";

export interface SessionPromptCacheConfig {
  /** Prompt cache TTL tier requested from providers supporting tiered caching (`"short"` = 5m, `"long"` = 1h). */
  readonly retention: PromptCacheRetention;
  /** Whether background prompt-cache keep-alive warming is enabled while waiting or idle. */
  readonly warming: boolean;
  /**
   * Whether keep-alive warming continues during idle gaps after a turn settles
   * (defaults to `warming`). Subagents set this to `false` so active long-tool
   * turns stay warm while finished idle subagents never burn background pings
   * or hold sessions past memory reclamation.
   */
  readonly idleWarming?: boolean;
  /**
   * Maximum minutes a settled session keeps being warmed while idle (`0` disables idle
   * warming). Defaults to 10 when omitted.
   */
  readonly idleMaxMinutes?: number;
}

export interface SessionOptions {
  readonly cwd: string;
  readonly model?: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
  readonly systemPrompt?: string;
  readonly mcpServers?: readonly RuntimeMcpServerSpec[];
  readonly skills?: readonly RuntimeSkillSpec[];
  readonly contextFiles?: readonly RuntimeContextFile[];
  readonly tools?: readonly RuntimeSessionTool[];
  readonly allowedWriteRoots?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly permissionMode?: PermissionMode;
  readonly evaluateToolPermission?: ToolPermissionEvaluator;
  readonly acquireExecSlot?: ExecSlotAcquirer;
  readonly compaction?: SessionCompactionConfig;
  readonly promptCache?: SessionPromptCacheConfig;
  /**
   * When `true`, marks a short-lived auxiliary session (e.g. title generation,
   * away recap, prompt suggestion, preflight routing, memory extraction, or side
   * question) that should stay in memory without persisting session files to disk.
   */
  readonly ephemeral?: boolean;
  /**
   * Optional logical bucket key for `ephemeral` sessions (e.g. `"aux:smol:title"`).
   * Stateless HTTP providers reuse a deterministic session-affinity ID per bucket
   * so gateways keep upstream account/cache affinity without inflating session counts.
   */
  readonly affinityKey?: string;
  /**
   * Invoked when runtime-managed background work outside an active `prompt()`
   * stream (such as prompt-cache keep-alive refreshes) consumes model tokens,
   * so Core can record accurate session and budget usage/cost.
   */
  readonly onBackgroundUsage?: (usage: {
    readonly tokens: TokenUsage;
    readonly cost?: number;
  }) => void;
  /** Last persisted outbound prefix fingerprint for cross-restart cache invalidation attribution. */
  readonly initialCacheFingerprint?: PromptCacheOutboundFingerprint;
  /** Invoked whenever the runtime finalizes an outbound request fingerprint (hashes/lengths/tokens only). */
  readonly onCacheFingerprint?: (fingerprint: PromptCacheOutboundFingerprint) => void;
  /** Invoked when the runtime detects an unexpected prompt-cache invalidation (hashes/lengths/tokens only). */
  readonly onCacheInvalidation?: (record: PromptCacheInvalidationRecord) => void;
}

export interface UserAttachment {
  readonly type: "file" | "image" | "text";
  readonly path?: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
  /** Base64-encoded bytes for `image` (when not backed by local `path`) or UTF-8 string for `text`. */
  readonly content?: string;
}

/**
 * Structured key/value runtime context attached to a prompt turn (e.g. user
 * presence, permission mode, team mode, active hard gates). Runtimes deliver
 * this append-only into the active LLM context (persisting a `<turn_context>`
 * block only when initialized or changed, without retroactively rewriting
 * already-sent messages or mutating the session system prompt) so previously
 * cached message prefixes stay byte-for-byte identical across turns.
 */
export type TurnContextValue =
  | string
  | number
  | boolean
  | readonly string[];

export type TurnContext = Readonly<
  Record<string, TurnContextValue | undefined>
>;

export interface UserInput {
  readonly text: string;
  readonly attachments?: readonly UserAttachment[];
  /**
   * Structured per-turn runtime context (e.g. presence, permission, team mode,
   * hard gates). Kept out of the user-visible chat transcript and system prompt;
   * runtimes persist changes append-only into the LLM transcript so cached
   * historical prefixes are never rewritten.
   */
  readonly turnContext?: TurnContext;
}

export type ApprovalRequestId = string;

export type Decision =
  | { readonly kind: "allow"; readonly scope?: "once" | "session" | "always" }
  | {
      readonly kind: "deny";
      readonly reason?: string;
      /** Set when no one refused: the request expired or was cancelled by the host. */
      readonly automatic?: boolean;
    };

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  /**
   * Actual context window occupancy of the latest model request (non-cumulative).
   * Runtimes whose `inputTokens`/`cacheReadTokens` aggregate multiple internal
   * steps in a single turn should populate this field so context meters and
   * handoff guards measure only the final request's context size.
   */
  readonly contextTokens?: number;
}

/**
 * Resolves the active context-window token count from a {@link TokenUsage} record.
 * When `tokens.contextTokens` is a finite number, returns `Math.max(0, tokens.contextTokens)`;
 * otherwise sums prompt-side token fields (`inputTokens + cacheReadTokens + cacheWriteTokens`),
 * optionally including `outputTokens`.
 */
export function resolveContextTokens(
  tokens: TokenUsage,
  options?: { readonly includeOutput?: boolean },
): number {
  if (
    typeof tokens.contextTokens === "number" &&
    Number.isFinite(tokens.contextTokens)
  ) {
    return Math.max(0, tokens.contextTokens);
  }
  const input = typeof tokens.inputTokens === "number" ? tokens.inputTokens : 0;
  const cacheRead =
    typeof tokens.cacheReadTokens === "number" ? tokens.cacheReadTokens : 0;
  const cacheWrite =
    typeof tokens.cacheWriteTokens === "number" ? tokens.cacheWriteTokens : 0;
  const output =
    options?.includeOutput && typeof tokens.outputTokens === "number"
      ? tokens.outputTokens
      : 0;
  return input + cacheRead + cacheWrite + output;
}

export type RuntimeTurnFailureReason =
  | "capability"
  | "permission"
  | "quota_model"
  | "timeout"
  | "task_failed";

export type RuntimeEvent =
  | { readonly type: "text.delta"; readonly text: string }
  | { readonly type: "thinking.delta"; readonly text: string }
  | {
      readonly type: "tool.start";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: "tool.update";
      readonly id: string;
      readonly output: unknown;
      readonly progress?: ToolProgress;
    }
  | {
      readonly type: "tool.end";
      readonly id: string;
      readonly output: unknown;
      readonly error?: string;
      readonly steps?: readonly ToolProgressStep[];
    }
  | { readonly type: "file.changed"; readonly path: string }
  | {
      readonly type: "approval.request";
      readonly id: ApprovalRequestId;
      readonly action: string;
      readonly detail: unknown;
    }
  | {
      readonly type: "usage";
      readonly tokens: TokenUsage;
      readonly cost?: number;
      /** Effort sent with this request (a gateway may map it to the served model's nearest level); omitted when unknown or unsupported by the model. */
      readonly thinkingLevel?: ThinkingLevel;
      /** True when emitted by runtime-managed background work (e.g. prompt-cache keep-alive) outside a conversation turn. */
      readonly background?: boolean;
    }
  | {
      readonly type: "model.resolved";
      /** Actual upstream model identity that answered (e.g. `cursor/composer-2.5`). */
      readonly servedModel: string;
      /** Requested model / routing group id that produced this resolution. */
      readonly via?: string;
      /** Provider response id when available (used for correlating gateway logs). */
      readonly responseId?: string;
    }
  | {
      readonly type: "compaction.start";
      readonly automatic?: boolean;
    }
  | {
      readonly type: "compaction.end";
      readonly automatic?: boolean;
      readonly tokensBefore?: number;
      readonly tokensAfter?: number;
      readonly summary?: string;
      readonly error?: string;
    }
  | {
      readonly type: "retry.start";
      /** 1-based retry attempt number. */
      readonly attempt: number;
      readonly maxAttempts?: number;
      /** Delay in milliseconds before this retry attempt runs. */
      readonly delayMs?: number;
      readonly reason?: string;
    }
  | {
      readonly type: "retry.end";
      readonly attempt?: number;
      readonly succeeded: boolean;
      readonly error?: string;
    }
  | {
      /** The session switched to the next model of its role fallback chain after a provider error, or reverted back to the primary model after cooldown. */
      readonly type: "model.fallback";
      /** Previous model before the switch, `provider/id`. */
      readonly from: string;
      /** Model the turn continues on, `provider/id`. */
      readonly to: string;
      /** Model role whose fallback chain supplied `to`. */
      readonly role?: string;
      /** Provider error that triggered the switch, or cooldown recovery note on revert. */
      readonly reason: string;
      /** Direction of the switch; defaults to `"fallback"` when omitted. */
      readonly direction?: "fallback" | "revert";
    }
  | {
      /**
       * Emitted when a message submitted via `addToTurn()` is taken into the
       * active turn's transcript (after the current action finishes, before
       * the next model request reads it).
       */
      readonly type: "input.consumed";
      readonly messageId: string;
    }
  | {
      readonly type: "turn.end";
      readonly reason: "done" | "aborted" | "error" | "interrupted";
      readonly error?: string;
      /** Optional structured failure category propagated by the runtime. */
      readonly failureReason?: RuntimeTurnFailureReason;
    };

export interface SessionCompactionResult {
  readonly summary?: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

export type SessionShakeTarget = "all" | "images";

export interface SessionShakeSpillInput {
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly text: string;
}

export interface SessionShakeOptions {
  readonly target?: SessionShakeTarget;
  /** Tool results shorter than this character count are kept verbatim (default 4000). */
  readonly minResultChars?: number;
  /** Number of most recent user turns to keep untouched (default 2). */
  readonly keepRecentTurns?: number;
  /**
   * When true, computes candidate count and estimated freed characters/tokens
   * without writing context edits, spilling originals, or mutating agent messages.
   */
  readonly preview?: boolean;
  /**
   * Optional callback invoked during non-preview shaking to store the original
   * tool result text and return a `read`-able reference (such as `proc://spill/<id>`).
   */
  readonly spillOriginal?: (
    input: SessionShakeSpillInput,
  ) => string | undefined | Promise<string | undefined>;
}

export interface SessionShakeResult {
  readonly target: SessionShakeTarget;
  readonly shakenCount: number;
  readonly freedChars: number;
  readonly freedTokens: number;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

export interface UserShellExecutionRecord {
  readonly command: string;
  readonly output: string;
  readonly exitCode: number | null;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
  readonly excludeFromContext?: boolean;
}

export interface RuntimeAddToTurnOptions {
  /** Caller-assigned correlation ID echoed in `{ type: "input.consumed", messageId }`. */
  readonly messageId?: string;
}

export type RuntimeAddToTurnResult =
  | {
      /**
       * Accepted into the active turn without aborting it or its current action.
       * When `emitsConsumedEvent` is `true`, the runtime guarantees it will emit
       * `{ type: "input.consumed", messageId }` when read into the turn and will
       * remove any unconsumed message from its internal queue when the turn ends.
       * When `false` or omitted, acceptance means delivery is already committed
       * to the runtime and Core must persist it without re-sending on turn end.
       */
      readonly status: "queued";
      readonly messageId: string;
      readonly emitsConsumedEvent?: boolean;
    }
  | {
      /** Consumed immediately without needing a transcript entry or retry. */
      readonly status: "handled";
    }
  | {
      /** No turn is active right now; nothing was delivered and Core should send it next. */
      readonly status: "not_running";
    };

export interface RuntimeSession {
  readonly ref: SessionRef;
  prompt(input: UserInput): AsyncIterable<RuntimeEvent>;
  /**
   * Add a user message to the currently running turn without aborting it or
   * its current action. Returns `{ status: "not_running" }` if no turn is
   * active so callers can send it as the next message without losing or
   * duplicating it.
   */
  addToTurn?(
    input: UserInput,
    options?: RuntimeAddToTurnOptions,
  ): Promise<RuntimeAddToTurnResult>;
  abort(): Promise<void>;
  setModel(model: ModelRef): Promise<void>;
  setThinkingLevel?(level: ThinkingLevel): Promise<void>;
  setPermissionMode?(mode: PermissionMode): Promise<void>;
  setAllowedWriteRoots?(roots: readonly string[]): Promise<void>;
  /** Optional live update of prompt-cache retention and keep-alive warming settings. */
  setPromptCacheConfig?(config: SessionPromptCacheConfig): Promise<void> | void;
  /**
   * Epoch ms until which the runtime still has self-scheduled background work
   * for this idle session (e.g. a pending prompt-cache keep-alive refresh) and
   * asks Core's idle sweeper not to release it yet. Returns `undefined` once
   * nothing is pending. Runtimes must bound this themselves (stop conditions,
   * safety windows); Core releases the session as soon as it returns
   * `undefined` or a time in the past.
   */
  backgroundHoldUntil?(): number | undefined;
  /** Optional live update of injected session tools (e.g. when switching models adapts tool variants). */
  updateTools?(tools: readonly RuntimeSessionTool[]): Promise<void> | void;
  /** Optional live update of configured MCP servers and their per-tool exposure on an active session. */
  updateMcpServers?(
    mcpServers: readonly RuntimeMcpServerSpec[],
  ): Promise<void> | void;
  /**
   * Reconnect one configured MCP server with the credentials stored now and
   * resolve once its tools are offered to the next model request. Returns the
   * tool names as the model sees them; empty when the server did not come up.
   */
  reconnectMcpServer?(name: string): Promise<readonly string[]>;
  /**
   * Optional live update of the session's prompt prefix context (`skills`, `contextFiles`,
   * `systemPrompt`) after an intentional prefix reset (e.g. compaction or model switch) so the
   * next request uses the latest snapshot verbatim without extra diff notices.
   */
  updatePromptContext?(patch: RuntimePromptContextUpdate): Promise<void> | void;
  /**
   * Marks the next outbound request as an intentional prefix rebuild (compaction, handoff,
   * model switch, cwd move) so cache invalidation telemetry does not misreport it.
   */
  markExpectedPrefixReset?(reason: ExpectedPrefixResetReason): void;
  /**
   * Rewinds the session's active conversation history so only the first
   * `keepTurns` user turns (and their assistant responses) remain in context.
   * For runtimes with `capabilities.rewind === "fork"`, returns `{ forkedRef }`.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: runtime implementations may return void or RuntimeRewindResult
  rewindToTurn?(keepTurns: number): Promise<RuntimeRewindResult | void>;
  /** Current conversation position, captured before a rewind; absent when the runtime cannot return to it. */
  rewindPosition?(): RuntimeRewindPosition | undefined;
  /** Return the conversation to a position from {@link rewindPosition} (rewind undo). */
  restoreRewindPosition?(position: RuntimeRewindPosition): Promise<void>;
  /** Compact conversation history in-place to free up context window. */
  compact?(instructions?: string): Promise<SessionCompactionResult>;
  /**
   * Trim bulky older tool outputs or image payloads out of model context
   * without calling an LLM, replacing them with concise one-line placeholders.
   */
  shake?(options?: SessionShakeOptions): Promise<SessionShakeResult>;
  /**
   * Passively records a user-executed shell command and its output into the
   * runtime's session transcript so it becomes available to the model on the
   * next prompt (unless `record.excludeFromContext` is true), without starting
   * a new LLM turn immediately.
   */
  recordUserShellExecution?(
    record: UserShellExecutionRecord,
  ): Promise<void> | void;
  respond(req: ApprovalRequestId, decision: Decision): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Options accepted by runtime model listing APIs.
 */
export interface RuntimeModelQueryOptions {
  /**
   * Bypass runtime-side model caches and re-query the engine. Runtimes advertise
   * support for this via `RuntimeCapabilities.modelRefresh`.
   */
  readonly refresh?: boolean;
}

export interface RuntimeBuiltinProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly api: string;
  readonly baseUrl: string;
  readonly models: readonly ModelInfo[];
  readonly hasCredentials?: boolean;
  /** Whether this provider signs in through an account (OAuth/subscription) rather than an API key. */
  readonly accountSignIn?: boolean;
  /** Whether this builtin provider accepts an API key credential stored in the runtime. */
  readonly requiresApiKey?: boolean;
}

/**
 * Why an account sign-in / sign-out could not finish:
 * - `not-installed`: the runtime's executable is missing;
 * - `outdated`: the installed version has no account commands;
 * - `timeout`: the user did not finish authorization in time;
 * - `failed`: anything else.
 */
export type RuntimeProviderAuthFailureReason =
  | "not-installed"
  | "outdated"
  | "timeout"
  | "failed";

export interface RuntimeProviderAuthFailure {
  readonly reason: RuntimeProviderAuthFailureReason;
  /** Command the user can run on the Core machine to recover, quoted for `shell`. */
  readonly command?: string;
  readonly shell?: "powershell" | "terminal";
  /** Raw output of the underlying tool, for collapsed details only. */
  readonly detail?: string;
}

/** Account sign-in / sign-out failure that carries what the user can do about it. */
export class RuntimeProviderAuthError extends Error {
  readonly failure: RuntimeProviderAuthFailure;

  constructor(message: string, failure: RuntimeProviderAuthFailure) {
    super(message);
    this.name = "RuntimeProviderAuthError";
    this.failure = failure;
  }
}

export interface RuntimeModelProviderLoginOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Called once the browser authorization URL is ready. `browserOpened` means the
   * runtime's own tool already opened it, so the host must not open it again.
   */
  readonly onAuthorizationUrl?: (
    url: string,
    info?: { readonly browserOpened?: boolean },
  ) => void;
  /** Human-readable progress/status updates for the sign-in flow. */
  readonly onProgress?: (message: string) => void;
}

export interface RuntimeModelProviderLoginResult {
  readonly providerId: string;
  readonly alreadySignedIn: boolean;
  /** Number of models the provider serves after sign-in. */
  readonly modelCount: number;
}

export interface RuntimeProviderUsageWindow {
  readonly id: string;
  readonly label?: string;
  readonly pool?: string;
  readonly usedPercent: number;
  readonly remainingPercent?: number;
  readonly resetsAt?: number;
  readonly display?: string;
  readonly aside?: boolean;
  readonly status?: "ok" | "warning" | "exhausted";
}

export interface RuntimeProviderUsageResetCreditItem {
  readonly id?: string;
  readonly remainingCount?: number;
  readonly expiresAt?: number;
  readonly usable?: boolean;
  readonly status?: string;
}

export interface RuntimeProviderUsageResetCredits {
  readonly availableCount: number;
  readonly redeemableCount?: number;
  readonly credits?: readonly RuntimeProviderUsageResetCreditItem[];
  readonly unavailableReason?: string;
}

export interface RuntimeProviderUsageAccountSummary {
  readonly id: string;
  readonly label?: string;
  readonly plan?: string;
  readonly active?: boolean;
  readonly windows: readonly RuntimeProviderUsageWindow[];
  readonly resetCredits?: RuntimeProviderUsageResetCredits;
  readonly balance?: { readonly display: string };
  readonly fetchedAt?: number;
}

export interface RuntimeProviderUsageReport {
  readonly provider: string;
  readonly fetchedAt: number;
  readonly plan?: string;
  readonly accountLabel?: string;
  readonly windows: readonly RuntimeProviderUsageWindow[];
  readonly resetCredits?: RuntimeProviderUsageResetCredits;
  readonly balance?: { readonly display: string };
  readonly limitedAccounts?: {
    readonly count: number;
    readonly total: number;
    readonly resetsAt?: number;
  };
  readonly accounts?: readonly RuntimeProviderUsageAccountSummary[];
  readonly notes?: readonly string[];
}

export interface RuntimeProviderUsageContext {
  readonly sessionId?: string;
  readonly modelId?: string;
  readonly servedModelId?: string;
  readonly cwd?: string;
  readonly forceRefresh?: boolean;
}

export interface RuntimeCompletionRequest {
  readonly model: ModelRef;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly affinityKey?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}

export interface RuntimeCompletionResult {
  readonly text: string;
}

export interface OutboundPrivacyTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  /** Working directory of the session, for per-project statistics. */
  readonly cwd?: string;
  /** Session the request belongs to, for the masking records. */
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

export interface OutboundPrivacyText {
  readonly text: string;
  /** Field name, when the text is a named value inside tool arguments. */
  readonly field?: string;
  /**
   * Text the vendor signed: only values already known are swapped back to their
   * placeholders, detectors never run on it.
   */
  readonly signed?: boolean;
}

/** Restores placeholders in one streamed text block, holding back split placeholders. */
export interface OutboundPrivacyRestorer {
  push(delta: string): string;
  /** Returns whatever is still held back. */
  flush(): string;
}

export interface OutboundPrivacyPass {
  /** Masks all texts of one request; result order matches input. Rejects to hold it back. */
  mask(texts: readonly OutboundPrivacyText[]): Promise<readonly string[]>;
  /** Instruction to append to the system prompt when `mask` replaced something. */
  readonly placeholderNote: string;
  restore(text: string): string;
  createRestorer(): OutboundPrivacyRestorer;
}

export interface OutboundPrivacyFilter {
  /** `undefined` means policy sends this target's requests as written. Throws to hold back. */
  begin(target: OutboundPrivacyTarget): OutboundPrivacyPass | undefined;
  /**
   * Optional value-free fingerprint of the effective privacy policy for `target`
   * (e.g. off vs active categories/kinds/detectors/word-list digests). Changes trigger
   * `privacy_policy` cache-invalidation attribution without ever leaking list values.
   */
  policyFingerprint?(
    target: Pick<OutboundPrivacyTarget, "providerId" | "modelId" | "baseUrl">,
  ): string;
}

export interface AgentRuntime {
  readonly id: string;
  /** Whether this runtime is Mira's bundled built-in engine rather than an external/managed runtime. */
  readonly isBuiltin?: boolean;
  /** Optional human-readable display name for this runtime (falls back to `id`). */
  readonly displayName?: string;
  /** Required when `capabilities().outboundPrivacy` is true. */
  setOutboundPrivacyFilter?(filter: OutboundPrivacyFilter | undefined): void;
  capabilities(): RuntimeCapabilities;
  describe?(): RuntimeDescriptor | Promise<RuntimeDescriptor>;
  installSpec?(): RuntimeManagedInstallSpec | undefined;
  setCustomPath?(customPath: string | undefined): void | Promise<void>;
  restart?(): Promise<void>;
  dispose?(): void | Promise<void>;
  createSession(opts: SessionOptions): Promise<RuntimeSession>;
  resumeSession(
    ref: SessionRef,
    opts?: Partial<SessionOptions>,
  ): Promise<RuntimeSession>;
  /**
   * Optional lightweight single-shot text completion without allocating an
   * interactive agent session, tool extensions, or transcript file.
   */
  complete?(req: RuntimeCompletionRequest): Promise<RuntimeCompletionResult>;
  listModels(options?: RuntimeModelQueryOptions): Promise<readonly ModelInfo[]>;
  supportedApis(): readonly string[];
  /**
   * Published specification of a known model, used to complete metadata a model
   * source did not report. Returns undefined for unknown models.
   */
  modelSpec?(api: string, modelId: string): RuntimeModelSpec | undefined;
  registerModelProvider?(
    provider: RuntimeModelProvider,
    sourceId?: string,
  ): Disposable;
  listBuiltinProviders?(
    options?: RuntimeModelQueryOptions,
  ): Promise<readonly RuntimeBuiltinProviderInfo[]>;
  /** Whether the runtime provider has a stored account credential or API key. */
  hasModelProviderAuth?(providerId: string): boolean;
  /** Name of the signed-in account (e.g. its email) as last seen, when the runtime knows it. */
  modelProviderAccountName?(providerId: string): string | undefined;
  /** Store or update an API key credential for a runtime-builtin model provider. */
  setModelProviderApiKey?(providerId: string, apiKey: string): Promise<void>;
  /** Sign in to a runtime model provider through its account (OAuth/subscription) flow. */
  loginModelProvider?(
    providerId: string,
    options?: RuntimeModelProviderLoginOptions,
  ): Promise<RuntimeModelProviderLoginResult>;
  /** Remove the runtime model provider's stored credential. */
  logoutModelProvider?(providerId: string): Promise<{ readonly removed: boolean }>;
  getProviderUsage?(
    providerId: string,
    ctx: RuntimeProviderUsageContext,
  ): Promise<RuntimeProviderUsageReport | null | undefined>;
  listBuiltinSkills?(cwd: string): Promise<readonly RuntimeSkillSpec[]>;
  listBuiltinMcpServers?(cwd: string): readonly RuntimeMcpServerSpec[];
  hasMcpAuth?(spec: RuntimeMcpServerSpec): boolean;
  probeMcpServer?(
    spec: RuntimeMcpServerSpec,
    options?: { readonly cwd?: string; readonly signal?: AbortSignal },
  ): Promise<RuntimeMcpProbeResult>;
  loginMcpServer?(
    spec: RuntimeMcpServerSpec,
    options?: RuntimeMcpLoginOptions,
  ): Promise<RuntimeMcpLoginResult>;
  logoutMcpServer?(
    spec: RuntimeMcpServerSpec,
  ): Promise<{ readonly removed: boolean }>;
}
