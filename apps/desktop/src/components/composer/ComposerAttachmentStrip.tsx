import { AlertCircle, ImageOff, Loader2, X } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatAttachmentSize,
  getCachedImageSrc,
  loadImageSrc,
} from "../../lib/attachment-client.ts";
import { cn } from "../../lib/cn.ts";
import { openImageLightbox } from "../ImageLightbox.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

export interface ComposerAttachmentItem {
  readonly id: string;
  readonly status: "saving" | "ready" | "error";
  readonly name: string;
  readonly path?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly previewUrl?: string;
  readonly error?: string;
}

function ThumbnailTile({
  item,
  cwd,
  onOpen,
  onRemove,
}: {
  readonly item: ComposerAttachmentItem;
  readonly cwd?: string;
  readonly onOpen: () => void;
  readonly onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [loadedSrc, setLoadedSrc] = useState<string | undefined>(() => {
    if (item.previewUrl) return item.previewUrl;
    if (item.path) {
      const cached = getCachedImageSrc(item.path, cwd);
      if (cached?.status === "ready") return cached.src;
    }
    return undefined;
  });
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (item.previewUrl) {
      setLoadedSrc(item.previewUrl);
      setMissing(false);
      return;
    }
    if (!item.path) return;
    const cached = getCachedImageSrc(item.path, cwd);
    if (cached?.status === "ready" && cached.src) {
      setLoadedSrc(cached.src);
      setMissing(false);
      return;
    }
    let cancelled = false;
    void loadImageSrc(item.path, cwd).then((res) => {
      if (cancelled) return;
      if (res.status === "ready" && res.src) {
        setLoadedSrc(res.src);
        setMissing(false);
      } else {
        setMissing(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cwd, item.path, item.previewUrl]);

  const sizeLabel = formatAttachmentSize(item.size);
  const tooltipText =
    item.status === "error"
      ? `${item.name} — ${item.error || t("attachments.loadFailed")}`
      : sizeLabel
        ? `${item.name} · ${sizeLabel}`
        : item.name;

  return (
    <div className="group/att relative inline-flex shrink-0">
      <Tooltip content={tooltipText} side="top">
        <button
          type="button"
          onClick={onOpen}
          disabled={item.status !== "ready" || (!loadedSrc && missing)}
          aria-label={t("attachments.previewAria", { name: item.name })}
          className={cn(
            "relative size-14 cursor-pointer overflow-hidden rounded-[12px] border bg-[var(--surface)] transition-colors duration-[120ms] focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)] disabled:cursor-default",
            item.status === "error"
              ? "border-[var(--danger)]"
              : "border-[var(--border)] hover:border-[var(--border-strong)]",
          )}
        >
          {loadedSrc ? (
            <img
              src={loadedSrc}
              alt={item.name}
              draggable={false}
              className={cn(
                "size-full object-cover",
                item.status === "saving" && "opacity-60",
              )}
            />
          ) : item.status === "error" || missing ? (
            <span className="flex size-full items-center justify-center text-[var(--danger)]">
              {item.status === "error" ? (
                <AlertCircle className="size-4" strokeWidth={1.75} />
              ) : (
                <ImageOff
                  className="size-4 text-[var(--fg-subtle)]"
                  strokeWidth={1.5}
                />
              )}
            </span>
          ) : (
            <span className="block size-full animate-pulse bg-[var(--surface)]" />
          )}

          {item.status === "saving" && (
            <span className="absolute inset-0 flex items-center justify-center bg-[var(--bg)]/35">
              <Loader2
                className="size-4 status-arc-spin text-[var(--fg)]"
                strokeWidth={1.75}
              />
            </span>
          )}
        </button>
      </Tooltip>

      <Tooltip content={t("attachments.removeAria", { name: item.name })} side="top">
        <button
          type="button"
          onClick={() => onRemove(item.id)}
          aria-label={t("attachments.removeAria", { name: item.name })}
          className="touch-reveal touch-target absolute -top-1.5 -right-1.5 flex size-5 cursor-pointer items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--surface-raised)] text-[var(--fg-muted)] opacity-0 shadow-[var(--shadow-composer)] transition-opacity duration-[120ms] group-hover/att:opacity-100 hover:bg-[var(--surface)] hover:text-[var(--fg)] focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]"
        >
          <X className="size-3" strokeWidth={2} />
        </button>
      </Tooltip>
    </div>
  );
}

export const ComposerAttachmentStrip = memo(function ComposerAttachmentStrip({
  items,
  cwd,
  onRemove,
}: {
  readonly items: readonly ComposerAttachmentItem[];
  readonly cwd?: string;
  readonly onRemove: (id: string) => void;
}) {
  if (items.length === 0) return null;

  const readyItems = items.filter((x) => x.status === "ready");

  return (
    <div className="ui-fade-up flex flex-wrap items-center gap-2.5 px-3.5 pt-3 pb-0.5">
      {items.map((item) => (
        <ThumbnailTile
          key={item.id}
          item={item}
          cwd={cwd}
          onRemove={onRemove}
          onOpen={() => {
            const idx = readyItems.findIndex((r) => r.id === item.id);
            if (idx === -1) return;
            openImageLightbox(
              readyItems.map((r) => ({
                ...(r.previewUrl ? { src: r.previewUrl } : {}),
                ...(r.path ? { path: r.path } : {}),
                ...(cwd ? { cwd } : {}),
                name: r.name,
                ...(r.size !== undefined ? { size: r.size } : {}),
              })),
              idx,
            );
          }}
        />
      ))}
    </div>
  );
});
