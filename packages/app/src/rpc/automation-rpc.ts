import type {
  AutomationAction,
  AutomationEnabledChangeOrigin,
  AutomationRecord,
  AutomationPermissionMode,
  AutomationScope,
  AutomationSourceRef,
  AutomationTrigger,
} from "@mira/store-api";
import type { CallerContext } from "@mira/ui-api";
import { COMMAND_AUTOMATION_SOURCE_ID } from "../automation-command-source.ts";
import {
  type AutomationPolicyPatch,
  computeNextRuns,
  parseDurationToSeconds,
} from "../automation-service.ts";
import {
  computeProjectStorageId,
  resolveCanonicalProjectRoot,
} from "../mira-config.ts";
import { AppError } from "../session-service.ts";
import {
  parseLaunchField,
  SESSION_LAUNCH_SCHEMA_PROPERTIES,
} from "../session-launch-options.ts";
import { isRecord, optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parsePermissionMode(raw: unknown): AutomationPermissionMode | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "review" || raw === "default" || raw === "auto" || raw === "turbo") {
    return raw;
  }
  throw new RpcParamError(
    `Invalid permissionMode "${String(raw)}" (expected review | default | auto | turbo)`,
  );
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new RpcParamError(`Invalid timestamp "${String(raw)}"`);
}

function parseTriggerFromParams(
  p: Record<string, unknown>,
  required: boolean,
): AutomationTrigger | undefined {
  if (isRecord(p.trigger) && typeof p.trigger.kind === "string") {
    const t = p.trigger;
    if (t.kind === "interval") {
      const everySeconds = Number(t.everySeconds);
      if (!Number.isFinite(everySeconds) || everySeconds < 60) {
        throw new RpcParamError("trigger.everySeconds must be >= 60");
      }
      return { kind: "interval", everySeconds: Math.floor(everySeconds) };
    }
    if (t.kind === "cron") {
      if (typeof t.expr !== "string" || !t.expr.trim()) {
        throw new RpcParamError("trigger.expr is required for cron trigger");
      }
      return {
        kind: "cron",
        expr: t.expr.trim(),
        ...(typeof t.timezone === "string" && t.timezone.trim()
          ? { timezone: t.timezone.trim() }
          : {}),
      };
    }
    if (t.kind === "once") {
      return { kind: "once", at: parseTimestamp(t.at) };
    }
    if (t.kind === "event") {
      if (typeof t.topic !== "string" || !t.topic.trim()) {
        throw new RpcParamError("trigger.topic is required for event trigger");
      }
      return {
        kind: "event",
        topic: t.topic.trim(),
        ...(isRecord(t.filter) ? { filter: t.filter } : {}),
      };
    }
    if (t.kind === "manual") {
      return { kind: "manual" };
    }
    throw new RpcParamError(`Unsupported trigger.kind "${String(t.kind)}"`);
  }

  if (p.every !== undefined) {
    const everySeconds = parseDurationToSeconds(p.every as string | number);
    if (everySeconds < 60) {
      throw new RpcParamError("--every must be at least 60s (1m)");
    }
    return { kind: "interval", everySeconds };
  }
  if (typeof p.cron === "string" && p.cron.trim().length > 0) {
    const tz = optionalString(p, "timezone");
    return {
      kind: "cron",
      expr: p.cron.trim(),
      ...(tz ? { timezone: tz } : {}),
    };
  }
  if (p.at !== undefined) {
    return { kind: "once", at: parseTimestamp(p.at) };
  }
  if (typeof p.eventTopic === "string" && p.eventTopic.trim().length > 0) {
    const filter = isRecord(p.eventFilter) ? p.eventFilter : undefined;
    return {
      kind: "event",
      topic: p.eventTopic.trim(),
      ...(filter ? { filter } : {}),
    };
  }
  if (p.manual === true) {
    return { kind: "manual" };
  }

  if (required) {
    throw new RpcParamError(
      "Trigger is required: provide trigger object or one of --every, --cron, --at, --event-topic, --manual",
    );
  }
  return undefined;
}

function parseActionFromParams(
  p: Record<string, unknown>,
  required: boolean,
): AutomationAction | undefined {
  if (isRecord(p.action) && typeof p.action.kind === "string") {
    const a = p.action;
    if (a.kind === "prompt") {
      if (typeof a.prompt !== "string" || !a.prompt.trim()) {
        throw new RpcParamError("action.prompt must be a non-empty string");
      }
      const session: "new" | { readonly reuse: string } =
        isRecord(a.session) && typeof a.session.reuse === "string" && a.session.reuse.trim()
          ? { reuse: a.session.reuse.trim() }
          : "new";
      if (a.launch !== undefined && !isRecord(a.launch)) {
        throw new RpcParamError("action.launch must be an object");
      }
      const permissionMode = parsePermissionMode(a.permissionMode);
      return {
        kind: "prompt",
        prompt: a.prompt.trim(),
        session,
        ...(typeof a.model === "string" && a.model.trim()
          ? { model: a.model.trim() }
          : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(typeof a.worktree === "boolean" ? { worktree: a.worktree } : {}),
        ...parseLaunchField(a.launch ?? {}),
      };
    }
    if (a.kind === "command") {
      if (typeof a.command !== "string" || !a.command.trim()) {
        throw new RpcParamError("action.command must be a non-empty string");
      }
      const rawArgs = isRecord(a.args) ? a.args : {};
      const args =
        typeof a.cwd === "string" && a.cwd.trim() && rawArgs.cwd === undefined
          ? { ...rawArgs, cwd: a.cwd.trim() }
          : rawArgs;
      return {
        kind: "command",
        command: a.command.trim(),
        args,
      };
    }
    if (a.kind === "notify") {
      if (typeof a.message !== "string" || !a.message.trim()) {
        throw new RpcParamError("action.message must be a non-empty string");
      }
      return {
        kind: "notify",
        message: a.message.trim(),
        ...(typeof a.channel === "string" && a.channel.trim()
          ? { channel: a.channel.trim() }
          : {}),
      };
    }
    throw new RpcParamError(`Unsupported action.kind "${String(a.kind)}"`);
  }

  if (typeof p.prompt === "string" && p.prompt.trim().length > 0) {
    const model = optionalString(p, "model");
    const permissionMode = parsePermissionMode(p.permission ?? p.permissionMode);
    const reuseSession = optionalString(p, "reuseSession");
    return {
      kind: "prompt",
      prompt: p.prompt.trim(),
      session: reuseSession ? { reuse: reuseSession } : "new",
      ...(model ? { model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(typeof p.worktree === "boolean" ? { worktree: p.worktree } : {}),
      ...parseLaunchField(p),
    };
  }

  if (typeof p.command === "string" && p.command.trim().length > 0) {
    const args = isRecord(p.args) ? p.args : {};
    return {
      kind: "command",
      command: p.command.trim(),
      args,
    };
  }

  if (typeof p.notify === "string" && p.notify.trim().length > 0) {
    const channel = optionalString(p, "notifyChannel");
    return {
      kind: "notify",
      message: p.notify.trim(),
      ...(channel ? { channel } : {}),
    };
  }

  if (required) {
    throw new RpcParamError(
      "Action is required: provide action object or one of --prompt, --command, --notify",
    );
  }
  return undefined;
}

function parseScopeFromParams(
  p: Record<string, unknown>,
): AutomationScope | undefined {
  if (isRecord(p.scope) && typeof p.scope.kind === "string") {
    if (p.scope.kind === "global") {
      return { kind: "global" };
    }
    if (p.scope.kind === "project" && typeof p.scope.cwd === "string" && p.scope.cwd.trim()) {
      const cwd = p.scope.cwd.trim();
      const projectId =
        typeof p.scope.projectId === "string" && p.scope.projectId.trim()
          ? p.scope.projectId.trim()
          : computeProjectStorageId(resolveCanonicalProjectRoot(cwd));
      return { kind: "project", projectId, cwd };
    }
    throw new RpcParamError("Invalid scope object");
  }
  const cwd = optionalString(p, "cwd");
  if (cwd) {
    const projectId = computeProjectStorageId(resolveCanonicalProjectRoot(cwd));
    return { kind: "project", projectId, cwd };
  }
  return undefined;
}

function parseSourceFromParams(
  p: Record<string, unknown>,
): AutomationSourceRef | null | undefined {
  if (p.source === null) return null;
  if (isRecord(p.source) && typeof p.source.id === "string" && p.source.id.trim()) {
    return {
      id: p.source.id.trim(),
      config: isRecord(p.source.config) ? p.source.config : {},
    };
  }
  if (typeof p.source === "string" && p.source.trim().length > 0) {
    return {
      id: p.source.trim(),
      config: isRecord(p.sourceConfig) ? p.sourceConfig : {},
    };
  }
  return undefined;
}

function parsePolicyFromParams(
  p: Record<string, unknown>,
): AutomationPolicyPatch | undefined {
  const base: Record<string, unknown> = isRecord(p.policy) ? { ...p.policy } : {};
  if (typeof p.overlap === "string") base.overlap = p.overlap;
  if (typeof p.catchUp === "string") base.catchUp = p.catchUp;
  if (typeof p.jitterSeconds === "number") base.jitterSeconds = p.jitterSeconds;
  if (typeof p.maxItemsPerRun === "number") base.maxItemsPerRun = p.maxItemsPerRun;
  if (typeof p.maxActiveSessions === "number") {
    base.maxActiveSessions = p.maxActiveSessions;
  }
  if (typeof p.runTimeoutMinutes === "number") {
    base.runTimeoutMinutes = p.runTimeoutMinutes;
  }
  if (typeof p.maxConsecutiveFailures === "number") {
    base.maxConsecutiveFailures = p.maxConsecutiveFailures;
  }
  if (p.maxRunsPerDay !== undefined) base.maxRunsPerDay = p.maxRunsPerDay;
  if (p.maxTokensPerRun !== undefined) base.maxTokensPerRun = p.maxTokensPerRun;
  if (p.maxTokensPerDay !== undefined) base.maxTokensPerDay = p.maxTokensPerDay;
  if (p.budgetWarnRatio !== undefined) base.budgetWarnRatio = p.budgetWarnRatio;
  if (typeof p.baseline === "string") base.baseline = p.baseline;
  return Object.keys(base).length > 0
    ? (base as AutomationPolicyPatch)
    : undefined;
}

/** Command sources are configured only from the Mira app (desktop or phone) or the user's own terminal. */
function assertUserCallerForCommandSource(caller?: CallerContext): void {
  if (caller && caller.kind !== "local" && caller.kind !== "remote") {
    throw new AppError(
      "COMMAND_APPROVAL_FORBIDDEN",
      -32003,
      'Creating or modifying a "command" automation source is only allowed from the Mira app or your own terminal',
      { callerKind: caller.kind },
    );
  }
}

/** Optional audit fields of commands that can switch an automation on or off. */
export const ENABLED_CHANGE_SCHEMA_PROPERTIES = {
  origin: {
    type: "string",
    enum: ["attention"],
    description: "Set by attention cards so the change history shows where the click came from",
  },
  invokerSessionId: {
    type: "string",
    description: "Agent session issuing the call (set by the CLI); kept in the change history",
  },
} as const;

/** Labels a change for the history only; never use it for permission checks. */
export function enabledChangeOrigin(
  p: Record<string, unknown>,
  caller?: CallerContext,
): AutomationEnabledChangeOrigin {
  const sessionId = optionalString(p, "invokerSessionId");
  if (sessionId) return { source: "agent", sessionId };
  const actor = caller?.kind === "remote-chat" ? caller.channel : caller?.deviceName;
  const by = actor ? { actor } : {};
  if (p.origin === "attention") return { source: "attention", ...by };
  if (caller?.kind === "remote-chat") return { source: "chat", ...by };
  if (caller?.surface === "desktop-ui") return { source: "desktop", ...by };
  if (caller?.surface === "mobile-ui") return { source: "mobile", ...by };
  if (caller?.surface === "cli") return { source: "cli", ...by };
  return { source: "system", ...by };
}

export function registerAutomationRpcCommands(ctx: RpcContext): void {
  /** Ownership and live session usage attached to automation.list/get views. */
  const automationOwnership = (auto: AutomationRecord) => {
    const sourcePluginId = ctx.automations.getSourcePluginId(auto.source?.id);
    const actionPluginId = ctx.automations.getActionPluginId(auto.action);
    return {
      ...(sourcePluginId ? { sourcePluginId } : {}),
      ...(actionPluginId ? { actionPluginId } : {}),
      activeSessions: ctx.automations.countActiveSessionsForAutomation(auto.id),
      maxActiveSessions: auto.policy.maxActiveSessions,
    };
  };

  ctx.commands.register({
    id: "automation.requestCommandApproval",
    domain: "automation",
    action: "requestCommandApproval",
    kind: "command",
    description:
      "Validate a command automation source script, compute its sha256, and open a pending approval request that the user confirms in Mira",
    inputSchema: {
      type: "object",
      properties: {
        sourceConfig: { type: "object", description: "Command source config ({ script, args?, sha256?, timeoutSec?, allowNetwork? })" },
        cwd: { type: "string", format: "local-path", description: "Automation scope working directory" },
        scope: {
          type: "object",
          description: "Structured scope object ({ kind: 'global' | 'project', cwd?, projectId? })",
          properties: {
            kind: { type: "string", enum: ["global", "project"] },
            cwd: { type: "string", format: "local-path" },
            projectId: { type: "string" },
          },
        },
      },
    },
    handler: async (p, caller) => {
      assertUserCallerForCommandSource(caller);
      const scope = parseScopeFromParams(p);
      const cwd = scope?.kind === "project" ? scope.cwd : optionalString(p, "cwd");
      const rawConfig = isRecord(p.sourceConfig) ? p.sourceConfig : {};
      try {
        return ctx.automations.requestCommandApproval(rawConfig, cwd);
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new RpcParamError(err instanceof Error ? err.message : String(err));
      }
    },
  });
  ctx.commands.register({
    id: "automation.confirmCommandApproval",
    domain: "automation",
    action: "confirmCommandApproval",
    kind: "command",
    description:
      "Approve a pending command-source request after reviewing its script; refused from an agent session",
    positionalArgs: ["approvalRequestId"],
    inputSchema: {
      type: "object",
      required: ["approvalRequestId"],
      properties: {
        approvalRequestId: { type: "string", description: "Request id returned by automation.requestCommandApproval" },
        invokerSessionId: { type: "string", description: "Agent session issuing the call (set by the CLI); such calls are refused" },
      },
    },
    handler: async (p, caller) => {
      assertUserCallerForCommandSource(caller);
      const id = requireString(p, "approvalRequestId");
      const invoker = typeof p.invokerSessionId === "string" ? p.invokerSessionId.trim() : "";
      if (invoker) {
        throw new AppError(
          "COMMAND_APPROVAL_FORBIDDEN",
          -32003,
          "脚本触发来源只能由你本人在 Mira 应用或自己的终端里确认，代理会话内的调用已拒绝。",
          { approvalRequestId: id, invokerSessionId: invoker },
        );
      }
      try {
        return ctx.automations.confirmCommandApproval(id);
      } catch (err) {
        throw new AppError(
          "COMMAND_APPROVAL_REQUIRED",
          -32011,
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  });
  ctx.commands.register({
    id: "automation.getCommandApproval",
    domain: "automation",
    action: "getCommandApproval",
    kind: "query",
    description: "Show the status of a command-source approval request",
    positionalArgs: ["approvalRequestId"],
    inputSchema: {
      type: "object",
      required: ["approvalRequestId"],
      properties: {
        approvalRequestId: { type: "string", description: "Request id returned by automation.requestCommandApproval" },
      },
    },
    handler: async (p, caller) => {
      assertUserCallerForCommandSource(caller);
      const id = requireString(p, "approvalRequestId");
      const view = ctx.automations.getCommandApproval(id);
      if (!view) {
        throw new AppError(
          "COMMAND_APPROVAL_REQUIRED",
          -32011,
          "Command source approval request is invalid or expired",
        );
      }
      return view;
    },
  });
  ctx.commands.register({
    id: "automation.list",
    domain: "automation",
    action: "list",
    kind: "query",
    description: "List automations (with next run and latest run status)",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", format: "local-path", description: "Filter by project directory path" },
        projectId: { type: "string", description: "Filter by canonical project ID" },
        enabled: { type: "boolean", description: "Filter by enabled state" },
        includeCompleted: {
          type: "boolean",
          description: "Include completed one-shot automations (default: true)",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      const cwd = optionalString(p, "project") ?? optionalString(p, "cwd");
      const projectId = optionalString(p, "projectId");
      const enabled = typeof p.enabled === "boolean" ? p.enabled : undefined;
      const includeCompleted =
        typeof p.includeCompleted === "boolean" ? p.includeCompleted : undefined;
      const items = ctx.automations.list({
        ...(cwd ? { cwd } : {}),
        ...(projectId ? { projectId } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(includeCompleted !== undefined ? { includeCompleted } : {}),
      });
      return Promise.all(
        items.map(async (auto) => {
          const recent = await ctx.automations.listRuns(auto.id, { limit: 1 });
          const warning = ctx.automations.getCwdMismatchWarning(auto);
          return {
            ...auto,
            ...(warning ? { warning } : {}),
            ...automationOwnership(auto),
            ...(recent[0] ? { lastRun: recent[0] } : {}),
          };
        }),
      );
    },
  });

  ctx.commands.register({
    id: "automation.get",
    domain: "automation",
    action: "get",
    aliases: ["show"],
    kind: "query",
    description: "Show full details of an automation",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const auto = ctx.automations.get(id);
      if (!auto) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      const recent = await ctx.automations.listRuns(auto.id, { limit: 1 });
      const warning = ctx.automations.getCwdMismatchWarning(auto);
      return {
        ...auto,
        ...(warning ? { warning } : {}),
        ...automationOwnership(auto),
        nextRuns: computeNextRuns(auto.trigger, 3),
        ...(recent[0] ? { lastRun: recent[0] } : {}),
      };
    },
  });

  ctx.commands.register({
    id: "automation.create",
    domain: "automation",
    action: "create",
    kind: "command",
    description: "Create a new automation",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Automation name" },
        description: { type: "string", description: "Optional description" },
        every: { type: "string", description: "Interval duration (e.g. 10m, 1h, 300s)" },
        cron: { type: "string", description: "5-field cron expression" },
        timezone: { type: "string", description: "Optional IANA timezone for cron" },
        at: { type: "string", description: "One-shot ISO date or epoch ms" },
        manual: { type: "boolean", description: "Manual-only trigger" },
        eventTopic: { type: "string", description: "Event bus topic for event trigger" },
        eventFilter: { type: "object", description: "Optional filter for event trigger" },
        trigger: { type: "object", description: "Structured trigger object" },
        prompt: { type: "string", description: "Prompt text to send" },
        reuseSession: { type: "string", description: "Reuse an existing session ID via inbox" },
        model: { type: "string", description: "Model spec (provider/model[:effort])" },
        permission: { type: "string", description: "Permission mode (review|default|auto|turbo)" },
        permissionMode: { type: "string", description: "Permission mode (review|default|auto|turbo)" },
        worktree: { type: "boolean", description: "Create isolated git worktree" },
        ...SESSION_LAUNCH_SCHEMA_PROPERTIES,
        command: { type: "string", description: "Core command ID to invoke" },
        args: { type: "object", description: "JSON args for command action" },
        notify: { type: "string", description: "Notification message (notify action)" },
        notifyChannel: { type: "string", description: "Notification channel ID" },
        action: { type: "object", description: "Structured action object" },
        source: { type: "string", description: "Trigger source ID or object" },
        sourceConfig: { type: "object", description: "JSON config for trigger source" },
        approvalRequestId: {
          type: "string",
          description: "Command-source approval request id confirmed via automation.confirmCommandApproval (single-use)",
        },
        cwd: { type: "string", format: "local-path", description: "Project directory path" },
        scope: {
          type: "object",
          description: "Structured scope object ({ kind: 'global' | 'project', cwd?, projectId? })",
          properties: {
            kind: { type: "string", enum: ["global", "project"] },
            cwd: { type: "string", format: "local-path" },
            projectId: { type: "string" },
          },
        },
        enabled: { type: "boolean", description: "Whether automation starts enabled (default true)" },
        policy: { type: "object", description: "Execution policy overrides" },
        overlap: { type: "string", description: "Overlap policy: skip | queue | parallel" },
        catchUp: { type: "string", description: "Catch-up policy: once | skip" },
        runTimeoutMinutes: { type: "integer", description: "Run timeout in minutes" },
        maxConsecutiveFailures: { type: "integer", description: "Auto-pause threshold" },
        maxItemsPerRun: { type: "integer", description: "Max source items per run" },
        maxActiveSessions: { type: "integer", description: "Max concurrent sessions" },
        maxRunsPerDay: { type: "integer", description: "Max scheduled runs per day" },
        maxTokensPerRun: { type: "integer", description: "Max billable tokens per run" },
        maxTokensPerDay: { type: "integer", description: "Max billable tokens per day" },
        budgetWarnRatio: { type: "number", description: "Daily budget warning ratio (0 < x < 1)" },
        baseline: { type: "string", description: "Baseline mode: skip-existing | process-existing" },
      },
    },
    handler: async (p, caller) => {
      const name = requireString(p, "name");
      const description = optionalString(p, "description");
      const trigger = parseTriggerFromParams(p, true)!;
      const action = parseActionFromParams(p, true)!;
      const scope = parseScopeFromParams(p);
      const source = parseSourceFromParams(p);
      const policy = parsePolicyFromParams(p);
      const enabled = p.enabled === false ? false : true;

      if (source?.id === COMMAND_AUTOMATION_SOURCE_ID) {
        assertUserCallerForCommandSource(caller);
        ctx.automations.assertSourceAvailable(source.id);
        const scopeCwd = scope?.kind === "project" ? scope.cwd : undefined;
        try {
          ctx.automations.consumeCommandApproval(p.approvalRequestId, source.config, scopeCwd);
        } catch (err) {
          throw new AppError(
            "COMMAND_APPROVAL_REQUIRED",
            -32011,
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      try {
        return await ctx.automations.create({
          name,
          ...(description ? { description } : {}),
          ...(scope ? { scope } : {}),
          enabled,
          trigger,
          ...(source ? { source } : {}),
          action,
          ...(policy ? { policy } : {}),
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new RpcParamError(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  });

  ctx.commands.register({
    id: "automation.update",
    domain: "automation",
    action: "update",
    kind: "command",
    description: "Partially update an automation",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
        name: { type: "string" },
        description: { type: "string" },
        every: { type: "string" },
        cron: { type: "string" },
        timezone: { type: "string" },
        at: { type: "string" },
        manual: { type: "boolean" },
        trigger: { type: "object" },
        prompt: { type: "string" },
        ...SESSION_LAUNCH_SCHEMA_PROPERTIES,
        command: { type: "string" },
        args: { type: "object" },
        notify: { type: "string" },
        action: { type: "object" },
        source: { type: "string", description: "Trigger source ID or object" },
        sourceConfig: { type: "object", description: "JSON config for trigger source" },
        approvalRequestId: {
          type: "string",
          description: "Command-source approval request id confirmed via automation.confirmCommandApproval (single-use)",
        },
        cwd: { type: "string", format: "local-path" },
        scope: {
          type: "object",
          description: "Structured scope object ({ kind: 'global' | 'project', cwd?, projectId? })",
          properties: {
            kind: { type: "string", enum: ["global", "project"] },
            cwd: { type: "string", format: "local-path" },
            projectId: { type: "string" },
          },
        },
        enabled: { type: "boolean" },
        policy: { type: "object" },
        overlap: { type: "string" },
        catchUp: { type: "string" },
        runTimeoutMinutes: { type: "integer" },
        maxConsecutiveFailures: { type: "integer" },
        maxRunsPerDay: { type: "integer" },
        maxTokensPerRun: { type: "integer" },
        maxTokensPerDay: { type: "integer" },
        budgetWarnRatio: { type: "number" },
        ...ENABLED_CHANGE_SCHEMA_PROPERTIES,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      const existing = ctx.automations.get(id);
      if (!existing) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      const trigger = parseTriggerFromParams(p, false);
      let action = parseActionFromParams(p, false);
      if (!action && existing.action.kind === "prompt") {
        const permOverride = parsePermissionMode(p.permission ?? p.permissionMode);
        const modelOverride = optionalString(p, "model");
        const reuseOverride = optionalString(p, "reuseSession");
        const hasWorktree = typeof p.worktree === "boolean";
        const launchOverride = parseLaunchField(p);
        if (
          permOverride ||
          modelOverride ||
          reuseOverride ||
          hasWorktree ||
          launchOverride.launch
        ) {
          action = {
            ...existing.action,
            ...(permOverride ? { permissionMode: permOverride } : {}),
            ...(modelOverride ? { model: modelOverride } : {}),
            ...(reuseOverride ? { session: { reuse: reuseOverride } } : {}),
            ...(hasWorktree ? { worktree: p.worktree as boolean } : {}),
            ...parseLaunchField(p, existing.action.launch),
          };
        }
      }
      const scope = parseScopeFromParams(p);
      let source = parseSourceFromParams(p);
      if (source === undefined && isRecord(p.sourceConfig) && existing.source) {
        source = { id: existing.source.id, config: p.sourceConfig };
      }
      const policy = parsePolicyFromParams(p);

      const nextSource =
        source === null ? undefined : source !== undefined ? source : existing.source;
      const needsCommandApproval =
        nextSource?.id === COMMAND_AUTOMATION_SOURCE_ID &&
        (source !== undefined || scope !== undefined);
      // Where scripts cannot run no approval can be granted; `update` rejects any real change.
      if (needsCommandApproval && !ctx.automations.getSourceUnavailableReason(nextSource.id)) {
        assertUserCallerForCommandSource(caller);
        const nextScope = scope ?? existing.scope;
        const nextCwd = nextScope.kind === "project" ? nextScope.cwd : undefined;
        try {
          ctx.automations.consumeCommandApproval(
            p.approvalRequestId,
            nextSource.config,
            nextCwd,
          );
        } catch (err) {
          throw new AppError(
            "COMMAND_APPROVAL_REQUIRED",
            -32011,
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      try {
        return await ctx.automations.update(id, {
          ...(typeof p.name === "string" ? { name: p.name } : {}),
          ...(p.description === null
            ? { description: null }
            : typeof p.description === "string"
              ? { description: p.description }
              : {}),
          ...(scope ? { scope } : {}),
          ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
          ...(trigger ? { trigger } : {}),
          ...(source !== undefined ? { source } : {}),
          ...(action ? { action } : {}),
          ...(policy ? { policy } : {}),
        }, enabledChangeOrigin(p, caller));
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new RpcParamError(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  });

  ctx.commands.register({
    id: "automation.remove",
    domain: "automation",
    action: "remove",
    kind: "command",
    description: "Delete an automation along with its runs and seen ledger",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const removed = await ctx.automations.remove(id);
      if (!removed) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      return { ok: true, id };
    },
  });

  ctx.commands.register({
    id: "automation.prune",
    domain: "automation",
    action: "prune",
    kind: "command",
    destructive: true,
    description: "Remove completed one-shot automations (along with their runs and seen ledger)",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          format: "local-path",
          description: "Only prune completed one-shot automations for this project directory",
        },
        projectId: {
          type: "string",
          description: "Only prune completed one-shot automations for this canonical project ID",
        },
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "Restrict pruning to global or project-scoped automations",
        },
        olderThanSeconds: {
          type: "number",
          description: "Only prune items completed at least this many seconds ago (default: 0)",
        },
      },
    },
    handler: async (p) => {
      const cwd = optionalString(p, "project") ?? optionalString(p, "cwd");
      const projectId = optionalString(p, "projectId");
      const rawScope = optionalString(p, "scope");
      const scope = rawScope === "global" || rawScope === "project" ? rawScope : undefined;
      const olderThanSeconds =
        typeof p.olderThanSeconds === "number" &&
        Number.isFinite(p.olderThanSeconds) &&
        p.olderThanSeconds > 0
          ? p.olderThanSeconds
          : 0;
      const result = await ctx.automations.pruneCompletedOnce({
        ...(cwd ? { cwd } : {}),
        ...(projectId ? { projectId } : {}),
        ...(scope ? { scope } : {}),
        maxAgeMs: olderThanSeconds * 1000,
      });
      return { ok: true, count: result.count, removedIds: result.removedIds };
    },
  });

  ctx.commands.register({
    id: "automation.enable",
    domain: "automation",
    action: "enable",
    kind: "command",
    description: "Enable an automation (clears failure pause state)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
        ...ENABLED_CHANGE_SCHEMA_PROPERTIES,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      if (!ctx.automations.get(id)) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      return ctx.automations.setEnabled(id, true, enabledChangeOrigin(p, caller));
    },
  });

  ctx.commands.register({
    id: "automation.disable",
    domain: "automation",
    action: "disable",
    kind: "command",
    description: "Disable an automation",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
        ...ENABLED_CHANGE_SCHEMA_PROPERTIES,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      if (!ctx.automations.get(id)) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      return ctx.automations.setEnabled(id, false, enabledChangeOrigin(p, caller));
    },
  });

  ctx.commands.register({
    id: "automation.run",
    domain: "automation",
    action: "run",
    kind: "command",
    description: "Trigger an automation immediately",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
        dryRun: {
          type: "boolean",
          description: "Poll source only without running actions or recording seen ledger",
        },
        wait: {
          type: "boolean",
          description: "Wait until run completes (default true)",
        },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      if (!ctx.automations.get(id)) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          `Automation "${id}" not found`,
          { id },
        );
      }
      return ctx.automations.runNow(id, {
        dryRun: p.dryRun === true,
        wait: p.wait !== false,
      });
    },
  });

  ctx.commands.register({
    id: "automation.cancel",
    domain: "automation",
    action: "cancel",
    kind: "command",
    description: "Cancel a running automation run and abort its sessions",
    positionalArgs: ["runId"],
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run ID" },
      },
    },
    handler: async (p) => {
      const runId = requireString(p, "runId");
      try {
        return await ctx.automations.cancelRun(runId);
      } catch (err) {
        throw new AppError(
          "SESSION_NOT_FOUND",
          -32004,
          err instanceof Error ? err.message : String(err),
          { runId },
        );
      }
    },
  });

  ctx.commands.register({
    id: "automation.runs",
    domain: "automation",
    action: "runs",
    kind: "query",
    description: "List execution history for an automation",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
        limit: { type: "integer", description: "Max runs to return (default 20)" },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      const id = requireString(p, "id");
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit > 0
          ? Math.floor(p.limit)
          : 20;
      return ctx.automations.listRuns(id, { limit });
    },
  });

  ctx.commands.register({
    id: "automation.seen.reset",
    domain: "automation",
    action: "seen.reset",
    kind: "command",
    description: "Clear deduplication ledger entries for an automation",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Automation ID" },
        key: { type: "string", description: "Optional single item key to clear" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const key = optionalString(p, "key");
      const removed = await ctx.automations.resetSeen(id, key);
      return { ok: true, id, ...(key ? { key } : {}), removed };
    },
  });

  ctx.commands.register({
    id: "automation.sources",
    domain: "automation",
    action: "sources",
    kind: "query",
    description: "List available automation trigger sources and their config schemas",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.automations.listSources(),
  });

  ctx.commands.register({
    id: "automation.actions",
    domain: "automation",
    action: "actions",
    kind: "query",
    description: "List available automation actions and the plugins that provide them",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.automations.listActions(),
  });

  ctx.commands.register({
    id: "automation.pauseAll",
    domain: "automation",
    action: "pauseAll",
    aliases: ["pause-all"],
    kind: "command",
    destructive: true,
    description: "Pause all scheduled automations globally",
    inputSchema: { type: "object", properties: {} },
    handler: () => ctx.automations.setPausedAll(true),
  });

  ctx.commands.register({
    id: "automation.resumeAll",
    domain: "automation",
    action: "resumeAll",
    aliases: ["resume-all"],
    kind: "command",
    description: "Resume all scheduled automations globally",
    inputSchema: { type: "object", properties: {} },
    handler: () => ctx.automations.setPausedAll(false),
  });

  ctx.commands.register({
    id: "automation.status",
    domain: "automation",
    action: "status",
    kind: "query",
    description: "Get global automation scheduler status",
    inputSchema: { type: "object", properties: {} },
    handler: () => {
      const all = ctx.automations.list();
      return {
        pausedAll: ctx.automations.isPausedAll(),
        total: all.length,
        enabled: all.filter((a) => a.enabled).length,
      };
    },
  });

  ctx.commands.register({
    id: "automation.budget",
    domain: "automation",
    action: "budget",
    kind: "query",
    description: "Show today's token budget usage and limits for automations",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional automation ID" },
      },
    },
    handler: async (p) => {
      const id = optionalString(p, "id");
      return ctx.automations.getBudget(id);
    },
  });

  ctx.commands.register({
    id: "automation.previewTrigger",
    domain: "automation",
    action: "previewTrigger",
    aliases: ["preview-trigger"],
    kind: "query",
    description: "Validate a trigger and preview its next scheduled run times",
    inputSchema: {
      type: "object",
      properties: {
        trigger: { type: "object", description: "Structured trigger object" },
        every: { type: "string", description: "Interval duration" },
        cron: { type: "string", description: "5-field cron expression" },
        timezone: { type: "string", description: "Optional IANA timezone" },
        at: { type: "string", description: "One-shot timestamp" },
        manual: { type: "boolean" },
        count: { type: "integer", description: "Number of next runs (default 3)" },
      },
    },
    handler: (p) => {
      try {
        const trigger = parseTriggerFromParams(p, true)!;
        const count =
          typeof p.count === "number" && Number.isFinite(p.count) && p.count > 0
            ? Math.min(10, Math.floor(p.count))
            : 3;
        const nextRuns = computeNextRuns(trigger, count);
        return { valid: true, nextRuns };
      } catch (err) {
        return {
          valid: false,
          nextRuns: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
}
