import type { GithubAppService } from "../github-app-service.ts";
import type { Kernel } from "@mira/kernel";
import type { UiEvent } from "@mira/ui-api";
import type { AgentService } from "../agent-service.ts";
import type { AttentionService } from "../attention/attention-service.ts";
import type { AppPluginHost } from "../app-plugin-host.ts";
import type { PrivacyService } from "../privacy/privacy-service.ts";
import type { AttachmentService } from "../attachment-service.ts";
import type { AutomationService } from "../automation-service.ts";
import type { AutopilotService } from "../autopilot/autopilot-service.ts";
import type { WorkspaceCapabilityService } from "../capability-service.ts";
import type { ChangeGateService } from "../change-gate-service.ts";
import type { ChannelService } from "../channel-service.ts";
import type { CoreCommandRegistry } from "../command-registry.ts";
import type { DeepLinkService } from "../deeplink-service.ts";
import type {
  KeybindingRegistry,
  LayeredConfigService,
  PromptTemplateRegistry,
} from "../config/index.ts";
import type { GitService } from "../git-service.ts";
import type { HabitService } from "../habit-service.ts";
import type { HeavyTaskService } from "../heavy-task-service.ts";
import type { HookService } from "../hook-service.ts";
import type { MemoryService } from "../memory-service.ts";
import type { MiraConfigStore } from "../mira-config.ts";
import type { ModelService } from "../model-service.ts";
import type { NotificationService } from "../notification-service.ts";
import type { PluginUpdateWatcher } from "../plugin-watcher.ts";
import type { PerfService } from "../perf-service.ts";
import type { DebugLogService } from "../debug-log-service.ts";
import type { OpenInService } from "../open-in-service.ts";
import type { PowerService } from "../power/power-service.ts";
import type { CliShimService } from "../cli-shim-service.ts";
import type { AutostartService } from "../autostart/autostart-service.ts";
import type { DaemonService } from "../daemon/daemon-service.ts";
import type { UpdateService } from "../update/update-service.ts";
import type { DeviceService } from "../devices/device-service.ts";
import type { ComposerCompletionService } from "../composer-completion-service.ts";
import type { SkinService } from "../skin-service.ts";
import type { PromptHistoryService } from "../prompt-history-service.ts";
import type { RemoteControlService } from "../remote-control/remote-control-service.ts";
import type { SecretaryService } from "../secretary/secretary-service.ts";
import type { RoleRegistry } from "../role-registry.ts";
import type { RuntimeService } from "../runtime-service.ts";
import type { SecretService } from "../secret-store.ts";
import type { SessionInboxService } from "../session-inbox.ts";
import type { SessionService } from "../session-service.ts";
import type { SlashCommandRegistry } from "../slash-command-registry.ts";
import type { StatusService } from "../status-service.ts";
import type { StorageService } from "../storage/index.ts";
import type { UsageService } from "../usage/index.ts";
import type { TeamModeService } from "../team-mode-service.ts";
import type { PlanModeService } from "../plan-mode-service.ts";
import type { TeamService } from "../team-service.ts";
import type { TeamWatchService } from "../team-watch-service.ts";
import type { UnattendedService } from "../unattended-service.ts";
import type { PresenceService } from "../presence-service.ts";
import type { UserShellService } from "../user-shell-service.ts";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result: unknown;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: "event";
  readonly params: UiEvent;
}

export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

export class RpcParamError extends Error {
  readonly code = RPC_INVALID_PARAMS;
}

export class RpcMethodNotFoundError extends Error {
  readonly code = RPC_METHOD_NOT_FOUND;
}

export interface CoreRpcRouterOptions {
  readonly pluginsConfigPath?: string;
  readonly attachmentsDir?: string;
  /** When true (one-shot headless CLI), skip background schedulers & file watchers. */
  readonly headless?: boolean;
  /** Startup check on a copy of the data: loads everything but never starts or continues work. */
  readonly probe?: boolean;
  /** Hosting mode of the current Core process (`launchd` | `sidecar` | `foreground`). */
  readonly daemonMode?: import("@mira/ui-api").DaemonMode;
  /** ISO timestamp when this Core instance started. */
  readonly startedAt?: string;
  /** Optional override for the machine-wide heavy-task slot directory (used in tests). */
  readonly heavyTasksSlotDir?: string;
  /** Callback to request an orderly shutdown of the current Core server process. */
  readonly requestSelfShutdown?: () => void;
}

export interface WorkspaceRecord {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly addedAt: number;
  readonly pinned?: boolean;
}

export interface RpcContext {
  readonly kernel: Kernel;
  readonly commands: CoreCommandRegistry;
  readonly runtimes: RuntimeService;
  readonly sessions: SessionService;
  readonly userShell: UserShellService;
  readonly inbox: SessionInboxService;
  readonly models: ModelService;
  readonly capabilities: WorkspaceCapabilityService;
  readonly memory: MemoryService;
  readonly habits: HabitService;
  readonly presence: PresenceService;
  readonly git: GitService;
  readonly attachments: AttachmentService;
  readonly status: StatusService;
  readonly power: PowerService;
  readonly autostart: AutostartService;
  readonly perf: PerfService;
  readonly debugLog: DebugLogService;
  readonly heavyTasks: HeavyTaskService;
  readonly openIn: OpenInService;
  readonly githubApp: GithubAppService;
  readonly cliShim: CliShimService;
  readonly daemon: DaemonService;
  readonly update: UpdateService;
  readonly devices: DeviceService;
  readonly attention: AttentionService;
  readonly secretary: SecretaryService;
  readonly remoteControl?: RemoteControlService;
  readonly teams: TeamService;
  readonly teamMode: TeamModeService;
  readonly planMode: PlanModeService;
  readonly teamWatch: TeamWatchService;
  readonly roles: RoleRegistry;
  readonly agents: AgentService;
  readonly hooks: HookService;
  readonly automations: AutomationService;
  readonly autopilot: AutopilotService;
  readonly channels: ChannelService;
  readonly notifications: NotificationService;
  readonly changeGate: ChangeGateService;
  readonly deeplinks: DeepLinkService;
  readonly appHost: AppPluginHost;
  readonly configService: LayeredConfigService;
  readonly privacy: PrivacyService;
  readonly storage: StorageService;
  readonly usage: UsageService;
  readonly prompts: PromptTemplateRegistry;
  readonly keybindings: KeybindingRegistry;
  readonly promptHistory: PromptHistoryService;
  readonly composerCompletion: ComposerCompletionService;
  readonly skins: SkinService;
  readonly slashCommands: SlashCommandRegistry;
  readonly unattended: UnattendedService;
  readonly pluginWatcher: PluginUpdateWatcher;
  readonly fallbackWorkspaces: Map<
    string,
    { id: string; name: string; path: string; addedAt: number; pinned?: boolean }
  >;
  getConfigStore(): MiraConfigStore;
  getSecrets(): SecretService;
  listWorkspaces(): Promise<WorkspaceRecord[]>;
  emitWorkspacesUpdated(): Promise<void>;
  persistPluginsConfig(): void;
}
