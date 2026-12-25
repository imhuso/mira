import type { UserAttachment } from "@mira/runtime-api";
import { ImageOff } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatAttachmentSize,
  getCachedImageSrc,
  loadImageSrc,
} from "../../lib/attachment-client.ts";
import { cn } from "../../lib/cn.ts";
import { openImageLightbox } from "../ImageLightbox.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

function resolveInitialSrc(
  att: UserAttachment,
  cwd?: string,
): { readonly src?: string; readonly missing: boolean } {
  if (att.content) {
    const src = att.content.startsWith("data:")
      ? att.content
      : `data:${att.mimeType || "image/png"};base64,${att.content}`;
    return { src, missing: false };
  }
  if (att.path) {
    const cached = getCachedImageSrc(att.path, cwd);
    if (cached?.status === "ready" && cached.src) {
      return { src: cached.src, missing: false };
    }
    if (cached?.status === "missing") {
      return { missing: true };
    }
  }
  return { missing: false };
}

function GalleryImageTile({
  att,
  cwd,
  single,
  onOpen,
}: {
  readonly att: UserAttachment;
  readonly cwd?: string;
  readonly single: boolean;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation();
  const initial = resolveInitialSrc(att, cwd);
  const [src, setSrc] = useState<string | undefined>(initial.src);
  const [missing, setMissing] = useState<boolean>(initial.missing);

  useEffect(() => {
    if (att.content) {
      setSrc(
        att.content.startsWith("data:")
          ? att.content
          : `data:${att.mimeType || "image/png"};base64,${att.content}`,
      );
      setMissing(false);
      return;
    }
    if (!att.path) {
      setMissing(true);
      return;
    }
    const cached = getCachedImageSrc(att.path, cwd);
    if (cached?.status === "ready" && cached.src) {
      setSrc(cached.src);
      setMissing(false);
      return;
    }
    let cancelled = false;
    void loadImageSrc(att.path, cwd).then((res) => {
      if (cancelled) return;
      if (res.status === "ready" && res.src) {
        setSrc(res.src);
        setMissing(false);
      } else {
        setMissing(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [att.content, att.mimeType, att.path, cwd]);

  const displayName =
    att.name ||
    att.path?.split("/").filter(Boolean).pop() ||
    t("attachments.imageFallbackName");
  const sizeLabel = formatAttachmentSize(att.size);
  const tooltipLabel = sizeLabel ? `${displayName} · ${sizeLabel}` : displayName;

  if (missing) {
    return (
      <div className="inline-flex max-w-[280px] items-center gap-2 rounded-[14px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--fg-muted)]">
        <ImageOff
          className="size-4 shrink-0 text-[var(--fg-subtle)]"
          strokeWidth={1.5}
        />
        <div className="min-w-0">
          <div className="truncate font-medium text-[var(--fg)]">
            {displayName}
          </div>
          <div className="truncate text-[11px] text-[var(--fg-subtle)]">
            {t("attachments.missingShort")}
          </div>
        </div>
      </div>
    );
  }

  return (
    <Tooltip content={tooltipLabel} side="top">
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("attachments.previewAria", { name: displayName })}
        className={cn(
          "group/img relative overflow-hidden border border-[var(--border)] bg-[var(--surface)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]",
          single
            ? "inline-flex max-h-[260px] max-w-[340px] cursor-zoom-in rounded-[16px]"
            : "flex h-[120px] w-[128px] cursor-zoom-in rounded-[12px]",
        )}
      >
        {src ? (
          <img
            src={src}
            alt={displayName}
            draggable={false}
            className={cn(
              single
                ? "max-h-[260px] max-w-[340px] object-contain"
                : "size-full object-cover",
            )}
          />
        ) : (
          <span
            className={cn(
              "block animate-pulse bg-[var(--surface)]",
              single ? "h-[160px] w-[220px]" : "size-full",
            )}
          />
        )}
      </button>
    </Tooltip>
  );
}

export const MessageImageGallery = memo(function MessageImageGallery({
  attachments,
  cwd,
}: {
  readonly attachments: readonly UserAttachment[];
  readonly cwd?: string;
}) {
  const images = useMemo(
    () => attachments.filter((a) => a.type === "image"),
    [attachments],
  );

  if (images.length === 0) return null;

  const isSingle = images.length === 1;

  const openAt = (index: number) => {
    openImageLightbox(
      images.map((att) => {
        const inlineSrc = att.content
          ? att.content.startsWith("data:")
            ? att.content
            : `data:${att.mimeType || "image/png"};base64,${att.content}`
          : undefined;
        return {
          ...(inlineSrc ? { src: inlineSrc } : {}),
          ...(att.path ? { path: att.path } : {}),
          ...(cwd ? { cwd } : {}),
          ...(att.name ? { name: att.name } : {}),
          ...(att.size !== undefined ? { size: att.size } : {}),
        };
      }),
      index,
    );
  };

  return (
    <div
      className={cn(
        "flex max-w-[78%] flex-wrap justify-end gap-1.5",
        !isSingle && "max-w-[412px]",
      )}
    >
      {images.map((att, idx) => (
        <GalleryImageTile
          key={att.path ? `${att.path}-${idx}` : `img-${idx}`}
          att={att}
          cwd={cwd}
          single={isSingle}
          onOpen={() => openAt(idx)}
        />
      ))}
    </div>
  );
});
