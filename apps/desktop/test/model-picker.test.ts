import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EffortSlider,
  resolveNearestStopIndex,
  resolveSliderFraction,
  stopIndexToFraction,
} from "../src/components/models/EffortSlider.tsx";
import {
  buildProviderModelRows,
  cycleReasoningLevel,
  formatModelPrice,
  formatReasoningLevel,
  getEffectiveReasoningLevels,
  getLocalizedReasoningDescription,
  getLocalizedReasoningLabel,
  getModelDisplayName,
  getModelIdentity,
  getModelSubtitle,
  getModelVendorLabel,
  getShortModelId,
  hasAdjustableReasoning,
  humanizeVendorLabel,
  isModelFree,
  isRoutingBucketLabel,
  resolveDefaultReasoningLevel,
  resolveModelRefIdentity,
  resolveServedModelTriggerDisplay,
  resolveSessionDisplayModel,
  upstreamColorToken,
  upstreamInitials,
  upstreamOf,
  type EnrichedModelEntry,
} from "../src/components/models/model-display.ts";
import {
  buildModelRailDescriptors,
  buildPickItems,
  buildPickSections,
  filterPickerGroups,
  flattenPickerValues,
  stepPickerCursor,
} from "../src/components/models/picker/model-layout.ts";
import {
  BRAND_COLOR_SVGS,
  BRAND_MONO_SVGS,
} from "../src/components/models/ProviderIconSvgs.ts";
import {
  ModelAvatar,
  resolveModelAvatarKind,
} from "../src/components/models/picker/MonoAvatar.tsx";
import { RailPickerPanel } from "../src/components/models/picker/RailPicker.tsx";
import type { PickItem, PickRail } from "../src/components/models/picker/types.ts";
import {
  MODEL_PICKER_REASONING_KEY,
  MODEL_PICKER_STARS_KEY,
  readReasoningLevelMap,
  readStars,
  writeReasoningLevelMap,
  writeStars,
} from "../src/components/models/picker/storage.ts";
import { formatContext } from "../src/components/models/presets.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { DEMO_MODEL_ENTRIES, DEMO_PROVIDERS } from "../src/dev/fixtures.ts";
import {
  applyLanguage,
  i18n,
  readSavedLanguagePref,
  resolveLanguage,
} from "../src/i18n/index.ts";
import type { DesktopProviderView } from "../src/store/session-store.ts";

function makeEntry(
  overrides: Partial<EnrichedModelEntry> & Pick<EnrichedModelEntry, "id">,
): EnrichedModelEntry {
  const provider = overrides.provider ?? "magpie";
  return {
    name: overrides.id,
    ref: `${provider}/${overrides.id}`,
    provider,
    providerLabel: provider === "magpie" ? "Magpie Gateway" : provider,
    source: "plugin",
    available: true,
    ...overrides,
  };
}

const LABELS = {
  freeKeyword: "免费",
  visionKeyword: "识图",
  toolsKeyword: "工具",
  thinkingKeyword: "思考",
} as const;

describe("model-display helpers", () => {
  it("resolves displayName, short id, and subtitle", () => {
    const grouped = makeEntry({
      id: "group/team-coder-low",
      displayName: "编码·简单",
    });
    expect(getShortModelId(grouped.id)).toBe("team-coder-low");
    expect(getModelDisplayName(grouped)).toBe("编码·简单");
    expect(getModelSubtitle(grouped)).toBe("team-coder-low");

    const fallback = makeEntry({
      id: "group/team-coder-low",
      name: "group/team-coder-low",
    });
    expect(getModelDisplayName(fallback)).toBe("team-coder-low");
    expect(getModelSubtitle(fallback)).toBeUndefined();
  });

  it("derives the supplier label like magpie's 显示名 · 上游 and never treats routing buckets as vendors", () => {
    expect(isRoutingBucketLabel("路由组")).toBe(true);
    expect(isRoutingBucketLabel("routing")).toBe(true);
    expect(isRoutingBucketLabel("Sub2API")).toBe(false);

    expect(humanizeVendorLabel("mistral-vibe")).toBe("Mistral Vibe");
    expect(humanizeVendorLabel("xai")).toBe("xAI");
    expect(humanizeVendorLabel("Sub2API")).toBe("Sub2API");

    const direct = makeEntry({
      id: "sub2api/claude-opus-5.5",
      displayName: "Claude Opus 5.5",
      group: "Sub2API",
      owner: "sub2api",
    });
    expect(getModelVendorLabel(direct)).toBe("Sub2API");
    expect(getModelIdentity(direct)).toEqual({
      name: "Claude Opus 5.5",
      vendor: "Sub2API",
      owner: "sub2api",
      shortId: "claude-opus-5.5",
    });

    const routing = makeEntry({
      id: "group/team-coder-low",
      displayName: "编码·简单",
      group: "路由组",
      owner: "routing",
      providerLabel: "Magpie Gateway",
    });
    // A routing group is a bucket, not a channel: never fall back to the gateway.
    expect(getModelVendorLabel(routing)).toBeUndefined();
    expect(getModelIdentity(routing)).toEqual({
      name: "编码·简单",
      owner: "routing",
      shortId: "team-coder-low",
    });

    const routingWithAuthor = makeEntry({
      id: "group/gemini-4-neon",
      group: "路由组",
      owner: "antigravity-ultra",
      providerLabel: "Magpie Gateway",
    });
    // Routing groups must not surface the model author or gateway as a channel.
    expect(getModelVendorLabel(routingWithAuthor)).toBeUndefined();

    const owned = makeEntry({
      id: "xai/grok-5",
      owner: "xai",
      providerLabel: "Magpie Gateway",
    });
    expect(getModelVendorLabel(owned)).toBe("xAI");
    expect(getModelVendorLabel(owned, { includeProviderFallback: false })).toBe("xAI");

    const providerOnly = makeEntry({
      id: "gpt-5",
      provider: "openai",
      providerLabel: "OpenAI",
    });
    expect(getModelVendorLabel(providerOnly)).toBe("OpenAI");
    expect(getModelVendorLabel(providerOnly, { includeProviderFallback: false })).toBeUndefined();

    // A row sitting under a group header must not repeat the same supplier inline.
    expect(getModelVendorLabel(direct, { sectionLabel: "Sub2API" })).toBeUndefined();
    expect(getModelVendorLabel(direct, { sectionLabel: " sub2api " })).toBeUndefined();
    expect(getModelVendorLabel(direct, { sectionLabel: "Antigravity（官方 CLI）" })).toBe(
      "Sub2API",
    );
  });

  it("resolves raw model refs to name + vendor for served, fallback, and agent surfaces", () => {
    expect(resolveModelRefIdentity("cursor/composer-2.5")).toEqual({
      name: "Composer 2.5",
      vendor: "Cursor",
      owner: "cursor",
      shortId: "composer-2.5",
    });
    expect(resolveModelRefIdentity("magpie/sub2api/claude-opus-5.5")?.vendor).toBe("Sub2API");
    expect(
      resolveModelRefIdentity("magpie/antigravity-ultra/gemini-4-neon")?.vendor,
    ).toBe("Antigravity Ultra");
    expect(
      resolveModelRefIdentity("magpie/group/team-coder-low", [], [
        { id: "magpie", label: "Magpie Gateway" },
      ]),
    ).toEqual({
      name: "team-coder-low",
      shortId: "team-coder-low",
    });
    expect(
      resolveModelRefIdentity(
        "magpie/sub2api/claude-opus-5.5",
        [makeEntry({ id: "sub2api/claude-opus-5.5", displayName: "Claude Opus 5.5" })],
      )?.name,
    ).toBe("Claude Opus 5.5");
  });

  it("derives upstreamOf generically from model.group/family -> providerLabel without provider hardcoding", () => {
    expect(
      upstreamOf(
        makeEntry({
          id: "group/team-coder-low",
          group: "路由组",
          owner: "routing",
        }),
      ),
    ).toBe("路由组");

    expect(
      upstreamOf(
        makeEntry({
          id: "sub2api/claude-sonnet-5",
          group: "Sub2API",
          owner: "sub2api",
        }),
      ),
    ).toBe("Sub2API");

    expect(
      upstreamOf(
        makeEntry({
          id: "cursor/swe-2-1",
          family: "Cursor",
        }),
      ),
    ).toBe("Cursor");

    expect(
      upstreamOf(
        makeEntry({
          id: "openai/gpt-5",
          provider: "openai",
          providerLabel: "OpenAI",
        }),
      ),
    ).toBe("OpenAI");
  });

  it("formats context window without trailing .0M", () => {
    expect(formatContext(1_000_000)).toBe("100万");
    expect(formatContext(262_144)).toBe("26.2万");
    expect(formatContext(200_000)).toBe("20万");
  });

  it("computes upstream initials and deterministic token colors", () => {
    expect(upstreamInitials("路由组")).toBe("路");
    expect(upstreamInitials("Sub2API")).toBe("S");
    expect(upstreamInitials("Open Design")).toBe("OD");
    expect(upstreamInitials("Mistral Vibe")).toBe("MV");

    const token = upstreamColorToken("sub2api");
    expect(token).toMatch(/^var\(--c[1-6]\)$/);
    expect(upstreamColorToken("Sub2API")).toBe(token);
  });

  it("detects free models and formats per-million-token prices", () => {
    const freeByPrice = makeEntry({
      id: "opencode/qwen",
      pricing: { inputPerMTok: 0, outputPerMTok: 0 },
    });
    expect(isModelFree(freeByPrice)).toBe(true);
    expect(formatModelPrice(freeByPrice)).toBeNull();

    const freeById = makeEntry({ id: "openrouter/model:free" });
    expect(isModelFree(freeById)).toBe(true);

    const paid = makeEntry({
      id: "ag/gemini-4-neon",
      // PI runtime initializes cost to 0 and priceTier to "free"; real pricing must win.
      cost: { input: 0, output: 0 },
      priceTier: "free",
      pricing: { inputPerMTok: 3, outputPerMTok: 12 },
    });
    expect(isModelFree(paid)).toBe(false);
    expect(formatModelPrice(paid)).toBe("$3/M");

    const unpricedRoutingGroup = makeEntry({
      id: "group/team-coder-low",
      cost: { input: 0, output: 0 },
      priceTier: "free",
    });
    expect(isModelFree(unpricedRoutingGroup)).toBe(false);
    expect(formatModelPrice(unpricedRoutingGroup)).toBeNull();

    const fractional = makeEntry({
      id: "ag/gemini-4-hydrogen",
      pricing: { inputPerMTok: 1.5, outputPerMTok: 6 },
    });
    expect(formatModelPrice(fractional)).toBe("$1.5/M");
  });

  it("resolves, clamps, cycles, and localizes strictly per-model reasoning effort levels without hardcoded fallbacks", () => {
    expect(formatReasoningLevel("medium")).toBe("Medium");
    expect(formatReasoningLevel("xhigh")).toBe("Extra high");
    expect(resolveDefaultReasoningLevel(["low", "medium", "high"])).toBe("medium");
    expect(resolveDefaultReasoningLevel(["low", "medium", "high"], "high")).toBe("high");
    expect(resolveDefaultReasoningLevel(["low", "high"], "invalid")).toBe("low");
    // Nearest-stop clamping across models with different opened subsets
    expect(resolveDefaultReasoningLevel(["low", "medium"], "xhigh")).toBe("medium");
    expect(resolveDefaultReasoningLevel(["low", "high", "max"], "none")).toBe("low");
    expect(resolveDefaultReasoningLevel(["none", "low", "medium"], "off")).toBe("none");
    expect(resolveDefaultReasoningLevel([])).toBeUndefined();

    // Models without explicit reasoningLevels MUST NOT get fabricated hardcoded stops, even when supportsThinking=true
    expect(getEffectiveReasoningLevels({ supportsThinking: true })).toEqual([]);
    expect(getEffectiveReasoningLevels({ supportsThinking: false })).toEqual([]);
    expect(hasAdjustableReasoning({ supportsThinking: true })).toBe(false);
    // Single fixed-level models (e.g. ["high"]) are not user-adjustable
    expect(
      hasAdjustableReasoning({
        supportsThinking: true,
        reasoningLevels: ["high"],
      }),
    ).toBe(false);
    // Multi-level models preserve exact opened stops in canonical order (none -> max)
    expect(
      getEffectiveReasoningLevels({
        supportsThinking: true,
        reasoningLevels: ["medium", "none", "low"],
      }),
    ).toEqual(["none", "low", "medium"]);
    expect(
      getEffectiveReasoningLevels({
        supportsThinking: true,
        reasoningLevels: ["high", "low", "xhigh", "medium", "max"],
      }),
    ).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(
      hasAdjustableReasoning({
        supportsThinking: true,
        reasoningLevels: ["low", "medium"],
      }),
    ).toBe(true);

    expect(cycleReasoningLevel(["low", "medium", "high"], "medium", 1)).toBe("high");
    expect(cycleReasoningLevel(["low", "medium", "high"], "high", 1)).toBe("low");
    expect(cycleReasoningLevel(["low", "medium", "high"], "low", -1)).toBe("high");

    const prevLang = i18n.language;
    try {
      applyLanguage("zh-CN");
      expect(getLocalizedReasoningLabel("none", i18n.t, true)).toBe("无");
      expect(getLocalizedReasoningLabel("none", i18n.t, false)).toBe("不思考");
      expect(getLocalizedReasoningLabel("low", i18n.t, false)).toBe("轻度");
      expect(getLocalizedReasoningLabel("medium", i18n.t, true)).toBe("标准");
      expect(getLocalizedReasoningLabel("high", i18n.t, false)).toBe("深度");
      expect(getLocalizedReasoningLabel("xhigh", i18n.t, false)).toBe("超高");
      expect(getLocalizedReasoningDescription("high", i18n.t)).toContain("深度推理");

      applyLanguage("en");
      expect(getLocalizedReasoningLabel("none", i18n.t, true)).toBe("None");
      expect(getLocalizedReasoningLabel("medium", i18n.t, true)).toBe("Medium");
      expect(getLocalizedReasoningLabel("xhigh", i18n.t, true)).toBe("XHigh");
      expect(getLocalizedReasoningDescription("high", i18n.t)).toContain("Deep reasoning");
    } finally {
      applyLanguage(prevLang === "zh-CN" ? "zh-CN" : "en");
    }
  });

  it("computes GPT capsule EffortSlider fractions, magnetic detents, and SSR markup", () => {
    // 5 stops (0, 0.25, 0.5, 0.75, 1), track width 228 => travel = 200, left inset = 14
    expect(stopIndexToFraction(0, 5)).toBe(0);
    expect(stopIndexToFraction(2, 5)).toBe(0.5);
    expect(stopIndexToFraction(4, 5)).toBe(1);

    // Exact leftmost and rightmost clamp
    expect(resolveSliderFraction(0, 10, 228, 5)).toBe(0);
    expect(resolveSliderFraction(24, 10, 228, 5)).toBe(0);
    expect(resolveSliderFraction(224, 10, 228, 5)).toBe(1);
    expect(resolveSliderFraction(300, 10, 228, 5)).toBe(1);

    // Midpoint maps to stop index 2 ("medium" in 5-stop scale)
    const midFrac = resolveSliderFraction(124, 10, 228, 5);
    expect(midFrac).toBe(0.5);
    expect(resolveNearestStopIndex(midFrac, 5)).toBe(2);

    // Magnetic pull near stop 1 (0.25 => x = 10 + 14 + 50 = 74): x = 78 (raw 0.27) pulls closer to 0.25
    const pulled = resolveSliderFraction(78, 10, 228, 5, 0.04);
    expect(pulled).toBeGreaterThan(0.25);
    expect(pulled).toBeLessThan(0.27);
    expect(resolveNearestStopIndex(pulled, 5)).toBe(1);

    const sliderHtml = renderToStaticMarkup(
      React.createElement(EffortSlider, {
        levels: ["minimal", "low", "medium", "high", "xhigh"],
        activeIndex: 1,
        ariaLabel: "推理强度",
        valueText: "轻度",
        onCommitIndex: () => {},
      }),
    );
    expect(sliderHtml).toContain('role="slider"');
    expect(sliderHtml).toContain('aria-valuenow="1"');
    expect(sliderHtml).toContain('aria-valuetext="轻度"');
  });
});

describe("brand icon resolution (@lobehub/icons-static-svg)", () => {
  it("resolves magpie upstream brands in rail mode", () => {
    expect(
      resolveModelAvatarKind({ upstream: "Sub2API", preferUpstreamIcon: true }),
    ).toEqual({ kind: "brand", brand: "sub2api" });
    expect(
      resolveModelAvatarKind({
        upstream: "Antigravity (官方 CLI)",
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "brand", brand: "antigravity" });
    expect(
      resolveModelAvatarKind({ upstream: "Cursor", preferUpstreamIcon: true }),
    ).toEqual({ kind: "brand", brand: "cursor" });
    expect(
      resolveModelAvatarKind({ upstream: "Devin", preferUpstreamIcon: true }),
    ).toEqual({ kind: "brand", brand: "devin" });
    expect(
      resolveModelAvatarKind({
        upstream: "Mistral Vibe",
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "brand", brand: "mistral" });
    expect(
      resolveModelAvatarKind({
        upstream: "OpenCode Zen",
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "brand", brand: "opencode" });
    expect(
      resolveModelAvatarKind({ upstream: "路由组", preferUpstreamIcon: true }),
    ).toEqual({ kind: "routing" });
    expect(
      resolveModelAvatarKind({
        upstream: "Open Design",
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "mono" });
  });

  it("resolves model vendor brands for rows and falls back generically to owner/provider/mono", () => {
    expect(
      resolveModelAvatarKind({
        modelId: "group/gemini-4-neon",
        displayName: "Gemini 4 Neon",
        upstream: "路由组",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "gemini" });
    expect(
      resolveModelAvatarKind({
        modelId: "sub2api/claude-opus-5.5",
        displayName: "Claude Opus 5.5",
        upstream: "Sub2API",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "claude" });
    expect(
      resolveModelAvatarKind({
        modelId: "group/team-coder-low",
        displayName: "编码·简单",
        upstream: "路由组",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "magpie" });
    expect(
      resolveModelAvatarKind({
        modelId: "cursor/swe-2-1",
        displayName: "SWE-2.1",
        upstream: "Cursor",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "cursor" });
    expect(
      resolveModelAvatarKind({
        modelId: "llama3.3:70b",
        displayName: "Llama 3.3 70B",
        upstream: "Ollama",
        providerId: "ollama",
      }),
    ).toEqual({ kind: "brand", brand: "meta" });
    expect(
      resolveModelAvatarKind({
        providerId: "openrouter",
        providerLabel: "OpenRouter",
        providerOnly: true,
      }),
    ).toEqual({ kind: "brand", brand: "openrouter" });
    expect(
      resolveModelAvatarKind({
        providerId: "ollama",
        providerLabel: "Ollama",
        providerOnly: true,
      }),
    ).toEqual({ kind: "brand", brand: "ollama" });
    expect(
      resolveModelAvatarKind({
        modelId: "mistral-vibe/zai-glm-5-3-flash-vibe-free",
        displayName: "GLM 5.3 Flash (Mistral Hosted)",
        upstream: "Mistral Vibe (Auto)",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "zai" });
    expect(
      resolveModelAvatarKind({
        modelId: "openrouter/google/gemma-4-31b-it:free",
        displayName: "Gemma 4 31B (free)",
        upstream: "OpenRouter",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "gemma" });
    expect(
      resolveModelAvatarKind({
        modelId: "openrouter/google/lyria-3-pro-preview",
        displayName: "Lyria 3 Pro Preview",
        upstream: "OpenRouter",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "google" });
    expect(
      resolveModelAvatarKind({
        modelId: "openrouter/nvidia/nemotron-3.5-super-vl:free",
        displayName: "Nemotron 3.5 Super VL (free)",
        upstream: "OpenRouter",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "nvidia" });
    expect(
      resolveModelAvatarKind({
        modelId: "opencode-zen-free/mimo-v2.6-flash-free",
        displayName: "MiMo-V2.6-Flash Free",
        upstream: "OpenCode Zen Free",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "xiaomimimo" });
    expect(
      resolveModelAvatarKind({
        modelId: "openrouter/baidu/ernie-5.5-flash-preview:free",
        displayName: "ERNIE-5.5-Flash-Preview (free)",
        upstream: "OpenRouter",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "baidu" });
    expect(
      resolveModelAvatarKind({
        modelId: "openrouter/liquid/lfm-3-1.7b:free",
        displayName: "LFM3-1.7B (free)",
        upstream: "OpenRouter",
        providerId: "magpie",
      }),
    ).toEqual({ kind: "brand", brand: "liquid" });
  });

  it("drops section owner when items in a section come from mixed upstreams", () => {
    const providerMap = new Map<string, DesktopProviderView>(
      DEMO_PROVIDERS.map((p) => [p.id, p]),
    );
    const mixedEntries: EnrichedModelEntry[] = [
      {
        ref: "magpie/group/team-coder-low",
        id: "group/team-coder-low",
        name: "编码·简单",
        displayName: "编码·简单",
        group: "路由组",
        owner: "mistral-vibe",
        provider: "magpie",
        providerLabel: "Magpie Gateway",
        source: "plugin",
        available: true,
      },
      {
        ref: "magpie/group/team-design",
        id: "group/team-design",
        name: "设计",
        displayName: "设计",
        group: "路由组",
        owner: "devin",
        provider: "magpie",
        providerLabel: "Magpie Gateway",
        source: "plugin",
        available: true,
      },
      {
        ref: "magpie/devin/swe-2-1",
        id: "devin/swe-2-1",
        name: "SWE-2.1",
        displayName: "SWE-2.1",
        group: "Devin",
        owner: "devin",
        provider: "magpie",
        providerLabel: "Magpie Gateway",
        source: "plugin",
        available: true,
      },
    ];
    const sections = buildPickSections(
      buildPickItems(mixedEntries, providerMap, LABELS),
    );
    const routingSec = sections.find((s) => s.label === "路由组");
    const devinSec = sections.find((s) => s.label === "Devin");
    expect(routingSec?.owner).toBeUndefined();
    expect(
      resolveModelAvatarKind({
        upstream: routingSec?.label,
        owner: routingSec?.owner,
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "routing" });
    expect(devinSec?.owner).toBe("devin");
    expect(
      resolveModelAvatarKind({
        upstream: devinSec?.label,
        owner: devinSec?.owner,
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "brand", brand: "devin" });
  });
});

describe("two-tier provider rail and single-provider hoisting", () => {
  const providerMap = new Map<string, DesktopProviderView>(
    DEMO_PROVIDERS.map((p) => [p.id, p]),
  );

  it("hoists upstreams to depth 0 when only a single provider is present", () => {
    const magpieOnly = DEMO_MODEL_ENTRIES.filter((m) => m.provider === "magpie");
    const items = buildPickItems(magpieOnly, providerMap, LABELS);
    const sections = buildPickSections(items);
    const rails = buildModelRailDescriptors(items, sections, {
      all: "全部",
      free: "免费",
    });

    expect(rails.every((r) => r.depth === 0)).toBe(true);
    expect(rails.some((r) => r.kind === "provider")).toBe(false);
    const upstreamLabels = rails
      .filter((r) => r.kind === "upstream")
      .map((r) => r.label);
    expect(upstreamLabels[0]).toBe("路由组");
    expect(upstreamLabels).toContain("Sub2API");
    expect(upstreamLabels).toContain("Antigravity (官方 CLI)");
    expect(upstreamLabels).toContain("Cursor");
  });

  it("renders Tier-1 providers (Magpie, OpenRouter, Ollama) and Tier-2 magpie upstreams in multi-provider mode", () => {
    const items = buildPickItems(DEMO_MODEL_ENTRIES, providerMap, LABELS);
    const sections = buildPickSections(items);
    const rails = buildModelRailDescriptors(items, sections, {
      all: "全部",
      free: "免费",
    });

    const tier1Providers = rails
      .filter((r) => r.kind === "provider" && r.depth === 0)
      .map((r) => r.label);
    expect(tier1Providers).toEqual(["Magpie Gateway", "OpenRouter", "Ollama"]);

    const magpieChildren = rails.filter(
      (r) => r.depth === 1 && r.parentKey === "prov:magpie",
    );
    expect(magpieChildren.map((r) => r.label)).toEqual([
      "路由组",
      "Sub2API",
      "Antigravity (官方 CLI)",
      "Cursor",
    ]);

    // OpenRouter and Ollama have no redundant Tier-2 children.
    expect(rails.filter((r) => r.parentKey === "prov:openrouter")).toHaveLength(0);
    expect(rails.filter((r) => r.parentKey === "prov:ollama")).toHaveLength(0);
  });
});

describe("RailPicker layout, filtering, keyboard navigation, and first-screen render", () => {
  const providers = new Map<string, DesktopProviderView>(
    DEMO_PROVIDERS.map((p) => [p.id, p]),
  );

  it("preserves provider catalogue section order and assigns stable color per section regardless of owner", () => {
    const catalogue: EnrichedModelEntry[] = [
      makeEntry({
        id: "group/team-coder-low",
        displayName: "编码·简单",
        group: "路由组",
        owner: "sub2api",
      }),
      makeEntry({
        id: "group/team-coder-high",
        displayName: "编码·复杂",
        group: "路由组",
        owner: "cursor",
      }),
      makeEntry({
        id: "ag/gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        group: "Antigravity (官方 CLI)",
        owner: "antigravity",
      }),
    ];
    const items = buildPickItems(catalogue, providers, LABELS);
    const sections = buildPickSections(items);

    expect(sections.map((s) => s.label)).toEqual([
      "路由组",
      "Antigravity (官方 CLI)",
    ]);
    expect(items[0]?.sectionColor).toBe(items[1]?.sectionColor);
    expect(items[0]?.sectionColor).toBe(sections[0]?.color);
  });

  it("shows the real channel in picker subtitles and leaves unknown routing channels blank", () => {
    const items = buildPickItems(DEMO_MODEL_ENTRIES, providers, LABELS);
    const routing = items.find((item) => item.section === "路由组");
    expect(routing?.vendor).toBeUndefined();
    expect(routing?.sub).toBe("team-coder-low");

    const sub2api = items.find((item) => item.section === "Sub2API");
    expect(sub2api?.vendor).toBe("Sub2API");
    expect(sub2api?.sub).toBe("Sub2API · claude-opus-5.5");

    const cursor = items.find((item) => item.section === "Cursor");
    expect(cursor?.vendor).toBe("Cursor");
    expect(cursor?.sub).toBe("Cursor · swe-2-1");
  });

  it("filters by search, rail, and puts starred models at top in 'all' and 'star' rails", () => {
    const items = buildPickItems(DEMO_MODEL_ENTRIES, providers, LABELS);
    const sections = buildPickSections(items);
    const stars = ["magpie/ag/gemini-4-carbon"];

    const allGroups = filterPickerGroups({
      items,
      sections,
      query: "",
      railKey: "all",
      railDef: undefined,
      stars,
      enableStars: true,
      favoritesLabel: "收藏",
    });
    expect(allGroups[0]?.key).toBe("star");
    expect(allGroups[0]?.items.map((m) => m.value)).toEqual(stars);

    const searchGroups = filterPickerGroups({
      items,
      sections,
      query: "gemini",
      railKey: "all",
      railDef: undefined,
      stars: [],
      enableStars: true,
      favoritesLabel: "收藏",
    });
    expect(searchGroups.map((g) => g.label)).toEqual([
      "路由组",
      "Antigravity (官方 CLI)",
    ]);

    const flat = flattenPickerValues(searchGroups, true);
    expect(flat).toEqual([
      "",
      "magpie/group/gemini-4-neon",
      "magpie/ag/gemini-4-carbon",
    ]);
  });

  it("wraps keyboard cursor cleanly with stepPickerCursor", () => {
    expect(stepPickerCursor(-1, 1, 3)).toBe(0);
    expect(stepPickerCursor(-1, -1, 3)).toBe(2);
    expect(stepPickerCursor(0, 1, 3)).toBe(1);
    expect(stepPickerCursor(2, 1, 3)).toBe(0);
    expect(stepPickerCursor(0, -1, 3)).toBe(2);
    expect(stepPickerCursor(0, 1, 0)).toBe(-1);
  });

  it("renders non-empty title text on Auto row, group header, and first 3 model rows in zh-CN", () => {
    const prevLang = i18n.language;
    applyLanguage("zh-CN");
    try {
      const items = buildPickItems(DEMO_MODEL_ENTRIES, providers, LABELS).map(
        (item) => ({
          ...item,
          avatar: React.createElement(ModelAvatar, {
            modelId: item.entry.id,
            modelName: item.entry.name,
            displayName: item.entry.displayName,
            owner: item.owner,
            providerId: item.providerId,
            providerLabel: item.providerLabel,
            providerApi: item.providerApi,
            providerBaseUrl: item.providerBaseUrl,
            upstream: item.section,
            colorKey: item.section,
            size: 24,
            boxedBrand: true,
          }),
        }),
      );
      const sections = buildPickSections(items);
      const descriptors = buildModelRailDescriptors(items, sections, {
        all: "全部",
        free: "免费",
      });
      const rails: PickRail[] = descriptors.map((d): PickRail => ({
        key: d.key,
        label: d.label,
        depth: d.depth,
        icon: React.createElement("span"),
        ...(d.kind === "free" ? { filter: (m: PickItem) => m.free } : {}),
        ...(d.kind === "provider"
          ? { filter: (m: PickItem) => m.providerId === d.providerId }
          : {}),
        ...(d.sectionKey ? { sections: [d.sectionKey] } : {}),
      }));

      const html = renderToStaticMarkup(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(RailPickerPanel, {
            open: true,
            value: "",
            onPick: () => {},
            items,
            sections,
            rails,
            placeholder: "筛选模型名称、ID 或上游…",
            emptyOption: {
              title: "自动",
              sub: "跟随默认模型",
            },
          }),
        ),
      );

      // Extract all rendered row titles via data-pick-title attribute.
      const titles = [...html.matchAll(/data-pick-title="true"[^>]*>([^<]+)</g)].map(
        (m) => m[1]!.trim(),
      );
      // Row 0 = Auto, Rows 1..3 = first 3 model rows.
      expect(titles.length).toBeGreaterThanOrEqual(4);
      expect(titles[0]).toBe("自动");
      expect(titles[1]).toBe("编码·简单");
      expect(titles[2]).toBe("编码·常规");
      expect(titles[3]).toBe("Gemini 4 Neon");
      for (const title of titles.slice(0, 4)) {
        expect(title.length).toBeGreaterThan(0);
      }

      // Group header renders localized "路由组" and badges render Chinese "识图" / "思考".
      expect(html).toContain('data-pick-group-header="magpie::路由组"');
      expect(html).toContain(">路由组<");
      expect(html).toContain(">识图<");
      expect(html).toContain(">思考<");
    } finally {
      applyLanguage(prevLang === "zh-CN" ? "zh-CN" : "en");
    }
  });

  it("renders non-empty section headers when searching 'gemini' and falls back safely when PickSection.label is blank", () => {
    const prevLang = i18n.language;
    try {
      for (const lng of ["zh-CN", "en"] as const) {
        applyLanguage(lng);
        const items = buildPickItems(DEMO_MODEL_ENTRIES, providers, LABELS);
        const sections = buildPickSections(items);
        const descriptors = buildModelRailDescriptors(items, sections, {
          all: lng === "zh-CN" ? "全部" : "All",
          free: lng === "zh-CN" ? "免费" : "Free",
        });
        const rails: PickRail[] = descriptors.map((d): PickRail => ({
          key: d.key,
          label: d.label,
          depth: d.depth,
          icon: React.createElement("span"),
          ...(d.kind === "free" ? { filter: (m: PickItem) => m.free } : {}),
          ...(d.kind === "provider"
            ? { filter: (m: PickItem) => m.providerId === d.providerId }
            : {}),
          ...(d.sectionKey ? { sections: [d.sectionKey] } : {}),
        }));

        const html = renderToStaticMarkup(
          React.createElement(
            TooltipProvider,
            null,
            React.createElement(RailPickerPanel, {
              open: true,
              value: "",
              onPick: () => {},
              items,
              sections,
              rails,
              initialQuery: "gemini",
              placeholder: "Search…",
              emptyOption: {
                title: lng === "zh-CN" ? "自动" : "Auto",
                sub: lng === "zh-CN" ? "跟随默认模型" : "Follow default model",
              },
            }),
          ),
        );

        const headers = [
          ...html.matchAll(/data-pick-group-header="[^"]+"[^>]*>(?:[\s\S]*?)<span class="min-w-0 truncate">([^<]+)<\/span>/g),
        ].map((m) => m[1]!.trim());

        expect(headers).toEqual([
          "路由组",
          "Antigravity (官方 CLI)",
        ]);
        for (const header of headers) {
          expect(header.length).toBeGreaterThan(0);
        }
      }

      // Defensive fallback: empty PickSection.label falls back to item.section / providerLabel.
      const fallbackItems = buildPickItems(
        [
          makeEntry({
            id: "group/gemini-4-neon",
            displayName: "Gemini 4 Neon",
            group: "路由组",
          }),
        ],
        providers,
        LABELS,
      );
      const blankSections = buildPickSections(fallbackItems).map((s) => ({
        ...s,
        label: "",
      }));
      const filtered = filterPickerGroups({
        items: fallbackItems,
        sections: blankSections,
        query: "gemini",
        railKey: "all",
        railDef: undefined,
        stars: [],
        enableStars: true,
        favoritesLabel: "收藏",
      });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.label).toBe("路由组");
    } finally {
      applyLanguage(prevLang === "zh-CN" ? "zh-CN" : "en");
    }
  });

  it("enforces zero layout shift on PickerRow hover/focus (fixed row height, no display toggling)", () => {
    const items = buildPickItems(DEMO_MODEL_ENTRIES, providers, LABELS);
    const sections = buildPickSections(items);
    const descriptors = buildModelRailDescriptors(items, sections, {
      all: "全部",
      free: "免费",
    });
    const rails: PickRail[] = descriptors.map((d): PickRail => ({
      key: d.key,
      label: d.label,
      depth: d.depth,
      icon: React.createElement("span"),
      ...(d.kind === "free" ? { filter: (m: PickItem) => m.free } : {}),
      ...(d.kind === "provider"
        ? { filter: (m: PickItem) => m.providerId === d.providerId }
        : {}),
      ...(d.sectionKey ? { sections: [d.sectionKey] } : {}),
    }));

    const html = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(RailPickerPanel, {
          open: true,
          value: items[0]?.value ?? "",
          onPick: () => {},
          onReasoningLevelChange: () => {},
          onPickWithReasoning: () => {},
          items,
          sections,
          rails,
          placeholder: "Search…",
          emptyOption: {
            title: "自动",
            sub: "跟随默认模型",
          },
        }),
      ),
    );

    // Zero layout shift invariants:
    // 1. Never toggle display on hover/focus-within inside picker rows.
    expect(html).not.toContain("group-hover/row:hidden");
    expect(html).not.toContain("group-hover/row:inline-flex");
    expect(html).not.toContain("group-focus-within/row:hidden");
    expect(html).not.toContain("group-focus-within/row:inline-flex");

    // 2. Every option row uses a fixed 36px height so effort controls cannot jitter vertical rhythm.
    expect(html).toContain("h-[36px]");

    // 3. Effort capsule overlays via absolute positioning + opacity transition, never wraps text.
    expect(html).toContain('data-pick-effort-capsule="true"');
    expect(html).toContain("w-max");
    expect(html).toContain("whitespace-nowrap");
    expect(html).toContain("group-hover/row:opacity-100");
    expect(html).toContain('data-pick-meta="true"');
    expect(html).toContain("group-hover/row:opacity-0");
  });

  it("preserves official vendor brand colors without recoloring icons to theme tokens", () => {
    const geminiHtml = renderToStaticMarkup(
      React.createElement(ModelAvatar, {
        modelId: "gemini-4-carbon",
        upstream: "Antigravity",
        size: 24,
        boxedBrand: true,
      }),
    );
    const claudeHtml = renderToStaticMarkup(
      React.createElement(ModelAvatar, {
        modelId: "claude-opus-5-5",
        upstream: "Anthropic",
        size: 24,
        boxedBrand: true,
      }),
    );

    // Official Gemini blue + Claude terracotta hex from @lobehub/icons-static-svg/*-color.svg
    expect(geminiHtml).toContain("#3186FF");
    expect(claudeHtml).toContain("#D97757");
    // Boxed tile stays neutral surface/border rather than theme-recolored tint
    expect(geminiHtml).not.toContain("var(--brand)");
    expect(claudeHtml).not.toContain("var(--tone-rust)");

    // Neon-yellow openrouter-color.svg (#C8FF00) is excluded in favor of crisp monochrome openrouter.svg
    const openRouterHtml = renderToStaticMarkup(
      React.createElement(ModelAvatar, {
        providerId: "openrouter",
        upstream: "OpenRouter",
        providerOnly: true,
        size: 16,
      }),
    );
    expect(openRouterHtml).not.toContain("#C8FF00");
    expect(openRouterHtml).toContain("currentColor");

    // Official Devin and GitHub Copilot icons are monochrome (no legacy blue/teal Devin or M365 Copilot ribbon)
    expect(BRAND_COLOR_SVGS.devin).toBeUndefined();
    expect(BRAND_MONO_SVGS.devin).toContain("currentColor");
    expect(BRAND_MONO_SVGS.devin).not.toContain("#3969CA");
    expect(BRAND_COLOR_SVGS.copilot).toBeUndefined();
    expect(BRAND_MONO_SVGS.copilot).toContain("currentColor");
    expect(BRAND_MONO_SVGS.copilot).not.toContain("#109df2");
  });
});

describe("i18n system language resolution and picker storage", () => {
  it("resolves system language to zh-CN for zh locales and en otherwise", () => {
    expect(
      resolveLanguage("system", {
        language: "zh-CN",
        languages: ["zh-CN", "en-US"],
      }),
    ).toBe("zh-CN");
    expect(
      resolveLanguage("system", {
        language: "zh-Hans",
        languages: ["zh-Hans"],
      }),
    ).toBe("zh-CN");
    expect(
      resolveLanguage("system", {
        language: "en-US",
        languages: ["en-US"],
      }),
    ).toBe("en");
    expect(resolveLanguage("zh-CN", { language: "en-US" })).toBe("zh-CN");
    expect(resolveLanguage("en", { language: "zh-CN" })).toBe("en");
  });

  it("starts in English unless a language was saved", () => {
    const saved = (value: string | null) => ({ getItem: () => value });
    expect(readSavedLanguagePref(saved(null))).toBe("en");
    expect(readSavedLanguagePref(saved("{not json"))).toBe("en");
    expect(readSavedLanguagePref(saved('{"language":"fr"}'))).toBe("en");
    expect(readSavedLanguagePref(saved('{"language":"zh-CN"}'))).toBe("zh-CN");
    expect(readSavedLanguagePref(saved('{"language":"system"}'))).toBe("system");
  });

  it("reads and writes stars and reasoning levels via localStorage", () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    } as Storage;

    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: mockStorage,
      dispatchEvent: () => true,
    };

    try {
      expect(MODEL_PICKER_STARS_KEY).toBe("mira.modelPicker.stars");
      writeStars(["magpie/group/gemini-4-neon"]);
      expect(readStars()).toEqual(["magpie/group/gemini-4-neon"]);

      expect(MODEL_PICKER_REASONING_KEY).toBe("mira.modelPicker.reasoningLevels");
      writeReasoningLevelMap({ "magpie/group/gemini-4-neon": "high" });
      expect(readReasoningLevelMap()).toEqual({
        "magpie/group/gemini-4-neon": "high",
      });
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("gives models that left the catalogue a readable name", () => {
    const name = (ref: string, entries: readonly EnrichedModelEntry[] = []) =>
      resolveModelRefIdentity(ref, entries)?.name;
    expect(name("sub2api/claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(name("devin/swe-2-1")).toBe("SWE-2.1");
    expect(name("mistral-vibe/deepseek-v4-1-flash-1017")).toBe("DeepSeek V4.1 Flash 1017");
    expect(name("anthropic/claude-sonnet-4-20250514")).toBe("Claude Sonnet 4 20250514");
    expect(name("openai/gpt-oss-120b")).toBe("GPT OSS 120B");
    expect(name("magpie/group/team-coder-2")).toBe("team-coder-2");
    expect(name("local/my-model")).toBe("my-model");
    expect(
      name("sub2api/claude-opus-5-5", [
        makeEntry({ id: "group/claude-opus-5-5", displayName: "My group" }),
        makeEntry({ id: "claude-opus-5.5", displayName: "Opus from catalogue" }),
      ]),
    ).toBe("Opus from catalogue");
  });

  it("groups provider detail model rows by model.group while keeping ungrouped providers flat", () => {
    // 1. Ungrouped provider (e.g. google-ai-ultra) stays completely flat with zero headers
    const flatModels: EnrichedModelEntry[] = [
      makeEntry({
        id: "gemini-4-neon",
        provider: "google-ai-ultra",
        providerLabel: "Google AI Ultra",
        displayName: "Gemini 4 Neon",
      }),
      makeEntry({
        id: "gemini-4-carbon",
        provider: "google-ai-ultra",
        providerLabel: "Google AI Ultra",
        displayName: "Gemini 4 Carbon",
      }),
    ];
    const flatRows = buildProviderModelRows(flatModels, "Google AI Ultra");
    expect(flatRows.every((r) => r.kind === "model")).toBe(true);
    expect(flatRows.map((r) => r.key)).toEqual([
      "model:google-ai-ultra/gemini-4-neon",
      "model:google-ai-ultra/gemini-4-carbon",
    ]);
    expect(flatRows.every((r) => r.kind === "model" && r.sectionLabel === undefined)).toBe(
      true,
    );

    // 2. Grouped provider (e.g. magpie) emits section headers in first-appearance order with counts
    const groupedModels: EnrichedModelEntry[] = [
      makeEntry({
        id: "group/team-coder-high",
        displayName: "编码·复杂",
        group: "路由组",
      }),
      makeEntry({
        id: "group/team-scout",
        displayName: "检索",
        group: "路由组",
      }),
      makeEntry({
        id: "sub2api/claude-opus-5-5",
        displayName: "Claude Opus 5.5",
        group: "Sub2API",
      }),
      makeEntry({
        id: "native-agy/gemini-4-neon",
        displayName: "Gemini 4 Neon",
        group: "Antigravity（官方 CLI）",
      }),
      makeEntry({
        id: "sub2api/claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        group: "Sub2API",
      }),
    ];
    const groupedRows = buildProviderModelRows(groupedModels, "Magpie Gateway");
    expect(
      groupedRows.map((r) =>
        r.kind === "header"
          ? { kind: "header", label: r.label, count: r.count, isFirst: r.isFirst }
          : {
              kind: "model",
              id: r.model.id,
              isFirstInGroup: r.isFirstInGroup,
              sectionLabel: r.sectionLabel,
            },
      ),
    ).toEqual([
      { kind: "header", label: "路由组", count: 2, isFirst: true },
      { kind: "model", id: "group/team-coder-high", isFirstInGroup: true, sectionLabel: "路由组" },
      { kind: "model", id: "group/team-scout", isFirstInGroup: false, sectionLabel: "路由组" },
      { kind: "header", label: "Sub2API", count: 2, isFirst: false },
      { kind: "model", id: "sub2api/claude-opus-5-5", isFirstInGroup: true, sectionLabel: "Sub2API" },
      { kind: "model", id: "sub2api/claude-sonnet-5-5", isFirstInGroup: false, sectionLabel: "Sub2API" },
      { kind: "header", label: "Antigravity（官方 CLI）", count: 1, isFirst: false },
      { kind: "model", id: "native-agy/gemini-4-neon", isFirstInGroup: true, sectionLabel: "Antigravity（官方 CLI）" },
    ]);

    // 3. Mixed models (one missing group) use fallbackGroupLabel
    const mixedRows = buildProviderModelRows(
      [
        makeEntry({ id: "group/team-scout", group: "路由组" }),
        makeEntry({ id: "custom/foo" }),
      ],
      "Magpie Gateway",
    );
    expect(
      mixedRows
        .filter((r) => r.kind === "header")
        .map((r) => (r.kind === "header" ? [r.label, r.count] : [])),
    ).toEqual([
      ["路由组", 1],
      ["Magpie Gateway", 1],
    ]);
    expect(
      mixedRows
        .filter((r) => r.kind === "model")
        .map((r) => (r.kind === "model" ? [r.model.id, r.sectionLabel] : [])),
    ).toEqual([
      ["group/team-scout", "路由组"],
      ["custom/foo", "Magpie Gateway"],
    ]);
  });

  it("prefers matching servedModel for session display and ModelPicker trigger", () => {
    expect(
      resolveSessionDisplayModel({
        model: { provider: "magpie", id: "group/claude-opus-5-5" },
        servedModel: { id: "sub2api/claude-opus-5-5", via: "group/claude-opus-5-5" },
      }),
    ).toBe("sub2api/claude-opus-5-5");

    // Stale servedModel from a previous model selection must not override the new model.
    expect(
      resolveSessionDisplayModel({
        model: { provider: "magpie", id: "group/team-coder-pro" },
        servedModel: { id: "opendesign/deepseek-v4.1-flash-1214", via: "group/team-coder" },
      }),
    ).toBe("group/team-coder-pro");

    const catalog: EnrichedModelEntry[] = [
      makeEntry({
        id: "group/team-coder",
        displayName: "编码·逻辑",
        group: "路由组",
        owner: "opendesign",
      }),
      makeEntry({
        id: "opendesign/deepseek-v4.1-flash-1214",
        displayName: "DeepSeek V4.1 Flash 1214",
        group: "Open Design",
        owner: "opendesign",
      }),
    ];
    const providers = [{ id: "magpie", label: "Magpie Gateway" }];

    const landed = resolveServedModelTriggerDisplay({
      selected: { provider: "magpie", id: "group/team-coder" },
      servedModel: {
        id: "opendesign/deepseek-v4.1-flash-1214",
        via: "group/team-coder",
      },
      modelEntries: catalog,
      providers,
    });
    expect(landed).toMatchObject({
      modelId: "opendesign/deepseek-v4.1-flash-1214",
      providerId: "magpie",
      label: "DeepSeek V4.1 Flash 1214",
      vendor: "Open Design",
      upstream: "Open Design",
    });
    expect(landed?.entry?.id).toBe("opendesign/deepseek-v4.1-flash-1214");

    // Full ref `via` (e.g. from subagent record `agent.model`) matches as well.
    const landedFromSubagent = resolveServedModelTriggerDisplay({
      selected: { provider: "magpie", id: "group/team-coder" },
      servedModel: {
        id: "opendesign/deepseek-v4.1-flash-1214",
        via: "magpie/group/team-coder",
      },
      modelEntries: catalog,
      providers,
    });
    expect(landedFromSubagent?.label).toBe("DeepSeek V4.1 Flash 1214");

    // Dynamic upstream not present in catalog still resolves readable name & vendor.
    const dynamicLanded = resolveServedModelTriggerDisplay({
      selected: { provider: "magpie", id: "group/team-coder" },
      servedModel: {
        id: "antigravity-ultra/gemini-4-neon",
        via: "group/team-coder",
      },
      modelEntries: catalog,
      providers,
    });
    expect(dynamicLanded).toMatchObject({
      entry: null,
      modelId: "antigravity-ultra/gemini-4-neon",
      label: "Gemini 4 Neon",
      vendor: "Antigravity Ultra",
    });

    // Mismatched `via` or identical model id returns null.
    expect(
      resolveServedModelTriggerDisplay({
        selected: { provider: "magpie", id: "group/team-coder-pro" },
        servedModel: {
          id: "opendesign/deepseek-v4.1-flash-1214",
          via: "group/team-coder",
        },
        modelEntries: catalog,
        providers,
      }),
    ).toBeNull();
    expect(
      resolveServedModelTriggerDisplay({
        selected: { provider: "magpie", id: "opendesign/deepseek-v4.1-flash-1214" },
        servedModel: {
          id: "opendesign/deepseek-v4.1-flash-1214",
          via: "opendesign/deepseek-v4.1-flash-1214",
        },
        modelEntries: catalog,
        providers,
      }),
    ).toBeNull();
  });
});

describe("effort-suffixed routing group refs", () => {
  it("resolves magpie/group/team-coder-medium to the team-coder display name", () => {
    const entries = [
      {
        ref: "magpie/group/team-coder",
        id: "group/team-coder",
        provider: "magpie",
        providerLabel: "Magpie",
        name: "编码·逻辑",
        displayName: "编码·逻辑",
        group: "路由组",
        source: "plugin",
        available: true,
      } as EnrichedModelEntry,
    ];
    expect(resolveModelRefIdentity("magpie/group/team-coder-medium", entries)?.name).toBe("编码·逻辑");
    expect(resolveModelRefIdentity("magpie/group/team-coder-ui", entries)?.name).toBe("team-coder-ui");
  });
});
