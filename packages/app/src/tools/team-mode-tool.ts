import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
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
  return {
    id: CORE_TEAM_MODE_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [TEAM_MODE_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const teamMode = kernel.services.tryGet<TeamModeService>("teamMode");
      if (!teamMode) {
        return {
          content: [
            {
              type: "text",
              text: "TeamModeService is not available.",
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

      const errorResult = (text: string): ToolResult => ({
        content: [{ type: "text", text }],
        isError: true,
      });
      const rawTo =
        typeof call.arguments.to === "string" ? call.arguments.to.trim().toLowerCase() : "";

      if (rawAction === "raise_rigor") {
        const to = rawTo || "strict";
        if (to !== "standard" && to !== "strict") {
          return errorResult(
            `Invalid "to" for raise_rigor: "${to}". Expected standard or strict.`,
          );
        }
        const level = teamMode.raiseRigor(sessionId, to);
        return {
          content: [
            {
              type: "text",
              text: `Session rigor floor is now **${level}** (raise only; never lowered by this action). Read \`team://rigor\` for merge readiness.`,
            },
          ],
        };
      }

      if (rawAction === "lower_rigor") {
        if (rawTo !== "self" && rawTo !== "standard") {
          return errorResult(
            `lower_rigor requires "to": self or standard (got "${rawTo}").`,
          );
        }
        const reason =
          typeof call.arguments.reason === "string" ? call.arguments.reason.trim() : "";
        if (!reason) {
          return errorResult('lower_rigor requires a non-empty "reason".');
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
            );
          }
          return {
            content: [
              {
                type: "text",
                text: `The user approved lowering rigor to **${res.override.to}** for HEAD ${res.override.headSha.slice(0, 8)} (expires when the commit changes).`,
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
                text: `Invalid action "${rawAction}". Expected one of: on, off, status, raise_rigor, lower_rigor.`,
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
        `Team mode: **${state.mode}** · Rigor: **${rigorLevel}** · Lead guard: **${state.guardEnabled ? "on" : "off"}** · Locked: **${state.userLocked ? "yes" : "no"}** · Source: **${state.source}**`,
      ];
      if (state.escalationReason) {
        lines.push(`Escalation: ${state.escalationReason}`);
      }
      if (state.configErrors.length > 0) {
        lines.push(
          `Config warnings:\n${state.configErrors.map((e) => `- ${e}`).join("\n")}`,
        );
      }
      if (state.userLocked) {
        // Surface the user-owned switches clearly so the lead never
        // retries turning team mode off or runs CLI unlock commands via bash.
        lines.push(
          `Locked by the user (user-only switch — do NOT execute via bash yourself): ask the user to toggle team mode in the UI, or have the user run \`mira session team off --session ${state.sessionId}\` (exit team mode) or \`mira team guard off --session ${state.sessionId}\` (keep team mode, disable only the lead guard) in their terminal.`,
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
