import { Cpu } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import {
  type ModelBrandIconLookup,
  ProviderIcon,
  type ProviderBrandIconKey,
  resolveModelBrandIcon,
} from "./ProviderIcon.tsx";

export interface ModelIconProps extends ModelBrandIconLookup {
  /** Optional explicit brand override. */
  readonly brand?: ProviderBrandIconKey | null;
  /** Pixel size of the icon glyph (defaults to 12 for compact inline contexts). */
  readonly size?: number;
  /** Wrap the brand icon in a subtle neutral rounded tile. */
  readonly boxed?: boolean;
  /** Render in neutral monochrome (`--fg-muted`). Defaults to false (official brand colors). */
  readonly monochrome?: boolean;
  /** Fallback when no brand matches: `"cpu"` renders a Lucide Cpu glyph, `"none"` renders nothing. */
  readonly fallback?: "cpu" | "none";
  readonly className?: string;
}

/**
 * Standard inline model brand icon used everywhere a model name or ID is rendered.
 * Resolves the underlying model vendor first (handling gateway prefixes like
 * `sub2api/claude-opus-5-5` or `magpie/devin/swe-2-1`), falling back to the
 * provider/gateway brand and finally a restrained `<Cpu />` glyph.
 */
export function ModelIcon({
  brand: explicitBrand,
  model,
  modelId,
  modelName,
  displayName,
  upstream,
  owner,
  providerId,
  providerLabel,
  providerApi,
  providerBaseUrl,
  size = 12,
  boxed = false,
  monochrome = false,
  fallback = "cpu",
  className,
}: ModelIconProps) {
  const brand =
    explicitBrand !== undefined
      ? explicitBrand
      : resolveModelBrandIcon({
          model,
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

  if (brand) {
    return (
      <ProviderIcon
        brand={brand}
        size={size}
        boxed={boxed}
        monochrome={monochrome}
        className={className}
      />
    );
  }

  if (fallback === "none") {
    return null;
  }

  return (
    <Cpu
      aria-hidden="true"
      strokeWidth={1.5}
      style={{ width: size, height: size }}
      className={cn("shrink-0 text-[var(--fg-subtle)]", className)}
    />
  );
}
