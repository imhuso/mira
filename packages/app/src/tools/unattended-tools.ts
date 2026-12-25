import type { Kernel } from "@mira/kernel";
import type { UnattendedOptionItem } from "@mira/store-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { SessionService } from "../session-service.ts";
import type { UnattendedService } from "../unattended-service.ts";

export const CORE_UNATTENDED_TOOLS_PROVIDER_ID = "mira.core.unattended";

export const UNATTENDED_MODE_TOOL_DEFINITION: ToolDefinition = {
  name: "unattended_mode",
  description:
    "开启、关闭或查询无人值守模式（仅主会话，且仅当用户明确要求进入/退出无人值守时调用；仅讨论或单件事免确认时禁调）。action=off 返回报告与恢复指令。",
  toolClass: "read-only",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["on", "off", "status"] },
      scope: {
        type: "string",
        enum: ["all", "session"],
        description: '"all" (default) or "session".',
      },
      note: { type: "string", description: "Delegated goal note." },
    },
  },
};

export const UNATTENDED_LOG_TOOL_DEFINITION: ToolDefinition = {
  name: "unattended_log",
  description:
    "无人值守台账：decision 登记自主决策（必填 topic/choice/basis）；blocked 登记待决阻塞（必填 point/question/options>=2/recommend/resume，返回 B1…）；resolved 核销阻塞（必填 id/choice）。",
  toolClass: "read-only",
  inputSchema: {
    type: "object",
    required: ["kind"],
    properties: {
      kind: { type: "string", enum: ["decision", "blocked", "blocker", "resolved"] },
      topic: { type: "string" },
      choice: { type: "string" },
      basis: { type: "string" },
      point: { type: "string" },
      question: { type: "string" },
      options: {
        type: "array",
        items: {
          type: "object",
          required: ["label"],
          properties: {
            label: { type: "string" },
            consequence: { type: "string" },
          },
        },
      },
      recommend: { type: "string" },
      resume: { type: "string" },
      scene: { type: "string" },
      issue: { type: "string", description: "e.g. owner/repo#123" },
      id: { type: "string", description: "Blocker code (B1) or entry ID." },
      eventKey: {
        type: "string",
        description: "Optional stable event key (e.g. ask:<id> / approval:<id>) to enrich an existing decision.",
      },
      reversible: {
        type: "boolean",
        description: "Optional reversibility hint (may only tighten to false, never loosen).",
      },
      irreversibleReason: {
        type: "string",
        description: "Reason why the decision cannot be reversed when reversible=false.",
      },
      note: { type: "string" },
      summary: { type: "string" },
      detail: { type: "string" },
    },
  },
};

function resolveSessionId(
  ctx?: ToolContext,
  args?: Readonly<Record<string, unknown>>,
): string {
  const fromMeta =
    typeof ctx?.metadata?.sessionId === "string"
      ? ctx.metadata.sessionId
      : undefined;
  const fromCtx =
    typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId === "string"
      ? (ctx as { sessionId: string }).sessionId
      : undefined;
  const fromArgs =
    typeof args?.sessionId === "string" ? args.sessionId : undefined;
  return fromMeta ?? fromCtx ?? fromArgs ?? "default";
}

function parseOptionsArray(raw: unknown): UnattendedOptionItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: UnattendedOptionItem[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push({ label: item.trim() });
      continue;
    }
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      if (!label) continue;
      const consequence =
        typeof rec.consequence === "string" && rec.consequence.trim()
          ? rec.consequence.trim()
          : undefined;
      out.push({ label, ...(consequence ? { consequence } : {}) });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function createCoreUnattendedToolProvider(kernel: Kernel): ToolProvider {
  return {
    id: CORE_UNATTENDED_TOOLS_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [UNATTENDED_MODE_TOOL_DEFINITION, UNATTENDED_LOG_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const isEn = isEnglishUiLanguage(
        kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
      );
      const unattended = kernel.services.tryGet<UnattendedService>("unattended");
      if (!unattended) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? "UnattendedService is not available"
                : "无人值守服务（UnattendedService）不可用",
            },
          ],
        };
      }
      const sessionId = resolveSessionId(ctx, call.arguments);
      const sessions = kernel.services.tryGet<SessionService>("sessions");
      const session =
        sessionId !== "default" ? sessions?.getSession(sessionId) : undefined;

      if (call.name === UNATTENDED_MODE_TOOL_DEFINITION.name) {
        if (session?.parentSessionId) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "子代理不能切换无人值守模式，须由主会话决定。",
              },
            ],
          };
        }
        const action = call.arguments.action;
        if (action === "status") {
          const st = await unattended.status(
            sessionId !== "default" ? sessionId : undefined,
          );
          return {
            content: [{ type: "json", data: st }],
          };
        }
        if (action !== "on" && action !== "off") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: isEn
                  ? `Invalid action "${String(action)}": expected on | off | status`
                  : `无效的操作 "${String(action)}"：期望 on | off | status`,
              },
            ],
          };
        }
        const scopeArg = call.arguments.scope;
        const scope =
          scopeArg === "session" && sessionId !== "default" ? sessionId : "all";
        const note =
          typeof call.arguments.note === "string" ? call.arguments.note : undefined;
        const result = await unattended.set({
          scope,
          on: action === "on",
          note,
          cwd: session?.cwd,
        });
        return {
          content: [{ type: "json", data: result }],
        };
      }

      if (call.name === UNATTENDED_LOG_TOOL_DEFINITION.name) {
        const rawKind = call.arguments.kind;
        if (rawKind === "resolved") {
          const id =
            typeof call.arguments.id === "string" ? call.arguments.id.trim() : "";
          const choice =
            typeof call.arguments.choice === "string"
              ? call.arguments.choice.trim()
              : "";
          if (!id || !choice) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'kind="resolved" 需要同时提供 id（如 B1）与 choice（用户最终选择）。',
                },
              ],
            };
          }
          const note =
            typeof call.arguments.note === "string"
              ? call.arguments.note
              : undefined;
          const res = await unattended.resolveBlocker(id, {
            choice,
            note,
            sessionId: sessionId !== "default" ? sessionId : undefined,
            repoRoot: session?.cwd,
            caller: "agent",
          });
          if (!res.resolved) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: res.error ?? `未找到未决阻塞 "${id}"。`,
                },
              ],
            };
          }
          return {
            content: [
              {
                type: "json",
                data: {
                  ok: true,
                  ...res,
                  message: res.clearedRepo
                    ? `已解除阻塞 ${res.entry?.code ?? id}。本次无人值守阻塞已全部解除，台账已了结。`
                    : `已解除阻塞 ${res.entry?.code ?? id}。`,
                },
              },
            ],
          };
        }

        if (
          rawKind !== "decision" &&
          rawKind !== "blocked" &&
          rawKind !== "blocker"
        ) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: isEn
                  ? `Invalid kind "${String(rawKind)}": expected decision | blocked | resolved`
                  : `无效的类型 "${String(rawKind)}"：期望 decision | blocked | resolved`,
              },
            ],
          };
        }

        const normalizedKind = rawKind === "decision" ? "decision" : "blocker";
        const summary =
          typeof call.arguments.summary === "string"
            ? call.arguments.summary.trim()
            : undefined;
        const detail =
          typeof call.arguments.detail === "string"
            ? call.arguments.detail
            : undefined;
        const topic =
          typeof call.arguments.topic === "string"
            ? call.arguments.topic.trim()
            : undefined;
        const choice =
          typeof call.arguments.choice === "string"
            ? call.arguments.choice.trim()
            : undefined;
        const basis =
          typeof call.arguments.basis === "string"
            ? call.arguments.basis.trim()
            : undefined;
        const point =
          typeof call.arguments.point === "string"
            ? call.arguments.point.trim()
            : undefined;
        const question =
          typeof call.arguments.question === "string"
            ? call.arguments.question.trim()
            : undefined;
        const options = parseOptionsArray(call.arguments.options);
        const recommend =
          typeof call.arguments.recommend === "string"
            ? call.arguments.recommend.trim()
            : undefined;
        const resume =
          typeof call.arguments.resume === "string"
            ? call.arguments.resume.trim()
            : undefined;
        const scene =
          typeof call.arguments.scene === "string"
            ? call.arguments.scene.trim()
            : undefined;
        const issue =
          typeof call.arguments.issue === "string"
            ? call.arguments.issue.trim()
            : undefined;
        const eventKey =
          typeof call.arguments.eventKey === "string"
            ? call.arguments.eventKey.trim()
            : undefined;
        const reversible =
          typeof call.arguments.reversible === "boolean"
            ? call.arguments.reversible
            : undefined;
        const irreversibleReason =
          typeof call.arguments.irreversibleReason === "string"
            ? call.arguments.irreversibleReason.trim()
            : undefined;

        if (normalizedKind === "decision") {
          const hasStructured = Boolean(topic && choice && basis);
          if (!hasStructured && !summary && !eventKey) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'kind="decision" 需要提供 topic、choice、basis（或非空 summary / eventKey）。',
                },
              ],
            };
          }
        } else {
          const usedStructuredFields = Boolean(
            point || question || options || recommend || resume,
          );
          if (usedStructuredFields && !summary) {
            if (
              !point ||
              !question ||
              !options ||
              options.length < 2 ||
              !recommend ||
              !resume
            ) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: 'kind="blocked" 需要同时提供 point、question、options（至少 2 项）、recommend 与 resume。',
                  },
                ],
              };
            }
          } else if (!summary) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'kind="blocked" 需要提供完整结构化字段（point、question、options≥2、recommend、resume）或非空 summary。',
                },
              ],
            };
          }
        }

        let entry;
        try {
          entry = await unattended.logEntry({
            sessionId,
            kind: normalizedKind,
            summary,
            detail,
            topic,
            choice,
            basis,
            point,
            question,
            options,
            recommend,
            resume,
            scene,
            issue,
            ...(eventKey ? { eventKey } : {}),
            ...(reversible !== undefined ? { reversible } : {}),
            ...(irreversibleReason ? { irreversibleReason } : {}),
            source: session?.parentSessionId ? "subagent" : "lead",
          });
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "json",
              data: {
                ok: true,
                entry,
                message:
                  normalizedKind === "decision"
                    ? "已登记自行决策，请继续推进。"
                    : `已登记阻塞 ${entry.code ?? entry.id}。请转做其他不依赖它的工作；关联 Issue 时按项目约定同步阻塞状态。`,
              },
            },
          ],
        };
      }

      return {
        isError: true,
        content: [
          {
            type: "text",
            text: isEn
              ? `Unknown unattended tool: ${call.name}`
              : `未知的无人值守工具：${call.name}`,
          },
        ],
      };
    },
  };
}

export function registerCoreUnattendedTools(kernel: Kernel): void {
  const existing = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_UNATTENDED_TOOLS_PROVIDER_ID);
  if (!existing) {
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      createCoreUnattendedToolProvider(kernel),
      "core",
    );
  }
}
