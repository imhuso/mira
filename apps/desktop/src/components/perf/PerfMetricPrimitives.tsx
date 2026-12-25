import { cn } from "../../lib/cn.ts";
import type { MetricCellHealth, MetricLevel } from "./perf-health.ts";
import { PerfSparkline } from "./PerfSparkline.tsx";

export function metricValueClass(
  level: MetricLevel,
  normalClass = "text-[var(--fg)]",
): string {
  if (level === "danger") return "text-[var(--danger)] font-medium";
  if (level === "warning") return "text-[var(--warning)] font-medium";
  return normalClass;
}

export function metricSurfaceTintClass(level: MetricLevel): string {
  if (level === "danger") {
    return "bg-[color-mix(in_srgb,var(--danger)_7.5%,transparent)]";
  }
  if (level === "warning") {
    return "bg-[color-mix(in_srgb,var(--warning)_6.5%,transparent)]";
  }
  return "";
}

export function MetricLevelDot({
  level,
  className,
}: {
  readonly level: MetricLevel;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        level === "danger"
          ? "bg-[var(--danger)] shadow-[0_0_5px_color-mix(in_srgb,var(--danger)_55%,transparent)]"
          : level === "warning"
            ? "bg-[var(--warning)] shadow-[0_0_5px_color-mix(in_srgb,var(--warning)_50%,transparent)]"
            : "bg-[color-mix(in_srgb,var(--success)_70%,transparent)]",
        className,
      )}
    />
  );
}

export interface PerfKpiCellProps {
  readonly label: string;
  readonly primaryValue: string;
  readonly primaryUnit?: string;
  readonly secondaryValue: string;
  readonly series: readonly number[];
  readonly min?: number;
  readonly max?: number;
  readonly health: MetricCellHealth;
  readonly healthySparkTone?: "neutral" | "success";
  readonly className?: string;
}

export function PerfKpiCell({
  label,
  primaryValue,
  primaryUnit,
  secondaryValue,
  series,
  min,
  max,
  health,
  healthySparkTone = "neutral",
  className,
}: PerfKpiCellProps) {
  const sparkTone =
    health.level === "danger"
      ? "danger"
      : health.level === "warning"
        ? "warning"
        : healthySparkTone;

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between gap-1.5 px-3 py-2.5 transition-colors duration-[120ms]",
        metricSurfaceTintClass(health.level),
        className,
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-1.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <MetricLevelDot level={health.level} />
          <span
            className={cn(
              "truncate text-[11px] font-medium",
              health.level === "danger"
                ? "text-[var(--danger)]"
                : health.level === "warning"
                  ? "text-[var(--warning)]"
                  : "text-[var(--fg-subtle)]",
            )}
          >
            {label}
          </span>
        </span>
        <PerfSparkline
          values={series}
          min={min}
          max={max}
          width={58}
          height={18}
          tone={sparkTone}
        />
      </div>

      <div className="flex items-baseline justify-between gap-2 tabular-nums">
        <span
          className={cn(
            "shrink-0 font-mono text-[13.5px] font-medium",
            metricValueClass(health.primaryLevel, "text-[var(--fg)]"),
          )}
        >
          {primaryValue}
          {primaryUnit && (
            <span className="ml-0.5 text-[10.5px] font-normal text-[var(--fg-subtle)]">
              {primaryUnit}
            </span>
          )}
        </span>
        <span
          className={cn(
            "truncate font-mono text-[10.5px]",
            metricValueClass(health.secondaryLevel, "text-[var(--fg-subtle)]"),
          )}
        >
          {secondaryValue}
        </span>
      </div>
    </div>
  );
}

export interface PerfDetailRowProps {
  readonly label: string;
  readonly value: string;
  readonly subvalue?: string;
  readonly health: MetricCellHealth;
  readonly badgeLabel?: string;
  readonly infoAccent?: boolean;
}

export function PerfDetailRow({
  label,
  value,
  subvalue,
  health,
  badgeLabel,
  infoAccent = false,
}: PerfDetailRowProps) {
  const effectiveValueLevel =
    health.primaryLevel !== "ok"
      ? health.primaryLevel
      : health.secondaryLevel === "ok"
        ? health.level
        : "ok";

  return (
    <div
      className={cn(
        "flex h-[26px] flex-nowrap items-center justify-between gap-2 rounded-[7px] px-2 text-[11.5px] tabular-nums transition-colors duration-[120ms]",
        metricSurfaceTintClass(health.level),
      )}
    >
      <span className="flex max-w-[56%] min-w-0 shrink-0 items-center gap-1.5">
        <MetricLevelDot level={health.level} />
        <span
          className={cn(
            "truncate",
            health.level !== "ok"
              ? "font-medium text-[var(--fg)]"
              : "text-[var(--fg-muted)]",
          )}
        >
          {label}
        </span>
        {badgeLabel && health.level !== "ok" && (
          <span
            className={cn(
              "inline-flex h-[16px] shrink-0 items-center rounded-[4px] px-1 text-[10.5px] font-medium",
              health.level === "danger"
                ? "bg-[color-mix(in_srgb,var(--danger)_15%,transparent)] text-[var(--danger)]"
                : "bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] text-[var(--warning)]",
            )}
          >
            {badgeLabel}
          </span>
        )}
      </span>

      <span className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-1.5 font-mono">
        {subvalue && (
          <span
            className={cn(
              "min-w-0 truncate text-[10.5px]",
              metricValueClass(health.secondaryLevel, "text-[var(--fg-subtle)]"),
            )}
          >
            {subvalue}
          </span>
        )}
        <span
          className={cn(
            "shrink-0 font-medium",
            effectiveValueLevel !== "ok"
              ? metricValueClass(effectiveValueLevel)
              : infoAccent
                ? "text-[var(--info)]"
                : "text-[var(--fg)]",
          )}
        >
          {value}
        </span>
      </span>
    </div>
  );
}
