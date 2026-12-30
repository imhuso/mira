import {
  classifyTool,
  extractReadImage,
  extractToolFileTarget,
  type ReadImageInfo,
  type ToolFileTarget,
} from "../../lib/tool-display.ts";
import type { ToolCallItem } from "../../store/session-store.ts";

export function formatLineRangeTag(target: ToolFileTarget): string | null {
  if (target.startLine === undefined) return null;
  if (target.endLine !== undefined && target.endLine > target.startLine) {
    return `#L${target.startLine}-${target.endLine}`;
  }
  return `#L${target.startLine}`;
}

export function compactSingleLine(raw: string | null): string | null {
  if (!raw) return null;
  const collapsed = raw.replace(/\s*\n+\s*/g, " ↵ ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

/** The image a finished `read` step returned, if any. */
export function resolveReadImage(tool: ToolCallItem): ReadImageInfo | null {
  if (tool.status === "running" || tool.status === "error" || tool.error) return null;
  return classifyTool(tool.name).kind === "read" ? extractReadImage(tool.output) : null;
}

export function shortenDisambiguatingDir(dirName: string): string {
  const parts = dirName.split("/").filter(Boolean);
  if (parts.length <= 2) return dirName;
  return parts.slice(-2).join("/");
}

export type WorkSummaryKind = "edit" | "bash" | "web" | "search" | "read" | "other";

const SUMMARY_ORDER = ["edit", "bash", "web", "search", "read"] as const;
const MAX_SUMMARY_PARTS = 3;

/**
 * Counts what a settled run did, most relevant first; edits and reads count
 * distinct files. Subagent calls are left out because their cards stay visible.
 */
export function summarizeWork(
  tools: readonly ToolCallItem[],
  cwd?: string,
): readonly { readonly kind: WorkSummaryKind; readonly count: number }[] {
  const seen = new Map<WorkSummaryKind, Set<string>>();
  const add = (kind: WorkSummaryKind, key: string) => {
    seen.set(kind, (seen.get(kind) ?? new Set()).add(key));
  };
  for (const tool of tools) {
    const target = extractToolFileTarget(tool.name, tool.input, cwd, tool.output);
    const kind = target?.kind ?? classifyTool(tool.name).kind;
    if (kind === "subagent") continue;
    if (kind === "edit" || kind === "write" || kind === "delete") {
      add("edit", target?.rawPath ?? tool.id);
    } else if (kind === "read") {
      add("read", target?.rawPath ?? tool.id);
    } else if (kind === "search" || kind === "glob") {
      add("search", tool.id);
    } else if (kind === "bash" || kind === "web") {
      add(kind, tool.id);
    } else {
      add("other", tool.id);
    }
  }
  const parts = SUMMARY_ORDER.flatMap((kind) => {
    const count = seen.get(kind)?.size ?? 0;
    return count > 0 ? [{ kind, count }] : [];
  });
  const shown: { kind: WorkSummaryKind; count: number }[] = parts.slice(0, MAX_SUMMARY_PARTS);
  const rest =
    (seen.get("other")?.size ?? 0) +
    parts.slice(MAX_SUMMARY_PARTS).reduce((sum, part) => sum + part.count, 0);
  if (rest > 0) shown.push({ kind: "other", count: rest });
  return shown;
}
