import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { serializePluginsYaml, type Kernel, type Unsubscribe } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import type { CallerContext, UiEvent } from "@mira/ui-api";
import { AgentService } from "./agent-service.ts";
import {
  ATTENTION_SERVICE_NAME,
  AttentionService,
} from "./attention/attention-service.ts";
import { APP_SERVICE_NAME, AppPluginHost } from "./app-plugin-host.ts";
import {
  AUX_MODEL_SERVICE_NAME,
  AuxModelService,
} from "./aux-model-service.ts";
import { AttachmentService } from "./attachment-service.ts";
import { AutomationService } from "./automation-service.ts";
import {
  AUTOPILOT_SERVICE_NAME,
  AutopilotService,
} from "./autopilot/autopilot-service.ts";
import {
  formatSecretaryAutopilotNotice,
  registerBuiltinAutopilotDrivers,
} from "./autopilot/autopilot-driver.ts";
import { registerAutopilotRpcCommands } from "./autopilot/autopilot-rpc.ts";
import {
  isExternalAutopilotStartCall,
  summarizeExternalStartResult,
} from "./autopilot/autopilot-suggestion.ts";
import { registerBuiltinSkills } from "./builtin-skills/index.ts";
import { WorkspaceCapabilityService } from "./capability-service.ts";
import {
  CHANGE_GATE_SERVICE_NAME,
  ChangeGateService,
} from "./change-gate-service.ts";
import { ChannelService } from "./channel-service.ts";
import {
  DEEPLINK_SERVICE_NAME,
  DeepLinkService,
} from "./deeplink-service.ts";
import {
  NOTIFICATION_SERVICE_NAME,
  NotificationService,
} from "./notification-service.ts";
import { CoreCommandRegistry } from "./command-registry.ts";
import {
  KeybindingRegistry,
  type LayeredConfigService,
  PromptTemplateRegistry,
} from "./config/index.ts";
import { GitService } from "./git-service.ts";
import { ENCODING_GUARD_SERVICE } from "@mira/tool-api";
import { createEncodingGuardService } from "./encoding-guard.ts";
import { HookService } from "./hook-service.ts";
import { createCoreTranslator, resolveCoreLocale, type CoreLocale } from "./i18n/index.ts";
import { inferMiraHomeDir } from "./mira-config.ts";
import { MemoryService } from "./memory-service.ts";
import { HABIT_SERVICE_NAME, HabitService } from "./habit-service.ts";
import { PRESENCE_SERVICE_NAME, PresenceService } from "./presence-service.ts";
import { MiraConfigStore } from "./mira-config.ts";
import { ModelService } from "./model-service.ts";
import { resolveLayeredConfigService } from "./parity-config.ts";
import { PluginUpdateWatcher } from "./plugin-watcher.ts";
import { PRIVACY_SERVICE_NAME, PrivacyService } from "./privacy/privacy-service.ts";
import { resolvePrivacyConfig } from "./config/config-schema.ts";
import { PerfService } from "./perf-service.ts";
import { DebugLogService } from "./debug-log-service.ts";
import {
  HEAVY_TASKS_SERVICE_NAME,
  HeavyTaskService,
} from "./heavy-task-service.ts";
import { OPEN_IN_SERVICE_NAME, OpenInService } from "./open-in-service.ts";
import { PowerService } from "./power/power-service.ts";
import { AutostartService } from "./autostart/autostart-service.ts";
import { CliShimService } from "./cli-shim-service.ts";
import { DaemonService, resolveDefaultCoreVersion } from "./daemon/daemon-service.ts";
import { UpdateService } from "./update/update-service.ts";
import {
  DEVICE_SERVICE_NAME,
  DeviceService,
} from "./devices/device-service.ts";
import {
  assertCommandAllowedForCaller,
  isCommandAllowedForCaller,
} from "./devices/remote-scopes.ts";
import {
  BROWSER_SERVICE_NAME,
  BrowserService,
} from "./browser/index.ts";
import { registerBrowserRpcCommands } from "./rpc/browser-rpc.ts";
import { registerCliRpcCommands } from "./rpc/cli-rpc.ts";
import { registerDaemonRpcCommands } from "./rpc/daemon-rpc.ts";
import { registerUpdateRpcCommands } from "./rpc/update-rpc.ts";
import { registerRemoteControlRpcCommands } from "./rpc/remote-control-rpc.ts";
import { registerRemoteRpcCommands } from "./rpc/remote-rpc.ts";
import { registerSecretaryRpcCommands } from "./rpc/secretary-rpc.ts";
import {
  REMOTE_CONTROL_SERVICE_NAME,
  RemoteControlService,
} from "./remote-control/remote-control-service.ts";
import { ComposerCompletionService } from "./composer-completion-service.ts";
import { SkinService } from "./skin-service.ts";
import { PromptHistoryService } from "./prompt-history-service.ts";
import { registerAgentsRpcCommands } from "./rpc/agents-rpc.ts";
import { registerAutomationRpcCommands } from "./rpc/automation-rpc.ts";
import { registerCapabilityRpcCommands } from "./rpc/capability-rpc.ts";
import { registerChannelRpcCommands } from "./rpc/channel-rpc.ts";
import { registerChangeGateRpcCommands } from "./rpc/change-gate-rpc.ts";
import { registerProjectRpcCommands } from "./rpc/project-rpc.ts";
import { registerNotificationRpcCommands } from "./rpc/notification-rpc.ts";
import { registerConfigRpcCommands } from "./rpc/config-rpc.ts";
import { registerDeepLinkRpcCommands } from "./rpc/deeplink-rpc.ts";
import { registerFlowRpcCommands } from "./rpc/flow-rpc.ts";
import { registerGitRpcCommands } from "./rpc/git-rpc.ts";
import { registerHookRpcCommands } from "./rpc/hook-rpc.ts";
import { registerMemoryRpcCommands } from "./rpc/memory-rpc.ts";
import { registerHabitsRpcCommands } from "./rpc/habits-rpc.ts";
import { registerBriefingRpcCommands } from "./rpc/briefing-rpc.ts";
import { registerPresenceRpcCommands } from "./rpc/presence-rpc.ts";
import { registerModelRpcCommands } from "./rpc/model-rpc.ts";
import { isRecord } from "./rpc/params.ts";
import { registerPluginRpcCommands } from "./rpc/plugin-rpc.ts";
import { registerPerfRpcCommands } from "./rpc/perf-rpc.ts";
import { registerDebugLogRpcCommands } from "./rpc/debug-log-rpc.ts";
import { registerHeavyTasksRpcCommands } from "./rpc/heavy-tasks-rpc.ts";
import { registerPowerRpcCommands } from "./rpc/power-rpc.ts";
import { registerAutostartRpcCommands } from "./rpc/autostart-rpc.ts";
import { registerRuntimeRpcCommands } from "./rpc/runtime-rpc.ts";
import { registerScheduleRpcCommands } from "./rpc/schedule-rpc.ts";
import { registerSessionRpcCommands } from "./rpc/session-rpc.ts";
import { registerPlanRpcCommands } from "./rpc/plan-rpc.ts";
import { registerReminderRpcCommands } from "./rpc/reminder-rpc.ts";
import { registerPrivacyRpcCommands } from "./rpc/privacy-rpc.ts";
import { registerStatusRpcCommands } from "./rpc/status-rpc.ts";
import { registerStorageRpcCommands } from "./rpc/storage-rpc.ts";
import { registerUsageRpcCommands } from "./rpc/usage-rpc.ts";
import { registerTeamRpcCommands } from "./rpc/team-rpc.ts";
import { registerToolsRpcCommands } from "./rpc/tools-rpc.ts";
import { registerUnattendedRpcCommands } from "./rpc/unattended-rpc.ts";
import { registerGithubAppRpcCommands } from "./rpc/github-app-rpc.ts";
import { GITHUB_APP_SERVICE_NAME, GithubAppService } from "./github-app-service.ts";
import {
  RPC_INTERNAL_ERROR,
  RPC_INVALID_REQUEST,
  RpcMethodNotFoundError,
  RpcParamError,
  type CoreRpcRouterOptions,
  type JsonRpcErrorObject,
  type JsonRpcErrorResponse,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type JsonRpcSuccessResponse,
  type RpcContext,
  type WorkspaceRecord,
} from "./rpc/types.ts";
import { registerWorkspaceRpcCommands } from "./rpc/workspace-rpc.ts";
import { RoleRegistry } from "./role-registry.ts";
import { RuntimeService } from "./runtime-service.ts";
import {
  SECRETARY_SERVICE_NAME,
  SecretaryService,
} from "./secretary/secretary-service.ts";
import { createSecretService, type SecretService } from "./secret-store.ts";
import { SessionInboxService } from "./session-inbox.ts";
import { AppError, SessionService } from "./session-service.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";
import { StatusService } from "./status-service.ts";
import { STORAGE_SERVICE_NAME, StorageService } from "./storage/index.ts";
import { USAGE_SERVICE_NAME, UsageService } from "./usage/index.ts";
import { TeamModeService } from "./team-mode-service.ts";
import { PlanModeService } from "./plan-mode-service.ts";
import { TeamService } from "./team-service.ts";
import { TeamWatchService } from "./team-watch-service.ts";
import { UnattendedService } from "./unattended-service.ts";
import {
  USER_SHELL_SERVICE_NAME,
  UserShellService,
} from "./user-shell-service.ts";
import {
  type AskManager,
  registerCoreAgentTools,
  registerCoreAskTool,
  registerCoreAstEditTool,
  registerCoreAutomationTool,
  registerCoreReminderTools,
  registerCoreBashTool,
  registerCoreBrowserTool,
  registerCoreDebugTool,
  registerCoreEvalTool,
  registerCoreFileTools,
  registerCoreLspTool,
  registerCoreMcpSignInTool,
  registerCoreOutcomeTool,
  registerCorePrivacyTools,
  registerCoreSessionNoteTool,
  registerCoreSelectModelTool,
  registerCoreTeamModeTool,
  registerCorePlanModeTools,
  registerCoreTodoTool,
  registerCoreUnattendedTools,
  registerCoreWebSearchTool,
} from "./tools/index.ts";

export {
  RpcMethodNotFoundError,
  RpcParamError,
  type CoreRpcRouterOptions,
  type JsonRpcErrorObject,
  type JsonRpcErrorResponse,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type JsonRpcSuccessResponse,
  type WorkspaceRecord,
};

export class CoreRpcRouter {
  readonly runtimes: RuntimeService;
  readonly sessions: SessionService;
  readonly userShell: UserShellService;
  readonly inbox: SessionInboxService;
  readonly models: ModelService;
  readonly auxModel: AuxModelService;
  readonly capabilities: WorkspaceCapabilityService;
  readonly memory: MemoryService;
  readonly habits: HabitService;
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
  readonly browser: BrowserService;
  readonly secretary: SecretaryService;
  readonly unsubAutopilotDrivers: Unsubscribe;
  readonly remoteControl: RemoteControlService;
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
  private readonly composerCompletion: ComposerCompletionService;
  private readonly skins: SkinService;
  readonly slashCommands: SlashCommandRegistry;
  readonly unattended: UnattendedService;
  readonly presence: PresenceService;
  readonly pluginWatcher: PluginUpdateWatcher;
  readonly commands: CoreCommandRegistry;
  private readonly kernel: Kernel;
  private readonly bashJobs: ReturnType<typeof registerCoreBashTool>;
  private readonly evalManager: ReturnType<typeof registerCoreEvalTool>;
  private readonly debugTool: ReturnType<typeof registerCoreDebugTool>;
  private readonly pluginsConfigPath?: string;
  private readonly fallbackWorkspaces = new Map<
    string,
    { id: string; name: string; path: string; addedAt: number }
  >();
  private eventSeq = 0;
  private readonly callerStorage = new AsyncLocalStorage<CallerContext>();
  private readonly reservedLocalPorts = new Set<number>([43190, 43191, 43192]);

  private readonly hydrationPromises: Promise<void>[] = [];

  constructor(
    kernel: Kernel,
    sessions?: SessionService,
    models?: ModelService,
    git?: GitService,
    options?: CoreRpcRouterOptions,
    capabilities?: WorkspaceCapabilityService,
    attachments?: AttachmentService,
    memory?: MemoryService,
    runtimes?: RuntimeService,
  ) {
    this.kernel = kernel;
    this.models =
      models ??
      kernel.services.tryGet<ModelService>("models") ??
      new ModelService(kernel);
    this.auxModel =
      kernel.services.tryGet<AuxModelService>(AUX_MODEL_SERVICE_NAME) ??
      new AuxModelService(kernel);
    if (!kernel.services.has(AUX_MODEL_SERVICE_NAME)) {
      kernel.services.register(AUX_MODEL_SERVICE_NAME, this.auxModel, "core");
    }
    this.runtimes =
      runtimes ??
      kernel.services.tryGet<RuntimeService>("runtimes") ??
      new RuntimeService(kernel, { configStore: this.models.configStore });
    this.capabilities =
      capabilities ??
      kernel.services.tryGet<WorkspaceCapabilityService>("capabilities") ??
      new WorkspaceCapabilityService(kernel, {
        configStore: this.models.configStore,
        secrets: this.models.secrets,
      });
    this.memory =
      memory ??
      kernel.services.tryGet<MemoryService>("memory") ??
      new MemoryService(kernel, {
        configStore: this.models.configStore,
      });
    this.habits =
      kernel.services.tryGet<HabitService>(HABIT_SERVICE_NAME) ??
      new HabitService(kernel, {
        memory: this.memory,
      });
    if (!kernel.services.tryGet<HabitService>(HABIT_SERVICE_NAME)) {
      kernel.services.register(HABIT_SERVICE_NAME, this.habits, "core");
    }
    registerCoreFileTools(kernel);
    this.evalManager = registerCoreEvalTool(kernel);
    registerCoreTodoTool(kernel);
    registerCoreAskTool(kernel);
    registerCoreOutcomeTool(kernel);
    registerCoreSessionNoteTool(kernel);
    registerCoreMcpSignInTool(kernel);
    registerCoreLspTool(kernel);
    registerCoreAstEditTool(kernel);
    registerCoreWebSearchTool(kernel, this.models.secrets);
    registerCoreBrowserTool(kernel, () => this.browser);
    this.debugTool = registerCoreDebugTool(kernel);
    registerCoreSelectModelTool(kernel);
    registerCoreAgentTools(kernel);
    registerCoreTeamModeTool(kernel);
    registerCorePlanModeTools(kernel);
    registerBuiltinSkills(kernel);
    registerCoreUnattendedTools(kernel);
    registerCorePrivacyTools(kernel);
    registerCoreAutomationTool(kernel);
    registerCoreReminderTools(kernel);
    this.heavyTasks =
      kernel.services.tryGet<HeavyTaskService>(HEAVY_TASKS_SERVICE_NAME) ??
      new HeavyTaskService({
        kernel,
        ...(options?.heavyTasksSlotDir
          ? { slotDir: options.heavyTasksSlotDir }
          : {}),
      });
    if (!kernel.services.has(HEAVY_TASKS_SERVICE_NAME)) {
      kernel.services.register(HEAVY_TASKS_SERVICE_NAME, this.heavyTasks, "core");
    }
    const bashJobs = registerCoreBashTool(kernel);
    this.bashJobs = bashJobs;
    this.attachments =
      attachments ??
      kernel.services.tryGet<AttachmentService>("attachments") ??
      new AttachmentService(options?.attachmentsDir);
    if (!kernel.services.has("attachments")) {
      kernel.services.register("attachments", this.attachments, "core");
    }
    this.sessions = sessions ?? new SessionService(kernel);
    if (!kernel.services.has("sessions")) {
      kernel.services.register("sessions", this.sessions, "core");
    }
    // Re-open persisted outcome decision asks for sessions hydrated before CoreRpcRouter
    // registered the `asks` service (e.g. `mira serve` calls `sessions.hydrateFromStore()` first).
    this.sessions.restorePendingOutcomeDecisions();
    this.userShell =
      kernel.services.tryGet<UserShellService>(USER_SHELL_SERVICE_NAME) ??
      new UserShellService(kernel, {
        sessions: () => this.sessions,
        hooks: () => this.hooks,
      });
    if (!kernel.services.has(USER_SHELL_SERVICE_NAME)) {
      kernel.services.register(USER_SHELL_SERVICE_NAME, this.userShell, "core");
    }
    this.inbox =
      kernel.services.tryGet<SessionInboxService>("inbox") ??
      new SessionInboxService(kernel, this.sessions, {
        configStore: this.models.configStore,
      });
    if (!kernel.services.has("inbox")) {
      kernel.services.register("inbox", this.inbox, "core");
    }
    // Work started here would die with a one-shot process; the next Core picks it up.
    if (options?.probe) this.sessions.setDraining(true);
    if (!options?.headless) {
      this.hydrationPromises.push(
        this.inbox.hydratePending().catch((err: unknown) => {
          console.error("[rpc-router] inbox.hydratePending failed:", err);
        }),
      );
    }
    bashJobs.onNotification(({ sessionId, job, reason, matchedLine }) => {
      if (!sessionId || sessionId === "default") return;
      const title =
        reason === "notify"
          ? `${job.name ?? job.id} matched /${job.notifyPattern ?? ""}/`
          : `${job.name ?? job.id} finished (${job.status}, exit ${job.exitCode ?? "?"})`;
      const detail =
        reason === "notify" && matchedLine
          ? matchedLine
          : job.outputTail || "(no output)";
      const body = `Command: \`${job.command}\`\n\n${detail}`;
      void this.inbox
        .enqueue({
          sessionId,
          kind: reason === "notify" ? "job.notify" : "job.finished",
          sourceId: job.id,
          payload: {
            title,
            name: job.name ?? job.id,
            status: job.status,
            command: job.command,
            exitCode: job.exitCode,
            ...(job.endedAt !== undefined ? { durationMs: job.endedAt - job.startedAt } : {}),
            body,
            refUrl: `proc://${job.id}`,
          },
        })
        .catch((err: unknown) => {
          console.error("[rpc-router] Failed to enqueue bash job notification to inbox:", {
            sessionId,
            jobId: job.id,
            reason,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    });
    this.git =
      git ??
      kernel.services.tryGet<GitService>("git") ??
      new GitService(() => this.getConfigStore());
    if (!kernel.services.has("git")) {
      kernel.services.register("git", this.git, "core");
    }
    this.pluginsConfigPath = options?.pluginsConfigPath;
    this.commands = new CoreCommandRegistry(kernel);
    this.status =
      kernel.services.tryGet<StatusService>("status") ??
      new StatusService(kernel, {
        sessions: this.sessions,
        git: this.git,
        memory: this.memory,
        runtimes: this.runtimes,
        models: this.models,
        configStore: this.models.configStore,
        commands: this.commands,
      });
    this.status.setCommandRegistry(this.commands);
    this.power =
      kernel.services.tryGet<PowerService>("power") ??
      new PowerService(kernel, {
        sessions: this.sessions,
        memory: this.memory,
        configStore: this.models.configStore,
      });
    this.autostart =
      kernel.services.tryGet<AutostartService>("autostart") ??
      new AutostartService(kernel, {
        configStore: this.models.configStore,
      });
    if (!options?.headless) {
      this.autostart.ensureReconciled();
    }
    this.cliShim = new CliShimService({ configStore: this.models.configStore });
    if (!options?.headless) {
      this.cliShim.ensureInstalled();
    }
    this.daemon =
      kernel.services.tryGet<DaemonService>("daemon") ??
      new DaemonService(kernel, {
        sessions: this.sessions,
        power: this.power,
        ...(options?.headless ? { headless: true } : {}),
        ...(options?.daemonMode ? { mode: options.daemonMode } : {}),
        ...(options?.startedAt ? { startedAt: options.startedAt } : {}),
        ...(options?.requestSelfShutdown
          ? { requestSelfShutdown: options.requestSelfShutdown }
          : {}),
      });
    this.openIn =
      kernel.services.tryGet<OpenInService>(OPEN_IN_SERVICE_NAME) ??
      new OpenInService({ getConfigStore: () => this.getConfigStore() });
    if (!kernel.services.has(OPEN_IN_SERVICE_NAME)) {
      kernel.services.register(OPEN_IN_SERVICE_NAME, this.openIn, "core");
    }
    this.githubApp =
      kernel.services.tryGet<GithubAppService>(GITHUB_APP_SERVICE_NAME) ??
      new GithubAppService({
        getConfigStore: () => this.getConfigStore(),
        getSecrets: () => this.getSecrets(),
        onChange: (change) => kernel.events.emit("github.app.updated", change),
        // A one-shot CLI Core exits after replying, taking the callback server with it.
        ...(options?.headless ? { connectAlwaysWaits: true } : {}),
      });
    if (!kernel.services.has(GITHUB_APP_SERVICE_NAME)) {
      kernel.services.register(GITHUB_APP_SERVICE_NAME, this.githubApp, "core");
    }
    this.teams =
      kernel.services.tryGet<TeamService>("teams") ?? new TeamService(kernel);
    if (!kernel.services.has("teams")) {
      kernel.services.register("teams", this.teams, "core");
    }
    this.teamMode =
      kernel.services.tryGet<TeamModeService>("teamMode") ??
      new TeamModeService(kernel);
    if (!kernel.services.has("teamMode")) {
      kernel.services.register("teamMode", this.teamMode, "core");
    }
    this.hydrationPromises.push(
      this.teamMode.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] teamMode.hydrateFromStore failed:", err);
      }),
    );
    this.planMode =
      kernel.services.tryGet<PlanModeService>("planMode") ??
      new PlanModeService(kernel);
    if (!kernel.services.has("planMode")) {
      kernel.services.register("planMode", this.planMode, "core");
    }
    this.hydrationPromises.push(
      this.planMode.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] planMode.hydrateFromStore failed:", err);
      }),
    );
    this.teamWatch =
      kernel.services.tryGet<TeamWatchService>("teamWatch") ??
      new TeamWatchService(kernel);
    if (!kernel.services.has("teamWatch")) {
      kernel.services.register("teamWatch", this.teamWatch, "core");
    }
    this.hydrationPromises.push(
      this.teamWatch.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] teamWatch.hydrateFromStore failed:", err);
      }),
    );
    this.roles =
      kernel.services.tryGet<RoleRegistry>("roles") ??
      new RoleRegistry(kernel, { configStore: this.models.configStore });
    if (!kernel.services.has("roles")) {
      kernel.services.register("roles", this.roles, "core");
    }
    this.agents =
      kernel.services.tryGet<AgentService>("agents") ??
      new AgentService(kernel, this.sessions, this.roles, this.inbox, {
        configStore: this.models.configStore,
      });
    if (!kernel.services.has("agents")) {
      kernel.services.register("agents", this.agents, "core");
    }
    const agentsHydrated = this.agents
      .hydrateFromStore({ resumeWork: !options?.headless })
      .catch((err: unknown) => {
        console.error("[rpc-router] agents.hydrateFromStore failed:", err);
      });
    this.hydrationPromises.push(agentsHydrated);
    this.hydrationPromises.push(
      this.teams.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] teams.hydrateFromStore failed:", err);
      }),
    );
    this.hooks =
      kernel.services.tryGet<HookService>("hooks") ?? new HookService(kernel);
    if (!kernel.services.has("hooks")) {
      kernel.services.register("hooks", this.hooks, "core");
    }
    if (!kernel.services.has(ENCODING_GUARD_SERVICE)) {
      kernel.services.register(
        ENCODING_GUARD_SERVICE,
        createEncodingGuardService(),
        "core",
      );
    }
    this.automations =
      kernel.services.tryGet<AutomationService>("automations") ??
      new AutomationService(kernel, this.sessions, {
        configStore: this.models.configStore,
        getDefaultCwd: async () => {
          const list = await this.listWorkspaces();
          return list[0]?.path;
        },
        dispatchCommand: (command, args) =>
          this.dispatch(command, args, { kind: "local" }),
        commandCatalog: this.commands,
      });
    if (!kernel.services.has("automations")) {
      kernel.services.register("automations", this.automations, "core");
    }
    this.hydrationPromises.push(
      this.automations
        .hydrateFromStore()
        .then(() => {
          if (!options?.headless) {
            this.automations.start();
          }
        })
        .catch((err: unknown) => {
          console.error("[rpc-router] automations.hydrateFromStore failed:", err);
        }),
    );
    this.channels =
      kernel.services.tryGet<ChannelService>("channels") ??
      new ChannelService(kernel);
    if (!kernel.services.has("channels")) {
      kernel.services.register("channels", this.channels, "core");
    }
    this.hydrationPromises.push(
      this.channels.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] channels.hydrateFromStore failed:", err);
      }),
    );
    this.notifications =
      kernel.services.tryGet<NotificationService>(NOTIFICATION_SERVICE_NAME) ??
      new NotificationService({
        kernel,
        channels: this.channels,
        getNotificationsConfig: () =>
          this.configService.getEffectiveConfig().notifications,
      });
    if (!kernel.services.has(NOTIFICATION_SERVICE_NAME)) {
      kernel.services.register(
        NOTIFICATION_SERVICE_NAME,
        this.notifications,
        "core",
      );
    }
    this.notifications.attachRuntimeEventLoggers();
    this.hydrationPromises.push(
      this.notifications
        .hydrateFromStore()
        .then(() => {
          if (!options?.headless) {
            const t = createCoreTranslator(this.getUiLocale());
            this.notifications.recordEvent({
              source: "core",
              category: "runtime",
              level: "info",
              tone: "default",
              title: t("core.startedTitle"),
              message: t("core.startedMessage", {
                pid: process.pid,
                platform: process.platform,
                arch: process.arch,
              }),
              details: {
                pid: process.pid,
                platform: process.platform,
                arch: process.arch,
                runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
              },
              read: true,
            });
          }
        })
        .catch((err: unknown) => {
          console.error("[rpc-router] notifications.hydrateFromStore failed:", err);
        }),
    );
    this.deeplinks =
      kernel.services.tryGet<DeepLinkService>(DEEPLINK_SERVICE_NAME) ??
      new DeepLinkService({ kernel, sessions: this.sessions });
    if (!kernel.services.has(DEEPLINK_SERVICE_NAME)) {
      kernel.services.register(DEEPLINK_SERVICE_NAME, this.deeplinks, "core");
    }
    this.appHost =
      kernel.services.tryGet<AppPluginHost>(APP_SERVICE_NAME) ??
      new AppPluginHost({
        kernel,
        sessions: this.sessions,
        channels: this.channels,
        notifications: this.notifications,
        commands: this.commands,
        listWorkspaces: () => this.listWorkspaces(),
        getSecrets: () => this.getSecrets(),
        ...(options?.headless || options?.probe ? { headless: true } : {}),
        dispatchCommand: (method, params, caller) =>
          this.dispatch(method, params, caller),
      });
    if (!kernel.services.has(APP_SERVICE_NAME)) {
      kernel.services.register(APP_SERVICE_NAME, this.appHost, "core");
    }
    const globalConfigPath = this.getConfigStore().filePath;
    this.configService =
      kernel.services.tryGet<LayeredConfigService>("config.layered") ??
      resolveLayeredConfigService(this.getConfigStore());
    if (!kernel.services.has("config.layered")) {
      kernel.services.register("config.layered", this.configService, "core");
    }
    this.update = new UpdateService(kernel, {
      daemon: this.daemon,
      miraHome: path.dirname(globalConfigPath),
      homeDir: os.homedir(),
      version: resolveDefaultCoreVersion(),
      ...(options?.headless ? { headless: true } : {}),
    });
    this.privacy =
      kernel.services.tryGet<PrivacyService>(PRIVACY_SERVICE_NAME) ??
      new PrivacyService(kernel, {
        dataDir: path.join(path.dirname(globalConfigPath), "privacy"),
        readConfig: () => resolvePrivacyConfig(this.getConfigStore().read().privacy),
        storedSecrets: () => this.collectPrivacySecretValues(),
      });
    if (!kernel.services.has(PRIVACY_SERVICE_NAME)) {
      kernel.services.register(PRIVACY_SERVICE_NAME, this.privacy, "core");
    }
    this.privacy.attachRuntimes(() => this.runtimes.list());
    this.changeGate =
      kernel.services.tryGet<ChangeGateService>(CHANGE_GATE_SERVICE_NAME) ??
      new ChangeGateService(kernel);
    if (!kernel.services.has(CHANGE_GATE_SERVICE_NAME)) {
      kernel.services.register(
        CHANGE_GATE_SERVICE_NAME,
        this.changeGate,
        "core",
      );
    }
    this.prompts =
      kernel.services.tryGet<PromptTemplateRegistry>("prompts.registry") ??
      new PromptTemplateRegistry({
        miraHomeDir: path.dirname(globalConfigPath),
        getLanguage: () => this.getConfigStore().read().language,
      });
    if (!kernel.services.has("prompts.registry")) {
      kernel.services.register("prompts.registry", this.prompts, "core");
    }
    this.keybindings =
      kernel.services.tryGet<KeybindingRegistry>("keybindings.registry") ??
      new KeybindingRegistry(this.configService);
    if (!kernel.services.has("keybindings.registry")) {
      kernel.services.register("keybindings.registry", this.keybindings, "core");
    }
    this.promptHistory =
      kernel.services.tryGet<PromptHistoryService>("prompt.history") ??
      new PromptHistoryService(kernel, { configService: this.configService });
    if (!kernel.services.has("prompt.history")) {
      kernel.services.register("prompt.history", this.promptHistory, "core");
    }
    this.composerCompletion = new ComposerCompletionService(kernel, this.promptHistory);
    this.skins = new SkinService(kernel);
    this.slashCommands =
      kernel.services.tryGet<SlashCommandRegistry>("commands.slash") ??
      new SlashCommandRegistry(kernel, {
        configService: this.configService,
        capabilities: this.capabilities,
      });
    if (!kernel.services.has("commands.slash")) {
      kernel.services.register("commands.slash", this.slashCommands, "core");
    }
    this.presence =
      kernel.services.tryGet<PresenceService>(PRESENCE_SERVICE_NAME) ??
      new PresenceService(kernel, {
        configService: this.configService,
        ...(options?.headless ? { enableSystemPoll: false } : {}),
      });
    if (!kernel.services.has(PRESENCE_SERVICE_NAME)) {
      kernel.services.register(PRESENCE_SERVICE_NAME, this.presence, "core");
    }
    this.hydrationPromises.push(
      this.presence.hydrate().catch((err: unknown) => {
        console.error("[rpc-router] presence.hydrate failed:", err);
      }),
    );
    this.unattended =
      kernel.services.tryGet<UnattendedService>("unattended") ??
      new UnattendedService(kernel, this.sessions, {
        configService: this.configService,
        prompts: this.prompts,
      });
    if (!kernel.services.has("unattended")) {
      kernel.services.register("unattended", this.unattended, "core");
    }
    this.hydrationPromises.push(
      this.unattended.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] unattended.hydrateFromStore failed:", err);
      }),
    );
    this.autopilot =
      kernel.services.tryGet<AutopilotService>(AUTOPILOT_SERVICE_NAME) ??
      new AutopilotService(kernel, {
        sessions: this.sessions,
        asks: kernel.services.tryGet<AskManager>("asks"),
        unattended: this.unattended,
        automations: this.automations,
        inbox: this.inbox,
        notifications: this.notifications,
        configService: this.configService,
        getAgentQueue: (cwd) =>
          this.agents.isHydrating() ? undefined : this.agents.getQueueSnapshot(cwd),
        getLanguage: () => this.getConfigStore().read().language,
        dispatchCommand: (command, args) =>
          this.dispatch(command, args, { kind: "local" }),
        hasCommand: (id) => this.commands.has(id),
      });
    if (!kernel.services.has(AUTOPILOT_SERVICE_NAME)) {
      kernel.services.register(AUTOPILOT_SERVICE_NAME, this.autopilot, "core");
    }
    // Wait for AgentService to restore its teammate queue before AutopilotService
    // evaluates any persisted queue hold on restart.
    // Restoring a run continues it and may start new sessions.
    if (!options?.probe) {
      this.hydrationPromises.push(
        agentsHydrated
          .then(() => this.autopilot.hydrateFromStore())
          .catch((err: unknown) => {
            console.error("[rpc-router] autopilot.hydrateFromStore failed:", err);
          }),
      );
    }
    this.pluginWatcher =
      kernel.services.tryGet<PluginUpdateWatcher>("plugin.watcher") ??
      new PluginUpdateWatcher(kernel);
    if (!kernel.services.has("plugin.watcher")) {
      kernel.services.register("plugin.watcher", this.pluginWatcher, "core");
    }
    if (!options?.headless) {
      this.pluginWatcher.start();
    }
    this.debugLog = new DebugLogService(kernel);
    this.perf =
      kernel.services.tryGet<PerfService>("perf") ??
      new PerfService(kernel, {
        configStore: this.models.configStore,
        sessions: this.sessions,
        agents: this.agents,
        runtimes: this.runtimes,
      });
    if (!kernel.services.has("perf")) {
      kernel.services.register("perf", this.perf, "core");
    }
    this.devices =
      kernel.services.tryGet<DeviceService>(DEVICE_SERVICE_NAME) ??
      new DeviceService(kernel, this.configService);
    if (!kernel.services.has(DEVICE_SERVICE_NAME)) {
      kernel.services.register(DEVICE_SERVICE_NAME, this.devices, "core");
    }
    this.attention =
      kernel.services.tryGet<AttentionService>(ATTENTION_SERVICE_NAME) ??
      new AttentionService({
        kernel,
        sessions: this.sessions,
        agents: this.agents,
        automations: this.automations,
        unattended: this.unattended,
      });
    if (!kernel.services.has(ATTENTION_SERVICE_NAME)) {
      kernel.services.register(ATTENTION_SERVICE_NAME, this.attention, "core");
    }
    this.browser =
      kernel.services.tryGet<BrowserService>(BROWSER_SERVICE_NAME) ??
      new BrowserService({
        kernel,
        miraHome: path.dirname(globalConfigPath),
        configService: this.configService,
        configStore: this.models.configStore,
        sessions: () => this.sessions,
        attention: () => this.attention,
        getForbiddenLocalPorts: () => this.reservedLocalPorts,
        getConfiguredRemoteScope: () => this.devices.getRemoteConfig().scopes,
      });
    if (!kernel.services.has(BROWSER_SERVICE_NAME)) {
      kernel.services.register(BROWSER_SERVICE_NAME, this.browser, "core");
    }
    this.browser.attachAttentionProvider(this.attention);
    this.storage =
      kernel.services.tryGet<StorageService>(STORAGE_SERVICE_NAME) ??
      new StorageService({
        kernel,
        sessions: this.sessions,
        configStore: this.models.configStore,
        configService: this.configService,
        browser: this.browser,
        daemon: this.daemon,
        miraHome: inferMiraHomeDir(globalConfigPath),
      });
    if (!kernel.services.has(STORAGE_SERVICE_NAME)) {
      kernel.services.register(STORAGE_SERVICE_NAME, this.storage, "core");
    }
    this.hydrationPromises.push(
      this.storage.hydrateFromStore().catch((err: unknown) => {
        console.error("[rpc-router] storage.hydrateFromStore failed:", err);
      }),
    );
    this.usage =
      kernel.services.tryGet<UsageService>(USAGE_SERVICE_NAME) ??
      new UsageService({ kernel });
    if (!kernel.services.has(USAGE_SERVICE_NAME)) {
      kernel.services.register(USAGE_SERVICE_NAME, this.usage, "core");
    }
    this.secretary =
      kernel.services.tryGet<SecretaryService>(SECRETARY_SERVICE_NAME) ??
      new SecretaryService({
        kernel,
        configService: this.configService,
        sessions: this.sessions,
        inbox: this.inbox,
        attention: this.attention,
        automations: this.automations,
        autopilot: this.autopilot,
        unattended: this.unattended,
        notifications: this.notifications,
        memory: this.memory,
        git: this.git,
        listWorkspaces: () => this.listWorkspaces(),
        listCommands: () => this.commands.list(),
        dispatchCommand: (command, args) =>
          this.dispatch(command, args, { kind: "local" }),
        ...(options?.headless ? { stallPollIntervalMs: 0 } : {}),
      });
    if (!kernel.services.has(SECRETARY_SERVICE_NAME)) {
      kernel.services.register(SECRETARY_SERVICE_NAME, this.secretary, "core");
    }
    this.unsubAutopilotDrivers = registerBuiltinAutopilotDrivers(kernel, {
      unattended: this.unattended,
      notifySecretary: async (event) => {
        const line = formatSecretaryAutopilotNotice(event);
        await this.secretary.wake(line, {
          priority: event.actionable ? "high" : "normal",
          title: `Autopilot: ${event.kind}`,
          sourceId: `autopilot:${event.seq}`,
        });
      },
    });
    this.hydrationPromises.push(
      this.secretary.hydrate().catch((err: unknown) => {
        console.error("[rpc-router] secretary.hydrate failed:", err);
      }),
    );
    this.remoteControl =
      kernel.services.tryGet<RemoteControlService>(REMOTE_CONTROL_SERVICE_NAME) ??
      new RemoteControlService({
        kernel,
        channels: this.channels,
        attention: this.attention,
        sessions: this.sessions,
        secretary: this.secretary,
        layeredConfig: this.configService,
        dispatchCommand: (method, params, caller) =>
          this.dispatch(method, params, caller),
      });
    if (!kernel.services.has(REMOTE_CONTROL_SERVICE_NAME)) {
      kernel.services.register(
        REMOTE_CONTROL_SERVICE_NAME,
        this.remoteControl,
        "core",
      );
    }
    this.hydrationPromises.push(
      this.remoteControl.hydrate().catch((err: unknown) => {
        console.error("[rpc-router] remoteControl.hydrate failed:", err);
      }),
    );
    this.registerBuiltinCommands();
  }

  /** Resolved locale for Core's user-facing text (including the local jump page). */
  getUiLocale(): CoreLocale {
    return resolveCoreLocale(this.getConfigStore().read().language);
  }

  private getConfigStore(): MiraConfigStore {
    return (
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store") ??
      new MiraConfigStore()
    );
  }

  private getSecrets(): SecretService {
    return (
      this.kernel.services.tryGet<SecretService>("secrets") ??
      createSecretService()
    );
  }

  /**
   * Keychain values plus the Core run token, matched exactly in outbound text. A failure here is
   * surfaced to the privacy service so the request is refused instead of sent unmasked.
   */
  private async collectPrivacySecretValues(): Promise<readonly string[]> {
    const values: string[] = [];
    const secrets = this.getSecrets();
    for (const id of await secrets.list()) {
      const value = await secrets.get(id);
      if (value) values.push(value);
    }
    const runFile = path.join(
      path.dirname(this.getConfigStore().filePath),
      "run",
      "core.json",
    );
    try {
      const run = JSON.parse(fs.readFileSync(runFile, "utf8")) as { token?: unknown };
      if (typeof run.token === "string") values.push(run.token);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return values;
  }

  private async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const store = this.kernel.services.tryGet<Store>("store");
    const byPath = new Map<string, WorkspaceRecord>();
    if (!store) {
      for (const item of this.fallbackWorkspaces.values()) {
        const norm = path.resolve(item.path);
        const existing = byPath.get(norm);
        if (!existing || item.addedAt >= existing.addedAt) {
          byPath.set(norm, { ...item, path: norm });
        }
      }
      return [...byPath.values()].sort((a, b) => a.addedAt - b.addedAt);
    }
    const items: WorkspaceRecord[] = [];
    if (typeof store.kv.listEntries === "function") {
      const entries = await store.kv.listEntries<WorkspaceRecord>("workspace:");
      for (const { value } of entries) {
        if (value) items.push(value);
      }
    } else {
      const keys = await store.kv.list("workspace:");
      for (const k of keys) {
        const item = await store.kv.get<WorkspaceRecord>(k);
        if (item) items.push(item);
      }
    }
    for (const item of items) {
      if (item && typeof item.path === "string") {
        const norm = path.resolve(item.path);
        const existing = byPath.get(norm);
        if (!existing || item.addedAt >= existing.addedAt) {
          byPath.set(norm, { ...item, path: norm });
        }
      }
    }
    return [...byPath.values()].sort((a, b) => a.addedAt - b.addedAt);
  }

  private async emitWorkspacesUpdated(): Promise<void> {
    const workspaces = await this.listWorkspaces();
    this.kernel.events.emit("workspace.updated", { workspaces });
  }

  private persistPluginsConfig(): void {
    if (!this.pluginsConfigPath) {
      return;
    }
    const dir = path.dirname(this.pluginsConfigPath);
    fs.mkdirSync(dir, { recursive: true });
    const serialized = serializePluginsYaml(this.kernel.getPluginsConfig());
    fs.writeFileSync(this.pluginsConfigPath, serialized, { mode: 0o600 });
  }

  private buildRpcContext(): RpcContext {
    return {
      kernel: this.kernel,
      commands: this.commands,
      runtimes: this.runtimes,
      sessions: this.sessions,
      userShell: this.userShell,
      inbox: this.inbox,
      models: this.models,
      capabilities: this.capabilities,
      memory: this.memory,
      habits: this.habits,
      presence: this.presence,
      git: this.git,
      attachments: this.attachments,
      status: this.status,
      power: this.power,
      autostart: this.autostart,
      perf: this.perf,
      debugLog: this.debugLog,
      heavyTasks: this.heavyTasks,
      openIn: this.openIn,
      githubApp: this.githubApp,
      cliShim: this.cliShim,
      daemon: this.daemon,
      update: this.update,
      devices: this.devices,
      attention: this.attention,
      secretary: this.secretary,
      remoteControl: this.remoteControl,
      teams: this.teams,
      teamMode: this.teamMode,
      planMode: this.planMode,
      teamWatch: this.teamWatch,
      roles: this.roles,
      agents: this.agents,
      hooks: this.hooks,
      automations: this.automations,
      autopilot: this.autopilot,
      channels: this.channels,
      notifications: this.notifications,
      changeGate: this.changeGate,
      deeplinks: this.deeplinks,
      appHost: this.appHost,
      configService: this.configService,
      privacy: this.privacy,
      storage: this.storage,
      usage: this.usage,
      prompts: this.prompts,
      keybindings: this.keybindings,
      promptHistory: this.promptHistory,
      composerCompletion: this.composerCompletion,
      skins: this.skins,
      slashCommands: this.slashCommands,
      unattended: this.unattended,
      pluginWatcher: this.pluginWatcher,
      fallbackWorkspaces: this.fallbackWorkspaces,
      getConfigStore: () => this.getConfigStore(),
      getSecrets: () => this.getSecrets(),
      listWorkspaces: () => this.listWorkspaces(),
      emitWorkspacesUpdated: () => this.emitWorkspacesUpdated(),
      persistPluginsConfig: () => this.persistPluginsConfig(),
    };
  }

  private registerBuiltinCommands(): void {
    this.commands.register({
      id: "commands.list",
      domain: "commands",
      action: "list",
      kind: "query",
      description:
        "List registered Core/plugin commands or unified slash commands (with usage stats)",
      inputSchema: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["core", "slash", "all"],
            description:
              "Command set to return: 'core' (default, RPC/CLI commands), 'slash' (unified slash commands), or 'all'",
            default: "core",
          },
          cwd: {
            type: "string",
            format: "local-path",
            description:
              "Optional workspace directory for discovering project custom commands and skills",
          },
        },
      },
      outputSchema: { type: "array" },
      handler: async (p, caller) => {
        const kind = typeof p.kind === "string" ? p.kind : "core";
        const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
        const effectiveCaller = caller ?? this.getCurrentCaller();
        const remoteScopes = this.devices.getRemoteConfig().scopes;
        const annotateCommands = () =>
          this.commands.list().map((cmd) => ({
            ...cmd,
            allowed: isCommandAllowedForCaller(
              cmd.id,
              effectiveCaller,
              remoteScopes,
            ),
          }));
        if (kind === "slash") {
          return this.slashCommands.list(cwd);
        }
        if (kind === "all") {
          return {
            commands: annotateCommands(),
            slashCommands: await this.slashCommands.list(cwd),
          };
        }
        return annotateCommands();
      },
    });

    this.commands.register({
      id: "core.info",
      domain: "core",
      action: "info",
      kind: "query",
      description: "Return Core API version, active runtime capabilities, and plugin states",
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object" },
      handler: () => {
        const activeRuntime = this.runtimes.getActiveRuntime();
        return {
          apiVersion: this.kernel.apiVersion,
          runtimeId: activeRuntime ? activeRuntime.id : null,
          capabilities: activeRuntime ? activeRuntime.capabilities() : null,
          // Remote devices read this too: no local paths, and texts stay in `plugin.list`.
          plugins: this.kernel.listPlugins().map(({ dir, readme, locales, ...plugin }) => ({
            ...plugin,
            ...(locales
              ? {
                  locales: Object.fromEntries(
                    Object.entries(locales).map(([tag, { name }]) => [tag, { name }]),
                  ),
                }
              : {}),
          })),
          archivedSessionCount: this.sessions.countArchivedRootSessions(),
        };
      },
    });

    const ctx = this.buildRpcContext();
    registerRuntimeRpcCommands(ctx);
    registerSessionRpcCommands(ctx);
    registerPlanRpcCommands(ctx);
    registerReminderRpcCommands(ctx);
    registerPrivacyRpcCommands(ctx);
    registerStorageRpcCommands(ctx);
    registerUsageRpcCommands(ctx);
    registerGitRpcCommands(ctx);
    registerModelRpcCommands(ctx);
    registerConfigRpcCommands(ctx);
    registerPluginRpcCommands(ctx);
    registerWorkspaceRpcCommands(ctx);
    registerCapabilityRpcCommands(ctx);
    registerMemoryRpcCommands(ctx);
    registerHabitsRpcCommands(ctx);
    registerPresenceRpcCommands(ctx);
    registerBriefingRpcCommands(ctx);
    registerStatusRpcCommands(ctx);
    registerPowerRpcCommands(ctx);
    registerAutostartRpcCommands(ctx);
    registerPerfRpcCommands(ctx);
    registerDebugLogRpcCommands(ctx);
    registerHeavyTasksRpcCommands(ctx);
    registerCliRpcCommands(ctx);
    registerDaemonRpcCommands(ctx);
    registerUpdateRpcCommands(ctx);
    registerRemoteRpcCommands(ctx);
    registerSecretaryRpcCommands(ctx);
    registerRemoteControlRpcCommands(ctx);
    registerToolsRpcCommands(ctx);
    registerTeamRpcCommands(ctx);
    registerAgentsRpcCommands(ctx);
    registerChannelRpcCommands(ctx);
    registerNotificationRpcCommands(ctx);
    registerChangeGateRpcCommands(ctx);
    registerProjectRpcCommands(ctx);
    registerDeepLinkRpcCommands(ctx);
    registerHookRpcCommands(ctx);
    registerAutomationRpcCommands(ctx);
    registerAutopilotRpcCommands(ctx);
    registerScheduleRpcCommands(ctx);
    registerFlowRpcCommands(ctx);
    registerUnattendedRpcCommands(ctx);
    registerGithubAppRpcCommands(ctx);
    registerBrowserRpcCommands(this.commands, this.browser, this.kernel);
  }

  addReservedLocalPort(port: number): void {
    if (Number.isInteger(port) && port > 0) {
      this.reservedLocalPorts.add(port);
    }
  }

  subscribeEvents(
    handler: (event: UiEvent) => void,
    topics?: readonly string[],
    options?: { readonly coalesceDeltaMs?: number },
  ): Unsubscribe {
    const coalesceMs = options?.coalesceDeltaMs ?? 0;

    const emitNow = (topic: string, payload: unknown, timestamp?: number) => {
      try {
        handler({
          seq: ++this.eventSeq,
          topic,
          timestamp: timestamp ?? Date.now(),
          payload,
        });
      } catch {
        // Isolate subscriber failures so other listeners and Core are unaffected.
      }
    };

    type BufferedDelta =
      | {
          kind: "text";
          sessionId: string;
          deltaType: "text.delta" | "thinking.delta";
          text: string;
          timestamp: number;
        }
      | {
          kind: "tool.update";
          sessionId: string;
          toolCallId: string;
          event: Record<string, unknown>;
          timestamp: number;
        };
    const bufferedDeltas = new Map<string, BufferedDelta>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const emitBufferedEntry = (pending: BufferedDelta) => {
      if (pending.kind === "text") {
        emitNow(
          "session.event",
          {
            sessionId: pending.sessionId,
            event: {
              type: pending.deltaType,
              text: pending.text,
            },
          },
          pending.timestamp,
        );
        return;
      }
      emitNow(
        "session.event",
        {
          sessionId: pending.sessionId,
          event: pending.event,
        },
        pending.timestamp,
      );
    };

    const flushSessionDelta = (sessionId: string) => {
      const pending = bufferedDeltas.get(sessionId);
      if (!pending) return;
      bufferedDeltas.delete(sessionId);
      if (bufferedDeltas.size === 0 && flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      emitBufferedEntry(pending);
    };

    const flushAllBufferedDeltas = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (bufferedDeltas.size === 0) return;
      const entries = [...bufferedDeltas.values()];
      bufferedDeltas.clear();
      for (const pending of entries) {
        emitBufferedEntry(pending);
      }
    };

    const armFlushTimer = () => {
      if (flushTimer === null) {
        flushTimer = setTimeout(flushAllBufferedDeltas, coalesceMs);
      }
    };

    const safeInvoke = (topic: string, payload: unknown) => {
      if (coalesceMs > 0) {
        if (topic === "session.event" && isRecord(payload)) {
          const sid = payload.sessionId;
          const ev = payload.event;
          if (typeof sid === "string" && isRecord(ev)) {
            if (
              (ev.type === "text.delta" || ev.type === "thinking.delta") &&
              typeof ev.text === "string"
            ) {
              const existing = bufferedDeltas.get(sid);
              if (
                existing &&
                existing.kind === "text" &&
                existing.deltaType === ev.type
              ) {
                existing.text += ev.text;
                return;
              }
              if (existing) {
                flushSessionDelta(sid);
              }
              bufferedDeltas.set(sid, {
                kind: "text",
                sessionId: sid,
                deltaType: ev.type,
                text: ev.text,
                timestamp: Date.now(),
              });
              armFlushTimer();
              return;
            }
            const toolCallId =
              typeof ev.id === "string"
                ? ev.id
                : typeof ev.toolCallId === "string"
                  ? ev.toolCallId
                  : undefined;
            if (ev.type === "tool.update" && toolCallId !== undefined) {
              const existing = bufferedDeltas.get(sid);
              if (
                existing &&
                existing.kind === "tool.update" &&
                existing.toolCallId === toolCallId
              ) {
                const prevDelta = existing.event.delta;
                const nextDelta = ev.delta;
                const mergedDelta =
                  typeof prevDelta === "string" && typeof nextDelta === "string"
                    ? prevDelta + nextDelta
                    : nextDelta !== undefined
                      ? nextDelta
                      : prevDelta;
                const prevProgress = isRecord(existing.event.progress)
                  ? existing.event.progress
                  : undefined;
                const nextProgress = isRecord(ev.progress)
                  ? ev.progress
                  : undefined;
                const mergedProgress =
                  prevProgress &&
                  nextProgress &&
                  prevProgress.kind === "stream" &&
                  nextProgress.kind === "stream" &&
                  prevProgress.stream === nextProgress.stream &&
                  typeof prevProgress.chunk === "string" &&
                  typeof nextProgress.chunk === "string"
                    ? {
                        ...nextProgress,
                        chunk: prevProgress.chunk + nextProgress.chunk,
                      }
                    : nextProgress ?? prevProgress;
                existing.event = {
                  ...existing.event,
                  ...ev,
                  ...(mergedDelta !== undefined ? { delta: mergedDelta } : {}),
                  ...(mergedProgress !== undefined
                    ? { progress: mergedProgress }
                    : {}),
                };
                return;
              }
              if (existing) {
                flushSessionDelta(sid);
              }
              bufferedDeltas.set(sid, {
                kind: "tool.update",
                sessionId: sid,
                toolCallId,
                event: { ...ev },
                timestamp: Date.now(),
              });
              armFlushTimer();
              return;
            }
            flushSessionDelta(sid);
            emitNow(topic, payload);
            return;
          }
        } else if (
          topic === "session.updated" &&
          isRecord(payload) &&
          typeof payload.id === "string"
        ) {
          if (payload.status !== "running") {
            flushSessionDelta(payload.id);
          }
          emitNow(topic, payload);
          return;
        }
        // Unrelated global or cross-session topics (`attention.updated`, `status.updated`,
        // `github.issues.updated`, etc.) must not defeat active session delta coalescing.
        emitNow(topic, payload);
        return;
      }
      emitNow(topic, payload);
    };

    if (!topics || topics.length === 0) {
      const unsub = this.kernel.events.on("*", (payload, eventName) => {
        safeInvoke(eventName, payload);
      });
      return () => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        bufferedDeltas.clear();
        unsub();
      };
    }

    const unsubs = topics.map((topic) =>
      this.kernel.events.on(topic, (payload) => {
        safeInvoke(topic, payload);
      }),
    );
    return () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      bufferedDeltas.clear();
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }

  getCurrentCaller(): CallerContext {
    return this.callerStorage.getStore() ?? { kind: "local" };
  }

  async handleRaw(
    raw: unknown,
    caller?: CallerContext,
  ): Promise<JsonRpcResponse | null> {
    if (!isRecord(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
      return {
        jsonrpc: "2.0",
        id:
          isRecord(raw) &&
          (typeof raw.id === "string" || typeof raw.id === "number")
            ? raw.id
            : null,
        error: {
          code: RPC_INVALID_REQUEST,
          message: "Invalid JSON-RPC 2.0 request",
        },
      };
    }

    let id: string | number | null | undefined;
    if ("id" in raw && raw.id !== undefined) {
      if (
        typeof raw.id !== "string" &&
        typeof raw.id !== "number" &&
        raw.id !== null
      ) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: RPC_INVALID_REQUEST,
            message: 'Invalid JSON-RPC "id": expected string, number, or null',
          },
        };
      }
      id = raw.id;
    }

    try {
      const result = await this.dispatch(raw.method, raw.params, caller);
      if (id === undefined) {
        return null;
      }
      return { jsonrpc: "2.0", id, result };
    } catch (err: unknown) {
      if (id === undefined) {
        return null;
      }
      if (err instanceof RpcParamError || err instanceof RpcMethodNotFoundError) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: err.code, message: err.message },
        };
      }
      if (err instanceof AppError) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: err.rpcCode,
            message: err.message,
            data: { code: err.code, ...(err.data ?? {}) },
          },
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: "2.0",
        id,
        error: { code: RPC_INTERNAL_ERROR, message },
      };
    }
  }

  /**
   * Waits for all store-backed router services (agents, inbox, teams, etc.) to
   * finish hydrating from SQLite. Must be awaited before `sessions.triggerAutoResume()`
   * so restarted lead sessions receive accurate subagent recovery context.
   */
  async waitForHydration(): Promise<void> {
    await Promise.allSettled(this.hydrationPromises);
  }

  /**
   * Gracefully detaches router services BEFORE `sessions.disposeAll()` runs on
   * Core shutdown so in-flight subagents remain `running`/`queued` in SQLite
   * instead of being overwritten to `failed` (`Session "..." is disposed`).
   */
  async dispose(): Promise<void> {
    this.userShell.dispose();
    this.inbox.dispose();
    this.agents.dispose();
    this.teamMode.dispose();
    this.planMode.dispose();
    this.teamWatch.dispose();
    this.pluginWatcher.stop();
    this.memory.dispose();
    this.githubApp.dispose();
    this.bashJobs.disposeAll();
    this.heavyTasks.dispose();
    this.kernel.services
      .tryGet<{ readonly dispose?: () => void }>("lsp")
      ?.dispose?.();
    this.evalManager.disposeAll();
    await this.debugTool.disposeAll().catch(() => {});
    await this.browser.dispose().catch(() => {});
    this.appHost.disposeAll();
    this.remoteControl.dispose();
    this.storage.dispose();
    this.usage.dispose();
    this.privacy.dispose();
    this.unsubAutopilotDrivers();
    this.secretary.dispose();
    this.attention.dispose();
    this.update.dispose();
    this.daemon.dispose();
    this.autostart.dispose();
    await this.power.dispose();
    this.perf.dispose();
    this.debugLog.dispose();
    this.autopilot.dispose();
    this.automations.dispose();
    this.status.dispose();
    this.presence.dispose();
    await this.notifications.flushPending().catch(() => {});
    this.notifications.dispose();
  }

  async dispatch(
    method: string,
    params?: unknown,
    caller?: CallerContext,
  ): Promise<unknown> {
    if (params !== undefined && !isRecord(params)) {
      throw new RpcParamError('JSON-RPC "params" must be an object');
    }
    const effectiveCaller =
      caller ?? this.callerStorage.getStore() ?? { kind: "local" };
    assertCommandAllowedForCaller(
      method,
      effectiveCaller,
      this.devices.getRemoteConfig().scopes,
    );
    const cmd = this.commands.get(method);
    if (!cmd) {
      throw new RpcMethodNotFoundError(`Unknown RPC method "${method}"`);
    }
    if (effectiveCaller.kind === "remote" && effectiveCaller.deviceId) {
      void this.devices.touchDeviceSeen(effectiveCaller.deviceId);
    }
    if (
      isExternalAutopilotStartCall(method, params) &&
      typeof params?.cwd === "string" &&
      params.cwd.trim()
    ) {
      this.autopilot.assertExternalStartAllowed(params.cwd);
    }
    const startedAt = Date.now();
    let result: unknown;
    try {
      result = await this.callerStorage.run(effectiveCaller, () =>
        cmd.handler(params ?? {}, effectiveCaller),
      );
    } catch (err: unknown) {
      this.debugLog.recordCommand(method, params, startedAt, err);
      throw err;
    }
    // Queries only read and are polled, so only their failures are of interest.
    if (cmd.kind === "command" && method !== "debugLog.record") {
      this.debugLog.recordCommand(method, params, startedAt);
    }
    return this.attachAutopilotSuggestion(method, params, result);
  }

  private async attachAutopilotSuggestion(
    method: string,
    params: unknown,
    result: unknown,
  ): Promise<unknown> {
    if (!isRecord(params) || !isRecord(result)) return result;
    if ("autopilotSuggestion" in result) return result;
    if (!isExternalAutopilotStartCall(method, params)) return result;
    const summary = summarizeExternalStartResult(method, params, result);
    if (!summary || summary.sessionCount <= 0) return result;
    try {
      const suggestion = await this.autopilot.suggestForExternalStart(summary);
      return suggestion ? { ...result, autopilotSuggestion: suggestion } : result;
    } catch (err) {
      console.error("[autopilot] failed to build external start suggestion:", err);
      return result;
    }
  }
}
