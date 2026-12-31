import { BROWSER_POINTER_GLIDE_MS, type BrowserCursorActionKind } from "@mira/ui-api";
import { useLayoutEffect, useRef } from "react";
import { cn } from "../../lib/cn.ts";

const ARC_STEPS = 12;
const LABEL_ROOM_X = 200;
const LABEL_ROOM_Y = 56;

function PointerShape({ kind }: { readonly kind?: BrowserCursorActionKind }) {
  const paint = { fill: "var(--accent)", stroke: "var(--bg)" };
  if (kind === "fill") {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" className="-translate-x-1/2 -translate-y-1/2" style={paint}>
        <path
          d="M7 2h3.5L12 3l1.5-1H17v3h-3.5v14H17v3h-3.5L12 21l-1.5 1H7v-3h3.5V5H7z"
          strokeWidth="1.25"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (kind === "scroll") {
    return (
      <svg width="20" height="20" viewBox="0 0 24 24" className="-translate-x-1/2 -translate-y-1/2" style={paint}>
        <path d="M12 1l6 7H6zM12 23l-6-7h12z" strokeWidth="1.25" strokeLinejoin="round" />
        <circle cx="12" cy="12" r="2.5" strokeWidth="1.25" />
      </svg>
    );
  }
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" style={paint}>
      <path d="M1 1l17 7.5-7.6 2.2L7.6 18z" strokeWidth="1.75" strokeLinejoin="round" />
    </svg>
  );
}

/** Agent pointer: glides to each target on a shallow arc, carrying the current step. */
export function BrowserAgentPointer({
  x,
  y,
  stageWidth,
  stageHeight,
  kind,
  pressKey,
  motion,
  pulse,
  label,
}: {
  readonly x: number;
  readonly y: number;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly kind?: BrowserCursorActionKind;
  /** Changes on every click to replay the press. */
  readonly pressKey?: number;
  readonly motion: boolean;
  readonly pulse: boolean;
  readonly label: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const placedRef = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.offsetParent;
    if (!el || !parent) return;
    // Start from where the pointer is on screen, even in the middle of a glide.
    const from = el.getBoundingClientRect();
    const origin = parent.getBoundingClientRect();
    const x0 = from.left - origin.left;
    const y0 = from.top - origin.top;
    for (const running of el.getAnimations()) running.cancel();
    el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    const distance = Math.hypot(x - x0, y - y0);
    const animate = motion && placedRef.current && distance > 2;
    placedRef.current = true;
    if (!animate) return;
    const bend = Math.min(48, distance * 0.16) / distance;
    const cx = (x0 + x) / 2 + (y - y0) * bend;
    const cy = (y0 + y) / 2 - (x - x0) * bend;
    el.animate(
      Array.from({ length: ARC_STEPS + 1 }, (_, i) => {
        const t = i / ARC_STEPS;
        const u = 1 - t;
        const px = u * u * x0 + 2 * u * t * cx + t * t * x;
        const py = u * u * y0 + 2 * u * t * cy + t * t * y;
        return { transform: `translate3d(${px}px, ${py}px, 0)` };
      }),
      { duration: BROWSER_POINTER_GLIDE_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }, [x, y, motion]);

  return (
    <div ref={ref} className="absolute top-0 left-0 z-10 size-0">
      <span className="mira-browser-halo absolute -top-4 -left-4 size-8 rounded-full" />
      <div
        key={pressKey}
        style={{ animationDelay: `${BROWSER_POINTER_GLIDE_MS}ms` }}
        className={cn("relative size-5 drop-shadow-md", motion && pressKey && "mira-browser-cursor-press")}
      >
        {/* Keyed by shape so a change of action morphs in. */}
        <div
          key={kind === "fill" || kind === "scroll" ? kind : "arrow"}
          className={cn("size-5", motion && "mira-browser-shape-in")}
        >
          <PointerShape kind={kind} />
        </div>
      </div>
      {label && (
        <span
          className={cn(
            "absolute max-w-[180px] truncate rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap text-[var(--bg)] shadow-[var(--shadow-control)]",
            x > stageWidth - LABEL_ROOM_X ? "right-1" : "left-4",
            y > stageHeight - LABEL_ROOM_Y ? "bottom-2" : "top-5",
            pulse && "mira-browser-thinking",
          )}
        >
          {label}
        </span>
      )}
    </div>
  );
}
