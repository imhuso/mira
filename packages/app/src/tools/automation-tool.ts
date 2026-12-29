import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type {
  AutomationAction,
  AutomationPermissionMode,
  AutomationPolicy,
  AutomationScope,
  AutomationTrigger,
} from "@mira/store-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { COMMAND_AUTOMATION_SOURCE_ID } from "../automation-command-source.ts";
import {
  parseDurationToSeconds,
  type AutomationService,
} from "../automation-service.ts";
import {
  computeProjectStorageId,
  resolveCanonicalProjectRoot,
} from "../mira-config.ts";
import {
  parseLaunchField,
  SESSION_LAUNCH_SCHEMA_PROPERTIES,
} from "../session-launch-options.ts";
import type { SessionService } from "../session-service.ts";

export const CORE_AUTOMATION_TOOL_PROVIDER_ID = "mira.core.automation";

export const AUTOMATION_TOOL_DEFINITION: ToolDefinition = {
  name: "automation",
  description:
    "Manage scheduled/event automations (main sessions only; create/update/enable require user approval).",
  toolClass: "read-only",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["list", "create", "update", "enable", "disable", "run"],
      },
      id: { type: "string", description: "Required for update/enable/disable/run." },
      name: { type: "string" },
      description: { type: "string" },
      cwd: { type: "string" },
      global: { type: "boolean" },
      every: { type: "string", description: "Interval e.g. '10m', '1h'." },
      cron: { type: "string", description: "5-field cron expression." },
      timezone: { type: "string" },
      at: { type: "string", description: "ISO timestamp or epoch ms." },
      eventTopic: { type: "string" },
      eventFilter: { type: "object" },
      manual: { type: "boolean" },
      prompt: { type: "string" },
      reuseSession: { type: "string", description: "Existing session ID for inbox delivery." },
      command: { type: "string", description: "Core command ID." },
      args: { type: "object" },
      notify: { type: "string" },
      notifyChannel: { type: "string" },
      model: { type: "string", description: "provider/model[:effort]" },
      permissionMode: { type: "string", enum: ["review", "default", "auto", "turbo"] },
      worktree: { type: "boolean" },
      ...SESSION_LAUNCH_SCHEMA_PROPERTIES,
      sourceId: { type: "string" },
      sourceConfig: { type: "object" },
      policy: { type: "object" },
      enabled: { type: "boolean" },
      dryRun: { type: "boolean" },
    },
  },
};

function resolveSessionId(
  ctx?: ToolContext,
  args?: Readonly<Record<string, unknown>>,
): string | undefined {
  const fromMeta =
    typeof ctx?.metadata?.sessionId === "string" ? ctx.metadata.sessionId : undefined;
  const fromCtx =
    typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId === "string"
      ? (ctx as { sessionId: string }).sessionId
      : undefined;
  const fromArgs = typeof args?.sessionId === "string" ? args.sessionId : undefined;
  const id = fromMeta ?? fromCtx ?? fromArgs;
  return id && id !== "default" ? id : undefined;
}

function formatTriggerSummary(trigger: AutomationTrigger): string {
  if (trigger.kind === "interval") {
    return `interval every ${trigger.everySeconds}s`;
  }
  if (trigger.kind === "cron") {
    return `cron "${trigger.expr}"${trigger.timezone ? ` (${trigger.timezone})` : ""}`;
  }
  if (trigger.kind === "once") {
    return `once at ${new Date(trigger.at).toISOString()}`;
  }
  if (trigger.kind === "event") {
    return `event "${trigger.topic}"`;
  }
  return "manual";
}

function formatActionSummary(action: AutomationAction): {
  readonly summary: string;
  readonly permissionMode: string;
  /** Launch options as approval detail entries. */
  readonly launch?: Readonly<Record<string, string>>;
} {
  if (action.kind === "prompt") {
    const preview =
      action.prompt.length > 100
        ? `${action.prompt.slice(0, 100)}…`
        : action.prompt;
    return {
      summary: `prompt: ${preview}`,
      permissionMode: action.permissionMode ?? "turbo",
      launch: {
        ...(action.launch?.teamMode !== undefined
          ? { teamMode: action.launch.teamMode ? "on" : "off" }
          : {}),
        ...(action.launch?.rigor ? { rigor: action.launch.rigor } : {}),
        ...(action.launch?.shape ? { shape: action.launch.shape } : {}),
      },
    };
  }
  if (action.kind === "command") {
    return {
      summary: `command: ${action.command}`,
      permissionMode: "core-command",
    };
  }
  return {
    summary: `notify${action.channel ? ` (${action.channel})` : ""}: ${action.message}`,
    permissionMode: "notify-only",
  };
}

function buildTriggerFromArgs(
  args: Readonly<Record<string, unknown>>,
): AutomationTrigger | undefined {
  if (args.every !== undefined) {
    const secs = parseDurationToSeconds(args.every as string | number);
    return { kind: "interval", everySeconds: Math.max(60, secs) };
  }
  if (typeof args.cron === "string" && args.cron.trim()) {
    return {
      kind: "cron",
      expr: args.cron.trim(),
      ...(typeof args.timezone === "string" && args.timezone.trim()
        ? { timezone: args.timezone.trim() }
        : {}),
    };
  }
  if (args.at !== undefined) {
    const ts =
      typeof args.at === "number" ? args.at : Date.parse(String(args.at));
    if (!Number.isFinite(ts)) {
      throw new Error(`Invalid "at" timestamp: ${String(args.at)}`);
    }
    return { kind: "once", at: ts };
  }
  if (typeof args.eventTopic === "string" && args.eventTopic.trim()) {
    return {
      kind: "event",
      topic: args.eventTopic.trim(),
      ...(args.eventFilter &&
      typeof args.eventFilter === "object" &&
      !Array.isArray(args.eventFilter)
        ? { filter: args.eventFilter as Record<string, unknown> }
        : {}),
    };
  }
  if (args.manual === true) {
    return { kind: "manual" };
  }
  return undefined;
}

function buildActionFromArgs(
  args: Readonly<Record<string, unknown>>,
): AutomationAction | undefined {
  if (typeof args.prompt === "string" && args.prompt.trim()) {
    const reuse =
      typeof args.reuseSession === "string" && args.reuseSession.trim()
        ? args.reuseSession.trim()
        : undefined;
    const perm = args.permissionMode as AutomationPermissionMode | undefined;
    return {
      kind: "prompt",
      prompt: args.prompt.trim(),
      session: reuse ? { reuse } : "new",
      ...(typeof args.model === "string" && args.model.trim()
        ? { model: args.model.trim() }
        : {}),
      ...(perm ? { permissionMode: perm } : {}),
      ...(typeof args.worktree === "boolean" ? { worktree: args.worktree } : {}),
      ...parseLaunchField(args),
    };
  }
  if (typeof args.command === "string" && args.command.trim()) {
    const cmdArgs =
      args.args && typeof args.args === "object" && !Array.isArray(args.args)
        ? (args.args as Record<string, unknown>)
        : {};
    return {
      kind: "command",
      command: args.command.trim(),
      args: cmdArgs,
    };
  }
  if (typeof args.notify === "string" && args.notify.trim()) {
    return {
      kind: "notify",
      message: args.notify.trim(),
      ...(typeof args.notifyChannel === "string" && args.notifyChannel.trim()
        ? { channel: args.notifyChannel.trim() }
        : {}),
    };
  }
  return undefined;
}

export function createCoreAutomationToolProvider(kernel: Kernel): ToolProvider {
  return {
    id: CORE_AUTOMATION_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [AUTOMATION_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const isEn = isEnglishUiLanguage(
        kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
      );
      const automations =
        kernel.services.tryGet<AutomationService>("automations");
      if (!automations) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? "AutomationService is not available"
                : "自动化服务（AutomationService）不可用",
            },
          ],
        };
      }
      const sessions = kernel.services.tryGet<SessionService>("sessions");
      const sessionId = resolveSessionId(ctx, call.arguments);
      const session = sessionId ? sessions?.getSession(sessionId) : undefined;

      // Main sessions only — subagents cannot use the automation tool
      if (session?.parentSessionId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? "The automation tool is only available in main sessions"
                : "自动化工具仅在主会话中可用",
            },
          ],
        };
      }

      const op = String(call.arguments.action ?? "");

      if (op === "list") {
        const items = automations.list();
        return { content: [{ type: "json", data: items }] };
      }

      if (op === "disable") {
        const id = String(call.arguments.id ?? "").trim();
        if (!id) {
          return {
            isError: true,
            content: [{ type: "text", text: '"id" is required for disable' }],
          };
        }
        const updated = await automations.setEnabled(id, false);
        return { content: [{ type: "json", data: updated }] };
      }

      if (op === "run") {
        const id = String(call.arguments.id ?? "").trim();
        if (!id) {
          return {
            isError: true,
            content: [{ type: "text", text: '"id" is required for run' }],
          };
        }
        const run = await automations.runNow(id, {
          dryRun: call.arguments.dryRun === true,
          wait: true,
        });
        return { content: [{ type: "json", data: run }] };
      }

      // create / update / enable ALWAYS require explicit user approval (regardless of permissionMode)
      if (op === "create" || op === "update" || op === "enable") {
        if (!sessions || !sessionId) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `automation.${op} requires an active main session for user approval`,
              },
            ],
          };
        }

        if (op === "enable") {
          const id = String(call.arguments.id ?? "").trim();
          const target = automations.get(id);
          if (!target) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: isEn ? `Automation "${id}" not found` : `未找到自动化任务 "${id}"`,
                },
              ],
            };
          }
          const actInfo = formatActionSummary(target.action);
          const decision = await sessions.requestInteractiveApproval(sessionId, {
            action: `Enable automation "${target.name}"`,
            detail: {
              operation: "automation.enable",
              id: target.id,
              name: target.name,
              trigger: formatTriggerSummary(target.trigger),
              action: actInfo.summary,
              permissionMode: actInfo.permissionMode,
              ...actInfo.launch,
            },
          });
          if (decision.kind !== "allow") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: isEn
                    ? `User denied enabling automation "${target.name}"`
                    : `用户拒绝启用自动化任务 "${target.name}"`,
                },
              ],
            };
          }
          const updated = await automations.setEnabled(id, true);
          return { content: [{ type: "json", data: updated }] };
        }

        if (op === "create") {
          const requestedSourceId =
            typeof call.arguments.sourceId === "string"
              ? call.arguments.sourceId.trim()
              : "";
          if (requestedSourceId === COMMAND_AUTOMATION_SOURCE_ID) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'The "command" automation source can only be configured by the user (via CLI or UI), not by the model.',
                },
              ],
            };
          }
          const name = String(call.arguments.name ?? "").trim();
          const trigger = buildTriggerFromArgs(call.arguments);
          const action = buildActionFromArgs(call.arguments);
          if (!name || !trigger || !action) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'automation.create requires "name", a trigger (every/cron/at/eventTopic/manual), and an action (prompt/command/notify)',
                },
              ],
            };
          }
          const cwd =
            typeof call.arguments.cwd === "string" && call.arguments.cwd.trim()
              ? call.arguments.cwd.trim()
              : session?.cwd;
          const scope: AutomationScope =
            call.arguments.global === true || !cwd
              ? { kind: "global" }
              : {
                  kind: "project",
                  projectId: computeProjectStorageId(
                    resolveCanonicalProjectRoot(cwd),
                  ),
                  cwd,
                };
          const actInfo = formatActionSummary(action);
          const decision = await sessions.requestInteractiveApproval(sessionId, {
            action: `Create automation "${name}"`,
            detail: {
              operation: "automation.create",
              name,
              scope: scope.kind === "project" ? scope.cwd : "global",
              trigger: formatTriggerSummary(trigger),
              action: actInfo.summary,
              permissionMode: actInfo.permissionMode,
              ...actInfo.launch,
            },
          });
          if (decision.kind !== "allow") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: isEn
                    ? `User denied creating automation "${name}"`
                    : `用户拒绝创建自动化任务 "${name}"`,
                },
              ],
            };
          }
          const source =
            typeof call.arguments.sourceId === "string" &&
            call.arguments.sourceId.trim()
              ? {
                  id: call.arguments.sourceId.trim(),
                  config:
                    call.arguments.sourceConfig &&
                    typeof call.arguments.sourceConfig === "object" &&
                    !Array.isArray(call.arguments.sourceConfig)
                      ? (call.arguments.sourceConfig as Record<string, unknown>)
                      : {},
                }
              : undefined;
          const created = await automations.create({
            name,
            ...(typeof call.arguments.description === "string"
              ? { description: call.arguments.description }
              : {}),
            scope,
            enabled: call.arguments.enabled !== false,
            trigger,
            ...(source ? { source } : {}),
            action,
            ...(call.arguments.policy &&
            typeof call.arguments.policy === "object" &&
            !Array.isArray(call.arguments.policy)
              ? { policy: call.arguments.policy as Partial<AutomationPolicy> }
              : {}),
          });
          return { content: [{ type: "json", data: created }] };
        }

        if (op === "update") {
          const id = String(call.arguments.id ?? "").trim();
          const existing = automations.get(id);
          if (!existing) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: isEn ? `Automation "${id}" not found` : `未找到自动化任务 "${id}"`,
                },
              ],
            };
          }
          const requestedSourceId =
            typeof call.arguments.sourceId === "string"
              ? call.arguments.sourceId.trim()
              : "";
          if (
            requestedSourceId === COMMAND_AUTOMATION_SOURCE_ID ||
            existing.source?.id === COMMAND_AUTOMATION_SOURCE_ID
          ) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'Automations using the "command" source can only be modified by the user (via CLI or UI), not by the model.',
                },
              ],
            };
          }
          const rawSourceConfig = call.arguments.sourceConfig;
          if (
            rawSourceConfig !== undefined &&
            (rawSourceConfig === null ||
              typeof rawSourceConfig !== "object" ||
              Array.isArray(rawSourceConfig))
          ) {
            return {
              isError: true,
              content: [{ type: "text", text: '"sourceConfig" must be an object' }],
            };
          }
          const nextSourceId = requestedSourceId || existing.source?.id;
          if (rawSourceConfig !== undefined && !nextSourceId) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: '"sourceConfig" requires "sourceId" because this automation has no source',
                },
              ],
            };
          }
          const source =
            nextSourceId && (requestedSourceId || rawSourceConfig !== undefined)
              ? {
                  id: nextSourceId,
                  config:
                    (rawSourceConfig as Record<string, unknown> | undefined) ??
                    (existing.source?.id === nextSourceId ? existing.source.config : {}),
                }
              : undefined;
          const trigger = buildTriggerFromArgs(call.arguments);
          let action = buildActionFromArgs(call.arguments);
          if (
            !action &&
            existing.action.kind === "prompt" &&
            parseLaunchField(call.arguments).launch
          ) {
            action = {
              ...existing.action,
              ...parseLaunchField(call.arguments, existing.action.launch),
            };
          }
          const effectiveTrigger = trigger ?? existing.trigger;
          const effectiveAction = action ?? existing.action;
          const actInfo = formatActionSummary(effectiveAction);
          const decision = await sessions.requestInteractiveApproval(sessionId, {
            action: `Update automation "${existing.name}"`,
            detail: {
              operation: "automation.update",
              id: existing.id,
              name:
                typeof call.arguments.name === "string"
                  ? call.arguments.name
                  : existing.name,
              trigger: formatTriggerSummary(effectiveTrigger),
              ...(source
                ? { source: source.id, sourceConfig: JSON.stringify(source.config) }
                : {}),
              action: actInfo.summary,
              permissionMode: actInfo.permissionMode,
              ...actInfo.launch,
            },
          });
          if (decision.kind !== "allow") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: isEn
                    ? `User denied updating automation "${existing.name}"`
                    : `用户拒绝更新自动化任务 "${existing.name}"`,
                },
              ],
            };
          }
          const updated = await automations.update(id, {
            ...(typeof call.arguments.name === "string"
              ? { name: call.arguments.name }
              : {}),
            ...(typeof call.arguments.description === "string"
              ? { description: call.arguments.description }
              : {}),
            ...(typeof call.arguments.enabled === "boolean"
              ? { enabled: call.arguments.enabled }
              : {}),
            ...(trigger ? { trigger } : {}),
            ...(source ? { source } : {}),
            ...(action ? { action } : {}),
            ...(call.arguments.policy &&
            typeof call.arguments.policy === "object" &&
            !Array.isArray(call.arguments.policy)
              ? { policy: call.arguments.policy as Partial<AutomationPolicy> }
              : {}),
          });
          return { content: [{ type: "json", data: updated }] };
        }
      }

      return {
        isError: true,
        content: [
          {
            type: "text",
            text: isEn
              ? `Unsupported action "${op}": expected list | create | update | enable | disable | run`
              : `不支持的操作 "${op}"：期望 list | create | update | enable | disable | run`,
          },
        ],
      };
    },
  };
}

export function registerCoreAutomationTool(kernel: Kernel): void {
  const already = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_AUTOMATION_TOOL_PROVIDER_ID);
  if (!already) {
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      createCoreAutomationToolProvider(kernel),
      "core",
    );
  }
}
