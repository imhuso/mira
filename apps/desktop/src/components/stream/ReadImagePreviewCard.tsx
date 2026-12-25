import { ImageOff } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatAttachmentSize } from "../../lib/attachment-client.ts";
import { requestOpenFile } from "../../lib/diff-parser.ts";
import type { ReadImageInfo } from "../../lib/tool-display.ts";
import { useImageSrc } from "../../lib/use-image-src.ts";
import { openImageLightbox } from "../ImageLightbox.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";

/** Image preview for a `read` call. The body height is fixed so loading never moves the stream. */
export const ReadImagePreviewCard = memo(function ReadImagePreviewCard({
  image,
  displayPath,
  cwd,
}: {
  readonly image: ReadImageInfo;
  readonly displayPath: string;
  readonly cwd?: string;
}) {
  const { t } = useTranslation();
  const { src, missing } = useImageSrc(image.path, cwd, undefined, image.size);
  const [brokenSrc, setBrokenSrc] = useState<string>();
  const unavailable = missing || (src !== undefined && src === brokenSrc);
  const name = image.path.split("/").filter(Boolean).pop() ?? image.path;
  const type = image.mimeType.slice("image/".length).toUpperCase();
  const size = formatAttachmentSize(image.size);

  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
      <div className="flex h-7 items-center gap-1.5 border-b border-[var(--border)] px-2.5 text-[11px] text-[var(--fg-subtle)]">
        <button
          type="button"
          onClick={() => requestOpenFile({ path: image.path })}
          className="group/ri inline-flex min-w-0 cursor-pointer items-center gap-1.5 text-left"
        >
          <FileTypeIcon path={image.path} className="size-3.5 shrink-0" />
          <span className="truncate font-sans text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] group-hover/ri:text-[var(--brand)]">
            {displayPath}
          </span>
        </button>
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
          {size ? `${type} · ${size}` : type}
        </span>
      </div>

      <div className="flex h-[220px] items-center justify-center p-2">
        {unavailable ? (
          <div className="flex items-center gap-2 text-[12px] text-[var(--fg-muted)]">
            <ImageOff className="size-4 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <span>{t("attachments.previewUnavailable")}</span>
          </div>
        ) : src ? (
          <button
            type="button"
            onClick={() =>
              openImageLightbox([
                // `src` keeps the lightbox on the version this card shows.
                { src, path: image.path, name, size: image.size, ...(cwd ? { cwd } : {}) },
              ])
            }
            aria-label={t("attachments.previewAria", { name })}
            className="flex size-full min-h-0 cursor-zoom-in items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]"
          >
            <img
              src={src}
              alt={name}
              draggable={false}
              onError={() => setBrokenSrc(src)}
              className="max-h-full max-w-full object-contain"
            />
          </button>
        ) : (
          <span className="block size-full animate-pulse rounded-md bg-[var(--surface)]" />
        )}
      </div>
    </div>
  );
});
