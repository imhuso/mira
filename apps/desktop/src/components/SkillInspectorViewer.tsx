import { copyText } from "../lib/clipboard.ts";
import {
  BookOpen,
  Check,
  Copy,
  RefreshCw,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  fetchSkillDetailRpc,
  type SkillDetailItem,
} from "../lib/capabilities-client.ts";
import { cn } from "../lib/cn.ts";
import { useDelayedLoading } from "../lib/use-ui-motion.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { OpenInControl } from "./OpenInControl.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { CodeSkeleton } from "./ui/skeleton.tsx";
import { Tooltip } from "./ui/tooltip.tsx";
import { formatUserError } from "../lib/humanize-error.ts";

export interface SkillInspectorViewerProps {
  readonly skillName: string;
  readonly isActive?: boolean;
  readonly cwd?: string;
}

export const SkillInspectorViewer = memo(function SkillInspectorViewer({
  skillName,
  isActive = true,
  cwd,
}: SkillInspectorViewerProps) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<SkillDetailItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const isInitialLoading = loading && !detail;
  const showLoading = useDelayedLoading(isInitialLoading, 300, 300);

  const loadSkill = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const scoped = cwd && cwd !== "." ? cwd : undefined;
      const res = await fetchSkillDetailRpc({
        name: skillName,
        ...(scoped ? { cwd: scoped } : {}),
      });
      setDetail(res);
    } catch (err: unknown) {
      setDetail(null);
      setError(formatUserError(err, t));
    } finally {
      setLoading(false);
    }
  }, [skillName, cwd]);

  useEffect(() => {
    void loadSkill();
  }, [loadSkill]);

  const handleCopyCommand = () => {
    void copyText(`/${skillName}`).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  const markdownBody = detail?.content?.trim() ?? "";

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col bg-[var(--bg-sidebar)]",
        !isActive && "hidden",
      )}
    >
      {/* Compact header subbar matching WorkspaceFileViewer & Review subbar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <BookOpen
            className="size-3.5 shrink-0 text-[var(--brand)]"
            strokeWidth={1.5}
          />
          <span className="truncate font-mono text-[12px] font-medium text-[var(--fg)]">
            /{skillName}
          </span>
          {detail?.sourceLabel && (
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
              {detail.sourceLabel}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton
            small
            label={
              copied ? t("inspector.copied") : t("inspector.copySkillCommand")
            }
            onClick={handleCopyCommand}
          >
            {copied ? (
              <Check className="text-[var(--success)]" strokeWidth={1.75} />
            ) : (
              <Copy strokeWidth={1.5} />
            )}
          </IconButton>
          <IconButton
            small
            label={t("inspector.refresh")}
            onClick={() => void loadSkill()}
            disabled={loading}
          >
            <RefreshCw
              className={cn(loading && "status-arc-spin")}
              strokeWidth={1.5}
            />
          </IconButton>
          {detail?.filePath && (
            <OpenInControl
              targetPath={detail.filePath}
              targetKind="file"
              variant="icon"
            />
          )}
        </div>
      </div>

      {/* Scrollable skill content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {isInitialLoading || showLoading ? (
          showLoading ? (
            <CodeSkeleton lines={7} />
          ) : null
        ) : error && !detail ? (
          <div className="flex flex-col items-center gap-2 px-4 py-12 text-center text-[12.5px] text-[var(--fg-subtle)]">
            <BookOpen className="size-5 opacity-65" strokeWidth={1.5} />
            <span>{t("inspector.skillNotFound")}</span>
          </div>
        ) : detail ? (
          <>
            <div className="border-b border-[var(--border)] px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="truncate text-[14px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                  {detail.name}
                </h3>
                {!detail.enabled && (
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
                    {t("settings.plugins.state.disabled")}
                  </span>
                )}
              </div>
              {detail.description && (
                <p className="mt-1.5 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
                  {detail.description}
                </p>
              )}
              {detail.filePath && (
                <Tooltip content={detail.filePath} side="bottom">
                  <div className="mt-2 truncate font-mono text-[11px] text-[var(--fg-subtle)]">
                    {detail.filePath.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
                  </div>
                </Tooltip>
              )}
            </div>

            <div className="px-4 py-4">
              {markdownBody ? (
                <MarkdownContent content={markdownBody} />
              ) : (
                <div className="flex flex-col items-center gap-2 py-8 text-center text-[12.5px] text-[var(--fg-subtle)]">
                  <BookOpen className="size-5 opacity-70" strokeWidth={1.5} />
                  <span>{t("capabilities.skills.emptyDoc")}</span>
                </div>
              )}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
});
