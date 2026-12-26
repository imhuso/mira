export type ConfigLayer = "default" | "compat" | "global" | "project" | "local";
export type WritableScope = "global" | "project" | "local";

export function layerBadgeClass(source: ConfigLayer): string {
  switch (source) {
    case "local":
      return "bg-[var(--brand-soft)] text-[var(--brand)]";
    case "project":
      return "bg-[color-mix(in_srgb,var(--tone-edit)_12%,transparent)] text-[var(--tone-edit)]";
    case "global":
      return "bg-[var(--surface)] text-[var(--fg-muted)]";
    case "compat":
      return "bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)]";
    default:
      return "bg-[var(--surface)] text-[var(--fg-subtle)]";
  }
}

export const KNOWN_EFFORT_STOPS = [
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type KnownEffortStop = (typeof KNOWN_EFFORT_STOPS)[number];

export function splitModelAndEffort(raw: string | undefined): {
  readonly modelRef: string;
  readonly effort?: KnownEffortStop;
} {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { modelRef: "" };
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if ((KNOWN_EFFORT_STOPS as readonly string[]).includes(suffix)) {
      return {
        modelRef: trimmed.slice(0, lastColon).trim(),
        effort: suffix as KnownEffortStop,
      };
    }
  }
  return { modelRef: trimmed };
}

export function joinModelAndEffort(
  modelRef: string,
  effort?: string | null,
): string {
  const cleanRef = modelRef.trim();
  if (!cleanRef) return "";
  const cleanEffort = effort?.trim().toLowerCase();
  if (
    cleanEffort &&
    (KNOWN_EFFORT_STOPS as readonly string[]).includes(cleanEffort)
  ) {
    return `${cleanRef}:${cleanEffort}`;
  }
  return cleanRef;
}
