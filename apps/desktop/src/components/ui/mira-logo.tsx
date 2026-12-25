import { useId } from "react";
import { cn } from "../../lib/cn.ts";

export interface MiraLogoProps {
  /**
   * - `"app"`: Full official Mira app icon (warm ivory tile, terracotta four-point star, companion dot & dotted arc).
   * - `"mark"`: Borderless monochrome mark inheriting `currentColor` for compact or tinted contexts.
   */
  readonly variant?: "app" | "mark";
  readonly className?: string;
}

/**
 * Official Mira brand icon — single source of truth for desktop UI surfaces,
 * matching `apps/desktop/src-tauri/icons/icon.svg`.
 */
export function MiraLogo({ variant = "app", className }: MiraLogoProps) {
  const uid = useId().replace(/:/g, "");

  if (variant === "mark") {
    return (
      <svg
        viewBox="240 190 610 580"
        fill="none"
        aria-hidden="true"
        className={cn("size-4 shrink-0", className)}
      >
        <path
          d="M330 694 C340 560 420 460 540 430"
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.38}
          strokeWidth={24}
          strokeLinecap="round"
          strokeDasharray="0.1 52"
        />
        <circle cx="330" cy="694" r="46" fill="currentColor" />
        <path
          d="M618 218 C641.52 390.48 641.52 390.48 814 414 C641.52 437.52 641.52 437.52 618 610 C594.48 437.52 594.48 437.52 422 414 C594.48 390.48 594.48 390.48 618 218 Z"
          fill="currentColor"
        />
      </svg>
    );
  }

  const bgId = `mira-bg-${uid}`;
  const stId = `mira-st-${uid}`;
  const glId = `mira-gl-${uid}`;

  return (
    <svg
      viewBox="100 100 824 824"
      fill="none"
      aria-hidden="true"
      className={cn("size-8 shrink-0", className)}
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#f3efe9" />
        </linearGradient>
        <linearGradient id={stId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#e8906f" />
          <stop offset="1" stopColor="#c8623f" />
        </linearGradient>
        <radialGradient id={glId} cx=".5" cy=".5" r=".5">
          <stop offset="0" stopColor="#d97757" stopOpacity=".22" />
          <stop offset="1" stopColor="#d97757" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="100" y="100" width="824" height="824" rx="186" fill={`url(#${bgId})`} />
      <rect
        x="108"
        y="108"
        width="808"
        height="808"
        rx="178"
        fill="none"
        stroke="#000000"
        strokeOpacity=".08"
        strokeWidth="16"
      />
      <circle cx="618" cy="414" r="250" fill={`url(#${glId})`} />
      <path
        d="M330 694 C340 560 420 460 540 430"
        fill="none"
        stroke="#1d1d1f"
        strokeOpacity=".28"
        strokeWidth="20"
        strokeLinecap="round"
        strokeDasharray="0.1 46"
      />
      <circle cx="330" cy="694" r="44" fill="#1d1d1f" />
      <path
        d="M618 218 C641.52 390.48 641.52 390.48 814 414 C641.52 437.52 641.52 437.52 618 610 C594.48 437.52 594.48 437.52 422 414 C594.48 390.48 594.48 390.48 618 218 Z"
        fill={`url(#${stId})`}
      />
    </svg>
  );
}
