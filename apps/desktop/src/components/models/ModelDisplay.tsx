import { Cpu, Layers } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { splitModelAndEffort } from "../settings/config-layer-utils.ts";
import {
  type EnrichedModelEntry,
  findModelEntryByRef,
  getLocalizedReasoningLabel,
  getModelDisplayName,
  getModelVendorLabel,
  isRoutingBucketLabel,
  resolveModelRefIdentity,
} from "./model-display.ts";
import { ConnectedModelIdentityCard } from "./ModelIdentityCard.tsx";
import { extractPatternProviderId } from "./model-redirect-match.ts";
import { ModelVendorBadge } from "./ModelVendorBadge.tsx";
import {
  isCustomIconUrl,
  matchBrandIconKey,
  matchModelVendorIconKey,
  ProviderIcon,
  type ProviderBrandIconKey,
  type ProviderIconLookup,
  resolveModelBrandIcon,
  resolveProviderBrandIcon,
} from "./ProviderIcon.tsx";

export type ModelDisplayMode = "inline" | "chip" | "row" | "trigger";

export type ModelDisplayQualifierMode = "provider" | "vendor" | (string & {});

export interface ModelDisplayDetailOptions {
  /** Optional heading inside the identity card (e.g. "Answered by"). */
  readonly title?: string;
  /** Routing group / configured model this answer was routed from. */
  readonly via?: string;
  /** Configured model (`provider/id`) whose provider is the channel the answer came through. */
  readonly channelModel?: string;
  /** Optional footer rendered at the bottom of the identity card. */
  readonly footer?: ReactNode;
  readonly delayDuration?: number;
  readonly side?: "top" | "bottom" | "left" | "right";
  readonly align?: "start" | "center" | "end";
  /** Open the card on tap on touch devices; turn off for interactive triggers. */
  readonly touchPopover?: boolean;
}

export type ResolvedModelDisplayIcon =
  | { readonly kind: "routing" }
  | { readonly kind: "provider"; readonly lookup: ProviderIconLookup }
  | { readonly kind: "image"; readonly src: string; readonly label?: string }
  | { readonly kind: "brand"; readonly brand: ProviderBrandIconKey }
  | { readonly kind: "cpu" };

export interface ModelDisplayResolveInput {
  readonly mode?: ModelDisplayMode;
  readonly entry?: EnrichedModelEntry | null;
  readonly model?: string;
  readonly providerId?: string;
  readonly provider?: ProviderIconLookup;
  readonly name?: string;
  readonly qualifier?: ModelDisplayQualifierMode;
  readonly sectionLabel?: string;
}

export interface ResolvedModelDisplay {
  readonly mode: ModelDisplayMode;
  readonly name: string;
  readonly isWildcard: boolean;
  readonly modelRef?: string;
  readonly effort?: string;
  readonly icon: ResolvedModelDisplayIcon;
  readonly modelBrand: ProviderBrandIconKey | null;
  readonly entry?: EnrichedModelEntry;
  readonly providerLookup: ProviderIconLookup;
  readonly hasConfiguredProvider: boolean;
  readonly vendor?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly qualifierKind?: "text" | "vendor";
  readonly qualifierText?: string;
}

interface ProviderLike extends ProviderIconLookup {
  readonly id: string;
  readonly label: string;
}

const DEFAULT_ICON_SIZE: Record<ModelDisplayMode, number> = {
  inline: 12,
  chip: 11,
  row: 14,
  trigger: 15,
};

/**
 * Pure resolver behind `<ModelDisplay />`.
 *
 * - Default modes (`inline`, `chip`, `trigger`) lead with the **provider** icon:
 *   1. Configured provider (from `entry`, explicit `provider`/`providerId`, or store match on the leading ref prefix).
 *   2. Unconfigured upstream fallback: catalogue `ownerIcon` image -> brand matching `ownerIcon`/`owner`/prefix
 *      -> underlying model brand icon -> neutral `<Cpu />`.
 * - Grouped-list mode (`row`) leads with the **model brand** icon so rows under one provider header stay distinguishable:
 *   1. Unresolved generic routing bucket -> `<Layers />`.
 *   2. Model brand icon via `resolveModelBrandIcon`.
 *   3. Custom `ownerIcon` image.
 *   4. Neutral `<Cpu />`.
 */
export function resolveModelDisplay(
  input: ModelDisplayResolveInput,
  entries: readonly EnrichedModelEntry[] = [],
  providers: readonly ProviderLike[] = [],
): ResolvedModelDisplay | null {
  const mode: ModelDisplayMode = input.mode ?? "inline";
  const rawModel = input.model?.trim() || undefined;
  const isWildcard = Boolean(rawModel?.endsWith("*"));
  const parsedSpec =
    rawModel && !isWildcard ? splitModelAndEffort(rawModel) : undefined;
  const trimmedModel = isWildcard ? rawModel : (parsedSpec?.modelRef || rawModel);
  const parsedEffort = parsedSpec?.effort;

  const matchedEntry =
    input.entry ??
    (trimmedModel && !isWildcard ? findModelEntryByRef(trimmedModel, entries) : undefined);

  const identity =
    !isWildcard && trimmedModel && !matchedEntry
      ? resolveModelRefIdentity(trimmedModel, entries, providers)
      : undefined;

  const shownName = isWildcard
    ? trimmedModel!
    : input.name?.trim() || (matchedEntry ? getModelDisplayName(matchedEntry) : identity?.name);

  if (!shownName) return null;

  const explicitProviderId = input.provider?.id?.trim() || input.providerId?.trim() || undefined;
  const refPrefix = trimmedModel ? extractPatternProviderId(trimmedModel) : undefined;
  const resolvedProviderId = matchedEntry?.provider ?? explicitProviderId ?? refPrefix;
  const storeProvider = resolvedProviderId
    ? providers.find((p) => p.id === resolvedProviderId)
    : undefined;

  const hasConfiguredProvider = Boolean(
    matchedEntry ||
      storeProvider ||
      (input.provider && (input.provider.id?.trim() || input.provider.label?.trim())),
  );

  const providerLookup: ProviderIconLookup = {
    id: input.provider?.id ?? storeProvider?.id ?? matchedEntry?.provider ?? explicitProviderId,
    label:
      input.provider?.label ??
      storeProvider?.label ??
      matchedEntry?.providerLabel ??
      undefined,
    api: input.provider?.api ?? storeProvider?.api ?? matchedEntry?.api,
    baseUrl: input.provider?.baseUrl ?? storeProvider?.baseUrl,
  };

  const owner = matchedEntry?.owner?.trim() || identity?.owner;
  const ownerIcon = matchedEntry?.ownerIcon?.trim() || identity?.ownerIcon;
  const vendor = matchedEntry
    ? getModelVendorLabel(matchedEntry, {
        includeProviderFallback: false,
        ...(input.sectionLabel ? { sectionLabel: input.sectionLabel } : {}),
      })
    : identity?.vendor;

  const isGenericRoutingBucket = Boolean(
    matchedEntry &&
      isRoutingBucketLabel(matchedEntry.group) &&
      !matchModelVendorIconKey(matchedEntry.id) &&
      !matchModelVendorIconKey(shownName),
  );

  const modelBrand = isGenericRoutingBucket
    ? null
    : resolveModelBrandIcon({
        model: trimmedModel,
        modelId: matchedEntry?.id,
        modelName: matchedEntry?.name,
        displayName: shownName,
        owner,
        providerId: providerLookup.id,
        providerLabel: providerLookup.label,
        providerApi: providerLookup.api,
        providerBaseUrl: providerLookup.baseUrl,
      });

  let icon: ResolvedModelDisplayIcon;
  if (mode === "row") {
    if (isGenericRoutingBucket) {
      icon = { kind: "routing" };
    } else if (modelBrand) {
      icon = { kind: "brand", brand: modelBrand };
    } else if (isCustomIconUrl(ownerIcon)) {
      icon = { kind: "image", src: ownerIcon, label: vendor ?? shownName };
    } else {
      icon = { kind: "cpu" };
    }
  } else if (hasConfiguredProvider) {
    const providerBrand = resolveProviderBrandIcon(providerLookup);
    if (providerBrand) {
      icon = { kind: "brand", brand: providerBrand };
    } else if (providerLookup.id || providerLookup.label) {
      icon = { kind: "provider", lookup: providerLookup };
    } else {
      icon = { kind: "cpu" };
    }
  } else if (isWildcard) {
    const wildcardBrand = resolveProviderBrandIcon({
      id: refPrefix ?? trimmedModel,
      label: providerLookup.label,
      api: providerLookup.api,
      baseUrl: providerLookup.baseUrl,
    });
    icon = wildcardBrand
      ? { kind: "brand", brand: wildcardBrand }
      : refPrefix
        ? { kind: "provider", lookup: { id: refPrefix } }
        : { kind: "cpu" };
  } else {
    // Unconfigured upstream fallback (e.g. `cursor/composer-2.5` or `opendesign/deepseek-v4.1-flash`).
    const upstreamBrand =
      (ownerIcon && !isCustomIconUrl(ownerIcon) ? matchBrandIconKey(ownerIcon) : null) ??
      matchBrandIconKey(owner) ??
      matchBrandIconKey(refPrefix);
    if (isCustomIconUrl(ownerIcon)) {
      icon = { kind: "image", src: ownerIcon, label: vendor ?? refPrefix ?? shownName };
    } else if (upstreamBrand) {
      icon = { kind: "brand", brand: upstreamBrand };
    } else if (modelBrand) {
      icon = { kind: "brand", brand: modelBrand };
    } else {
      icon = { kind: "cpu" };
    }
  }

  let qualifierKind: "text" | "vendor" | undefined;
  let qualifierText: string | undefined;
  if (input.qualifier === "provider") {
    const label = providerLookup.label?.trim() || providerLookup.id?.trim();
    if (label) {
      qualifierKind = "text";
      qualifierText = label;
    }
  } else if (input.qualifier === "vendor") {
    if (vendor) {
      qualifierKind = "vendor";
      qualifierText = vendor;
    }
  } else if (typeof input.qualifier === "string") {
    const trimmed = input.qualifier.trim();
    if (trimmed) {
      qualifierKind = "text";
      qualifierText = trimmed;
    }
  }

  return {
    mode,
    name: shownName,
    isWildcard,
    ...(trimmedModel ? { modelRef: trimmedModel } : {}),
    ...(parsedEffort ? { effort: parsedEffort } : {}),
    icon,
    modelBrand,
    ...(matchedEntry ? { entry: matchedEntry } : {}),
    providerLookup,
    hasConfiguredProvider,
    ...(vendor ? { vendor } : {}),
    ...(owner ? { owner } : {}),
    ...(ownerIcon ? { ownerIcon } : {}),
    ...(qualifierKind ? { qualifierKind } : {}),
    ...(qualifierText ? { qualifierText } : {}),
  };
}

function renderResolvedIcon(
  icon: ResolvedModelDisplayIcon,
  size: number,
  className?: string,
): ReactNode {
  switch (icon.kind) {
    case "routing":
      return (
        <Layers
          aria-hidden="true"
          strokeWidth={1.5}
          style={{ width: size, height: size }}
          className={cn("shrink-0 text-[var(--fg-muted)]", className)}
        />
      );
    case "brand":
      return <ProviderIcon brand={icon.brand} size={size} className={cn("shrink-0", className)} />;
    case "image":
      return (
        <ProviderIcon
          iconUrl={icon.src}
          label={icon.label}
          size={size}
          className={cn("shrink-0", className)}
        />
      );
    case "provider":
      return (
        <ProviderIcon
          {...icon.lookup}
          size={size}
          className={cn("shrink-0", className)}
        />
      );
    case "cpu":
      return (
        <Cpu
          aria-hidden="true"
          strokeWidth={1.5}
          style={{ width: size, height: size }}
          className={cn("shrink-0 text-[var(--fg-subtle)]", className)}
        />
      );
  }
}

export interface ModelDisplayProps {
  /** Visual mode: `inline` (default), `chip` (in a chain), `row` (provider-grouped list), or `trigger`. */
  readonly mode?: ModelDisplayMode;
  /** Catalogue entry when the caller already resolved one. */
  readonly entry?: EnrichedModelEntry | null;
  /** Raw reference (`provider/id`, `magpie/group/x`, wildcard `provider/*`, or served upstream). */
  readonly model?: string;
  /** Explicit provider id override when `model` omits the prefix. */
  readonly providerId?: string;
  /** Explicit provider lookup metadata when the caller already has it. */
  readonly provider?: ProviderIconLookup;
  /** Explicit name override (e.g. a served-upstream label or ranked `#1 Name`). */
  readonly name?: string;
  /** Thinking level shown as a muted, never-truncated suffix; omit when unknown. */
  readonly effort?: string;
  /** Optional suffix: `"provider"` (channel label), `"vendor"` (supplier badge), or literal text. */
  readonly qualifier?: ModelDisplayQualifierMode;
  /** Section header label above a list row; suppresses duplicate vendor text in `qualifier="vendor"`. */
  readonly sectionLabel?: string;
  /** Show `·` dot before text fallback in `qualifier="vendor"`. Defaults to `true`. */
  readonly showVendorTextDot?: boolean;
  /** Icon size in px, or `false` to hide the icon. Defaults per mode. */
  readonly iconSize?: number | false;
  readonly iconClassName?: string;
  readonly className?: string;
  readonly nameClassName?: string;
  readonly qualifierClassName?: string;
  /** Monospace treatment for the model name (wildcards always render in mono). */
  readonly mono?: boolean;
  /** Mark a chip as available (false = warning tint, dimmed icon, strikethrough). Defaults to true. */
  readonly available?: boolean;
  /** Mark a row/label as disabled (dimmed icon, muted name). */
  readonly disabled?: boolean;
  /** Strikethrough the model name (e.g. replaced/previous models in a chain). */
  readonly strikethrough?: boolean;
  /** Accessible label for the green "in use" dot in `chip` mode. */
  readonly inUseLabel?: string;
  /** In `chip` mode, let long qualifiers truncate once the name has given up its width. */
  readonly truncateQualifier?: boolean;
  /** Attach `data-pick-title=""` directly onto the name span for picker row accessibility/tests. */
  readonly pickTitle?: boolean;
  /** Show the full Model / Supplier / Provider card on hover. Do not use inside another tooltip. */
  readonly detail?: boolean | ModelDisplayDetailOptions;
  /** Simple tooltip override (mutually exclusive with `detail`). */
  readonly tooltip?: ReactNode;
  readonly "data-testid"?: string;
}

/**
 * Single shared component for displaying a model anywhere in the app.
 * Modes differ only in layout and icon policy: default (`inline`, `chip`, `trigger`)
 * leads with the provider icon; `row` (provider-grouped lists) keeps the model brand icon.
 */
export function ModelDisplay({
  mode = "inline",
  entry,
  model,
  providerId,
  provider,
  name,
  effort,
  qualifier,
  sectionLabel,
  showVendorTextDot = true,
  iconSize,
  iconClassName,
  className,
  nameClassName,
  qualifierClassName,
  mono = false,
  available = true,
  disabled = false,
  strikethrough = false,
  inUseLabel,
  truncateQualifier = false,
  pickTitle = false,
  detail,
  tooltip,
  "data-testid": testId,
}: ModelDisplayProps) {
  const { t } = useTranslation();
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);

  const resolved = useMemo(
    () =>
      resolveModelDisplay(
        { mode, entry, model, providerId, provider, name, qualifier, sectionLabel },
        modelEntries,
        providers,
      ),
    [mode, entry, model, providerId, provider, name, qualifier, sectionLabel, modelEntries, providers],
  );

  if (!resolved) return null;

  const resolvedIconSize = iconSize === false ? false : (iconSize ?? DEFAULT_ICON_SIZE[mode]);
  const effectiveEffort = effort ?? resolved.effort;
  const effortLabel = effectiveEffort
    ? getLocalizedReasoningLabel(effectiveEffort, t, mode === "trigger")
    : "";
  const isMono = mono || resolved.isWildcard;
  const struck = strikethrough || (mode === "chip" && !available);
  const dimIcon = disabled || (mode === "chip" && !available);
  const detailOpts: ModelDisplayDetailOptions | null =
    detail === true ? {} : detail ? detail : null;
  const hasWrappingTooltip = Boolean(detailOpts) || Boolean(tooltip);

  const ariaLabel =
    resolved.qualifierText && mode !== "chip"
      ? [resolved.name, effortLabel, resolved.qualifierText].filter(Boolean).join(" · ")
      : undefined;

  const rootClassName =
    mode === "chip"
      ? cn(
          "flex min-w-0 items-center gap-1 rounded-[5px] bg-[var(--surface)] px-1.5 py-px text-[11.5px]",
          available ? "text-[var(--fg-muted)]" : "text-[var(--warning)]",
          inUseLabel && "text-[var(--fg)]",
          className,
        )
      : cn(
          "inline-flex min-w-0 items-center",
          mode === "row" ? "gap-2" : mode === "trigger" ? "gap-1.5" : "gap-1",
          className,
        );

  const nameSpan = (
    <span
      data-model-name=""
      {...(pickTitle ? { "data-pick-title": true } : {})}
      className={cn(
        mode === "chip" ? "truncate" : "min-w-0 truncate",
        mode === "chip" && truncateQualifier && "shrink-[99]",
        isMono && "font-mono",
        struck && "line-through",
        disabled && "text-[var(--fg-subtle)]",
        nameClassName,
      )}
    >
      {resolved.name}
    </span>
  );

  const qualifierNode =
    resolved.qualifierKind === "vendor" && resolved.qualifierText ? (
      <ModelVendorBadge
        vendor={resolved.qualifierText}
        owner={resolved.owner}
        ownerIcon={resolved.ownerIcon}
        providerId={resolved.providerLookup.id}
        providerLabel={resolved.providerLookup.label}
        providerApi={resolved.providerLookup.api}
        providerBaseUrl={resolved.providerLookup.baseUrl}
        modelBrand={mode === "row" ? resolved.modelBrand : null}
        size={resolvedIconSize === false ? 12 : Math.min(13, resolvedIconSize)}
        showTooltip={!hasWrappingTooltip && mode !== "trigger"}
        showTextDot={showVendorTextDot}
        textClassName={qualifierClassName}
      />
    ) : resolved.qualifierKind === "text" && resolved.qualifierText ? (
      <span
        className={cn(
          mode === "chip"
            ? cn(
                "text-[10.5px] text-[var(--fg-subtle)]",
                truncateQualifier ? "min-w-0 truncate" : "shrink-0",
              )
            : "shrink-0 text-[0.92em] text-[var(--fg-subtle)]",
          qualifierClassName,
        )}
      >
        · {resolved.qualifierText}
      </span>
    ) : null;

  const content = (
    <span
      data-model-display={mode}
      data-testid={testId}
      aria-label={ariaLabel}
      className={rootClassName}
    >
      {mode === "chip" && inUseLabel && (
        <span
          role="img"
          aria-label={inUseLabel}
          className="size-1.5 shrink-0 rounded-full bg-[var(--success)]"
        />
      )}
      {resolvedIconSize !== false &&
        renderResolvedIcon(
          resolved.icon,
          resolvedIconSize,
          cn(dimIcon && (disabled ? "opacity-40" : "opacity-50"), iconClassName),
        )}
      {nameSpan}
      {effortLabel && (
        <span
          data-model-effort=""
          className={cn(
            "shrink-0",
            mode === "trigger" ? "font-normal text-[var(--fg-subtle)]" : "opacity-70",
          )}
        >
          {mode === "trigger" ? effortLabel : `· ${effortLabel}`}
        </span>
      )}
      {qualifierNode}
    </span>
  );

  if (detailOpts) {
    return (
      <Tooltip
        rich
        touchPopover={detailOpts.touchPopover ?? true}
        side={detailOpts.side ?? "top"}
        align={detailOpts.align}
        delayDuration={detailOpts.delayDuration}
        contentClassName="max-w-[calc(100vw-24px)] px-2.5 py-2"
        content={
          <ConnectedModelIdentityCard
            entry={resolved.entry ?? entry}
            model={resolved.modelRef ?? model}
            channelModel={detailOpts.channelModel}
            name={resolved.name}
            brand={resolved.modelBrand}
            title={detailOpts.title}
            via={detailOpts.via}
            footer={detailOpts.footer}
          />
        }
      >
        {content}
      </Tooltip>
    );
  }

  if (tooltip) {
    return (
      <Tooltip content={tooltip} side="top">
        {content}
      </Tooltip>
    );
  }

  return content;
}
