import { useState } from "react";
import { cn } from "../../lib/cn.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { isRoutingBucketLabel } from "./model-display.ts";
import {
  isCustomIconUrl,
  matchBrandIconKey,
  ProviderIcon,
  resolveProviderBrandIcon,
  type ProviderBrandIconKey,
} from "./ProviderIcon.tsx";

export interface VendorBadgeLookup {
  readonly vendor?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
  /** Primary model brand icon already rendered next to the model name; used to avoid duplicate identical icons. */
  readonly modelBrand?: ProviderBrandIconKey | null;
}

export type ResolvedVendorBadge =
  | { readonly kind: "none" }
  | { readonly kind: "image"; readonly src: string; readonly label: string }
  | { readonly kind: "brand"; readonly brand: ProviderBrandIconKey; readonly label: string }
  | { readonly kind: "text"; readonly label: string };

function matchesProviderIdentity(
  vendor: string,
  providerId?: string,
  providerLabel?: string,
): boolean {
  const normVendor = vendor.trim().toLowerCase();
  if (!normVendor) return false;
  if (providerLabel && providerLabel.trim().toLowerCase() === normVendor) return true;
  if (providerId && providerId.trim().toLowerCase() === normVendor) return true;
  return false;
}

/**
 * Resolves how an inline model supplier/vendor suffix should be displayed:
 * 1. Custom `ownerIcon` (safe `data:image/*` URI or `https://` URL, e.g. from Magpie plugin providers)
 * 2. Brand key from `ownerIcon` / `owner` / `vendor`
 * 3. Provider brand fallback ONLY when `vendor` represents the provider itself (never misattributing
 *    an unknown gateway upstream such as `Open Design` to `Magpie`'s own logo)
 * 4. Plain text fallback (`· Vendor`) when no icon is available
 *
 * Suppresses redundant duplicate brand icons when the resolved built-in brand is identical to
 * the model's primary brand icon (e.g. official DeepSeek model on official DeepSeek provider).
 */
export function resolveVendorBadgeKind(
  lookup: VendorBadgeLookup,
  options?: { readonly ignoreImage?: boolean },
): ResolvedVendorBadge {
  const label = lookup.vendor?.trim();
  if (!label || isRoutingBucketLabel(label)) {
    return { kind: "none" };
  }

  const rawOwnerIcon = lookup.ownerIcon?.trim();
  if (!options?.ignoreImage && isCustomIconUrl(rawOwnerIcon)) {
    return { kind: "image", src: rawOwnerIcon, label };
  }

  const brand =
    (rawOwnerIcon && !isCustomIconUrl(rawOwnerIcon)
      ? matchBrandIconKey(rawOwnerIcon)
      : null) ??
    matchBrandIconKey(lookup.owner) ??
    matchBrandIconKey(label) ??
    (matchesProviderIdentity(label, lookup.providerId, lookup.providerLabel)
      ? resolveProviderBrandIcon({
          id: lookup.providerId,
          label: lookup.providerLabel,
          api: lookup.providerApi,
          baseUrl: lookup.providerBaseUrl,
        })
      : null);

  if (brand) {
    if (lookup.modelBrand && brand === lookup.modelBrand) {
      return { kind: "none" };
    }
    return { kind: "brand", brand, label };
  }

  return { kind: "text", label };
}

export interface ModelVendorBadgeProps extends VendorBadgeLookup {
  /** Pixel size for the vendor icon when an icon is resolved. Defaults to 12. */
  readonly size?: number;
  /** Extra classes applied to the outer vendor container (text or icon wrapper). */
  readonly className?: string;
  /** Extra classes applied only when falling back to plain text (`· Vendor`). */
  readonly textClassName?: string;
  /** Whether to wrap icon mode in a Radix `<Tooltip>` showing the supplier name. Set `false` inside a parent `<Tooltip>`. */
  readonly showTooltip?: boolean;
  /** Whether to render a muted `·` separator before the text fallback (defaults to true). */
  readonly showTextDot?: boolean;
}

/**
 * Canonical inline vendor indicator used across triggers, model labels, fallback chains,
 * and model lists: prefers the supplier's logo icon when available and gracefully falls
 * back to muted `· Vendor` text otherwise.
 */
export function ModelVendorBadge({
  vendor,
  owner,
  ownerIcon,
  providerId,
  providerLabel,
  providerApi,
  providerBaseUrl,
  modelBrand,
  size = 12,
  className,
  textClassName,
  showTooltip = true,
  showTextDot = true,
}: ModelVendorBadgeProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const rawIcon = ownerIcon?.trim();
  const ignoreImage = Boolean(rawIcon && failedSrc === rawIcon);

  const resolved = resolveVendorBadgeKind(
    {
      vendor,
      owner,
      ownerIcon,
      providerId,
      providerLabel,
      providerApi,
      providerBaseUrl,
      modelBrand,
    },
    { ignoreImage },
  );

  if (resolved.kind === "none") {
    return null;
  }

  if (resolved.kind === "image") {
    const badge = (
      <span
        data-model-vendor=""
        data-vendor-icon="custom"
        aria-label={resolved.label}
        style={{ width: size, height: size }}
        className={cn(
          "inline-flex shrink-0 items-center justify-center leading-none opacity-85",
          className,
        )}
      >
        <img
          src={resolved.src}
          alt=""
          aria-hidden="true"
          draggable={false}
          style={{ width: size, height: size }}
          className="shrink-0 rounded-[3px] object-contain"
          onError={() => setFailedSrc(resolved.src)}
        />
      </span>
    );
    return showTooltip ? <Tooltip content={resolved.label}>{badge}</Tooltip> : badge;
  }

  if (resolved.kind === "brand") {
    const badge = (
      <span
        data-model-vendor=""
        data-vendor-icon={resolved.brand}
        aria-label={resolved.label}
        className={cn(
          "inline-flex shrink-0 items-center justify-center leading-none opacity-85",
          className,
        )}
      >
        <ProviderIcon brand={resolved.brand} size={size} />
      </span>
    );
    return showTooltip ? <Tooltip content={resolved.label}>{badge}</Tooltip> : badge;
  }

  return (
    <span
      data-model-vendor=""
      className={cn(
        "shrink-0 whitespace-nowrap text-[0.92em] font-normal text-[var(--fg-subtle)]",
        className,
        textClassName,
      )}
    >
      {showTextDot && (
        <span aria-hidden="true" className="mr-0.5 opacity-60">
          ·
        </span>
      )}
      {resolved.label}
    </span>
  );
}
