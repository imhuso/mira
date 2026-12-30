import type { LocalizedText, ToolDisplayMetadata } from "@mira/tool-api";
import type { TFunction } from "i18next";
import { classifyTool, type ToolKind } from "../../lib/tool-display.ts";
import {
  humanizeIdentifier,
} from "../../lib/tool-presentation.ts";
import { resolveLocalizedText } from "../../lib/localized-text.ts";

export interface EffectiveToolItem {
  readonly name: string;
  readonly source: "core" | "runtime" | "mcp" | "plugin";
  readonly providerId: string;
  readonly enabled: boolean;
  readonly variant?: string;
  readonly title?: string;
  readonly description?: string;
  readonly display?: ToolDisplayMetadata;
}

export interface LspServerStatusItem {
  readonly id: string;
  readonly label: string;
  readonly languageId: string;
  readonly extensions: readonly string[];
  readonly source: "core" | "plugin" | "config";
  readonly status: "running" | "idle" | "not-installed";
  readonly activeWorkspaces: number;
}

export interface CompactLspLanguageItem {
  readonly key: string;
  readonly shortLabel: string;
  readonly serverLabel: string;
  readonly extensions: readonly string[];
  readonly status: "running" | "idle" | "not-installed";
  readonly activeWorkspaces: number;
}

/**
 * Primary coding & verification tools shown directly in the Core Tools grid,
 * in a predictable, task-oriented order (`file/search` -> `exec/analysis/web`).
 */
export const CORE_CODING_TOOL_ORDER: readonly string[] = [
  "read",
  "edit",
  "write",
  "grep",
  "glob",
  "bash",
  "eval",
  "lsp",
  "ast_edit",
  "debug",
  "browser",
  "web_fetch",
  "web_search",
];

const CORE_CODING_TOOL_SET = new Set<string>(CORE_CODING_TOOL_ORDER);

const SYSTEM_TOOL_ORDER: readonly string[] = [
  "task",
  "wait",
  "yield",
  "stop_work",
  "team_mode",
  "todo",
  "ask",
  "report_outcome",
  "mcp_sign_in",
  "select_model",
  "unattended_mode",
  "unattended_log",
  "automation",
  "retain",
  "recall",
  "reflect",
  "issue_claim",
  "github_issue_overlap",
];

const KNOWN_CATALOG_KEYS = new Set<string>([
  ...CORE_CODING_TOOL_ORDER,
  ...SYSTEM_TOOL_ORDER,
]);

const TOOL_KIND_OVERRIDES: Readonly<Record<string, ToolKind>> = {
  lsp: "search",
  ast_edit: "edit",
  debug: "bash",
  browser: "web",
  web_fetch: "web",
  web_search: "web",
  eval: "bash",
  task: "subagent",
  wait: "subagent",
  yield: "subagent",
  stop_work: "subagent",
  team_mode: "subagent",
};

export interface PresentedSettingTool {
  readonly item: EffectiveToolItem;
  readonly kind: ToolKind;
  readonly title: string;
  readonly summary: string;
  readonly isPrimaryCore: boolean;
}

function cleanFallbackDescription(raw?: string): string {
  if (!raw) return "";
  const first =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (!first) return "";
  const plain = first.replace(/`([^`]+)`/g, "$1").replace(/\s+/g, " ").trim();
  const match = /^(.+?[。！？.!?])(?:\s|$)/.exec(plain);
  const short = match ? match[1]!.trim() : plain;
  return short.length > 96 ? `${short.slice(0, 93).trimEnd()}…` : short;
}

export function presentToolForSettings(
  item: EffectiveToolItem,
  t: TFunction,
  locale: string,
): PresentedSettingTool {
  const key = item.name.trim();
  const lower = key.toLowerCase();
  const hasCatalog = KNOWN_CATALOG_KEYS.has(lower);

  const title = hasCatalog
    ? t(`settings.toolsView.catalog.${lower}.title`)
    : (resolveLocalizedText(item.display?.title as LocalizedText | undefined, locale) ??
      (item.title?.trim() || humanizeIdentifier(key)));

  const summary = hasCatalog
    ? t(`settings.toolsView.catalog.${lower}.desc`)
    : cleanFallbackDescription(item.description);

  const kind = TOOL_KIND_OVERRIDES[lower] ?? classifyTool(key).kind;
  const isPrimaryCore = CORE_CODING_TOOL_SET.has(lower);

  return {
    item,
    kind,
    title,
    summary,
    isPrimaryCore,
  };
}

export function partitionSettingsTools(
  tools: readonly EffectiveToolItem[],
  t: TFunction,
  locale: string,
): {
  readonly coreTools: readonly PresentedSettingTool[];
  readonly secondaryTools: readonly PresentedSettingTool[];
} {
  const presented = tools.map((item) => presentToolForSettings(item, t, locale));

  const coreOrderMap = new Map(
    CORE_CODING_TOOL_ORDER.map((name, idx) => [name, idx]),
  );
  const sysOrderMap = new Map(
    SYSTEM_TOOL_ORDER.map((name, idx) => [name, idx]),
  );

  const coreTools = presented
    .filter((p) => p.isPrimaryCore)
    .sort(
      (a, b) =>
        (coreOrderMap.get(a.item.name.toLowerCase()) ?? 999) -
        (coreOrderMap.get(b.item.name.toLowerCase()) ?? 999),
    );

  const secondaryTools = presented
    .filter((p) => !p.isPrimaryCore)
    .sort((a, b) => {
      // Surface disabled tools first so users immediately spot turned-off capabilities
      if (a.item.enabled !== b.item.enabled) {
        return a.item.enabled ? 1 : -1;
      }
      const ia = sysOrderMap.get(a.item.name.toLowerCase());
      const ib = sysOrderMap.get(b.item.name.toLowerCase());
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.title.localeCompare(b.title);
    });

  return { coreTools, secondaryTools };
}

const LANGUAGE_SHORT_LABELS: Readonly<Record<string, string>> = {
  typescript: "TypeScript / JS",
  javascript: "JavaScript",
  rust: "Rust",
  python: "Python",
  go: "Go",
};

const LSP_STATUS_RANK: Readonly<
  Record<LspServerStatusItem["status"], number>
> = {
  running: 3,
  idle: 2,
  "not-installed": 1,
};

/**
 * Collapses duplicate fallback language servers for the same built-in language
 * (e.g. `basedpyright` + `pyright` for Python) into a single scannable pill,
 * keeping whichever candidate is active or installed.
 */
export function compactLspServers(
  servers: readonly LspServerStatusItem[],
): readonly CompactLspLanguageItem[] {
  const byGroup = new Map<
    string,
    {
      best: LspServerStatusItem;
      labels: string[];
      extensions: Set<string>;
      activeWorkspaces: number;
    }
  >();

  for (const srv of servers) {
    const groupKey =
      srv.source === "core" ? `lang:${srv.languageId}` : `srv:${srv.id}`;
    const existing = byGroup.get(groupKey);
    if (!existing) {
      byGroup.set(groupKey, {
        best: srv,
        labels: [srv.label],
        extensions: new Set(srv.extensions),
        activeWorkspaces: srv.activeWorkspaces,
      });
      continue;
    }
    if (!existing.labels.includes(srv.label)) {
      existing.labels.push(srv.label);
    }
    for (const ext of srv.extensions) {
      existing.extensions.add(ext);
    }
    existing.activeWorkspaces += srv.activeWorkspaces;
    if (LSP_STATUS_RANK[srv.status] > LSP_STATUS_RANK[existing.best.status]) {
      existing.best = srv;
    }
  }

  return Array.from(byGroup.entries()).map(([key, entry]) => {
    const { best } = entry;
    const shortLabel =
      best.source === "core"
        ? (LANGUAGE_SHORT_LABELS[best.languageId] ?? best.label)
        : best.label;
    const serverLabel =
      best.status === "not-installed" && entry.labels.length > 1
        ? entry.labels.join(" / ")
        : best.label;
    return {
      key,
      shortLabel,
      serverLabel,
      extensions: Array.from(entry.extensions),
      status: best.status,
      activeWorkspaces: entry.activeWorkspaces,
    };
  });
}
