import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { AppError } from "../errors.ts";
import type { PlanModeService } from "../plan-mode-service.ts";

export const CORE_PLAN_MODE_TOOLS_PROVIDER_ID = "mira.core.plan-mode";

export const ENTER_PLAN_MODE_TOOL_DEFINITION: ToolDefinition = {
  name: "enter_plan_mode",
  description:
    "Suggest entering read-only Plan Mode for a complex or high-risk task. Presents a one-click confirmation bar to the user; the model cannot enter Plan Mode without user confirmation (except in unattended mode).",
  toolClass: "read-only",
  annotations: { readOnlyHint: true },
  display: {
    title: { zh: "建议进入计划模式", en: "Suggest Plan Mode" },
    verb: { zh: "已建议进入计划模式", en: "Suggested plan mode" },
    runningVerb: { zh: "正在建议进入计划模式", en: "Suggesting plan mode" },
    summaryArgs: ["reason"],
  },
  inputSchema: {
    type: "object",
    required: ["reason"],
    properties: {
      reason: {
        type: "string",
        description: "Short explanation of why planning before editing is beneficial.",
      },
    },
  },
};

export const PLAN_WRITE_TOOL_DEFINITION: ToolDefinition = {
  name: "plan_write",
  description:
    "Write or update the session's sole plan file (`plan.md`). Must include the 6 required sections: 目标 (Goal), 现状证据 (Current Evidence with file:line), 改动清单 (Changes), 风险 (Risks), 验证步骤 (Verification Steps), 待决问题 (Open Questions).",
  toolClass: "read-only",
  display: {
    title: { zh: "写入计划", en: "Write Plan" },
    verb: { zh: "已更新计划方案", en: "Updated plan" },
    runningVerb: { zh: "正在写入计划方案", en: "Writing plan" },
    summaryArgs: ["summary"],
  },
  inputSchema: {
    type: "object",
    required: ["content"],
    properties: {
      content: {
        type: "string",
        description: "Full Markdown contents of plan.md.",
      },
      summary: {
        type: "string",
        description: "Optional brief note describing this plan revision.",
      },
    },
  },
};

export const EXIT_PLAN_MODE_TOOL_DEFINITION: ToolDefinition = {
  name: "exit_plan_mode",
  description:
    "Submit the completed `plan.md` for user approval and transition out of planning. Validates that `plan.md` is non-empty and contains all 6 required sections.",
  toolClass: "read-only",
  display: {
    title: { zh: "提交计划审批", en: "Submit Plan" },
    verb: { zh: "已提交计划等待审批", en: "Submitted plan for approval" },
    runningVerb: { zh: "正在提交计划审批", en: "Submitting plan for approval" },
    summaryArgs: ["summary"],
  },
  inputSchema: {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description: "Optional concise summary of the submitted plan.",
      },
    },
  },
};

function resolveSessionId(ctx?: ToolContext): string | undefined {
  const metaSessionId =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;
  const directSessionId =
    typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId === "string"
      ? (ctx as { sessionId: string }).sessionId
      : undefined;
  const sid = (metaSessionId ?? directSessionId)?.trim();
  return sid && sid !== "default" ? sid : undefined;
}

export function createCorePlanModeToolProvider(kernel: Kernel): ToolProvider {
  return {
    id: CORE_PLAN_MODE_TOOLS_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [
        ENTER_PLAN_MODE_TOOL_DEFINITION,
        PLAN_WRITE_TOOL_DEFINITION,
        EXIT_PLAN_MODE_TOOL_DEFINITION,
      ];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const planMode = kernel.services.tryGet<PlanModeService>("planMode");
      if (!planMode) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "PlanModeService is not available.",
            },
          ],
        };
      }

      const sessionId = resolveSessionId(ctx);
      if (!sessionId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `${call.name} requires an active session context.`,
            },
          ],
        };
      }

      const args =
        call.arguments && typeof call.arguments === "object"
          ? (call.arguments as Record<string, unknown>)
          : {};

      try {
        if (call.name === "enter_plan_mode") {
          const reason = typeof args.reason === "string" ? args.reason.trim() : "";
          if (!reason) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "enter_plan_mode requires a non-empty `reason`.",
                },
              ],
            };
          }
          const result = await planMode.suggestEnter(sessionId, reason);
          if (result.autoAccepted) {
            return {
              isError: false,
              content: [
                {
                  type: "text",
                  text: "Plan mode suggestion was automatically accepted under unattended mode. You are now in planning mode (read-only). Write your plan via `plan_write` and submit with `exit_plan_mode`.",
                },
              ],
            };
          }
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `Presented a Plan Mode confirmation bar to the user (reason: ${reason}). Wait for the user to confirm before entering Plan Mode.`,
              },
            ],
          };
        }

        if (call.name === "plan_write") {
          const content = typeof args.content === "string" ? args.content : "";
          if (!content.trim()) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "plan_write requires non-empty `content`.",
                },
              ],
            };
          }
          const summary =
            typeof args.summary === "string" ? args.summary.trim() : undefined;
          const res = await planMode.writePlan(sessionId, content, summary);
          const warnParts: string[] = [];
          if (!res.validation.valid) {
            if (res.validation.missingSections.length > 0) {
              warnParts.push(
                `Missing sections: ${res.validation.missingSections.join(", ")}`,
              );
            }
            if (res.validation.emptySections.length > 0) {
              warnParts.push(
                `Empty sections: ${res.validation.emptySections.join(", ")}`,
              );
            }
          }
          const suffix =
            warnParts.length > 0
              ? ` Note before submitting: ${warnParts.join("; ")}.`
              : " All 6 required sections are present.";
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `Saved plan revision v${res.version} to ${res.planPath}.${suffix}`,
              },
            ],
          };
        }

        if (call.name === "exit_plan_mode") {
          const summary =
            typeof args.summary === "string" ? args.summary.trim() : undefined;
          const res = await planMode.submitPlan(sessionId, summary);
          if (res.autoApproved) {
            return {
              isError: false,
              content: [
                {
                  type: "text",
                  text: `Plan submitted (${res.todoCount} todo items generated) and auto-approved under unattended mode (permission: ${res.permissionMode}). Execution turn has been queued with write tools restored.`,
                },
              ],
            };
          }
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: `Plan submitted for user approval (${res.todoCount} todo items generated from change list). Stop here and wait for the user to approve, request revisions, or reject.`,
              },
            ],
          };
        }

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown plan mode tool: ${call.name}`,
            },
          ],
        };
      } catch (err: unknown) {
        const msg =
          err instanceof AppError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: msg }],
        };
      }
    },
  };
}

export function registerCorePlanModeTools(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (existing.some((p) => p.id === CORE_PLAN_MODE_TOOLS_PROVIDER_ID)) {
    return;
  }
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCorePlanModeToolProvider(kernel),
    "core",
  );
}
