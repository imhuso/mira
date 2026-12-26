import { cn } from "../../lib/cn.ts";

export interface EffortMeterIconProps {
  readonly level: string;
  readonly className?: string;
}

/**
 * Compact 3-bar stepped gauge (with top-left spark for xhigh/max and slash for off)
 * inspired by GPT / Codex reasoning effort indicators.
 */
export function EffortMeterIcon({ level, className }: EffortMeterIconProps) {
  const normalized = level.trim().toLowerCase();
  const isOff = normalized === "off" || normalized === "none";
  const litBars = isOff
    ? 0
    : normalized === "minimal" || normalized === "low"
      ? 1
      : normalized === "medium"
        ? 2
        : 3;
  const isMaxed = normalized === "xhigh" || normalized === "max";

  return (
    <svg
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", className)}
    >
      {/* Bar 1 (low) */}
      <rect
        x="1.75"
        y="7.75"
        width="2.35"
        height="4.5"
        rx="1"
        fill="currentColor"
        fillOpacity={litBars >= 1 ? 1 : 0.24}
      />
      {/* Bar 2 (medium) */}
      <rect
        x="5.8"
        y="4.75"
        width="2.35"
        height="7.5"
        rx="1"
        fill="currentColor"
        fillOpacity={litBars >= 2 ? 1 : 0.24}
      />
      {/* Bar 3 (high) */}
      <rect
        x="9.85"
        y="1.75"
        width="2.35"
        height="10.5"
        rx="1"
        fill="currentColor"
        fillOpacity={litBars >= 3 ? 1 : 0.24}
      />
      {isMaxed && (
        <path
          d="M3.1 1.3L3.55 2.55L4.8 3L3.55 3.45L3.1 4.7L2.65 3.45L1.4 3L2.65 2.55L3.1 1.3Z"
          fill="currentColor"
        />
      )}
      {isOff && (
        <path
          d="M2 12L12 2"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeOpacity="0.65"
        />
      )}
    </svg>
  );
}
