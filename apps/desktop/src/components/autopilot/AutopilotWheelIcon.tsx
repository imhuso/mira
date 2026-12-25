import { cn } from "../../lib/cn.ts";

export interface AutopilotWheelIconProps {
  readonly active?: boolean;
  readonly className?: string;
}

/**
 * Precision Tesla-inspired steering wheel mark: realistic micro-steering motion
 * inside a sleek 1px orbiting precision arc when Autopilot is actively driving.
 */
export function AutopilotWheelIcon({
  active = true,
  className,
}: AutopilotWheelIconProps) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center",
        active && "mira-ap-wheel-active",
        className ?? "size-4",
      )}
      aria-hidden
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        className="size-full overflow-visible"
        xmlns="http://www.w3.org/2000/svg"
      >
        {active && (
          <circle
            cx="12"
            cy="12"
            r="11"
            stroke="currentColor"
            strokeWidth="1"
            strokeLinecap="round"
            strokeDasharray="14 56"
            className="mira-ap-wheel-orbit opacity-80"
          />
        )}
        <g className={active ? "mira-ap-wheel-steer" : undefined}>
          <circle
            cx="12"
            cy="12"
            r="8.4"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <circle cx="12" cy="12" r="1.85" fill="currentColor" />
          <path
            d="M4 10.6h6M14 10.6h6M12 13.85v6.4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </g>
      </svg>
    </span>
  );
}
