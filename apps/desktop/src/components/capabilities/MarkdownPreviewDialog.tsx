import { Check, Copy, FileText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { OpenInControl } from "../OpenInControl.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

export interface PreviewBadge {
  readonly label: string;
  readonly className?: string;
}

export interface MarkdownPreviewDialogProps {
  readonly open: boolean;
  readonly filePath: string;
  readonly title?: string;
  readonly content: string;
  readonly emptyMessage?: string;
  readonly badges?: readonly PreviewBadge[];
  readonly onClose: () => void;
}

type ViewMode = "preview" | "source";

/**
 * Clean, full-width read-only Markdown preview dialog built on `ui/dialog.tsx`.
 */
export function MarkdownPreviewDialog({
  open,
  filePath,
  title,
  content,
  emptyMessage,
  badges,
  onClose,
}: MarkdownPreviewDialogProps) {
  const { t } = useTranslation();
  const [viewMode, setViewMode] = useState<ViewMode>("preview");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) setViewMode("preview");
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const shortPath = filePath.replace(/^\/(?:Users|home)\/[^/]+/, "~");
  const lastSlash = shortPath.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? shortPath.slice(lastSlash + 1) : shortPath;
  const trimmed = content.trim();
  const metaParts = [shortPath, ...(badges?.map((b) => b.label) ?? [])];

  const handleCopy = () => {
    if (!trimmed || typeof navigator === "undefined" || !navigator.clipboard) {
      return;
    }
    void navigator.clipboard.writeText(content).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={title ?? shortPath}
      size="lg"
      layer="nested"
    >
      <DialogHeader
        onClose={onClose}
        leading={
          <>
            <span className="flex size-7 shrink-0 items-center justify-center rounded-[8px] border border-[var(--border)]/70 bg-[var(--surface)]">
              <FileTypeIcon path={filePath} className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-[13.5px] font-medium leading-[18px] tracking-[-0.01em] text-[var(--fg)]">
                {baseName}
              </div>
              <Tooltip content={shortPath}>
                <div className="truncate text-[11.5px] leading-[16px] text-[var(--fg-subtle)] tabular-nums">
                  {metaParts.join(" · ")}
                </div>
              </Tooltip>
            </div>
          </>
        }
        actions={
          <>
            {trimmed && (
              <SegmentedControl<ViewMode>
                size="sm"
                className="mr-1"
                value={viewMode}
                onValueChange={setViewMode}
                options={[
                  { value: "preview", label: t("inspector.markdownPreview") },
                  { value: "source", label: t("inspector.markdownSource") },
                ]}
              />
            )}
            {trimmed && (
              <IconButton
                small
                label={copied ? t("code.copied") : t("code.copy")}
                onClick={handleCopy}
              >
                {copied ? (
                  <Check
                    className="size-3.5 text-[var(--success)]"
                    strokeWidth={2}
                  />
                ) : (
                  <Copy className="size-3.5" strokeWidth={1.5} />
                )}
              </IconButton>
            )}
            {filePath && (
              <OpenInControl
                targetPath={filePath}
                targetKind="file"
                variant="icon"
                showCopyPath={false}
              />
            )}
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto select-text">
        {!trimmed ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 py-12 text-center text-[13px] text-[var(--fg-subtle)]">
            <FileText className="size-5 opacity-60" strokeWidth={1.5} />
            <span>
              {emptyMessage ?? t("settings.instructions.compatEmptyFile")}
            </span>
          </div>
        ) : viewMode === "preview" ? (
          <div className="w-full px-6 py-5 text-[13.5px] text-[var(--fg)]">
            <MarkdownContent content={trimmed} />
          </div>
        ) : (
          <pre className="min-h-full w-full bg-[var(--code-bg)] px-6 py-5 font-mono text-[12.5px] leading-[1.68] whitespace-pre-wrap break-words text-[var(--fg)]">
            {content}
          </pre>
        )}
      </div>
    </Dialog>
  );
}
