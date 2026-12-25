import anthropicSvg from "@lobehub/icons-static-svg/icons/anthropic.svg?raw";
import claudeColorSvg from "@lobehub/icons-static-svg/icons/claude-color.svg?raw";
import claudeSvg from "@lobehub/icons-static-svg/icons/claude.svg?raw";
import deepseekColorSvg from "@lobehub/icons-static-svg/icons/deepseek-color.svg?raw";
import deepseekSvg from "@lobehub/icons-static-svg/icons/deepseek.svg?raw";
import geminiColorSvg from "@lobehub/icons-static-svg/icons/gemini-color.svg?raw";
import geminiSvg from "@lobehub/icons-static-svg/icons/gemini.svg?raw";
import githubSvg from "@lobehub/icons-static-svg/icons/github.svg?raw";
import openaiSvg from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import openrouterSvg from "@lobehub/icons-static-svg/icons/openrouter.svg?raw";
import { useEffect, useId, useState } from "react";
import { cn } from "../../lib/cn.ts";

function cleanInlineSvg(raw: string): string {
  return raw.replace(/<title>.*?<\/title>/gi, "");
}

// Keep the most frequent icons synchronous for frame-0 / SSR render;
// all other 70+ vendor SVGs are lazy-loaded in ProviderIconSvgs.ts.
const INLINE_MONO_SVGS: Partial<Record<ProviderBrandIconKey, string>> = {
  openai: cleanInlineSvg(openaiSvg),
  anthropic: cleanInlineSvg(anthropicSvg),
  claude: cleanInlineSvg(claudeSvg),
  gemini: cleanInlineSvg(geminiSvg),
  deepseek: cleanInlineSvg(deepseekSvg),
  openrouter: cleanInlineSvg(openrouterSvg),
  github: cleanInlineSvg(githubSvg),
};

const INLINE_COLOR_SVGS: Partial<Record<ProviderBrandIconKey, string>> = {
  claude: cleanInlineSvg(claudeColorSvg),
  gemini: cleanInlineSvg(geminiColorSvg),
  deepseek: cleanInlineSvg(deepseekColorSvg),
};

export type ProviderBrandIconKey =
  | "openai"
  | "anthropic"
  | "claude"
  | "gemini"
  | "gemma"
  | "google"
  | "openrouter"
  | "deepseek"
  | "groq"
  | "ollama"
  | "lmstudio"
  | "magpie"
  | "mistral"
  | "xai"
  | "grok"
  | "moonshot"
  | "kimi"
  | "qwen"
  | "zhipu"
  | "zai"
  | "minimax"
  | "cohere"
  | "bedrock"
  | "vertexai"
  | "azure"
  | "github"
  | "copilot"
  | "huggingface"
  | "perplexity"
  | "together"
  | "fireworks"
  | "siliconcloud"
  | "volcengine"
  | "doubao"
  | "cerebras"
  | "vllm"
  | "meta"
  | "antigravity"
  | "cursor"
  | "devin"
  | "sub2api"
  | "opencode"
  | "windsurf"
  | "cline"
  | "trae"
  | "kiro"
  | "stepfun"
  | "hunyuan"
  | "yi"
  | "nvidia"
  | "baidu"
  | "xiaomimimo"
  | "liquid";

function scopeSvgIds(svg: string, scope: string): string {
  if (!svg.includes('id="')) return svg;
  const safe = scope.replace(/[^a-zA-Z0-9_-]/g, "");
  return svg
    .replace(/\bid="([^"]+)"/g, `id="$1-${safe}"`)
    .replace(/url\(#([^)]+)\)/g, `url(#$1-${safe})`);
}

interface ProviderSvgBundle {
  readonly BRAND_MONO_SVGS: Record<string, string>;
  readonly BRAND_COLOR_SVGS: Partial<Record<string, string>>;
}

let cachedSvgBundle: ProviderSvgBundle | null = null;
let svgBundlePromise: Promise<ProviderSvgBundle> | null = null;

function loadSvgBundle(): Promise<ProviderSvgBundle> {
  if (cachedSvgBundle) return Promise.resolve(cachedSvgBundle);
  if (!svgBundlePromise) {
    svgBundlePromise = import("./ProviderIconSvgs.ts").then((mod) => {
      cachedSvgBundle = mod;
      return mod;
    });
  }
  return svgBundlePromise;
}

const KEYWORD_MATCHERS: readonly {
  readonly icon: ProviderBrandIconKey;
  readonly pattern: RegExp;
}[] = [
  { icon: "sub2api", pattern: /sub2api/i },
  {
    icon: "antigravity",
    pattern: /antigravity|(^|[^a-z])(native-agy|agy-cli|agy)([^a-z]|$)/i,
  },
  { icon: "opencode", pattern: /opencode/i },
  { icon: "openrouter", pattern: /openrouter/i },
  { icon: "cursor", pattern: /(^|[^a-z])cursor([^a-z]|$)/i },
  { icon: "devin", pattern: /(^|[^a-z])(devin|cognition)([^a-z]|$)/i },
  { icon: "windsurf", pattern: /windsurf/i },
  { icon: "cline", pattern: /(^|[^a-z])cline([^a-z]|$)/i },
  { icon: "trae", pattern: /(^|[^a-z])trae([^a-z]|$)/i },
  { icon: "kiro", pattern: /(^|[^a-z])kiro([^a-z]|$)/i },
  { icon: "claude", pattern: /claude/i },
  { icon: "anthropic", pattern: /anthropic/i },
  { icon: "vertexai", pattern: /vertex/i },
  { icon: "gemma", pattern: /gemma/i },
  { icon: "google", pattern: /(^|[^a-z])lyria([^a-z]|$)/i },
  { icon: "gemini", pattern: /gemini|google|generativelanguage/i },
  {
    icon: "openai",
    pattern: /(^|[^a-z0-9])(openai|chatgpt|codex|gpt([-_.\s]?[0-9]|$)|o[134]([-_]|$))/i,
  },
  { icon: "deepseek", pattern: /deepseek/i },
  { icon: "groq", pattern: /(^|[^a-z])groq([^a-z]|$)/i },
  { icon: "ollama", pattern: /ollama|:11434(\/|$)/i },
  { icon: "lmstudio", pattern: /lm[\s_-]?studio|:1234(\/|$)/i },
  { icon: "magpie", pattern: /magpie|:8317(\/|$)|:3425(\/|$)/i },
  { icon: "mistral", pattern: /mistral|devstral|codestral|mixtral|pixtral/i },
  { icon: "grok", pattern: /(^|[^a-z])grok([^a-z]|$)/i },
  { icon: "xai", pattern: /(^|[^a-z])(xai|x\.ai)([^a-z]|$)/i },
  { icon: "kimi", pattern: /kimi/i },
  { icon: "moonshot", pattern: /moonshot/i },
  { icon: "qwen", pattern: /qwen|dashscope|tongyi|aliyun/i },
  { icon: "zai", pattern: /(^|[^a-z])z\.?ai([^a-z]|$)/i },
  { icon: "zhipu", pattern: /zhipu|bigmodel|chatglm|(^|[^a-z])glm([^a-z]|$)/i },
  { icon: "minimax", pattern: /minimax/i },
  { icon: "meta", pattern: /(^|[^a-z])(meta|llama)([^a-z]|$)/i },
  { icon: "cohere", pattern: /cohere/i },
  { icon: "bedrock", pattern: /bedrock/i },
  { icon: "azure", pattern: /azure/i },
  { icon: "copilot", pattern: /copilot/i },
  { icon: "github", pattern: /github/i },
  { icon: "huggingface", pattern: /huggingface|hf\.co/i },
  { icon: "perplexity", pattern: /perplexity/i },
  { icon: "together", pattern: /together/i },
  { icon: "fireworks", pattern: /fireworks/i },
  { icon: "siliconcloud", pattern: /silicon(cloud|flow)/i },
  { icon: "doubao", pattern: /doubao/i },
  { icon: "volcengine", pattern: /volcengine|volces|ark\.cn/i },
  { icon: "cerebras", pattern: /cerebras/i },
  { icon: "vllm", pattern: /vllm/i },
  { icon: "stepfun", pattern: /stepfun|(^|[^a-z])step[-_0-9]/i },
  { icon: "hunyuan", pattern: /hunyuan/i },
  { icon: "yi", pattern: /(^|[^a-z])yi[-_0-9]/i },
  { icon: "nvidia", pattern: /nvidia|nemotron/i },
  { icon: "baidu", pattern: /baidu|ernie/i },
  { icon: "xiaomimimo", pattern: /xiaomi|(^|[^a-z])mimo([^a-z]|$)/i },
  { icon: "liquid", pattern: /(^|[^a-z])(liquid|lfm[-_0-9])/i },
];

export interface ProviderIconLookup {
  readonly id?: string;
  readonly label?: string;
  readonly api?: string;
  readonly baseUrl?: string;
}

/**
 * Aggregators, gateways, and hosting platforms that commonly appear as
 * routing prefixes (e.g. `sub2api/claude-opus-5-5`, `openrouter/anthropic/claude`).
 * Model-level icon resolution prioritizes underlying model vendor brands over these,
 * falling back to them only when no model vendor matches.
 */
const GATEWAY_BRAND_KEYS: ReadonlySet<ProviderBrandIconKey> = new Set([
  "sub2api",
  "openrouter",
  "magpie",
  "antigravity",
  "opencode",
  "cursor",
  "windsurf",
  "cline",
  "trae",
  "kiro",
  "bedrock",
  "vertexai",
  "azure",
  "groq",
  "ollama",
  "lmstudio",
  "vllm",
  "cerebras",
  "together",
  "fireworks",
  "siliconcloud",
  "volcengine",
  "github",
  "copilot",
  "huggingface",
]);

/**
 * Matches a single text string against known `@lobehub/icons-static-svg` brand keys.
 */
export function matchBrandIconKey(text?: string): ProviderBrandIconKey | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const matcher of KEYWORD_MATCHERS) {
    if (matcher.pattern.test(trimmed)) {
      return matcher.icon;
    }
  }
  return null;
}

/**
 * Matches a single text string against non-gateway model vendor brands only.
 * Useful for prefixed model IDs such as `sub2api/claude-opus-5-5` or
 * `sub2api-claude-opus-5-5` where a gateway keyword would otherwise shadow the model brand.
 */
export function matchModelVendorIconKey(
  text?: string,
): ProviderBrandIconKey | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const matcher of KEYWORD_MATCHERS) {
    if (GATEWAY_BRAND_KEYS.has(matcher.icon)) continue;
    if (matcher.pattern.test(trimmed)) {
      return matcher.icon;
    }
  }
  return null;
}

export interface ModelBrandIconLookup {
  readonly model?: string;
  readonly modelId?: string;
  readonly modelName?: string;
  readonly displayName?: string;
  readonly upstream?: string;
  readonly owner?: string;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly providerApi?: string;
  readonly providerBaseUrl?: string;
}

function splitModelSegmentsRightToLeft(value?: string): readonly string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  const parts = trimmed
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length <= 1) return parts;
  return [...parts].reverse();
}

/**
 * Resolves the canonical brand icon key for a model reference across the app.
 *
 * Strategy (two-pass, right-to-left for slash-delimited IDs):
 * 1. Vendor pass: scan segments of `modelId` / `model` from right to left, then
 *    `displayName` / `modelName` / `upstream` / `owner`, matching non-gateway model
 *    vendor brands first so `sub2api/claude-opus-5-5` -> `claude` and
 *    `sub2api/devin/swe-2-1` -> `devin`.
 * 2. Fallback pass: if no vendor matched (e.g. `magpie/auto` or `ollama/custom`),
 *    match any brand including gateways/hosts and finally provider metadata.
 */
export function resolveModelBrandIcon(
  lookup: ModelBrandIconLookup | string | undefined,
): ProviderBrandIconKey | null {
  if (!lookup) return null;
  const normalized: ModelBrandIconLookup =
    typeof lookup === "string" ? { model: lookup } : lookup;

  const {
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
  } = normalized;

  const idSegments = [
    ...splitModelSegmentsRightToLeft(modelId),
    ...splitModelSegmentsRightToLeft(model),
  ];
  const labelCandidates = [displayName, modelName, upstream, owner];

  // Pass 1: model vendor brands (skipping gateway/aggregator prefixes).
  for (const seg of idSegments) {
    const hit = matchModelVendorIconKey(seg);
    if (hit) return hit;
  }
  for (const text of labelCandidates) {
    const hit = matchModelVendorIconKey(text);
    if (hit) return hit;
  }

  // Pass 2: gateway / host / provider fallback.
  for (const seg of idSegments) {
    const hit = matchBrandIconKey(seg);
    if (hit) return hit;
  }
  for (const text of labelCandidates) {
    const hit = matchBrandIconKey(text);
    if (hit) return hit;
  }
  if (providerId || providerLabel || providerApi || providerBaseUrl) {
    return resolveProviderBrandIcon({
      id: providerId,
      label: providerLabel,
      api: providerApi,
      baseUrl: providerBaseUrl,
    });
  }
  return null;
}

/**
 * Matches a provider's id, label, baseUrl, or api protocol to a
 * `@lobehub/icons-static-svg` brand key, or returns `null` to render the
 * rounded-square initial fallback.
 */
export function resolveProviderBrandIcon({
  id,
  label,
  api,
  baseUrl,
}: ProviderIconLookup): ProviderBrandIconKey | null {
  const candidates = [id, label, baseUrl].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  for (const text of candidates) {
    const matched = matchBrandIconKey(text);
    if (matched) return matched;
  }
  if (api) {
    if (api.includes("anthropic")) return "anthropic";
    if (api.includes("google") || api.includes("gemini")) return "gemini";
    if (api === "openai-responses") return "openai";
  }
  return null;
}

export function renderBrandSvgMarkup(
  key: ProviderBrandIconKey,
  options?: { readonly monochrome?: boolean },
): string {
  const inline = options?.monochrome
    ? INLINE_MONO_SVGS[key]
    : (INLINE_COLOR_SVGS[key] ?? INLINE_MONO_SVGS[key]);
  if (inline) {
    return inline;
  }
  if (!cachedSvgBundle) {
    void loadSvgBundle();
    return "";
  }
  if (options?.monochrome) {
    return cachedSvgBundle.BRAND_MONO_SVGS[key] ?? "";
  }
  return (
    cachedSvgBundle.BRAND_COLOR_SVGS[key] ??
    cachedSvgBundle.BRAND_MONO_SVGS[key] ??
    ""
  );
}

const SAFE_CUSTOM_ICON_RE =
  /^(data:image\/(svg\+xml|png|jpeg|jpg|webp|gif|x-icon|vnd\.microsoft\.icon)(;charset=[^;,]+)?(;base64)?,|https:\/\/)/i;

/**
 * Returns true when `value` is a safe image data URI or `https://` URL that
 * can be rendered directly inside an `<img>` element.
 */
export function isCustomIconUrl(value?: string): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && SAFE_CUSTOM_ICON_RE.test(trimmed);
}

export interface ProviderIconProps extends ProviderIconLookup {
  /** Optional explicit brand key override. */
  readonly brand?: ProviderBrandIconKey | null;
  /** Optional custom icon image URL or `data:image/*` URI (falls back to brand/initial on error). */
  readonly iconUrl?: string;
  /** Pixel size of the icon glyph (or tile when `boxed` is true). Defaults to 16. */
  readonly size?: number;
  /** Wrap the icon in a subtle neutral rounded tile (used in dialogs and lists). */
  readonly boxed?: boolean;
  /** Render in neutral monochrome (`--fg-muted`) when explicitly requested. */
  readonly monochrome?: boolean;
  readonly className?: string;
}

function fallbackInitial(id?: string, label?: string): string {
  const raw = (label || id || "?").trim().replace(/^pi:/i, "");
  const ch = raw.match(/[a-zA-Z0-9\u4e00-\u9fff]/)?.[0] ?? raw[0] ?? "?";
  return ch.toUpperCase();
}

export function ProviderIcon({
  id,
  label,
  api,
  baseUrl,
  brand: explicitBrand,
  iconUrl,
  size = 16,
  boxed = false,
  monochrome = false,
  className,
}: ProviderIconProps) {
  const instanceId = useId();
  const safeIconUrl = isCustomIconUrl(iconUrl) ? iconUrl.trim() : undefined;
  const [imgFailedUrl, setImgFailedUrl] = useState<string | null>(null);
  const showCustomImage = Boolean(safeIconUrl && imgFailedUrl !== safeIconUrl);

  const brand =
    explicitBrand !== undefined
      ? explicitBrand
      : resolveProviderBrandIcon({ id, label, api, baseUrl });
  const [svgBundle, setSvgBundle] = useState<ProviderSvgBundle | null>(
    cachedSvgBundle,
  );

  const inlineMarkup = brand
    ? monochrome
      ? INLINE_MONO_SVGS[brand]
      : (INLINE_COLOR_SVGS[brand] ?? INLINE_MONO_SVGS[brand])
    : undefined;

  useEffect(() => {
    if (showCustomImage || !brand || inlineMarkup || svgBundle) return;
    let cancelled = false;
    void loadSvgBundle().then((bundle) => {
      if (!cancelled) setSvgBundle(bundle);
    });
    return () => {
      cancelled = true;
    };
  }, [showCustomImage, brand, inlineMarkup, svgBundle]);

  if (showCustomImage && safeIconUrl) {
    const imgSize = boxed ? Math.max(10, Math.round(size * 0.68)) : size;
    const imgNode = (
      <img
        src={safeIconUrl}
        alt=""
        aria-hidden="true"
        draggable={false}
        style={{ width: imgSize, height: imgSize }}
        className={cn(
          "shrink-0 rounded-[3px] object-contain",
          monochrome && "grayscale opacity-80",
          !boxed && className,
        )}
        onError={() => setImgFailedUrl(safeIconUrl)}
      />
    );
    if (boxed) {
      return (
        <span
          aria-hidden="true"
          style={{ width: size, height: size }}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-[7px] border border-[var(--border)] bg-[var(--surface)]",
            className,
          )}
        >
          {imgNode}
        </span>
      );
    }
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className={cn("inline-flex shrink-0 items-center justify-center leading-none", className)}
      >
        {imgNode}
      </span>
    );
  }

  if (brand) {
    const rawMarkup =
      inlineMarkup ??
      (svgBundle
        ? monochrome
          ? svgBundle.BRAND_MONO_SVGS[brand]
          : (svgBundle.BRAND_COLOR_SVGS[brand] ?? svgBundle.BRAND_MONO_SVGS[brand])
        : "");
    const svgMarkup = rawMarkup ? scopeSvgIds(rawMarkup, instanceId) : "";
    // Preserve official brand colors; naturally monochrome brands inherit neutral foreground.
    const fgColor = monochrome ? "var(--fg-muted)" : "var(--fg)";

    if (boxed) {
      return (
        <span
          aria-hidden="true"
          style={{
            width: size,
            height: size,
            fontSize: Math.round(size * 0.62),
            color: fgColor,
          }}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-[7px] border border-[var(--border)] bg-[var(--surface)]",
            className,
          )}
          dangerouslySetInnerHTML={{ __html: svgMarkup }}
        />
      );
    }
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size, fontSize: size, color: fgColor }}
        className={cn(
          "inline-flex shrink-0 items-center justify-center leading-none",
          className,
        )}
        dangerouslySetInnerHTML={{ __html: svgMarkup }}
      />
    );
  }

  const initial = fallbackInitial(id, label);
  const tileSize = boxed ? size : Math.max(size, 16);
  const fontSize = Math.max(9, Math.round(tileSize * 0.56));

  return (
    <span
      aria-hidden="true"
      style={{ width: tileSize, height: tileSize, fontSize }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[5px] border border-[var(--border)] bg-[var(--surface)] font-semibold leading-none text-[var(--fg-muted)]",
        boxed && "rounded-[7px]",
        className,
      )}
    >
      {initial}
    </span>
  );
}
