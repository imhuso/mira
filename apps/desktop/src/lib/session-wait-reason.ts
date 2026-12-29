import type { AttentionItem, AttentionKind } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { intentKeyForKind, parseMergeApprovalDetail } from "./approval-display.ts";
import { classifyTool } from "./tool-display.ts";

/** Most urgent first; kinds not listed rank last and read as a generic notice. */
const KIND_PRIORITY: readonly AttentionKind[] = [
  "approval",
  "ask",
  "unattended-blocker",
  "stalled",
  "agent-attention",
  "failed",
  "automation-error",
  "outcome",
];

const KIND_LABEL: Partial<Record<AttentionKind, string>> = {
  approval: "sidebar.wait.approval",
  ask: "sidebar.wait.answer",
  "unattended-blocker": "sidebar.wait.answer",
  stalled: "sidebar.wait.stalled",
  "agent-attention": "sidebar.wait.subagent",
  failed: "sidebar.wait.failed",
  "automation-error": "sidebar.wait.automationFailed",
  outcome: "sidebar.wait.input",
};

export function groupAttentionBySession(
  items: readonly AttentionItem[],
): ReadonlyMap<string, readonly AttentionItem[]> {
  const bySession = new Map<string, AttentionItem[]>();
  for (const item of items) {
    if (!item.sessionId) continue;
    const list = bySession.get(item.sessionId);
    if (list) list.push(item);
    else bySession.set(item.sessionId, [item]);
  }
  return bySession;
}

function parseDetail(detail: string | undefined): unknown {
  if (!detail?.startsWith("{")) return undefined;
  try {
    return JSON.parse(detail);
  } catch {
    return undefined;
  }
}

/** Names what an approval is for the way its card does, never the command or path itself. */
function approvalObject(item: AttentionItem, t: TFunction): string | undefined {
  const detail = parseDetail(item.detail);
  const merge = parseMergeApprovalDetail(detail);
  if (merge) return t("approval.merge.title", { number: merge.prNumber });
  const toolName = (detail as { readonly toolName?: unknown } | undefined)?.toolName;
  const hasToolName = typeof toolName === "string" && toolName.trim() !== "";
  const name = hasToolName ? toolName.trim() : item.subject?.trim();
  if (!name) return undefined;
  const { kind } = classifyTool(name);
  // Without a tool call behind it, the action is already a sentence of its own.
  if (!hasToolName && (/\s/.test(name) || kind === "other")) return name;
  return t(intentKeyForKind(kind), { name });
}

function stalledObject(item: AttentionItem, t: TFunction): string | undefined {
  const detail = parseDetail(item.detail) as
    | { readonly minutes?: unknown; readonly toolName?: unknown }
    | undefined;
  const minutes =
    typeof detail?.minutes === "number" &&
    Number.isFinite(detail.minutes) &&
    detail.minutes > 0
      ? detail.minutes
      : undefined;
  const toolRaw =
    typeof detail?.toolName === "string" && detail.toolName.trim() !== ""
      ? detail.toolName.trim()
      : item.subject?.replace(/\s+/g, " ").trim();
  const tool = toolRaw || undefined;
  if (minutes !== undefined && tool) {
    return t("sidebar.wait.stalledForTool", { minutes, tool });
  }
  if (minutes !== undefined) {
    return t("sidebar.wait.stalledFor", { minutes });
  }
  return tool;
}

/**
 * The one-line reason a thread waits for the user, or `undefined` when nothing is pending.
 * Built from the item's kind and structured fields; titles and summaries are not shown.
 */
export function describeWaitReason(
  items: readonly AttentionItem[],
  t: TFunction,
): string | undefined {
  let top: AttentionItem | undefined;
  let topRank = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const index = KIND_PRIORITY.indexOf(item.kind);
    const rank = index < 0 ? KIND_PRIORITY.length : index;
    if (rank < topRank) {
      top = item;
      topRank = rank;
    }
  }
  if (!top) return undefined;
  const label = t(KIND_LABEL[top.kind] ?? "sidebar.wait.other");
  const object =
    top.kind === "approval"
      ? approvalObject(top, t)
      : top.kind === "stalled"
        ? stalledObject(top, t)
        : KIND_LABEL[top.kind]
          ? top.subject?.replace(/\s+/g, " ").trim()
          : undefined;
  const text = object ? t("sidebar.wait.withObject", { label, object }) : label;
  return items.length > 1 ? t("sidebar.wait.multiple", { count: items.length, text }) : text;
}

export function sameItems(
  a: readonly AttentionItem[] | undefined,
  b: readonly AttentionItem[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((item, i) => item === b[i]);
}
