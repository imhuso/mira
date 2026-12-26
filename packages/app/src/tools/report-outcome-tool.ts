import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import type {
  SessionOutcome,
  SessionOutcomeOption,
  SessionOutcomeState,
} from "@mira/ui-api";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { TodoManager } from "./todo-tool.ts";

/** The part of the `asks` service (AskManager) used here; local to keep session-service out of an import cycle. */
interface OutcomeAskService {
  openDecision(
    input: {
      readonly askId?: string;
      readonly sessionId: string;
      readonly title: string;
      readonly description?: string;
      readonly fields: readonly {
        readonly name: string;
        readonly label: string;
        readonly type: "single";
        readonly required: boolean;
        readonly options: readonly { readonly value: string; readonly label: string; readonly description?: string }[];
        readonly defaultValue?: string;
      }[];
    },
    onResolve: (result: {
      readonly cancelled: boolean;
      readonly answers?: Readonly<Record<string, unknown>>;
    }) => void,
  ): { readonly askId: string };
  hasPending?(askId: string): boolean;
}

export const CORE_OUTCOME_TOOL_PROVIDER_ID = "mira.core.outcome";

export const VALID_SESSION_OUTCOME_STATES: readonly SessionOutcomeState[] = [
  "done",
  "needs_user",
  "blocked",
  "background",
  "can_close",
];

export function isValidSessionOutcomeState(
  value: unknown,
): value is SessionOutcomeState {
  return (
    value === "done" ||
    value === "needs_user" ||
    value === "blocked" ||
    value === "background" ||
    value === "can_close"
  );
}

export const SESSION_OUTCOME_PROMPT_RULE = [
  "# Session outcome",
  "- In the main session, call `report_outcome` only when the session's outcome **state actually changes** — e.g. entering `background` the first time you leave subagents/jobs running, or transitioning to a terminal/attention state (`done`, `can_close`, `needs_user`, `blocked`). Do **not** call `report_outcome` again when the state is unchanged (such as staying in `background` with only a progress summary update): repeating it in the same state wastes an extra model round-trip. Write your concise final reply to the user first (or in the same assistant step as calling `report_outcome`); if you called `report_outcome` before writing a user-facing reply, provide one brief reply right after it returns and then stop — never restate or translate a reply you already wrote.",
  "- `done` means the current goal is genuinely closed with no unresolved user decisions remaining (or stopped at a designed external handoff point such as a PR awaiting human merge / gate approval). `can_close` is only for threads with zero remaining `userTodo` that can be archived immediately.",
  "- `needs_user`/`blocked` put the thread in the user's pending queue — use them whenever the user still needs to pick a direction/option or act before work is actually closed (missing credentials/access, an action the user must perform themselves in an external system, irreversible or destructive steps, product/requirements choice). Decide reversible, convention-covered choices yourself and state them in the summary.",
  "- When what remains is a user decision among enumerable options (e.g. choosing approach A vs B, including during issue triage/spec refinement) and you can act on or record the decision yourself, prefer calling `ask` with those options (and your recommendation) and continue with the answer — never hide an unresolved decision inside `done` + `userTodo` or end with a bare `needs_user`.",
  "- If you must stop with `needs_user`/`blocked` because the user's way forward is still a choice, pass `detail` (2–4 clear sentences explaining the exact situation, why it is stuck, and what the choice affects so the user can decide without scrolling back), 2–4 `options` (short labels, optional `description`), and `recommend` (the label you suggest): they are turned into a question card on desktop, Telegram and CLI, and the session resumes with the chosen option.",
  "- `summary` is surfaced directly in compact status banners and desktop notifications: write one short, plain-language takeaway (under ~40 CJK chars or ~25 words) without raw URLs, full file paths, commit hashes, test pass counts, or repeating the session/issue title; include `userTodo` only when concrete user actions remain.",
].join("\n");

export const REPORT_OUTCOME_TOOL_DEFINITION: ToolDefinition = {
  name: "report_outcome",
  description:
    "Report a structured outcome state change for the main session. Only call when the state actually changes (e.g. entering background, or transitioning to done/can_close/needs_user/blocked); do not call again in the same state merely to update the summary.",
  toolClass: "read-only",
  inputSchema: {
    type: "object",
    required: ["state", "summary"],
    properties: {
      state: {
        type: "string",
        enum: ["done", "needs_user", "blocked", "background", "can_close"],
      },
      summary: {
        type: "string",
        description:
          "Concise plain-language takeaway (1 short clause, no raw URLs, full paths, commit SHAs, test pass counts, or repeated title).",
      },
      detail: {
        type: "string",
        description:
          "For needs_user/blocked: clear context (2–4 sentences) explaining what happened, why it needs the user, and what each choice affects — displayed directly above the options.",
      },
      userTodo: {
        type: "array",
        items: { type: "string" },
      },
      options: {
        type: "array",
        description:
          "For needs_user/blocked only: 2–4 choices the user can pick from; they become a question card and the session resumes with the choice.",
        items: {
          type: "object",
          required: ["label"],
          properties: {
            label: { type: "string" },
            value: { type: "string" },
            description: { type: "string" },
          },
        },
      },
      recommend: {
        type: "string",
        description: "Label of the recommended option (preselected).",
      },
    },
  },
};

interface OutcomeSessionServiceLike {
  getSession(sessionId: string): { readonly parentSessionId?: string } | undefined;
  getSessionOutcome(sessionId: string): SessionOutcome | null;
  setSessionOutcome(sessionId: string, outcome: SessionOutcome | null): void;
  continueSession(
    sessionId: string,
    options?: { readonly prompt?: string; readonly force?: boolean },
  ): Promise<unknown>;
}

function parseOutcomeOptions(raw: unknown): SessionOutcomeOption[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionOutcomeOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const rec =
      typeof item === "string"
        ? { label: item }
        : item && typeof item === "object"
          ? (item as Record<string, unknown>)
          : undefined;
    const label = typeof rec?.label === "string" ? rec.label.trim() : "";
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const value = typeof rec?.value === "string" ? rec.value.trim() : "";
    const description =
      typeof rec?.description === "string" ? rec.description.trim() : "";
    out.push({
      label,
      ...(value ? { value } : {}),
      ...(description ? { description } : {}),
    });
  }
  return out;
}

/** Field name of the single-choice field in asks created from outcome options. */
export const OUTCOME_DECISION_FIELD = "choice";

/**
 * Turns a `needs_user`/`blocked` outcome with ≥2 options into a pending ask
 * (single choice, recommendation preselected). Answering resumes the session
 * with the chosen option; cancelling keeps the plain outcome in the queue.
 */
function openOutcomeDecision(
  asks: OutcomeAskService,
  sessions: OutcomeSessionServiceLike,
  sessionId: string,
  outcome: SessionOutcome,
  options: readonly SessionOutcomeOption[],
  isEn: boolean,
  existingAskId?: string,
): string {
  const askOptions = options.map((o) => ({
    value: o.value ?? o.label,
    label: o.label,
    ...(o.description ? { description: o.description } : {}),
  }));
  const recommended = outcome.recommend
    ? askOptions.find(
        (o) => o.label === outcome.recommend || o.value === outcome.recommend,
      )
    : undefined;
  const descriptionParts: string[] = [];
  if (outcome.detail?.trim()) {
    descriptionParts.push(outcome.detail.trim());
  }
  if (outcome.userTodo?.length) {
    descriptionParts.push(outcome.userTodo.join("\n"));
  }
  const description = descriptionParts.join("\n\n");
  const view = asks.openDecision(
    {
      ...(existingAskId ? { askId: existingAskId } : {}),
      sessionId,
      title: outcome.summary,
      ...(description ? { description } : {}),
      fields: [
        {
          name: OUTCOME_DECISION_FIELD,
          label: isEn ? "Choose how to proceed" : "选择下一步",
          type: "single",
          required: true,
          options: askOptions,
          ...(recommended ? { defaultValue: recommended.value } : {}),
        },
      ],
    },
    (result) => {
      const current = sessions.getSession(sessionId)
        ? sessions.getSessionOutcome(sessionId)
        : null;
      const stillThisAsk = current?.askId === view.askId;
      const choice = result.answers?.[OUTCOME_DECISION_FIELD];
      if (result.cancelled || typeof choice !== "string") {
        if (stillThisAsk && current) {
          const { askId: _drop, ...rest } = current;
          sessions.setSessionOutcome(sessionId, rest);
        }
        return;
      }
      if (stillThisAsk) sessions.setSessionOutcome(sessionId, null);
      const picked = askOptions.find((o) => o.value === choice);
      const prompt = picked
        ? isEn
          ? `The user chose: ${picked.label}${picked.value !== picked.label ? ` (${picked.value})` : ""}. Continue accordingly.`
          : `用户选择了：${picked.label}${picked.value !== picked.label ? `（${picked.value}）` : ""}。请据此继续。`
        : isEn
          ? `The user replied: ${choice}. Continue accordingly.`
          : `用户回复：${choice}。请据此继续。`;
      void sessions.continueSession(sessionId, { prompt, force: true }).catch(() => {});
    },
  );
  return view.askId;
}

/**
 * Re-registers a pending `openDecision` ask for a hydrated session whose
 * persisted `needs_user`/`blocked` outcome still carries `askId` and ≥2 options
 * (e.g. after a Core restart where in-memory pending asks were cleared).
 */
export function restoreOutcomeDecision(
  kernel: Kernel,
  sessionId: string,
  outcome: SessionOutcome | undefined,
  sessionsOverride?: OutcomeSessionServiceLike,
): string | undefined {
  if (!outcome) return undefined;
  if (outcome.state !== "needs_user" && outcome.state !== "blocked") return undefined;
  if (!outcome.askId || !outcome.options || outcome.options.length < 2) return undefined;
  const asks = kernel.services.tryGet<OutcomeAskService>("asks");
  const sessions =
    sessionsOverride ?? kernel.services.tryGet<OutcomeSessionServiceLike>("sessions");
  if (!asks || !sessions) return undefined;
  if (asks.hasPending?.(outcome.askId)) return outcome.askId;
  const isEn = isEnglishUiLanguage(
    kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
  );
  return openOutcomeDecision(
    asks,
    sessions,
    sessionId,
    outcome,
    outcome.options,
    isEn,
    outcome.askId,
  );
}

export function createCoreOutcomeToolProvider(kernel: Kernel): ToolProvider {
  const isEnglish = () =>
    isEnglishUiLanguage(
      kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );

  return {
    id: CORE_OUTCOME_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [REPORT_OUTCOME_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const isEn = isEnglish();
      if (call.name !== REPORT_OUTCOME_TOOL_DEFINITION.name) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? `Unknown outcome tool: ${call.name}`
                : `未知的结论回报工具：${call.name}`,
            },
          ],
        };
      }
      const metaSessionId =
        typeof ctx?.metadata?.sessionId === "string"
          ? ctx.metadata.sessionId
          : undefined;
      const directSessionId =
        typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId === "string"
          ? (ctx as { sessionId: string }).sessionId
          : undefined;
      const sessionId = metaSessionId ?? directSessionId;
      if (!sessionId || sessionId === "default") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? "report_outcome requires an active session context"
                : "report_outcome 需要在有效会话上下文中调用",
            },
          ],
        };
      }
      const sessions = kernel.services.tryGet<OutcomeSessionServiceLike>("sessions");
      if (!sessions) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn ? "SessionService is not available" : "会话服务不可用",
            },
          ],
        };
      }
      const session = sessions.getSession(sessionId);
      if (session?.parentSessionId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? "report_outcome is only available in main sessions"
                : "report_outcome 仅可在主会话中调用",
            },
          ],
        };
      }

      const rawState = call.arguments.state;
      if (!isValidSessionOutcomeState(rawState)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? `Invalid outcome state "${String(rawState)}": expected ${VALID_SESSION_OUTCOME_STATES.join(" | ")}`
                : `无效的结论状态「${String(rawState)}」：期望为 ${VALID_SESSION_OUTCOME_STATES.join(" | ")}`,
            },
          ],
        };
      }
      const rawSummary = call.arguments.summary;
      if (typeof rawSummary !== "string" || rawSummary.trim().length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? 'Parameter "summary" must be a non-empty string'
                : "参数「summary」必须为非空字符串",
            },
          ],
        };
      }
      let userTodo: string[] | undefined;
      if (call.arguments.userTodo !== undefined) {
        if (!Array.isArray(call.arguments.userTodo)) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: isEn
                  ? 'Parameter "userTodo" must be an array of strings'
                  : "参数「userTodo」必须为字符串数组",
              },
            ],
          };
        }
        const cleaned = call.arguments.userTodo
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        if (cleaned.length > 0) {
          userTodo = cleaned;
        }
      }

      if (rawState === "done" || rawState === "can_close") {
        const unfinished = (
          (await kernel.services.tryGet<TodoManager>("todos")?.settledTodos(sessionId)) ?? []
        ).filter((it) => it.status === "pending" || it.status === "active");
        if (unfinished.length > 0) {
          const listText = unfinished
            .map((it) => `- ${it.id}: ${it.text}`)
            .join("\n");
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: isEn
                  ? `Cannot report "${rawState}": ${unfinished.length} unfinished todo item(s) remain:\n${listText}\nMark each as "done" or "drop" via the todo tool first, or report "background" / "needs_user" / "blocked" instead.`
                  : `无法上报「${rawState}」：仍有 ${unfinished.length} 项未完成待办：\n${listText}\n请先用 todo 工具逐项标记为 done 或 drop；确实无法完成请改报 background / needs_user / blocked。`,
              },
            ],
          };
        }

        // `deliveryTarget=pr` stops before merging, never before
        // verification. Block premature `done`/`can_close` when actual changes fail rigor readiness:
        // `strict` always blocks regardless of team toggle; `standard` blocks only when team mode
        // is actually enabled (never treating an arbitrary subagent as team mode enabled).
        type OutcomeTeamModeLike = {
          getSessionDeliveryTarget?: (sid: string) => "auto" | "pr" | undefined;
          getStatus?: (sid: string) => { readonly mode?: string };
          getRigorStatus?: (opts?: { readonly sessionId?: string }) => {
            readonly teamEnabled?: boolean;
          };
          checkSessionRigorReadiness?: (sid: string) => Promise<{
            readonly ok: boolean;
            readonly level: string;
            readonly hasChanges: boolean;
            readonly deliveryTarget?: "auto" | "pr";
            readonly missing: readonly {
              readonly kind: string;
              readonly reason: string;
              readonly command: string;
            }[];
            readonly blockedReason?: string;
          }>;
        };
        const teamModeSvc =
          kernel.services.tryGet<OutcomeTeamModeLike>("teamMode") ??
          kernel.services.tryGet<OutcomeTeamModeLike>("team.mode");
        const deliveryTarget = teamModeSvc?.getSessionDeliveryTarget?.(sessionId);
        if (deliveryTarget === "pr" && teamModeSvc?.checkSessionRigorReadiness) {
          const readiness = await teamModeSvc.checkSessionRigorReadiness(sessionId);
          if (readiness.hasChanges && !readiness.ok && readiness.missing.length > 0) {
            const teamFeatureEnabled =
              teamModeSvc.getRigorStatus?.({ sessionId })?.teamEnabled !== false;
            const teamOn = teamModeSvc.getStatus?.(sessionId)?.mode === "on";
            if (readiness.level === "strict" || (teamFeatureEnabled && teamOn)) {
              const detailLines = readiness.missing
                .map((m) => `- ${m.reason} (${m.command})`)
                .join("\n");
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: isEn
                      ? `Cannot report "${rawState}" for deliveryTarget=pr: rigor (${readiness.level}) verification is incomplete — PR delivery does not waive verification or offload it to human reviewers.\n${detailLines}\nRead \`team://rigor\`, dispatch the required verifier(s) (\`qa\` and/or cross-vendor \`reviewer\`) to submit structured \`pass\` verdicts via top-level \`yield.verdict\`, or request user approval via \`team_mode\` (\`lower_rigor\`). If genuinely blocked by environment/policy, report "blocked" or "needs_user" instead.`
                      : `无法上报「${rawState}」（deliveryTarget=pr）：严谨度（${readiness.level}）核验尚未齐全——停在 PR 绝不免除核验，也严禁把核验甩给人工评审：\n${detailLines}\n请先调用 \`read("team://rigor")\` 查看就绪状态，派齐所需核验员（\`qa\` 与跨厂商评审员）并通过 \`yield\` 顶层 \`verdict\` 提交 \`pass\` 结论后再收尾；确需降级请调用 \`team_mode\`（action: "lower_rigor"）请用户批准。如确遇外部不可恢复阻塞，请改报 \`blocked\` 或 \`needs_user\`。`,
                  },
                ],
              };
            }
          }
        }
      }

      const rawDetail =
        typeof call.arguments.detail === "string"
          ? call.arguments.detail.trim()
          : "";
      const detail = rawDetail ? rawDetail.slice(0, 800) : undefined;
      const options = parseOutcomeOptions(call.arguments.options);
      const rawRecommend =
        typeof call.arguments.recommend === "string"
          ? call.arguments.recommend.trim()
          : "";
      if (rawState === "can_close" && userTodo && userTodo.length > 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? 'Cannot report "can_close" while "userTodo" is non-empty. If the user still needs to decide or act, call `ask` or report "needs_user"; if work stopped at an external handoff point, report "done" instead.'
                : "存在待用户处理事项（userTodo）时无法上报「can_close」。若仍需用户决策或操作，请调用 `ask` 或改报「needs_user」；若属于外部交接点，请改报「done」。",
            },
          ],
        };
      }
      if ((rawState === "done" || rawState === "can_close") && options.length > 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: isEn
                ? `Cannot report "${rawState}" with "options": providing choices means a user decision is still pending. Prefer calling \`ask\`, or report "needs_user" / "blocked" with those options.`
                : `携带选项（options）说明仍需用户做选择，无法上报「${rawState}」。请优先调用 \`ask\`，或改报「needs_user」/「blocked」并附带选项。`,
            },
          ],
        };
      }
      const isDecision = rawState === "needs_user" || rawState === "blocked";
      const baseOutcome: SessionOutcome = {
        state: rawState,
        summary: rawSummary.trim(),
        ...(detail ? { detail } : {}),
        ...(userTodo ? { userTodo } : {}),
        ...(isDecision && options.length > 0 ? { options } : {}),
        ...(isDecision && options.length > 0 && rawRecommend
          ? { recommend: rawRecommend }
          : {}),
        source: "reported",
        updatedAt: Date.now(),
      };
      const asks = kernel.services.tryGet<OutcomeAskService>("asks");
      const askId =
        isDecision && options.length >= 2 && asks
          ? openOutcomeDecision(asks, sessions, sessionId, baseOutcome, options, isEn)
          : undefined;
      const outcome: SessionOutcome = askId ? { ...baseOutcome, askId } : baseOutcome;
      sessions.setSessionOutcome(sessionId, outcome);
      return {
        content: [
          {
            type: "text",
            text: askId
              ? isEn
                ? `Outcome recorded (${outcome.state}) and turned into a question; waiting for the user's choice. End the turn now; do not add or repeat a reply.`
                : `已记录结论状态（${outcome.state}），已转为提问，等待用户选择。请立即结束本轮，不要补充或重复回复。`
              : isEn
                ? `Outcome recorded (${outcome.state}). If you have already written your final reply to the user in this turn, end the turn now without repeating it; otherwise write a brief final reply now and stop.`
                : `已记录结论状态（${outcome.state}）。若本轮已向用户输出结论回复，请立即结束本轮，不要重复；若尚未回复，请紧接着给出简洁结论后结束。`,
          },
        ],
      };
    },
  };
}

export function registerCoreOutcomeTool(kernel: Kernel): void {
  const existing = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_OUTCOME_TOOL_PROVIDER_ID);
  if (!existing) {
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      createCoreOutcomeToolProvider(kernel),
      "core",
    );
  }
}
