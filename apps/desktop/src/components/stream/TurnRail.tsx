import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  computeVisibleTurnDots,
  type DotScale,
  type TurnAnchor,
} from "../../lib/turn-navigation.ts";

export interface TurnRailProps {
  readonly turns: readonly TurnAnchor[];
  readonly activeTurnIndex: number;
  readonly onSelectTurn: (turn: TurnAnchor) => void;
}

/** Center-to-center vertical pitch in px (matches Antigravity's ~9.5-10px dot rhythm). */
const SLOT_HEIGHT_PX = 10;
const ACTIVE_BEAD_SIZE_PX = 5.5;

function dotSizeClass(scale: DotScale): string {
  if (scale === "xs") return "size-[2.5px]";
  if (scale === "sm") return "size-[3.5px]";
  return "size-[4.5px]";
}

/**
 * Antigravity-style vertical turn pagination indicator along the left margin
 * of the chat viewport. Tight 10px vertical rhythm, sliding active bead,
 * CSS proximity magnification, and a single gliding preview pill (zero portal flicker).
 */
export const TurnRail = memo(function TurnRail({
  turns,
  activeTurnIndex,
  onSelectTurn,
}: TurnRailProps) {
  const { t } = useTranslation();
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null);
  const [lastPreviewSlot, setLastPreviewSlot] = useState(0);
  const [canGlidePreview, setCanGlidePreview] = useState(false);
  const glideRafRef = useRef<number | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const pendingFocusTurnRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const targetIdx = pendingFocusTurnRef.current;
    if (targetIdx === null) return;
    const btn = navRef.current?.querySelector<HTMLButtonElement>(
      `button[data-turn-index="${targetIdx}"]`,
    );
    if (btn) {
      pendingFocusTurnRef.current = null;
      btn.focus();
    }
  }, [activeTurnIndex, turns.length]);

  const isPreviewOpen = hoveredSlot !== null;

  useEffect(() => {
    if (glideRafRef.current !== null) {
      cancelAnimationFrame(glideRafRef.current);
      glideRafRef.current = null;
    }
    if (isPreviewOpen) {
      // Enable Y-glide on the next frame after opening so fresh entry snaps to target Y
      // without flying from a stale slot, while scrubbing between dots glides smoothly.
      glideRafRef.current = requestAnimationFrame(() => {
        glideRafRef.current = null;
        setCanGlidePreview(true);
      });
    } else {
      setCanGlidePreview(false);
    }
    return () => {
      if (glideRafRef.current !== null) {
        cancelAnimationFrame(glideRafRef.current);
        glideRafRef.current = null;
      }
    };
  }, [isPreviewOpen]);

  if (turns.length < 2) {
    return null;
  }

  const visibleDots = computeVisibleTurnDots(turns, activeTurnIndex);
  const total = turns.length;
  const activeSlotIndex = Math.max(
    0,
    visibleDots.findIndex((d) => d.active),
  );

  const effectivePreviewSlot = Math.min(
    visibleDots.length - 1,
    Math.max(0, hoveredSlot ?? lastPreviewSlot),
  );
  const previewDot = visibleDots[effectivePreviewSlot];
  const previewDisplayIndex = (previewDot?.turn.turnIndex ?? 0) + 1;

  const activateHoverSlot = (slotIdx: number) => {
    setHoveredSlot(slotIdx);
    setLastPreviewSlot(slotIdx);
  };

  const clearHoverSlot = () => {
    setHoveredSlot(null);
  };

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    currentTurnIdx: number,
  ) => {
    if (
      e.key !== "ArrowUp" &&
      e.key !== "ArrowDown" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }
    e.preventDefault();
    let nextIdx = currentTurnIdx;
    if (e.key === "ArrowUp") {
      nextIdx = Math.max(0, currentTurnIdx - 1);
    } else if (e.key === "ArrowDown") {
      nextIdx = Math.min(total - 1, currentTurnIdx + 1);
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = total - 1;
    }
    const target = turns[nextIdx];
    if (!target) return;
    pendingFocusTurnRef.current = nextIdx;
    onSelectTurn(target);
    const nav = e.currentTarget.closest("nav");
    const btn = nav?.querySelector<HTMLButtonElement>(
      `button[data-turn-index="${nextIdx}"]`,
    );
    if (btn) {
      pendingFocusTurnRef.current = null;
      btn.focus();
    }
  };

  const activeBeadY =
    activeSlotIndex * SLOT_HEIGHT_PX +
    (SLOT_HEIGHT_PX - ACTIVE_BEAD_SIZE_PX) / 2;
  const previewCenterY =
    effectivePreviewSlot * SLOT_HEIGHT_PX + SLOT_HEIGHT_PX / 2;

  return (
    <nav
      ref={navRef}
      aria-label={t("stream.turnNavAria")}
      onPointerLeave={clearHoverSlot}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          clearHoverSlot();
        }
      }}
      className="mira-turn-rail-host ui-fade-in pointer-events-none absolute top-1/2 left-1 z-10 -translate-y-1/2 flex-col items-center py-1.5 select-none"
    >
      <div className="mira-turn-rail pointer-events-auto relative flex flex-col items-center">
        {/* Continuous sliding active indicator bead */}
        <span
          aria-hidden="true"
          className="mira-turn-active-bead pointer-events-none absolute top-0 left-1/2 z-10"
          style={{
            transform: `translate3d(-50%, ${activeBeadY}px, 0)`,
          }}
        >
          <span className="mira-turn-active-bead-inner block size-[5.5px] rounded-full bg-[var(--fg)] opacity-90" />
        </span>

        {visibleDots.map(({ turn, active, scale }, slotIdx) => {
          const displayIndex = turn.turnIndex + 1;
          const ariaLabel = turn.preview
            ? t("stream.jumpToTurnWithPreview", {
                index: displayIndex,
                total,
                preview: turn.preview,
              })
            : t("stream.jumpToTurn", { index: displayIndex, total });

          return (
            <button
              key={turn.messageId}
              type="button"
              data-turn-index={turn.turnIndex}
              data-active={active ? "true" : "false"}
              aria-label={ariaLabel}
              aria-current={active ? "step" : undefined}
              onPointerEnter={() => activateHoverSlot(slotIdx)}
              onFocus={() => activateHoverSlot(slotIdx)}
              onClick={() => onSelectTurn(turn)}
              onKeyDown={(e) => handleKeyDown(e, turn.turnIndex)}
              className="mira-turn-slot flex h-[10px] w-7 cursor-pointer items-center justify-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--accent-ring)]"
            >
              <span
                aria-hidden="true"
                className={`mira-turn-dot rounded-full bg-[var(--fg-subtle)] ${dotSizeClass(
                  scale,
                )} ${active ? "opacity-0" : "opacity-38"}`}
              />
            </button>
          );
        })}

        {/* Single gliding preview pill — zero portal remount flicker when scrubbing */}
        {previewDot && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute top-0 left-full ml-1.5 z-20 ${
              canGlidePreview
                ? "transition-transform duration-[150ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
                : "transition-none"
            }`}
            style={{
              transform: `translate3d(0, ${previewCenterY}px, 0)`,
            }}
          >
            <div
              className={`ui-menu-surface flex max-w-[264px] -translate-y-1/2 items-center gap-2 rounded-lg border border-[var(--border-strong)] px-2.5 py-1 text-[12px] whitespace-nowrap text-[var(--fg)] transition-[opacity,transform] duration-[130ms] ease-[var(--ease)] ${
                isPreviewOpen
                  ? "translate-x-0 opacity-100"
                  : "-translate-x-1 opacity-0"
              }`}
            >
              <span className="shrink-0 text-[11px] font-medium text-[var(--fg-subtle)] tabular-nums">
                {previewDisplayIndex}/{total}
              </span>
              <span className="truncate text-[12px] text-[var(--fg)]">
                {previewDot.turn.preview ||
                  t("stream.turnFallbackLabel", { index: previewDisplayIndex })}
              </span>
            </div>
          </div>
        )}
      </div>
    </nav>
  );
});
