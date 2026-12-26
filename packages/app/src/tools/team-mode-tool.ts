import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { TeamModeService } from "../team-mode-service.ts";

export const CORE_TEAM_MODE_TOOL_PROVIDER_ID = "core.team-mode";

export const TEAM_MODE_TOOL_DEFINITION: ToolDefinition = {
  name: "team_mode",
  description:
    "Toggle or inspect team coordination mode and merge rigor for the current lead session (`on`, `off`, `status`, `raise_rigor`, `lower_rigor`). Read `team://rigor` for merge readiness. Only available in lead sessions.",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["on", "off", "status", "raise_rigor", "lower_rigor"],
        description:
          "`on` enables team mode, `off` disables it, `status` reports mode/rigor/guard, `raise_rigor` raises this session's rigor floor (upward only), `lower_rigor` asks the user to approve a lower rigor for the current HEAD (requires `to` and `reason`; only the user can approve).",
      },
      to: {
        type: "string",
        enum: ["self", "standard", "strict"],
        description:
          "Target rigor level. `raise_rigor`: `standard` or `strict` (default `strict`). `lower_rigor`: `self` or `standard` (required).",
      },
      reason: {
        type: "string",
        description: "Required for `lower_rigor`: why the lower level is safe for this commit.",
      },
    },
  },
  annotations: {
    title: "Team Mode",
    readOnlyHint: false,
  },
  toolClass: "read-only",
};

export function createCoreTeamModeToolProvider(kernel: Kernel): ToolProvider {
  const isEnglish = () =>
    isEnglishUiLanguage(
      kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );

  return {
    id: CORE_TEAM_MODE_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [TEAM_MODE_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const isEn = isEnglish();
      const teamMode = kernel.services.tryGet<TeamModeService>("teamMode");
      if (!teamMode) {
        return {
          content: [
            {
              type: "text",
              text: isEn ? "TeamModeService is not available." : "团队模式服务不可用。",
            },
          ],
          isError: true,
        };
      }
      const sessionId =
        typeof ctx?.metadata?.sessionId === "string"
          ? ctx.metadata.sessionId
          : "default";
      const rawAction =
        typeof call.arguments.action === "string"
          ? call.arguments.action.trim().toLowerCase()
          : "status";

      const errorResult = (en: string, zh: string): ToolResult => ({
        content: [{ type: "text", text: isEn ? en : zh }],
        isError: true,
      });
      const rawTo =
        typeof call.arguments.to === "string" ? call.arguments.to.trim().toLowerCase() : "";

      if (rawAction === "raise_rigor") {
        const to = rawTo || "strict";
        if (to !== "standard" && to !== "strict") {
          return errorResult(
            `Invalid "to" for raise_rigor: "${to}". Expected standard or strict.`,
            `raise_rigor 的 to「${to}」无效，仅支持 standard、strict。`,
          );
        }
        const level = teamMode.raiseRigor(sessionId, to);
        return {
          content: [
            {
              type: "text",
              text: isEn
                ? `Session rigor floor is now **${level}** (raise only; never lowered by this action). Read \`team://rigor\` for merge readiness.`
                : `会话严谨度下限现为 **${level}**（只升不降）。合并就绪状态请读取 \`team://rigor\`。`,
            },
          ],
        };
      }

      if (rawAction === "lower_rigor") {
        if (rawTo !== "self" && rawTo !== "standard") {
          return errorResult(
            `lower_rigor requires "to": self or standard (got "${rawTo}").`,
            `lower_rigor 需要 to 为 self 或 standard（当前为「${rawTo}」）。`,
          );
        }
        const reason =
          typeof call.arguments.reason === "string" ? call.arguments.reason.trim() : "";
        if (!reason) {
          return errorResult(
            'lower_rigor requires a non-empty "reason".',
            "lower_rigor 需要填写非空的 reason。",
          );
        }
        try {
          const res = await teamMode.requestRigorLower({
            sessionId,
            to: rawTo,
            reason,
            ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
          });
          if (!res.approved) {
            return errorResult(
              `The user did not approve lowering rigor for ${res.headSha.slice(0, 8)}; the rigor level is unchanged. Do not retry without new information from the user.`,
              `用户未批准将 ${res.headSha.slice(0, 8)} 的严谨度下调，严谨度保持不变；没有用户的新意见前不要重复发起。`,
            );
          }
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `The user approved lowering rigor to **${res.override.to}** for HEAD ${res.override.headSha.slice(0, 8)} (expires when the commit changes).`
                  : `用户已批准将 HEAD ${res.override.headSha.slice(0, 8)} 的严谨度下调为 **${res.override.to}**（提交变更后自动失效）。`,
              },
            ],
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text: message }], isError: true };
        }
      }

      let state;
      try {
        if (rawAction === "on" || rawAction === "off") {
          state = await teamMode.setMode({
            sessionId,
            mode: rawAction,
            manual: true,
            actor: "lead",
            source: "lead",
            ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
          });
        } else if (rawAction === "status") {
          state = teamMode.getStatus(sessionId, ctx?.cwd);
        } else {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Invalid action "${rawAction}". Expected one of: on, off, status, raise_rigor, lower_rigor.`
                  : `无效的操作「${rawAction}」，仅支持：on、off、status、raise_rigor、lower_rigor。`,
              },
            ],
            isError: true,
          };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: message }],
          isError: true,
        };
      }

      const rigor = teamMode.getRigorStatus({
        sessionId,
        ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
      });
      const rigorLevel = rigor.raised ?? rigor.default;
      const lines = [
        isEn
          ? `Team mode: **${state.mode}** · Rigor: **${rigorLevel}** · Lead guard: **${state.guardEnabled ? "on" : "off"}** · Locked: **${state.userLocked ? "yes" : "no"}** · Source: **${state.source}**`
          : `团队模式：**${state.mode}** · 严谨度：**${rigorLevel}** · 主控护栏：**${state.guardEnabled ? "开启" : "关闭"}** · 锁定：**${state.userLocked ? "是" : "否"}** · 来源：**${state.source}**`,
      ];
      if (state.escalationReason) {
        lines.push(
          isEn
            ? `Escalation: ${state.escalationReason}`
            : `升级原因：${state.escalationReason}`,
        );
      }
      if (state.configErrors.length > 0) {
        lines.push(
          isEn
            ? `Config warnings:\n${state.configErrors.map((e) => `- ${e}`).join("\n")}`
            : `配置警告：\n${state.configErrors.map((e) => `- ${e}`).join("\n")}`,
        );
      }
      if (state.userLocked) {
        // Surface the user-owned switches clearly so the lead never
        // retries turning team mode off or runs CLI unlock commands via bash.
        lines.push(
          isEn
            ? `Locked by the user (user-only switch — do NOT execute via bash yourself): ask the user to toggle team mode in the UI, or have the user run \`mira session team off --session ${state.sessionId}\` (exit team mode) or \`mira team guard off --session ${state.sessionId}\` (keep team mode, disable only the lead guard) in their terminal.`
            : `已由用户锁定（用户专属开关，代理切勿自行通过 bash 执行）：请提示用户在界面切换团队模式，或由用户在终端运行 \`mira session team off --session ${state.sessionId}\`（退出团队模式）或 \`mira team guard off --session ${state.sessionId}\`（保留团队模式、仅关闭主控护栏）。`,
        );
      }
      if (state.mode === "on" && typeof teamMode.ensureSessionLeadContext === "function") {
        const leadCtx = await teamMode.ensureSessionLeadContext(sessionId, {
          ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
        });
        if (leadCtx.sizing.hintLine) {
          lines.push(leadCtx.sizing.hintLine);
        }
        if (leadCtx.teamState) {
          lines.push(leadCtx.teamState);
        }
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  };
}

export function registerCoreTeamModeTool(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (existing.some((p) => p.id === CORE_TEAM_MODE_TOOL_PROVIDER_ID)) {
    return;
  }
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreTeamModeToolProvider(kernel),
    "core",
  );
}
