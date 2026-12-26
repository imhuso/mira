import { memo, useId } from "react";
import { cn } from "../../lib/cn.ts";

export interface PerfSparklineProps {
  readonly values: readonly number[];
  readonly min?: number;
  readonly max?: number;
  readonly tone?: "neutral" | "success" | "warning" | "danger";
  readonly width?: number;
  readonly height?: number;
  readonly className?: string;
}

const TONE_VARS: Record<NonNullable<PerfSparklineProps["tone"]>, string> = {
  neutral: "var(--fg-muted)",
  success: "var(--success)",
  warning: "var(--warning)",
  danger: "var(--danger)",
};

export const PerfSparkline = memo(function PerfSparkline({
  values,
  min: explicitMin,
  max: explicitMax,
  tone = "neutral",
  width = 72,
  height = 20,
  className,
}: PerfSparklineProps) {
  const gradId = useId();
  const color = TONE_VARS[tone];

  if (values.length < 2) {
    const midY = (height / 2).toFixed(1);
    return (
      <svg
        aria-hidden="true"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className={cn("shrink-0 overflow-visible", className)}
      >
        <line
          x1="1"
          y1={midY}
          x2={width - 1}
          y2={midY}
          stroke="var(--border-strong)"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
      </svg>
    );
  }

  let lo = explicitMin ?? Math.min(...values);
  let hi = explicitMax ?? Math.max(...values);
  if (hi - lo < 1e-6) {
    lo = Math.max(0, lo - 1);
    hi = hi + 1;
  }
  const padX = 1.5;
  const padY = 2.5;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);

  const pts = values.map((val, idx) => {
    const clamped = Math.min(hi, Math.max(lo, val));
    const x = padX + (idx / (values.length - 1)) * innerW;
    const y = padY + (1 - (clamped - lo) / (hi - lo)) * innerH;
    return [x, y] as const;
  });

  const linePath = pts
    .map(([x, y], idx) => `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(" ");
  const firstX = pts[0]![0].toFixed(1);
  const lastPt = pts[pts.length - 1]!;
  const areaPath = `${linePath} L${lastPt[0].toFixed(1)},${(height - 1).toFixed(1)} L${firstX},${(height - 1).toFixed(1)} Z`;

  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("shrink-0 overflow-visible", className)}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.22" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle
        cx={lastPt[0].toFixed(1)}
        cy={lastPt[1].toFixed(1)}
        r="1.75"
        fill={color}
      />
    </svg>
  );
});
