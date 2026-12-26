import { Layers } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../lib/cn.ts";
import { Tooltip } from "../../ui/tooltip.tsx";
import {
  isRoutingBucketLabel,
  upstreamColorToken,
  upstreamInitials,
} from "../model-display.ts";
import {
  isCustomIconUrl,
  matchBrandIconKey,
  ProviderIcon,
  resolveModelBrandIcon,
  resolveProviderBrandIcon,
  type ProviderBrandIconKey,
} from "../ProviderIcon.tsx";

export interface MonoAvatarProps {
  readonly text: string;
  readonly colorToken: string;
  readonly size?: number;
  readonly className?: string;
}

/**
 * Rounded-square monogram avatar using Mira `--c1`..`--c6` color tokens (zero bare colors).
 * Used ONLY when no `@lobehub/icons-static-svg` brand icon matches.
 */
export function MonoAvatar({
  text,
  colorToken,
  size = 24,
  className,
}: MonoAvatarProps) {
  const fontSize = Math.max(
    9,
    Math.round(text.length > 1 ? size * 0.36 : size * 0.48),
  );
  const radius = size >= 22 ? "rounded-[7px]" : "rounded-[5px]";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-grid shrink-0 place-items-center font-semibold tracking-tight leading-none text-[var(--avatar-fg)] select-none",
        radius,
        className,
      )}
      style={{
        width: size,
        height: size,
        backgroundColor: colorToken,
        fontSize,
      }}
    >
      {text}
    </span>
  );
}

export interface ModelBrandLookup {
  readonly modelId?: string;
  readonly modelName?: string;
  readonly displayName?: string;
  readonly upstream?: string;
  readonly owner?: string;
  readonly ownerIcon?: string;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
  /** When true (rail section rows), prioritize section/owner brand over model vendor. */
  readonly preferUpstreamIcon?: boolean;
  /** When true (rail provider rows), resolve strictly from provider metadata. */
  readonly providerOnly?: boolean;
}

export type ResolvedAvatarKind =
  | { readonly kind: "routing" }
  | { readonly kind: "image"; readonly src: string }
  | { readonly kind: "brand"; readonly brand: ProviderBrandIconKey }
  | { readonly kind: "mono" };

/**
 * Resolves the avatar visual for a provider, section, or model row
 * without any provider-specific or routing-group special-casing:
 * - Provider-only rail items: `@lobehub/icons-static-svg` for the provider.
 * - Section rail items (`preferUpstreamIcon`): brand icon matching the section/owner,
 *   else provider brand when section matches provider, else deterministic monogram.
 * - Model rows & trigger: model vendor brand first, else owner/section brand,
 *   else provider brand, else deterministic `--c1`..`--c6` monogram.
 */
export function resolveModelAvatarKind(lookup: ModelBrandLookup): ResolvedAvatarKind {
  const {
    modelId,
    modelName,
    displayName,
    upstream,
    owner,
    ownerIcon,
    providerId,
    providerLabel,
    providerApi,
    providerBaseUrl,
    preferUpstreamIcon = false,
    providerOnly = false,
  } = lookup;

  if (providerOnly) {
    const providerBrand = resolveProviderBrandIcon({
      id: providerId,
      label: providerLabel,
      api: providerApi,
      baseUrl: providerBaseUrl,
    });
    return providerBrand ? { kind: "brand", brand: providerBrand } : { kind: "mono" };
  }

  if (preferUpstreamIcon) {
    if (isRoutingBucketLabel(upstream)) {
      return { kind: "routing" };
    }
    const trimmedIcon = ownerIcon?.trim();
    if (isCustomIconUrl(trimmedIcon)) {
      return { kind: "image", src: trimmedIcon };
    }
    const upstreamBrand =
      (trimmedIcon ? matchBrandIconKey(trimmedIcon) : null) ??
      matchBrandIconKey(upstream) ??
      matchBrandIconKey(owner);
    if (upstreamBrand) return { kind: "brand", brand: upstreamBrand };
    if (
      providerId &&
      (!upstream || upstream === providerLabel || upstream === providerId)
    ) {
      const providerBrand = resolveProviderBrandIcon({
        id: providerId,
        label: providerLabel,
        api: providerApi,
        baseUrl: providerBaseUrl,
      });
      if (providerBrand) return { kind: "brand", brand: providerBrand };
    }
    return { kind: "mono" };
  }

  // Model rows & triggers: delegate to unified two-pass brand resolver
  // (non-gateway vendor brand first, then gateway/provider fallback).
  const resolved = resolveModelBrandIcon({
    modelId,
    modelName,
    displayName,
    upstream,
    owner,
    providerId,
    providerLabel,
    providerApi,
    providerBaseUrl,
  });
  return resolved ? { kind: "brand", brand: resolved } : { kind: "mono" };
}

export interface ModelAvatarProps extends ModelBrandLookup {
  readonly upstream: string;
  readonly colorKey?: string;
  readonly size?: number;
  readonly boxedBrand?: boolean;
  readonly monochrome?: boolean;
  readonly showUpstreamTooltip?: boolean;
}

export function ModelAvatar({
  modelId,
  modelName,
  displayName,
  upstream,
  owner,
  ownerIcon,
  providerId,
  providerLabel,
  providerApi,
  providerBaseUrl,
  preferUpstreamIcon = false,
  providerOnly = false,
  colorKey,
  size = 24,
  boxedBrand = false,
  monochrome = false,
  showUpstreamTooltip = false,
}: ModelAvatarProps) {
  const { t } = useTranslation();
  const resolved = resolveModelAvatarKind({
    modelId,
    modelName,
    displayName,
    upstream,
    owner,
    ownerIcon,
    providerId,
    providerLabel,
    providerApi,
    providerBaseUrl,
    preferUpstreamIcon,
    providerOnly,
  });

  const glyph =
    resolved.kind === "routing" ? (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className="inline-flex shrink-0 items-center justify-center text-[var(--fg-muted)]"
      >
        <Layers
          style={{ width: Math.max(12, Math.round(size * 0.88)), height: Math.max(12, Math.round(size * 0.88)) }}
          strokeWidth={1.5}
        />
      </span>
    ) : resolved.kind === "image" ? (
      <ProviderIcon
        iconUrl={resolved.src}
        id={owner}
        label={upstream}
        size={size}
        boxed={boxedBrand}
        monochrome={monochrome}
      />
    ) : resolved.kind === "brand" ? (
      <ProviderIcon
        brand={resolved.brand}
        size={size}
        boxed={boxedBrand}
        monochrome={monochrome}
      />
    ) : (
      <MonoAvatar
        text={upstreamInitials(upstream)}
        colorToken={upstreamColorToken(colorKey ?? upstream)}
        size={size}
      />
    );

  if (!showUpstreamTooltip) {
    return glyph;
  }

  return (
    <Tooltip content={t("modelPicker.upstreamLabel", { name: upstream })}>
      <span className="inline-flex shrink-0">{glyph}</span>
    </Tooltip>
  );
}
