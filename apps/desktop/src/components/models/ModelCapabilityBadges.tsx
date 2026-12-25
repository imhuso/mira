import { Brain, Eye, Gift, Image, Wrench } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  getReasoningLevels,
  hasImageInputCapability,
  hasThinkingCapability,
  hasToolsCapability,
  isModelFree,
  type EnrichedModelEntry,
} from "./model-display.ts";

export interface ModelCapabilityBadgesProps {
  readonly model: EnrichedModelEntry;
  /** "icon" for dense settings rows; "pill" for subtle borderless RailPicker badges (max 2, no Tools). */
  readonly variant?: "icon" | "pill";
  readonly showFree?: boolean;
  readonly className?: string;
}

const INLINE_BADGE_CLASS =
  "inline-flex shrink-0 items-center gap-1 text-[11px] leading-none text-[var(--fg-subtle)]";

export function ModelCapabilityBadges({
  model,
  variant = "icon",
  showFree = false,
  className,
}: ModelCapabilityBadgesProps) {
  const { t } = useTranslation();
  const free = showFree && isModelFree(model);
  const thinking = hasThinkingCapability(model);
  const levels = getReasoningLevels(model);
  const tools = hasToolsCapability(model);
  const imageInput = hasImageInputCapability(model);

  const thinkingLabel =
    levels.length > 0
      ? t("modelPicker.thinkingWithLevels", {
          count: levels.length,
          levels: levels.join(", "),
        })
      : t("modelPicker.thinking");

  if (variant === "pill") {
    const badges: ReactNode[] = [];

    if (free) {
      badges.push(
        <span key="free" className={cn(INLINE_BADGE_CLASS, "text-[var(--tone-bash)]")}>
          <Gift className="size-3 shrink-0" strokeWidth={1.5} />
          <span>{t("modelPicker.free")}</span>
        </span>,
      );
    }

    if (imageInput) {
      badges.push(
        <Tooltip key="vision" content={t("modelPicker.imageInput")}>
          <span
            className={INLINE_BADGE_CLASS}
            aria-label={t("modelPicker.imageInput")}
          >
            <Eye className="size-3 shrink-0 opacity-75" strokeWidth={1.5} />
            <span>{t("modelPicker.visionShort")}</span>
          </span>
        </Tooltip>,
      );
    }

    if (thinking) {
      badges.push(
        <Tooltip key="thinking" content={thinkingLabel}>
          <span className={INLINE_BADGE_CLASS} aria-label={thinkingLabel}>
            <Brain className="size-3 shrink-0 opacity-75" strokeWidth={1.5} />
            <span>{t("modelPicker.thinkingShort")}</span>
          </span>
        </Tooltip>,
      );
    }

    const visible = badges.slice(0, 2);
    if (visible.length === 0) return null;

    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-2",
          className,
        )}
      >
        {visible}
      </span>
    );
  }

  if (!thinking && !tools && !imageInput) return null;

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 text-[var(--fg-subtle)]",
        className,
      )}
    >
      {thinking && (
        <Tooltip content={thinkingLabel}>
          <span
            className="inline-flex items-center gap-0.5 text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg-muted)]"
            aria-label={thinkingLabel}
          >
            <Brain className="size-3" strokeWidth={1.5} />
            {levels.length > 0 && (
              <span className="text-[10.5px] leading-none tabular-nums">
                {levels.length}
              </span>
            )}
          </span>
        </Tooltip>
      )}
      {tools && (
        <Tooltip content={t("modelPicker.tools")}>
          <span
            className="inline-flex text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg-muted)]"
            aria-label={t("modelPicker.tools")}
          >
            <Wrench className="size-3" strokeWidth={1.5} />
          </span>
        </Tooltip>
      )}
      {imageInput && (
        <Tooltip content={t("modelPicker.imageInput")}>
          <span
            className="inline-flex text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg-muted)]"
            aria-label={t("modelPicker.imageInput")}
          >
            <Image className="size-3" strokeWidth={1.5} />
          </span>
        </Tooltip>
      )}
    </span>
  );
}
