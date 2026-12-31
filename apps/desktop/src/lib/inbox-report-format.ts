import type { TFunction } from "i18next";
import { i18n } from "../i18n/index.ts";
import type { InboxDeliveryItemMeta } from "../store/session/types.ts";
import { formatAgentTermination, type AgentTerminationView } from "./agent-reasons.ts";
import {
  describeNotice,
  parseLegacyNoticeText,
  resolveItemNotice,
  stripLeadInstructions,
} from "./inbox-notice.ts";
import { resolveJobReport } from "./job-report.ts";
import {
  buildStructuredReport,
  formatFieldsPreview,
  mergeTruncation,
  type ReportTruncation,
  type StructuredField,
} from "./report-fields.ts";
import { isPlainObject, readReportJson, stripTruncationNote } from "./report-json.ts";
import type { RoleLabelLookup } from "./role-display.ts";

export type ParsedReportBody =
  | {
      readonly kind: "structured";
      readonly primaryText?: string;
      readonly fields: readonly StructuredField[];
      readonly extraMarkdown?: string;
      readonly rawJson: string;
      readonly truncation?: ReportTruncation;
    }
  | {
      readonly kind: "markdown";
      readonly content: string;
      readonly truncation?: ReportTruncation;
    };

const TITLE_PREFIX_RE =
  /^(?:Completed|Failed|Aborted|Agent|Message from|Progress from):\s*|^Agent\s+|^Message from\s+|^Progress from\s+/i;

/**
 * Derive a clean, human-readable display name for an inbox report item,
 * stripping redundant status prefixes (e.g. `Completed:`) and trailing `(role)`.
 */
export function cleanReportDisplayName(title: string, name?: string, role?: string): string {
  const explicitName = name?.trim();
  if (explicitName) return explicitName;

  let cleaned = title.trim().replace(TITLE_PREFIX_RE, "").trim();
  if (role?.trim()) {
    const suffix = `(${role.trim()})`;
    if (cleaned.toLowerCase().endsWith(suffix.toLowerCase())) {
      cleaned = cleaned.slice(0, -suffix.length).trim();
    }
  }
  return cleaned || title.trim();
}

export function formatDurationMs(
  durationMs?: number,
  t: TFunction = i18n.t.bind(i18n),
): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  const key = "stream.inboxReport.duration";
  if (durationMs < 59_950) return t(`${key}.seconds`, { seconds: (durationMs / 1000).toFixed(1) });
  const total = Math.round(durationMs / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return minutes > 0 ? t(`${key}.hoursMinutes`, { hours, minutes }) : t(`${key}.hours`, { hours });
  }
  return seconds > 0 ? t(`${key}.minutesSeconds`, { minutes, seconds }) : t(`${key}.minutes`, { minutes });
}

/** Localizes a duration written by Core (`6.4s`, `23m26s`); other text is returned as is. */
export function localizeDurationText(
  text: string,
  t: TFunction = i18n.t.bind(i18n),
): string {
  const match = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+(?:\.\d+)?)s)?$/.exec(text.trim());
  if (!match?.[0]) return text;
  const [, hours = 0, minutes = 0, seconds = 0] = match;
  const total = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return formatDurationMs(total * 1000, t) ?? text;
}

export function formatShortModel(model?: string): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split("/").filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : trimmed;
}

const META_BULLET_RE =
  /^-\s+(?:Kind|Source|Role|Status|Model|Duration|Reference|Follow-up):\s*(.*)$/i;

/**
 * Fallback parser for legacy inbox messages whose `inboxMeta.items[i].body`
 * was not persisted yet. Strips the LLM-facing `## Background Delivery` header,
 * repeated `## Report:` heading, and metadata bullet list.
 */
export function stripDeliveryEnvelope(rawText: string): {
  readonly body: string;
  readonly durationText?: string;
} {
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  let idx = 0;
  let durationText: string | undefined;

  const skipBlank = () => {
    while (idx < lines.length && lines[idx]!.trim() === "") idx++;
  };

  skipBlank();
  if (idx < lines.length && /^##\s+Background Delivery\b/i.test(lines[idx]!.trim())) {
    idx++;
    skipBlank();
    // Skip the system instruction paragraph right under Background Delivery
    while (
      idx < lines.length &&
      lines[idx]!.trim() !== "" &&
      !/^#{2,3}\s+/.test(lines[idx]!.trim())
    ) {
      idx++;
    }
    skipBlank();
  }

  // Skip `## Incoming Reports (N)` or `## Report: ...` or `### 1. ...`
  if (
    idx < lines.length &&
    /^#{2,3}\s+(?:Incoming Reports|Report:|\d+\.\s+)/i.test(lines[idx]!.trim())
  ) {
    idx++;
    skipBlank();
  }

  // Skip `- Kind: ...`, `- Source: ...`, etc.
  while (idx < lines.length) {
    const line = lines[idx]!.trim();
    const match = META_BULLET_RE.exec(line);
    if (!match) break;
    if (/^-\s+Duration:\s*/i.test(line)) {
      durationText = match[1]?.trim() || undefined;
    }
    idx++;
  }

  skipBlank();
  const body = lines.slice(idx).join("\n").trim();
  return {
    body: body || rawText.trim(),
    ...(durationText ? { durationText } : {}),
  };
}

/**
 * Fallback parser for legacy multi-item inbox messages whose `inboxMeta.items[i].body`
 * was not persisted yet. Splits `### 1. ...` / `### 2. ...` sections from the merged
 * delivery envelope and returns a map of 0-based item index -> stripped body text.
 */
export function extractMergedItemBodies(rawText: string): ReadonlyMap<number, string> {
  const result = new Map<number, string>();
  if (!rawText.trim()) return result;

  const normalized = rawText.replace(/\r\n/g, "\n");
  const headingRe = /^###\s+(\d+)\.\s+[^\n]*$/gm;
  const matches: Array<{ readonly index: number; readonly itemIdx: number }> = [];
  let m: RegExpExecArray | null = headingRe.exec(normalized);
  while (m !== null) {
    const num = Number(m[1]);
    if (Number.isInteger(num) && num >= 1) {
      matches.push({ index: m.index, itemIdx: num - 1 });
    }
    m = headingRe.exec(normalized);
  }
  if (matches.length === 0) return result;

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i]!.index;
    const end = i + 1 < matches.length ? matches[i + 1]!.index : normalized.length;
    let slice = normalized.slice(start, end).trim();
    // Trim trailing horizontal rule separator `---` placed between sections
    slice = slice.replace(/\n+---\s*$/, "").trim();
    const { body } = stripDeliveryEnvelope(slice);
    if (body && body !== "(no content)") {
      result.set(matches[i]!.itemIdx, body);
    }
  }
  return result;
}

/**
 * Parse a live `yieldData` value (object, string, or JSON string) into
 * the unified human-readable `ParsedReportBody` representation.
 */
export function parseYieldData(yieldData: unknown): ParsedReportBody | null {
  if (yieldData === undefined || yieldData === null) return null;
  if (typeof yieldData === "string") {
    const trimmed = yieldData.trim();
    return trimmed ? unwrapStructuredReportBody(trimmed) : null;
  }
  if (typeof yieldData !== "object") return { kind: "markdown", content: String(yieldData) };
  if (Object.keys(yieldData).length === 0) return null;
  return parseJsonValue(yieldData, JSON.stringify(yieldData, null, 2));
}

function parseJsonValue(value: unknown, rawJson: string, title?: string): ParsedReportBody {
  if (Array.isArray(value) && value.every((v) => typeof v !== "object")) {
    return { kind: "markdown", content: value.map((v) => `- ${String(v)}`).join("\n") };
  }
  const rec = isPlainObject(value) ? value : { items: value };
  return { kind: "structured", ...buildStructuredReport(rec, title), rawJson };
}

/**
 * Unwraps JSON-wrapped subagent yield payloads (e.g. ```` ```json\n{"summary": "..."}\n``` ````)
 * into clean human-readable primary text + optional secondary fields. JSON that was cut or
 * damaged is recovered as far as possible and never returned as prose.
 */
export function unwrapStructuredReportBody(rawBody: string, title?: string): ParsedReportBody {
  const cleanedLines = rawBody.trim().split(/\r?\n/);
  while (cleanedLines.length > 0 && INFORMAL_DELIVERY_LINE_RE.test(cleanedLines[0]!.trim())) {
    cleanedLines.shift();
    while (cleanedLines.length > 0 && cleanedLines[0]!.trim() === "") {
      cleanedLines.shift();
    }
  }
  const { text, truncated } = stripTruncationNote(cleanedLines.join("\n").trim());
  const found = readReportJson(text);
  const parsed: ParsedReportBody = found
    ? {
        ...parseJsonValue(found.value, found.json, title),
        ...(found.rest ? { extraMarkdown: found.rest } : {}),
      }
    : { kind: "markdown", content: text };
  const truncation = mergeTruncation(parsed.truncation, truncated ? {} : undefined);
  return truncation ? { ...parsed, truncation } : parsed;
}

const INFORMAL_DELIVERY_LINE_RE = /^_?\(?\s*Informal delivery\b[^)\n]*\)?_?$/i;

/** Teammate messages carry instructions for the lead model; people see what they mean instead. */
function humanizeAgentMessage(
  item: InboxDeliveryItemMeta | undefined,
  text: string,
  t: TFunction,
): string {
  if (item?.kind !== "agent.message") return text;
  const key = "stream.inboxReport.messages";
  const approval =
    /^Subagent "[^"]+" \([^)]*\) requests approval for "([^"]+)"\. Decide as lead \(approve or deny\)\.$/.exec(
      text.trim(),
    );
  if (approval) return t(`${key}.approvalRequest`, { action: approval[1] });
  const content = text.replace(
    /\n\nReply via `write agent:\/\/[^`]+` to answer and unblock this agent\.\s*$/,
    "",
  );
  const peer = /^\[Intended (direct-fix )?for peer "([^"]+)" [^\n]*\]\n\n/.exec(content);
  if (!peer) return content;
  const note = t(`${key}.${peer[1] ? "fixForPeer" : "forPeer"}`, { name: peer[2] });
  return `${content.slice(peer[0].length)}\n\n${note}`;
}

/** Body of an inbox item as shown to people: notice text loses its advice to the lead model. */
export function parseReportItemBody(
  item: InboxDeliveryItemMeta | undefined,
  rawBody: string,
  t: TFunction = i18n.t.bind(i18n),
  language?: string,
): ParsedReportBody {
  const parsed = unwrapStructuredReportBody(humanizeAgentMessage(item, rawBody, t), item?.title);
  if (item?.kind !== "system.notice" || parsed.kind !== "markdown") return parsed;
  return {
    ...parsed,
    content: humanizeReportNoticeText(stripLeadInstructions(parsed.content), t, language),
  };
}

/**
 * Fallback for text recorded without a structured notice: turns verbose internal watch /
 * system messages into concise one-line summaries without leaking internal config keys or
 * repeating the agent name.
 */
export function humanizeReportNoticeText(
  text: string,
  t: TFunction = i18n.t.bind(i18n),
  language?: string,
): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  // 1-3. Context handoff, stall and external wait share the structured notice wording.
  const key = "stream.inboxReport.legacyText";
  const legacyNotice = parseLegacyNoticeText(trimmed);
  const described = legacyNotice && describeNotice(legacyNotice, { t, language });
  if (described) return described.line;

  // 4. Blocked sleep polling:
  // Blocked sleep polling (`sleep 30` >= 3s) in agent "foo".
  // Repeated sleep polling (attempt #3, `sleep 30` >= 3s) in agent "foo".
  const sleepMatch =
    /^(?:Blocked|Repeated) sleep polling\s*\(\s*(?:attempt\s+#\d+,\s*)?`?([^`)]+?)`?\s*>=\s*([^)]+)\)(?:\s+in agent\s+"[^"]+")?\.?/i.exec(
      trimmed,
    );
  if (sleepMatch) {
    const cmd = sleepMatch[1]!.trim();
    return t(`${key}.sleepBlocked`, { command: cmd });
  }

  // 5. Yield reply length exceeded:
  // Yield reply length (2257 chars) exceeds replyMaxChars (900). ...
  const replyLenMatch =
    /^Yield reply length\s*\(([\d,]+)\s*chars?\)\s*exceeds\s*replyMaxChars\s*\(([\d,]+)\)\.?/i.exec(
      trimmed,
    );
  if (replyLenMatch) {
    const actual = Number(replyLenMatch[1]!.replace(/,/g, "")).toLocaleString("en-US");
    const limit = Number(replyLenMatch[2]!.replace(/,/g, "")).toLocaleString("en-US");
    return t(`${key}.replyTooLong`, { actual, limit });
  }

  // 6. Turn aborted / interrupted:
  // Turn was aborted/interrupted (Request aborted).
  const abortMatch = /^Turn was aborted\/interrupted(?:\s*\(([^)]+)\))?\.?$/i.exec(trimmed);
  if (abortMatch) {
    const reason = abortMatch[1]?.trim();
    if (reason && !/^request aborted$/i.test(reason)) {
      return t(`${key}.turnInterruptedReason`, { reason });
    }
    return t(`${key}.turnInterrupted`);
  }

  // 7. Core restart recovery (agent activity, errors, lead notices).
  if (/^Resuming after Core restart$/i.test(trimmed)) {
    return t(`${key}.restartResumed`);
  }
  if (/^Interrupted by Core restart\b/i.test(trimmed)) {
    return t(`${key}.restartInterrupted`);
  }
  const restartRestoreDetailMatch =
    /^(?:(?:执行失败|Error)[:：]\s*)?Child session could not be restored after Core restart\s*\(([^)]+)\)/i.exec(
      trimmed,
    );
  if (restartRestoreDetailMatch) {
    const detail = restartRestoreDetailMatch[1] ?? "";
    return /role and permission restrictions/i.test(detail)
      ? t(`${key}.restoreFailedRole`)
      : t(`${key}.restoreFailedSession`);
  }
  if (
    /^(?:(?:执行失败|Error)[:：]\s*)?(Failed to restore after restart|Child session could not be restored after Core restart)\.?$/i.test(
      trimmed,
    )
  ) {
    return t(`${key}.restoreFailed`);
  }
  if (
    /^The following (subagents|agents) (were|have been) automatically resumed after (Core )?restart/i.test(
      trimmed,
    )
  ) {
    return t(`${key}.agentsResumed`);
  }

  // 8. Generic leading `Agent "name" ...` cleanup for other watch notices
  return trimmed.replace(/^Agent\s+"[^"]+"\s+/i, "");
}

/**
 * Extract a concise single-line preview for collapsed report rows.
 */
export function extractReportPreview(
  item: InboxDeliveryItemMeta | undefined,
  rawText: string,
  t: TFunction = i18n.t.bind(i18n),
  roleLabels?: RoleLabelLookup,
  language?: string,
): string {
  const notice = resolveItemNotice(item, { t, language, roleLabels });
  if (notice) return notice.line || (notice.title ?? "");
  const job = resolveJobReport(item, t);
  if (job) return job.preview;

  const rawBody = item?.body || stripDeliveryEnvelope(rawText).body || item?.summary || "";
  const parsed = unwrapStructuredReportBody(humanizeAgentMessage(item, rawBody, t), item?.title);
  const text =
    parsed.kind === "structured"
      ? parsed.primaryText || formatFieldsPreview(parsed.fields, t, roleLabels) || parsed.extraMarkdown
      : parsed.content;
  if (!text) return parsed.truncation ? t("stream.inboxReport.truncatedHint") : "";
  const content = item?.kind === "system.notice" ? stripLeadInstructions(text) : text;
  const firstLine =
    content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(
        (l) =>
          l.length > 0 &&
          !l.startsWith("```") &&
          !l.startsWith("## ") &&
          !l.startsWith("### ") &&
          !INFORMAL_DELIVERY_LINE_RE.test(l),
      ) ?? "";
  const unwrapped = firstLine.replace(/^_\((.*)\)_$/, "$1").trim();
  return humanizeReportNoticeText(unwrapped, t, language).slice(0, 140);
}

export type ReportStatusBucket = "completed" | "notice" | "error" | "running" | "other";

export function isReportNoticeItem(item: InboxDeliveryItemMeta): boolean {
  return item.kind === "system.notice" || item.kind === "agent.cc" || item.kind === "job.notify";
}

export function isReportItemReportedEarly(
  item: InboxDeliveryItemMeta,
  liveAgent?: {
    readonly status?: string;
    readonly reportedEarly?: boolean;
    readonly deliveryState?: string;
  },
): boolean {
  if (liveAgent?.deliveryState === "delivered") return false;
  if (liveAgent?.reportedEarly === false && liveAgent.status === "idle") {
    return false;
  }
  if (item.completed === true || item.deliveryState === "delivered" || item.reportedEarly === false) {
    return false;
  }
  if (item.reportedEarly === true || item.deliveryState === "reported_early") {
    return true;
  }
  if (liveAgent?.reportedEarly === true || liveAgent?.deliveryState === "reported_early") {
    return true;
  }
  return false;
}

/**
 * Resolve the effective status of a single inbox item.
 * System notices (e.g. watch alerts) must NOT inherit a later `expired` status
 * from the live agent record. Early-reported items stay in `reported_early`
 * until final delivery lands.
 */
export function resolveReportItemStatus(
  item: InboxDeliveryItemMeta,
  liveAgentStatus?: string,
  liveAgentMeta?: {
    readonly reportedEarly?: boolean;
    readonly deliveryState?: string;
  },
): string | undefined {
  if (item.stalled === true) {
    return "stalled";
  }
  // The status recorded with a keyword match is the job's at that moment, long outdated here.
  if (item.kind === "job.notify") return "notice";
  if (isReportNoticeItem(item)) {
    return item.status ?? "notice";
  }
  if (
    isReportItemReportedEarly(item, {
      status: liveAgentStatus,
      reportedEarly: liveAgentMeta?.reportedEarly,
      deliveryState: liveAgentMeta?.deliveryState,
    })
  ) {
    return "reported_early";
  }
  return item.status ?? liveAgentStatus;
}

export function classifyReportStatusBucket(
  item: InboxDeliveryItemMeta,
  effectiveStatus?: string,
): ReportStatusBucket {
  if (
    isReportNoticeItem(item) ||
    effectiveStatus === "notice" ||
    effectiveStatus === "stalled" ||
    effectiveStatus === "reported_early"
  ) {
    return "notice";
  }
  switch (effectiveStatus) {
    case "idle":
    case "completed":
    case "done":
    case "ok":
      return "completed";
    case "failed":
    case "error":
    case "aborted":
    case "killed":
    case "expired":
      return "error";
    case "running":
    case "queued":
    case "waiting_approval":
      return "running";
    default:
      return "other";
  }
}

export function isReportFailureOrInterruptStatus(status?: string): boolean {
  return (
    status === "aborted" ||
    status === "failed" ||
    status === "error" ||
    status === "killed" ||
    status === "expired"
  );
}

type ReasonCategory =
  | "user"
  | "restart"
  | "system"
  | "timeout"
  | "hardCap"
  | "disposed"
  | "rateLimit"
  | "network"
  | "killed"
  | "expired"
  | "failed"
  | "interrupted";

function classifyRawAgentReason(
  rawReason: string | undefined,
  status: string | undefined,
): ReasonCategory {
  const cleaned = (rawReason ?? "")
    .trim()
    .replace(/^Error:\s*/i, "")
    .replace(/^Turn was aborted\/interrupted\s*\(([^)]+)\)\.?$/i, "$1")
    .trim();
  const lower = cleaned.toLowerCase();
  if (
    lower === "user" ||
    lower === "user_stopped" ||
    lower === "user_abort" ||
    /stopped by user|aborted by user|cancelled by user/i.test(cleaned)
  ) {
    return "user";
  }
  if (
    lower === "restart" ||
    lower === "core_restart" ||
    /server restart|core restart|process restart|restore after restart/i.test(cleaned)
  ) {
    return "restart";
  }
  if (
    lower === "system" ||
    lower === "system_abort" ||
    /aborted by system|interrupted by system/i.test(cleaned)
  ) {
    return "system";
  }
  if (/^(?:timeout|stall|stalled)$/.test(lower) || /timed?\s*out|stall(?:ed)?|no activity/i.test(cleaned)) {
    return "timeout";
  }
  if (/^hard_?cap$/.test(lower) || /hard request cap|request budget|step limit/i.test(cleaned)) {
    return "hardCap";
  }
  if (/session\s+"[^"]+"\s+is\s+disposed/i.test(cleaned) || lower === "disposed") {
    return "disposed";
  }
  if (/rate\s*limit|too many requests|\b429\b|quota|insufficient/i.test(cleaned)) {
    return "rateLimit";
  }
  if (/econnreset|etimedout|enotfound|fetch failed|network|socket hang up/i.test(cleaned)) {
    return "network";
  }
  if (status === "killed") return "killed";
  if (status === "expired") return "expired";
  if (status === "failed" || status === "error") return "failed";
  return "interrupted";
}

/**
 * Maps a raw runtime/abort/error string to a localized end-user reason via i18n
 * (`agentHub.reason.*`). Unrecognized raw text is never shown verbatim;
 * callers put the raw string in a tooltip or log instead.
 */
export function formatAgentFailureReason(
  rawReason: string | undefined,
  status: string | undefined,
  t: TFunction,
): string {
  return t(`agentHub.reason.${classifyRawAgentReason(rawReason, status)}`);
}

/**
 * Localized reason for an agent / inbox item: who ended it and why when recorded, then
 * the Core `reasonCode` (+ `reasonParams`), then classifying the raw error for older records.
 * Returns `undefined` when there is nothing to explain (formal completion).
 */
export function formatAgentReason(
  t: TFunction,
  input: {
    readonly reasonCode?: string;
    readonly reasonParams?: { readonly minutes?: number; readonly error?: string };
    readonly status?: string;
    readonly error?: string;
    readonly termination?: AgentTerminationView;
  },
): string | undefined {
  const terminated = formatAgentTermination(t, input);
  if (terminated) return terminated;
  if (input.reasonCode === "aborted" || input.reasonCode === "failed") {
    return formatAgentFailureReason(
      input.reasonParams?.error ?? input.error,
      input.reasonCode,
      t,
    );
  }
  if (input.reasonCode) {
    const key = `agentHub.reasonCode.${input.reasonCode}`;
    return t(key, { minutes: input.reasonParams?.minutes ?? 0, defaultValue: "" }) || undefined;
  }
  if (isReportFailureOrInterruptStatus(input.status)) {
    return formatAgentFailureReason(input.error, input.status, t);
  }
  return undefined;
}

/** Format a timestamp as 24-hour HH:MM (e.g. "11:20"). */
export function formatDispatchClockHHMM(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Format active teammate names list for `waiting_agents` status copy (i18n, plural-aware). */
export function formatWaitingAgentsList(
  names: readonly string[],
  t: TFunction,
  maxVisible = 3,
): string {
  const clean = names.map((n) => n.trim()).filter(Boolean);
  if (clean.length === 0) return "";
  const sep = t("agentHub.waitingList.separator");
  if (clean.length <= maxVisible) {
    return clean.join(sep);
  }
  return t("agentHub.waitingList.more", {
    names: clean.slice(0, maxVisible).join(sep),
    count: clean.length,
    rest: clean.length - maxVisible,
  });
}

export interface GroupedInboxReport {
  readonly key: string;
  readonly primary: InboxDeliveryItemMeta;
  readonly items: readonly InboxDeliveryItemMeta[];
  readonly secondaryItems: readonly InboxDeliveryItemMeta[];
  readonly noticeCount: number;
}

function getReportGroupKey(item: InboxDeliveryItemMeta): string {
  if (item.agentId) return `agent:${item.agentId}`;
  if (item.kind.startsWith("agent.") && item.sourceId) {
    return `agent:${item.sourceId}`;
  }
  if (item.kind.startsWith("job.") && item.sourceId) return `job:${item.sourceId}`;
  if (item.kind === "system.notice" && item.sourceId) {
    return `source:${item.sourceId}`;
  }
  return `item:${item.id}`;
}

/**
 * Group merged inbox items by member/source while preserving first-seen order.
 * Within each group, prefers the latest non-notice delivery as the primary item.
 */
export function groupInboxReportItems(
  items: readonly InboxDeliveryItemMeta[],
): readonly GroupedInboxReport[] {
  const buckets = new Map<string, InboxDeliveryItemMeta[]>();
  const order: string[] = [];

  for (const item of items) {
    const key = getReportGroupKey(item);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push(key);
    }
    list.push(item);
  }

  return order.map((key) => {
    const groupItems = buckets.get(key)!;
    // Prefer the latest non-notice item (e.g. final agent delivery) as primary
    let primaryIndex = -1;
    for (let i = groupItems.length - 1; i >= 0; i--) {
      if (!isReportNoticeItem(groupItems[i]!)) {
        primaryIndex = i;
        break;
      }
    }
    if (primaryIndex === -1) {
      primaryIndex = groupItems.length - 1;
    }
    const primary = groupItems[primaryIndex]!;
    const secondaryItems = groupItems.filter((_, idx) => idx !== primaryIndex);
    const noticeCount = secondaryItems.filter(isReportNoticeItem).length;
    return {
      key,
      primary,
      items: groupItems,
      secondaryItems,
      noticeCount,
    };
  });
}

const AGENT_URI_RE = /^(?:agent|history):\/\/([a-zA-Z0-9_-]{3,})$/i;
const BARE_AGENT_ID_RE = /^agent_[a-zA-Z0-9]{6,}$/;

/**
 * Recognizes subagent references in inline code or markdown links:
 * - `agent://agent_92e5ac0f`
 * - `history://agent_92e5ac0f`
 * - `agent_92e5ac0f`
 */
export function parseInlineAgentRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes(" ")) return null;
  const uriMatch = AGENT_URI_RE.exec(trimmed);
  if (uriMatch) return uriMatch[1]!;
  if (BARE_AGENT_ID_RE.test(trimmed)) return trimmed;
  return null;
}
