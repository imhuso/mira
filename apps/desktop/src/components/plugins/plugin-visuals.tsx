import githubSvg from "@lobehub/icons-static-svg/icons/github.svg?raw";
import {
  Blocks,
  Brain,
  Cpu,
  FileText,
  FolderCode,
  Globe,
  Layers,
  LayoutList,
  Lock,
  NotebookText,
  Puzzle,
  Send,
  Sparkles,
  TextCursorInput,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

export function pluginStateTone(state: string): StatusTone {
  if (state === "active") return "ok";
  if (state === "failed") return "error";
  if (state === "pending") return "running";
  return "idle";
}

const GITHUB_TILE_SVG = githubSvg.replace(
  /<svg\b([^>]*)>/i,
  '<svg$1 width="100%" height="100%" fill="currentColor">',
);

function resolvePluginGlyph(
  id: string,
  extensionPoints?: readonly string[],
): {
  readonly Icon?: typeof Puzzle;
  readonly rawSvg?: string;
  readonly toneVar: string;
} {
  if (id === "models-pi") {
    return { Icon: Cpu, toneVar: "var(--tone-read)" };
  }
  if (id === "models-custom") {
    return { Icon: Layers, toneVar: "var(--brand)" };
  }
  if (id === "ecosystem-discovery") {
    return { Icon: Sparkles, toneVar: "var(--tone-search)" };
  }
  if (id === "web-search") {
    return { Icon: Globe, toneVar: "var(--tone-web)" };
  }
  if (id === "privacy-rules") {
    return { Icon: Lock, toneVar: "var(--tone-read)" };
  }
  if (id === "memory-file") {
    return { Icon: FileText, toneVar: "var(--tone-read)" };
  }
  if (extensionPoints?.includes("memory.provider")) {
    return { Icon: Brain, toneVar: "var(--brand)" };
  }
  if (id === "github-issues") {
    return { rawSvg: GITHUB_TILE_SVG, toneVar: "var(--fg)" };
  }
  if (id === "issue-board") {
    return { Icon: LayoutList, toneVar: "var(--tone-agent)" };
  }
  if (id === "issue-local") {
    return { Icon: NotebookText, toneVar: "var(--tone-read)" };
  }
  if (extensionPoints?.includes("composer.completion")) {
    return { Icon: TextCursorInput, toneVar: "var(--brand)" };
  }
  if (extensionPoints?.includes("channel")) {
    return { Icon: Send, toneVar: "var(--tone-web)" };
  }
  if (extensionPoints?.some((ep) => ep.startsWith("model."))) {
    return { Icon: Layers, toneVar: "var(--brand)" };
  }
  if (extensionPoints?.some((ep) => ep === "tool" || ep.startsWith("skill."))) {
    return { Icon: Blocks, toneVar: "var(--tone-mcp)" };
  }
  return { Icon: Puzzle, toneVar: "var(--tone-web)" };
}

export function PluginIconTile({
  pluginId,
  extensionPoints,
  size = "md",
}: {
  readonly pluginId: string;
  readonly extensionPoints?: readonly string[];
  readonly size?: "md" | "lg";
}) {
  const { Icon, rawSvg, toneVar } = resolvePluginGlyph(pluginId, extensionPoints);
  return (
    <span
      aria-hidden="true"
      style={{
        color: toneVar,
        background: `color-mix(in srgb, ${toneVar} 8%, transparent)`,
      }}
      className={cn("inline-flex shrink-0 items-center justify-center rounded-[8px] size-8")}
    >
      {rawSvg ? (
        <span
          className="inline-flex size-4 items-center justify-center leading-none"
          dangerouslySetInnerHTML={{ __html: rawSvg }}
        />
      ) : Icon ? (
        <Icon className={size === "lg" ? "size-4" : "size-4"} strokeWidth={1.5} />
      ) : null}
    </span>
  );
}

/** Semantic micro-tag marking Mira's built-in first-party plugins. */
export function BuiltInBadge({ className }: { readonly className?: string }) {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]",
        className,
      )}
    >
      <span>{t("settings.plugins.builtinBadge")}</span>
    </span>
  );
}

/** Micro-tag marking private plugins that run from a folder on this computer. */
export function LocalBadge() {
  const { t } = useTranslation();
  return (
    <Tooltip content={t("settings.plugins.localTooltip")} side="top">
      <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
        <FolderCode className="size-2.5 shrink-0" strokeWidth={1.5} />
        <span>{t("settings.plugins.localBadge")}</span>
      </span>
    </Tooltip>
  );
}

/** Semantic micro-tag highlighting optional plugins recommended for general use. */
export function RecommendedBadge({ className }: { readonly className?: string }) {
  const { t } = useTranslation();
  return (
    <Tooltip content={t("settings.plugins.recommendedTooltip")} side="top">
      <span
        className={cn(
          "inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[color-mix(in_srgb,var(--brand)_10%,transparent)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--brand)]",
          className,
        )}
      >
        <span>{t("settings.plugins.recommendedBadge")}</span>
      </span>
    </Tooltip>
  );
}

/** Micro-tag marking core essential plugins that cannot be turned off. */
export function EssentialBadge({ className }: { readonly className?: string }) {
  const { t } = useTranslation();
  return (
    <span
      className={cn(
        "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]",
        className,
      )}
    >
      <Lock className="size-2.5 shrink-0" strokeWidth={1.5} />
      <span>{t("settings.plugins.essential")}</span>
    </span>
  );
}

export function PluginStatePill({ state }: { readonly state: string }) {
  const { t } = useTranslation();
  const stateKey =
    state === "active" || state === "failed" || state === "pending" ? state : "disabled";
  return (
    <span className="inline-flex h-[18px] shrink-0 items-center gap-1.5 rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
      <StatusDot tone={pluginStateTone(state)} size="sm" />
      <span>{t(`settings.plugins.state.${stateKey}`)}</span>
    </span>
  );
}
