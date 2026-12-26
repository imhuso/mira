import {
  ArchiveRestore,
  Check,
  Copy,
  Folder,
  GitBranch,
  Trash2,
  Users,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { SessionSummary } from "../../store/session-store.ts";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/context-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import {
  formatArchivedRelativeTime,
  type ResolvedArchivedProject,
} from "./archived-helpers.ts";

export interface ArchivedThreadRowProps {
  readonly session: SessionSummary;
  readonly title: string;
  readonly project: ResolvedArchivedProject;
  readonly timestamp: number;
  readonly snippet?: string;
  readonly isTeamMode: boolean;
  readonly active: boolean;
  readonly batchMode: boolean;
  readonly checked: boolean;
  readonly onSelect: () => void;
  readonly onToggleCheck: () => void;
  readonly onRestoreAndOpen: () => void;
  readonly onRestoreOnly: () => void;
  readonly onCopyId: () => void;
  readonly onRequestDelete: () => void;
  readonly rowRef?: (el: HTMLLIElement | null) => void;
}

export function ArchivedThreadRow({
  session,
  title,
  project,
  timestamp,
  snippet,
  isTeamMode,
  active,
  batchMode,
  checked,
  onSelect,
  onToggleCheck,
  onRestoreAndOpen,
  onRestoreOnly,
  onCopyId,
  onRequestDelete,
  rowRef,
}: ArchivedThreadRowProps) {
  const { t, i18n } = useTranslation();
  const timeText = formatArchivedRelativeTime(timestamp, i18n.language);
  const summaryLine =
    snippet ??
    session.recap?.text ??
    session.outcome?.summary ??
    undefined;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <li
          ref={rowRef}
          data-active={active ? "true" : undefined}
          className={cn(
            "group/arow relative flex items-start gap-2.5 rounded-[8px] px-2.5 py-2 transition-colors duration-[120ms]",
            active
              ? "bg-[var(--selected)]"
              : "hover:bg-[var(--hover)]",
          )}
        >
          {batchMode && (
            <button
              type="button"
              role="checkbox"
              aria-checked={checked}
              aria-label={title}
              onClick={onToggleCheck}
              className={cn(
                "mt-[2px] flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[4.5px] border transition-[background-color,border-color] duration-[120ms] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
                checked
                  ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
                  : "border-[var(--border-strong)] bg-[var(--surface-raised)] hover:border-[var(--fg-muted)]",
              )}
            >
              {checked && <Check className="size-2.5" strokeWidth={2.4} />}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (batchMode) {
                onToggleCheck();
              } else {
                onSelect();
              }
            }}
            onDoubleClick={() => {
              if (!batchMode) {
                onRestoreAndOpen();
              }
            }}
            className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-[6px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
          >
            {/* Line 1: Team badge + Title + Right-aligned time slot (overlaid on hover) */}
            <div className="flex min-w-0 items-center gap-1.5">
              {isTeamMode && (
                <span className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_10%,transparent)] px-1 text-[var(--tone-agent)]">
                  <Users className="size-3 shrink-0" strokeWidth={1.5} />
                </span>
              )}
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-[12.5px] leading-[18px] tracking-[-0.01em]",
                  active
                    ? "font-medium text-[var(--fg)]"
                    : "font-medium text-[var(--fg)]",
                )}
              >
                {title}
              </span>
              {/* Fixed-width right slot so title never jumps on hover */}
              <span
                className={cn(
                  "w-[64px] shrink-0 text-right text-[11px] leading-[18px] tabular-nums text-[var(--fg-subtle)] transition-opacity duration-[120ms]",
                  !batchMode &&
                    "group-hover/arow:opacity-0 group-focus-within/arow:opacity-0 [@media(hover:none)]:opacity-0",
                )}
              >
                {timeText}
              </span>
            </div>

            {/* Line 2: Project + Branch */}
            <div className="flex min-w-0 items-center gap-2 text-[11.5px] leading-[16px] text-[var(--fg-muted)]">
              <span className="inline-flex min-w-0 items-center gap-1">
                <Folder
                  className="size-3 shrink-0 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
                <span className="truncate">{project.name}</span>
              </span>
              {session.worktree?.branch && (
                <span className="inline-flex min-w-0 max-w-[140px] items-center gap-1 text-[var(--fg-subtle)]">
                  <GitBranch className="size-3 shrink-0" strokeWidth={1.5} />
                  <span className="truncate font-mono text-[10.5px]">
                    {session.worktree.branch}
                  </span>
                </span>
              )}
            </div>

            {/* Optional Line 3: FTS snippet or session summary */}
            {summaryLine && (
              <p className="line-clamp-1 text-[11.5px] leading-[16px] text-[var(--fg-subtle)]">
                {summaryLine}
              </p>
            )}
          </button>

          {/* Same-slot absolute overlay actions (Zero Layout Shift) */}
          {!batchMode && (
            <div className="touch-reveal pointer-events-none absolute top-1.5 right-2 flex items-center gap-0.5 opacity-0 transition-opacity duration-[120ms] group-hover/arow:pointer-events-auto group-hover/arow:opacity-100 group-focus-within/arow:pointer-events-auto group-focus-within/arow:opacity-100">
              <IconButton
                small
                label={t("settings.archivedModal.restoreToSidebar")}
                onClick={(e) => {
                  e.stopPropagation();
                  onRestoreOnly();
                }}
                className="text-[var(--fg-muted)] hover:text-[var(--fg)]"
              >
                <ArchiveRestore strokeWidth={1.5} />
              </IconButton>
              <IconButton
                small
                label={t("sidebar.deleteThread")}
                onClick={(e) => {
                  e.stopPropagation();
                  onRequestDelete();
                }}
                className="text-[var(--fg-subtle)] hover:text-[var(--danger)]"
              >
                <Trash2 strokeWidth={1.5} />
              </IconButton>
            </div>
          )}
        </li>
      </ContextMenuTrigger>

      <ContextMenuContent className="w-52">
        <ContextMenuItem onSelect={onRestoreAndOpen}>
          <ArchiveRestore strokeWidth={1.5} />
          <span className="flex-1">
            {t("settings.archivedModal.restoreAndOpen")}
          </span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={onRestoreOnly}>
          <ArchiveRestore strokeWidth={1.5} />
          <span className="flex-1">
            {t("settings.archivedModal.restoreToSidebar")}
          </span>
        </ContextMenuItem>
        <ContextMenuItem onSelect={onCopyId}>
          <Copy strokeWidth={1.5} />
          <span className="flex-1">{t("sidebar.copyThreadId")}</span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem danger onSelect={onRequestDelete}>
          <Trash2 strokeWidth={1.5} />
          <span className="flex-1">{t("sidebar.deleteThread")}</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
