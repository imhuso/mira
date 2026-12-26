import { cn } from "../../lib/cn.ts";

export interface CacheHitRingProps {
  /** Hit ratio in `0..1`. */
  readonly ratio: number;
  readonly size?: number;
  readonly className?: string;
}

/**
 * Precision radial arc gauge for prompt cache hit rate (`session.cache`).
 * Renders a crisp 13×13 monochrome ring track + proportional hit arc + subtle
 * center core dot so hit efficiency is immediately legible at 22px status height.
 */
export function CacheHitRing({
  ratio,
  size = 13,
  className,
}: CacheHitRingProps) {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped);

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      className={cn("shrink-0", className)}
    >
      {/* Background track */}
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="color-mix(in srgb, var(--fg) 13%, transparent)"
        strokeWidth="1.5"
      />
      {/* Active hit-rate arc */}
      {clamped > 0 && (
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 7 7)"
          opacity="0.85"
          className="transition-[stroke-dashoffset] duration-[180ms] ease-[var(--ease)]"
        />
      )}
      {/* Center anchor dot */}
      <circle
        cx="7"
        cy="7"
        r="1.1"
        fill="currentColor"
        opacity={clamped >= 0.5 ? 0.75 : 0.38}
      />
    </svg>
  );
}
