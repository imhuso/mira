import type { Decision } from "@mira/runtime-api";
import type {
  UnattendedDecider,
  UnattendedDeciderKind,
  UnattendedDecisionStatus,
  UnattendedDeliveryInfo,
} from "@mira/store-api";
import type { CallerContext } from "@mira/ui-api";
import { AppError } from "./errors.ts";
import { redactSecrets } from "./secretary/sanitize.ts";
import type { PendingApprovalRecord, SessionSummary } from "./session-service.ts";

/** Minimal ask field/view shape used for decision formatting (avoids circular imports with ask-tool). */
export interface AskFieldSpecLike {
  readonly name: string;
  readonly label: string;
  readonly type: "single" | "multi" | "text" | "number" | "cards";
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

export interface AskSnapshotForDecision {
  readonly askId: string;
  readonly sessionId: string;
  readonly title?: string;
  readonly fields: readonly AskFieldSpecLike[];
  readonly riskLevel?: "low" | "medium" | "high";
  readonly userOnly?: boolean;
  readonly secretAnswers?: boolean;
}

function isCliCaller(caller?: CallerContext): boolean {
  if (!caller) return false;
  return (
    caller.surface === "cli" ||
    (caller.kind === "remote" && caller.platform === "cli")
  );
}

/**
 * Trusted in-process actor hint (used by Core internals such as Secretary
 * driver, away auto-settlers, and plugin host hooks).
 * NEVER accepted from JSON-RPC wire parameters.
 */
export interface DecisionActorHint {
  readonly kind: UnattendedDeciderKind;
  readonly id?: string;
  readonly label?: string;
}

export interface SessionAutopilotDriverInfo {
  readonly cwd: string;
  readonly driver: { readonly id: string; readonly label?: string };
  readonly issueId?: string;
  readonly hasMergedPr?: boolean;
}

export interface DecisionAttributionInput {
  readonly targetSessionId: string;
  readonly caller?: CallerContext;
  readonly invokerSessionId?: string;
  readonly driverEpoch?: number;
  /**
   * True only when the local CLI runner detected an interactive TTY and injected
   * it. Used strictly for attribution; MUST NEVER relax any permission check.
   */
  readonly cliInteractive?: boolean;
  /** Trusted in-process actor seam; never populated from client RPC params. */
  readonly inProcessActor?: DecisionActorHint;
  readonly getSession: (id: string) => SessionSummary | undefined;
  readonly getRootSessionId: (id: string) => string;
  readonly getAutopilotDriverForSession?: (
    sessionId: string,
  ) => SessionAutopilotDriverInfo | undefined;
}

export type DecisionAttributionResult =
  | { readonly record: false; readonly reason: string }
  | { readonly record: true; readonly decider: UnattendedDecider };

/**
 * Enforces a strict positive user-only allowlist: only interactive
 * Mira desktop UI (`kind: "local"` + `surface: "desktop-ui"`) or paired mobile
 * UI (`kind: "remote"` + `surface: "mobile-ui"` + `platform !== "cli"`), with
 * no `invokerSessionId`, may reverse decisions, retry delivery, or mark
 * delegated decisions as seen. Everything else — including CLI, agent shells,
 * IM, command automations (`{ kind: "local" }` without surface), and missing
 * callers — is refused with `UNATTENDED_USER_ONLY`.
 */
export function assertUserOnlyAction(
  caller: CallerContext | undefined,
  invokerSessionId: string | undefined,
  actionLabel = "该操作",
): void {
  const invoker = invokerSessionId?.trim() ?? "";
  if (invoker) {
    throw new AppError(
      "UNATTENDED_USER_ONLY",
      -32010,
      `${actionLabel}只能由你本人在 Mira 应用中亲自操作，已拒绝来自代理会话内的调用。`,
      { invokerSessionId: invoker },
    );
  }
  const isDesktopUi =
    caller?.kind === "local" && caller.surface === "desktop-ui";
  const isMobileUi =
    caller?.kind === "remote" &&
    caller.surface === "mobile-ui" &&
    caller.platform !== "cli";
  if (isDesktopUi || isMobileUi) {
    return;
  }
  if (isCliCaller(caller)) {
    throw new AppError(
      "UNATTENDED_USER_ONLY",
      -32010,
      `${actionLabel}只能由你本人在 Mira 桌面端或移动端界面中亲自操作，已拒绝通过 CLI 或外部驱动调用。`,
      {
        callerKind: caller?.kind ?? "local",
        callerSurface: caller?.surface ?? "cli",
      },
    );
  }
  if (caller && caller.kind !== "local" && caller.kind !== "remote") {
    throw new AppError(
      "UNATTENDED_USER_ONLY",
      -32010,
      `${actionLabel}只能在 Mira 应用（电脑或手机）中操作，已拒绝来自外部通道的调用。`,
      { callerKind: caller.kind },
    );
  }
  throw new AppError(
    "UNATTENDED_USER_ONLY",
    -32010,
    `${actionLabel}只能由你本人在 Mira 桌面端或移动端界面中亲自操作，已拒绝未经过应用界面的调用。`,
    {
      ...(caller?.kind ? { callerKind: caller.kind } : {}),
      ...(caller?.surface ? { callerSurface: caller.surface } : {}),
    },
  );
}

function resolveExternalDriverLabel(
  input: DecisionAttributionInput,
  fallback?: string,
): string {
  const ap = input.getAutopilotDriverForSession?.(input.targetSessionId);
  if (ap?.driver.id === "external" && ap.driver.label?.trim()) {
    return ap.driver.label.trim();
  }
  const fb = fallback?.trim();
  if (fb) return fb;
  return "外部驾驶员";
}

/**
 * Single source of truth for attributing an answer or approval decision to either
 * the human user (not recorded as a delegated decision) or a delegated actor
 * (`secretary` | `external` | `session`).
 *
 * Conservative rule for missing or ambiguous callers: never assume the human user
 * decided; record as `external` ("未识别调用方") so it stays visible, protected
 * from auto-cleanup, and reversible by the user.
 */
export function attributeDecision(
  input: DecisionAttributionInput,
): DecisionAttributionResult {
  // 1. Trusted in-process actor seam (never from wire).
  if (input.inProcessActor) {
    const actor = input.inProcessActor;
    if (actor.kind === "user") {
      return { record: false, reason: "in_process_user" };
    }
    const defaultLabel =
      actor.kind === "secretary"
        ? "Mira 秘书"
        : actor.kind === "session"
          ? "会话自身"
          : resolveExternalDriverLabel(input, actor.label);
    return {
      record: true,
      decider: {
        kind: actor.kind,
        ...(actor.id?.trim() ? { id: actor.id.trim() } : {}),
        label: actor.label?.trim() || defaultLabel,
      },
    };
  }

  const caller = input.caller;

  // 2. Interactive desktop UI, paired mobile UI, or bound remote-chat IM = the user.
  if (
    caller?.surface === "desktop-ui" ||
    caller?.surface === "mobile-ui" ||
    caller?.kind === "remote-chat"
  ) {
    return { record: false, reason: "user_ui_or_remote_chat" };
  }

  // 3. Explicit agent invoker session ID (e.g. CLI called from inside a Mira session shell).
  const invokerId = input.invokerSessionId?.trim();
  if (invokerId) {
    const invokerSession = input.getSession(invokerId);
    if (invokerSession?.metadata?.role === "secretary") {
      return {
        record: true,
        decider: {
          kind: "secretary",
          id: invokerSession.id,
          label: invokerSession.title?.trim() || "Mira 秘书",
        },
      };
    }
    const invokerRoot = input.getRootSessionId(invokerId);
    const targetRoot = input.getRootSessionId(input.targetSessionId);
    if (invokerId === input.targetSessionId || invokerRoot === targetRoot) {
      return {
        record: true,
        decider: {
          kind: "session",
          id: invokerId,
          label: invokerSession?.title?.trim() || "会话自身",
        },
      };
    }
    return {
      record: true,
      decider: {
        kind: "external",
        id: invokerId,
        label: resolveExternalDriverLabel(input, invokerSession?.title),
      },
    };
  }

  // 4. CLI caller (local CLI or remote platform=cli).
  if (isCliCaller(caller)) {
    const hasDriverEpoch =
      typeof input.driverEpoch === "number" && Number.isFinite(input.driverEpoch);
    if (input.cliInteractive === true && !hasDriverEpoch) {
      return { record: false, reason: "interactive_cli_user" };
    }
    return {
      record: true,
      decider: {
        kind: "external",
        id: "external",
        label: resolveExternalDriverLabel(input, "外部 CLI"),
      },
    };
  }

  // 5. Missing or ambiguous caller: conservative fallback — never treat as user.
  return {
    record: true,
    decider: {
      kind: "external",
      id: "unknown",
      label: resolveExternalDriverLabel(input, "未识别调用方"),
    },
  };
}

// ---------------------------------------------------------------------------
// Redaction & sensitive-data-safe decision formatting
// ---------------------------------------------------------------------------

// Starts at `://` and looks back for the scheme, so long words are not rescanned from every letter.
const HARD_GATE_URL_TOKEN_RE = /:\/\/(?<=[a-z][0-9+.-]*:\/\/)([^\s'"]+)/gi;

const HARD_GATE_AUTH_HEADER_RE =
  /\b(Bearer\s+|Basic\s+)(?!\[REDACTED\])[^\s'"`,;]+/gi;

const HARD_GATE_JSON_KV_SECRET_RE =
  /((\\"|["'])(?:[A-Za-z0-9_-]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD)|[A-Za-z0-9_-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY)|password|passwd|pwd|secret|token|api[-_]?key|access[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key)\2\s*:\s*)(\\"|["'])(?!\[REDACTED\]\3)(?:(?!\3)(?:\\.|[^\\]))*\3/gi;

const HARD_GATE_KV_SECRET_RE =
  /(^|[\s,&?;({[：「（])((?:[A-Za-z0-9_-]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD)|[A-Za-z0-9_-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY)|(?:--?)?(?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key))\s*[:=]\s*)(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s;|&'"`,})\]]+)/gi;

const HARD_GATE_FLAG_SECRET_RE =
  /(^|\s)(--(?:password|passwd|pass|token|api-key|secret|auth)\s+)(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s;|&'"`]+)/gi;

const HARD_GATE_MYSQL_CONTEXT_RE = /\b(?:mysql|mariadb|mysqldump|mysqladmin)\b/i;

const HARD_GATE_MYSQL_P_FLAG_RE =
  /(^|\s)(-p(?:\s+)?)(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s;|&'"`-][^\s;|&'"`]*)/g;

const HARD_GATE_ATTACHED_P_FLAG_RE =
  /(^|\s)(-p)(?!\[REDACTED\]|\d+(?:\b|$))(?:"[^"]*"|'[^']*'|[^\s;|&'"`-][^\s;|&'"`]*)/g;

const HARD_GATE_REDIS_CONTEXT_RE = /\bredis(?:-cli)?\b/i;

const HARD_GATE_REDIS_A_FLAG_RE =
  /(^|\s)(-a(?:\s+)?)(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s;|&'"`-][^\s;|&'"`]*)/g;

const HARD_GATE_SENSITIVE_FIELD_RE =
  /^(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)$|_(?:key|token|secret|password|passwd|pass|pwd)$|(?:password|passwd|secret|token|apikey)$/i;

function redactUrlCredentials(text: string): string {
  return text.replace(
    HARD_GATE_URL_TOKEN_RE,
    (full: string, rest: string) => {
      const lastAt = rest.lastIndexOf("@");
      if (lastAt <= 0) {
        return full;
      }
      const userinfo = rest.slice(0, lastAt);
      const afterAt = rest.slice(lastAt + 1);
      if (!userinfo.includes(":") || !afterAt || userinfo === "[REDACTED]") {
        return full;
      }
      const qIdx = afterAt.search(/[?#]/);
      const hostAndPath = qIdx === -1 ? afterAt : afterAt.slice(0, qIdx);
      const suffix = qIdx === -1 ? "" : afterAt.slice(qIdx);
      if (!hostAndPath) {
        return full;
      }
      return `://[REDACTED]@${hostAndPath}${suffix}`;
    },
  );
}

/**
 * Redacts URL credentials, Bearer/Basic tokens, `password=`, `PGPASSWORD=`,
 * `MYSQL_PWD=`, `*_KEY=`, `*_TOKEN=`, mysql `-p`, redis `-a`, quoted JSON
 * secret values, and common provider secrets before storage or display.
 */
export function redactHardGateText(text: string): string {
  if (!text) return "";
  let out = redactUrlCredentials(redactSecrets(text))
    .replace(HARD_GATE_AUTH_HEADER_RE, "$1[REDACTED]")
    .replace(
      HARD_GATE_JSON_KV_SECRET_RE,
      (_m: string, prefix: string, _keyQuote: string, valQuote: string) =>
        `${prefix}${valQuote}[REDACTED]${valQuote}`,
    )
    .replace(HARD_GATE_KV_SECRET_RE, "$1$2[REDACTED]")
    .replace(HARD_GATE_FLAG_SECRET_RE, "$1$2[REDACTED]");
  if (HARD_GATE_MYSQL_CONTEXT_RE.test(out)) {
    out = out.replace(HARD_GATE_MYSQL_P_FLAG_RE, "$1$2[REDACTED]");
  } else {
    out = out.replace(HARD_GATE_ATTACHED_P_FLAG_RE, "$1$2[REDACTED]");
  }
  if (HARD_GATE_REDIS_CONTEXT_RE.test(out)) {
    out = out.replace(HARD_GATE_REDIS_A_FLAG_RE, "$1$2[REDACTED]");
  }
  return out;
}

export function sanitizeHardGateValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactHardGateText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeHardGateValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        HARD_GATE_SENSITIVE_FIELD_RE.test(k) &&
        typeof v === "string" &&
        v.length > 0
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeHardGateValue(v);
      }
    }
    return out;
  }
  return value;
}

/** Placeholder used when an ask is secret or free text triggered redaction. */
export const ANSWERED_REDACTED_PLACEHOLDER = "已回答";

function sanitizeFreeTextAnswer(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const redacted = redactHardGateText(trimmed);
  if (redacted !== trimmed) {
    return ANSWERED_REDACTED_PLACEHOLDER;
  }
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

function sanitizeOptionalBasis(basis: string | undefined): string | undefined {
  const trimmed = basis?.trim();
  if (!trimmed) return undefined;
  const redacted = redactHardGateText(trimmed);
  return redacted !== trimmed ? ANSWERED_REDACTED_PLACEHOLDER : redacted;
}

function formatSingleFieldValue(field: AskFieldSpecLike, rawValue: unknown): string {
  if (rawValue === undefined || rawValue === null) return "";
  if (field.type === "single" || field.type === "cards") {
    const str = String(rawValue);
    const matched = field.options?.find((o) => o.value === str);
    if (matched) return matched.label;
    return sanitizeFreeTextAnswer(str);
  }
  if (field.type === "multi") {
    const list = Array.isArray(rawValue) ? rawValue : [rawValue];
    const parts = list
      .map((item) => {
        const str = String(item);
        const matched = field.options?.find((o) => o.value === str);
        return matched ? matched.label : sanitizeFreeTextAnswer(str);
      })
      .filter(Boolean);
    return parts.join("、");
  }
  if (field.type === "number") {
    return typeof rawValue === "number" && Number.isFinite(rawValue)
      ? String(rawValue)
      : sanitizeFreeTextAnswer(String(rawValue));
  }
  // text or unknown free text
  return sanitizeFreeTextAnswer(String(rawValue));
}

export interface FormattedDecisionContent {
  readonly topic: string;
  readonly choice: string;
  readonly summary: string;
  readonly basis?: string;
  readonly detail?: string;
}

/**
 * Formats an ask answer for ledger persistence with strict sensitive-data
 * hygiene:
 * - `secretAnswers`: stores only `"已回答"` with zero answer content anywhere.
 * - Choice fields: stores option labels.
 * - Free text: runs redaction; if redaction modifies the text, stores only `"已回答"`.
 */
export function formatAskDecisionContent(
  ask: AskSnapshotForDecision,
  answers: Readonly<Record<string, unknown>> | undefined,
  basis?: string,
): FormattedDecisionContent {
  const rawTopic =
    ask.title?.trim() || ask.fields[0]?.label?.trim() || "提问";
  const topic = redactHardGateText(rawTopic);
  const safeBasis = sanitizeOptionalBasis(basis);

  if (ask.secretAnswers === true) {
    return {
      topic,
      choice: ANSWERED_REDACTED_PLACEHOLDER,
      summary: `${topic} → ${ANSWERED_REDACTED_PLACEHOLDER}`,
      ...(safeBasis ? { basis: safeBasis, detail: `依据：${safeBasis}` } : {}),
    };
  }

  const parts: string[] = [];
  if (answers) {
    const knownFieldNames = new Set(ask.fields.map((f) => f.name));
    if (ask.fields.length === 1) {
      const only = ask.fields[0]!;
      const formatted = formatSingleFieldValue(only, answers[only.name]);
      if (formatted) parts.push(formatted);
    } else {
      for (const field of ask.fields) {
        if (!(field.name in answers)) continue;
        const formatted = formatSingleFieldValue(field, answers[field.name]);
        if (!formatted) continue;
        const fieldLabel = redactHardGateText(field.label?.trim() || field.name);
        parts.push(`${fieldLabel}：${formatted}`);
      }
    }
    for (const [k, v] of Object.entries(answers)) {
      if (knownFieldNames.has(k)) continue;
      if (HARD_GATE_SENSITIVE_FIELD_RE.test(k)) {
        parts.push(ANSWERED_REDACTED_PLACEHOLDER);
        continue;
      }
      const formatted = sanitizeFreeTextAnswer(
        typeof v === "string" ? v : JSON.stringify(v),
      );
      if (formatted) {
        parts.push(parts.length === 0 && Object.keys(answers).length === 1 ? formatted : `${k}：${formatted}`);
      }
    }
  }

  const choice = parts.length > 0 ? parts.join("；") : ANSWERED_REDACTED_PLACEHOLDER;
  return {
    topic,
    choice,
    summary: `${topic} → ${choice}`,
    ...(safeBasis ? { basis: safeBasis, detail: `依据：${safeBasis}` } : {}),
  };
}

/**
 * Formats an approval response for ledger persistence without storing raw
 * unredacted approval inputs.
 */
export function formatApprovalDecisionContent(
  pending: Pick<PendingApprovalRecord, "action" | "detail"> | undefined,
  decision: Decision,
  basis?: string,
): FormattedDecisionContent {
  const detailObj =
    pending?.detail &&
    typeof pending.detail === "object" &&
    !Array.isArray(pending.detail)
      ? (pending.detail as Record<string, unknown>)
      : undefined;
  const toolName =
    (typeof detailObj?.toolName === "string" && detailObj.toolName.trim()) ||
    pending?.action?.trim() ||
    "操作审批";
  const inputObj =
    detailObj?.input &&
    typeof detailObj.input === "object" &&
    !Array.isArray(detailObj.input)
      ? (detailObj.input as Record<string, unknown>)
      : undefined;

  let targetPreview: string | undefined;
  if (inputObj) {
    const rawTarget = [
      inputObj.command,
      inputObj.CommandLine,
      inputObj.path,
      inputObj.Path,
      inputObj.file_path,
      inputObj.TargetFile,
      inputObj.url,
    ].find((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (rawTarget) {
      const normalized = rawTarget.replace(/\s+/g, " ").trim();
      const redacted = redactHardGateText(normalized);
      // Never leak redacted secret fragments into the topic if redaction changed it
      if (redacted === normalized) {
        targetPreview =
          normalized.length > 64 ? `${normalized.slice(0, 64)}…` : normalized;
      }
    }
  }

  const topic = targetPreview ? `审批：${toolName}（${targetPreview}）` : `审批：${toolName}`;
  const scopeLabel =
    decision.kind === "allow"
      ? decision.scope === "session"
        ? "（本会话）"
        : decision.scope === "always"
          ? "（始终）"
          : decision.scope === "once"
            ? "（本次）"
            : ""
      : "";
  const choice = decision.kind === "allow" ? `允许${scopeLabel}` : "拒绝";
  const rawBasis =
    basis?.trim() ||
    (decision.kind === "deny" ? decision.reason?.trim() : undefined);
  const safeBasis = sanitizeOptionalBasis(rawBasis);

  return {
    topic,
    choice,
    summary: `${topic} → ${choice}`,
    ...(safeBasis ? { basis: safeBasis, detail: `依据：${safeBasis}` } : {}),
  };
}

// ---------------------------------------------------------------------------
// Human-readable display helpers (shared by report, declarative page, CLI)
// ---------------------------------------------------------------------------

export function formatDeciderDisplay(decider?: UnattendedDecider): string {
  if (!decider) return "会话自身";
  const label = decider.label?.trim();
  switch (decider.kind) {
    case "user":
      return label || "用户";
    case "secretary":
      return label && label !== "Mira 秘书" ? `秘书（${label}）` : "秘书";
    case "external":
      return label && label !== "外部驾驶员" ? `外部驾驶员（${label}）` : "外部驾驶员";
    case "session":
      return label && label !== "会话自身" ? `会话（${label}）` : "会话自身";
  }
}

export function formatReversibilityDisplay(
  reversible: boolean | undefined,
  reason?: string,
): string {
  if (reversible === true) return "可撤回";
  if (reversible === false) {
    return reason?.trim() ? `不可撤回（${reason.trim()}）` : "不可撤回";
  }
  return "未知";
}

export function formatDecisionStatusDisplay(
  status?: UnattendedDecisionStatus,
  delivery?: UnattendedDeliveryInfo,
): string {
  const base =
    status === "reversed"
      ? "已改判"
      : status === "withdrawn"
        ? "已撤回"
        : "有效";
  if (!delivery) return base;
  if (delivery.state === "pending") return `${base} · 投递中`;
  if (delivery.state === "undelivered") return `${base} · 未送达`;
  return `${base} · 已送达`;
}
