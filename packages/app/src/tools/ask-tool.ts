import * as crypto from "node:crypto";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import type { AgentService } from "../agent-service.ts";
import type { MiraConfigStore } from "../mira-config.ts";
import { readTeamParityConfig } from "../parity-config.ts";
import {
  SESSION_ASK_REQUEST_TOPIC,
  SESSION_ASK_RESOLVED_TOPIC,
} from "../session-activity.ts";
import type { SessionInboxService } from "../session-inbox.ts";
import type { SessionService } from "../session-service.ts";
import type { DecisionActorHint } from "../unattended-attribution.ts";
import type { UnattendedService } from "../unattended-service.ts";

export { SESSION_ASK_REQUEST_TOPIC, SESSION_ASK_RESOLVED_TOPIC };
export const CORE_ASK_TOOL_PROVIDER_ID = "mira.core.ask";
export const ASK_MIN_TIMEOUT_SECONDS = 10;
export const ASK_MAX_TIMEOUT_SECONDS = 3600;

export type AskFieldType = "single" | "multi" | "text" | "number" | "cards";
export type AskRiskLevel = "low" | "medium" | "high";

export interface AskFieldOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface AskFieldSpec {
  readonly name: string;
  readonly label: string;
  readonly type: AskFieldType;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly defaultValue?: unknown;
  readonly options?: readonly AskFieldOption[];
  readonly allowCustom?: boolean;
  readonly min?: number;
  readonly max?: number;
}

export interface PendingAskView {
  readonly askId: string;
  readonly sessionId: string;
  readonly title?: string;
  readonly description?: string;
  readonly html?: string;
  readonly fields: readonly AskFieldSpec[];
  readonly riskLevel?: AskRiskLevel;
  readonly userOnly?: boolean;
  /** Answers are delivered only to the waiting tool: nothing lands in session events/transcripts. */
  readonly secretAnswers?: boolean;
  /** Set when the decision is signing in to an MCP server, so clients can run `mcp.login` in place. */
  readonly mcpSignIn?: { readonly server: string; readonly cwd?: string };
  readonly createdAt: number;
  readonly timeoutSeconds?: number;
  readonly expiresAt?: number;
  readonly sourceAgentId?: string;
  readonly sourceAgentName?: string;
  readonly sourceAgentRole?: string;
}

interface PendingAskEntry {
  readonly view: PendingAskView;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly resolve: (result: {
    readonly cancelled: boolean;
    readonly intercepted?: boolean;
    readonly superseded?: boolean;
    readonly timedOut?: boolean;
    readonly answers?: Readonly<Record<string, unknown>>;
  }) => void;
}

function buildUnattendedAskInterceptResult(): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            intercepted: true,
            unattended: true,
            message:
              'Unattended mode is active: the user is away, so `ask` is unavailable. Follow unattended mode rules: (1) If there is a recommended option, industry consensus, or project precedent, and the change is reversible without touching production writes or others\' in-flight work, choose the safest option, record it via `unattended_log` (kind="decision" with topic, choice, basis), and proceed; (2) If it involves ambiguous business intent, production writes, high-risk changes, or missing external prerequisites, record a structured blocker via `unattended_log` (kind="blocked" with point, question, options>=2, recommend, resume), then move on to other independent work.',
          },
          null,
          2,
        ),
      },
    ],
  };
}

const ALLOWED_HTML_TAGS = new Set([
  "a",
  "p",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "span",
  "div",
  "h3",
  "h4",
  "blockquote",
  "hr",
]);

const SAFE_LINK_HREF = /\shref\s*=\s*(?:"(https?:\/\/[^"\s<>]+)"|'(https?:\/\/[^'\s<>]+)')/i;

/** Extracts an `http(s)` href from an opening `<a>` tag, escaped for attribute output; anything else yields undefined. */
function safeLinkHref(openTag: string): string | undefined {
  const m = SAFE_LINK_HREF.exec(openTag);
  const href = m?.[1] ?? m?.[2];
  return href?.replaceAll("&", "&amp;");
}

/**
 * Strict allowlist HTML sanitizer for `ask` form descriptions:
 * - Removes `<script>`, `<style>`, `<iframe>`, `<svg>`, `<object>`, `<embed>` and their contents.
 * - Keeps only safe structural/inline tags from `ALLOWED_HTML_TAGS`.
 * - Strips all attributes (preventing inline `style=` and `on*=` event handlers), except an
 *   `http(s)` `href` on `<a>` so forms can link to the item being decided (e.g. a GitHub Issue).
 */
export function sanitizeAskHtml(raw: string): string {
  const withoutDangerous = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  return withoutDangerous.replace(/<\/?([a-zA-Z0-9-]+)(?:\s[^>]*)?>/g, (match, tagRaw: string) => {
    const tag = tagRaw.toLowerCase();
    if (!ALLOWED_HTML_TAGS.has(tag)) {
      return "";
    }
    const isClosing = match.startsWith("</");
    if (isClosing) {
      return `</${tag}>`;
    }
    if (tag === "a") {
      const href = safeLinkHref(match);
      return href ? `<a href="${href}">` : "<a>";
    }
    return tag === "br" || tag === "hr" ? `<${tag} />` : `<${tag}>`;
  });
}

export const ASK_TOOL_DEFINITION: ToolDefinition = {
  name: "ask",
  description:
    "Display an interactive form and block until the user answers or cancels (do not manually number options or add an 'Other' option; choice fields include both automatically).",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      description: { type: "string" },
      html: { type: "string", description: "Sanitized HTML context." },
      askUser: {
        type: "boolean",
        description: "Subagent only: ask human directly instead of lead agent.",
      },
      riskLevel: {
        type: "string",
        enum: ["low", "medium", "high"],
        description:
          "Optional decision risk level: 'low' (local/reversible tuning), 'medium' (architecture/behavior tradeoff), 'high' (production mutation or irreversible action; implies userOnly=true unless explicitly overridden).",
      },
      userOnly: {
        type: "boolean",
        description:
          "When true, only the human operator in Mira desktop/mobile UI may answer this form; external AI/CLI drivers are blocked from answering on the user's behalf.",
      },
      timeoutSeconds: {
        type: "integer",
        minimum: ASK_MIN_TIMEOUT_SECONDS,
        maximum: ASK_MAX_TIMEOUT_SECONDS,
        description:
          "Optional timeout in seconds (10–3600). If unanswered when the timer expires, resolves with timeoutAnswers or cancels if omitted/invalid.",
      },
      timeoutAnswers: {
        type: "object",
        description:
          "Optional fallback answers keyed by field name to use when timeoutSeconds expires (same shape as normal answers).",
      },
      fields: {
        type: "array",
        items: {
          type: "object",
          required: ["name", "label", "type"],
          properties: {
            name: { type: "string" },
            label: { type: "string" },
            type: { type: "string", enum: ["single", "multi", "text", "number", "cards"] },
            required: { type: "boolean" },
            placeholder: { type: "string" },
            defaultValue: {},
            allowCustom: { type: "boolean", description: "Include 'Other' input (default true)." },
            min: { type: "number" },
            max: { type: "number" },
            options: {
              type: "array",
              items: {
                type: "object",
                required: ["value", "label"],
                properties: {
                  value: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  },
  annotations: {
    title: "Ask User",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

function parseFields(raw: unknown): AskFieldSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: AskFieldSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const label = typeof rec.label === "string" ? rec.label.trim() : name;
    const typeRaw = typeof rec.type === "string" ? rec.type.toLowerCase() : "text";
    const type: AskFieldType =
      typeRaw === "single" ||
      typeRaw === "multi" ||
      typeRaw === "number" ||
      typeRaw === "cards"
        ? typeRaw
        : "text";
    if (!name) continue;
    const options: AskFieldOption[] | undefined = Array.isArray(rec.options)
      ? rec.options
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o) => ({
            value: String(o.value ?? ""),
            label: String(o.label ?? o.value ?? ""),
            ...(typeof o.description === "string" ? { description: o.description } : {}),
          }))
          .filter((o) => o.value.length > 0)
      : undefined;
    out.push({
      name,
      label,
      type,
      ...(rec.required === true ? { required: true } : {}),
      ...(typeof rec.placeholder === "string" ? { placeholder: rec.placeholder } : {}),
      ...(rec.defaultValue !== undefined ? { defaultValue: rec.defaultValue } : {}),
      ...(rec.allowCustom === false ? { allowCustom: false } : {}),
      ...(typeof rec.min === "number" ? { min: rec.min } : {}),
      ...(typeof rec.max === "number" ? { max: rec.max } : {}),
      ...(options && options.length > 0 ? { options } : {}),
    });
  }
  return out;
}

function parseTimeoutSeconds(
  raw: unknown,
): { readonly ok: true; readonly value?: number } | { readonly ok: false; readonly error: string } {
  if (raw === undefined) {
    return { ok: true };
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < ASK_MIN_TIMEOUT_SECONDS ||
    raw > ASK_MAX_TIMEOUT_SECONDS
  ) {
    return {
      ok: false,
      error: `Invalid timeoutSeconds: must be an integer between ${ASK_MIN_TIMEOUT_SECONDS} and ${ASK_MAX_TIMEOUT_SECONDS}.`,
    };
  }
  return { ok: true, value: raw };
}

/**
 * Validate `timeoutAnswers` against the declared ask fields.
 * Returns normalized answers (matching option label/value to option.value) if valid,
 * or `undefined` if missing or invalid (which causes timeout to resolve as cancelled).
 */
export function validateTimeoutAnswers(
  raw: unknown,
  fields: readonly AskFieldSpec[],
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  if (fields.length === 0) {
    return Object.keys(rec).length === 0 ? {} : undefined;
  }

  const fieldMap = new Map<string, AskFieldSpec>();
  for (const field of fields) {
    fieldMap.set(field.name, field);
  }
  for (const key of Object.keys(rec)) {
    if (!fieldMap.has(key)) {
      return undefined;
    }
  }

  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const val = rec[field.name];
    if (val === undefined) {
      if (field.required) {
        return undefined;
      }
      continue;
    }

    if (field.type === "single" || field.type === "cards") {
      if (typeof val !== "string" || val.trim().length === 0) {
        return undefined;
      }
      if (field.options && field.options.length > 0) {
        const matched = field.options.find((o) => o.value === val || o.label === val);
        if (matched) {
          out[field.name] = matched.value;
        } else if (field.allowCustom === false) {
          return undefined;
        } else {
          out[field.name] = val;
        }
      } else {
        out[field.name] = val;
      }
    } else if (field.type === "multi") {
      if (!Array.isArray(val) || !val.every((item) => typeof item === "string" && item.trim().length > 0)) {
        return undefined;
      }
      if (field.required && val.length === 0) {
        return undefined;
      }
      if (field.options && field.options.length > 0) {
        const mapped: string[] = [];
        for (const item of val) {
          const matched = field.options.find((o) => o.value === item || o.label === item);
          if (matched) {
            mapped.push(matched.value);
          } else if (field.allowCustom === false) {
            return undefined;
          } else {
            mapped.push(item);
          }
        }
        out[field.name] = mapped;
      } else {
        out[field.name] = [...val];
      }
    } else if (field.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        return undefined;
      }
      if (field.min !== undefined && val < field.min) {
        return undefined;
      }
      if (field.max !== undefined && val > field.max) {
        return undefined;
      }
      out[field.name] = val;
    } else {
      if (typeof val !== "string") {
        return undefined;
      }
      if (field.required && val.trim().length === 0) {
        return undefined;
      }
      out[field.name] = val;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export class AskManager {
  private readonly kernel?: Kernel;
  private readonly pending = new Map<string, PendingAskEntry>();

  constructor(kernel?: Kernel) {
    this.kernel = kernel;
  }

  listPending(sessionId?: string): PendingAskView[] {
    const out: PendingAskView[] = [];
    for (const entry of this.pending.values()) {
      if (!sessionId || entry.view.sessionId === sessionId) {
        out.push(entry.view);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  getPending(sessionId: string, askId: string): PendingAskView | undefined {
    const entry = this.pending.get(askId);
    if (!entry) return undefined;
    if (sessionId && entry.view.sessionId !== sessionId && sessionId !== "default") {
      return undefined;
    }
    return entry.view;
  }

  answer(
    sessionId: string,
    askId: string,
    payload: {
      readonly cancelled?: boolean;
      readonly answers?: Readonly<Record<string, unknown>>;
    },
  ): boolean {
    const entry = this.pending.get(askId);
    if (!entry) return false;
    if (sessionId && entry.view.sessionId !== sessionId && sessionId !== "default") {
      return false;
    }
    this.pending.delete(askId);
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    const cancelled = payload.cancelled === true;
    const echoAnswers = payload.answers !== undefined && entry.view.secretAnswers !== true;
    this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
      sessionId: entry.view.sessionId,
      askId,
      cancelled,
      ...(echoAnswers ? { answers: payload.answers } : {}),
    });
    entry.resolve({
      cancelled,
      ...(payload.answers ? { answers: payload.answers } : {}),
    });
    return true;
  }

  /**
   * Trusted in-process seam for Core drivers (e.g. Secretary) to answer a
   * pending ask form with automatic Core ledger attribution. Never exposed over
   * JSON-RPC wire.
   */
  async answerAsActor(
    sessionId: string,
    askId: string,
    payload: {
      readonly cancelled?: boolean;
      readonly answers?: Readonly<Record<string, unknown>>;
    },
    actor: DecisionActorHint,
    meta?: {
      readonly basis?: string;
      readonly reversible?: boolean;
      readonly irreversibleReason?: string;
    },
  ): Promise<boolean> {
    const snapshot = this.getPending(sessionId, askId);
    const ok = this.answer(sessionId, askId, payload);
    if (!ok || !snapshot || payload.cancelled === true) {
      return ok;
    }
    const unattended = this.kernel?.services.tryGet<UnattendedService>("unattended");
    if (unattended) {
      try {
        await unattended.recordAskDecision({
          ask: snapshot,
          answers: payload.answers,
          cancelled: false,
          inProcessActor: actor,
          ...(meta?.basis !== undefined ? { basis: meta.basis } : {}),
          ...(meta?.reversible !== undefined ? { reversible: meta.reversible } : {}),
          ...(meta?.irreversibleReason !== undefined
            ? { irreversibleReason: meta.irreversibleReason }
            : {}),
        });
      } catch (err) {
        console.error("[ask] failed to record actor decision:", err);
      }
    }
    return true;
  }

  /**
   * Unblocks any human-facing `ask` forms currently waiting when unattended
   * mode is turned on (`scope === "all"` or a specific main session ID).
   */
  interceptPendingForUnattended(scope: "all" | string): number {
    let count = 0;
    for (const [askId, entry] of [...this.pending.entries()]) {
      if (scope !== "all" && entry.view.sessionId !== scope) {
        continue;
      }
      if (!this.pending.delete(askId)) {
        continue;
      }
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      count += 1;
      this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
        sessionId: entry.view.sessionId,
        askId,
        cancelled: true,
      });
      entry.resolve({ cancelled: false, intercepted: true });
    }
    return count;
  }

  /**
   * Cancels all pending asks (including `openDecision` and subagent asks routed
   * to the parent session) on `sessionId` when the user proactively sends a new
   * message instead of answering.
   */
  supersedeForUserMessage(sessionId: string): number {
    let count = 0;
    for (const [askId, entry] of [...this.pending.entries()]) {
      if (entry.view.sessionId !== sessionId) {
        continue;
      }
      if (!this.pending.delete(askId)) {
        continue;
      }
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      count += 1;
      this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
        sessionId: entry.view.sessionId,
        askId,
        cancelled: true,
        superseded: true,
      });
      entry.resolve({ cancelled: true, superseded: true });
    }
    return count;
  }

  /**
   * Cancels pending asks on `sessionId` when the session is aborted, rolled
   * back, archived, or disposed. Unlike `supersedeForUserMessage`, blocking
   * asks resolve with plain `{ cancelled: true }` (no follow-up user message).
   */
  cancelForSession(
    sessionId: string,
    options?: { readonly includeSubagentAsks?: boolean },
  ): number {
    const includeSubagentAsks = options?.includeSubagentAsks !== false;
    let count = 0;
    for (const [askId, entry] of [...this.pending.entries()]) {
      if (entry.view.sessionId !== sessionId) {
        continue;
      }
      if (!includeSubagentAsks && entry.view.sourceAgentId) {
        continue;
      }
      if (!this.pending.delete(askId)) {
        continue;
      }
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      count += 1;
      this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
        sessionId: entry.view.sessionId,
        askId,
        cancelled: true,
      });
      entry.resolve({ cancelled: true });
    }
    return count;
  }

  /**
   * Opens a pending ask without blocking a tool call (used by `report_outcome`
   * options). `onResolve` runs once when the user answers or cancels it.
   */
  openDecision(
    input: Omit<PendingAskView, "askId" | "createdAt"> & { readonly askId?: string },
    onResolve: (result: {
      readonly cancelled: boolean;
      readonly answers?: Readonly<Record<string, unknown>>;
    }) => void,
  ): PendingAskView {
    const view: PendingAskView = {
      ...input,
      askId: input.askId && input.askId.trim().length > 0
        ? input.askId
        : `ask_${crypto.randomUUID().slice(0, 8)}`,
      createdAt: Date.now(),
    };
    this.pending.set(view.askId, {
      view,
      resolve: (res) => onResolve({
        cancelled: res.cancelled || res.intercepted === true || res.superseded === true,
        ...(res.answers ? { answers: res.answers } : {}),
      }),
    });
    this.kernel?.events.emit(SESSION_ASK_REQUEST_TOPIC, view);
    return view;
  }

  hasPending(askId: string): boolean {
    return this.pending.has(askId);
  }

  async execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const directSessionId =
      typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId === "string"
        ? (ctx as { sessionId: string }).sessionId
        : undefined;
    const sessionId =
      (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
      directSessionId ||
      (typeof args.sessionId === "string" && args.sessionId) ||
      "default";
    const askId = `ask_${crypto.randomUUID().slice(0, 8)}`;
    const title = typeof args.title === "string" ? args.title.trim() : undefined;
    const description =
      typeof args.description === "string" ? args.description.trim() : undefined;
    const html =
      typeof args.html === "string" && args.html.trim().length > 0
        ? sanitizeAskHtml(args.html)
        : undefined;
    const fields = parseFields(args.fields);
    const timeoutParsed = parseTimeoutSeconds(args.timeoutSeconds);
    if (!timeoutParsed.ok) {
      return {
        content: [{ type: "text", text: timeoutParsed.error }],
        isError: true,
      };
    }
    const timeoutSeconds = timeoutParsed.value;

    // T7: Subagent ask routing — default to lead agent via parent inbox;
    // roles with `askUser: true` or `team.subagentAsk === "user"` ask the user in parent session.
    // Run subagent-to-lead routing BEFORE unattended interception so teammates can still
    // ask the active lead agent to make technical decisions during unattended runs.
    const agentSvc = this.kernel?.services.tryGet<AgentService>("agents");
    const subagent = agentSvc?.getByChildSessionId(sessionId);
    if (subagent && agentSvc) {
      const sessions = this.kernel?.services.tryGet<SessionService>("sessions");
      const configStore =
        this.kernel?.services.tryGet<MiraConfigStore>("mira.config.store");
      const parent = sessions?.getSession(subagent.parentSessionId);
      const childMeta = sessions?.getSessionMetadata(sessionId);
      const teamCfg = readTeamParityConfig(configStore, parent?.cwd, subagent.role);
      // Blocking subagents run while the parent is synchronously blocked inside `task`;
      // routing their `ask` into the parent inbox would deadlock, so route directly to the user form.
      const isBlockingSubagent =
        childMeta?.blocking === true ||
        agentSvc.isBlockingAgent(subagent.id);
      const askHumanDirectly =
        args.askUser === true ||
        childMeta?.askUser === true ||
        isBlockingSubagent ||
        teamCfg.subagentAsk === "user";

      if (!askHumanDirectly) {
        const questionParts: string[] = [];
        if (title) questionParts.push(`**${title}**`);
        if (description) questionParts.push(description);
        if (fields.length > 0) {
          questionParts.push(
            fields
              .map((f) => {
                const opts = f.options?.length
                  ? ` (options: ${f.options.map((o) => o.label).join(", ")})`
                  : "";
                return `- ${f.label} (\`${f.name}\`)${opts}`;
              })
              .join("\n"),
          );
        }
        const questionText =
          questionParts.join("\n\n").trim() || "Subagent is requesting clarification.";

        const inbox = this.kernel?.services.tryGet<SessionInboxService>("inbox");
        if (inbox && subagent.parentSessionId && subagent.parentSessionId !== "default") {
          await inbox.enqueue({
            sessionId: subagent.parentSessionId,
            kind: "agent.message",
            sourceId: subagent.id,
            payload: {
              title: `Question from ${subagent.name} (${subagent.role})`,
              name: subagent.name,
              agentId: subagent.id,
              childSessionId: subagent.childSessionId,
              role: subagent.role,
              continuable: true,
              refUrl: `agent://${subagent.id}`,
              body: `${questionText}\n\nReply via \`write agent://${subagent.id}\` to answer and unblock this agent.`,
            },
          });
        }

        if (ctx?.signal?.aborted) {
          return {
            content: [{ type: "text", text: JSON.stringify({ cancelled: true }) }],
          };
        }

        const leadReply = await new Promise<{
          readonly cancelled: boolean;
          readonly answer?: string;
        }>((resolve) => {
          const onAbort = () => {
            agentSvc.clearWaitingOnLead(subagent.id);
            resolve({ cancelled: true });
          };
          ctx?.signal?.addEventListener("abort", onAbort, { once: true });

          agentSvc.registerWaitingOnLead({
            agentId: subagent.id,
            agentName: subagent.name,
            parentSessionId: subagent.parentSessionId,
            question: questionText.slice(0, 300),
            resolve: (answer) => {
              ctx?.signal?.removeEventListener("abort", onAbort);
              resolve({ cancelled: false, answer });
            },
          });
        });

        if (leadReply.cancelled) {
          return {
            content: [{ type: "text", text: JSON.stringify({ cancelled: true }) }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { answeredBy: "lead", answer: leadReply.answer ?? "" },
                null,
                2,
              ),
            },
          ],
        };
      }
    }

    // E9: Human-facing `ask` interception in unattended mode — instructs the agent
    // to classify between autonomous `decision` vs structured `blocked` in `unattended_log`.
    const unattended = this.kernel?.services.tryGet<UnattendedService>("unattended");
    if (unattended?.shouldInterceptAsk(sessionId)) {
      return buildUnattendedAskInterceptResult();
    }

    const rawRisk =
      typeof args.riskLevel === "string" ? args.riskLevel.trim().toLowerCase() : undefined;
    const riskLevel: AskRiskLevel | undefined =
      rawRisk === "low" || rawRisk === "medium" || rawRisk === "high" ? rawRisk : undefined;
    const userOnly =
      args.userOnly === true || (riskLevel === "high" && args.userOnly !== false);
    const targetSessionId = subagent ? subagent.parentSessionId : sessionId;
    const createdAt = Date.now();
    const expiresAt =
      timeoutSeconds !== undefined ? createdAt + timeoutSeconds * 1000 : undefined;
    const view: PendingAskView = {
      askId,
      sessionId: targetSessionId,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(html ? { html } : {}),
      fields,
      ...(riskLevel ? { riskLevel } : {}),
      ...(userOnly ? { userOnly: true } : {}),
      createdAt,
      ...(timeoutSeconds !== undefined ? { timeoutSeconds, expiresAt } : {}),
      ...(subagent
        ? {
            sourceAgentId: subagent.id,
            sourceAgentName: subagent.name,
            sourceAgentRole: subagent.role,
          }
        : {}),
    };

    if (ctx?.signal?.aborted) {
      return {
        content: [{ type: "text", text: JSON.stringify({ cancelled: true }) }],
      };
    }

    const result = await new Promise<{
      readonly cancelled: boolean;
      readonly intercepted?: boolean;
      readonly superseded?: boolean;
      readonly timedOut?: boolean;
      readonly answers?: Readonly<Record<string, unknown>>;
    }>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = () => {
        if (timer) clearTimeout(timer);
        if (this.pending.delete(askId)) {
          this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
            sessionId: targetSessionId,
            askId,
            cancelled: true,
          });
          resolve({ cancelled: true });
        }
      };
      ctx?.signal?.addEventListener("abort", onAbort, { once: true });

      if (timeoutSeconds !== undefined) {
        timer = setTimeout(() => {
          if (!this.pending.delete(askId)) {
            return;
          }
          ctx?.signal?.removeEventListener("abort", onAbort);
          const validated = validateTimeoutAnswers(args.timeoutAnswers, fields);
          if (validated) {
            this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
              sessionId: targetSessionId,
              askId,
              cancelled: false,
              timedOut: true,
              ...(view.secretAnswers !== true ? { answers: validated } : {}),
            });
            resolve({
              cancelled: false,
              timedOut: true,
              answers: validated,
            });
            const unattended =
              this.kernel?.services.tryGet<UnattendedService>("unattended");
            if (unattended) {
              void unattended
                .recordAskDecision({
                  ask: view,
                  answers: validated,
                  cancelled: false,
                  basis: "提问超时，已按预设超时答案继续",
                  inProcessActor: {
                    kind: "session",
                    id: targetSessionId,
                    label: "会话超时回退",
                  },
                })
                .catch((err: unknown) => {
                  console.error("[ask] failed to record timeout fallback decision:", err);
                });
            }
          } else {
            this.kernel?.events.emit(SESSION_ASK_RESOLVED_TOPIC, {
              sessionId: targetSessionId,
              askId,
              cancelled: true,
              timedOut: true,
            });
            resolve({
              cancelled: true,
              timedOut: true,
            });
          }
        }, timeoutSeconds * 1000);
        timer.unref?.();
      }

      this.pending.set(askId, {
        view,
        timer,
        resolve: (res) => {
          if (timer) clearTimeout(timer);
          ctx?.signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
      });

      this.kernel?.events.emit(SESSION_ASK_REQUEST_TOPIC, view);
    });

    if (result.intercepted) {
      return buildUnattendedAskInterceptResult();
    }

    if (result.superseded) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              cancelled: true,
              unanswered: true,
              reason: "user_sent_new_message",
              note: "The user did not answer this question and sent a new message instead; it will arrive as the next user message. Do not proceed on assumptions—end your turn now and wait for it.",
            }),
          },
        ],
      };
    }

    if (result.cancelled) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              result.timedOut ? { cancelled: true, timedOut: true } : { cancelled: true },
            ),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            result.timedOut
              ? { ...(result.answers ?? {}), timedOut: true }
              : (result.answers ?? {}),
            null,
            2,
          ),
        },
      ],
    };
  }
}

export function createCoreAskToolProvider(manager: AskManager, _kernel?: Kernel): ToolProvider {
  return {
    id: CORE_ASK_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [ASK_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== "ask") {
        return {
          content: [
            {
              type: "text",
              text: `Unknown ask tool: "${call.name}"`,
            },
          ],
          isError: true,
        };
      }
      return manager.execute(call.arguments, ctx);
    },
  };
}

export function registerCoreAskTool(kernel: Kernel): AskManager {
  const existing = kernel.services.tryGet<AskManager>("asks");
  if (existing) {
    return existing;
  }
  const manager = new AskManager(kernel);
  kernel.services.register("asks", manager, "core");
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreAskToolProvider(manager, kernel),
    "core",
  );
  return manager;
}
