import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";

// Proportional width (~20% of viewport, 260 at 1300px)
// clamped to 200–400; release below 140 collapses, 140–200 snaps back to 200;
// double-click resets to default proportion; dragging right from the left edge
// when collapsed expands at >= 140.
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 400;
export const SIDEBAR_DEFAULT = 260;
export const SIDEBAR_REFERENCE_VIEWPORT = 1300;
export const SIDEBAR_DEFAULT_RATIO = SIDEBAR_DEFAULT / SIDEBAR_REFERENCE_VIEWPORT;
export const SIDEBAR_RATIO_MIN = 0.04;
export const SIDEBAR_RATIO_MAX = 0.6;
export const SIDEBAR_COLLAPSE_BELOW = 140;
export const SIDEBAR_MAIN_MIN = 360;

export interface SidebarDragPreview {
  width: number;
  willCollapse: boolean;
}

export function clampSidebarRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) {
    return SIDEBAR_DEFAULT_RATIO;
  }
  return Math.min(SIDEBAR_RATIO_MAX, Math.max(SIDEBAR_RATIO_MIN, ratio));
}

export function resolveSidebarRatio(
  widthPx: number,
  viewportWidth?: number,
): number {
  const safeViewport =
    viewportWidth !== undefined &&
    Number.isFinite(viewportWidth) &&
    viewportWidth > 0
      ? viewportWidth
      : SIDEBAR_REFERENCE_VIEWPORT;
  return clampSidebarRatio(widthPx / safeViewport);
}

export function resolveProportionalSidebarWidth(
  ratio: number,
  viewportWidth: number,
  max = SIDEBAR_MAX,
): number {
  const safeViewport =
    Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : SIDEBAR_REFERENCE_VIEWPORT;
  return clampSidebarWidth(
    Math.round(safeViewport * clampSidebarRatio(ratio)),
    max,
  );
}

/**
 * Effective maximum sidebar width given the current viewport width so the
 * main content area always retains at least SIDEBAR_MAIN_MIN (360px).
 */
export function getEffectiveSidebarMax(viewportWidth?: number): number {
  if (viewportWidth === undefined || !Number.isFinite(viewportWidth)) {
    return SIDEBAR_MAX;
  }
  return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, viewportWidth - SIDEBAR_MAIN_MIN));
}

export function clampSidebarWidth(raw: number, max = SIDEBAR_MAX): number {
  return Math.min(max, Math.max(SIDEBAR_MIN, raw));
}

/** Hard-stop live preview width to [SIDEBAR_MIN, max] so sidebar content never squishes. */
export function clampSidebarPreview(raw: number, max = SIDEBAR_MAX): number {
  return Math.min(max, Math.max(SIDEBAR_MIN, raw));
}

/** Pure preview helper for dragging the left-edge expander while collapsed. */
export function resolveEdgeExpandPreview(
  raw: number,
  max = SIDEBAR_MAX,
): SidebarDragPreview {
  const willCollapse = raw < SIDEBAR_COLLAPSE_BELOW;
  const width = willCollapse
    ? Math.min(max, Math.max(0, raw))
    : clampSidebarPreview(raw, max);
  return { width, willCollapse };
}

/** Pure release rule, exported for tests: `null` means collapse. */
export function resolveSidebarRelease(raw: number, max = SIDEBAR_MAX): number | null {
  return raw < SIDEBAR_COLLAPSE_BELOW ? null : clampSidebarWidth(raw, max);
}

/** Pure release rule for left-edge drag-to-expand: `null` means stay collapsed. */
export function resolveEdgeExpandRelease(raw: number, max = SIDEBAR_MAX): number | null {
  return resolveSidebarRelease(raw, max);
}

function setDragBodyStyles(active: boolean) {
  document.body.style.cursor = active ? "col-resize" : "";
  document.body.style.userSelect = active ? "none" : "";
}

export function SidebarResizer({
  width,
  maxWidth,
  onPreview,
  onCommit,
  onReset,
  onCollapse,
  onCancel,
}: {
  width: number;
  /** Max width from the split-layout solver (viewport-derived; never read from `window` here). */
  maxWidth: number;
  /** Live preview while dragging: visual width hard-stopped to [SIDEBAR_MIN, effectiveMax]. */
  onPreview: (preview: SidebarDragPreview) => void;
  onCommit: (w: number) => void;
  /** Optional reset handler when double-clicking the resizer (resets proportional ratio). */
  onReset?: () => void;
  onCollapse: () => void;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const start = useRef<{ x: number; w: number } | null>(null);
  useEffect(() => {
    return () => {
      if (start.current) {
        start.current = null;
        setDragBodyStyles(false);
      }
    };
  }, []);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: width };
    setDragBodyStyles(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const raw = start.current.w + e.clientX - start.current.x;
    onPreview({
      width: clampSidebarPreview(raw, maxWidth),
      willCollapse: raw < SIDEBAR_COLLAPSE_BELOW,
    });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const raw = start.current.w + e.clientX - start.current.x;
    start.current = null;
    setDragBodyStyles(false);
    const next = resolveSidebarRelease(raw, maxWidth);
    if (next === null) onCollapse();
    else onCommit(next);
  };

  const onPointerCancel = () => {
    if (!start.current) return;
    start.current = null;
    setDragBodyStyles(false);
    onCancel?.();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("sidebar.resize")}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={Math.round(maxWidth)}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onDoubleClick={() => {
        if (onReset) {
          onReset();
        } else {
          onCommit(clampSidebarWidth(SIDEBAR_DEFAULT, maxWidth));
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          onCommit(clampSidebarWidth(width - 16, maxWidth));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          onCommit(clampSidebarWidth(width + 16, maxWidth));
        }
      }}
      className="group/resize relative z-10 -mx-[3px] w-1.5 shrink-0 cursor-col-resize touch-none focus-visible:outline-none"
    >
      <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors duration-[120ms] group-hover/resize:bg-[var(--border-strong)] group-focus-visible/resize:bg-[var(--border-strong)] group-active/resize:bg-[var(--border-strong)]" />
    </div>
  );
}

/**
 * 6px left-edge hit zone rendered while the sidebar is collapsed.
 * Starts below the 48px macOS traffic-light/header strip so it never blocks
 * window controls. Dragging right previews the sidebar opening live; releasing
 * at >= SIDEBAR_COLLAPSE_BELOW expands and commits the clamped width.
 */
export function SidebarEdgeExpander({
  maxWidth,
  onPreview,
  onExpand,
  onCancel,
}: {
  maxWidth: number;
  onPreview: (preview: SidebarDragPreview) => void;
  onExpand: (w?: number) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const dragging = useRef(false);
  useEffect(() => {
    return () => {
      if (dragging.current) {
        dragging.current = false;
        setDragBodyStyles(false);
      }
    };
  }, []);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    setDragBodyStyles(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    onPreview(resolveEdgeExpandPreview(e.clientX, maxWidth));
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    setDragBodyStyles(false);
    const next = resolveEdgeExpandRelease(e.clientX, maxWidth);
    if (next === null) onCancel();
    else onExpand(next);
  };

  const onPointerCancel = () => {
    if (!dragging.current) return;
    dragging.current = false;
    setDragBodyStyles(false);
    onCancel();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("app.expandSidebar")}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onExpand();
        }
      }}
      className="group/edge pointer-events-auto absolute bottom-0 left-0 top-11 z-20 w-1.5 cursor-col-resize touch-none focus-visible:outline-none"
    >
      <span className="absolute inset-y-0 left-0 w-px bg-transparent transition-colors duration-[120ms] group-hover/edge:bg-[var(--border-strong)] group-focus-visible/edge:bg-[var(--border-strong)] group-active/edge:bg-[var(--border-strong)]" />
    </div>
  );
}
