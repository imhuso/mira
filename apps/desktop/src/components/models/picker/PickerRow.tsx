import { ArrowRight, Check, Star } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../lib/cn.ts";
import { Tooltip } from "../../ui/tooltip.tsx";
import { EffortMeterIcon } from "../EffortMeterIcon.tsx";
import { ModelCapabilityBadges } from "../ModelCapabilityBadges.tsx";
import { ModelHealthBadge } from "../ModelHealthBadge.tsx";
import { ConnectedModelIdentityCard } from "../ModelIdentityCard.tsx";
import { ModelIdentityLabel } from "../ModelIdentityLabel.tsx";
import { ModelVendorBadge } from "../ModelVendorBadge.tsx";
import { resolveModelBrandIcon } from "../ProviderIcon.tsx";
import { getLocalizedReasoningLabel, resolveDefaultReasoningLevel } from "../model-display.ts";
import type { PickItem } from "./types.ts";

export interface PickerRowProps {
  readonly idx: number;
  readonly focused: boolean;
  readonly active: boolean;
  readonly onHover?: () => void;
  readonly onHoverLeave?: () => void;
  readonly onSelect: () => void;
  readonly item?: PickItem;
  readonly avatar?: ReactNode;
  readonly title: string;
  readonly sub?: string;
  readonly badge?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  /** Reference time for relative cooldown labels; defaults to render time. */
  readonly healthNow?: number;
  readonly starred?: boolean;
  readonly onToggleStar?: () => void;
  readonly reasoningLevel?: string;
  readonly onReasoningLevelChange?: (level: string) => void;
  /** Selects this model AND sets its reasoning effort in a single click. */
  readonly onSelectWithReasoning?: (level: string) => void;
  /**
   * Phone-width bottom-sheet layout: taller touch row, title takes the
   * free width, no hover-revealed effort capsule (effort is set in the sheet's effort
   * section), and only the quiet effort badge stays in the trailing metadata.
   */
  readonly compactLayout?: boolean;
}

export function PickerRow({
  idx,
  focused,
  active,
  onHover,
  onHoverLeave,
  onSelect,
  item,
  avatar,
  title,
  sub,
  badge,
  disabled = false,
  disabledReason,
  healthNow = Date.now(),
  starred = false,
  onToggleStar,
  reasoningLevel,
  onReasoningLevelChange,
  onSelectWithReasoning,
  compactLayout = false,
}: PickerRowProps) {
  const { t } = useTranslation();
  const levels = item?.reasoningLevels ?? [];
  const defaultLevel = resolveDefaultReasoningLevel(levels);
  const activeLevel = resolveDefaultReasoningLevel(levels, reasoningLevel);
  const canPickReasoning =
    !compactLayout &&
    !disabled &&
    levels.length >= 2 &&
    Boolean(onSelectWithReasoning || onReasoningLevelChange);
  const canAdjustReasoning = !disabled && levels.length >= 2;
  const isFixedSingleEffort = !disabled && levels.length === 1 && Boolean(activeLevel);
  const showQuietEffortBadge =
    isFixedSingleEffort ||
    (canAdjustReasoning &&
      Boolean(activeLevel) &&
      (compactLayout || canPickReasoning) &&
      (active || activeLevel !== defaultLevel));

  const row = (
    <div
      role="option"
      aria-selected={active}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      data-pick-idx={idx}
      onMouseEnter={onHover}
      onMouseLeave={onHoverLeave}
      onClick={() => {
        if (!disabled) onSelect();
      }}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "group/row relative flex w-full shrink-0 items-center gap-2 rounded-[8px] px-2.5 text-left transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
        compactLayout ? "h-12 gap-2.5 px-3" : "h-[36px] pointer-coarse:h-11",
        !disabled && "cursor-pointer hover:bg-[var(--hover)]",
        focused && !disabled && "bg-[var(--hover)]",
        active && "bg-[var(--selected)] hover:bg-[var(--selected)]",
        disabled && "cursor-not-allowed opacity-45",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {avatar}
        <span
          data-pick-title
          className={cn(
            "min-w-0 truncate font-medium leading-5 tracking-[-0.005em] text-[var(--fg)]",
            compactLayout ? "shrink text-[14px]" : "max-w-[256px] shrink-0 text-[13px]",
          )}
        >
          {title}
        </span>
        {compactLayout && item?.vendor && (
          <ModelVendorBadge
            vendor={item.vendor}
            owner={item.owner}
            ownerIcon={item.ownerIcon}
            providerId={item.providerId}
            providerLabel={item.providerLabel}
            providerApi={item.providerApi}
            providerBaseUrl={item.providerBaseUrl}
            modelBrand={resolveModelBrandIcon({
              modelId: item.entry.id,
              modelName: item.entry.name,
              displayName: item.title,
              owner: item.owner,
              providerId: item.providerId,
              providerLabel: item.providerLabel,
              providerApi: item.providerApi,
              providerBaseUrl: item.providerBaseUrl,
            })}
            size={13}
            showTextDot={false}
            textClassName="min-w-0 max-w-[104px] shrink truncate text-[11.5px] leading-5"
          />
        )}
        {badge && (
          <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] leading-none text-[var(--fg-muted)]">
            {badge}
          </span>
        )}
        {item && <ModelCapabilityBadges model={item.entry} variant="pill" showFree />}
        {item?.health && (
          <ModelHealthBadge
            entry={item.health}
            now={healthNow}
            iconOnly={compactLayout}
            className={compactLayout ? "max-w-[18px] justify-center px-1" : "max-w-[120px]"}
          />
        )}
        {!compactLayout && item?.redirectTarget && (
          <Tooltip
            rich
            touchPopover
            side="top"
            contentClassName="px-2.5 py-2"
            content={
              <ConnectedModelIdentityCard
                entry={item.redirectTargetEntry}
                model={item.redirectTarget}
                title={t("models.identity.redirectedTo")}
              />
            }
          >
            <span className="inline-flex h-[18px] max-w-[160px] shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface-raised)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
              <ArrowRight className="size-2.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.75} />
              <ModelIdentityLabel
                entry={item.redirectTargetEntry}
                model={item.redirectTarget}
                iconSize={11}
                hideVendor
                className="min-w-0 text-[10.5px] text-[var(--fg)]"
              />
            </span>
          </Tooltip>
        )}
        {sub && !compactLayout && (
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-5 text-[var(--fg-subtle)]">
            {sub}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {/* Idle metadata in normal flow; effort capsule overlays via absolute positioning on hover/focus */}
        <div className="relative flex shrink-0 items-center justify-end">
          <div
            data-pick-meta
            className={cn(
              "inline-flex shrink-0 items-center gap-2 whitespace-nowrap transition-opacity duration-[120ms]",
              canPickReasoning &&
                "touch-conceal group-hover/row:opacity-0 group-focus-within/row:opacity-0",
              canPickReasoning && focused && "opacity-0",
            )}
          >
            {showQuietEffortBadge && activeLevel && (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium leading-none text-[var(--fg-subtle)]">
                <EffortMeterIcon
                  level={activeLevel}
                  className={cn(
                    "size-2.5 shrink-0",
                    activeLevel === "high" || activeLevel === "xhigh" || activeLevel === "max"
                      ? "text-[var(--brand)]"
                      : "text-[var(--fg-subtle)]",
                  )}
                />
                <span>{getLocalizedReasoningLabel(activeLevel, t, true)}</span>
              </span>
            )}
            {item?.contextText && !compactLayout && (
              <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                {item.contextText}
              </span>
            )}
            {item?.priceText && !compactLayout && (
              <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-[var(--fg-subtle)]">
                {item.priceText}
              </span>
            )}
          </div>

          {canPickReasoning && activeLevel && (
            <div
              role="group"
              data-pick-effort-capsule
              aria-label={t("thinkingEffort.title")}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.stopPropagation();
                }
              }}
              className={cn(
                "touch-reveal pointer-events-none absolute right-0 top-1/2 z-10 inline-flex h-[26px] w-max -translate-y-1/2 items-center gap-0.5 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface-raised)] p-0.5 pl-2 opacity-0 shadow-[var(--shadow-control)] transition-opacity duration-[120ms]",
                "group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100",
                focused && "pointer-events-auto opacity-100",
              )}
            >
              <EffortMeterIcon
                level={activeLevel}
                className={cn(
                  "mr-0.5 size-3 shrink-0",
                  activeLevel === "high" || activeLevel === "xhigh" || activeLevel === "max"
                    ? "text-[var(--brand)]"
                    : "text-[var(--fg-subtle)]",
                )}
              />
              {levels.map((level) => {
                const selectedLevel = activeLevel === level;
                return (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={selectedLevel}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onSelectWithReasoning) {
                        onSelectWithReasoning(level);
                      } else {
                        onReasoningLevelChange?.(level);
                      }
                    }}
                    className={cn(
                      "touch-target inline-flex h-[22px] shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-full px-2 text-[11px] font-medium leading-none transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
                      selectedLevel
                        ? "bg-[var(--surface-raised)] text-[var(--fg)] shadow-[var(--shadow-control)]"
                        : "text-[var(--fg-muted)] hover:text-[var(--fg)]",
                    )}
                  >
                    {getLocalizedReasoningLabel(level, t, true)}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {onToggleStar && (
          <button
            type="button"
            aria-pressed={starred}
            aria-label={
              starred
                ? t("modelPicker.unstarModel", { name: title })
                : t("modelPicker.starModel", { name: title })
            }
            onClick={(e) => {
              e.stopPropagation();
              onToggleStar();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.stopPropagation();
              }
            }}
            className={cn(
              "touch-reveal touch-target inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[var(--fg-subtle)] opacity-0 transition-[opacity,color,background-color] duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
              compactLayout && "size-8 opacity-100",
              starred && "text-[var(--warning)] opacity-100 hover:text-[var(--warning)]",
            )}
          >
            <Star className={cn("size-3.5", starred && "fill-current")} strokeWidth={1.5} />
          </button>
        )}

        <Check
          className={cn("size-3.5 shrink-0 text-[var(--brand)]", !active && "invisible")}
          strokeWidth={1.85}
        />
      </div>
    </div>
  );

  if (disabled && disabledReason) {
    return (
      <Tooltip side="right" content={disabledReason}>
        <div className="w-full">{row}</div>
      </Tooltip>
    );
  }

  return row;
}
