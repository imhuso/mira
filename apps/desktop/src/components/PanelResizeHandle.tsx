import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn.ts";
import { useLayoutMode } from "../lib/layout-mode.ts";
import {
  INSPECTOR_DEFAULT,
  INSPECTOR_MIN,
  clampInspectorPreview,
  resolveInspectorDragPreview,
  resolveInspectorRelease,
} from "../lib/split-layout.ts";

export interface PanelResizePreview {
  readonly width: number | null;
  readonly willCollapse: boolean;
}

export interface PanelResizeHandleProps {
  /** Current rendered panel width in px. */
  readonly width: number;
  /** Maximum allowed docked width in px. */
  readonly maxWidth: number;
  /** Width restored on double-click (defaults to INSPECTOR_DEFAULT). */
  readonly defaultWidth?: number;
  /** Minimum docked width for ARIA range (defaults to INSPECTOR_MIN). */
  readonly minWidth?: number;
  /** Accessible label describing what this handle resizes. */
  readonly ariaLabel: string;
  /** Whether dragging is currently disabled (e.g. overlay mode). */
  readonly disabled?: boolean;
  /** Live drag preview updates (null width when drag ends). */
  readonly onPreviewChange?: (preview: PanelResizePreview) => void;
  /** Called with the committed width on pointer release, double-click, or keyboard step. */
  readonly onCommitWidth: (width: number) => void;
  /** Called when the user drags below the collapse threshold and releases. */
  readonly onCollapse: () => void;
}

/**
 * Shared left-edge drag resize handle for docked right-hand sidebars
 * (Inspector panel and Secretary workbench).
 * Hidden automatically outside `wide` layout mode (`medium` / `compact`).
 */
export function PanelResizeHandle({
  width,
  maxWidth,
  defaultWidth = INSPECTOR_DEFAULT,
  minWidth = INSPECTOR_MIN,
  ariaLabel,
  disabled = false,
  onPreviewChange,
  onCommitWidth,
  onCollapse,
}: PanelResizeHandleProps) {
  const layoutMode = useLayoutMode();
  const [isDragging, setIsDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
    };
  }, []);

  if (layoutMode !== "wide" || disabled) {
    return null;
  }

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || disabled) return;
    e.preventDefault();
    cleanupRef.current?.();
    const startX = e.clientX;
    const startWidth = width;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    setIsDragging(true);

    const onMove = (ev: PointerEvent) => {
      const rawNext = startWidth + (startX - ev.clientX);
      const preview = resolveInspectorDragPreview(rawNext, maxWidth);
      onPreviewChange?.({
        width: preview.width,
        willCollapse: preview.willCollapse,
      });
    };

    const cleanup = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onCancel);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setIsDragging(false);
      onPreviewChange?.({ width: null, willCollapse: false });
      cleanupRef.current = null;
    };

    const finish = (ev: PointerEvent, cancelled: boolean) => {
      cleanup();
      if (cancelled) return;
      const rawNext = startWidth + (startX - ev.clientX);
      const next = resolveInspectorRelease(rawNext, maxWidth);
      if (next === null) {
        onCollapse();
      } else {
        onCommitWidth(next);
      }
    };

    const onUp = (ev: PointerEvent) => finish(ev, false);
    const onCancel = (ev: PointerEvent) => finish(ev, true);

    cleanupRef.current = cleanup;
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onCancel);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuemin={minWidth}
      aria-valuemax={Math.round(maxWidth)}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onDoubleClick={() =>
        onCommitWidth(clampInspectorPreview(defaultWidth, maxWidth))
      }
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          onCommitWidth(clampInspectorPreview(width + 16, maxWidth));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          onCommitWidth(clampInspectorPreview(width - 16, maxWidth));
        }
      }}
      className="group/presize absolute inset-y-0 left-0 z-30 flex w-[6px] cursor-col-resize touch-none items-center justify-start focus-visible:outline-none"
    >
      <div
        className={cn(
          "h-full w-px transition-colors duration-[120ms]",
          isDragging
            ? "bg-[var(--border-strong)]"
            : "bg-transparent group-hover/presize:bg-[var(--border-strong)] group-focus-visible/presize:bg-[var(--brand)]",
        )}
      />
    </div>
  );
}
