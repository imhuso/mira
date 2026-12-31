import type { BuiltinColorThemeId } from "./skin.ts";

export interface UiCommand<TPayload = unknown> {
  readonly name: string;
  readonly payload: TPayload;
}

export interface UiQuery<TParams = unknown> {
  readonly name: string;
  readonly params?: TParams;
}

export interface UiEvent<TPayload = unknown> {
  readonly seq?: number;
  readonly topic: string;
  readonly timestamp: number;
  readonly payload: TPayload;
}

export type UiUnsubscribe = () => void;

export interface UiClient {
  dispatch<TPayload = unknown, TResult = unknown>(
    command: UiCommand<TPayload>,
  ): Promise<TResult>;
  query<TParams = unknown, TResult = unknown>(
    query: UiQuery<TParams>,
  ): Promise<TResult>;
  subscribe<TPayload = unknown>(
    topic: string,
    handler: (event: UiEvent<TPayload>) => void,
  ): UiUnsubscribe;
}

export type UiSlotKind =
  | "ui.page"
  | "ui.panel"
  | "ui.status"
  | "ui.menu"
  | "ui.composer.top";

export const UI_PAGE_CONTRIBUTION_POINT = "ui.page";
export const UI_PANEL_CONTRIBUTION_POINT = "ui.panel";
export const UI_MENU_CONTRIBUTION_POINT = "ui.menu";
export const UI_COMPOSER_TOP_CONTRIBUTION_POINT = "ui.composer.top";
export const COMPOSER_COMPLETION_CONTRIBUTION_POINT = "composer.completion";

/** Suggests the rest of what is being typed. Asked on every keystroke, so it must answer fast. */
export interface ComposerCompletionProvider {
  readonly id: string;
  /**
   * Learn from prompts the user sent: the recent history in batches, oldest first,
   * before the first `complete`, then each new prompt. Prompts excluded from the history never arrive here.
   */
  learn?(prompts: readonly ComposerCompletionPrompt[]): void;
  /** The characters to insert after `before` (the text up to the caret), or null for none. */
  complete(before: string): string | null | Promise<string | null>;
}

export interface ComposerCompletionPrompt {
  readonly text: string;
  /** How often it was sent. */
  readonly count: number;
}

export interface ComposerCompletionResult {
  readonly suffix: string | null;
}

export interface UiSlotContribution {
  readonly id: string;
  readonly slot: UiSlotKind;
  readonly title: string;
  readonly description?: string;
  readonly order?: number;
  readonly icon?: string;
  readonly pluginId?: string;
  readonly command?: StatusItemCommand;
}

export const UI_BANNER_UPDATED_TOPIC = "ui.banner.updated";

export type UiBannerItemStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "interrupted"
  | "skipped";

export interface UiBannerItem {
  readonly id: string;
  readonly label: string;
  readonly status: UiBannerItemStatus;
  readonly completed?: number;
  readonly total?: number;
}

export interface UiBannerGroup {
  readonly id: string;
  readonly label?: string;
  readonly items: readonly UiBannerItem[];
}

export interface UiBannerAction {
  readonly label: string;
  readonly icon: "open" | "close";
  /** Registered Core command to run; takes precedence over `navigate`. */
  readonly command?: StatusItemCommand;
  readonly navigate?: PluginNavigateTarget;
}

/** Fixed-height progress/status banner shown above the conversation. Text is already localized. */
export interface UiBanner {
  readonly title: string;
  readonly detail?: string;
  readonly status: "running" | "warning" | "error" | "done";
  /** Short highlighted remark, e.g. how long progress has stalled. */
  readonly note?: string;
  readonly completed?: number;
  readonly total?: number;
  readonly groups?: readonly UiBannerGroup[];
  readonly error?: string;
  readonly logTail?: readonly string[];
  readonly action?: UiBannerAction;
}

export interface UiBannerContext {
  /** Root session of the thread being viewed. */
  readonly sessionId?: string;
  readonly language: UiLanguage;
}

/** `ui.composer.top` contribution. Return `null` to hide the banner. */
export interface UiBannerContribution extends UiSlotContribution {
  readonly slot: "ui.composer.top";
  readonly provide: (
    ctx: UiBannerContext,
  ) => UiBanner | null | undefined | Promise<UiBanner | null | undefined>;
}

export interface UiBannerEntry {
  readonly id: string;
  readonly pluginId: string;
  readonly banner: UiBanner;
}

/**
 * Semantic string format for command input parameters.
 * - `"local-path"`: local filesystem file/directory path; CLI resolves relative and `~` paths against the caller's cwd.
 * - `"local-path-or-id"`: either a resource ID or a local path; CLI resolves only values that explicitly look like relative/home paths.
 * - `"repo-relative-path"`: path relative to a repository/workspace root; CLI does not resolve against caller cwd.
 * - `"non-local-path"`: explicit opt-out for path-like parameter names (`cwd`, `*Path`, `*Dir`) that are not local filesystem paths.
 * - `"model-ref"`: model reference `provider/model[:effort]`; form UIs render the model + thinking-effort picker.
 * - `"permission-mode"`: session permission mode (`review | default | auto | turbo`); form UIs render the permission picker.
 * - `"multiline"`: free text that may span lines; form UIs render a textarea.
 */
export type JsonSchemaStringFormat =
  | "local-path"
  | "local-path-or-id"
  | "repo-relative-path"
  | "non-local-path"
  | "model-ref"
  | "permission-mode"
  | "multiline"
  | (string & {});

/**
 * Zero-dependency JSON Schema subset used to describe command inputs and outputs
 * for RPC validation, CLI argument parsing/--help generation, and command palettes.
 */
export interface JsonSchema {
  readonly type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  readonly format?: JsonSchemaStringFormat;
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly enum?: readonly (string | number | boolean)[];
  readonly default?: unknown;
  readonly additionalProperties?: boolean | JsonSchema;
}

export type CommandKind = "command" | "query";

export interface CommandMetadata {
  /** Canonical dot-separated id: `<domain>.<action>`, e.g. `session.prompt`. */
  readonly id: string;
  readonly domain: string;
  readonly action: string;
  /** Optional CLI action aliases (e.g. "model" for "setModel"). */
  readonly aliases?: readonly string[];
  readonly description: string;
  readonly kind?: CommandKind;
  /** Optional ordered parameter names accepted positionally in CLI. */
  readonly positionalArgs?: readonly string[];
  /** When true, the CLI injects the caller shell's `process.cwd()` into `cwd` if omitted. */
  readonly cwdFromShell?: boolean;
  readonly inputSchema: JsonSchema;
  readonly outputSchema?: JsonSchema;
  /** Whether the current caller has permission to invoke this command. */
  readonly allowed?: boolean;
  /**
   * The command can be chosen as an automation "command" action. Such commands report the
   * sessions they start via {@link AutomationCommandActionResult} so Core can enforce
   * per-automation concurrency regardless of which plugin provides them.
   */
  readonly automationAction?: boolean;
  /**
   * Input field names that bypass a safeguard enforced by this command (for example skipping
   * prerequisite or claim checks). Automated rule engines refuse actions that set any of them.
   */
  readonly safeguardOverrides?: readonly string[];
  /**
   * Interactive UIs ask for confirmation before they run the command; the CLI and RPC behavior is
   * unchanged. Set it when the effects are hard to undo (it deletes, clears, resets or stops
   * something, or starts work that cannot be taken back), and when it lowers protection or widens
   * access, even if it can be switched back.
   */
  readonly destructive?: boolean;
}

export interface CommandDefinition<TInput = Record<string, unknown>, TOutput = unknown>
  extends CommandMetadata {
  readonly handler: (
    input: TInput,
    caller?: CallerContext,
  ) => TOutput | Promise<TOutput>;
}

export interface CommandRegistry {
  list(): readonly CommandMetadata[];
  get(id: string): CommandDefinition | undefined;
  has(id: string): boolean;
}

export const COMMAND_CONTRIBUTION_POINT = "command";
export const STATUS_CONTRIBUTION_POINT = "ui.status";

export type StatusItemGroup = "left" | "center" | "right";

export type StatusItemTone = "default" | "warning" | "danger";

export type StatusLinePreset = "minimal" | "default" | "full" | "custom";

export interface StatusItemCommand {
  readonly id: string;
  readonly input?: unknown;
}

export type StatusProgressSegmentTone =
  | "system"
  | "tools"
  | "files"
  | "toolResults"
  | "conversation";

export interface StatusProgressSegment {
  readonly id: string;
  readonly label: string;
  /** Fraction of total window (0..1). */
  readonly ratio: number;
  readonly tone: StatusProgressSegmentTone;
}

export interface StatusItemMenuItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly command: StatusItemCommand;
}

/**
 * Structured timing anchor for `session.time` so clients can tick elapsed
 * active/session seconds smoothly at 1 Hz without polling or broadcasting
 * full backend snapshots every second.
 */
export interface StatusItemTiming {
  /** Cumulative active duration in ms across completed turns at snapshot time. */
  readonly baseActiveMs: number;
  /** Epoch ms when the currently active turn began (`undefined` when idle). */
  readonly turnStartedAt?: number;
  /** Epoch ms when the session was created (for wall-clock session age). */
  readonly sessionCreatedAt: number;
}

/**
 * Data-driven status line entry contributed by built-in services or plugins
 * via the `ui.status` contribution point.
 */
export interface StatusItem {
  readonly id: string;
  readonly group: StatusItemGroup;
  readonly priority: number;
  readonly text: string;
  readonly icon?: string;
  readonly tooltip?: string;
  readonly tone?: StatusItemTone;
  /** 0..1 ratio (used by `session.context` and `session.cache`). */
  readonly progress?: number;
  /** Optional segmented breakdown for multi-category progress bars. */
  readonly segments?: readonly StatusProgressSegment[];
  /** Optional live timing anchor (`session.time`). */
  readonly timing?: StatusItemTiming;
  /** Optional structured teammate counts for `team.agents`. */
  readonly agentCounts?: {
    readonly running: number;
    readonly waitingApproval: number;
    readonly queued: number;
    readonly total: number;
  };
  /** Optional registered Core command triggered on click. */
  readonly command?: StatusItemCommand;
  /** Optional dropdown menu entries shown on click (e.g. context shake / compact). */
  readonly menu?: readonly StatusItemMenuItem[];
}

export type StatusUsageDisplayMode = "used" | "remaining";

export interface StatusLineConfig {
  readonly enabled: boolean;
  readonly preset: StatusLinePreset;
  readonly hidden: readonly string[];
  readonly leftOrder?: readonly string[];
  readonly centerOrder?: readonly string[];
  readonly rightOrder?: readonly string[];
  /** Whether `session.usage` displays used percentage (default) or remaining percentage. */
  readonly usageDisplay?: StatusUsageDisplayMode;
}

export interface StatusSnapshot {
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly preset: StatusLinePreset;
  readonly hidden: readonly string[];
  readonly leftOrder?: readonly string[];
  readonly centerOrder?: readonly string[];
  readonly rightOrder?: readonly string[];
  readonly usageDisplay?: StatusUsageDisplayMode;
  readonly items: readonly StatusItem[];
  readonly updatedAt: number;
}

export interface StatusContributorContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly runtimeId: string;
}

export interface StatusItemContributor {
  readonly id: string;
  provide(
    ctx: StatusContributorContext,
  ):
    | StatusItem
    | readonly StatusItem[]
    | null
    | undefined
    | Promise<StatusItem | readonly StatusItem[] | null | undefined>;
}

export type ThemeMode = "system" | "dark" | "light";

export * from "./skin.ts";

export interface BuiltinThemeDescriptor {
  readonly id: BuiltinColorThemeId;
  readonly name: string;
  readonly description: string;
}

export type UiFontPresetId =
  | "system"
  | "pingfang"
  | "inter"
  | "rounded"
  | "serif"
  | "mono";

export type CodeFontPresetId =
  | "system"
  | "follow"
  | "jetbrains-mono"
  | "fira-code"
  | "cascadia-code"
  | "menlo";

export interface BuiltinFontDescriptor<TId extends string = string> {
  readonly id: TId;
  readonly name: string;
  readonly description: string;
  readonly stack: string;
}

export type PowerState = "idle" | "holding" | "grace";

export type PowerChangeReason =
  | "init"
  | "busy"
  | "idle"
  | "grace"
  | "grace-expired"
  | "max-hold"
  | "config"
  | "unsupported";

export interface PowerConfig {
  readonly keepRunning: boolean;
  readonly preventSleep: boolean;
  readonly graceSeconds: number;
  readonly maxHoldMinutes: number;
}

export interface PowerConfigPatch {
  readonly keepRunning?: boolean;
  readonly preventSleep?: boolean;
  readonly graceSeconds?: number;
  readonly maxHoldMinutes?: number;
}

export interface PowerStatusSnapshot {
  readonly config: PowerConfig;
  readonly state: PowerState;
  readonly graceRemainingSeconds: number;
  readonly heldSeconds: number;
  readonly graceEndsAt?: number;
  readonly holdStartedAt?: number;
  readonly supported: boolean;
  readonly unsupportedReason?: string;
  readonly maxHoldReached: boolean;
  readonly reason?: PowerChangeReason;
  readonly updatedAt: number;
}

export interface AutostartConfig {
  readonly enabled: boolean;
  readonly minimized: boolean;
}

export interface AutostartConfigPatch {
  readonly enabled?: boolean;
  readonly minimized?: boolean;
}

/** Desktop app launch-at-login status (`autostart.get` / `autostart.set`). */
export interface AutostartStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly config: AutostartConfig;
  readonly manifestPath?: string;
  readonly targetPath?: string;
  readonly unsupportedReason?: string;
}

/** Terminal `mira` command shim status (`cli.status`). */
export interface CliShimStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly linkPath: string;
  readonly target?: string;
  readonly conflict?: string;
  readonly pathConfigured: boolean;
  readonly autoInstall: boolean;
}

/** Resident background Core hosting mode (`daemon.status`). */
export type DaemonMode = "launchd" | "sidecar" | "foreground";

/** Pending self-upgrade observation window metadata (`daemon.status` / `daemon.versions`). */
export interface DaemonPendingUpgradeInfo {
  readonly from: string;
  readonly fromVersion: string;
  readonly to: string;
  readonly toVersion: string;
  readonly startedAt: string;
  readonly deadline: string;
}

/** Stored Core binary version entry under `<MIRA_HOME>/core/versions/` (`daemon.versions`). */
export interface DaemonVersionEntry {
  readonly id: string;
  readonly version: string;
  readonly commit?: string;
  readonly current: boolean;
  readonly previous: boolean;
  readonly installedAt: string;
  readonly binaryPath: string;
}

/** Result returned by `daemon.versions` (`mira daemon versions`). */
export interface DaemonVersionsResult {
  readonly current: string | null;
  readonly previous: string | null;
  readonly pendingUpgrade: DaemonPendingUpgradeInfo | null;
  readonly versions: readonly DaemonVersionEntry[];
}

/** Result returned by `daemon.upgrade` (`mira daemon upgrade --from <bin|app>`). */
export interface DaemonUpgradeResult {
  readonly upgrading: boolean;
  readonly from: string | null;
  readonly to: string;
  readonly toVersion: string;
  readonly waitedForIdle: boolean;
  readonly pid?: number | null;
}

/** Result returned by `daemon.rollback` (`mira daemon rollback`). */
export interface DaemonRollbackResult {
  readonly rollingBack: boolean;
  readonly from: string | null;
  readonly to: string;
  readonly toVersion: string;
  readonly pid?: number | null;
}

/** Resident background Core service status (`daemon.status`). */
export interface DaemonStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  readonly mode: DaemonMode;
  readonly version: string;
  readonly commit?: string;
  readonly startedAt: string | null;
  readonly logPath: string;
  readonly currentVersionId?: string | null;
  readonly previousVersionId?: string | null;
  readonly pendingUpgrade?: DaemonPendingUpgradeInfo | null;
  /** True when a sidecar install handoff, upgrade, or `--when-idle` restart is waiting for running sessions to finish. */
  readonly pendingRestart?: boolean;
}

/** Result returned by `daemon.restart` (`mira daemon restart [--when-idle]`). */
export interface DaemonRestartResult {
  readonly restarting: boolean;
  readonly previousPid: number | null;
  readonly pid?: number | null;
  readonly mode: DaemonMode;
  readonly waitedForIdle: boolean;
}

export type UpdateChannel = "stable" | "beta";

export type UpdateErrorCode =
  | "unsupported"
  | "busy"
  | "restart-required"
  | "network"
  | "rate-limited"
  | "no-release"
  | "downgrade"
  | "verification-failed"
  | "install-failed"
  | "self-check-failed"
  | "self-check-timeout"
  | "rolled-back";

/** The release an update check found, when it differs from the running version. */
export interface UpdateInfo {
  readonly version: string;
  readonly url: string;
  /** Older than the running version; installing it needs explicit confirmation. */
  readonly downgrade: boolean;
}

/** Online update state (`update.status`, topic `update.changed`). */
export interface UpdateStatus {
  /** False for dev runs, other platforms, and Mira homes other than the default one. */
  readonly supported: boolean;
  readonly currentVersion: string;
  readonly channel: UpdateChannel;
  /** Whether Mira looks for a new version by itself. */
  readonly autoCheck: boolean;
  readonly phase:
    | "idle"
    | "checking"
    | "downloading"
    | "installing"
    /** Checking that the new version starts; the current one keeps working. */
    | "verifying"
    /** The new version is ready; Core restarts once running turns finish or time out. */
    | "switching"
    | "restart-required";
  /** How the desktop app finishes a `restart-required` update; defaults to `"reopen"`. */
  readonly restartMode?: "reopen" | "quit";
  /** Download progress in bytes. */
  readonly progress?: { readonly received: number; readonly total: number };
  readonly available?: UpdateInfo;
  readonly lastCheckedAt?: string;
  readonly error?: { readonly code: UpdateErrorCode; readonly message: string };
}

// ---------------------------------------------------------------------------
// Application-Layer Plugin System: Declarative Views & Messaging Channels
// ---------------------------------------------------------------------------

/** Resolved interface language (`system` is already mapped to a concrete language). */
export type UiLanguage = "zh" | "en";

export type PluginTone = "default" | "brand" | "success" | "warning" | "danger";

export interface PluginBadge {
  readonly label: string;
  readonly tone?: PluginTone;
}

export type KeybindingActionId =
  | "newSession"
  | "openFolder"
  | "commandPalette"
  | "shortcutsHelp"
  | "sessionSwitcher"
  | "recentSession"
  | "historySearch"
  | "toggleSidebar"
  | "toggleInspector"
  | "locateActiveSession"
  | "agentHub"
  | "openGithubIssues"
  | "modelPicker"
  | "cycleEffort"
  | "cyclePermission"
  | "openSettings"
  | "quickStartWork"
  | "archiveSession"
  | "pinSession"
  | "toggleStreamDetail"
  | "quoteSelection";

export type KeybindingsMap = Readonly<Partial<Record<KeybindingActionId, string>>>;

export interface ShortcutBindingView {
  readonly action: KeybindingActionId;
  readonly binding: string;
  readonly defaultBinding: string;
  readonly customized: boolean;
}

export type PluginLaunchPromptMode = "minimal" | "full";

export interface PluginLaunchSelectOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface PluginLaunchSelectField {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  readonly defaultValue?: string;
  readonly options: readonly PluginLaunchSelectOption[];
  readonly showInConfigure?: boolean;
}

export interface PluginActionLaunchOptions {
  readonly title?: string;
  readonly mode?: "launch" | "configure";
  readonly sessionId?: string;
  readonly currentModel?: string;
  readonly currentThinkingLevel?: string;
  readonly defaultTeamMode?: boolean;
  readonly defaultWorktree?: boolean;
  readonly worktreeLocked?: boolean;
  readonly hideBranchInput?: boolean;
  readonly activeWorktreeBranch?: string;
  readonly defaultBranch?: string;
  readonly defaultPermissionMode?: string;
  readonly defaultPromptMode?: PluginLaunchPromptMode;
  readonly minimalPromptLabel?: string;
  readonly extraFields?: readonly PluginLaunchSelectField[];
  readonly allowRestart?: boolean;
  readonly restartActionId?: string;
  readonly confirmLabel?: string;
}

export interface PluginAction {
  readonly id: string;
  readonly label: string;
  readonly tooltip?: string;
  readonly icon?: string;
  readonly iconOnly?: boolean;
  readonly variant?: "primary" | "default" | "ghost" | "danger";
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly launchOptions?: PluginActionLaunchOptions;
  readonly confirm?: {
    readonly title: string;
    readonly description?: string;
    readonly confirmLabel?: string;
  };
  /** Suppress success notification toast (useful for silent detail hydration). */
  readonly silent?: boolean;
  readonly disabled?: boolean;
}

export interface PluginFilterOption {
  readonly value: string;
  readonly label: string;
  readonly count?: number;
}

export interface PluginFilterBar {
  readonly searchPlaceholder?: string;
  readonly tabs?: readonly PluginFilterOption[];
  readonly activeTab?: string;
}

export interface PluginStatItem {
  readonly label: string;
  readonly value: string | number;
  readonly tone?: PluginTone;
  readonly hint?: string;
}

export type PluginListItemStatusIcon =
  | "open"
  | "in_progress"
  | "done"
  | "paused"
  | "closed";

export interface PluginCommentItem {
  readonly id: string;
  readonly author: string;
  readonly timestamp?: string;
  readonly badge?: string;
  readonly body: string;
  readonly url?: string;
}

export interface PluginListItem {
  readonly id: string;
  readonly numberBadge?: string;
  readonly statusTone?: PluginTone;
  readonly statusIcon?: PluginListItemStatusIcon;
  readonly statusLabel?: string;
  readonly statusPulse?: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly description?: string;
  readonly meta?: string;
  readonly commentCount?: number;
  readonly url?: string;
  readonly badges?: readonly PluginBadge[];
  readonly actions?: readonly PluginAction[];
  readonly detailSubtitle?: string;
  readonly detailBadges?: readonly PluginBadge[];
  readonly detail?: readonly PluginViewBlock[];
  readonly detailActions?: readonly PluginAction[];
  /** Optional background action invoked automatically when opening item detail. */
  readonly onSelectAction?: PluginAction;
  /** Whether this item can be checked when the parent list enables bulk selection (default true). */
  readonly selectable?: boolean;
}

export interface PluginTableColumn {
  readonly key: string;
  readonly label: string;
  readonly align?: "left" | "right";
}

export interface PluginTableRow {
  readonly id: string;
  readonly cells: Readonly<Record<string, string | number | boolean | null>>;
  readonly actions?: readonly PluginAction[];
}

export type PluginFormFieldKind =
  | "text"
  | "textarea"
  | "select"
  | "boolean"
  | "number"
  | "workspace";

export interface PluginFormField {
  readonly name: string;
  readonly label: string;
  readonly kind: PluginFormFieldKind;
  readonly placeholder?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly defaultValue?: unknown;
  readonly options?: readonly PluginFilterOption[];
}

export interface PluginKeyValueEntry {
  readonly label: string;
  readonly value: string;
  readonly tone?: PluginTone;
  readonly mono?: boolean;
  readonly url?: string;
}

export type PluginViewBlock =
  | {
      readonly type: "stats";
      readonly items: readonly PluginStatItem[];
    }
  | {
      readonly type: "notice";
      readonly tone: PluginTone;
      readonly title?: string;
      readonly message: string;
      readonly actions?: readonly PluginAction[];
    }
  | {
      readonly type: "list";
      readonly title?: string;
      readonly emptyMessage?: string;
      readonly items: readonly PluginListItem[];
      /** Enable optional multi-select mode on this list block. */
      readonly selectable?: boolean;
      /** Actions shown in the floating selection bar once rows are checked (row checkbox reveals on hover). */
      readonly bulkActions?: readonly PluginAction[];
    }
  | {
      readonly type: "table";
      readonly title?: string;
      readonly emptyMessage?: string;
      readonly columns: readonly PluginTableColumn[];
      readonly rows: readonly PluginTableRow[];
    }
  | {
      readonly type: "markdown";
      readonly title?: string;
      readonly emptyMessage?: string;
      readonly content: string;
    }
  | {
      readonly type: "command";
      readonly title?: string;
      readonly description?: string;
      readonly command: string;
      /** Shell language label for display and prompt stripping (defaults to "bash"). */
      readonly lang?: string;
      /** Optional working directory override when running the command. */
      readonly cwd?: string;
    }
  | {
      readonly type: "comments";
      readonly title?: string;
      readonly emptyMessage?: string;
      readonly loading?: boolean;
      readonly actions?: readonly PluginAction[];
      readonly items: readonly PluginCommentItem[];
    }
  | {
      readonly type: "form";
      readonly id: string;
      readonly title?: string;
      readonly description?: string;
      readonly submitActionId: string;
      readonly submitLabel?: string;
      readonly fields: readonly PluginFormField[];
    }
  | {
      readonly type: "key-value";
      readonly title?: string;
      readonly entries: readonly PluginKeyValueEntry[];
    }
  | {
      readonly type: "empty";
      readonly title: string;
      readonly description?: string;
      readonly icon?: string;
      readonly actions?: readonly PluginAction[];
    };

export interface PluginViewDocument {
  readonly title: string;
  readonly subtitle?: string;
  readonly externalUrl?: string;
  readonly updatedAt?: number;
  readonly headerActions?: readonly PluginAction[];
  readonly filters?: PluginFilterBar;
  readonly blocks: readonly PluginViewBlock[];
}

export interface SessionSourceBinding {
  readonly pluginId: string;
  readonly pageId: string;
  readonly itemId: string;
  readonly kind: string;
  readonly repo?: string;
  readonly number?: number;
  readonly label: string;
  readonly title?: string;
  readonly url?: string;
  readonly workStatus?: "open" | "in_progress" | "done";
  readonly mode?: "work" | "triage";
}

export type SessionPullRequestState = "open" | "draft" | "merged" | "closed";

export interface SessionPullRequestLink {
  readonly number: number;
  readonly url: string;
  readonly title?: string;
  readonly state: SessionPullRequestState;
  readonly repo?: string;
  readonly branch?: string;
  readonly issueNumbers?: readonly number[];
  readonly updatedAt?: number;
}

export interface PluginViewContext {
  readonly query?: string;
  readonly filter?: string;
  readonly workspaceCwd?: string;
  readonly activeSessionId?: string;
  /** RPC caller context forwarded by Core for user-only page action guards. */
  readonly caller?: CallerContext;
  /** Invoker session ID injected by CLI inside agent shells. */
  readonly invokerSessionId?: string;
}

export type SessionInspectorTargetTab = "review" | "overview";

export type PluginNavigateTarget =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly cwd?: string;
      /** Optional 0-based user turn index to scroll into view. */
      readonly turn?: number;
      /** Optional right inspector tab to activate ("review" | "overview"). */
      readonly tab?: SessionInspectorTargetTab;
      /** Optional workspace-relative or absolute file path to open in the right pane. */
      readonly file?: string;
      /** Optional 1-based start line when `file` is specified. */
      readonly line?: number;
      /** Optional 1-based end line when `file` is specified. */
      readonly endLine?: number;
    }
  | {
      readonly kind: "workspace";
      readonly cwd: string;
    }
  | {
      readonly kind: "new-session";
      readonly cwd?: string;
      /** Pre-fills the composer draft text only; never auto-submits. */
      readonly prompt?: string;
      readonly title?: string;
    }
  | {
      readonly kind: "page";
      readonly pageId: string;
      readonly itemId?: string;
      readonly filter?: string;
      readonly cwd?: string;
    }
  | { readonly kind: "plugin-settings"; readonly pluginId: string }
  | { readonly kind: "settings"; readonly section?: string }
  | { readonly kind: "url"; readonly url: string };

export interface PluginActionResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly tone?: PluginTone;
  readonly refresh?: boolean;
  readonly navigate?: PluginNavigateTarget;
  readonly data?: unknown;
}

export type PluginPageScope = "global" | "project";

export interface PluginPageSummary {
  readonly id: string;
  readonly pluginId: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: string;
  readonly badge?: string;
  readonly scope: PluginPageScope;
  readonly order: number;
}

export interface PluginPageContribution extends UiSlotContribution {
  readonly slot: "ui.page";
  readonly scope?: PluginPageScope;
  readonly badge?: string | (() => string | undefined);
  readonly render: (
    ctx: PluginViewContext,
  ) => PluginViewDocument | Promise<PluginViewDocument>;
  readonly onAction?: (
    actionId: string,
    payload: Readonly<Record<string, unknown>>,
    ctx: PluginViewContext,
  ) => PluginActionResult | Promise<PluginActionResult>;
}

export const PLUGIN_VIEW_UPDATED_TOPIC = "plugin.view.updated";
export const PLUGIN_NOTIFICATION_TOPIC = "plugin.notification";
export const NOTIFICATION_LOG_CHANGED_TOPIC = "notification.log.changed";
export const UI_CONTENT_CONTRIBUTION_POINT = "ui.content";
export const UI_CONTENT_UPDATED_TOPIC = "ui.content.updated";

export type ContentRenderSurface = "link" | "inlineCode" | "text";

/**
 * Serializable inline content pattern rule contributed by a plugin (`ui.content`).
 * Evaluated synchronously in L5 during streaming (zero IPC latency, zero layout shift).
 * Positional (`$1`, `$2`, ...) or named (`$<repo>`) RegExp capture groups can be
 * interpolated into template fields.
 */
export interface ContentPatternRule {
  readonly id: string;
  /** Rendering surfaces intercepted by this rule (`link`, `inlineCode`, `text`). */
  readonly surfaces: readonly ContentRenderSurface[];
  /** JavaScript RegExp source string (compiled once on sync). */
  readonly pattern: string;
  /** Optional RegExp flags (e.g. `"i"`). */
  readonly flags?: string;
  /** Evaluation priority (lower runs first; default 100). */
  readonly order?: number;
  /** Semantic icon identifier (e.g. `"github"`, `"git-pull-request"`, `"circle-dot"`, `"git-commit"`, `"tag"`). */
  readonly icon: string;
  /** Optional tone hint for icon/chip accent. */
  readonly tone?: PluginTone;
  /** Visual density: `"chip"` (compact pill, default) or `"inline"` (prose link with leading icon). */
  readonly presentation?: "chip" | "inline";
  /**
   * Primary label template interpolated with regex capture groups.
   * For `link` rules, applied when the anchor text is a bare URL/raw reference or `replaceCustomLabel` is true.
   */
  readonly labelTemplate: string;
  /**
   * Optional shorter label template used when `repoMatchGroup` matches the active workspace's repository slug
   * (e.g. `PR #$3` instead of `$1/$2#$3` when `$1/$2` matches current repo).
   */
  readonly sameRepoLabelTemplate?: string;
  /** Capture group name or 1-based index holding `owner/repo` for same-repo compaction. */
  readonly repoMatchGroup?: string;
  /** Whether to replace custom Markdown `[label](url)` text with `labelTemplate` (default false). */
  readonly replaceCustomLabel?: boolean;
  /** Optional secondary badge template (e.g. short commit SHA or kind tag). */
  readonly badgeTemplate?: string;
  /** Target external URL template when clicked (defaults to matched `href` for `link` rules). */
  readonly hrefTemplate?: string;
  /**
   * Optional `mira://...` deep link template (e.g. `mira://page/github.issues?item=$3`)
   * used when `repoMatchGroup` matches the active workspace's repository (Cmd/Ctrl+Click still opens external URL).
   */
  readonly sameRepoDeepLinkTemplate?: string;
  /** Optional entity key template passed to `resolveEntity` on hover (e.g. `pr:$1/$2#$3` or `issue:$1/$2#$3`). */
  readonly entityKeyTemplate?: string;
  /** Optional fallback tooltip template shown before async entity resolution completes. */
  readonly tooltipTemplate?: string;
}

export interface ContentFenceRuleSummary {
  readonly lang: string;
  readonly title?: string;
  readonly icon?: string;
  readonly order?: number;
}

export interface ContentEntityPreview {
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: string;
  readonly statusLabel?: string;
  readonly statusTone?: PluginTone;
  readonly badges?: readonly PluginBadge[];
  readonly description?: string;
  readonly url?: string;
  readonly deepLink?: string;
}

export interface ContentResolveContext {
  readonly workspaceCwd?: string;
  readonly activeSessionId?: string;
}

export interface ContentFenceRenderResult {
  readonly pluginId: string;
  readonly lang: string;
  readonly title?: string;
  readonly icon?: string;
  readonly blocks: readonly PluginViewBlock[];
}

export interface ContentContributionDescriptor {
  readonly id: string;
  readonly pluginId: string;
  readonly order: number;
  readonly patterns: readonly ContentPatternRule[];
  readonly fences: readonly ContentFenceRuleSummary[];
  readonly hasEntityResolver: boolean;
}

export interface ContentFenceContributor {
  readonly lang: string;
  readonly title?: string;
  readonly icon?: string;
  readonly order?: number;
  render(
    code: string,
    ctx: ContentResolveContext,
  ): readonly PluginViewBlock[] | null | Promise<readonly PluginViewBlock[] | null>;
}

export interface ContentContribution {
  readonly id: string;
  readonly pluginId?: string;
  readonly order?: number;
  readonly patterns?: readonly ContentPatternRule[];
  readonly fences?: readonly ContentFenceContributor[];
  resolveEntity?(
    entityKey: string,
    ctx: ContentResolveContext,
  ): ContentEntityPreview | null | Promise<ContentEntityPreview | null>;
}

export interface PluginNotificationPayload {
  readonly pluginId: string;
  readonly title?: string;
  readonly message: string;
  readonly tone?: PluginTone;
  readonly navigate?: PluginNavigateTarget;
  readonly timestamp: number;
  /**
   * Optional stable reason code (e.g. `team.agentStalled`). When present, UIs render
   * localized copy from the code + `params` instead of `title` / `message`
   * (which stay as the external-channel fallback text).
   */
  readonly code?: string;
  readonly params?: Readonly<Record<string, string | number>>;
  /**
   * When set, the desktop also raises one OS system notification of this event type
   * (subject to the user's notification settings). Producers own the decision, so the
   * UI never promotes notices on its own.
   */
  readonly systemEvent?: NotificationEventType;
}

// ---------------------------------------------------------------------------
// Messaging Channels (Telegram, Slack, Discord, Feishu, etc.)
// ---------------------------------------------------------------------------

/** Present while an enabled plugin turns the Core secretary on; Core owns the implementation. */
export const SECRETARY_CONTRIBUTION_POINT = "secretary";

export interface SecretaryContribution {
  readonly id: string;
}

/** Fields every `secretary.status` / `secretary.get` result carries, also while disabled. */
export interface SecretaryStatusView {
  readonly enabled: boolean;
}

/**
 * Credential step a channel needs before it can connect, in the UI language.
 * The desktop app renders it; the secret is only ever passed to `saveCommand`.
 */
export interface ChannelSetupView {
  readonly configured: boolean;
  /** Field label, e.g. "Bot Token". */
  readonly label: string;
  readonly guide?: string;
  readonly placeholder?: string;
  /** Registered command receiving `{ apiKey: string }`; resolves to `{ ok, message? }`. */
  readonly saveCommand: string;
  /** Registered command that removes the stored credential. */
  readonly clearCommand?: string;
}

export const CHANNEL_CONTRIBUTION_POINT = "channel";
export const CHANNEL_UPDATED_TOPIC = "channel.updated";
export const CHANNEL_MESSAGE_INBOUND_TOPIC = "channel.message.inbound";
export const CHANNEL_MESSAGE_OUTBOUND_TOPIC = "channel.message.outbound";

export type ChannelConnectionState =
  | "connected"
  | "connecting"
  | "disconnected"
  | "error";

export interface ChannelStatus {
  readonly state: ChannelConnectionState;
  readonly account?: string;
  readonly error?: string;
  readonly updatedAt?: number;
  /** True when credentials/session expired and user must re-authenticate (e.g. QR re-scan). */
  readonly reauthRequired?: boolean;
  /** Optional reachability state for `proactive: false` channels. */
  readonly pushReachable?: boolean;
  /** User-facing recovery hint when proactive push is unreachable. */
  readonly pushHint?: string;
}

export interface ChannelCapabilities {
  /** Supports interactive inline buttons & callback actions. */
  readonly buttons: boolean;
  /** Supports unsolicited proactive push without requiring a recent inbound context token. */
  readonly proactive: boolean;
  /** A group can be bound for the first time with a code. Derived by Core from `groupBinding`. */
  readonly groupBind?: boolean;
  /**
   * Renders text sent or edited with `format: "markdown"`: paragraphs, lists, bold, inline code,
   * code blocks and links. Raw HTML in it must be shown literally. Without this, Core sends
   * readable plain text only.
   */
  readonly markdown?: boolean;
}

export interface ChannelCardAction {
  readonly id: string;
  readonly label: string;
  readonly style?: "primary" | "danger" | "default";
}

export interface ChannelActionCard {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly actions: readonly ChannelCardAction[];
  readonly deepLink?: string;
}

/**
 * Platform-neutral routing lane for outbound IM traffic. Channels that can split one
 * conversation into sub-threads (e.g. forum topics) map each lane to its own thread; channels that
 * cannot simply ignore it and keep the single-conversation behavior.
 */
export type ChannelLane = "decision" | "secretary" | "activity";

export const CHANNEL_LANES: readonly ChannelLane[] = ["decision", "secretary", "activity"];

export interface ChannelLaneOptions {
  readonly lane?: ChannelLane;
}

export interface ChannelTopicLaneView {
  readonly lane: ChannelLane;
  /** User-facing topic name. */
  readonly name: string;
  /** Platform thread id when the lane is mapped to a topic; absent means the main conversation. */
  readonly threadId?: string;
}

export interface ChannelTopicsView {
  /** `topics` when lanes are split into sub-threads; `single` when everything uses one conversation. */
  readonly mode: "topics" | "single";
  readonly lanes: readonly ChannelTopicLaneView[];
  /** User-facing reason when topics were expected but could not be used. */
  readonly hint?: string;
}

export type InboundImageOrigin = "message" | "reply";

/** Opaque reference to an inbound image; nothing is downloaded until `loadInboundImage` is called. */
export interface InboundImageRef {
  readonly ref: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly origin: InboundImageOrigin;
}

export interface LoadInboundImageOptions {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface LoadedInboundImage {
  readonly mimeType: string;
  readonly data: Uint8Array;
}

/** Earlier message of the same conversation; untrusted context only. */
export interface InboundContextEntry {
  readonly messageId: string;
  readonly senderName: string;
  readonly text: string;
  readonly timestamp: number;
}

/** Image bytes to send. Channels never accept local paths or URLs. */
export interface OutboundImageInput {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly fileName?: string;
}

export interface ChannelSendImagesOptions extends ChannelLaneOptions {
  readonly caption?: string;
  readonly replyTo?: string;
}

export interface ChannelEditTextResult {
  readonly ok: boolean;
  readonly error?: string;
  /** Set when the platform rate-limited the edit. */
  readonly retryAfterMs?: number;
}

export type ChannelInboundEvent =
  | {
      readonly kind: "text";
      readonly channelId: string;
      readonly peerId: string;
      readonly senderId?: string;
      readonly senderName?: string;
      readonly text: string;
      readonly messageId?: string;
      /**
       * Stable sender identity used for owner checks, e.g. `user:<id>` or
       * `anon-admin:<chatId>` for a group's anonymous administrator. Defaults to `user:<senderId>`.
       */
      readonly senderKey?: string;
      /** `group` when the bound peer is a multi-member chat. Defaults to private. */
      readonly chatType?: "private" | "group";
      /** Message was forwarded from elsewhere (never an owner instruction). */
      readonly forwarded?: boolean;
      /** Message quotes / replies to content authored by someone other than the bot. */
      readonly quoted?: boolean;
      /** Platform message ID being replied to, when provided by the channel adapter. */
      readonly replyToMessageId?: string;
      /** Text of the message being replied to, when provided by the channel adapter (untrusted context only). */
      readonly replyToText?: string;
      /** True when the message being replied to was sent by this bot. */
      readonly replyToSenderIsSelf?: boolean;
      /** Sender is a bot account. */
      readonly senderIsBot?: boolean;
      /**
       * Whether the message explicitly addresses the bot (e.g. @-mention, direct reply
       * to the bot, or private chat). Absent is treated as `false`.
       */
      readonly addressed?: boolean;
      /**
       * The channel is configured to handle this message without an explicit mention.
       * Never sufficient for approvals or control commands.
       */
      readonly directTrigger?: boolean;
      /** Earlier messages of the conversation, oldest first (untrusted context only). */
      readonly recentContext?: readonly InboundContextEntry[];
      /** All platform messages merged into this event; `messageId` is the last one. */
      readonly messageIds?: readonly string[];
      /** Images of this message or of the message it replies to. */
      readonly images?: readonly InboundImageRef[];
      /** Images the channel left out (over its count, size, or type limits). */
      readonly droppedImageCount?: number;
      /**
       * Lane of the sub-thread the message was posted in. Absent means the main
       * conversation; `decision` / `activity` lanes are not routed to the secretary.
       */
      readonly lane?: ChannelLane;
      /** Platform id of the sub-thread the message was posted in, if any. */
      readonly threadId?: string;
      readonly timestamp: number;
    }
  | {
      /**
       * The platform moved a group to a new chat id. Core only follows it when `peerId`
       * is the bound group.
       */
      readonly kind: "peer-migrated";
      readonly channelId: string;
      readonly peerId: string;
      readonly newPeerId: string;
      readonly timestamp: number;
    }
  | {
      readonly kind: "action";
      readonly channelId: string;
      readonly peerId: string;
      readonly senderId?: string;
      /** Stable owner identity (`user:<id>` / `anon-admin:<chat>`), as on text events. */
      readonly senderKey?: string;
      readonly senderName?: string;
      readonly cardId: string;
      readonly actionId: string;
      readonly messageRef?: string;
      readonly callbackId?: string;
      readonly timestamp: number;
    };

export type ChannelQrLoginStepResult =
  | {
      readonly status: "waiting" | "scanned" | "refreshed";
      readonly loginId: string;
      readonly qrContent: string;
      readonly hint: string;
    }
  | {
      readonly status: "confirmed";
      readonly loginId: string;
      readonly peerId: string;
      readonly account?: string;
    };

export interface ChannelQrLoginDriver {
  start(): Promise<{
    readonly loginId: string;
    readonly qrContent: string;
    readonly hint: string;
  }>;
  poll(loginId: string): Promise<ChannelQrLoginStepResult>;
  cancel?(loginId: string): Promise<void>;
}

export interface ChannelTarget {
  readonly id: string;
  readonly name: string;
  readonly kind?: "dm" | "group" | "channel";
}

export interface ChannelOutboundMessage {
  readonly target?: string;
  readonly text: string;
  readonly format?: "plain" | "markdown";
  readonly replyTo?: string;
  /** Routing lane; channels without sub-threads ignore it. */
  readonly lane?: ChannelLane;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ChannelSendResult {
  readonly ok: boolean;
  readonly messageId?: string;
  /** Every platform message created when the content was split; `messageId` is the first. */
  readonly messageIds?: readonly string[];
  readonly target?: string;
  readonly error?: string;
}

export interface ChannelInboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly target: string;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly text: string;
  readonly replyTo?: string;
  readonly timestamp: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ChannelMessageRecord {
  readonly id: string;
  readonly channelId: string;
  readonly direction: "inbound" | "outbound";
  readonly target: string;
  readonly senderName?: string;
  readonly text: string;
  readonly timestamp: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ChannelSummary {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly status: ChannelStatus;
  readonly caps?: ChannelCapabilities;
  readonly supportsQrLogin?: boolean;
  readonly bidirectional?: boolean;
}

export interface ChannelEditCardOptions {
  /** Updated card payload when refreshing an active card; preserves/rebuilds buttons instead of clearing them. */
  readonly card?: ChannelActionCard;
}

/** Lets a group be bound for the first time with a one-time code sent in that group. */
export interface ChannelGroupBindingDriver {
  /** Complete command to send in the group; undefined while the bot identity is unknown. */
  command(code: string): string | undefined;
  /** Reports the channel's unexpired bind code, or undefined once there is none. */
  pendingChanged(pending?: { readonly expiresAt: number }): void;
}

export interface ChannelProvider {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly caps?: ChannelCapabilities;
  readonly qrLogin?: ChannelQrLoginDriver;
  /** Declares support for binding a group with a code. */
  readonly groupBinding?: ChannelGroupBindingDriver;
  /** Omit when the channel needs no credential before binding (e.g. QR login only). */
  setup?(language: UiLanguage): ChannelSetupView;
  status(): ChannelStatus;
  send(message: ChannelOutboundMessage): Promise<ChannelSendResult>;
  listTargets?(): Promise<readonly ChannelTarget[]>;
  onInbound?(
    handler: (event: ChannelInboundEvent) => void | Promise<void>,
  ): () => void;
  sendCard?(
    target: string,
    card: ChannelActionCard,
    options?: ChannelLaneOptions,
  ): Promise<ChannelSendResult>;
  editCard?(
    target: string,
    messageRef: string,
    updatedText: string,
    options?: ChannelEditCardOptions,
  ): Promise<{ readonly ok: boolean; readonly error?: string }>;
  sendTyping?(target: string, options?: ChannelLaneOptions): Promise<void>;
  /** Replaces the text of a message this bot sent earlier. */
  editText?(
    target: string,
    messageId: string,
    text: string,
    options?: { readonly format?: "plain" | "markdown" },
  ): Promise<ChannelEditTextResult>;
  sendImages?(
    target: string,
    images: readonly OutboundImageInput[],
    options?: ChannelSendImagesOptions,
  ): Promise<ChannelSendResult>;
  /** Downloads an image announced by an inbound event; rejects when it exceeds `maxBytes`. */
  loadInboundImage?(
    ref: string,
    options: LoadInboundImageOptions,
  ): Promise<LoadedInboundImage>;
  /** Current lane → sub-thread mapping for `target`. */
  topics?(target: string): Promise<ChannelTopicsView>;
  /** Creates missing sub-threads for `target` and returns the resulting mapping. */
  syncTopics?(target: string): Promise<ChannelTopicsView>;
  /** Deletes the conversation with `target` as far as the platform allows (e.g. remote `/clear`). */
  clearChat?(target: string): Promise<{ readonly ok: boolean; readonly error?: string }>;
  canProactivePush?(target: string): {
    readonly ok: boolean;
    readonly hint?: string;
  };
  logout?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Session Activity, Outcome, Context Shake & Notifications (A1, E1-E4)
// ---------------------------------------------------------------------------

export type SessionActivityState =
  | "idle"
  | "thinking"
  | "tool"
  | "waiting_input"
  | "waiting_approval"
  | "waiting_agents"
  | "stalled"
  | "interrupted";

export interface SessionActivity {
  readonly state: SessionActivityState;
  readonly since: number;
  readonly lastEventAt: number;
  readonly detail?: string;
}

export type SessionInterruptedByKind =
  | "user"
  | "secretary"
  | "external"
  | "session"
  | "automation"
  | "plugin"
  | "system";

/** Who deliberately stopped a session's turn, and why. */
export interface SessionInterruptedBy {
  readonly kind: SessionInterruptedByKind;
  /** Session, driver or automation id, when known. */
  readonly id?: string;
  /** Display name, such as the external driver's label. */
  readonly label?: string;
  readonly reason?: string;
}

export type SessionOutcomeState =
  | "done"
  | "needs_user"
  | "blocked"
  | "background"
  | "can_close";

export interface SessionOutcomeOption {
  readonly label: string;
  readonly value?: string;
  readonly description?: string;
}

export interface SessionOutcome {
  readonly state: SessionOutcomeState;
  readonly summary: string;
  /** Detailed plain-language context explaining what happened and what the user is deciding. */
  readonly detail?: string;
  readonly userTodo?: readonly string[];
  /** Choices for a `needs_user`/`blocked` decision; ≥2 options are surfaced as a pending ask. */
  readonly options?: readonly SessionOutcomeOption[];
  /** Label (or value) of the recommended option, preselected in the ask. */
  readonly recommend?: string;
  /** Pending ask created from `options`, while it awaits an answer. */
  readonly askId?: string;
  /** Whether the outcome was explicitly reported by the model via `report_outcome` or inferred as fallback. */
  readonly source: "reported" | "fallback";
  readonly updatedAt: number;
}

export type NotificationEventType =
  | "needsInput"
  | "done"
  | "error"
  | "stalled"
  | "teamAlert";

export type NotificationLevel =
  | "needs-user"
  | "error"
  | "stalled"
  | "budget"
  | "info";

export const NOTIFICATION_LEVELS: readonly NotificationLevel[] = [
  "needs-user",
  "error",
  "stalled",
  "budget",
  "info",
];

export const DEFAULT_NOTIFICATION_LEVELS: readonly NotificationLevel[] = [
  "needs-user",
  "error",
  "stalled",
  "budget",
];

export interface NotificationsConfig {
  readonly enabled: boolean;
  /** Popups on the computer; off leaves external channels untouched. Omitted means on. */
  readonly desktop?: boolean;
  readonly events: Readonly<Record<NotificationEventType, boolean>>;
  readonly suppressWhenFocused: boolean;
  readonly mergeWindowSec: number;
  readonly sound: boolean;
  /** Globally enabled external notification channel IDs (e.g. ["telegram"]). */
  readonly channels?: readonly string[];
  /**
   * Allowed notification levels fanned out to external channels.
   * Defaults to `["needs-user", "error", "stalled", "budget"]` (info muted).
   */
  readonly levels?: readonly NotificationLevel[];
}

export interface NotificationChannelDelivery {
  readonly channelId: string;
  readonly ok: boolean;
  readonly messageId?: string;
  readonly error?: string;
}

export interface NotificationDispatchResult {
  readonly desktop: boolean;
  readonly channels: readonly NotificationChannelDelivery[];
  readonly filteredByLevel?: boolean;
  /** True when external delivery was coalesced into an active `mergeWindowSec` digest window. */
  readonly coalesced?: boolean;
}

export interface NotificationChannelEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly enabled: boolean;
  readonly status: ChannelStatus;
}

export type NotificationLogCategory =
  | "notification"
  | "runtime"
  | "channel"
  | "automation"
  | "session"
  | "autopilot";

export interface NotificationLogEntry {
  readonly id: string;
  readonly source: string;
  readonly category: NotificationLogCategory;
  readonly level: NotificationLevel;
  readonly tone?: PluginTone;
  readonly title?: string;
  readonly message: string;
  readonly code?: string;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly navigate?: PluginNavigateTarget;
  readonly desktop?: boolean;
  readonly deliveries?: readonly NotificationChannelDelivery[];
  readonly filteredByLevel?: boolean;
  readonly coalesced?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly read: boolean;
}

export interface NotificationLogQueryResult {
  readonly items: readonly NotificationLogEntry[];
  readonly unreadCount: number;
  readonly total: number;
}

export interface NotificationLogChangedPayload {
  readonly unreadCount: number;
  readonly total: number;
  readonly latest?: NotificationLogEntry;
}

// ---------------------------------------------------------------------------
// Session Recap, Move, Prompt History & Core Slash Command Registry (E5-E8)
// ---------------------------------------------------------------------------

export interface SessionRecap {
  readonly text: string;
  readonly generatedAt: number;
  readonly model?: string;
  readonly idleMinutes?: number;
}

export interface SessionPromptSuggestion {
  readonly text: string;
  readonly generatedAt: number;
  readonly model?: string;
}

export const SESSION_NOTE_MAX_LENGTH = 500;

export type SessionNoteAuthor = "user" | "agent";

export interface SessionNote {
  /** Plain-text note body (trimmed, 1..500 Unicode code points). */
  readonly text: string;
  readonly author: SessionNoteAuthor;
  /** Unix epoch milliseconds, aligned with SessionSummary timestamps. */
  readonly updatedAt: number;
}

export interface PromptHistoryEntry {
  readonly id: string;
  readonly text: string;
  readonly cwd?: string;
  readonly count: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const SLASH_COMMAND_CONTRIBUTION_POINT = "slash.command";

export type SlashCommandKind = "prompt" | "action" | "skill";

export type SlashCommandSource =
  | "builtin"
  | "custom"
  | "skill"
  | "plugin";

export interface SlashCommandEntry {
  /** Slash command name without leading `/`, e.g. `review`, `move`, `shake images`. */
  readonly name: string;
  readonly kind: SlashCommandKind;
  readonly source: SlashCommandSource;
  readonly description: string;
  readonly descriptionKey?: string;
  readonly icon?: string;
  readonly aliases?: readonly string[];
  readonly argumentHint?: string;
  /** Core command id to dispatch for action commands, if applicable. */
  readonly coreCommandId?: string;
  /** UI-side action id for view-only commands (e.g. `new`, `diff`, `settings`). */
  readonly uiAction?: string;
  /** Source file path for custom Markdown commands or skills. */
  readonly filePath?: string;
  /** Plugin id if contributed by a plugin. */
  readonly pluginId?: string;
  readonly usageCount: number;
  readonly lastUsedAt?: number;
}

export interface SlashCommandContribution {
  readonly name: string;
  readonly kind: SlashCommandKind;
  readonly description: string;
  readonly icon?: string;
  readonly aliases?: readonly string[];
  readonly argumentHint?: string;
  readonly coreCommandId?: string;
  readonly promptTemplate?: string;
  readonly pluginId?: string;
}

export interface PathCompletionItem {
  readonly name: string;
  readonly path: string;
  readonly insertText: string;
  readonly isDirectory: boolean;
}

export interface PathCompletionResult {
  readonly query: string;
  readonly resolvedBase?: string;
  /** True when the input path already refers to an exact existing directory. */
  readonly exactMatch: boolean;
  readonly items: readonly PathCompletionItem[];
}

export const AUTOMATION_SOURCE_CONTRIBUTION_POINT = "automation.source";

export interface AutomationSourceItem {
  readonly key: string;
  readonly title: string;
  readonly url?: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface AutomationSourceExcludedItem {
  readonly key: string;
  readonly title: string;
  readonly url?: string;
  readonly reason: string;
  readonly message: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface AutomationSourcePollInput {
  readonly config: unknown;
  readonly cwd?: string;
  readonly cursor?: unknown;
  readonly signal: AbortSignal;
}

export interface AutomationSourcePollResult {
  readonly items: readonly AutomationSourceItem[];
  readonly excluded?: readonly AutomationSourceExcludedItem[];
  readonly cursor?: unknown;
}

export interface AutomationSourceContribution {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly scope: "project" | "global";
  readonly configSchema: unknown;
  /** Why the source cannot run on this system; Core then refuses to create or enable automations using it. */
  readonly unavailableReason?: string;
  poll(input: AutomationSourcePollInput): Promise<AutomationSourcePollResult>;
}

/**
 * Generic result contract for commands used as automation actions. A command that starts one or
 * more sessions reports them through `sessionId` / `sessionIds` (top level or under `data`, or a
 * `navigate` target of kind `session`) so Core can count the sessions an automation keeps running.
 * A command that declines to act returns `{ ok: false, skipped: true, skipReason, message }`.
 */
export interface AutomationCommandActionResult {
  readonly ok?: boolean;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly blockers?: readonly { readonly id: string; readonly title?: string }[];
  readonly message?: string;
  readonly sessionId?: string;
  readonly sessionIds?: readonly string[];
  readonly data?: {
    readonly sessionId?: string;
    readonly sessionIds?: readonly string[];
    readonly [key: string]: unknown;
  } | null;
  readonly navigate?: { readonly kind?: string; readonly sessionId?: string; readonly [key: string]: unknown } | null;
}

/** Collects every session id a command action result reports (deduplicated, in report order). */
export function extractAutomationActionSessionIds(res: unknown): readonly string[] {
  if (!res || typeof res !== "object") return [];
  const r = res as AutomationCommandActionResult;
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.length > 0 && !out.includes(v)) out.push(v);
  };
  const pushAll = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) push(x);
  };
  push(r.sessionId);
  pushAll(r.sessionIds);
  if (r.data && typeof r.data === "object") {
    push(r.data.sessionId);
    pushAll(r.data.sessionIds);
  }
  if (r.navigate && typeof r.navigate === "object" && r.navigate.kind === "session") {
    push(r.navigate.sessionId);
  }
  return out;
}

/** An automation source as listed to clients, with the plugin that contributed it. */
export interface AutomationSourceDescriptorView {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly scope: "project" | "global";
  readonly configSchema: unknown;
  /** Why the source cannot run on this system; absent when it can. */
  readonly unavailableReason?: string;
  /** Owning plugin id (`core` for built-in sources). */
  readonly pluginId: string;
}

/** An automation action as listed to clients, with the plugin that provides it. */
export interface AutomationActionDescriptorView {
  readonly kind: "prompt" | "notify" | "command";
  /** Command id for `command` actions; equals `kind` for built-in actions. */
  readonly id: string;
  readonly description: string;
  /** Owning plugin id (`core` for built-in actions). */
  readonly pluginId: string;
  /** Argument schema of a `command` action (the command's `inputSchema`); drives the editor's argument form. */
  readonly inputSchema?: JsonSchema;
}

// ---------------------------------------------------------------------------
// Deep Links & Core UI Navigation Bus
// ---------------------------------------------------------------------------

export const MIRA_DEEPLINK_SCHEME = "mira";
export const UI_NAVIGATE_TOPIC = "ui.navigate";
export const DEEPLINK_HANDLER_CONTRIBUTION_POINT = "deeplink.handler";

export type UiNavigateSource = "deeplink" | "http" | "cli" | "shell" | "ui";

export interface UiNavigatePayload {
  readonly target: PluginNavigateTarget;
  readonly uri: string;
  readonly source: UiNavigateSource;
  readonly label?: string;
  readonly timestamp: number;
}

export interface DeepLinkHandlerInput {
  readonly pluginId: string;
  readonly subpath: readonly string[];
  readonly query: Readonly<Record<string, string>>;
  readonly rawUri: string;
}

export interface DeepLinkHandlerContribution {
  readonly pluginId: string;
  resolve(
    input: DeepLinkHandlerInput,
  ): PluginNavigateTarget | null | Promise<PluginNavigateTarget | null>;
}

export interface DeepLinkBuiltResult {
  readonly uri: string;
  readonly openUrl?: string;
  readonly target: PluginNavigateTarget;
}

export interface DeepLinkOpenResult {
  readonly ok: boolean;
  readonly uri: string;
  readonly openUrl?: string;
  readonly target: PluginNavigateTarget;
  readonly label?: string;
}

// ---------------------------------------------------------------------------
// Debug log (`debugLog.*`)
// ---------------------------------------------------------------------------

export const DEBUG_LOG_CHANGED_TOPIC = "debugLog.changed";

export interface DebugLogState {
  readonly enabled: boolean;
  /** Recorded entries. */
  readonly count: number;
}

// ---------------------------------------------------------------------------
// Real-Time Performance HUD & Diagnostics (`perf.*`)
// ---------------------------------------------------------------------------

export const PERF_CONFIG_CHANGED_TOPIC = "perf.config.changed";

export interface PerfHudConfig {
  readonly enabled: boolean;
  readonly intervalMs: number;
}

export interface PerfHudConfigPatch {
  readonly enabled?: boolean;
  readonly intervalMs?: number;
}

export interface PerfProcessSummary {
  readonly pid: number;
  readonly rssBytes: number;
  readonly cpuPercent: number;
}

export interface PerfCoreMetrics {
  readonly pid: number;
  readonly uptimeSeconds: number;
  readonly runtimeEngine: string;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly heapTotalBytes: number;
  readonly externalBytes: number;
  readonly arrayBuffersBytes: number;
  readonly cpuPercent: number;
  readonly eventLoopLagMeanMs: number;
  readonly eventLoopLagP95Ms: number;
  readonly eventLoopLagMaxMs: number;
}

export interface PerfChildProcessGroup {
  readonly name: string;
  readonly count: number;
  readonly rssBytes: number;
  readonly cpuPercent: number;
}

export interface PerfProcessTreeMetrics {
  readonly shell: PerfProcessSummary | null;
  readonly childrenCount: number;
  readonly childrenRssBytes: number;
  readonly childrenCpuPercent: number;
  /** Top external/tool child process groups by RSS (not included in app totals). */
  readonly topChildren?: readonly PerfChildProcessGroup[];
  /** Actual Mira app memory footprint (Desktop Shell + Mira Core, excluding external tool subprocesses). */
  readonly totalRssBytes: number;
  /** Actual Mira app CPU usage (Desktop Shell + Mira Core, excluding external tool subprocesses). */
  readonly totalCpuPercent: number;
}

export interface PerfSystemMetrics {
  readonly platform: string;
  readonly arch: string;
  readonly cpuCores: number;
  readonly loadAvg1m: number;
  readonly totalMemBytes: number;
  readonly freeMemBytes: number;
  readonly usedMemPercent: number;
}

export interface PerfStorageMetrics {
  readonly stateDbBytes: number;
  readonly stateWalBytes: number;
  readonly totalDbBytes: number;
}

export interface PerfWorkloadMetrics {
  readonly activeRuntimeId: string | null;
  readonly totalSessions: number;
  readonly runningSessions: number;
  readonly waitingApprovals: number;
  readonly queuedPrompts: number;
  readonly activeSubagents: number;
  readonly runningBashJobs: number;
  readonly liveRuntimeSessions?: number;
}

export interface PerfSnapshot {
  readonly config: PerfHudConfig;
  readonly core: PerfCoreMetrics;
  readonly processTree: PerfProcessTreeMetrics;
  readonly system: PerfSystemMetrics;
  readonly storage: PerfStorageMetrics;
  readonly workload: PerfWorkloadMetrics;
  readonly sampledAt: number;
  /** Wall-clock time (ms) spent inside `PerfService.getSnapshot()` on Core, excluded from pure IPC RTT. */
  readonly serverDurationMs?: number;
}

// ---------------------------------------------------------------------------
// External Application Opener (`workspace.openTargets` / `workspace.open`)
// ---------------------------------------------------------------------------

export type OpenInCategory = "editor" | "terminal" | "file-manager" | "git";

export interface OpenInTargetInfo {
  readonly id: string;
  readonly label: string;
  readonly category: OpenInCategory;
  /** Optional semantic key for localizing built-in OS targets (Finder / Terminal / Explorer / Files). */
  readonly builtinKey?: "finder" | "explorer" | "files" | "terminal";
  /** Resolved `.app` bundle or CLI binary path on the host machine. */
  readonly executablePath?: string;
  /** Native Retina PNG icon data URL (`data:image/png;base64,...`) extracted from the host bundle when available. */
  readonly iconDataUrl?: string;
  /** Whether opening a file supports jumping to a 1-based line number. */
  readonly supportsFileLine?: boolean;
}

export interface OpenInTargetsResult {
  readonly targets: readonly OpenInTargetInfo[];
  /** Effective default target ID (configuredAppId when installed, otherwise smart fallback). */
  readonly defaultAppId: string;
  /** Explicit user preference stored in config (`openIn.defaultApp`), if configured. */
  readonly configuredAppId?: string;
}

export interface OpenInExecuteResult {
  readonly ok: true;
  readonly path: string;
  readonly appId: string;
  readonly label: string;
}

// ---------------------------------------------------------------------------
// Plugin One-Shot Model Completion Contract (`app.models`)
// ---------------------------------------------------------------------------

export interface PluginModelRef {
  readonly id: string;
  readonly provider?: string;
}

export interface PluginModelCompleteOptions {
  readonly prompt: string;
  readonly systemPrompt?: string;
  /**
   * Model spec (`@role`, `provider/model[:effort]`, or tier alias such as
   * `strong` / `default` / `fast` / `smol` / `slow`). Defaults to `"strong"`.
   */
  readonly modelSpec?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly affinityKey?: string;
}

export interface PluginModelCompleteResult {
  readonly text: string;
  readonly model: PluginModelRef;
}

// ---------------------------------------------------------------------------
// Change Gate Contracts (`change.check` extension point & `app.changeGate`)
// The gate only flags deterministic high-risk changes.
// ---------------------------------------------------------------------------

export const CHANGE_CHECK_CONTRIBUTION_POINT = "change.check";
export const CHANGE_GATE_UPDATED_TOPIC = "change.gate.updated";

export interface ChangeSubjectFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  /** Optional per-file unified diff patch (e.g. GitHub PR files API `patch` field). */
  readonly patch?: string;
}

/** Platform-agnostic representation of a pending code change. */
export interface ChangeSubject {
  /** Stable identifier, e.g. `"github:acme/demo#42"`. */
  readonly key: string;
  /** Revision bound to the verdict (e.g. PR head SHA); changing invalidates prior verdicts. */
  readonly revision: string;
  /** Repository working directory used to resolve project-scoped policy. */
  readonly cwd: string;
  readonly title: string;
  /** Untrusted PR/change description. */
  readonly description?: string;
  readonly files: readonly ChangeSubjectFile[];
  /** Untrusted unified diff. */
  readonly diff: string;
  readonly labels: readonly string[];
}

export interface ChangeGatePolicy {
  /** Path globs whose changes are high-risk (secrets, deploy, CI, auth…). */
  readonly blockedPaths: readonly string[];
  /** Scan added lines of .sql / migration files for destructive SQL. */
  readonly sqlScan: boolean;
  /** PR labels that mark a change high-risk (e.g. 待人工验证). */
  readonly blockedLabels: readonly string[];
}

export interface ChangeGatePolicyPatch {
  readonly blockedPaths?: readonly string[];
  readonly sqlScan?: boolean;
  readonly blockedLabels?: readonly string[];
}

export interface ChangeFinding {
  readonly source: string;
  readonly passed: boolean;
  readonly reason: string;
}

export interface ChangeVerdict {
  readonly key: string;
  readonly revision: string;
  /** False when at least one deterministic high-risk rule matched; merging then needs the user's approval. */
  readonly allowed: boolean;
  readonly findings: readonly ChangeFinding[];
  readonly decidedAt: number;
}

/**
 * Deterministic extension check contributed to `change.check`.
 * Must not invoke LLMs; can only flag a change as high-risk, never override a failure.
 */
export interface ChangeCheck {
  readonly id: string;
  evaluate(
    subject: ChangeSubject,
    policy: ChangeGatePolicy,
  ): Promise<ChangeFinding>;
}

export interface ChangeGateStats {
  readonly total: number;
  readonly allowedCount: number;
  readonly blockedCount: number;
  readonly blockReasons: Readonly<Record<string, number>>;
}

// ---------------------------------------------------------------------------
// Session Delivery Status Contracts
// ---------------------------------------------------------------------------

/** Contribution point for PR/delivery checkers (e.g. github-issues plugin). */
export const SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT =
  "session.delivery.prChecker";

/** Target repository/worktree kind inspected for a session's delivery status. */
export type SessionDeliveryTarget = "worktree" | "repo" | "none";

/**
 * Delivery readiness state for a session's code changes (attributed to the
 * files this session itself wrote, not to whatever else is dirty in the checkout).
 *
 * - `none`: Pure conversation (the session never wrote files), no git target, or clean
 *   on the default branch (nothing to deliver).
 * - `uncommitted`: Files this session wrote still have staged, unstaged, or untracked changes.
 * - `unpushed`: Local commits have not been pushed to remote.
 * - `no_pr`: Branch is pushed and unmerged, with no open or merged PR.
 * - `pr_open`: Branch has an open PR (archivable only when `session.delivery.archiveOnPrOpen` is true).
 * - `delivered`: Branch is merged into the default branch or its PR is merged.
 * - `unknown`: Delivery status could not be reliably determined (fail-closed; blocks archive).
 */
export type SessionDeliveryState =
  | "none"
  | "uncommitted"
  | "unpushed"
  | "no_pr"
  | "pr_open"
  | "delivered"
  | "unknown";

/** Dirty/untracked files in the inspected checkout that this session did not write. */
export interface SessionDeliveryForeignChanges {
  readonly count: number;
  /** Repo-relative POSIX paths (capped; `count` is the full total). */
  readonly files: readonly string[];
}

/**
 * Per-session override of how far work must go before the session counts as delivered.
 * Unset = project default (feature branches need a merged PR, or an open PR when
 * `session.delivery.archiveOnPrOpen` is on).
 */
export type SessionDeliveryRequirement = "none" | "pushed" | "pr" | "merged";

export interface SessionDeliveryChangedPayload {
  readonly sessionId: string;
  readonly delivery: SessionDeliveryStatus;
}

export type SessionDeliveryPrState = "open" | "merged" | "closed";

export interface SessionDeliveryPrInfo {
  readonly number: number;
  readonly url?: string;
  readonly title?: string;
  readonly state: SessionDeliveryPrState;
  readonly draft?: boolean;
  readonly provider?: string;
  /** Head commit of the PR, used to match a checkout whose local branch name differs. */
  readonly headSha?: string;
}

/** Follow-up work a root session still owes after its turn ended. */
export interface SessionPendingWork {
  /** Checklist items still `pending` or `active`. */
  readonly openTodos: number;
  /** The session owns a reminder that has yet to fire. */
  readonly reminder: boolean;
}

export interface SessionDeliveryStatus {
  readonly sessionId: string;
  readonly target: SessionDeliveryTarget;
  /** Session-level requirement override in effect, if any. */
  readonly requires?: SessionDeliveryRequirement;
  readonly state: SessionDeliveryState;
  /** Whether the session can be archived without `force: true`. */
  readonly archivable: boolean;
  /** True when the inspected path is the main checkout of the repository. */
  readonly shared: boolean;
  readonly path?: string;
  readonly repoRoot?: string;
  readonly branch?: string;
  readonly defaultBranch?: string;
  readonly dirty?: boolean;
  readonly untracked?: boolean;
  /** Repo-relative paths this session wrote that are still uncommitted (state `uncommitted`). */
  readonly uncommittedFiles?: readonly string[];
  /**
   * Changes in the same checkout not written by this session. Informational only:
   * never affects `state` or `archivable`.
   */
  readonly foreignChanges?: SessionDeliveryForeignChanges;
  readonly unpushedCommits?: number;
  readonly merged?: boolean;
  readonly remoteExists?: boolean;
  readonly pr?: SessionDeliveryPrInfo;
  /** Human-readable explanation when undelivered or unknown. */
  readonly reason?: string;
  /** Error message when `state === "unknown"`. */
  readonly error?: string;
  /**
   * When this session was first observed as delivered (epoch ms). Preserved across
   * later delivery checks and cleared whenever the state leaves `delivered`, so
   * consumers can tell work registered before delivery from work registered after it.
   */
  readonly deliveredAt?: number;
  readonly checkedAt: number;
}

export interface SessionDeliveryPrCheckInput {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  /** Checkout HEAD; lets checkers find a PR pushed under a different branch name. */
  readonly headSha?: string;
  readonly defaultBranch?: string;
  readonly remoteUrl?: string;
}

export interface SessionDeliveryPrChecker {
  readonly id: string;
  /**
   * Look up PR status for an unmerged branch. When no PR matches `branch`, a PR whose
   * head commit equals `headSha` may be returned (with its `headSha` set).
   * - Return `SessionDeliveryPrInfo` if a matching PR was found.
   * - Return `null` if this checker applies to the repo and confirmed no PR exists.
   * - Return `undefined` if this checker does not apply to the repo (abstain).
   * - Throwing an error causes fail-closed `state: "unknown"` (blocks archive).
   */
  check(
    input: SessionDeliveryPrCheckInput,
  ): Promise<SessionDeliveryPrInfo | null | undefined>;
}

export type UserShellRunStatus =
  | "running"
  | "done"
  | "error"
  | "cancelled"
  | "blocked";

export type UserShellRunSource = "composer" | "codeblock" | "cli";

export interface SessionShellStartedPayload {
  readonly sessionId: string;
  readonly runId: string;
  readonly command: string;
  readonly cwd: string;
  readonly includeInContext: boolean;
  readonly source?: UserShellRunSource;
  readonly startedAt: number;
}

export interface SessionShellOutputPayload {
  readonly sessionId: string;
  readonly runId: string;
  readonly chunk: string;
  readonly output: string;
  readonly truncated?: boolean;
}

export interface SessionShellFinishedPayload {
  readonly sessionId: string;
  readonly runId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: Exclude<UserShellRunStatus, "running">;
  readonly output: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly includeInContext: boolean;
  readonly sentToModel: boolean;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
  readonly blocked?: boolean;
  readonly ruleId?: string;
  readonly reason?: string;
  readonly source?: UserShellRunSource;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface SessionShellUpdatedPayload {
  readonly sessionId: string;
  readonly runId: string;
  readonly includeInContext: boolean;
  readonly sentToModel: boolean;
}

// ---------------------------------------------------------------------------
// Remote Access, Device Pairing & Attention Inbox
// ---------------------------------------------------------------------------

export type CallerKind = "local" | "remote" | "pairing" | "remote-chat";

/**
 * Distinguishes interactive UI surfaces (desktop WebView / paired mobile app)
 * from non-interactive CLI or internal callers so `userOnly` gates cannot be
 * approved by an external AI driver invoking `mira` over local CLI.
 */
export type CallerSurface = "desktop-ui" | "mobile-ui" | "cli" | "internal";

export type RemoteScopeTier = "operate" | "browser-control" | "full";

export type DevicePlatform = "ios" | "macos" | "cli" | "other";

export type ApnsEnvironment = "production" | "sandbox";

export interface CallerContext {
  readonly kind: CallerKind;
  readonly surface?: CallerSurface;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly platform?: DevicePlatform;
  readonly scopes?: RemoteScopeTier;
  readonly pairCode?: string;
  readonly channel?: string;
  readonly senderId?: string;
}

export interface RemoteAccessConfig {
  readonly enabled: boolean;
  /** `"auto"` (detect Tailscale 100.64.0.0/10 IP) or explicit tailnet/private IP. */
  readonly bind: string;
  readonly port: number;
  readonly scopes: RemoteScopeTier;
}

export interface RemoteNetworkCandidate {
  readonly name: string;
  readonly address: string;
  readonly family: "IPv4" | "IPv6";
  readonly tailscale: boolean;
}

export interface RemoteAccessStatus {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly configuredBind: string;
  readonly resolvedBind: string | null;
  readonly listeningHost: string | null;
  readonly listeningPort: number | null;
  readonly port: number;
  readonly scopes: RemoteScopeTier;
  readonly fingerprint: string;
  readonly wsUrl: string | null;
  readonly tailscaleIp: string | null;
  readonly candidates: readonly RemoteNetworkCandidate[];
  readonly connectedDevices: number;
  readonly lastError?: string;
}

export interface DevicePublicView {
  readonly id: string;
  readonly name: string;
  readonly platform: DevicePlatform;
  readonly scopes: RemoteScopeTier;
  readonly hasPushToken: boolean;
  readonly apnsEnv?: ApnsEnvironment;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly revokedAt?: number;
  readonly online?: boolean;
}

export interface DevicePairBeginResult {
  readonly code: string;
  readonly pairUri: string;
  readonly host: string;
  readonly port: number;
  readonly fingerprint: string;
  readonly expiresAt: number;
  /** Square boolean matrix (`true` = dark module) for rendering QR without raw HTML. */
  readonly qrMatrix: readonly (readonly boolean[])[];
  /** Unicode half-block QR string for terminal display. */
  readonly qrTerminal: string;
}

export interface DevicePairCompleteResult {
  readonly device: DevicePublicView;
  /** Long-lived opaque device bearer token (returned once; Core stores only SHA-256 hash). */
  readonly token: string;
  readonly fingerprint: string;
  readonly wsUrl: string | null;
}

export type AttentionKind =
  | "approval"
  | "ask"
  | "unattended-blocker"
  | "failed"
  | "stalled"
  | "automation-error"
  | "agent-attention"
  | "secretary-report"
  | "outcome"
  | "alert";

export interface AttentionAction {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly destructive?: boolean;
  readonly primary?: boolean;
}

export interface AttentionItem {
  readonly id: string;
  readonly kind: AttentionKind;
  readonly sessionId?: string;
  readonly sessionTitle?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly cwd?: string;
  readonly sourceId?: string;
  readonly title: string;
  readonly summary: string;
  readonly detail?: string;
  /**
   * What the item is about, without any localized wrapping: an approval's action, a
   * question's own heading, a subagent's name. Safe to show on compact list rows.
   */
  readonly subject?: string;
  /** Something waits for the user's decision; without it the item only informs. */
  readonly needsDecision?: boolean;
  /**
   * Text for a remote chat card, replacing `summary` there. `complete: false` means it leaves
   * something out that the user must read before deciding.
   */
  readonly card?: { readonly body: string; readonly complete: boolean };
  readonly riskLevel?: "low" | "medium" | "high";
  readonly navigate?: PluginNavigateTarget;
  readonly createdAt: number;
  readonly actions: readonly AttentionAction[];
}

export interface AttentionChangedPayload {
  readonly added: readonly AttentionItem[];
  readonly updated: readonly AttentionItem[];
  readonly removedIds: readonly string[];
  readonly total: number;
}

// ---------------------------------------------------------------------------
// Secretary Orchestration & Proposals
// ---------------------------------------------------------------------------

export const SECRETARY_CHANGED_TOPIC = "secretary.changed";
export const SECRETARY_PROPOSAL_UPDATED_TOPIC = "secretary.proposal.updated";

export type SecretaryProposalLifecycleEvent =
  | "submitted"
  | "accepted"
  | "rejected"
  | "expired";

export interface SecretaryProposalOrigin {
  readonly channelId: string;
  readonly peerId: string;
  readonly messageId?: string;
  readonly lane?: ChannelLane;
  readonly senderKey?: string;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly originalText: string;
}

export interface SecretaryProposalUpdatedPayload {
  readonly proposalId: string;
  readonly event: SecretaryProposalLifecycleEvent;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly title?: string;
  readonly createdSessionId?: string;
  readonly origin?: SecretaryProposalOrigin;
}

/**
 * A dispatched session reached a reportable state. Reports no longer enter the
 * secretary conversation; channel adapters (e.g. remote control) route them directly.
 */
export const SECRETARY_DISPATCH_REPORTED_TOPIC = "secretary.dispatch.reported";

export interface SecretaryDispatchReportedPayload {
  readonly sessionId: string;
  readonly originSessionId?: string;
  readonly projectName: string;
  readonly reportKind: SecretaryReportKind;
  /** What the report waits for, when known; `approval` is an ordinary owner gate, not a blocker. */
  readonly attentionKind?: AttentionKind;
  readonly summary: string;
  readonly title: string;
}

export type SecretaryProposalKind =
  | "session_create"
  | "session_supplement"
  | "automation_run"
  | "profile_update";

export type SecretaryProposalStatus =
  | "pending"
  | "executing"
  | "completed"
  | "failed"
  | "rejected"
  | "expired";

export type SecretaryDispatchStatus =
  | "running"
  | "needs-user"
  | "completed"
  | "blocked"
  | "failed"
  | "stalled"
  | "interrupted";

export type SecretaryReportKind =
  | "goal-complete"
  | "goal-blocked"
  | "turn-ended"
  | "needs-user"
  | "failed"
  | "stalled"
  | "interrupted";

export interface SecretaryConfigView {
  readonly trustedProjects: readonly string[];
  readonly visibleProjects: readonly string[];
  readonly maxRunning: number;
  readonly maxGoalContinues: number;
  readonly model: string;
  /** Model for Autopilot driving turns; empty uses the secretary model. */
  readonly driverModel: string;
}

/** Untrusted image attached to an external proposal; `id` is the sha256 of its bytes. */
export interface SecretaryProposalImage {
  readonly id: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface SecretaryProposalView {
  /** Images supplied by the external submitter, covered by the approval hash. */
  readonly images?: readonly SecretaryProposalImage[];
  readonly id: string;
  readonly secretaryId: string;
  readonly kind: SecretaryProposalKind;
  readonly title: string;
  readonly summary: string;
  /** The submitter's complete message when `summary` holds only its beginning. Never executed. */
  readonly fullOriginalText?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: SecretaryProposalStatus;
  readonly originSessionId?: string;
  readonly origin?: SecretaryProposalOrigin;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt?: number;
  readonly result?: Readonly<Record<string, unknown>>;
}

export interface SecretaryDispatchView {
  readonly id: string;
  readonly sessionId: string;
  readonly secretaryId: string;
  /** Whether Secretary created this session or is tracking a user-granted session. */
  readonly origin: "dispatch" | "grant";
  readonly originSessionId?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly cwd: string;
  readonly title?: string;
  readonly goal: string;
  readonly status: SecretaryDispatchStatus;
  readonly autoContinueCount: number;
  readonly maxContinues: number;
  readonly lastOutcome?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly reportedAt?: number;
  /** Live state of the dispatched session; `missing` = no longer loaded. */
  readonly sessionState?: "running" | "idle" | "archived" | "missing";
}

export type SecretaryDispatchBucket = "needsYou" | "running" | "settled";

/**
 * Which workbench group a dispatch belongs to, judged by the dispatched
 * session's live state as well as the dispatch record. Archived or gone sessions
 * never need you; "running" only while the session is actually running (the same
 * rule as `runningCount`).
 */
export function secretaryDispatchBucket(
  d: SecretaryDispatchView,
): SecretaryDispatchBucket {
  const gone = d.sessionState === "archived" || d.sessionState === "missing";
  if ((d.status === "needs-user" || d.status === "stalled") && !gone) {
    return "needsYou";
  }
  if (d.status === "running" && d.sessionState === "running") return "running";
  return "settled";
}

/** Items in the secretary workbench that need the user (pending proposals + dispatches). */
export function secretaryAttentionCount(board: {
  readonly proposals: readonly { readonly status: string }[];
  readonly dispatches: readonly SecretaryDispatchView[];
}): number {
  return (
    board.proposals.filter((p) => p.status === "pending").length +
    board.dispatches.filter((d) => secretaryDispatchBucket(d) === "needsYou").length
  );
}

export interface SecretaryGrantView {
  readonly sessionId: string;
  readonly sessionTitle?: string;
  readonly projectName?: string;
  readonly grantedBy: string;
  readonly createdAt: number;
}

export interface SecretaryAuditEntry {
  readonly id: string;
  readonly secretaryId: string;
  readonly originSessionId?: string;
  readonly action: string;
  readonly targetId?: string;
  readonly status: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface SecretaryScheduleView {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly nextRunAt?: number;
  readonly createdAt: number;
}

/** Something the secretary remembers regardless of its conversation. */
export interface SecretaryNoteView {
  readonly id: string;
  /** `requirement`: a limit set by the user. `task`: work in progress and its next step. */
  readonly kind: "requirement" | "task";
  /** Absent when the note applies to every project. */
  readonly cwd?: string;
  readonly projectName?: string;
  readonly text: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SecretaryBoardSnapshot {
  readonly activeSecretarySessionId: string | null;
  readonly config: SecretaryConfigView;
  readonly runningCount: number;
  readonly dispatches: readonly SecretaryDispatchView[];
  readonly proposals: readonly SecretaryProposalView[];
  readonly grants: readonly SecretaryGrantView[];
  readonly schedules: readonly SecretaryScheduleView[];
  readonly notes: readonly SecretaryNoteView[];
}

export interface SecretaryHistoryItem {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly archived: boolean;
  readonly active: boolean;
  readonly cwd?: string;
}

// ---------------------------------------------------------------------------
// IM Bidirectional Remote Control
// ---------------------------------------------------------------------------

export const REMOTE_CONTROL_CHANGED_TOPIC = "remoteControl.changed";

export type RemoteControlApprovalPolicy = "on" | "off";

export type RemoteControlTargetView =
  | { readonly kind: "secretary" }
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly sessionTitle?: string;
    };

export interface RemoteControlChannelView {
  readonly channelId: string;
  /** Plugin that contributed the channel; its settings page holds advanced options. */
  readonly pluginId: string;
  readonly name: string;
  readonly icon?: string;
  readonly setup?: ChannelSetupView;
  readonly bindFlow: "code" | "qr";
  readonly caps: ChannelCapabilities;
  readonly connectionState: ChannelConnectionState;
  readonly account?: string;
  readonly error?: string;
  readonly reauthRequired: boolean;
  readonly bound: boolean;
  readonly peerId?: string;
  /** Kind of chat that is bound. */
  readonly chatType?: "private" | "group";
  readonly senderName?: string;
  readonly boundAt?: number;
  readonly lastInboundAt?: number;
  readonly activeTarget?: RemoteControlTargetView;
  readonly pushReachable: boolean;
  readonly pushHint?: string;
}

export interface RemoteControlPendingBindView {
  readonly channelId: string;
  readonly mode: "code" | "qr";
  readonly expiresAt: number;
  readonly code?: string;
  /** Command to send in a private chat with the bot. */
  readonly command?: string;
  /** Command to send in a group; only when the channel supports group binding and its bot name is known. */
  readonly groupCommand?: string;
  readonly loginId?: string;
  readonly qrStatus?: "waiting" | "scanned" | "refreshed" | "confirmed";
  readonly qrContent?: string;
  readonly qrMatrix?: readonly (readonly boolean[])[];
  readonly qrTerminal?: string;
  readonly hint?: string;
}

export interface RemoteControlTopicsView extends ChannelTopicsView {
  readonly channel: string;
}

export const CHANNEL_INTAKE_CONTRIBUTION_POINT = "channel.intake";

export interface ChannelIntakeLimits {
  /** Maximum simultaneous pending proposals per submitter (clamped to Core hard cap). */
  readonly maxPendingPerSubmitter?: number;
  /** Maximum proposals per submitter in a rolling 24-hour window (clamped to Core hard cap). */
  readonly maxDailyPerSubmitter?: number;
  /** Maximum model turns per sender per minute (clamped to Core hard cap). */
  readonly maxTurnsPerSenderPerMinute?: number;
  /** Maximum model turns per sender in a rolling 24-hour window (clamped to Core hard cap). */
  readonly maxTurnsPerSenderPerDay?: number;
  /** Maximum model turns per claimed channel per minute (clamped to Core hard cap). */
  readonly maxTurnsPerChannelPerMinute?: number;
  /** Maximum model turns per claimed channel in a rolling 24-hour window (clamped to Core hard cap). */
  readonly maxTurnsPerChannelPerDay?: number;
}

export interface ChannelIntakeInvestigationConfig {
  /** Optional English system prompt used inside isolated read-only investigation sessions. */
  readonly systemPrompt?: string;
  /** Optional conclusion tool name (validated against reserved secretary tool names). */
  readonly concludeToolName?: string;
  readonly maxConcurrentPerSender?: number;
  readonly maxConcurrentPerChannel?: number;
  readonly maxDailyPerSender?: number;
  readonly maxDailyPerChannel?: number;
  readonly maxDurationMs?: number;
  readonly maxTokens?: number;
  readonly maxConclusionChars?: number;
  /**
   * Mounts the `request_investigation` tool in this provider's intake turns, so the model can hand
   * a question about code to a read-only investigation. Core resolves the project against the
   * allowlist and applies every investigation limit.
   */
  readonly onRequest?: boolean | (() => boolean);
}

export interface ChannelIntakePrDeliveryConfig {
  /** Enables fixed Core PR delivery (new branch, never force-push/default branch/merge). */
  readonly enabled: boolean | (() => boolean);
}

export interface ChannelIntakeClarificationConfig {
  /**
   * Mounts the `ask_submitter` tool in this provider's turns. Core quotes the original message when
   * asking, and only the original submitter's reply continues the request.
   */
  readonly enabled: boolean | (() => boolean);
}

export interface ChannelIntakeToolSpec {
  /** Tool identifier exposed only inside isolated intake sessions (`^[a-z][a-z0-9_]{1,47}$`). */
  readonly name: string;
  readonly label?: string;
  readonly description: string;
  readonly projectIdDescription?: string;
  readonly titleDescription?: string;
  readonly descriptionFieldDescription?: string;
}

export interface ChannelIntakeInboundEvent {
  readonly channelId: string;
  readonly peerId: string;
  readonly bindingChatType?: "private" | "group";
  readonly chatType?: "private" | "group";
  readonly text: string;
  readonly messageId?: string;
  readonly lane?: ChannelLane;
  readonly senderKey?: string;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly forwarded?: boolean;
  readonly quoted?: boolean;
  readonly replyToMessageId?: string;
  readonly replyToText?: string;
  readonly replyToSenderIsSelf?: boolean;
  readonly senderIsBot?: boolean;
  readonly addressed?: boolean;
  /** Channel is configured to handle this message without a mention; identity, limits and allowlists still apply. */
  readonly directTrigger?: boolean;
  /** Images attached to or quoted by the message. Not downloaded at this point; `text` may be empty. */
  readonly imageCount?: number;
  readonly firstHand: boolean;
  readonly timestamp: number;
}

export type ChannelIntakeInboundDecision =
  | { readonly action: "ignore" }
  | { readonly action: "intake"; readonly directive?: string }
  | { readonly action: "untrusted"; readonly directive?: string }
  | {
      readonly action: "investigate";
      readonly projectId: string;
      readonly directive?: string;
    };

export type ChannelIntakeProposalStatus =
  | "received"
  | "investigating"
  | "conclusion"
  | "waiting_approval"
  | "submitted"
  | "accepted"
  | "started"
  | "pr_opened"
  | "rejected"
  | "expired"
  | "completed"
  | "blocked"
  | "failed";

export interface ChannelIntakeStatusMessageContext {
  readonly status: ChannelIntakeProposalStatus;
  readonly projectName?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly scope?: string;
  readonly deliveryMode?: "worktree" | "pr";
  readonly prUrl?: string;
  readonly changeSummary?: string;
  readonly checkResult?: string;
  readonly language: UiLanguage;
}

export interface ChannelIntakeProvider {
  readonly id: string;
  /** Channel IDs claimed by this provider (static list or live reader). */
  readonly channelIds: readonly string[] | (() => readonly string[]);
  /** Optional listener notified when a dynamic `channelIds` list changes. */
  onChange?(listener: () => void): () => void;
  /** Isolated single-source English system prompt used inside this provider's sessions. */
  readonly systemPrompt: string;
  /** Proposal-only submission tool mounted by Core inside eligible intake turns. */
  readonly submitTool: ChannelIntakeToolSpec;
  /** Optional tighter submission & turn limits (Core always clamps to hard caps). */
  readonly limits?: ChannelIntakeLimits | (() => ChannelIntakeLimits);
  /**
   * Exact project IDs explicitly allowed for this external intake provider.
   * Defaults to empty (no projects accessible; ordinary Q&A only). Core enforces this
   * across project listing, read-only investigation, proposal submission, approval
   * dispatch (card, command, and group reply), and PR delivery.
   */
  readonly allowedProjectIds?: readonly string[] | (() => readonly string[]);
  /** Optional read-only investigation tighter hard caps. */
  readonly investigation?: ChannelIntakeInvestigationConfig;
  /** Optional fixed Core PR delivery toggle (defaults to disabled). */
  readonly prDelivery?: ChannelIntakePrDeliveryConfig;
  /** Opt-in: lets a turn ask the original submitter for missing details. */
  readonly clarification?: ChannelIntakeClarificationConfig;
  /** Optional plain-text confirmation sent after binding a claimed channel. */
  formatBindConfirmation?(context: {
    readonly channelId: string;
    readonly language: UiLanguage;
  }): string;
  /** Optional plain-text response sent by `remoteControl.test` on a claimed channel. */
  formatTestMessage?(context: {
    readonly channelId: string;
    readonly language: UiLanguage;
  }): string;
  /** Optional status reply text quoted back to the original message (redacted by Core). */
  formatStatusMessage?(context: ChannelIntakeStatusMessageContext): string;
  /** Routing decision for an inbound text event on a claimed channel. */
  onInbound(
    event: ChannelIntakeInboundEvent,
  ): ChannelIntakeInboundDecision | Promise<ChannelIntakeInboundDecision>;
}

export interface RemoteControlStatusView {
  readonly approvalRemote: RemoteControlApprovalPolicy;
  readonly cardKinds: readonly AttentionKind[];
  /** Channel IDs currently claimed by an active `channel.intake` contribution. */
  readonly takenOverChannels?: readonly string[];
  /** Channel IDs excluded from owner traffic (active takeovers plus paused channels awaiting owner release). */
  readonly heldChannels?: readonly string[];
  readonly channels: readonly RemoteControlChannelView[];
  readonly pendingBinds: readonly RemoteControlPendingBindView[];
  readonly activeCardCount: number;
}







export interface ModelProviderCatalogItem {
  readonly key: string;
  readonly providerId: string;
  readonly label: string;
  readonly source: "runtime" | "plugin";
  readonly runtimeId?: string;
  readonly runtimeLabel?: string;
  readonly accountSignIn?: boolean;
  readonly requiresApiKey?: boolean;
  readonly added: boolean;
  readonly pluginId?: string;
}

export interface ModelProviderCatalogResult {
  readonly items: readonly ModelProviderCatalogItem[];
}

export interface AttachModelProviderInput {
  readonly key: string;
  readonly apiKey?: string;
}

export interface DetachModelProviderInput {
  readonly key: string;
}

export interface DetachModelProviderResult {
  readonly ok: true;
  readonly key: string;
  readonly removed: boolean;
}

// ---------------------------------------------------------------------------
// Browser Testing, Multi-Profile & Live Viewport
// ---------------------------------------------------------------------------

export const BROWSER_TABS_UPDATED_TOPIC = "browser.tabs.updated";
export const BROWSER_CURSOR_TOPIC = "browser.cursor";
export const BROWSER_PROFILES_UPDATED_TOPIC = "browser.profiles.updated";
export const BROWSER_EVENT_TOPIC = "browser.event";

export type BrowserProfileScope = "global" | "project";
export type BrowserHostKind = "embedded" | "external";
export type BrowserProfileHostPreference = "auto" | "external";
export type BrowserContextKind = "ephemeral" | "fork" | "named";
export type BrowserLeaseConflictPolicy = "wait" | "fork" | "fail";
/** `idle`: the owning session finished its run; it may pick the tab up again later. */
export type BrowserTabControlState = "agent" | "manual" | "paused_auth" | "idle";
export type BrowserRulePolicy = "allow" | "ask" | "deny";

export interface BrowserProfileLeaseView {
  readonly holderKind: "agent" | "human";
  readonly holderId: string;
  readonly sessionId?: string;
  readonly acquiredAt: number;
}

export interface BrowserProfileView {
  readonly id: string;
  readonly name: string;
  readonly scope: BrowserProfileScope;
  readonly projectPath?: string;
  readonly description?: string;
  readonly startUrl?: string;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly boundOrigins: readonly string[];
  readonly snapshotCount: number;
  readonly lease?: BrowserProfileLeaseView;
  readonly processRunning?: boolean;
  /** `auto` uses the embedded browser when the connected host supports persistent contexts. */
  readonly hostPreference: BrowserProfileHostPreference;
  /** True when existing external sign-ins could not be carried over to the embedded browser. */
  readonly signInRequired?: true;
  /** True when declared in `.mira/browser.yml` but not yet created locally. */
  readonly declaredOnly?: boolean;
}

export interface BrowserProfileSnapshotView {
  readonly id: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly name: string;
  readonly createdAt: number;
  readonly origins: readonly string[];
  readonly cookieCount: number;
  readonly earliestCookieExpiry?: number;
  readonly possiblyExpired: boolean;
}

export interface BrowserViewportSize {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly mobile: boolean;
}

/**
 * `auto`: the remote viewport follows the user's panel size.
 * `preset`: a fixed size chosen by the user or the agent (`resize`).
 */
export type BrowserViewportMode = "auto" | "preset";

export interface BrowserSetViewportInput {
  readonly tabId: string;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: number;
  readonly mobile?: boolean;
  readonly mode?: BrowserViewportMode;
  /** `stage`: automatic panel-size sync; ignored for size when the tab is in `preset` mode. */
  readonly source?: "stage" | "user";
}

export interface BrowserSetViewportResult {
  readonly ok: true;
  readonly applied: boolean;
  readonly viewport: BrowserViewportSize;
  readonly viewportMode: BrowserViewportMode;
}

export interface BrowserSelectionResult {
  readonly text: string;
  readonly url: string;
  readonly title: string;
}

export interface BrowserInputResult {
  readonly ok: true;
  readonly text?: string;
  /** CSS cursor under the pointer after a `mouseMoved` event. */
  readonly cursor?: string;
}

export type BrowserTabLoadErrorReason =
  | "blocked_rule"
  | "blocked_private"
  | "declined"
  | "dns"
  | "network";

export interface BrowserTabLoadError {
  readonly code: string;
  readonly reason: BrowserTabLoadErrorReason;
}

export interface BrowserTabView {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly profileName: string;
  readonly profileId?: string;
  readonly contextKind: BrowserContextKind;
  /** Original profile name when this tab was moved to an ephemeral context for security isolation (`"ephemeral"` if it was already ephemeral). */
  readonly isolatedFromProfile?: string;
  /** The tab whose page opened this one. */
  readonly openerTabId?: string;
  readonly controlState: BrowserTabControlState;
  readonly ownerSessionId?: string;
  readonly rootSessionId?: string;
  readonly pauseReason?: string;
  readonly viewport: BrowserViewportSize;
  readonly viewportMode?: BrowserViewportMode;
  readonly loading: boolean;
  readonly loadError?: BrowserTabLoadError;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly activeStep?: string;
  readonly screencastActive?: boolean;
  readonly viewerCount?: number;
  readonly externalCdp?: boolean;
  /** `browser.reveal` can show this tab in a real browser window. */
  readonly headed?: boolean;
  /** Set while a connected browser host manages the page and can show it natively. */
  readonly hostTargetId?: string;
  /** Where this tab is currently running (`embedded` desktop browser vs `external` browser). */
  readonly host: BrowserHostKind;
  /** Site icon as a `data:` URL. */
  readonly icon?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * `tunnel`: a local network tool captures all traffic. `proxy-bypassed`: a system proxy
 * is set, but the built-in browser connects directly and does not use it.
 */
export type BrowserNetworkRoute = "tunnel" | "proxy-bypassed" | "direct";

export interface BrowserExitView {
  readonly ip: string;
  readonly country?: string;
  readonly region?: string;
  readonly city?: string;
  readonly organization?: string;
  readonly timezone?: string;
}

export interface BrowserFingerprintView {
  /** Short digest of the values websites commonly combine to recognize a browser. */
  readonly id: string;
  readonly userAgent: string;
  readonly platform: string;
  readonly languages: readonly string[];
  readonly timezone: string;
  readonly webdriver: boolean;
  readonly cpuCores: number;
  readonly screen: string;
  readonly renderer: string;
  readonly webrtcAddresses: readonly string[];
}

export interface BrowserEnvironmentCheck {
  readonly id:
    | "route"
    | "exit"
    | "timezone"
    | "automation"
    | "headless"
    | "graphics"
    | "webrtc";
  readonly status: "pass" | "warn" | "unknown";
}

/** What websites can observe about the built-in browser (`browser.environment`). */
export interface BrowserEnvironmentView {
  readonly network: {
    readonly route: BrowserNetworkRoute;
    readonly systemProxy?: string;
    /** Absent when the lookup service could not be reached. */
    readonly exit?: BrowserExitView;
    /** Exit seen by Cloudflare; differs from `exit` when traffic is split by site. */
    readonly cloudflare?: BrowserExitView;
  };
  /** Absent without an open tab. */
  readonly fingerprint?: BrowserFingerprintView;
  readonly checks: readonly BrowserEnvironmentCheck[];
}

/** Travel time of the on-screen agent pointer; watched actions land once it arrives. */
export const BROWSER_POINTER_GLIDE_MS = 240;

export type BrowserCursorActionKind =
  | "move"
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "select"
  | "scroll"
  | "scan"
  | "thinking"
  | "paused";

export interface BrowserDomHighlightBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly ref?: string;
  readonly role?: string;
  readonly tag?: string;
  readonly name?: string;
}

export interface BrowserCursorEvent {
  readonly tabId: string;
  readonly kind: BrowserCursorActionKind;
  /** CSS pixel coordinates relative to current viewport. */
  readonly x?: number;
  readonly y?: number;
  /** Target DOM element bounding box in remote viewport CSS pixels. */
  readonly box?: BrowserDomHighlightBox;
  /** Scroll vector for directional scroll animation. */
  readonly deltaY?: number;
  readonly label?: string;
  readonly timestamp: number;
}

/**
 * What deciding a pending approval will do, set by Core on the approval `detail`.
 * Absent fields mean an ordinary tool call: a session grant covers later calls of
 * the same tool, and a deny note reaches the agent.
 */
export interface ApprovalEffects {
  /**
   * `request`: nothing is remembered beyond this request. `site`: a browser origin,
   * remembered for the session, or saved when allowed always.
   */
  readonly approvalGrant?: "request" | "site";
  /** A note sent with a deny is discarded. */
  readonly approvalNoteDropped?: true;
}

export interface BrowserActuationRule {
  readonly pattern: string;
  readonly policy: BrowserRulePolicy;
  readonly scope?: "global" | "project";
}

export interface BrowserEngineStatus {
  readonly activeBinary?: string;
  readonly activeKind: "cft" | "system" | "none";
  readonly version?: string;
  readonly managedVersion: string;
  readonly managedInstalled: boolean;
  readonly managedPath?: string;
  readonly externalCdpEnabled: boolean;
  readonly externalCdpUrl?: string;
}

export interface BrowserConsoleDiagnostic {
  readonly level: "log" | "info" | "warn" | "error" | "exception";
  readonly text: string;
  readonly url?: string;
  readonly timestamp: number;
}

export interface BrowserNetworkDiagnostic {
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly errorText?: string;
  readonly blockedReason?: string;
  readonly timestamp: number;
}

export interface BrowserDialogRecord {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload";
  readonly message: string;
  readonly action: "accept" | "dismiss";
  readonly promptText?: string;
  readonly timestamp: number;
}

export interface BrowserDiagnosticsView {
  readonly tabId: string;
  readonly url: string;
  readonly console: readonly BrowserConsoleDiagnostic[];
  readonly failedRequests: readonly BrowserNetworkDiagnostic[];
  readonly dialogs: readonly BrowserDialogRecord[];
  readonly screencastActive: boolean;
  readonly viewerCount: number;
}

export interface BrowserScreenshotArtifact {
  readonly path: string;
  readonly sha256: string;
  readonly url: string;
  readonly at: number;
}

export interface BrowserHostFacts {
  readonly profile: string;
  readonly contextKind: BrowserContextKind;
  readonly visitedOrigins: readonly string[];
  readonly blockedRequests: Readonly<Record<string, number>>;
  readonly userDeclined: readonly string[];
  readonly dialogs: readonly BrowserDialogRecord[];
  readonly uncaughtErrors: number;
  readonly failedRequests: number;
  readonly screenshots: readonly BrowserScreenshotArtifact[];
  readonly finalState?: {
    readonly url: string;
    readonly title: string;
    readonly screenshotSha256?: string;
  };
}

export interface BrowserFrameHeader {
  readonly tabId: string;
  readonly seq: number;
  readonly deviceWidth: number;
  readonly deviceHeight: number;
  readonly pageScaleFactor: number;
  readonly offsetTop: number;
  readonly scrollOffsetX: number;
  readonly scrollOffsetY: number;
}

export type BrowserInputEvent =
  | {
      readonly kind: "mouse";
      readonly type: "mouseMoved" | "mousePressed" | "mouseReleased";
      readonly x: number;
      readonly y: number;
      readonly button?: "none" | "left" | "middle" | "right";
      readonly clickCount?: number;
      readonly modifiers?: number;
    }
  | {
      readonly kind: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers?: number;
    }
  | {
      readonly kind: "key";
      readonly type: "keyDown" | "keyUp" | "rawKeyDown" | "char";
      readonly key: string;
      readonly code?: string;
      readonly text?: string;
      readonly windowsVirtualKeyCode?: number;
      readonly modifiers?: number;
      readonly commands?: readonly string[];
    }
  | {
      readonly kind: "insertText";
      readonly text: string;
    }
  | {
      readonly kind: "imeComposition";
      readonly text: string;
      readonly selectionStart: number;
      readonly selectionEnd: number;
    }
  | {
      readonly kind: "releaseModifiers";
    }
  | {
      readonly kind: "copySelection";
    };

export interface BrowserStreamAuthMessage {
  readonly type: "auth";
  readonly token?: string;
  readonly tabId: string;
}

/** Server → viewer JSON text message on `/browser-stream`: page cursor changed. */
export interface BrowserStreamCursorMessage {
  readonly type: "cursor";
  readonly cursor: string;
}

export const STORAGE_OVERVIEW_UPDATED_TOPIC = "storage.overview.updated";
export const STORAGE_RUN_UPDATED_TOPIC = "storage.run.updated";

export interface StorageLabel {
  readonly en: string;
  readonly zh: string;
}

export type StorageKeepReason =
  | "running"
  | "waiting"
  | "pinned"
  | "undelivered"
  | "open_todos"
  | "has_session"
  | "not_archived"
  | "too_recent"
  | "in_use"
  | "current_version"
  | "previous_version"
  | "pending_upgrade"
  | "dirty"
  | "untracked"
  | "unpushed"
  | "locked"
  | "outside_root"
  | "symlink"
  | "protected"
  | "already_gone"
  | "changed"
  | "unknown";

export interface StorageCategoryView {
  readonly id: string;
  readonly areaId: string;
  readonly label: StorageLabel;
  readonly description: StorageLabel;
  readonly content: boolean;
  readonly ageApplies: boolean;
  readonly reclaimableBytes: number | null;
  readonly itemCount: number | null;
}

export interface StorageAreaView {
  readonly id: string;
  readonly label: StorageLabel;
  readonly bytes: number | null;
  readonly error?: string;
}

/** Background compression of older session records. `waiting` means it waits for running sessions. */
export interface StorageCompressionStatus {
  readonly state: "running" | "waiting" | "done";
  /** From 0 to 1. */
  readonly progress: number;
  readonly savedBytes: number;
}

export interface StorageOverview {
  /** Missing until compression has started. */
  readonly compression?: StorageCompressionStatus;
  readonly scanning: boolean;
  readonly scannedAt: number | null;
  readonly totalBytes: number;
  readonly reclaimableBytes: number;
  readonly areas: readonly StorageAreaView[];
  readonly categories: readonly StorageCategoryView[];
}

export interface StoragePreviewItem {
  readonly id: string;
  readonly label: string;
  readonly bytes: number | null;
  readonly lastUsedAt?: number;
}

export interface StoragePreviewKeptItem {
  readonly id: string;
  readonly label: string;
  readonly bytes: number | null;
  readonly reason: StorageKeepReason;
  readonly detail?: string;
}

export interface StoragePreviewCategory {
  readonly id: string;
  readonly content: boolean;
  readonly itemCount: number;
  readonly bytes: number;
  readonly items: readonly StoragePreviewItem[];
  readonly kept: readonly StoragePreviewKeptItem[];
  readonly keptCount: number;
  readonly error?: string;
}

export interface StoragePreview {
  readonly planId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly olderThanDays: number;
  readonly itemCount: number;
  readonly bytes: number;
  readonly requiresPermanentConfirmation: boolean;
  readonly categories: readonly StoragePreviewCategory[];
}

export type StorageRunState =
  | "awaiting_confirmation"
  | "running"
  | "done"
  | "cancelled"
  | "interrupted";

export type StorageRunTrigger = "manual" | "automatic" | "compact";

export interface StorageRunCategorySummary {
  readonly id: string;
  readonly label: StorageLabel;
  readonly removed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly freedBytes: number;
  readonly total: number;
}

export interface StorageRunIssue {
  readonly categoryId: string;
  readonly label: string;
  readonly outcome: "skipped" | "failed";
  readonly reason: string;
  readonly detail?: string;
}

export interface StorageRunPendingItem {
  readonly categoryId: string;
  readonly label: string;
  readonly bytes: number | null;
  readonly lastUsedAt?: number;
}

export interface StorageRun {
  readonly id: string;
  readonly trigger: StorageRunTrigger;
  readonly state: StorageRunState;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly total: number;
  readonly processed: number;
  readonly removed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly freedBytes: number;
  readonly estimatedBytes: number;
  readonly olderThanDays?: number;
  readonly requiresPermanentConfirmation: boolean;
  readonly pendingItems?: readonly StorageRunPendingItem[];
  readonly categories: readonly StorageRunCategorySummary[];
  readonly issues: readonly StorageRunIssue[];
  readonly counts?: Readonly<Record<string, number>>;
}

export interface StorageHistoryResult {
  readonly runs: readonly StorageRun[];
}

export interface StoragePolicyRule {
  readonly enabled: boolean;
  readonly days: number;
}

export interface StoragePolicyRuleSet {
  readonly subagentSessions: StoragePolicyRule;
  readonly subagentTranscripts: StoragePolicyRule;
  readonly archivedTranscripts: StoragePolicyRule;
}

export interface StoragePolicyFixedRule {
  readonly id: string;
  readonly days: number;
}

export interface StoragePolicy {
  readonly subagentSessions: StoragePolicyRule;
  readonly subagentTranscripts: StoragePolicyRule;
  readonly archivedTranscripts: StoragePolicyRule;
  readonly defaults: StoragePolicyRuleSet;
  readonly fixedRules: readonly StoragePolicyFixedRule[];
  readonly worktrees: {
    readonly archivedDays: number;
  };
}

export {
  classifyAgentAttention,
  classifyAgentsAttention,
  indexAttentionAlerts,
  isUserAttention,
  resolveLeadPhase,
  type AgentAttention,
  type AgentAttentionOwner,
  type AgentAttentionReason,
  type AttentionAgentLike,
  type AttentionAlertIndex,
  type AttentionAlertLike,
  type AttentionSessionLike,
  type ClassifyAgentAttentionContext,
  type ClassifyAgentsAttentionContext,
  type LeadPhase,
  type ResolveLeadPhaseInput,
} from "./agent-attention.ts";
export { formatTokenCount, type FormatTokenCountOptions } from "./token-format.ts";
export {
  DEFAULT_USAGE_LIMIT,
  DEFAULT_USAGE_RANGE,
  MAX_USAGE_LIMIT,
  USAGE_RANGES,
  formatUsageUsd,
  isUsageRange,
  type UsageBackfillStatus,
  type UsageDayBucket,
  type UsageModelRow,
  type UsageOverview,
  type UsageProjectRow,
  type UsageRange,
  type UsageSessionRow,
  type UsageTotals,
} from "./usage.ts";
export {
  MIRA_REPOSITORY,
  compareReleaseVersions,
  parseReleaseVersion,
  type ReleaseVersion,
} from "./release-version.ts";
export {
  comparePinnedOrder,
  mergePinnedOrder,
  resolvePinToTop,
  type PinnedOrderFields,
  type PinToTopOrders,
} from "./session-pin-order.ts";
export {
  MAX_TEAM_CONTRACTS,
  MAX_TEAM_CONTRACT_BODY_BYTES,
  MAX_TEAM_CONTRACT_HISTORY,
  MAX_TEAM_PLAN_TASKS_PER_THREAD,
  MAX_TEAM_PLAN_THREADS,
  TEAM_CONTRACT_ID_RE,
  TEAM_PLAN_THREAD_ID_RE,
  VALID_TEAM_SHAPES,
  isValidTeamShape,
  mapPlanThreadStateToUserStatus,
  synthesizeTeamPlan,
  validateTeamPlanInput,
  type TeamContract,
  type TeamContractLookupResult,
  type TeamContractVersionSnapshot,
  type TeamPlanAgentSnapshot,
  type TeamPlanBriefEntry,
  type TeamPlanManifest,
  type TeamPlanThreadSpec,
  type TeamPlanThreadState,
  type TeamPlanThreadView,
  type TeamPlanView,
  type TeamShape,
  type TeamSizingProfile,
  type TeamSizingSuggestion,
  type TeamTimelineEvent,
  type TeamTimelineEventKind,
  type TeamTimelineResult,
  type TeamUserStatus,
} from "./team-plan.ts";
export {
  formatUserPromptDisplayPlainText,
  formatUserPromptDisplaySummary,
  isUserPromptDisplay,
  parseLeadingSkillBlock,
  stripLeadingSkillBlock,
  type PromptDisplayComment,
  type PromptDisplayIssue,
  type PromptDisplaySkill,
  type UserPromptDisplay,
} from "./prompt-display.ts";
