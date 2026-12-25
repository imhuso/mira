import { copyText } from "../../lib/clipboard.ts";
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileDiff,
} from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChangedFileSummaryEntry } from "../../lib/changed-files-summary.ts";
import { cn } from "../../lib/cn.ts";
import {
  prefetchWorkspaceFile,
  requestOpenDiff,
  requestOpenFile,
} from "../../lib/diff-parser.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import { DiffStatBlocks } from "../inspector/SessionOverviewCharts.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { ChangedFileInlineDiff } from "./ChangedFileInlineDiff.tsx";

export interface ChangedFileRowProps {
  readonly entry: ChangedFileSummaryEntry;
  readonly cwd?: string;
  readonly streaming?: boolean;
  readonly diffExpanded: boolean;
  readonly onToggleDiff: (relPath: string) => void;
}

export const ChangedFileRow = memo(function ChangedFileRow({
  entry,
  cwd,
  streaming = false,
  diffExpanded,
  onToggleDiff,
}: ChangedFileRowProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const hasInlineDiff = Boolean(entry.diff && entry.diff.lines.length > 0);
  const diffDisclosure = useDisclosurePresence(hasInlineDiff && diffExpanded);
  const isDeleted = entry.operation === "deleted";
  const isAdded = entry.operation === "added";
  const isMoved = entry.operation === "moved";

  const handlePrimaryClick = () => {
    if (hasInlineDiff) {
      onToggleDiff(entry.relPath);
    } else {
      requestOpenDiff(entry.relPath);
    }
  };

  const handleCopyPath = () => {
    void copyText(entry.relPath).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  const handleOpenSourceFile = () => {
    requestOpenFile({
      path: entry.relPath,
      ...(entry.firstChangedLine !== undefined
        ? { startLine: entry.firstChangedLine }
        : {}),
    });
  };

  const primaryContributor = entry.contributors[0];
  const extraContributorCount = Math.max(0, entry.contributors.length - 1);

  return (
    <div className="border-b border-[var(--border)] last:border-b-0">
      <div
        onPointerEnter={() => {
          if (!isDeleted) {
            prefetchWorkspaceFile(entry.relPath, cwd);
          }
        }}
        className={cn(
          "group/frow flex h-8.5 w-full items-center justify-between gap-2 px-2.5 text-[12px] transition-colors duration-[120ms] hover:bg-[var(--hover)]",
          diffExpanded && hasInlineDiff && "bg-[var(--surface)]/55",
        )}
      >
        <button
          type="button"
          onClick={handlePrimaryClick}
          aria-expanded={hasInlineDiff ? diffExpanded : undefined}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]"
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              hasInlineDiff
                ? "group-hover/frow:text-[var(--fg)]"
                : "opacity-35",
              diffExpanded && hasInlineDiff && "rotate-90 text-[var(--fg)]",
            )}
            strokeWidth={1.5}
          />

          <FileTypeIcon
            path={entry.rawPath}
            className={cn(
              "size-[14px] shrink-0",
              isDeleted && "opacity-60",
            )}
          />

          <Tooltip side="top" content={entry.shortPath}>
            <span className="flex min-w-0 items-center gap-1.5">
              {isMoved &&
                entry.previousBaseName &&
                entry.previousBaseName !== entry.baseName && (
                  <>
                    <span className="shrink-0 font-mono text-[11.5px] text-[var(--fg-subtle)] line-through">
                      {entry.previousBaseName}
                    </span>
                    <ArrowRight
                      className="size-3 shrink-0 text-[var(--fg-subtle)]"
                      strokeWidth={1.5}
                    />
                  </>
                )}
              <span
                className={cn(
                  "shrink-0 font-mono text-[12px] font-medium",
                  isDeleted
                    ? "text-[var(--fg-muted)] line-through"
                    : "text-[var(--fg)]",
                )}
              >
                {entry.baseName}
              </span>
              {entry.dirName && (
                <span className="min-w-0 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                  {entry.dirName}
                </span>
              )}
            </span>
          </Tooltip>

          {isAdded && (
            <span
              style={{
                background: "color-mix(in srgb, var(--success) 11%, transparent)",
              }}
              className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--success)]"
            >
              {t("stream.changedFileStatus.added")}
            </span>
          )}
          {isDeleted && (
            <span
              style={{
                background: "color-mix(in srgb, var(--danger) 11%, transparent)",
              }}
              className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--danger)]"
            >
              {t("stream.changedFileStatus.deleted")}
            </span>
          )}
          {isMoved && (
            <span
              style={{
                background: "color-mix(in srgb, var(--info) 11%, transparent)",
              }}
              className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--info)]"
            >
              {t("stream.changedFileStatus.moved")}
            </span>
          )}

          {entry.editCount > 1 && !isDeleted && (
            <Tooltip
              side="top"
              content={t("stream.changedFileEditsTooltip", {
                count: entry.editCount,
              })}
            >
              <span className="shrink-0 font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                ×{entry.editCount}
              </span>
            </Tooltip>
          )}

          {primaryContributor && (
            <span className="inline-flex h-[18px] max-w-[112px] shrink-0 items-center gap-1 truncate rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-muted)]">
              <span className="truncate">{primaryContributor.label}</span>
              {extraContributorCount > 0 && (
                <span className="font-mono text-[var(--fg-subtle)] tabular-nums">
                  +{extraContributorCount}
                </span>
              )}
            </span>
          )}

          {entry.diagnosticErrors > 0 && (
            <span
              style={{
                background: "color-mix(in srgb, var(--danger) 10%, transparent)",
              }}
              className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--danger)] tabular-nums"
            >
              <AlertCircle className="size-3 shrink-0" strokeWidth={1.75} />
              <span>
                {t("stream.diagnosticErrors", { count: entry.diagnosticErrors })}
              </span>
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {entry.additions > 0 || entry.deletions > 0 ? (
            <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {entry.additions > 0 && (
                <span className="text-[var(--success)]">+{entry.additions}</span>
              )}
              {entry.deletions > 0 && (
                <span className="text-[var(--danger)]">−{entry.deletions}</span>
              )}
              <DiffStatBlocks
                additions={entry.additions}
                deletions={entry.deletions}
              />
            </span>
          ) : (
            !isAdded &&
            !isDeleted &&
            !isMoved && (
              <span className="text-[11px] text-[var(--fg-subtle)]">
                {t("stream.changedFileStatus.modified")}
              </span>
            )
          )}

          {/* Fixed-slot quick actions (opacity-only hover transition = zero layout shift) */}
          <div className="touch-reveal flex items-center gap-0.5 opacity-55 transition-opacity duration-[120ms] group-hover/frow:opacity-100 group-focus-within/frow:opacity-100 has-[[data-state=open]]:opacity-100">
            {isDeleted ? (
              <>
                <span aria-hidden="true" className="size-6 shrink-0" />
                <span aria-hidden="true" className="size-6 shrink-0" />
              </>
            ) : (
              <>
                <IconButton
                  small
                  label={t("stream.openFile", { path: entry.shortPath })}
                  onClick={handleOpenSourceFile}
                >
                  <FileCode2 className="size-3.5" strokeWidth={1.5} />
                </IconButton>
                <OpenInControl
                  targetPath={entry.rawPath || entry.relPath}
                  cwd={cwd}
                  targetKind="file"
                  line={entry.firstChangedLine}
                  variant="icon"
                  showCopyPath={false}
                />
              </>
            )}
            <IconButton
              small
              label={t("stream.openDiff")}
              onClick={() => requestOpenDiff(entry.relPath)}
            >
              <FileDiff className="size-3.5" strokeWidth={1.5} />
            </IconButton>
            <IconButton
              small
              label={copied ? t("code.copied") : t("stream.copyFilePath")}
              onClick={handleCopyPath}
            >
              {copied ? (
                <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
              ) : (
                <Copy className="size-3.5" strokeWidth={1.5} />
              )}
            </IconButton>
          </div>
        </div>
      </div>

      {hasInlineDiff && entry.diff && (
        <div
          className="ui-disclosure"
          data-open={diffExpanded ? "true" : "false"}
          inert={!diffExpanded || undefined}
        >
          <div className="ui-disclosure-inner">
            {diffDisclosure.mounted && (
              <ChangedFileInlineDiff
                relPath={entry.relPath}
                diff={entry.diff}
                streaming={streaming}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
});
