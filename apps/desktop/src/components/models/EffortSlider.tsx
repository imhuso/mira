import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from "react";
import { cn } from "../../lib/cn.ts";

/**
 * Pure helper: maps a horizontal pointer coordinate inside a 28px-tall capsule track
 * (`1px` border + `3px` inner clearance + `20px` thumb => `14px` outer center inset
 * on each side, `trackWidth - 28` travel) to a clamped `[0, 1]` travel fraction,
 * applying gentle magnetic pull near detents.
 */
export function resolveSliderFraction(
  clientX: number,
  trackLeft: number,
  trackWidth: number,
  stopCount: number,
  magneticRadius = 0.04,
): number {
  if (stopCount <= 1) return 1;
  const travel = Math.max(1, trackWidth - 28);
  const raw = Math.min(1, Math.max(0, (clientX - trackLeft - 14) / travel));
  const nearestIdx = Math.round(raw * (stopCount - 1));
  const stopFrac = nearestIdx / (stopCount - 1);
  const dist = raw - stopFrac;
  if (Math.abs(dist) <= magneticRadius) {
    // Softly pull 55% closer to the detent center while still feeling continuous
    return stopFrac + dist * 0.45;
  }
  return raw;
}

export function resolveNearestStopIndex(fraction: number, stopCount: number): number {
  if (stopCount <= 1) return 0;
  const clamped = Math.min(1, Math.max(0, fraction));
  return Math.min(stopCount - 1, Math.max(0, Math.round(clamped * (stopCount - 1))));
}

export function stopIndexToFraction(index: number, stopCount: number): number {
  if (stopCount <= 1) return 1;
  const clampedIdx = Math.min(stopCount - 1, Math.max(0, index));
  return clampedIdx / (stopCount - 1);
}

export interface EffortSliderProps {
  readonly levels: readonly string[];
  readonly activeIndex: number;
  readonly ariaLabel: string;
  readonly valueText: string;
  readonly onPreviewIndex?: (index: number | null) => void;
  readonly onCommitIndex: (index: number) => void;
}

/**
 * GPT-style tactile capsule slider with discrete detent dots, progressive fill,
 * 1:1 pointer tracking with magnetic detents, and smooth spring-like snap on release.
 */
export function EffortSlider({
  levels,
  activeIndex,
  ariaLabel,
  valueText,
  onPreviewIndex,
  onCommitIndex,
}: EffortSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const activePointerId = useRef<number | null>(null);

  const count = levels.length;
  const safeActiveIdx = Math.min(Math.max(0, activeIndex), Math.max(0, count - 1));
  const isDragging = dragFraction !== null;
  const effectiveFraction = dragFraction ?? stopIndexToFraction(safeActiveIdx, count);
  const displayIndex = isDragging ? resolveNearestStopIndex(dragFraction, count) : safeActiveIdx;

  const computeFractionFromEvent = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return stopIndexToFraction(safeActiveIdx, count);
    const rect = el.getBoundingClientRect();
    return resolveSliderFraction(clientX, rect.left, rect.width, count);
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || count <= 1) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    activePointerId.current = e.pointerId;
    const frac = computeFractionFromEvent(e.clientX);
    const idx = resolveNearestStopIndex(frac, count);
    setDragFraction(frac);
    onPreviewIndex?.(idx);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== e.pointerId) return;
    const frac = computeFractionFromEvent(e.clientX);
    const idx = resolveNearestStopIndex(frac, count);
    setDragFraction(frac);
    onPreviewIndex?.(idx);
  };

  const finishDrag = (clientX: number, pointerId: number) => {
    if (activePointerId.current !== pointerId) return;
    activePointerId.current = null;
    const frac = computeFractionFromEvent(clientX);
    const finalIdx = resolveNearestStopIndex(frac, count);
    setDragFraction(null);
    onPreviewIndex?.(null);
    onCommitIndex(finalIdx);
  };

  const cancelDrag = (pointerId: number) => {
    if (activePointerId.current !== pointerId) return;
    activePointerId.current = null;
    setDragFraction(null);
    onPreviewIndex?.(null);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (count <= 1) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      nextIdx = Math.min(count - 1, safeActiveIdx + 1);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      nextIdx = Math.max(0, safeActiveIdx - 1);
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = count - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      if (nextIdx !== safeActiveIdx) {
        onCommitIndex(nextIdx);
      }
    }
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, count - 1)}
      aria-valuenow={displayIndex}
      aria-valuetext={valueText}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishDrag(e.clientX, e.pointerId)}
      onPointerCancel={(e) => cancelDrag(e.pointerId)}
      onKeyDown={handleKeyDown}
      className={cn(
        // `touch-target`: on coarse pointers an invisible ::after grows the hit zone to
        // 44px tall while the visual capsule stays 28px (pointer math uses the track rect).
        "touch-target relative flex h-7 w-full items-center rounded-full border border-[var(--slider-track-border)] bg-[var(--slider-track)] select-none touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]",
        count > 1 ? (isDragging ? "cursor-grabbing" : "cursor-pointer") : "cursor-default",
      )}
    >
      {/* Progressive active track fill (3px symmetric inner inset around 20px thumb) */}
      <span
        aria-hidden="true"
        style={{
          width: `calc(20px + ${effectiveFraction} * (100% - 26px))`,
        }}
        className={cn(
          "pointer-events-none absolute top-[3px] bottom-[3px] left-[3px] rounded-full bg-[var(--slider-fill)]",
          !isDragging &&
            "transition-[width] duration-[160ms] [transition-timing-function:var(--ease)]",
        )}
      />

      {/* Discrete detent dots */}
      {levels.map((lvl, idx) => {
        const stopFrac = stopIndexToFraction(idx, count);
        const passed = idx < displayIndex;
        const underThumb = !isDragging && idx === displayIndex;
        return (
          <span
            key={lvl}
            aria-hidden="true"
            style={{
              left: `calc(13px + ${stopFrac} * (100% - 26px))`,
            }}
            className={cn(
              "pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-[background-color,opacity] duration-[120ms]",
              underThumb && "opacity-0",
              passed ? "bg-[var(--slider-dot-passed)]" : "bg-[var(--slider-dot)]",
            )}
          />
        );
      })}

      {/* Jewel-like 20px circular thumb */}
      <span
        aria-hidden="true"
        style={{
          left: `calc(3px + ${effectiveFraction} * (100% - 26px))`,
        }}
        className={cn(
          "pointer-events-none absolute top-1/2 size-5 -translate-y-1/2 rounded-full bg-[var(--slider-thumb)] shadow-[var(--slider-thumb-shadow)]",
          isDragging
            ? "scale-[1.08]"
            : "transition-[left,transform] duration-[160ms] [transition-timing-function:var(--ease)]",
        )}
      />
    </div>
  );
}
