import type { DisposeFn, Kernel, Unsubscribe } from "@mira/kernel";
import type {
  ApprovalRequestId,
  Decision,
  PermissionMode,
  ThinkingLevel,
} from "@mira/runtime-api";
import type { SessionLaunchOptions, Store } from "@mira/store-api";
import {
  PLUGIN_NOTIFICATION_TOPIC,
  PLUGIN_VIEW_UPDATED_TOPIC,
  UI_BANNER_UPDATED_TOPIC,
  UI_COMPOSER_TOP_CONTRIBUTION_POINT,
  type UiBannerContribution,
  type UiBannerEntry,
  UI_CONTENT_CONTRIBUTION_POINT,
  UI_CONTENT_UPDATED_TOPIC,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChangeGatePolicy,
  type ChangeGatePolicyPatch,
  type ChangeGateStats,
  type ChangeSubject,
  type ChangeVerdict,
  type CallerContext,
  type CommandMetadata,
  type ContentContribution,
  type ContentContributionDescriptor,
  type ContentEntityPreview,
  type ContentFenceRenderResult,
  type ContentResolveContext,
  type PluginActionResult,
  type PluginModelCompleteOptions,
  type PluginModelCompleteResult,
  type PluginModelRef,
  type PluginNotificationPayload,
  type PluginPageContribution,
  type PluginPageSummary,
  type PluginTone,
  type PluginViewContext,
  type PluginViewDocument,
  type NotificationLevel,
  type PluginNavigateTarget,
  type SessionOutcomeState,
  type UiLanguage,
  type UserPromptDisplay,
} from "@mira/ui-api";
import {
  AUX_MODEL_SERVICE_NAME,
  AuxModelService,
} from "./aux-model-service.ts";
import { parseSessionLaunchOptions } from "./session-launch-options.ts";
import {
  CHANGE_GATE_SERVICE_NAME,
  ChangeGateService,
} from "./change-gate-service.ts";
import type { ChannelService } from "./channel-service.ts";
import type { CoreCommandRegistry } from "./command-registry.ts";
import type { NotificationService } from "./notification-service.ts";
import type { SecretService } from "./secret-store.ts";
import { resolvePromptLanguage } from "./config/prompt-registry.ts";
import type { MiraConfigStore } from "./mira-config.ts";

export interface PluginWorkspaceInfo {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly addedAt: number;
  readonly pinned?: boolean;
}
import {
  AppError,
  type CreateSessionOptions,
  type PendingApprovalRecord,
  type SessionService,
  type SessionSummary,
} from "./session-service.ts";

export const APP_SERVICE_NAME = "app";

export interface PluginScopedStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<readonly string[]>;
}

export interface PluginScopedSecrets {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface StartPluginSessionOptions extends SessionLaunchOptions {
  readonly cwd: string;
  readonly prompt: string;
  readonly title?: string;
  readonly model?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel?: ThinkingLevel;
  readonly permissionMode?: PermissionMode;
  /** Optional deterministic opening rigor prediction inputs. */
  readonly rigorPredictionInput?: {
    readonly text?: string;
    readonly files?: readonly string[];
    readonly labels?: readonly string[];
    readonly source?:
      | "opening"
      | "github-start"
      | "github-start-batch"
      | "github-auto-start"
      | "github-issue-triage"
      | "session-create";
  };
  readonly worktree?: boolean;
  readonly worktreeBranch?: string;
  readonly runtimeId?: string;
  readonly systemPrompt?: string;
  /**
   * Optional task summary passed only to the pre-flight lead model router
   * (never persisted into conversation messages) when `model` is omitted.
   */
  readonly routingContext?: string;
  /**
   * Whether this plugin-launched session is governed by `session.leadCandidates` and
   * `session.leadModelOverride` (defaults to `true` in `AppPluginHost.sessions.start`).
   */
  readonly leadGoverned?: boolean;
  /**
   * User-initiated launch from desktop UI (bypasses `session.leadModelOverride.enabled`,
   * still restricted to enabled `session.leadCandidates` or `session.leadModelOverride.allow`).
   */
  readonly operatorInitiated?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly display?: UserPromptDisplay;
}

export interface PluginNoticeInput {
  readonly title?: string;
  readonly message: string;
  readonly tone?: PluginTone;
  readonly navigate?: PluginNavigateTarget;
  /**
   * Optional plain-text body formatted for external notification channels
   * (e.g. including URLs). Falls back to `[title] message` or `message`.
   */
  readonly channelText?: string;
  /** Optional severity/routing level for external notification filtering. */
  readonly level?: NotificationLevel;
  /** Skip desktop in-app notification event emission (default false). */
  readonly externalOnly?: boolean;
  /** Skip persisting warning/danger notices into the Attention Inbox as an `alert`. */
  readonly skipInboxAlert?: boolean;
  /** Identity of the inbox `alert` within this plugin; defaults to the title. */
  readonly alertKey?: string;
  /** Remove the inbox `alert` once the session in `navigate` reports completion. */
  readonly resolveOnSessionDone?: boolean;
}

export interface ScopedAppPluginApi {
  readonly pluginId: string;
  /** True in one-shot headless / probe processes where background plugin loops must not run. */
  readonly headless?: boolean;
  /** Current interface language, for messages a plugin sends into a session on the user's behalf. */
  uiLanguage(): UiLanguage;
  readonly sessions: AppPluginHost["sessions"];
  readonly workspaces: AppPluginHost["workspaces"];
  readonly channels: ChannelService;
  readonly views: AppPluginHost["views"];
  readonly banners: AppPluginHost["banners"];
  readonly content: AppPluginHost["content"];
  readonly commands: AppPluginHost["commands"];
  readonly events: AppPluginHost["events"];
  readonly models: {
    complete(options: PluginModelCompleteOptions): Promise<PluginModelCompleteResult>;
    resolveModel(spec: string, cwd?: string): Promise<PluginModelRef | undefined>;
  };
  readonly changeGate: {
    evaluate(subject: ChangeSubject): Promise<ChangeVerdict>;
    get(key: string, revision?: string): Promise<ChangeVerdict | undefined>;
    stats(options?: {
      readonly cwd?: string;
      readonly since?: number;
    }): Promise<ChangeGateStats>;
    getPolicy(cwd?: string): ChangeGatePolicy;
    setPolicy(
      patch: ChangeGatePolicyPatch,
      options?: { readonly cwd?: string },
    ): ChangeGatePolicy;
  };
  readonly team?: {
    checkMergeReadiness(input: {
      readonly cwd?: string;
      readonly headSha?: string;
      readonly files: readonly string[];
      readonly patch?: string;
      readonly labels?: readonly string[];
      readonly sessionId?: string;
    }): Promise<{
      readonly ok: boolean;
      readonly level: string;
      readonly triggers: readonly string[];
      readonly required: readonly string[];
      readonly missing: readonly {
        readonly kind: string;
        readonly roles: readonly string[];
        readonly command: string;
        readonly reason: string;
      }[];
      readonly blockedReason?: string;
    }>;
  };
  readonly storage: PluginScopedStorage;
  readonly secrets: PluginScopedSecrets;
  notify(notice: PluginNoticeInput): void;
  every(jobId: string, intervalMs: number, fn: () => void | Promise<void>): DisposeFn;
}

const CONTENT_RESOLVE_TIMEOUT_MS = 4_000;

function isContentContribution(item: unknown): item is ContentContribution {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Partial<ContentContribution>;
  return typeof candidate.id === "string" && candidate.id.trim().length > 0;
}

async function withContentTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isPluginPageContribution(item: unknown): item is PluginPageContribution {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Partial<PluginPageContribution>;
  return (
    candidate.slot === UI_PAGE_CONTRIBUTION_POINT &&
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.title === "string" &&
    typeof candidate.render === "function"
  );
}

export interface AppPluginHostOptions {
  readonly kernel: Kernel;
  readonly sessions: SessionService;
  readonly channels: ChannelService;
  readonly notifications?: NotificationService;
  readonly commands: CoreCommandRegistry;
  readonly listWorkspaces: () => Promise<readonly PluginWorkspaceInfo[]>;
  readonly getSecrets: () => SecretService;
  readonly dispatchCommand?: (
    id: string,
    input: Record<string, unknown>,
    caller?: CallerContext,
  ) => Promise<unknown>;
  readonly headless?: boolean;
}

/**
 * L4 Application-Layer Plugin Host (`ctx.service<AppPluginHost>("app")`).
 *
 * Exposes high-level application capabilities (sessions, workspaces, scoped
 * storage & secrets, messaging channels, declarative views, commands, events,
 * background jobs, and notifications) so application plugins such as GitHub
 * Issues or Telegram Bot can integrate deeply with Mira without breaking
 * layer boundaries.
 */
export class AppPluginHost {
  private readonly kernel: Kernel;
  private readonly sessionService: SessionService;
  readonly channels: ChannelService;
  private readonly notificationService?: NotificationService;
  private readonly commandRegistry: CoreCommandRegistry;
  private readonly listWorkspacesFn: () => Promise<readonly PluginWorkspaceInfo[]>;
  private readonly getSecretsFn: () => SecretService;
  private readonly dispatchCommandFn?: AppPluginHostOptions["dispatchCommand"];
  readonly headless: boolean;
  private readonly fallbackKv = new Map<string, unknown>();
  private readonly activeTimers = new Map<string, Set<ReturnType<typeof setInterval>>>();

  readonly sessions: {
    list(options?: { readonly includeArchived?: boolean }): readonly SessionSummary[];
    get(sessionId: string): SessionSummary | undefined;
    isDraining(): boolean;
    create(options: CreateSessionOptions): Promise<SessionSummary>;
    prompt(sessionId: string, text: string): Promise<void>;
    /**
     * Starts a turn in an existing session and resolves once it is accepted, without waiting
     * for it to finish. Rejects when the session is busy or cannot take a prompt.
     */
    deliver(sessionId: string, text: string): Promise<void>;
    /** Latest observed context occupancy; undefined when unknown. */
    getContextUsage(
      sessionId: string,
    ): Promise<{ readonly usedTokens: number; readonly windowTokens: number } | undefined>;
    start(options: StartPluginSessionOptions): Promise<SessionSummary>;
    setModel(
      sessionId: string,
      model: { readonly provider?: string; readonly id: string } | null,
      thinkingLevel?: ThinkingLevel,
      options?: { readonly operatorInitiated?: boolean },
    ): Promise<void>;
    setThinkingLevel(
      sessionId: string,
      level: ThinkingLevel,
    ): Promise<SessionSummary>;
    setPermissionMode(
      sessionId: string,
      mode: PermissionMode,
    ): Promise<SessionSummary>;
    setTeamMode(
      sessionId: string,
      enabled: boolean,
    ): Promise<SessionSummary>;
    setWorktree(
      sessionId: string,
      enabled: boolean,
    ): Promise<SessionSummary>;
    /** Report a worktree the session works in; Core binds it when that is unambiguous. */
    reportWorktree(sessionId: string, worktreePath: string): Promise<void>;
    abort(
      sessionId: string,
      options?: {
        readonly cascade?: boolean;
        readonly jobs?: boolean;
        readonly wait?: boolean;
        readonly waitTimeoutMs?: number;
      },
    ): Promise<void>;
    archive(sessionId: string): Promise<SessionSummary>;
    unarchive(sessionId: string): SessionSummary;
    updateMetadata(
      sessionId: string,
      patch: Readonly<Record<string, unknown>>,
    ): Promise<SessionSummary>;
    /** Renames a plugin-started session, e.g. once an auto-start agent has claimed its issue. */
    setTitle(sessionId: string, title: string): Promise<SessionSummary>;
    /** Plugin-inferred outcome (recorded as `source: "fallback"`), e.g. a paused issue collision. */
    setOutcome(
      sessionId: string,
      outcome: {
        readonly state: SessionOutcomeState;
        readonly summary: string;
        readonly userTodo?: readonly string[];
      },
    ): void;
    /**
     * Inserts an approval card into the session (ApprovalCard + pending). Resolves once the
     * user decides or the session is disposed (deny).
     */
    requestInteractiveApproval(
      sessionId: string,
      input: {
        readonly action: string;
        readonly detail?: Readonly<Record<string, unknown>>;
      },
    ): Promise<Decision>;
    listPendingApprovals(sessionId?: string): readonly PendingApprovalRecord[];
    respond(sessionId: string, requestId: string, decision: Decision): Promise<void>;
  };

  readonly workspaces: {
    list(): Promise<readonly PluginWorkspaceInfo[]>;
    getDefault(): Promise<PluginWorkspaceInfo | undefined>;
  };

  readonly views: {
    listPages(): readonly PluginPageSummary[];
    getPage(pageId: string): PluginPageContribution | undefined;
    renderPage(pageId: string, ctx?: PluginViewContext): Promise<PluginViewDocument>;
    invokePageAction(
      pageId: string,
      actionId: string,
      payload?: Readonly<Record<string, unknown>>,
      ctx?: PluginViewContext,
    ): Promise<PluginActionResult>;
    invalidate(pageId?: string): void;
  };

  readonly banners: {
    list(sessionId?: string): Promise<readonly UiBannerEntry[]>;
    invalidate(): void;
  };

  readonly content: {
    listDescriptors(): readonly ContentContributionDescriptor[];
    resolveEntity(
      pluginId: string,
      entityKey: string,
      ctx?: ContentResolveContext,
    ): Promise<ContentEntityPreview | null>;
    renderFence(
      lang: string,
      code: string,
      ctx?: ContentResolveContext,
    ): Promise<ContentFenceRenderResult | null>;
    invalidate(): void;
  };

  readonly commands: {
    list(): readonly CommandMetadata[];
    invoke<TResult = unknown>(
      id: string,
      input?: Record<string, unknown>,
    ): Promise<TResult>;
    /** Dispatches through CoreRpcRouter with `{ kind: "local" }` so router checks apply. */
    dispatch<TResult = unknown>(
      id: string,
      input?: Record<string, unknown>,
    ): Promise<TResult>;
  };

  readonly events: {
    emit<T = unknown>(topic: string, payload: T): void;
    on<T = unknown>(topic: string, handler: (payload: T) => void): Unsubscribe;
  };

  readonly models: {
    complete(
      options: PluginModelCompleteOptions,
      pluginId?: string,
    ): Promise<PluginModelCompleteResult>;
    resolveModel(spec: string, cwd?: string): Promise<PluginModelRef | undefined>;
  };

  readonly changeGate: {
    evaluate(subject: ChangeSubject): Promise<ChangeVerdict>;
    get(key: string, revision?: string): Promise<ChangeVerdict | undefined>;
    stats(options?: {
      readonly cwd?: string;
      readonly since?: number;
    }): Promise<ChangeGateStats>;
    getPolicy(cwd?: string): ChangeGatePolicy;
    setPolicy(
      patch: ChangeGatePolicyPatch,
      options?: { readonly cwd?: string },
    ): ChangeGatePolicy;
  };

  constructor(options: AppPluginHostOptions) {
    this.kernel = options.kernel;
    this.sessionService = options.sessions;
    this.channels = options.channels;
    this.notificationService = options.notifications;
    this.commandRegistry = options.commands;
    this.listWorkspacesFn = options.listWorkspaces;
    this.getSecretsFn = options.getSecrets;
    this.dispatchCommandFn = options.dispatchCommand;
    this.headless = options.headless === true;

    // Clean up managed background jobs whenever a plugin transitions out of active.
    this.kernel.events.on<{ id: string; to: string }>(
      "kernel:plugin.state",
      (ev) => {
        if (ev.to === "disposed" || ev.to === "failed" || ev.to === "off") {
          this.disposePluginJobs(ev.id);
        }
      },
    );

    this.sessions = {
      list: (opts) => this.sessionService.listSessions(opts),
      get: (sessionId: string) => this.sessionService.getSession(sessionId),
      isDraining: () =>
        typeof this.sessionService.isDraining === "function"
          ? this.sessionService.isDraining()
          : false,
      create: (opts: CreateSessionOptions) => this.sessionService.createSession(opts),
      prompt: async (sessionId: string, text: string) => {
        await this.sessionService.ensureSessionModel(sessionId);
        await this.sessionService.prompt(sessionId, { text });
      },
      deliver: async (sessionId: string, text: string) => {
        await this.sessionService.ensureSessionModel(sessionId);
        const turn = this.sessionService.beginPrompt(
          sessionId,
          { text },
          { programmatic: true },
        );
        void turn.catch(() => {
          // Async runtime turn errors are already persisted and emitted on session.event.
        });
      },
      getContextUsage: (sessionId: string) => this.sessionService.getContextUsage(sessionId),
      start: async (opts: StartPluginSessionOptions) => {
        const leadGoverned = opts.leadGoverned !== false;
        const shouldPreflightRoute = !opts.model && (leadGoverned || opts.teamMode !== false);
        const created = await this.sessionService.createSession({
          cwd: opts.cwd,
          leadGoverned,
          ...(opts.operatorInitiated === true ? { operatorInitiated: true } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
          ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
          ...(opts.worktree ? { worktree: opts.worktree } : {}),
          ...(opts.worktree && opts.worktreeBranch?.trim()
            ? { worktreeBranch: opts.worktreeBranch.trim() }
            : {}),
          ...parseSessionLaunchOptions({
            teamMode: opts.teamMode,
            rigor: opts.rigor,
            shape: opts.shape,
          }),
          rigorPredictionInput: opts.rigorPredictionInput ?? {
            text: [opts.title, opts.prompt].filter(Boolean).join("\n"),
            source: "opening",
          },
          ...(shouldPreflightRoute
            ? {
                preflightRouting: {
                  enabled: true,
                  context: opts.routingContext?.trim() || opts.prompt,
                  ...(typeof opts.teamMode === "boolean"
                    ? { teamMode: opts.teamMode }
                    : {}),
                },
              }
            : {}),
          ...(!opts.model && !leadGoverned ? { fallbackToLeadCandidates: true } : {}),
          requireAvailableModel: true,
          ...(opts.runtimeId ? { runtimeId: opts.runtimeId } : {}),
          ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
          ...(opts.metadata ? { metadata: opts.metadata } : {}),
        });
        try {
          await this.sessionService.ensureSessionModel(created.id);
          // Persist + emit immediately so the session appears in the Desktop Sidebar
          // under the project `createSession` resolved (linked worktree -> main repo)
          // before the first turn finishes. `projectCwd` is deliberately not passed:
          // an internal start must never pin the project as an explicit user choice,
          // otherwise `session.move` could no longer re-assign it.
          const annotated = await this.sessionService.updateSession(
            created.id,
            opts.title ? { title: opts.title } : {},
            { persistWhenUnchanged: true },
          );
          // Validate & start the initial prompt synchronously so pre-flight errors
          // (such as NO_MODEL_CONFIGURED) abort cleanly instead of leaving an empty
          // 0-message session bound to the plugin item.
          const turn = this.sessionService.beginPrompt(
            created.id,
            { text: opts.prompt },
            {
              programmatic: true,
              ...(opts.display ? { display: opts.display } : {}),
            },
          );
          void turn.catch(() => {
            // Async runtime turn errors are already persisted and emitted on session.event.
          });
          return this.sessionService.getSession(created.id) ?? annotated;
        } catch (err) {
          await this.sessionService.disposeSession(created.id).catch(() => {});
          throw err;
        }
      },
      setModel: (sessionId, model, thinkingLevel, options) =>
        this.sessionService.setModel(sessionId, model, thinkingLevel, options),
      setThinkingLevel: (sessionId, level) =>
        this.sessionService.setThinkingLevel(sessionId, level),
      setPermissionMode: (sessionId, mode) =>
        this.sessionService.setPermissionMode(sessionId, mode),
      setTeamMode: async (sessionId, enabled) => {
        const existing = this.sessionService.getSession(sessionId);
        if (!existing) {
          throw new AppError(
            "SESSION_NOT_FOUND",
            -32004,
            `Session "${sessionId}" not found`,
            { sessionId },
          );
        }
        const teamModeSvc = this.kernel.services.tryGet<{
          setMode?(input: {
            readonly sessionId: string;
            readonly mode: "on" | "off";
            readonly cwd?: string;
          }): Promise<unknown>;
        }>("teamMode");
        await teamModeSvc?.setMode?.({
          sessionId,
          mode: enabled ? "on" : "off",
          cwd: existing.cwd,
        });
        return this.sessionService.getSession(sessionId) ?? existing;
      },
      setWorktree: (sessionId, enabled) =>
        this.sessionService.setWorktreeMode(sessionId, enabled),
      reportWorktree: (sessionId, worktreePath) =>
        this.sessionService.reportSessionWorktree(sessionId, worktreePath),
      abort: async (sessionId, options) => {
        await this.sessionService.abort(sessionId, {
          ...options,
          interruptedBy: { kind: "plugin" },
        });
      },
      // Plugins archive only to roll back sessions they just started; the delivery
      // gate protects user-initiated archiving, not that cleanup.
      archive: (sessionId: string) =>
        this.sessionService.archiveSession(sessionId, { force: true }),
      unarchive: (sessionId: string) => this.sessionService.unarchiveSession(sessionId),
      updateMetadata: (sessionId, patch) =>
        this.sessionService.updateSession(sessionId, { metadata: patch }),
      setTitle: (sessionId, title) =>
        this.sessionService.updateSession(sessionId, { title }),
      setOutcome: (sessionId, outcome) =>
        this.sessionService.setSessionOutcome(sessionId, {
          state: outcome.state,
          summary: outcome.summary,
          ...(outcome.userTodo ? { userTodo: outcome.userTodo } : {}),
          source: "fallback",
          updatedAt: Date.now(),
        }),
      requestInteractiveApproval: (sessionId, input) =>
        this.sessionService.requestInteractiveApproval(sessionId, input),
      listPendingApprovals: (sessionId) =>
        this.sessionService.listPendingApprovals(sessionId),
      respond: async (sessionId, requestId, decision) => {
        const pending = this.sessionService
          .listPendingApprovals()
          .find((rec) => rec.id === requestId);
        const respondResult = await this.sessionService.respond(
          sessionId,
          requestId as ApprovalRequestId,
          decision,
        );
        const unattended = this.kernel.services.tryGet<{
          recordApprovalDecision?(input: {
            readonly sessionId: string;
            readonly requestId: string;
            readonly pending?: { readonly action: string; readonly detail?: unknown; readonly sessionId: string };
            readonly decision: Decision;
            readonly inProcessActor: { readonly kind: "external"; readonly id: string; readonly label: string };
          }): Promise<unknown>;
        }>("unattended");
        if (respondResult?.settled === true && unattended?.recordApprovalDecision) {
          try {
            await unattended.recordApprovalDecision({
              sessionId,
              requestId,
              pending,
              decision,
              inProcessActor: { kind: "external", id: "plugin", label: "插件" },
            });
          } catch (err) {
            console.error("[app-plugin-host] failed to record plugin approval decision:", err);
          }
        }
      },
    };

    this.workspaces = {
      list: () => this.listWorkspacesFn(),
      getDefault: async () => {
        const all = await this.listWorkspacesFn();
        return all.find((w) => w.pinned) ?? all[0];
      },
    };

    this.views = {
      listPages: () => this.listDeclarativePages(),
      getPage: (pageId: string) => this.findDeclarativePage(pageId),
      renderPage: (pageId: string, ctx?: PluginViewContext) =>
        this.renderDeclarativePage(pageId, ctx ?? {}),
      invokePageAction: (
        pageId: string,
        actionId: string,
        payload?: Readonly<Record<string, unknown>>,
        ctx?: PluginViewContext,
      ) => this.invokeDeclarativePageAction(pageId, actionId, payload ?? {}, ctx ?? {}),
      invalidate: (pageId?: string) => {
        this.kernel.events.emit(PLUGIN_VIEW_UPDATED_TOPIC, {
          ...(pageId ? { pageId } : {}),
          timestamp: Date.now(),
        });
      },
    };

    this.banners = {
      list: (sessionId) => this.listBanners(sessionId),
      invalidate: () => {
        this.kernel.events.emit(UI_BANNER_UPDATED_TOPIC, { timestamp: Date.now() });
      },
    };

    this.kernel.contributions.onChange((point) => {
      if (point === UI_COMPOSER_TOP_CONTRIBUTION_POINT) {
        this.banners.invalidate();
      }
      if (point === UI_CONTENT_CONTRIBUTION_POINT) {
        this.kernel.events.emit(UI_CONTENT_UPDATED_TOPIC, {
          timestamp: Date.now(),
        });
      }
    });

    this.content = {
      listDescriptors: () => this.listContentDescriptors(),
      resolveEntity: (
        pluginId: string,
        entityKey: string,
        ctx?: ContentResolveContext,
      ) => this.resolveContentEntity(pluginId, entityKey, ctx ?? {}),
      renderFence: (
        lang: string,
        code: string,
        ctx?: ContentResolveContext,
      ) => this.renderContentFence(lang, code, ctx ?? {}),
      invalidate: () => {
        this.kernel.events.emit(UI_CONTENT_UPDATED_TOPIC, {
          timestamp: Date.now(),
        });
      },
    };

    this.commands = {
      list: () => this.commandRegistry.list(),
      invoke: async <TResult = unknown>(
        id: string,
        input?: Record<string, unknown>,
      ): Promise<TResult> => {
        const def = this.commandRegistry.get(id);
        if (!def) {
          throw new AppError(
            "COMMAND_NOT_FOUND",
            -32601,
            `Unknown command "${id}"`,
            { id },
          );
        }
        return (await def.handler(input ?? {})) as TResult;
      },
      dispatch: async <TResult = unknown>(
        id: string,
        input?: Record<string, unknown>,
      ): Promise<TResult> => {
        if (!this.dispatchCommandFn) {
          throw new AppError(
            "CAPABILITY_UNSUPPORTED",
            -32603,
            "Command dispatch is not wired on this plugin host",
            { id },
          );
        }
        return (await this.dispatchCommandFn(id, input ?? {}, {
          kind: "local",
        })) as TResult;
      },
    };

    this.events = {
      emit: <T = unknown>(topic: string, payload: T) => {
        this.kernel.events.emit(topic, payload);
      },
      on: <T = unknown>(topic: string, handler: (payload: T) => void) =>
        this.kernel.events.on<T>(topic, handler),
    };

    this.models = {
      resolveModel: async (spec: string, cwd?: string) => {
        const aux =
          this.kernel.services.tryGet<AuxModelService>(AUX_MODEL_SERVICE_NAME) ??
          new AuxModelService(this.kernel);
        const resolved = await aux.resolveModel(spec, cwd);
        return resolved?.model;
      },
      complete: (options: PluginModelCompleteOptions, pluginId?: string) =>
        this.completeModel(options, pluginId),
    };

    const getChangeGate = (): ChangeGateService =>
      this.kernel.services.tryGet<ChangeGateService>(CHANGE_GATE_SERVICE_NAME) ??
      new ChangeGateService(this.kernel);

    this.changeGate = {
      evaluate: (subject: ChangeSubject) => getChangeGate().evaluate(subject),
      get: (key: string, revision?: string) => getChangeGate().get(key, revision),
      stats: (opts) => getChangeGate().stats(opts),
      getPolicy: (cwd?: string) => getChangeGate().getPolicy(cwd).policy,
      setPolicy: (patch: ChangeGatePolicyPatch, opts?: { readonly cwd?: string }) =>
        getChangeGate().setPolicy(patch, opts).policy,
    };
  }

  private async completeModel(
    options: PluginModelCompleteOptions,
    pluginId?: string,
  ): Promise<PluginModelCompleteResult> {
    const aux =
      this.kernel.services.tryGet<AuxModelService>(AUX_MODEL_SERVICE_NAME) ??
      new AuxModelService(this.kernel);
    return aux.complete({
      ...(options.modelSpec ? { model: options.modelSpec } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      prompt: options.prompt,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      affinityKey:
        options.affinityKey ?? `plugin:${pluginId ?? "core"}:complete`,
    });
  }

  storage(pluginId: string): PluginScopedStorage {
    const scopePrefix = `plugin:${pluginId}:`;
    return {
      get: async <T = unknown>(key: string): Promise<T | undefined> => {
        const fullKey = `${scopePrefix}${key}`;
        const store = this.kernel.services.tryGet<Store>("store");
        if (store) {
          return store.kv.get<T>(fullKey);
        }
        return this.fallbackKv.get(fullKey) as T | undefined;
      },
      set: async <T = unknown>(key: string, value: T): Promise<void> => {
        const fullKey = `${scopePrefix}${key}`;
        const store = this.kernel.services.tryGet<Store>("store");
        if (store) {
          await store.kv.set(fullKey, value);
          return;
        }
        this.fallbackKv.set(fullKey, value);
      },
      delete: async (key: string): Promise<void> => {
        const fullKey = `${scopePrefix}${key}`;
        const store = this.kernel.services.tryGet<Store>("store");
        if (store) {
          await store.kv.delete(fullKey);
          return;
        }
        this.fallbackKv.delete(fullKey);
      },
      list: async (prefix = ""): Promise<readonly string[]> => {
        const fullPrefix = `${scopePrefix}${prefix}`;
        const store = this.kernel.services.tryGet<Store>("store");
        const keys = store
          ? await store.kv.list(fullPrefix)
          : [...this.fallbackKv.keys()].filter((k) => k.startsWith(fullPrefix));
        return keys.map((k) => k.slice(scopePrefix.length));
      },
    };
  }

  secrets(pluginId: string): PluginScopedSecrets {
    const scopePrefix = `plugin:${pluginId}:`;
    return {
      get: (key: string) => this.getSecretsFn().get(`${scopePrefix}${key}`),
      set: async (key: string, value: string): Promise<void> => {
        await this.getSecretsFn().set(`${scopePrefix}${key}`, value);
      },
      delete: (key: string) => this.getSecretsFn().delete(`${scopePrefix}${key}`),
    };
  }

  notify(pluginId: string, notice: PluginNoticeInput): void {
    if (this.notificationService) {
      void this.notificationService
        .notify({
          source: pluginId,
          ...(notice.title ? { title: notice.title } : {}),
          message: notice.message,
          ...(notice.tone ? { tone: notice.tone } : {}),
          ...(notice.navigate ? { navigate: notice.navigate } : {}),
          ...(notice.channelText ? { channelText: notice.channelText } : {}),
          ...(notice.level ? { level: notice.level } : {}),
          ...(notice.externalOnly ? { externalOnly: notice.externalOnly } : {}),
          ...(notice.skipInboxAlert ? { skipInboxAlert: notice.skipInboxAlert } : {}),
          ...(notice.alertKey ? { alertKey: notice.alertKey } : {}),
          ...(notice.resolveOnSessionDone ? { resolveOnSessionDone: true } : {}),
        })
        .catch(() => {
          // Best-effort unified notification dispatch; never crash plugin callers.
        });
      return;
    }
    if (!notice.externalOnly) {
      const payload: PluginNotificationPayload = {
        pluginId,
        ...(notice.title ? { title: notice.title } : {}),
        message: notice.message,
        ...(notice.tone ? { tone: notice.tone } : {}),
        ...(notice.navigate ? { navigate: notice.navigate } : {}),
        timestamp: Date.now(),
      };
      this.kernel.events.emit(PLUGIN_NOTIFICATION_TOPIC, payload);
    }
  }

  every(
    pluginId: string,
    _jobId: string,
    intervalMs: number,
    fn: () => void | Promise<void>,
  ): DisposeFn {
    const safeInterval = Math.max(100, intervalMs);
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void Promise.resolve()
        .then(() => fn())
        .catch(() => {
          // Isolate background job failures from crashing Core.
        })
        .finally(() => {
          running = false;
        });
    }, safeInterval);

    let set = this.activeTimers.get(pluginId);
    if (!set) {
      set = new Set();
      this.activeTimers.set(pluginId, set);
    }
    set.add(timer);

    return () => {
      clearInterval(timer);
      this.activeTimers.get(pluginId)?.delete(timer);
    };
  }
  forPlugin(pluginId: string): ScopedAppPluginApi {
    return {
      pluginId,
      headless: this.headless,
      uiLanguage: () =>
        resolvePromptLanguage(
          this.kernel.services
            .tryGet<MiraConfigStore>("mira.config.store")
            ?.read().language,
        ),
      sessions: {
        ...this.sessions,
        abort: async (sessionId, options) => {
          await this.sessionService.abort(sessionId, {
            ...options,
            interruptedBy: { kind: "plugin", id: pluginId },
          });
        },
      },
      workspaces: this.workspaces,
      channels: this.channels,
      views: this.views,
      banners: this.banners,
      content: this.content,
      commands: this.commands,
      events: this.events,
      models: {
        complete: (options) => this.models.complete(options, pluginId),
        resolveModel: (spec, cwd) => this.models.resolveModel(spec, cwd),
      },
      changeGate: this.changeGate,
      team: {
        checkMergeReadiness: async (input) => {
          const teamModeSvc =
            this.kernel.services.tryGet<{
              checkMergeReadiness?: (arg: typeof input) => Promise<{
                readonly ok: boolean;
                readonly level: string;
                readonly triggers: readonly string[];
                readonly required: readonly string[];
                readonly missing: readonly {
                  readonly kind: string;
                  readonly roles: readonly string[];
                  readonly command: string;
                  readonly reason: string;
                }[];
                readonly blockedReason?: string;
              }>;
            }>("teamMode") ??
            this.kernel.services.tryGet<{
              checkMergeReadiness?: (arg: typeof input) => Promise<{
                readonly ok: boolean;
                readonly level: string;
                readonly triggers: readonly string[];
                readonly required: readonly string[];
                readonly missing: readonly {
                  readonly kind: string;
                  readonly roles: readonly string[];
                  readonly command: string;
                  readonly reason: string;
                }[];
                readonly blockedReason?: string;
              }>;
            }>("team.mode");
          if (!teamModeSvc?.checkMergeReadiness) {
            return {
              ok: false,
              level: "strict",
              triggers: ["严谨度检查服务不可用"],
              required: [],
              missing: [],
              blockedReason:
                "严谨度检查服务不可用，无法确认合并前核验结论是否齐全，已拦截合并。",
            };
          }
          return teamModeSvc.checkMergeReadiness(input);
        },
      },
      storage: this.storage(pluginId),
      secrets: this.secrets(pluginId),
      notify: (notice) => this.notify(pluginId, notice),
      every: (jobId, intervalMs, fn) =>
        this.every(pluginId, jobId, intervalMs, fn),
    };
  }

  disposePluginJobs(pluginId: string): void {
    const set = this.activeTimers.get(pluginId);
    if (!set) return;
    for (const timer of set) {
      clearInterval(timer);
    }
    this.activeTimers.delete(pluginId);
  }

  disposeAll(): void {
    for (const pluginId of [...this.activeTimers.keys()]) {
      this.disposePluginJobs(pluginId);
    }
  }

  /** A banner provider that throws or times out is skipped; it never hides the others. */
  private async listBanners(sessionId?: string): Promise<readonly UiBannerEntry[]> {
    const language = resolvePromptLanguage(
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );
    const providers = this.kernel.contributions
      .getEntries<UiBannerContribution>(UI_COMPOSER_TOP_CONTRIBUTION_POINT)
      .filter((entry) => typeof entry.item?.provide === "function")
      .sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100));
    const entries = await Promise.all(
      providers.map(async ({ item, owner }): Promise<UiBannerEntry | null> => {
        const banner = await withContentTimeout(
          Promise.resolve().then(() =>
            item.provide({ language, ...(sessionId ? { sessionId } : {}) }),
          ),
          CONTENT_RESOLVE_TIMEOUT_MS,
        );
        return banner ? { id: item.id, pluginId: owner, banner } : null;
      }),
    );
    return entries.filter((entry): entry is UiBannerEntry => entry !== null);
  }

  private getDeclarativePages(): readonly PluginPageContribution[] {
    const contributed = this.kernel.contributions.getAll<unknown>(
      UI_PAGE_CONTRIBUTION_POINT,
    );
    const seen = new Map<string, PluginPageContribution>();
    for (const item of contributed) {
      if (isPluginPageContribution(item) && !seen.has(item.id)) {
        seen.set(item.id, item);
      }
    }
    return [...seen.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  private findDeclarativePage(pageId: string): PluginPageContribution | undefined {
    return this.getDeclarativePages().find((p) => p.id === pageId);
  }

  private listDeclarativePages(): readonly PluginPageSummary[] {
    return this.getDeclarativePages().map((page) => {
      let badge: string | undefined;
      if (typeof page.badge === "function") {
        try {
          badge = page.badge();
        } catch {
          badge = undefined;
        }
      } else {
        badge = page.badge;
      }
      return {
        id: page.id,
        pluginId: page.pluginId ?? page.id,
        title: page.title,
        ...(page.description !== undefined ? { description: page.description } : {}),
        ...(page.icon !== undefined ? { icon: page.icon } : {}),
        ...(badge !== undefined ? { badge } : {}),
        scope: page.scope ?? "global",
        order: page.order ?? 100,
      };
    });
  }

  private async renderDeclarativePage(
    pageId: string,
    ctx: PluginViewContext,
  ): Promise<PluginViewDocument> {
    const page = this.findDeclarativePage(pageId);
    if (!page) {
      throw new AppError(
        "PLUGIN_PAGE_NOT_FOUND",
        -32004,
        `Plugin page "${pageId}" not found`,
        { pageId },
      );
    }
    return await page.render(ctx);
  }

  private async invokeDeclarativePageAction(
    pageId: string,
    actionId: string,
    payload: Readonly<Record<string, unknown>>,
    ctx: PluginViewContext,
  ): Promise<PluginActionResult> {
    const page = this.findDeclarativePage(pageId);
    if (!page) {
      throw new AppError(
        "PLUGIN_PAGE_NOT_FOUND",
        -32004,
        `Plugin page "${pageId}" not found`,
        { pageId },
      );
    }
    if (!page.onAction) {
      throw new AppError(
        "PLUGIN_ACTION_UNSUPPORTED",
        -32601,
        `Plugin page "${pageId}" does not handle actions`,
        { pageId, actionId },
      );
    }
    const result = await page.onAction(actionId, payload, ctx);
    if (result.refresh !== false) {
      this.views.invalidate(pageId);
    }
    return result;
  }

  private getContentEntries(): ReadonlyArray<{
    readonly pluginId: string;
    readonly item: ContentContribution;
  }> {
    const raw = this.kernel.contributions.getEntries<unknown>(
      UI_CONTENT_CONTRIBUTION_POINT,
    );
    const out: Array<{ pluginId: string; item: ContentContribution }> = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      if (!isContentContribution(entry.item)) continue;
      const pluginId = entry.item.pluginId ?? entry.owner;
      const key = `${pluginId}:${entry.item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ pluginId, item: entry.item });
    }
    return out.sort((a, b) => (a.item.order ?? 100) - (b.item.order ?? 100));
  }

  private listContentDescriptors(): readonly ContentContributionDescriptor[] {
    return this.getContentEntries().map(({ pluginId, item }) => ({
      id: item.id,
      pluginId,
      order: item.order ?? 100,
      patterns: item.patterns ?? [],
      fences: (item.fences ?? []).map((f) => ({
        lang: f.lang.trim().toLowerCase(),
        ...(f.title !== undefined ? { title: f.title } : {}),
        ...(f.icon !== undefined ? { icon: f.icon } : {}),
        ...(f.order !== undefined ? { order: f.order } : {}),
      })),
      hasEntityResolver: typeof item.resolveEntity === "function",
    }));
  }

  private async resolveContentEntity(
    pluginId: string,
    entityKey: string,
    ctx: ContentResolveContext,
  ): Promise<ContentEntityPreview | null> {
    const trimmedKey = entityKey.trim();
    if (!trimmedKey) return null;
    const candidates = this.getContentEntries().filter(
      (e) => e.pluginId === pluginId && typeof e.item.resolveEntity === "function",
    );
    for (const { item } of candidates) {
      const res = await withContentTimeout(
        Promise.resolve().then(() => item.resolveEntity!(trimmedKey, ctx)),
        CONTENT_RESOLVE_TIMEOUT_MS,
      );
      if (res && typeof res.title === "string" && res.title.trim().length > 0) {
        return res;
      }
    }
    return null;
  }

  private async renderContentFence(
    lang: string,
    code: string,
    ctx: ContentResolveContext,
  ): Promise<ContentFenceRenderResult | null> {
    const normalizedLang = lang.trim().toLowerCase();
    if (!normalizedLang) return null;
    const matches: Array<{
      readonly pluginId: string;
      readonly order: number;
      readonly fence: NonNullable<ContentContribution["fences"]>[number];
    }> = [];
    for (const { pluginId, item } of this.getContentEntries()) {
      for (const fence of item.fences ?? []) {
        if (fence.lang.trim().toLowerCase() === normalizedLang) {
          matches.push({
            pluginId,
            order: fence.order ?? item.order ?? 100,
            fence,
          });
        }
      }
    }
    matches.sort((a, b) => a.order - b.order);
    for (const match of matches) {
      const blocks = await withContentTimeout(
        Promise.resolve().then(() => match.fence.render(code, ctx)),
        CONTENT_RESOLVE_TIMEOUT_MS,
      );
      if (Array.isArray(blocks) && blocks.length > 0) {
        return {
          pluginId: match.pluginId,
          lang: normalizedLang,
          ...(match.fence.title !== undefined ? { title: match.fence.title } : {}),
          ...(match.fence.icon !== undefined ? { icon: match.fence.icon } : {}),
          blocks,
        };
      }
    }
    return null;
  }
}
