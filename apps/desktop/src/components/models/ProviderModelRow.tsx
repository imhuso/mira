import {
  ArrowRight,
  Ban,
  Check,
  Clock,
  Loader2,
  MoreHorizontal,
  Play,
  Power,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { DesktopModelHealthEntry } from "../../store/session/types.ts";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Switch } from "../ui/switch.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  getModelDescription,
  getModelDisplayName,
  getModelVendorLabel,
  type EnrichedModelEntry,
} from "./model-display.ts";
import { ModelCapabilityBadges } from "./ModelCapabilityBadges.tsx";
import { ModelHealthBadge } from "./ModelHealthBadge.tsx";
import { ModelIcon } from "./ModelIcon.tsx";
import { ConnectedModelIdentityCard } from "./ModelIdentityCard.tsx";
import { ModelIdentityLabel } from "./ModelIdentityLabel.tsx";
import type { DirectRedirectMatch } from "./model-redirect-match.ts";
import { ModelVendorBadge } from "./ModelVendorBadge.tsx";
import { resolveModelBrandIcon } from "./ProviderIcon.tsx";
import { formatContext } from "./presets.ts";

export type TierKey = "fast" | "default" | "strong";

const TIER_KEYS: readonly TierKey[] = ["fast", "default", "strong"];

export interface ProviderModelRowProps {
  readonly model: EnrichedModelEntry;
  readonly isManualProvider: boolean;
  readonly isActive: boolean;
  readonly assignedTiers: readonly TierKey[];
  /** Rendered group header label above this row; its supplier is not repeated inline. */
  readonly sectionLabel?: string;
  /** Direct route redirect match when this model is forwarded to another target. */
  readonly redirectMatch?: DirectRedirectMatch | null;
  /** Active cooling / paused entry blocking this model (model or provider scope). */
  readonly health?: DesktopModelHealthEntry | null;
  readonly healthNow?: number;
  readonly probing?: boolean;
  readonly onProbeHealth?: () => void;
  readonly busy?: boolean;
  readonly onUse: () => void;
  readonly onToggleTier: (tier: TierKey) => void;
  readonly onToggleEnabled: () => void;
  readonly onRemove: () => void;
  /** Present only where the caller may change this model's metadata. */
  readonly onEditSettings?: () => void;
  readonly onOpenRedirects?: () => void;
}

/**
 * Row for the virtualized provider model list.
 */
export function ProviderModelRow({
  model,
  isManualProvider,
  isActive,
  assignedTiers,
  sectionLabel,
  redirectMatch = null,
  health = null,
  healthNow = Date.now(),
  probing = false,
  onProbeHealth,
  busy = false,
  onUse,
  onToggleTier,
  onToggleEnabled,
  onRemove,
  onEditSettings,
  onOpenRedirects,
}: ProviderModelRowProps) {
  const { t, i18n } = useTranslation();
  const ctx = formatContext(model.contextWindow, i18n.language);
  const displayName = getModelDisplayName(model);
  const vendor = getModelVendorLabel(model, {
    // Provider-scoped page: never repeat the page's own provider name on every row.
    includeProviderFallback: false,
    ...(sectionLabel ? { sectionLabel } : {}),
  });
  const disabled = Boolean(model.disabled);
  const usable = model.available && !disabled;
  const description = getModelDescription(model);
  const modelBrand = resolveModelBrandIcon({
    modelId: model.id,
    modelName: model.name,
    displayName,
    owner: model.owner,
    providerId: model.provider,
    providerLabel: model.providerLabel,
    providerApi: model.api,
  });

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          className={cn(
            "ui-row group flex h-full min-h-[34px] items-center justify-between gap-2 px-3 py-1.5 text-[13px]",
            !model.available && !disabled && "opacity-45",
          )}
        >
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <div className="flex min-w-0 items-center gap-2">
            <Tooltip
              content={
                disabled
                  ? t("models.modelDisabledTooltip")
                  : (model.unavailableReason ?? model.ref)
              }
              side="top"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <span className={cn("inline-flex shrink-0", disabled && "opacity-40")}>
                  <ModelIcon brand={modelBrand} size={14} />
                </span>
                <span
                  className={cn(
                    "truncate",
                    disabled ? "text-[var(--fg-subtle)]" : "text-[var(--fg)]",
                  )}
                >
                  {displayName}
                </span>
                {disabled && (
                  <span className="shrink-0 rounded bg-[var(--hover)] px-1.5 py-px text-[10.5px] font-medium text-[var(--fg-muted)]">
                    {t("models.modelDisabled")}
                  </span>
                )}
              </span>
            </Tooltip>
            {health && <ModelHealthBadge entry={health} now={healthNow} />}
            {redirectMatch && !disabled && (
              <Tooltip
                rich
                touchPopover
                side="top"
                contentClassName="px-2.5 py-2"
                content={
                  <ConnectedModelIdentityCard
                    entry={redirectMatch.targetEntry}
                    model={redirectMatch.target}
                    title={t("models.identity.redirectedTo")}
                  />
                }
              >
                <span className="inline-flex h-[18px] max-w-[168px] shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface-raised)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-muted)]">
                  <ArrowRight
                    className="size-2.5 shrink-0 text-[var(--fg-subtle)]"
                    strokeWidth={1.75}
                  />
                  <ModelIdentityLabel
                    entry={redirectMatch.targetEntry}
                    model={redirectMatch.target}
                    iconSize={11}
                    hideVendor
                    className="min-w-0 text-[10.5px] text-[var(--fg)]"
                  />
                </span>
              </Tooltip>
            )}
            {vendor && (
              <ModelVendorBadge
                vendor={vendor}
                owner={model.owner}
                ownerIcon={model.ownerIcon}
                providerId={model.provider}
                providerLabel={model.providerLabel}
                providerApi={model.api}
                modelBrand={modelBrand}
                size={13}
                textClassName="text-[11px]"
              />
            )}
            {isActive && (
              <span className="shrink-0 rounded bg-[var(--selected)] px-1.5 py-px text-[10.5px] font-medium text-[var(--fg)]">
                {t("models.inUse")}
              </span>
            )}
            {assignedTiers.map((tier) => (
              <span
                key={tier}
                className="shrink-0 rounded bg-[var(--hover)] px-1.5 py-px text-[10.5px] font-medium text-[var(--fg-muted)]"
              >
                {t(`models.tierLabel.${tier}`)}
              </span>
            ))}
          </div>
          {description && (
            <div className="truncate pl-[22px] text-[11px] leading-tight text-[var(--fg-subtle)]">
              {description}
            </div>
          )}
        </div>

      <div className="flex shrink-0 items-center gap-2 text-[var(--fg-subtle)]">
        {model.stale && (
          <Tooltip content={t("modelPicker.stale")}>
            <span className="inline-flex">
              <Clock
                className="size-3 text-[var(--warning)]"
                strokeWidth={1.5}
                aria-label={t("modelPicker.stale")}
              />
            </span>
          </Tooltip>
        )}
        <ModelCapabilityBadges model={model} />
        {ctx && (
          <span className="w-11 text-right text-[11px] tabular-nums">{ctx}</span>
        )}

        <Switch
          size="sm"
          checked={!disabled}
          disabled={busy}
          aria-label={disabled ? t("models.enableModel") : t("models.disableModel")}
          onCheckedChange={() => onToggleEnabled()}
        />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              small
              disabled={busy}
              label={t("models.modelActions")}
              className="touch-reveal opacity-0 transition-opacity duration-[120ms] group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
            >
              <MoreHorizontal className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem
              disabled={!usable || isActive}
              onSelect={onUse}
              className="h-7 text-[12px]"
            >
              <Play className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
              <span>{isActive ? t("models.inUse") : t("models.useModelNow")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("models.assignTierTitle")}</DropdownMenuLabel>
            {TIER_KEYS.map((tierKey) => {
              const checked = assignedTiers.includes(tierKey);
              return (
                <DropdownMenuItem
                  key={tierKey}
                  disabled={!usable}
                  onSelect={() => onToggleTier(tierKey)}
                  className="h-7 justify-between text-[12px]"
                >
                  <span>{t(`models.setAsTier.${tierKey}`)}</span>
                  {checked && (
                    <Check
                      className="size-3.5 text-[var(--fg)]"
                      strokeWidth={1.75}
                    />
                  )}
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={busy}
              onSelect={onToggleEnabled}
              className="h-7 text-[12px]"
            >
              {disabled ? (
                <Power className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
              ) : (
                <Ban className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
              )}
              <span>{disabled ? t("models.enableModel") : t("models.disableModel")}</span>
            </DropdownMenuItem>
            {health && onProbeHealth && (
              <DropdownMenuItem
                disabled={busy || probing}
                onSelect={onProbeHealth}
                className="h-7 text-[12px]"
              >
                {probing ? (
                  <Loader2
                    className="size-3 animate-spin text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                ) : (
                  <RefreshCw
                    className="size-3 text-[var(--fg-muted)]"
                    strokeWidth={1.5}
                  />
                )}
                <span>{t("models.healthProbeAction")}</span>
              </DropdownMenuItem>
            )}
            {onOpenRedirects && (
              <DropdownMenuItem
                onSelect={onOpenRedirects}
                className="h-7 text-[12px]"
              >
                <ArrowRight className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
                <span>{t("models.openRedirectsAction")}</span>
              </DropdownMenuItem>
            )}
            {isManualProvider && (
              <>
                <DropdownMenuSeparator />
                {onEditSettings && (
                  <DropdownMenuItem
                    disabled={busy}
                    onSelect={onEditSettings}
                    className="h-7 text-[12px]"
                  >
                    <SlidersHorizontal
                      className="size-3 text-[var(--fg-muted)]"
                      strokeWidth={1.5}
                    />
                    <span>{t("models.modelSettings.action")}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  danger
                  onSelect={onRemove}
                  className="h-7 text-[12px]"
                >
                  <Trash2 className="size-3" strokeWidth={1.5} />
                  <span>{t("models.removeModel")}</span>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem
          disabled={!usable || isActive}
          onSelect={onUse}
          className="h-7 text-[12px]"
        >
          <Play className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
          <span>{isActive ? t("models.inUse") : t("models.useModelNow")}</span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuLabel>{t("models.assignTierTitle")}</ContextMenuLabel>
        {TIER_KEYS.map((tierKey) => {
          const checked = assignedTiers.includes(tierKey);
          return (
            <ContextMenuItem
              key={tierKey}
              disabled={!usable}
              onSelect={() => onToggleTier(tierKey)}
              className="h-7 justify-between text-[12px]"
            >
              <span>{t(`models.setAsTier.${tierKey}`)}</span>
              {checked && (
                <Check
                  className="size-3.5 text-[var(--fg)]"
                  strokeWidth={1.75}
                />
              )}
            </ContextMenuItem>
          );
        })}
        <ContextMenuSeparator />
        <ContextMenuItem
          disabled={busy}
          onSelect={onToggleEnabled}
          className="h-7 text-[12px]"
        >
          {disabled ? (
            <Power className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
          ) : (
            <Ban className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
          )}
          <span>{disabled ? t("models.enableModel") : t("models.disableModel")}</span>
        </ContextMenuItem>
        {health && onProbeHealth && (
          <ContextMenuItem
            disabled={busy || probing}
            onSelect={onProbeHealth}
            className="h-7 text-[12px]"
          >
            {probing ? (
              <Loader2
                className="size-3 animate-spin text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
            ) : (
              <RefreshCw
                className="size-3 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
            )}
            <span>{t("models.healthProbeAction")}</span>
          </ContextMenuItem>
        )}
        {onOpenRedirects && (
          <ContextMenuItem
            onSelect={onOpenRedirects}
            className="h-7 text-[12px]"
          >
            <ArrowRight className="size-3 text-[var(--fg-muted)]" strokeWidth={1.5} />
            <span>{t("models.openRedirectsAction")}</span>
          </ContextMenuItem>
        )}
        {isManualProvider && (
          <>
            <ContextMenuSeparator />
            {onEditSettings && (
              <ContextMenuItem
                disabled={busy}
                onSelect={onEditSettings}
                className="h-7 text-[12px]"
              >
                <SlidersHorizontal
                  className="size-3 text-[var(--fg-muted)]"
                  strokeWidth={1.5}
                />
                <span>{t("models.modelSettings.action")}</span>
              </ContextMenuItem>
            )}
            <ContextMenuItem
              danger
              disabled={busy}
              onSelect={onRemove}
              className="h-7 text-[12px]"
            >
              <Trash2 className="size-3" strokeWidth={1.5} />
              <span>{t("models.removeModel")}</span>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
