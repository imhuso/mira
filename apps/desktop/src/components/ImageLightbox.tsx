import { copyText } from "../lib/clipboard.ts";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ImageOff,
  Link2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  copyImageSrcToClipboard,
  formatAttachmentSize,
  getCachedImageSrc,
  loadImageSrc,
} from "../lib/attachment-client.ts";
import { cn } from "../lib/cn.ts";
import { isDesktopShell } from "../lib/shell/index.ts";
import { usePresence } from "../lib/use-ui-motion.ts";
import { OpenInControl } from "./OpenInControl.tsx";
import { IconButton } from "./ui/icon-button.tsx";

export interface LightboxImageItem {
  readonly src?: string;
  readonly path?: string;
  readonly cwd?: string;
  readonly name?: string;
  readonly size?: number;
}

interface LightboxOpenDetail {
  readonly items: readonly LightboxImageItem[];
  readonly index: number;
}

const LIGHTBOX_OPEN_EVENT = "mira:open-image-lightbox";

export function openImageLightbox(
  items: readonly LightboxImageItem[],
  initialIndex = 0,
): void {
  if (typeof window === "undefined" || items.length === 0) return;
  const clamped = Math.max(0, Math.min(items.length - 1, initialIndex));
  window.dispatchEvent(
    new CustomEvent<LightboxOpenDetail>(LIGHTBOX_OPEN_EVENT, {
      detail: { items, index: clamped },
    }),
  );
}

export function ImageLightbox() {
  const { t } = useTranslation();
  const [state, setState] = useState<LightboxOpenDetail | null>(null);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [dragOrigin, setDragOrigin] = useState({ x: 0, y: 0 });
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [copiedKind, setCopiedKind] = useState<"image" | "path" | null>(null);
  const previousActiveElementRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const isOpen = Boolean(state?.items[state.index]);
  const { mounted, closing } = usePresence(isOpen, 130);
  const lastStateRef = useRef<LightboxOpenDetail | null>(state);
  if (state?.items[state.index]) {
    lastStateRef.current = state;
  }
  const activeState = state ?? (closing ? lastStateRef.current : null);
  const current = activeState ? activeState.items[activeState.index] : undefined;
  const total = activeState?.items.length ?? 0;

  const resetTransform = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<LightboxOpenDetail>).detail;
      if (!detail || detail.items.length === 0) return;
      if (document.activeElement instanceof HTMLElement) {
        previousActiveElementRef.current = document.activeElement;
      }
      setState(detail);
      setScale(1);
      setPan({ x: 0, y: 0 });
      setDims(null);
      setCopiedKind(null);
    };
    window.addEventListener(LIGHTBOX_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(LIGHTBOX_OPEN_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (isOpen) {
      const raf = requestAnimationFrame(() => {
        closeButtonRef.current?.focus();
      });
      return () => cancelAnimationFrame(raf);
    }
    const prev = previousActiveElementRef.current;
    if (prev && prev.isConnected) {
      previousActiveElementRef.current = null;
      requestAnimationFrame(() => prev.focus());
    }
  }, [isOpen]);

  useEffect(() => {
    if (!current) {
      setResolvedSrc(null);
      setMissing(false);
      return;
    }
    setDims(null);
    setCopiedKind(null);
    if (current.src) {
      setResolvedSrc(current.src);
      setMissing(false);
      return;
    }
    if (!current.path) {
      setResolvedSrc(null);
      setMissing(true);
      return;
    }
    const cached = getCachedImageSrc(current.path, current.cwd);
    if (cached?.status === "ready" && cached.src) {
      setResolvedSrc(cached.src);
      setMissing(false);
      return;
    }
    let cancelled = false;
    setResolvedSrc(null);
    setMissing(false);
    void loadImageSrc(current.path, current.cwd).then((res) => {
      if (cancelled) return;
      if (res.status === "ready" && res.src) {
        setResolvedSrc(res.src);
        setMissing(false);
      } else {
        setResolvedSrc(null);
        setMissing(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [current]);

  const goOffset = useCallback(
    (delta: number) => {
      setState((prev) => {
        if (!prev || prev.items.length <= 1) return prev;
        const nextIdx =
          (prev.index + delta + prev.items.length) % prev.items.length;
        return { ...prev, index: nextIdx };
      });
      resetTransform();
    },
    [resetTransform],
  );

  useEffect(() => {
    if (!state) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setState(null);
      } else if (e.key === "ArrowLeft" && state.items.length > 1) {
        e.preventDefault();
        goOffset(-1);
      } else if (e.key === "ArrowRight" && state.items.length > 1) {
        e.preventDefault();
        goOffset(1);
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        setScale((s) => Math.min(4, Math.round((s + 0.25) * 100) / 100));
      } else if (e.key === "-") {
        e.preventDefault();
        setScale((s) => {
          const next = Math.max(0.5, Math.round((s - 0.25) * 100) / 100);
          if (next <= 1) setPan({ x: 0, y: 0 });
          return next;
        });
      } else if (e.key === "0") {
        e.preventDefault();
        resetTransform();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [goOffset, resetTransform, state]);

  if (!mounted || !activeState || !current || typeof document === "undefined") {
    return null;
  }

  const displayName =
    current.name ||
    current.path?.split("/").filter(Boolean).pop() ||
    t("attachments.imageFallbackName");
  const sizeLabel = formatAttachmentSize(current.size);

  const handleCopyImage = async () => {
    if (!resolvedSrc) return;
    const ok = await copyImageSrcToClipboard(resolvedSrc);
    if (ok) {
      setCopiedKind("image");
      setTimeout(() => setCopiedKind(null), 1500);
    }
  };

  const handleCopyPath = () => {
    if (!current.path) return;
    void copyText(current.path).then(() => {
      setCopiedKind("path");
      setTimeout(() => setCopiedKind(null), 1500);
    });
  };

  const isIdentityTransform = scale === 1 && pan.x === 0 && pan.y === 0;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={displayName}
      data-closing={closing ? "true" : undefined}
      className="ui-backdrop fixed inset-0 z-50 flex flex-col pt-[var(--safe-top)] pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)] select-none"
      onMouseDown={(e) => {
        if (!closing && e.target === e.currentTarget) setState(null);
      }}
      onWheel={(e) => {
        if (closing) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.2 : -0.2;
        setScale((prev) => {
          const next = Math.max(
            0.5,
            Math.min(4, Math.round((prev + delta) * 100) / 100),
          );
          if (next <= 1) setPan({ x: 0, y: 0 });
          return next;
        });
      }}
    >
      {/* Top toolbar */}
      <div
        className={cn(
          "flex min-h-11 shrink-0 items-center justify-between gap-3 px-4 max-sm:flex-col-reverse max-sm:items-end max-sm:gap-2 max-sm:pt-2",
          isDesktopShell() && "pl-[76px]",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex max-w-full min-w-0 items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface-raised)] px-3.5 py-1 text-[12.5px] shadow-[var(--shadow-pop)]">
          <span className="max-w-[280px] truncate font-medium text-[var(--fg)]">
            {displayName}
          </span>
          {dims && (
            <span className="shrink-0 font-mono text-[11.5px] whitespace-nowrap text-[var(--fg-subtle)] tabular-nums">
              {dims.w}×{dims.h}
            </span>
          )}
          {sizeLabel && (
            <span className="shrink-0 font-mono text-[11.5px] whitespace-nowrap text-[var(--fg-subtle)] tabular-nums">
              {sizeLabel}
            </span>
          )}
          {total > 1 && (
            <span className="shrink-0 font-mono text-[11.5px] whitespace-nowrap text-[var(--fg-muted)] tabular-nums">
              {activeState.index + 1} / {total}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface-raised)] p-1 shadow-[var(--shadow-pop)]">
          <IconButton
            label={t("attachments.zoomOut")}
            onClick={() =>
              setScale((s) => {
                const next = Math.max(0.5, Math.round((s - 0.25) * 100) / 100);
                if (next <= 1) setPan({ x: 0, y: 0 });
                return next;
              })
            }
          >
            <ZoomOut strokeWidth={1.5} />
          </IconButton>
          <button
            type="button"
            onClick={resetTransform}
            aria-label={t("attachments.resetZoom")}
            className="inline-flex h-7 min-w-[52px] cursor-pointer items-center justify-center rounded-md px-1.5 font-mono text-[11.5px] text-[var(--fg-muted)] tabular-nums transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            {Math.round(scale * 100)}%
          </button>
          <IconButton
            label={t("attachments.zoomIn")}
            onClick={() =>
              setScale((s) => Math.min(4, Math.round((s + 0.25) * 100) / 100))
            }
          >
            <ZoomIn strokeWidth={1.5} />
          </IconButton>
          <IconButton
            label={t("attachments.resetZoom")}
            disabled={scale === 1 && pan.x === 0 && pan.y === 0}
            onClick={resetTransform}
          >
            <RotateCcw strokeWidth={1.5} />
          </IconButton>

          <span className="mx-0.5 h-4 w-px bg-[var(--border)]" />

          {!missing && (
            <IconButton
              label={
                copiedKind === "image"
                  ? t("code.copied")
                  : t("attachments.copyImage")
              }
              disabled={!resolvedSrc}
              onClick={() => void handleCopyImage()}
            >
              {copiedKind === "image" ? (
                <Check className="text-[var(--success)]" strokeWidth={2} />
              ) : (
                <Copy strokeWidth={1.5} />
              )}
            </IconButton>
          )}

          {current.path && (
            <IconButton
              label={
                copiedKind === "path"
                  ? t("code.copied")
                  : t("attachments.copyPath")
              }
              onClick={handleCopyPath}
            >
              {copiedKind === "path" ? (
                <Check className="text-[var(--success)]" strokeWidth={2} />
              ) : (
                <Link2 strokeWidth={1.5} />
              )}
            </IconButton>
          )}

          {current.path && (
            <OpenInControl
              targetPath={current.path}
              cwd={current.cwd}
              targetKind="file"
              variant="icon"
              iconSize="md"
              showCopyPath={false}
            />
          )}

          <IconButton
            ref={closeButtonRef}
            label={t("attachments.closePreview")}
            shortcut="Esc"
            onClick={() => setState(null)}
          >
            <X strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>

      {/* Main viewport */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-6 max-sm:p-3"
        onClick={(e) => {
          if (!closing && e.target === e.currentTarget) setState(null);
        }}
      >
        {total > 1 && (
          <div
            className="absolute left-4 z-10 rounded-full border border-[var(--border)] bg-[var(--surface-raised)] p-0.5 shadow-[var(--shadow-pop)]"
            onClick={(e) => e.stopPropagation()}
          >
            <IconButton
              label={t("attachments.prevImage")}
              onClick={() => goOffset(-1)}
            >
              <ChevronLeft strokeWidth={1.75} />
            </IconButton>
          </div>
        )}

        {resolvedSrc ? (
          <img
            src={resolvedSrc}
            alt={displayName}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight) {
                setDims({ w: el.naturalWidth, h: el.naturalHeight });
              }
            }}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (scale > 1) resetTransform();
              else setScale(2);
            }}
            onPointerDown={(e) => {
              if (scale <= 1) return;
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
              setDragOrigin({ x: e.clientX - pan.x, y: e.clientY - pan.y });
            }}
            onPointerMove={(e) => {
              if (!dragging) return;
              setPan({
                x: e.clientX - dragOrigin.x,
                y: e.clientY - dragOrigin.y,
              });
            }}
            onPointerUp={() => setDragging(false)}
            onPointerCancel={() => setDragging(false)}
            data-closing={
              closing && isIdentityTransform ? "true" : undefined
            }
            style={
              isIdentityTransform
                ? undefined
                : {
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${scale})`,
                  }
            }
            className={cn(
              "ui-pop max-h-full max-w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] object-contain shadow-[var(--shadow-pop)]",
              scale > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
              !dragging && "transition-transform duration-[120ms]",
            )}
          />
        ) : missing ? (
          <div
            data-closing={closing ? "true" : undefined}
            onClick={(e) => e.stopPropagation()}
            className="ui-pop flex flex-col items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-raised)] px-6 py-5 text-[13px] text-[var(--fg-muted)] shadow-[var(--shadow-pop)]"
          >
            <ImageOff className="size-6 text-[var(--fg-subtle)]" strokeWidth={1.5} />
            <span>{t("attachments.missingFile")}</span>
          </div>
        ) : (
          <div className="size-32 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
        )}

        {total > 1 && (
          <div
            className="absolute right-4 z-10 rounded-full border border-[var(--border)] bg-[var(--surface-raised)] p-0.5 shadow-[var(--shadow-pop)]"
            onClick={(e) => e.stopPropagation()}
          >
            <IconButton
              label={t("attachments.nextImage")}
              onClick={() => goOffset(1)}
            >
              <ChevronRight strokeWidth={1.75} />
            </IconButton>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
