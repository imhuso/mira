import type { Kernel } from "@mira/kernel";
import type { ModelRef, ThinkingLevel } from "@mira/runtime-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { isEnglishUiLanguage, isValidThinkingLevel, type MiraConfigStore } from "../mira-config.ts";
import type { SessionSummary } from "../session-service.ts";

export const CORE_SELECT_MODEL_TOOL_PROVIDER_ID = "mira.core.select-model";

export const SELECT_MODEL_TOOL_DEFINITION: ToolDefinition = {
  name: "select_model",
  description:
    "Inspect or switch the session model tier (`fast` | `default` | `strong`) in Auto model mode (prefer early in the session; mid-session switches discard cached context).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "switch"] },
      tier: { type: "string", enum: ["fast", "default", "strong"] },
      thinkingLevel: {
        type: "string",
        enum: ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
      },
      reason: { type: "string" },
    },
  },
  annotations: {
    title: "Select Model Tier",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  toolClass: "read-only",
};

interface SessionServiceLike {
  getSession(sessionId: string): SessionSummary | undefined;
  setModel(
    sessionId: string,
    model: ModelRef | null,
    thinkingLevel?: ThinkingLevel,
    options?: { readonly preserveAuto?: boolean },
  ): Promise<void>;
}

interface ModelServiceLike {
  getTiers(cwd?: string): Promise<
    readonly {
      readonly tier: string;
      readonly available: boolean;
      readonly configured?: string;
      readonly thinkingLevel?: ThinkingLevel;
      readonly model?: { readonly id: string; readonly provider?: string; readonly name?: string };
    }[]
  >;
}

export async function executeSelectModelTool(
  args: Readonly<Record<string, unknown>>,
  ctx: ToolContext | undefined,
  kernel: Kernel,
): Promise<ToolResult> {
  const isEn = isEnglishUiLanguage(
    kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );
  const sessionId =
    (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
    (typeof args.sessionId === "string" && args.sessionId) ||
    "";
  const sessions = kernel.services.tryGet<SessionServiceLike>("sessions");
  const models = kernel.services.tryGet<ModelServiceLike>("models");

  if (!sessions || !models) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? "Model or session service is unavailable."
            : "模型或会话服务不可用。",
        },
      ],
      isError: true,
    };
  }

  const summary = sessionId ? sessions.getSession(sessionId) : undefined;
  const tiers = await models.getTiers(summary?.cwd).catch(() => []);
  const requestedTier =
    typeof args.tier === "string" ? args.tier.trim().toLowerCase() : undefined;
  const action =
    typeof args.action === "string"
      ? args.action.trim().toLowerCase()
      : requestedTier
        ? "switch"
        : "status";

  const tierLines = tiers.map((t) => {
    const label =
      t.available && t.model
        ? `${t.model.provider ? `${t.model.provider}/` : ""}${t.model.id}`
        : "(unconfigured)";
    return `- ${t.tier}: ${label}`;
  });

  if (action === "status" || !requestedTier) {
    const curModel = summary?.model
      ? `${summary.model.provider ? `${summary.model.provider}/` : ""}${summary.model.id}`
      : "(none)";
    return {
      content: [
        {
          type: "text",
          text: [
            `Session model: ${curModel} (mode: ${summary?.modelSource ?? "auto"})`,
            "Configured model tiers:",
            ...tierLines,
          ].join("\n"),
        },
      ],
    };
  }

  if (
    requestedTier !== "fast" &&
    requestedTier !== "default" &&
    requestedTier !== "strong"
  ) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Invalid tier "${requestedTier}". Expected "fast", "default", or "strong".`
            : `无效的模型档位 "${requestedTier}"。期望 "fast"、"default" 或 "strong"。`,
        },
      ],
      isError: true,
    };
  }

  if (!summary || !sessionId) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? "Active session context not found."
            : "未找到当前活动会话上下文。",
        },
      ],
      isError: true,
    };
  }

  if (summary.modelSource === "explicit") {
    const pinned = summary.model
      ? `${summary.model.provider ? `${summary.model.provider}/` : ""}${summary.model.id}`
      : "explicit model";
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Model is manually pinned by the user (${pinned}); keeping user selection unchanged.`
            : `模型已由用户手动锁定（${pinned}）；保持用户选择不变。`,
        },
      ],
    };
  }

  const targetTier = tiers.find((t) => t.tier === requestedTier);
  if (!targetTier?.available || !targetTier.model) {
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Tier "${requestedTier}" is not configured or unavailable.\nConfigured tiers:\n${tierLines.join("\n")}`
            : `档位 "${requestedTier}" 未配置或不可用。\n已配置的档位：\n${tierLines.join("\n")}`,
        },
      ],
    };
  }

  const nextRef: ModelRef = {
    id: targetTier.model.id,
    ...(targetTier.model.provider ? { provider: targetTier.model.provider } : {}),
  };
  const thinkingArg =
    typeof args.thinkingLevel === "string"
      ? args.thinkingLevel.trim().toLowerCase()
      : undefined;
  const validThinking = isValidThinkingLevel(thinkingArg)
    ? thinkingArg
    : targetTier.thinkingLevel;

  try {
    await sessions.setModel(sessionId, nextRef, validThinking, {
      preserveAuto: true,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text",
          text: isEn
            ? `Could not switch model tier: ${detail}`
            : `无法切换模型档位：${detail}`,
        },
      ],
      isError: true,
    };
  }

  const refStr = `${nextRef.provider ? `${nextRef.provider}/` : ""}${nextRef.id}`;
  const reasonNote =
    typeof args.reason === "string" && args.reason.trim()
      ? ` (${args.reason.trim()})`
      : "";
  return {
    content: [
      {
        type: "text",
        text: isEn
          ? `Switched active session model to tier "${requestedTier}" -> ${refStr}${validThinking ? ` [thinking: ${validThinking}]` : ""}${reasonNote}.`
          : `已将当前会话模型切换至档位 "${requestedTier}" -> ${refStr}${validThinking ? ` [thinking: ${validThinking}]` : ""}${reasonNote}。`,
      },
    ],
  };
}

export function createCoreSelectModelToolProvider(kernel: Kernel): ToolProvider {
  return {
    id: CORE_SELECT_MODEL_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [SELECT_MODEL_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== "select_model") {
        const isEn = isEnglishUiLanguage(
          kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
        );
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Unknown select_model tool: "${call.name}"`
                : `未知的 select_model 工具："${call.name}"`,
            },
          ],
          isError: true,
        };
      }
      return executeSelectModelTool(call.arguments, ctx, kernel);
    },
  };
}

export function registerCoreSelectModelTool(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (existing.some((p) => p.id === CORE_SELECT_MODEL_TOOL_PROVIDER_ID)) {
    return;
  }
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreSelectModelToolProvider(kernel),
    "core",
  );
}
