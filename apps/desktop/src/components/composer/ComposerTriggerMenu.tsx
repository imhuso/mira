import type { PathCompletionItem, SlashCommandEntry } from "@mira/ui-api";
import {
  ArrowLeft,
  Blocks,
  BookOpen,
  BookText,
  ChevronsDownUp,
  ChevronRight,
  ClipboardList,
  Database,
  FileDiff,
  Folder,
  FolderDown,
  FolderInput,
  FolderSearch,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  MessageSquareMore,
  MessageSquarePlus,
  MessageSquareQuote,
  PanelRight,
  Play,
  Puzzle,
  Settings,
  Terminal,
  Wrench,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { CapabilitySummaryView } from "../../lib/capabilities-client.ts";
import { cn } from "../../lib/cn.ts";
import type { ReferencedSessionChip } from "../../lib/session-drag.ts";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import {
  extractWorkspaceFolders,
  resolveToolIconCategory,
  scorePathMatch,
  scoreSkillMatch,
  type ComposerTriggerMatch,
  type ToolIconCategory,
} from "./composer-tokens.ts";

export type MentionBrowseScope = "files" | "conversations" | "rules";

export interface MentionableSession {
  readonly sessionId: string;
  readonly title: string;
  readonly cwd: string;
  readonly projectName?: string;
  readonly archived?: boolean;
  readonly searchSnippet?: string;
}

export type SlashCommandIcon =
  | "plan"
  | "grill-me"
  | "review"
  | "compact"
  | "shake"
  | "move"
  | "start"
  | "fix"
  | "new"
  | "diff"
  | "worktree"
  | "skills"
  | "mcp"
  | "plugins"
  | "settings";

export interface SlashCommandActions {
  readonly onNewThread?: () => void;
  readonly onOpenDiff?: () => void;
  readonly onToggleWorktree?: () => void;
  readonly onTogglePlan?: () => void;
  readonly onShake?: (target: "all" | "images") => void;
  readonly onStartWork?: () => void;
  readonly onRecordUsage?: (name: string) => void;
  readonly onOpenSettingsTab?: (
    tab: "general" | "skills" | "mcp" | "plugins",
  ) => void;
}

export interface TriggerSuggestion {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly group?: "browse" | "mcp" | "results" | "commands" | "skills";
  readonly kind:
    | "browse"
    | "file"
    | "folder"
    | "rule"
    | "conversation"
    | "git"
    | "tool"
    | "skill"
    | "command";
  readonly browseTarget?: MentionBrowseScope;
  readonly filePath?: string;
  readonly sessionRef?: ReferencedSessionChip;
  readonly archived?: boolean;
  readonly toolCategory?: ToolIconCategory;
  readonly commandIcon?: SlashCommandIcon;
  readonly insertText?: string;
  readonly onExecute?: () => void;
}

export interface ComposerTriggerMenuProps {
  readonly trigger: ComposerTriggerMatch;
  readonly browseScope: MentionBrowseScope | null;
  readonly onExitBrowseScope: () => void;
  readonly selectedIndex: number;
  readonly onHoverIndex: (idx: number) => void;
  readonly onSelect: (item: TriggerSuggestion) => void;
  readonly suggestions: readonly TriggerSuggestion[];
}

const NOISE_FILE_BASENAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
  "package-lock.json",
  "pnpm-lock.yaml",
  "poetry.lock",
  "yarn.lock",
  ".ds_store",
]);

function isLowSignalMentionFile(relPath: string): boolean {
  const base = (relPath.split("/").pop() ?? relPath).toLowerCase();
  if (NOISE_FILE_BASENAMES.has(base)) return true;
  return (
    base.endsWith(".min.js") ||
    base.endsWith(".min.css") ||
    base.endsWith(".map") ||
    base.endsWith(".log") ||
    base.endsWith(".d.ts")
  );
}

/**
 * If `text` starts with `/compact`, returns `{ matched: true, instructions }`
 * so the caller can invoke real native context compaction (`session.compact`).
 */
export function parseCompactSlashCommand(
  text: string,
): { readonly matched: true; readonly instructions?: string } | null {
  const trimmed = text.trim();
  if (trimmed === "/compact") {
    return { matched: true };
  }
  if (trimmed.startsWith("/compact ") || trimmed.startsWith("/compact\n")) {
    const rest = trimmed.slice("/compact".length).trim();
    return { matched: true, ...(rest ? { instructions: rest } : {}) };
  }
  return null;
}

export function parseShakeSlashCommand(
  text: string,
): { readonly matched: true; readonly target: "all" | "images" } | null {
  const trimmed = text.trim();
  if (trimmed === "/shake") {
    return { matched: true, target: "all" };
  }
  if (trimmed === "/shake images" || trimmed === "/shake --images") {
    return { matched: true, target: "images" };
  }
  return null;
}

export function parseMoveSlashCommand(
  text: string,
): { readonly matched: true; readonly targetPath: string } | null {
  const trimmed = text.trim();
  if (/^\/move[\s\n]/.test(trimmed)) {
    const rest = trimmed.slice("/move".length).trim();
    if (rest.length > 0) {
      return { matched: true, targetPath: rest };
    }
  }
  return null;
}

function resolveUiActionHandler(
  entry: SlashCommandEntry,
  slashActions?: SlashCommandActions,
): (() => void) | undefined {
  const wrap = (fn?: () => void) =>
    fn
      ? () => {
          slashActions?.onRecordUsage?.(entry.name);
          fn();
        }
      : undefined;

  if (entry.name === "shake") {
    return slashActions?.onShake
      ? wrap(() => slashActions.onShake?.("all"))
      : undefined;
  }
  if (entry.name === "shake images") {
    return slashActions?.onShake
      ? wrap(() => slashActions.onShake?.("images"))
      : undefined;
  }
  if (entry.name === "start") {
    return wrap(slashActions?.onStartWork);
  }
  switch (entry.uiAction) {
    case "new":
      return wrap(slashActions?.onNewThread);
    case "diff":
      return wrap(slashActions?.onOpenDiff);
    case "worktree":
      return wrap(slashActions?.onToggleWorktree);
    case "plan":
      return wrap(slashActions?.onTogglePlan);
    case "settings:skills":
      return slashActions?.onOpenSettingsTab
        ? wrap(() => slashActions.onOpenSettingsTab?.("skills"))
        : undefined;
    case "settings:mcp":
      return slashActions?.onOpenSettingsTab
        ? wrap(() => slashActions.onOpenSettingsTab?.("mcp"))
        : undefined;
    case "settings:plugins":
      return slashActions?.onOpenSettingsTab
        ? wrap(() => slashActions.onOpenSettingsTab?.("plugins"))
        : undefined;
    case "settings:general":
      return slashActions?.onOpenSettingsTab
        ? wrap(() => slashActions.onOpenSettingsTab?.("general"))
        : undefined;
    default:
      return undefined;
  }
}

export function buildTriggerSuggestions(params: {
  readonly trigger: ComposerTriggerMatch | null;
  readonly browseScope?: MentionBrowseScope | null;
  readonly workspaceFiles: readonly string[];
  readonly sessions?: readonly MentionableSession[];
  readonly summary: CapabilitySummaryView | null;
  readonly coreSlashCommands?: readonly SlashCommandEntry[];
  readonly movePathItems?: readonly PathCompletionItem[];
  readonly onConfigureRules?: () => void;
  readonly slashActions?: SlashCommandActions;
  readonly t: (key: string) => string;
}): TriggerSuggestion[] {
  const {
    trigger,
    browseScope = null,
    workspaceFiles,
    sessions = [],
    summary,
    coreSlashCommands = [],
    movePathItems,
    onConfigureRules,
    slashActions,
    t,
  } = params;
  if (!trigger) return [];
  const q = trigger.query.trim().toLowerCase();

  // `/move <path>` directory completion mode (E6)
  if (movePathItems !== undefined) {
    return movePathItems.map((item) => ({
      id: `move-dir:${item.path}`,
      label: item.name,
      subtitle: item.path,
      group: "results" as const,
      kind: "folder" as const,
      insertText: `/move ${item.insertText}`,
    }));
  }

  // `/` Slash Commands + Skills mode (E8: driven by Core SlashCommandRegistry)
  if (trigger.kind === "action") {
    const commandEntries: Array<{
      readonly item: TriggerSuggestion;
      readonly score: number;
      readonly order: number;
    }> = [];
    const skillEntries: Array<{
      readonly item: TriggerSuggestion;
      readonly score: number;
      readonly order: number;
    }> = [];

    coreSlashCommands.forEach((entry, idx) => {
      const desc = entry.descriptionKey
        ? t(entry.descriptionKey)
        : entry.description;
      const score = scoreSkillMatch(entry.name, desc, q);
      if (score === null) return;

      if (entry.kind === "skill") {
        skillEntries.push({
          score,
          order: idx,
          item: {
            id: `skill:${entry.name}`,
            label: entry.name,
            subtitle: desc || undefined,
            group: "skills",
            kind: "skill",
            insertText: `/${entry.name}`,
          },
        });
        return;
      }

      const uiHandler = resolveUiActionHandler(entry, slashActions);
      // Skip UI-only actions whose handler isn't available in current context
      if (entry.uiAction && !uiHandler) {
        return;
      }
      if ((entry.name === "shake" || entry.name === "shake images") && !uiHandler) {
        return;
      }

      const insertText =
        uiHandler !== undefined
          ? undefined
          : entry.name === "move"
            ? "/move "
            : `/${entry.name}`;

      commandEntries.push({
        score,
        order: idx,
        item: {
          id: `cmd:${entry.name}`,
          label: entry.name,
          subtitle: desc,
          ...(entry.source === "custom" ? { badge: "custom" } : {}),
          group: "commands",
          kind: "command",
          commandIcon: entry.icon as SlashCommandIcon | undefined,
          ...(insertText ? { insertText } : {}),
          ...(uiHandler ? { onExecute: uiHandler } : {}),
        },
      });
    });

    // When query is empty, preserve Core's usage-sorted order; when filtering, sort by match score then Core order.
    const sortFn = (
      a: { readonly score: number; readonly order: number },
      b: { readonly score: number; readonly order: number },
    ) => (q ? a.score - b.score || a.order - b.order : a.order - b.order);

    const sortedCommands = commandEntries.sort(sortFn).map((x) => x.item);
    const sortedSkills = skillEntries.sort(sortFn).slice(0, 20).map((x) => x.item);

    return [...sortedSkills, ...sortedCommands];
  }

  // `@` Mentions mode
  const ruleFiles = summary?.ruleFiles ?? [];
  const trustedMcpServers = (summary?.mcpServers ?? []).filter(
    (srv) => srv.enabled && srv.trustState !== "untrusted",
  );

  // 1. Sub-scope drill-down views (`@` -> Browse -> Files / Conversations / Rules)
  if (browseScope === "files") {
    const out: TriggerSuggestion[] = [];
    const scoredFolders = extractWorkspaceFolders(workspaceFiles)
      .map((dir) => ({ dir, score: scorePathMatch(dir, q) }))
      .filter((x): x is { dir: string; score: number } => x.score !== null)
      .sort((a, b) => a.score - b.score || a.dir.localeCompare(b.dir))
      .slice(0, q ? 6 : 4);

    for (const { dir } of scoredFolders) {
      out.push({
        id: `folder:${dir}`,
        label: dir,
        kind: "folder",
        insertText: `@${dir}`,
      });
    }

    const scoredFiles = workspaceFiles
      .filter((rel) => Boolean(q) || !isLowSignalMentionFile(rel))
      .map((rel) => ({ rel, score: scorePathMatch(rel, q) }))
      .filter((x): x is { rel: string; score: number } => x.score !== null)
      .sort((a, b) => a.score - b.score || a.rel.localeCompare(b.rel))
      .slice(0, 20);

    for (const { rel } of scoredFiles) {
      out.push({
        id: `file:${rel}`,
        label: rel.split("/").pop() ?? rel,
        subtitle: rel.includes("/") ? rel : undefined,
        kind: "file",
        filePath: rel,
        insertText: `@${rel}`,
      });
    }
    return out;
  }

  if (browseScope === "conversations") {
    return sessions
      .filter((s) => {
        if (!q) return true;
        return (
          s.title.toLowerCase().includes(q) ||
          s.sessionId.toLowerCase().includes(q) ||
          (s.projectName?.toLowerCase().includes(q) ?? false) ||
          Boolean(s.searchSnippet)
        );
      })
      .slice(0, 20)
      .map((s) => ({
        id: `conv:${s.sessionId}`,
        label: s.title,
        subtitle: s.searchSnippet ?? s.projectName,
        ...(s.archived ? { badge: t("sessionSwitcher.archived") } : {}),
        archived: Boolean(s.archived),
        kind: "conversation" as const,
        sessionRef: {
          sessionId: s.sessionId,
          title: s.title,
        },
      }));
  }

  if (browseScope === "rules") {
    const matched = ruleFiles
      .filter((rf) => {
        if (!q) return true;
        return (
          rf.name.toLowerCase().includes(q) ||
          rf.relativePath.toLowerCase().includes(q)
        );
      })
      .map((rf) => ({
        id: `rule:${rf.filePath}`,
        label: rf.name,
        subtitle: rf.relativePath !== rf.name ? rf.relativePath : rf.dir,
        kind: "rule" as const,
        filePath: rf.relativePath,
        insertText: `@${rf.relativePath}`,
      }));

    if (matched.length === 0 && !q && onConfigureRules) {
      return [
        {
          id: "rule:configure",
          label: t("composer.mentionMenu.configureRules"),
          subtitle: t("composer.mentionMenu.configureRulesDesc"),
          kind: "rule",
          onExecute: onConfigureRules,
        },
      ];
    }
    return matched;
  }

  // 2. Empty `@` root view: clean Browse categories + trusted MCP servers only (zero file dump)
  if (!q) {
    const out: TriggerSuggestion[] = [];

    out.push({
      id: "browse:rules",
      label: t("composer.mentionMenu.browseRules"),
      subtitle:
        ruleFiles.length > 0
          ? t("composer.mentionMenu.browseRulesDesc")
          : t("composer.mentionMenu.configureRulesDesc"),
      group: "browse",
      kind: "browse",
      browseTarget: "rules",
    });

    out.push({
      id: "browse:files",
      label: t("composer.mentionMenu.browseFiles"),
      subtitle: t("composer.mentionMenu.browseFilesDesc"),
      group: "browse",
      kind: "browse",
      browseTarget: "files",
    });

    if (sessions.length > 0) {
      out.push({
        id: "browse:conversations",
        label: t("composer.mentionMenu.browseConversations"),
        subtitle: t("composer.mentionMenu.browseConversationsDesc"),
        group: "browse",
        kind: "browse",
        browseTarget: "conversations",
      });
    }

    out.push({
      id: "git:@git:diff",
      label: t("composer.mentionMenu.gitDiff"),
      subtitle: t("composer.addMenu.gitDiffDesc"),
      group: "browse",
      kind: "git",
      insertText: "@git:diff",
    });

    for (const srv of trustedMcpServers) {
      out.push({
        id: `mcp:${srv.name}`,
        label: srv.name,
        subtitle: srv.url ?? srv.command ?? "MCP",
        group: "mcp",
        kind: "tool",
        toolCategory: resolveToolIconCategory(srv.name),
        insertText: `@${srv.name}`,
      });
    }

    return out;
  }

  // 3. Direct `@query` search: search across Git, MCP, Rules, Conversations, Folders, and Files
  const out: TriggerSuggestion[] = [];

  const gitItems: readonly {
    readonly token: string;
    readonly descKey: string;
    readonly keywords: string;
  }[] = [
    {
      token: "@git:diff",
      descKey: "composer.addMenu.gitDiffDesc",
      keywords: "git diff changes working tree 改动",
    },
    {
      token: "@git:staged",
      descKey: "composer.addMenu.gitStagedDesc",
      keywords: "git staged index 暂存",
    },
  ];
  for (const g of gitItems) {
    if (g.token.slice(1).includes(q) || g.keywords.includes(q)) {
      out.push({
        id: `git:${g.token}`,
        label: g.token,
        subtitle: t(g.descKey),
        badge: "Git",
        group: "results",
        kind: "git",
        insertText: g.token,
      });
    }
  }

  for (const srv of trustedMcpServers) {
    if (!srv.name.toLowerCase().includes(q) && !"mcp".includes(q)) continue;
    out.push({
      id: `mcp:${srv.name}`,
      label: `@${srv.name}`,
      subtitle: srv.url ?? srv.command ?? "MCP",
      badge: "MCP",
      group: "results",
      kind: "tool",
      toolCategory: resolveToolIconCategory(srv.name),
      insertText: `@${srv.name}`,
    });
  }

  for (const rf of ruleFiles) {
    if (
      !rf.name.toLowerCase().includes(q) &&
      !rf.relativePath.toLowerCase().includes(q)
    ) {
      continue;
    }
    out.push({
      id: `rule:${rf.filePath}`,
      label: rf.name,
      subtitle: rf.relativePath !== rf.name ? rf.relativePath : rf.dir,
      badge: t("composer.mentionMenu.browseRules"),
      group: "results",
      kind: "rule",
      filePath: rf.relativePath,
      insertText: `@${rf.relativePath}`,
    });
    if (out.filter((x) => x.kind === "rule").length >= 6) break;
  }

  for (const s of sessions) {
    if (
      !s.title.toLowerCase().includes(q) &&
      !s.sessionId.toLowerCase().includes(q) &&
      !(s.projectName?.toLowerCase().includes(q) ?? false) &&
      !s.searchSnippet
    ) {
      continue;
    }
    out.push({
      id: `conv:${s.sessionId}`,
      label: s.title,
      subtitle: s.searchSnippet ?? s.projectName,
      badge: s.archived
        ? t("sessionSwitcher.archived")
        : t("composer.mentionMenu.browseConversations"),
      archived: Boolean(s.archived),
      group: "results",
      kind: "conversation",
      sessionRef: {
        sessionId: s.sessionId,
        title: s.title,
      },
    });
    if (out.filter((x) => x.kind === "conversation").length >= 6) break;
  }

  const scoredFolders = extractWorkspaceFolders(workspaceFiles)
    .map((dir) => ({ dir, score: scorePathMatch(dir, q) }))
    .filter((x): x is { dir: string; score: number } => x.score !== null)
    .sort((a, b) => a.score - b.score || a.dir.localeCompare(b.dir))
    .slice(0, 4);

  for (const { dir } of scoredFolders) {
    out.push({
      id: `folder:${dir}`,
      label: dir,
      group: "results",
      kind: "folder",
      insertText: `@${dir}`,
    });
  }

  const scoredFiles = workspaceFiles
    .map((rel) => ({ rel, score: scorePathMatch(rel, q) }))
    .filter((x): x is { rel: string; score: number } => x.score !== null)
    .sort((a, b) => a.score - b.score || a.rel.localeCompare(b.rel))
    .slice(0, 14);

  for (const { rel } of scoredFiles) {
    out.push({
      id: `file:${rel}`,
      label: rel.split("/").pop() ?? rel,
      subtitle: rel.includes("/") ? rel : undefined,
      group: "results",
      kind: "file",
      filePath: rel,
      insertText: `@${rel}`,
    });
  }

  return out.slice(0, 20);
}

function ToolCategoryIcon({
  category,
}: {
  readonly category?: ToolIconCategory;
}) {
  const cls = "size-3.5 shrink-0 text-[var(--fg-muted)]";
  if (category === "browser") return <Globe className={cls} strokeWidth={1.5} />;
  if (category === "database") {
    return <Database className={cls} strokeWidth={1.5} />;
  }
  if (category === "git") return <GitBranch className={cls} strokeWidth={1.5} />;
  if (category === "terminal") {
    return <Terminal className={cls} strokeWidth={1.5} />;
  }
  return <Blocks className={cls} strokeWidth={1.5} />;
}

function SuggestionIcon({ item }: { readonly item: TriggerSuggestion }) {
  if (item.kind === "browse") {
    const cls = "size-3.5 shrink-0 text-[var(--fg-muted)]";
    if (item.browseTarget === "rules") {
      return <BookText className={cls} strokeWidth={1.5} />;
    }
    if (item.browseTarget === "conversations") {
      return <MessageSquareQuote className={cls} strokeWidth={1.5} />;
    }
    return <FolderSearch className={cls} strokeWidth={1.5} />;
  }
  if (item.kind === "file") {
    return <FileTypeIcon path={item.filePath ?? item.label} />;
  }
  if (item.kind === "rule") {
    return (
      <BookText
        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  if (item.kind === "conversation") {
    if (item.archived) {
      return (
        <FolderDown
          className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
          strokeWidth={1.5}
        />
      );
    }
    return (
      <MessageSquareQuote
        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  if (item.kind === "folder") {
    return (
      <Folder
        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  if (item.kind === "git") {
    return (
      <GitCommitHorizontal
        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  if (item.kind === "tool") {
    return <ToolCategoryIcon category={item.toolCategory} />;
  }
  if (item.kind === "skill") {
    return (
      <BookOpen
        className="size-3.5 shrink-0 text-[var(--fg-muted)]"
        strokeWidth={1.5}
      />
    );
  }
  if (item.kind === "command") {
    const cls = "size-3.5 shrink-0 text-[var(--fg-muted)]";
    switch (item.commandIcon) {
      case "plan":
        return <ClipboardList className={cls} strokeWidth={1.5} />;
      case "grill-me":
        return <MessageSquareMore className={cls} strokeWidth={1.5} />;
      case "review":
        return <FileDiff className={cls} strokeWidth={1.5} />;
      case "compact":
      case "shake":
        return <ChevronsDownUp className={cls} strokeWidth={1.5} />;
      case "move":
        return <FolderInput className={cls} strokeWidth={1.5} />;
      case "start":
        return <Play className={cls} strokeWidth={1.5} />;
      case "fix":
        return <Wrench className={cls} strokeWidth={1.5} />;
      case "new":
        return <MessageSquarePlus className={cls} strokeWidth={1.5} />;
      case "diff":
        return <PanelRight className={cls} strokeWidth={1.5} />;
      case "worktree":
        return <GitBranch className={cls} strokeWidth={1.5} />;
      case "mcp":
        return <Blocks className={cls} strokeWidth={1.5} />;
      case "plugins":
        return <Puzzle className={cls} strokeWidth={1.5} />;
      case "settings":
        return <Settings className={cls} strokeWidth={1.5} />;
      default:
        return <Terminal className={cls} strokeWidth={1.5} />;
    }
  }
  return (
    <BookOpen
      className="size-3.5 shrink-0 text-[var(--fg-muted)]"
      strokeWidth={1.5}
    />
  );
}

export function ComposerTriggerMenu({
  trigger,
  browseScope,
  onExitBrowseScope,
  selectedIndex,
  onHoverIndex,
  onSelect,
  suggestions,
}: ComposerTriggerMenuProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);

  const clampedIndex = useMemo(
    () =>
      suggestions.length === 0
        ? 0
        : Math.max(0, Math.min(suggestions.length - 1, selectedIndex)),
    [suggestions.length, selectedIndex],
  );

  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-trigger-idx="${clampedIndex}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex]);

  const ariaLabel =
    trigger.kind === "mention"
      ? t("composer.addMenu.mentionsTitle")
      : t("composer.addMenu.actionsTitle");

  const browseScopeLabel =
    browseScope === "files"
      ? t("composer.mentionMenu.browseFiles")
      : browseScope === "conversations"
        ? t("composer.mentionMenu.browseConversations")
        : browseScope === "rules"
          ? t("composer.mentionMenu.browseRules")
          : null;

  const showSectionHeaders =
    (trigger.kind === "mention" && !browseScope && !trigger.query.trim()) ||
    trigger.kind === "action";

  return (
    <div
      role="listbox"
      aria-label={ariaLabel}
      onMouseDown={(e) => e.preventDefault()}
      className="ui-pop ui-menu-surface absolute bottom-full left-0 z-40 mb-2 w-full overflow-hidden rounded-[14px] border border-[var(--border-strong)]"
    >
      {browseScopeLabel && (
        <div className="flex items-center justify-between border-b border-[var(--border)] px-2 py-1.5">
          <button
            type="button"
            onClick={onExitBrowseScope}
            className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.5} />
            <span>{browseScopeLabel}</span>
          </button>
          {trigger.query && (
            <span className="pr-1.5 font-mono text-[11px] text-[var(--fg-subtle)]">
              {trigger.query}
            </span>
          )}
        </div>
      )}

      {suggestions.length === 0 ? (
        <div className="px-3.5 py-4 text-center text-[12.5px] text-[var(--fg-subtle)]">
          {trigger.kind === "mention"
            ? t("composer.addMenu.mentionsEmpty")
            : t("composer.mentionMenu.skillsEmpty")}
        </div>
      ) : (
        <div ref={listRef} className="max-h-[264px] overflow-y-auto p-1.5">
          {suggestions.map((item, idx) => {
            const active = idx === clampedIndex;
            const prevGroup = idx > 0 ? suggestions[idx - 1]?.group : null;
            const showGroupHeader =
              showSectionHeaders &&
              Boolean(item.group) &&
              item.group !== prevGroup;
            const groupLabel =
              item.group === "browse"
                ? t("composer.mentionMenu.groupBrowse")
                : item.group === "mcp"
                  ? t("composer.mentionMenu.groupMcp")
                  : item.group === "commands"
                    ? t("composer.addMenu.commandsGroup")
                    : item.group === "skills"
                      ? t("composer.addMenu.skillsGroup")
                      : null;

            return (
              <Fragment key={item.id}>
                {showGroupHeader && groupLabel && (
                  <div
                    className={cn(
                      "px-2.5 pb-1 text-[11px] font-medium text-[var(--fg-subtle)] select-none",
                      idx > 0 ? "mt-1.5 pt-1" : "pt-0.5",
                    )}
                  >
                    {groupLabel}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-trigger-idx={idx}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onClick={() => onSelect(item)}
                  className={cn(
                    "flex h-7 w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 text-left text-[12.5px] tracking-[-0.005em] transition-colors duration-[120ms]",
                    active
                      ? "bg-[var(--selected)] text-[var(--fg)]"
                      : "text-[var(--fg)]",
                  )}
                >
                  <SuggestionIcon item={item} />
                  <span
                    className={cn(
                      "truncate font-medium",
                      item.subtitle ? "max-w-[55%] shrink-0" : "min-w-0 flex-1",
                    )}
                  >
                    {item.label}
                  </span>
                  {item.subtitle && (
                    <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--fg-muted)]">
                      {item.subtitle}
                    </span>
                  )}
                  {item.badge && (
                    <span className="ml-auto shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                      {item.badge}
                    </span>
                  )}
                  {item.kind === "browse" && (
                    <ChevronRight
                      className="ml-auto size-3.5 shrink-0 text-[var(--fg-subtle)] opacity-70"
                      strokeWidth={1.5}
                    />
                  )}
                </button>
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
