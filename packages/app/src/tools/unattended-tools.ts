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
import type { SessionService } from "../session-service.ts";
import type { UnattendedService } from "../unattended-service.ts";

export const CORE_UNATTENDED_TOOLS_PROVIDER_ID = "mira.core.unattended";

export const UNATTENDED_MODE_TOOL_DEFINITION: ToolDefinition = {
  name: "unattended_mode",
  description:
    "Enable, disable, or query unattended mode (main session only, and only when the user explicitly asks to enter/exit unattended mode; do not call when merely discussing it or skipping confirmation for a single action). action=off returns the report and resume instructions.",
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
    "Unattended ledger: decision records an autonomous decision (requires topic/choice/basis); blocked records a pending blocker (requires point/question/options>=2/recommend/resume, returns B1…); resolved clears a blocker (requires id/choice).",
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
      const unattended = kernel.services.tryGet<UnattendedService>("unattended");
      if (!unattended) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "UnattendedService is not available",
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
                text: "Subagents cannot toggle unattended mode; only the main session may decide.",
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
                text: `Invalid action "${String(action)}": expected on | off | status`,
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
                  text: 'kind="resolved" requires both "id" (e.g. B1) and "choice" (the user\'s final decision).',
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
                  text: res.error ?? `Pending blocker "${id}" not found.`,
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
                    ? `Resolved blocker ${res.entry?.code ?? id}. All unattended blockers are now resolved and the ledger is closed.`
                    : `Resolved blocker ${res.entry?.code ?? id}.`,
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
                text: `Invalid kind "${String(rawKind)}": expected decision | blocked | resolved`,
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
                  text: 'kind="decision" requires topic, choice, and basis (or a non-empty summary / eventKey).',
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
                    text: 'kind="blocked" requires point, question, options (at least 2 items), recommend, and resume.',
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
                  text: 'kind="blocked" requires full structured fields (point, question, options >= 2, recommend, resume) or a non-empty summary.',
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
                    ? "Autonomous decision recorded; continue proceeding."
                    : `Blocker ${entry.code ?? entry.id} recorded. Switch to other work that does not depend on it; if linked to an issue, sync the blocked status per project conventions.`,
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
            text: `Unknown unattended tool: ${call.name}`,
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
