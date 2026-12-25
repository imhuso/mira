import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  type EnrichedModelEntry,
  getLocalizedReasoningLabel,
  getModelIdentity,
  type ModelIdentity,
  resolveModelRefIdentity,
} from "./model-display.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { ModelIcon } from "./ModelIcon.tsx";
import { ConnectedModelIdentityCard } from "./ModelIdentityCard.tsx";
import { ModelVendorBadge } from "./ModelVendorBadge.tsx";
import {
  resolveModelBrandIcon,
  type ProviderBrandIconKey,
} from "./ProviderIcon.tsx";

export interface ModelIdentityLabelProps {
  /** Catalogue entry when the caller already resolved one. */
  readonly entry?: EnrichedModelEntry | null;
  /** Raw reference (`provider/id`, `magpie/group/x`, or a concrete served upstream). */
  readonly model?: string;
  /** Explicit name override (e.g. a served-upstream label not present in the catalogue). */
  readonly name?: string;
  /** Explicit vendor override; `null` hides the vendor line. */
  readonly vendor?: string | null;
  /** Thinking level shown as a muted, never-truncated suffix; omit when unknown. */
  readonly effort?: string;
  /** Pre-resolved brand glyph; defaults to resolving from `entry` / `model`. */
  readonly brand?: ProviderBrandIconKey | null;
  /** Icon size in px, or `false` to render no glyph. Defaults to 12. */
  readonly iconSize?: number | false;
  readonly iconClassName?: string;
  readonly className?: string;
  readonly nameClassName?: string;
  readonly vendorClassName?: string;
  /** Render the name in the monospace treatment used by agent/telemetry surfaces. */
  readonly mono?: boolean;
  readonly hideVendor?: boolean;
  /**
   * Compact inline form (icon + name) with the full Model / Supplier / Provider card on
   * hover. Do not use inside another tooltip.
   */
  readonly detailOnHover?: boolean;
}

/**
 * Canonical inline model identity: brand glyph + model name + muted supplier
 * suffix (`name · supplier`), mirroring magpie's `display name · upstream` label. Resolves
 * raw refs against the live catalogue so served-upstream ids that are not
 * catalogue entries still show their vendor prefix.
 */
export function ModelIdentityLabel({
  entry,
  model,
  name,
  vendor,
  effort,
  brand,
  iconSize = 12,
  iconClassName,
  className,
  nameClassName,
  vendorClassName,
  mono = false,
  hideVendor = false,
  detailOnHover = false,
}: ModelIdentityLabelProps) {
  const { t } = useTranslation();
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);

  const identity = useMemo<ModelIdentity | undefined>(() => {
    if (entry) return getModelIdentity(entry);
    if (model) return resolveModelRefIdentity(model, modelEntries, providers);
    return undefined;
  }, [entry, model, modelEntries, providers]);

  const shownName = name?.trim() || identity?.name;
  if (!shownName) return null;

  const shownVendor =
    vendor === null || hideVendor || detailOnHover
      ? undefined
      : (vendor?.trim() || identity?.vendor);
  const effortLabel = effort ? getLocalizedReasoningLabel(effort, t) : "";
  const shownOwner = entry?.owner?.trim() || identity?.owner;
  const shownOwnerIcon = entry?.ownerIcon?.trim() || identity?.ownerIcon;
  const resolvedModelBrand =
    brand !== undefined
      ? brand
      : resolveModelBrandIcon({
          model,
          modelId: entry?.id,
          modelName: entry?.name,
          displayName: shownName,
          owner: shownOwner,
          providerId: entry?.provider,
          providerLabel: entry?.providerLabel,
          providerApi: entry?.api,
        });

  const label = (
    <span
      aria-label={
        shownVendor
          ? [shownName, effortLabel, shownVendor].filter(Boolean).join(" · ")
          : undefined
      }
      className={cn("inline-flex min-w-0 items-center gap-1", className)}
    >
      {iconSize !== false && (
        <ModelIcon
          brand={resolvedModelBrand}
          size={iconSize}
          className={cn("shrink-0", iconClassName)}
        />
      )}
      <span
        data-model-name=""
        className={cn("min-w-0 truncate", mono && "font-mono", nameClassName)}
      >
        {shownName}
      </span>
      {effortLabel && (
        <span data-model-effort="" className="shrink-0 opacity-70">
          · {effortLabel}
        </span>
      )}
      {shownVendor && (
        <ModelVendorBadge
          vendor={shownVendor}
          owner={shownOwner}
          ownerIcon={shownOwnerIcon}
          providerId={entry?.provider}
          providerLabel={entry?.providerLabel}
          providerApi={entry?.api}
          modelBrand={resolvedModelBrand}
          size={iconSize === false ? 12 : iconSize}
          textClassName={vendorClassName}
        />
      )}
    </span>
  );
  if (!detailOnHover) return label;
  return (
    <Tooltip
      rich
      touchPopover
      side="top"
      contentClassName="px-2.5 py-2"
      content={
        <ConnectedModelIdentityCard
          entry={entry}
          model={model}
          name={shownName}
          brand={resolvedModelBrand}
        />
      }
    >
      {label}
    </Tooltip>
  );
}
