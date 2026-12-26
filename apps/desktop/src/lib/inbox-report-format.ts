import { formatTokenCount } from "@mira/ui-api";
import type { TFunction } from "i18next";
import type { InboxDeliveryItemMeta } from "../store/session/types.ts";
import { formatAgentTermination, type AgentTerminationView } from "./agent-reasons.ts";

export interface StructuredField {
  readonly key: string;
  readonly value: string;
  readonly items?: readonly string[];
  readonly tone?: "default" | "warning" | "danger";
}

export type ParsedReportBody =
  | {
      readonly kind: "structured";
      readonly primaryText?: string;
      readonly fields: readonly StructuredField[];
      readonly extraMarkdown?: string;
      readonly rawJson: string;
    }
  | {
      readonly kind: "markdown";
      readonly content: string;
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

export function formatDurationMs(durationMs?: number): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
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

const PRIMARY_JSON_KEYS = ["summary", "result", "output", "message", "error"] as const;

const HIDDEN_JSON_KEYS = new Set(["informalDelivery", "reportedEarly"]);

const FIELD_LABELS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  summary: { zh: "摘要", en: "Summary" },
  result: { zh: "结果", en: "Result" },
  output: { zh: "输出", en: "Output" },
  message: { zh: "说明", en: "Message" },
  blocked_reason: { zh: "阻塞原因", en: "Blocked reason" },
  blockedreason: { zh: "阻塞原因", en: "Blocked reason" },
  blocker: { zh: "阻塞项", en: "Blocker" },
  blockers: { zh: "阻塞项", en: "Blockers" },
  error: { zh: "错误", en: "Error" },
  errors: { zh: "错误", en: "Errors" },
  warning: { zh: "注意事项", en: "Warning" },
  warnings: { zh: "注意事项", en: "Warnings" },
  issue: { zh: "问题", en: "Issue" },
  issues: { zh: "发现的问题", en: "Issues" },
  next_steps: { zh: "后续建议", en: "Next steps" },
  nextsteps: { zh: "后续建议", en: "Next steps" },
  recommendation: { zh: "建议", en: "Recommendation" },
  recommendations: { zh: "建议", en: "Recommendations" },
  findings: { zh: "核查发现", en: "Findings" },
  files: { zh: "相关文件", en: "Files" },
  changed_files: { zh: "变更文件", en: "Changed files" },
  changedfiles: { zh: "变更文件", en: "Changed files" },
  decisions: { zh: "决策说明", en: "Decisions" },
  details: { zh: "详细说明", en: "Details" },
  notes: { zh: "补充说明", en: "Notes" },
  status: { zh: "状态", en: "Status" },
  tests: { zh: "测试结果", en: "Tests" },
  test_results: { zh: "测试结果", en: "Test results" },
  testresults: { zh: "测试结果", en: "Test results" },
  exitcode: { zh: "退出码", en: "Exit code" },
  exit_code: { zh: "退出码", en: "Exit code" },
};

const WARNING_FIELD_KEYS = new Set([
  "blocked_reason",
  "blockedreason",
  "blocker",
  "blockers",
  "warning",
  "warnings",
  "issue",
  "issues",
]);

const DANGER_FIELD_KEYS = new Set(["error", "errors"]);

/**
 * Convert technical yield field names (e.g. `blocked_reason`, `nextSteps`)
 * into friendly, non-technical labels in Chinese or English.
 */
export function formatHumanFieldLabel(key: string, isZh: boolean): string {
  const normalized = key.trim().toLowerCase();
  const compact = normalized.replace(/[\s-]+/g, "_");
  const entry = FIELD_LABELS[compact] ?? FIELD_LABELS[normalized.replace(/[_\s-]+/g, "")];
  if (entry) return isZh ? entry.zh : entry.en;
  // Convert camelCase / snake_case into readable words
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : key;
}

function getFieldTone(key: string): "default" | "warning" | "danger" {
  const compact = key
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (DANGER_FIELD_KEYS.has(compact)) return "danger";
  if (WARNING_FIELD_KEYS.has(compact)) return "warning";
  return "default";
}

function formatScalarValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => {
        const str = formatScalarValue(v);
        return str ? `${k}: ${str}` : "";
      })
      .filter(Boolean);
    return entries.join(" · ");
  }
  return JSON.stringify(value);
}

function buildStructuredFields(rec: Record<string, unknown>): {
  readonly primaryText?: string;
  readonly fields: readonly StructuredField[];
} {
  let primaryKey: string | undefined;
  let primaryText: string | undefined;
  for (const key of PRIMARY_JSON_KEYS) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) {
      primaryKey = key;
      primaryText = val.trim();
      break;
    }
  }

  const fields: StructuredField[] = [];
  for (const [key, val] of Object.entries(rec)) {
    if (key === primaryKey || HIDDEN_JSON_KEYS.has(key)) continue;
    if (val === null || val === undefined) continue;
    const tone = getFieldTone(key);
    if (Array.isArray(val)) {
      const items = val.map((item) => formatScalarValue(item)).filter(Boolean);
      if (items.length === 0) continue;
      fields.push({
        key,
        value: items.join(", "),
        ...(items.length > 1 ? { items } : {}),
        ...(tone !== "default" ? { tone } : {}),
      });
      continue;
    }
    const formatted = formatScalarValue(val);
    if (!formatted) continue;
    fields.push({
      key,
      value: formatted,
      ...(tone !== "default" ? { tone } : {}),
    });
  }

  return {
    ...(primaryText ? { primaryText } : {}),
    fields,
  };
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
  if (typeof yieldData === "object" && !Array.isArray(yieldData)) {
    const rec = yieldData as Record<string, unknown>;
    const { primaryText, fields } = buildStructuredFields(rec);
    if (primaryText || fields.length > 0) {
      return {
        kind: "structured",
        ...(primaryText ? { primaryText } : {}),
        fields,
        rawJson: JSON.stringify(rec, null, 2),
      };
    }
    return null;
  }
  if (Array.isArray(yieldData)) {
    const items = yieldData.map((v) => formatScalarValue(v)).filter(Boolean);
    if (items.length === 0) return null;
    return {
      kind: "markdown",
      content: items.map((item) => `- ${item}`).join("\n"),
    };
  }
  return { kind: "markdown", content: String(yieldData) };
}

/**
 * Unwraps JSON-wrapped subagent yield payloads (e.g. ```` ```json\n{"summary": "..."}\n``` ````)
 * into clean human-readable primary text + optional secondary fields.
 */
export function unwrapStructuredReportBody(rawBody: string): ParsedReportBody {
  const cleanedLines = rawBody.trim().split(/\r?\n/);
  while (cleanedLines.length > 0 && INFORMAL_DELIVERY_LINE_RE.test(cleanedLines[0]!.trim())) {
    cleanedLines.shift();
    while (cleanedLines.length > 0 && cleanedLines[0]!.trim() === "") {
      cleanedLines.shift();
    }
  }
  const trimmed = cleanedLines.join("\n").trim();
  if (!trimmed) {
    return { kind: "markdown", content: "" };
  }

  let jsonCandidate: string | undefined;
  let extraMarkdown: string | undefined;

  const fenceMatch = /^```(?:json)?\s*\n([\s\S]*?)\n```(?:\s*\n([\s\S]*))?$/i.exec(trimmed);
  if (fenceMatch) {
    jsonCandidate = fenceMatch[1]!.trim();
    const tail = fenceMatch[2]?.trim();
    if (tail) extraMarkdown = tail;
  } else if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    jsonCandidate = trimmed;
  }

  if (jsonCandidate?.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(jsonCandidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const { primaryText, fields } = buildStructuredFields(rec);
        if (primaryText || fields.length > 0) {
          return {
            kind: "structured",
            ...(primaryText ? { primaryText } : {}),
            fields,
            ...(extraMarkdown ? { extraMarkdown } : {}),
            rawJson: jsonCandidate,
          };
        }
      }
    } catch {
      // Not valid JSON — fall back to standard markdown rendering
    }
  }

  return { kind: "markdown", content: trimmed };
}

const INFORMAL_DELIVERY_LINE_RE = /^_?\(?\s*Informal delivery\b[^)\n]*\)?_?$/i;

function formatTokenUsageLabel(raw: string): string {
  const trimmed = raw.trim();
  const tokensMatch = /^([\d,]+)\s*tokens?$/i.exec(trimmed);
  if (tokensMatch) {
    return `${formatTokenCount(Number(tokensMatch[1]!.replace(/,/g, "")))} tokens`;
  }
  return trimmed;
}

/**
 * Translate verbose internal watch / system notice messages into concise,
 * user-friendly one-line summaries without leaking internal config keys or
 * repeating the agent name.
 */
export function humanizeReportNoticeText(text: string, isZh: boolean): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  // 1. Context handoff threshold notice:
  // Agent "foo" reached 4943282 tokens context usage (handoffNoticeAt=95000 tokens).
  const handoffMatch =
    /^Agent\s+"[^"]+"\s+reached\s+(.+?)\s+context usage\s+\(handoffNoticeAt=(.+?)\)\.?$/i.exec(
      trimmed,
    );
  if (handoffMatch) {
    const usage = formatTokenUsageLabel(handoffMatch[1]!);
    const threshold = formatTokenUsageLabel(handoffMatch[2]!);
    return isZh
      ? `上下文已达 ${usage}（提醒阈值 ${threshold}）`
      : `Context reached ${usage} (threshold ${threshold})`;
  }

  // 2. Stall / inactivity notice:
  // Agent "foo" has had no activity for 16m (stallMinutes=15m).
  const stallMatch =
    /^Agent\s+"[^"]+"\s+has had no activity for\s+([^\s(]+)\s+\(stallMinutes=([^)]+)\)\.?$/i.exec(
      trimmed,
    );
  if (stallMatch) {
    const elapsed = stallMatch[1]!;
    const limit = stallMatch[2]!;
    return isZh
      ? `已 ${elapsed} 无活动（超时阈值 ${limit}）`
      : `No activity for ${elapsed} (limit ${limit})`;
  }

  // 3. External wait notice:
  // Agent "foo" has been waiting for approval/external input for 12m (limit 10m).
  const extWaitMatch =
    /^Agent\s+"[^"]+"\s+has been waiting for approval\/external input for\s+([^\s(]+)\s+\(limit\s+([^)]+)\)\.?$/i.exec(
      trimmed,
    );
  if (extWaitMatch) {
    const elapsed = extWaitMatch[1]!;
    const limit = extWaitMatch[2]!;
    return isZh
      ? `等待审批/外部输入已达 ${elapsed}（上限 ${limit}）`
      : `Waiting for input for ${elapsed} (limit ${limit})`;
  }

  // 4. Blocked sleep polling:
  // Blocked sleep polling (`sleep 30` >= 3s) in agent "foo".
  // Repeated sleep polling (attempt #3, `sleep 30` >= 3s) in agent "foo".
  const sleepMatch =
    /^(?:Blocked|Repeated) sleep polling\s*\(\s*(?:attempt\s+#\d+,\s*)?`?([^`)]+?)`?\s*>=\s*([^)]+)\)(?:\s+in agent\s+"[^"]+")?\.?/i.exec(
      trimmed,
    );
  if (sleepMatch) {
    const cmd = sleepMatch[1]!.trim();
    return isZh ? `已拦截轮询等待（${cmd}）` : `Blocked sleep polling (${cmd})`;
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
    return isZh
      ? `回复超长（${actual} 字，上限 ${limit}）`
      : `Reply too long (${actual} chars, limit ${limit})`;
  }

  // 6. Turn aborted / interrupted:
  // Turn was aborted/interrupted (Request aborted).
  const abortMatch = /^Turn was aborted\/interrupted(?:\s*\(([^)]+)\))?\.?$/i.exec(trimmed);
  if (abortMatch) {
    const reason = abortMatch[1]?.trim();
    if (reason && !/^request aborted$/i.test(reason)) {
      return isZh ? `执行已中止（${reason}）` : `Turn interrupted (${reason})`;
    }
    return isZh ? "执行已中止" : "Turn interrupted";
  }

  // 7. Core restart recovery (agent activity, errors, lead notices).
  if (/^Resuming after Core restart$/i.test(trimmed)) {
    return isZh ? "重启后已自动恢复，继续执行中" : "Resumed after restart";
  }
  if (/^Interrupted by Core restart\b/i.test(trimmed)) {
    return isZh ? "已被重启中断，未自动恢复" : "Interrupted by restart, not resumed";
  }
  const restartRestoreDetailMatch =
    /^(?:(?:执行失败|Error)[:：]\s*)?Child session could not be restored after Core restart\s*\(([^)]+)\)/i.exec(
      trimmed,
    );
  if (restartRestoreDetailMatch) {
    const detail = restartRestoreDetailMatch[1] ?? "";
    if (/role and permission restrictions/i.test(detail)) {
      return isZh
        ? "重启后未能恢复（缺少角色与权限限制），请先检查是否已有部分改动再重新派发"
        : "Could not restore after restart (role and permission restrictions missing); check for partial changes before re-dispatching";
    }
    return isZh
      ? "重启后未能恢复（会话记录缺失），请先检查是否已有部分改动再重新派发"
      : "Could not restore after restart (session record missing); check for partial changes before re-dispatching";
  }
  if (
    /^(?:(?:执行失败|Error)[:：]\s*)?(Failed to restore after restart|Child session could not be restored after Core restart)\.?$/i.test(
      trimmed,
    )
  ) {
    return isZh
      ? "重启后未能恢复，请先检查是否已有部分改动再重新派发"
      : "Could not restore after restart; check for partial changes before re-dispatching";
  }
  if (
    /^The following (subagents|agents) (were|have been) automatically resumed after (Core )?restart/i.test(
      trimmed,
    )
  ) {
    return isZh ? "重启后已自动恢复进行中的队员" : "In-progress agents resumed after restart";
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
  isZh = false,
): string {
  const rawBody = item?.body ?? stripDeliveryEnvelope(rawText).body;
  const parsed = unwrapStructuredReportBody(rawBody);
  if (parsed.kind === "structured") {
    const text = parsed.primaryText ?? parsed.fields.map((f) => `${f.key}: ${f.value}`).join(" · ");
    const firstLine =
      text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !INFORMAL_DELIVERY_LINE_RE.test(l)) ?? "";
    return humanizeReportNoticeText(firstLine, isZh).slice(0, 140);
  }

  const candidate = parsed.content || item?.summary || "";
  const firstLine =
    candidate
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
  return humanizeReportNoticeText(unwrapped, isZh).slice(0, 140);
}

export type ReportStatusBucket = "completed" | "notice" | "error" | "running" | "other";

export function isReportNoticeItem(item: InboxDeliveryItemMeta): boolean {
  return item.kind === "system.notice" || item.kind === "agent.cc";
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
