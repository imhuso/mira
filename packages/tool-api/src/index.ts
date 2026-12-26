export type JsonSchemaObject = Readonly<Record<string, unknown>>;

/**
 * Localized text map for UI presentation (keys follow BCP-47 / Mira locales,
 * e.g. `"zh-CN"`, `"en"`). Plain strings are treated as locale-agnostic labels.
 */
export type LocalizedText = string | Readonly<Record<string, string>>;

export interface ToolDisplayArgSpec {
  /** Human-friendly label for this parameter. */
  readonly label: LocalizedText;
  /** Optional human-friendly labels for discrete/enum values. */
  readonly valueLabels?: Readonly<Record<string, LocalizedText>>;
  /** Optional prefix prepended to scalar values (e.g. `"#"` for issue numbers). */
  readonly prefix?: string;
  /** Optional suffix appended to scalar values (e.g. `"s"` for seconds). */
  readonly suffix?: string;
  /** Render the parameter value in monospace font (e.g. branch names, IDs, paths). */
  readonly monospace?: boolean;
  /** Hide this technical parameter from the default friendly view (still visible in Raw view). */
  readonly hidden?: boolean;
}

export interface ToolDisplayActionSpec {
  /** Completed verb shown on the tool row (e.g. `{ "zh-CN": "已交接", en: "Handed over" }`). */
  readonly verb?: LocalizedText;
  /** In-progress verb shown while running (e.g. `{ "zh-CN": "交接中", en: "Handing over" }`). */
  readonly runningVerb?: LocalizedText;
  /** Human-friendly label for the action value itself. */
  readonly label?: LocalizedText;
}

/**
 * Pure presentation metadata for rendering tool invocations in user-facing UIs.
 * Never forwarded to model runtimes; underlying tool names and arguments remain unchanged.
 */
export interface ToolDisplayMetadata {
  /** Human-friendly tool title replacing the raw tool identifier. */
  readonly title?: LocalizedText;
  /** Default completed verb overriding the generic tool-kind verb. */
  readonly verb?: LocalizedText;
  /** Default in-progress verb overriding the generic running verb. */
  readonly runningVerb?: LocalizedText;
  /** Argument name used to select an entry from `actions` (defaults to `"action"`). */
  readonly actionArg?: string;
  /** Per-action verb/label overrides for multi-action tools. */
  readonly actions?: Readonly<Record<string, ToolDisplayActionSpec>>;
  /** Ordered parameter keys used to compose the single-line collapsed summary. */
  readonly summaryArgs?: readonly string[];
  /** Per-parameter friendly labels and formatting hints. */
  readonly args?: Readonly<Record<string, ToolDisplayArgSpec>>;
}

export interface ToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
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

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly annotations?: ToolAnnotations;
  readonly display?: ToolDisplayMetadata;
  /** Optional active mode/variant identifier (e.g. `"hashline"` | `"replace"`). */
  readonly variant?: string;
  readonly toolClass?:
    | ToolClass
    | ((input: Readonly<Record<string, unknown>>) => ToolClass);
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export type ToolContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "json"; readonly data: unknown }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly uri: string;
      readonly mimeType?: string;
      readonly text?: string;
    };

export interface ToolResult {
  readonly content: readonly ToolContentBlock[];
  readonly isError?: boolean;
  /**
   * Optional structured metadata for UI presentation and event persistence,
   * kept separate from `content` so model context stays concise.
   */
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ToolContext {
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly report?: (progress: ToolProgress) => void;
}

export interface ToolListModelRef {
  readonly id: string;
  readonly provider?: string;
}

export interface ToolListContext {
  readonly cwd?: string;
  readonly model?: ToolListModelRef;
  readonly runtimeId?: string;
  readonly sessionId?: string;
}

export interface ToolProvider {
  readonly id: string;
  listTools(
    ctx?: ToolListContext,
  ): Promise<readonly ToolDefinition[]> | readonly ToolDefinition[];
  callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult>;
}

export type McpTransport = "stdio" | "http";

export type ConfigScope = "global" | "project" | "local";

export type CapabilitySource =
  | "global"
  | "project"
  | "local"
  | "plugin"
  | "compat"
  | "runtime";

export type McpTrustState = "trusted" | "untrusted" | "not_required";

export interface McpServerConfig {
  readonly name: string;
  readonly transport: McpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly description?: string;
  readonly enabled?: boolean;
}

export interface McpServerDescriptor extends McpServerConfig {
  readonly source: CapabilitySource;
  readonly sourceLabel?: string;
  /** Exact configuration file path from which this MCP server was loaded. */
  readonly sourcePath?: string;
  /**
   * True when discovered from inside a workspace repository (e.g. `<repo>/.mcp.json`)
   * so Workspace Trust fingerprint verification gates execution before injection.
   */
  readonly inRepo?: boolean;
}

export interface McpSourceProvider {
  readonly id: string;
  listMcpServers(cwd: string): readonly McpServerDescriptor[];
}

export interface SkillDescriptor {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir: string;
  readonly source: CapabilitySource;
  readonly sourceLabel?: string;
  readonly hide?: boolean;
}

export interface SkillSourceProvider {
  readonly id: string;
  listSkills(
    cwd: string,
  ): Promise<readonly SkillDescriptor[]> | readonly SkillDescriptor[];
}

export interface ContextFileDescriptor {
  readonly path: string;
  readonly content: string;
  readonly source: CapabilitySource;
  readonly sourceLabel?: string;
}

export interface ContextSourceProvider {
  readonly id: string;
  listContextFiles(
    cwd: string,
  ):
    | Promise<readonly ContextFileDescriptor[]>
    | readonly ContextFileDescriptor[];
}

export const TOOL_EXTENSION_POINT = "tool";
export const TOOL_URL_SCHEME_POINT = "tool.url.scheme";
export const TOOL_READ_INSPECTOR_POINT = "tool.read.inspector";
export const TOOL_WRITE_PROCESSOR_POINT = "tool.write.processor";
export const TOOL_LSP_SERVER_POINT = "tool.lsp.server";
export const WEB_SEARCH_PROVIDER_EXTENSION_POINT = "web.search.provider";
export const SKILL_SOURCE_EXTENSION_POINT = "skill.source";
export const MCP_SOURCE_EXTENSION_POINT = "mcp.source";
export const CONTEXT_SOURCE_EXTENSION_POINT = "context.source";
export const HOOK_EXTENSION_POINT = "hook";

export interface VirtualUrlTextSnapshot {
  readonly displayPath: string;
  readonly text: string;
}

export interface VirtualUrlSchemeHandler {
  readonly scheme: string;
  readonly description?: string;
  read(url: string, ctx?: ToolContext): Promise<ToolResult> | ToolResult;
  write?(
    url: string,
    content: string,
    ctx?: ToolContext,
  ): Promise<ToolResult> | ToolResult;
  /** Optional plain-text accessor allowing `grep` to search virtual resources. */
  readText?(
    url: string,
    ctx?: ToolContext,
  ):
    | Promise<VirtualUrlTextSnapshot | undefined>
    | VirtualUrlTextSnapshot
    | undefined;
}

export interface ReadInspectInput {
  readonly absPath: string;
  readonly displayPath: string;
  readonly ext: string;
  readonly innerPath?: string;
  readonly query?: string;
  readonly rawBuf?: Uint8Array;
  readonly signal?: AbortSignal;
}

export interface ReadFormatInspector {
  readonly id: string;
  readonly label?: string;
  /** Lowercase file extensions handled by this inspector (e.g. `[".ipynb", ".sqlite"]`). */
  readonly extensions?: readonly string[];
  /** Higher priority runs earlier when multiple inspectors match (default `0`). */
  readonly priority?: number;
  canHandle?(input: ReadInspectInput): boolean;
  inspect(
    input: ReadInspectInput,
  ): Promise<ToolResult | undefined> | ToolResult | undefined;
}

export interface MutatedFileRecord {
  readonly absPath: string;
  readonly displayPath: string;
  readonly operation: "create" | "update" | "delete" | "move";
  readonly previousPath?: string;
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly newTag?: string;
}

export interface FileWriteProcessorInput {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly toolName: string;
  readonly files: readonly MutatedFileRecord[];
  readonly signal?: AbortSignal;
}

export interface FileWriteDiagnosticItem {
  readonly path: string;
  readonly line: number;
  readonly column?: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source?: string;
  readonly code?: string | number;
}

export interface FileWriteProcessorResult {
  readonly notes?: readonly string[];
  readonly diagnostics?: readonly FileWriteDiagnosticItem[];
}

export interface FileWriteProcessor {
  readonly id: string;
  readonly label?: string;
  /** Execution time budget in ms (defaults to `1500`; fail-open on timeout/error). */
  readonly timeoutMs?: number;
  process(
    input: FileWriteProcessorInput,
  ): Promise<FileWriteProcessorResult | undefined> | FileWriteProcessorResult | undefined;
}

export interface LspServerSpec {
  readonly id: string;
  readonly label?: string;
  readonly languageId: string;
  /** Lowercase file extensions served by this language server (e.g. `[".py", ".pyi"]`). */
  readonly extensions: readonly string[];
  readonly command: string;
  readonly args?: readonly string[];
  /** Workspace root marker filenames (e.g. `["pyproject.toml", "go.mod"]`). */
  readonly rootMarkers?: readonly string[];
  readonly initializationOptions?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
}

export type HookPhase = "tool.before" | "session.before";
export type HookFailMode = "open" | "closed";

export interface HookInvocation {
  readonly phase: HookPhase;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly toolName?: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly command?: string;
  /**
   * Who issued the call. `"user"` = the human ran it directly (composer `!`, code-block run
   * button, CLI); guards that only constrain agent behaviour must let it through.
   * Omitted = agent tool call.
   */
  readonly actor?: "agent" | "user";
}

export interface HookVerdict {
  readonly allow: boolean;
  readonly reason?: string;
  readonly ruleId?: string;
}

/** Kernel service name of the Core encoding guard. */
export const ENCODING_GUARD_SERVICE = "encoding-guard";

export type EncodingScanMode = "text" | "code";

export type EncodingIssueKind = "replacement-char" | "double-encoded" | "cjk-escape" | "escape-run";

export interface EncodingIssue {
  /** 1-based line number within the scanned text. */
  readonly line: number;
  readonly kind: EncodingIssueKind;
  /** Offending fragment, truncated to 40 chars. */
  readonly fragment: string;
}

/**
 * Detects garbled text before it is written out: Chinese written as `\uXXXX` escapes,
 * UTF-8 double-encoded through Latin-1/CP1252, or U+FFFD. `text` mode is for prose
 * (GitHub titles/bodies); `code` mode tolerates legitimate escapes in source.
 */
export interface EncodingGuardService {
  scan(text: string, mode: EncodingScanMode): readonly EncodingIssue[];
  /** Localized rejection message; `subject` names what was rejected (e.g. "Issue title"). */
  format(issues: readonly EncodingIssue[], subject: string): string;
}

export interface HookHandler {
  readonly id: string;
  readonly label?: string;
  readonly phase: HookPhase;
  readonly failMode?: HookFailMode;
  readonly timeoutMs?: number;
  run(input: HookInvocation): Promise<HookVerdict> | HookVerdict;
}

export type WebSearchRecency = "day" | "week" | "month" | "year";

export type WebSearchAuthMode = "api_key" | "keyless" | "endpoint";

export interface WebSearchSourceItem {
  readonly title: string;
  readonly url: string;
  readonly snippet?: string;
  /** ISO date string or relative age label reported by the upstream engine. */
  readonly publishedDate?: string;
  /** Age in seconds computed from `publishedDate` for consistent relative display. */
  readonly ageSeconds?: number;
  readonly author?: string;
}

/** Backwards-compatible alias for legacy consumers. */
export type WebSearchResultItem = WebSearchSourceItem;

export interface WebSearchCitation {
  readonly title: string;
  readonly url: string;
  readonly citedText?: string;
}

export interface WebSearchUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly searchRequests?: number;
}

export interface WebSearchStructuredTerm {
  readonly text: string;
  readonly phrase?: boolean;
  readonly negated?: boolean;
  readonly group?: number;
}

export interface WebSearchStructuredQuery {
  readonly raw: string;
  readonly text: string;
  readonly terms: readonly WebSearchStructuredTerm[];
  readonly sites: readonly string[];
  readonly excludedSites: readonly string[];
  readonly inUrl: readonly string[];
  readonly excludedInUrl: readonly string[];
  readonly inTitle: readonly string[];
  readonly excludedInTitle: readonly string[];
  readonly filetypes: readonly string[];
  readonly excludedFiletypes: readonly string[];
  readonly after?: string;
  readonly before?: string;
  readonly hasDirectives: boolean;
  readonly hasConstraints: boolean;
}

export interface WebSearchProviderResponse {
  readonly provider?: string;
  readonly authMode?: WebSearchAuthMode;
  /** Optional synthesized prose answer from grounded LLM search providers. */
  readonly answer?: string;
  readonly sources: readonly WebSearchSourceItem[];
  readonly citations?: readonly WebSearchCitation[];
  readonly relatedQuestions?: readonly string[];
  readonly searchQueries?: readonly string[];
  readonly model?: string;
  readonly requestId?: string;
  readonly usage?: WebSearchUsage;
}

export interface WebSearchProviderSearchOptions {
  readonly limit?: number;
  readonly recency?: WebSearchRecency;
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly parsedQuery?: WebSearchStructuredQuery;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface WebSearchProvider {
  readonly id: string;
  readonly label: string;
  /** Optional keychain secret ID (stored via `mira secret set <id>`). */
  readonly secretKey?: string;
  /** Optional environment variable fallback (e.g. `PARALLEL_API_KEY`). */
  readonly envVar?: string;
  /** True when the provider can run without an API key via a public endpoint. */
  readonly supportsKeyless?: boolean;
  /** True when the provider requires a base URL endpoint (e.g. self-hosted SearXNG). */
  readonly requiresEndpoint?: boolean;
  /** True when reserved for domain-scoped vertical queries unless explicitly selected. */
  readonly verticalOnly?: boolean;
  /** Lower numbers run earlier in the automatic fallback chain (default `100`). */
  readonly priority?: number;
  search(
    query: string,
    opts: WebSearchProviderSearchOptions,
  ): Promise<WebSearchProviderResponse | readonly WebSearchSourceItem[]>;
}

export interface WebSearchFailureDetail {
  readonly provider: string;
  readonly label: string;
  readonly reason: string;
  readonly status?: number;
}

export interface WebSearchToolDetails {
  readonly query: string;
  readonly provider: string;
  readonly providerLabel: string;
  readonly authMode?: WebSearchAuthMode;
  readonly answer?: string;
  readonly sources: readonly WebSearchSourceItem[];
  readonly citations?: readonly WebSearchCitation[];
  readonly relatedQuestions?: readonly string[];
  readonly model?: string;
  readonly requestId?: string;
  readonly usage?: WebSearchUsage;
  readonly failures?: readonly WebSearchFailureDetail[];
  readonly notes?: readonly string[];
  readonly error?: string;
}
