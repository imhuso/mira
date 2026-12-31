import { ImageOff } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCachedImageSrc } from "../../lib/attachment-client.ts";
import type { ReadImageInfo } from "../../lib/tool-display.ts";
import { useImageSrc } from "../../lib/use-image-src.ts";
import { openImageLightbox } from "../ImageLightbox.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const MAX_THUMBNAILS = 4;

const fileName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

function Thumbnail({
  image,
  cwd,
  onOpen,
}: {
  readonly image: ReadImageInfo;
  readonly cwd?: string;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { src, missing } = useImageSrc(image.path, cwd, undefined, image.size);
  const [brokenSrc, setBrokenSrc] = useState<string>();
  const unavailable = missing || (src !== undefined && src === brokenSrc);
  const name = fileName(image.path);

  return (
    <Tooltip content={unavailable ? `${name} · ${t("attachments.previewUnavailable")}` : name}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("attachments.previewAria", { name })}
        className="flex h-[120px] w-[160px] max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)] transition-colors duration-[120ms] hover:border-[var(--border-strong)] focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]"
      >
        {unavailable ? (
          <ImageOff className="size-4 text-[var(--fg-subtle)]" strokeWidth={1.5} />
        ) : src ? (
          <img
            src={src}
            alt={name}
            draggable={false}
            onError={() => setBrokenSrc(src)}
            className="size-full object-contain"
          />
        ) : (
          <span className="block size-full animate-pulse bg-[var(--surface)]" />
        )}
      </button>
    </Tooltip>
  );
}

/** Images read by a collapsed run of steps. Tiles have a fixed size so loading never moves the stream. */
export const ReadImageStrip = memo(function ReadImageStrip({
  images,
  cwd,
}: {
  readonly images: readonly ReadImageInfo[];
  readonly cwd?: string;
}) {
  const { t } = useTranslation();
  const hidden = images.length - MAX_THUMBNAILS;
  const openAt = (index: number) =>
    openImageLightbox(
      images.map((image) => {
        // `src` keeps the lightbox on the version the thumbnail shows.
        const src = getCachedImageSrc(image.path, cwd, image.size)?.src;
        return {
          path: image.path,
          name: fileName(image.path),
          size: image.size,
          ...(src ? { src } : {}),
          ...(cwd ? { cwd } : {}),
        };
      }),
      index,
    );

  return (
    <div className="flex flex-wrap items-end gap-1.5">
      {images.slice(0, MAX_THUMBNAILS).map((image, index) => (
        <Thumbnail
          key={`${image.path}\0${image.size}`}
          image={image}
          cwd={cwd}
          onOpen={() => openAt(index)}
        />
      ))}
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => openAt(MAX_THUMBNAILS)}
          aria-label={t("attachments.viewAllAria", { count: images.length })}
          className="h-7 cursor-pointer rounded-md px-2 text-[12px] text-[var(--fg-subtle)] tabular-nums transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
        >
          +{hidden}
        </button>
      )}
    </div>
  );
});
