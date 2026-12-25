import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileDiff,
} from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  buildChangedFilesSummary,
  type ChangedFileSourceBatch,
} from "../../lib/changed-files-summary.ts";
import { cn } from "../../lib/cn.ts";
import { requestOpenDiff } from "../../lib/diff-parser.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type { ToolCallItem } from "../../store/session-store.ts";
import { DiffStatBlocks } from "../inspector/SessionOverviewCharts.tsx";
import { Button } from "../ui/button.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { ChangedFileRow } from "./ChangedFileRow.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";

const INITIAL_VISIBLE_FILES = 10;

type ScopeMode = "session" | "turn";

export interface ChangedFilesCardProps {
  readonly disclosureId: string;
  readonly files: readonly string[];
  readonly toolCalls: readonly ToolCallItem[];
  readonly sessionBatches?: readonly ChangedFileSourceBatch[];
  readonly cwd?: string;
  readonly streaming?: boolean;
}

export const ChangedFilesCard = memo(function ChangedFilesCard({
  disclosureId,
  files,
  toolCalls,
  sessionBatches,
  cwd,
  streaming = false,
}: ChangedFilesCardProps) {
  const { t } = useTranslation();
  const { open: expanded, toggle: toggleExpanded } =
    useStreamDisclosureItem(disclosureId);
  const [scopeOverride, setScopeOverride] = useState<ScopeMode | null>(null);
  const [expandedDiffPaths, setExpandedDiffPaths] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [showAllFiles, setShowAllFiles] = useState(false);

  const turnSummaryCacheRef = useRef<{
    sig: string;
    cwd: string | undefined;
    summary: ReturnType<typeof buildChangedFilesSummary>;
  } | null>(null);

  const turnSummary = useMemo(() => {
    // Only non-streaming tool transitions (id, name, status, output presence) and `files`
    // affect changed-file diff summaries — ignore 30fps `bash` `streamOutput` mutations.
    let sig = files.join("\0");
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i]!;
      const outTag =
        tc.status === "running"
          ? "run"
          : typeof tc.output === "string"
            ? `s:${tc.output.length}`
            : tc.output
              ? "obj"
              : "nil";
      sig += `|${tc.id}:${tc.name}:${tc.status}:${outTag}`;
    }
    const cached = turnSummaryCacheRef.current;
    if (cached && cached.sig === sig && cached.cwd === cwd) {
      return cached.summary;
    }
    const summary = buildChangedFilesSummary({ files, toolCalls, cwd });
    turnSummaryCacheRef.current = { sig, cwd, summary };
    return summary;
  }, [files, toolCalls, cwd]);

  const sessionSummary = useMemo(
    () =>
      sessionBatches && sessionBatches.length > 0
        ? buildChangedFilesSummary({ batches: sessionBatches, cwd })
        : null,
    [sessionBatches, cwd],
  );

  const hasBroaderSessionChanges = Boolean(
    sessionSummary &&
      sessionSummary.entries.length > turnSummary.entries.length,
  );
  const hasTurnChanges = turnSummary.entries.length > 0;
  const showScopeToggle = hasBroaderSessionChanges && hasTurnChanges;

  const effectiveScope: ScopeMode = !hasTurnChanges
    ? "session"
    : hasBroaderSessionChanges
      ? (scopeOverride ?? (streaming ? "turn" : "session"))
      : "turn";

  const activeSummary =
    effectiveScope === "session" && sessionSummary
      ? sessionSummary
      : turnSummary;

  const listDisclosure = useDisclosurePresence(expanded);

  const expandablePaths = useMemo(
    () =>
      activeSummary.entries
        .filter((e) => Boolean(e.diff && e.diff.lines.length > 0))
        .map((e) => e.relPath),
    [activeSummary.entries],
  );

  const allDiffsExpanded =
    expandablePaths.length > 0 &&
    expandablePaths.every((p) => expandedDiffPaths.has(p));

  const toggleFileDiff = useCallback((relPath: string) => {
    setExpandedDiffPaths((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) {
        next.delete(relPath);
      } else {
        next.add(relPath);
      }
      return next;
    });
  }, []);

  const handleToggleAllDiffs = useCallback(() => {
    setExpandedDiffPaths(() =>
      allDiffsExpanded ? new Set() : new Set(expandablePaths),
    );
  }, [allDiffsExpanded, expandablePaths]);

  if (activeSummary.entries.length === 0) {
    return null;
  }

  const visibleEntries = showAllFiles
    ? activeSummary.entries
    : activeSummary.entries.slice(0, INITIAL_VISIBLE_FILES);
  const hiddenFileCount = Math.max(
    0,
    activeSummary.entries.length - visibleEntries.length,
  );

  const titleText =
    effectiveScope === "session" && !showScopeToggle && hasBroaderSessionChanges
      ? t("stream.sessionChangedFilesCount", {
          count: activeSummary.entries.length,
        })
      : t("stream.changedFilesCount", { count: activeSummary.entries.length });

  return (
    <div
      data-testid="changed-files-card"
      className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]"
    >
      <div className="flex h-9.5 items-center justify-between gap-2.5 px-3">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className="group/cf flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-[12.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
        >
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)] group-hover/cf:text-[var(--fg)]",
              expanded && "rotate-90",
            )}
            strokeWidth={1.5}
          />
          <FileDiff
            className="size-3.5 shrink-0 text-[var(--tone-edit)]"
            strokeWidth={1.5}
          />
          <span className="min-w-0 truncate font-medium tracking-[-0.01em] text-[var(--fg)] sm:shrink-0">
            {titleText}
          </span>

          {(activeSummary.totalAdditions > 0 ||
            activeSummary.totalDeletions > 0) && (
            <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
              <DiffStatBlocks
                additions={activeSummary.totalAdditions}
                deletions={activeSummary.totalDeletions}
              />
              {activeSummary.totalAdditions > 0 && (
                <span className="text-[var(--success)]">
                  +{activeSummary.totalAdditions}
                </span>
              )}
              {activeSummary.totalDeletions > 0 && (
                <span className="text-[var(--danger)]">
                  −{activeSummary.totalDeletions}
                </span>
              )}
            </span>
          )}

          {/* Operation breakdown pills */}
          {activeSummary.addedCount > 0 && (
            <span
              style={{
                background:
                  "color-mix(in srgb, var(--success) 10%, transparent)",
              }}
              className="hidden h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--success)] sm:inline-flex tabular-nums"
            >
              {t("stream.changedFilesAddedBadge", {
                count: activeSummary.addedCount,
              })}
            </span>
          )}
          {activeSummary.deletedCount > 0 && (
            <span
              style={{
                background:
                  "color-mix(in srgb, var(--danger) 10%, transparent)",
              }}
              className="hidden h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--danger)] sm:inline-flex tabular-nums"
            >
              {t("stream.changedFilesDeletedBadge", {
                count: activeSummary.deletedCount,
              })}
            </span>
          )}

          {/* Compact file icon + basename preview when collapsed */}
          {!expanded && (
            <span className="hidden min-w-0 flex-1 items-center gap-1.5 truncate text-[11.5px] text-[var(--fg-subtle)] md:flex">
              <span aria-hidden="true" className="opacity-45">
                ·
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {activeSummary.entries.slice(0, 3).map((item) => (
                  <FileTypeIcon
                    key={item.relPath}
                    path={item.rawPath}
                    className="size-3 shrink-0"
                  />
                ))}
              </span>
              <span className="min-w-0 truncate font-mono text-[11px]">
                {activeSummary.entries
                  .slice(0, 2)
                  .map((e) => e.baseName)
                  .join(", ")}
                {activeSummary.entries.length > 2
                  ? ` +${activeSummary.entries.length - 2}`
                  : ""}
              </span>
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {expanded && showScopeToggle && sessionSummary && (
            <SegmentedControl<ScopeMode>
              size="sm"
              ariaLabel={t("stream.changedFilesScopeLabel")}
              value={effectiveScope}
              onValueChange={setScopeOverride}
              options={[
                {
                  value: "session",
                  label: t("stream.changedFilesScopeSession", {
                    count: sessionSummary.entries.length,
                  }),
                },
                {
                  value: "turn",
                  label: t("stream.changedFilesScopeTurn", {
                    count: turnSummary.entries.length,
                  }),
                },
              ]}
            />
          )}

          {expanded && expandablePaths.length > 0 && (
            <IconButton
              small
              label={
                allDiffsExpanded
                  ? t("stream.collapseAllDiffs")
                  : t("stream.expandAllDiffs")
              }
              active={allDiffsExpanded}
              onClick={handleToggleAllDiffs}
            >
              {allDiffsExpanded ? (
                <ChevronsDownUp className="size-3.5" strokeWidth={1.5} />
              ) : (
                <ChevronsUpDown className="size-3.5" strokeWidth={1.5} />
              )}
            </IconButton>
          )}

          {!streaming && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => requestOpenDiff()}
              className="h-7 shrink-0 gap-1.5 px-2.5"
            >
              <FileDiff className="size-3.5" strokeWidth={1.5} />
              <span>{t("stream.reviewChanges")}</span>
            </Button>
          )}
        </div>
      </div>

      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
        inert={!expanded || undefined}
      >
        <div className="ui-disclosure-inner">
          {listDisclosure.mounted && (
            <div className="border-t border-[var(--border)]">
              {visibleEntries.map((entry) => (
                <ChangedFileRow
                  key={entry.relPath}
                  entry={entry}
                  cwd={cwd}
                  streaming={streaming}
                  diffExpanded={expandedDiffPaths.has(entry.relPath)}
                  onToggleDiff={toggleFileDiff}
                />
              ))}

              {hiddenFileCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAllFiles(true)}
                  className="flex h-7.5 w-full cursor-pointer items-center justify-center gap-1 bg-[var(--surface)]/50 px-3 text-[11.5px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] tabular-nums"
                >
                  <span>
                    {t("stream.changedFilesShowMore", { count: hiddenFileCount })}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
