import type { Kernel } from "@mira/kernel";
import type { AutomationRecord } from "@mira/store-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import type { AutomationService } from "../automation-service.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";

export const CORE_REMINDER_TOOL_PROVIDER_ID = "mira.core.reminders";

/**
 * `remind_me` and friends: session-bound shortcuts over automations whose
 * `prompt` action is delivered back into the calling session when due.
 */
export const REMINDER_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "remind_me",
    description:
      "Schedule this session to be woken later with your own instruction, then end your turn. Use it instead of `sleep`/polling when waiting on CI, deploys, reviews or other external results. Give exactly one of `at`, `after` or `cron`. When due, a new turn starts here with `prompt` and the full session context.",
    toolClass: "read-only",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description:
            "What to do when woken, self-contained (e.g. 'Check CI of PR #123; if green, merge it and close issue #45').",
        },
        at: { type: "string", description: "Absolute time: ISO 8601 with offset, or epoch ms." },
        after: { type: "string", description: "Delay from now, e.g. '20m', '2h', '1d'." },
        cron: { type: "string", description: "5-field cron expression for a repeating reminder." },
        timezone: { type: "string", description: "Optional IANA timezone for cron." },
        label: { type: "string", description: "Short label shown in reminder lists." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "reminders_list",
    description: "List this session's pending reminders (id, label, next due time, repeat rule).",
    toolClass: "read-only",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "reminder_cancel",
    description: "Cancel one of this session's reminders by id.",
    toolClass: "read-only",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Reminder id from remind_me / reminders_list." } },
      additionalProperties: false,
    },
  },
];

/** Compact reminder projection shared by tools, `session.reminder.*` commands and the secretary. */
export function toReminderView(auto: AutomationRecord): {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly nextRunAt: number | null;
  readonly cron?: string;
  readonly createdAt: number;
} {
  return {
    id: auto.id,
    label: auto.name,
    prompt: auto.action.kind === "prompt" ? auto.action.prompt : "",
    nextRunAt: auto.state.nextRunAt ?? null,
    ...(auto.trigger.kind === "cron" ? { cron: auto.trigger.expr } : {}),
    createdAt: auto.createdAt,
  };
}

function errorResult(text: string): ToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export function formatLocalReminderTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const tz = `UTC${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return `${datePart} ${timePart} (${tz})`;
}

export function createCoreReminderToolProvider(kernel: Kernel): ToolProvider {
  const isEnglish = () =>
    isEnglishUiLanguage(
      kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );

  return {
    id: CORE_REMINDER_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return REMINDER_TOOL_DEFINITIONS;
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const isEn = isEnglish();
      const automations = kernel.services.tryGet<AutomationService>("automations");
      if (!automations) {
        return errorResult(
          isEn
            ? "Reminders are not available (automation service missing)"
            : "提醒功能不可用（自动化服务未就绪）",
        );
      }
      const sessionId =
        typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId !== "default"
          ? ctx.metadata.sessionId
          : undefined;
      if (!sessionId) {
        return errorResult(
          isEn ? "Reminders require a session" : "设置提醒需要在有效会话中进行",
        );
      }
      const args = call.arguments;
      try {
        if (call.name === "remind_me") {
          const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
          const created = await automations.createReminder({
            sessionId,
            prompt: str("prompt") ?? "",
            ...(str("at") !== undefined ? { at: str("at")! } : {}),
            ...(str("after") !== undefined ? { after: str("after")! } : {}),
            ...(str("cron") !== undefined ? { cron: str("cron")! } : {}),
            ...(str("timezone") !== undefined ? { timezone: str("timezone")! } : {}),
            ...(str("label") !== undefined ? { label: str("label")! } : {}),
          });
          const view = toReminderView(created);
          const dueText = view.nextRunAt ? formatLocalReminderTime(view.nextRunAt) : "?";
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Reminder ${view.id} set for ${dueText}${view.cron ? ` (repeats ${view.cron})` : ""}. End your turn now; this session will be woken with your prompt.`
                  : `已设置提醒 ${view.id}，将于 ${dueText} 触发${view.cron ? `（重复规则：${view.cron}）` : ""}。请立即结束本轮，到时将自动唤醒本会话并执行你的提醒指令。`,
              },
            ],
          };
        }
        if (call.name === "reminders_list") {
          return {
            content: [{ type: "json", data: automations.listReminders(sessionId).map(toReminderView) }],
          };
        }
        if (call.name === "reminder_cancel") {
          const id = typeof args.id === "string" ? args.id.trim() : "";
          const removed = await automations.cancelReminder(sessionId, id);
          return removed
            ? {
                content: [
                  {
                    type: "text",
                    text: isEn ? `Reminder ${id} cancelled.` : `已取消提醒 ${id}。`,
                  },
                ],
              }
            : errorResult(
                isEn
                  ? `No reminder "${id}" in this session`
                  : `当前会话中未找到提醒「${id}」`,
              );
        }
        return errorResult(isEn ? `Unknown tool "${call.name}"` : `未知工具「${call.name}」`);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

export function registerCoreReminderTools(kernel: Kernel): void {
  const already = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_REMINDER_TOOL_PROVIDER_ID);
  if (!already) {
    kernel.contributions.add(TOOL_EXTENSION_POINT, createCoreReminderToolProvider(kernel), "core");
  }
}
