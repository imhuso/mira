import { useId } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";

const TONES = {
  running: { color: "var(--info)", label: "status.running" },
  waiting: { color: "var(--warning)", label: "status.waiting" },
  done: { color: "var(--success)", label: "status.done" },
  error: { color: "var(--danger)", label: "status.error" },
  ok: { color: "var(--success)", label: "status.ok" },
  idle: { color: "var(--fg-subtle)", label: undefined },
} as const;

export type StatusTone = keyof typeof TONES;
export type StatusDotSize = "sm" | "md";
export type StatusDotVariant = "indicator" | "dot";

/**
 * Subtle frosted ambient sheen backdrop for running session rows.
 * Uses a wide feathered light sweep over a faint semantic tint so the row
 * feels unmistakably alive without cutting through or competing with text.
 * Pure GPU transform, zero layout impact.
 */
export function SessionRunningBackdrop({
  className,
}: {
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-session-running-backdrop="true"
      className={cn(
        "pointer-events-none absolute inset-0 m-0 overflow-hidden rounded-[inherit] bg-[color-mix(in_srgb,var(--info)_4.5%,transparent)]",
        className,
      )}
    >
      <span className="session-running-sheen absolute inset-y-0 -left-full w-[200%]" />
    </span>
  );
}

const INDICATOR_SIZE_CLASS: Record<StatusDotSize, string> = {
  sm: "size-3",
  md: "size-3.5",
};

export function StatusDot({
  tone,
  size = "md",
  variant = "indicator",
  className,
}: {
  readonly tone: StatusTone;
  readonly size?: StatusDotSize;
  readonly variant?: StatusDotVariant;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  const gradId = useId();
  const { color, label } = TONES[tone];

  if (variant === "dot") {
    return (
      <span
        role={label ? "img" : undefined}
        aria-label={label ? t(label) : undefined}
        data-status-tone={tone}
        data-status-variant="dot"
        className={cn(
          "relative inline-block size-1.5 shrink-0 rounded-full",
          tone === "running" && "status-dot-running",
          className,
        )}
        style={{
          background: tone === "idle" ? "transparent" : color,
        }}
      />
    );
  }

  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label ? t(label) : undefined}
      data-status-tone={tone}
      data-status-variant="indicator"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        INDICATOR_SIZE_CLASS[size],
        className,
      )}
      style={{ color }}
    >
      {tone === "running" && (
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-full">
          <defs>
            <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.12" />
              <stop offset="55%" stopColor="currentColor" stopOpacity="0.72" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="1" />
            </linearGradient>
          </defs>
          <circle
            cx="7"
            cy="7"
            r="5"
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.18"
            strokeWidth="1.5"
          />
          <g className="status-arc-spin">
            <path
              d="M 7 2 A 5 5 0 0 1 11.75 8.55"
              fill="none"
              stroke={`url(#${gradId})`}
              strokeWidth="1.65"
              strokeLinecap="round"
            />
          </g>
        </svg>
      )}
      {tone === "waiting" && (
        <svg
          aria-hidden="true"
          viewBox="0 0 14 14"
          className="size-full overflow-visible"
        >
          <circle
            cx="7"
            cy="7"
            r="4.6"
            fill="currentColor"
            fillOpacity="0.16"
          />
          <circle cx="7" cy="7" r="2.6" fill="currentColor" />
        </svg>
      )}
      {tone === "done" && (
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-full">
          <circle
            cx="7"
            cy="7"
            r="5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M 4.7 7.1 L 6.3 8.7 L 9.4 5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {tone === "error" && (
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-full">
          <circle
            cx="7"
            cy="7"
            r="5.2"
            fill="currentColor"
            fillOpacity="0.15"
            stroke="currentColor"
            strokeWidth="1.25"
          />
          <line
            x1="7"
            y1="4.3"
            x2="7"
            y2="7.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <circle cx="7" cy="9.6" r="0.8" fill="currentColor" />
        </svg>
      )}
      {tone === "ok" && (
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-full">
          <circle
            cx="7"
            cy="7"
            r="5.2"
            fill="currentColor"
            fillOpacity="0.18"
          />
          <circle cx="7" cy="7" r="3.1" fill="currentColor" />
        </svg>
      )}
      {tone === "idle" && (
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-full">
          <circle
            cx="7"
            cy="7"
            r="3.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
            opacity="0.5"
          />
        </svg>
      )}
    </span>
  );
}
