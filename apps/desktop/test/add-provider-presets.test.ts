import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CLOUD_PRESETS,
  LOCAL_GATEWAY_PRESETS,
  LOCAL_INFERENCE_PRESETS,
  LOCAL_PRESETS,
  PROVIDER_PRESETS,
  classifyValidationError,
  computeInitialDefaultModelId,
  filterModelsForRuntime,
  findAttachedProvider,
  formatContext,
  groupProviderCatalogItems,
  isProviderSignInRequired,
  parseRuntimeIdFromProviderKey,
  providerStatusTone,
  resolveEffectiveProviderId,
  resolvePluginDisplayName,
  resolveProviderEngineLabel,
  resolveProviderKey,
  resolveProviderOriginTag,
  resolveProviderSourceBadge,
  resolveProviderStatusReason,
  sortProvidersByEnabled,
  suggestUniqueProviderId,
} from "../src/components/models/presets.ts";
import type { EnrichedModelEntry } from "../src/components/models/model-display.ts";
import type {
  DesktopProviderView,
  DesktopRuntimeEntry,
  ProviderCatalogItem,
} from "../src/store/session-store.ts";
import { AddProviderSourceStep } from "../src/components/models/AddProviderSourceStep.tsx";
import { ProviderDetail } from "../src/components/models/ProviderDetail.tsx";
import { resolveProviderBrandIcon } from "../src/components/models/ProviderIcon.tsx";
import { ProviderList } from "../src/components/models/ProviderList.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { applyLanguage } from "../src/i18n/index.ts";
describe("AddProvider presets and wizard helpers", () => {
  it("defines cloud presets with required keys, local inference without keys, and local gateway with optional keys", () => {
    expect(CLOUD_PRESETS.length).toBeGreaterThanOrEqual(5);
    for (const preset of CLOUD_PRESETS) {
      expect(preset.keyMode).toBe("required");
    }

    const ollama = LOCAL_INFERENCE_PRESETS.find((p) => p.id === "ollama");
    expect(ollama).toBeDefined();
    expect(ollama?.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(ollama?.keyMode).toBe("none");

    const lmstudio = LOCAL_INFERENCE_PRESETS.find((p) => p.id === "lmstudio");
    expect(lmstudio).toBeDefined();
    expect(lmstudio?.baseUrl).toBe("http://127.0.0.1:1234/v1");
    expect(lmstudio?.keyMode).toBe("none");

    expect(LOCAL_PRESETS.length).toBe(
      LOCAL_INFERENCE_PRESETS.length + LOCAL_GATEWAY_PRESETS.length,
    );
    expect(CLOUD_PRESETS.length + LOCAL_PRESETS.length).toBe(
      PROVIDER_PRESETS.length,
    );
  });

  it("maps every built-in preset and common provider to a brand icon and falls back for unknown ones", () => {
    const expectedByPreset: Record<string, string> = {
      openai: "openai",
      anthropic: "anthropic",
      google: "gemini",
      openrouter: "openrouter",
      deepseek: "deepseek",
      groq: "groq",
      ollama: "ollama",
      lmstudio: "lmstudio",
    };

    for (const preset of PROVIDER_PRESETS) {
      expect(
        resolveProviderBrandIcon({
          id: preset.id,
          label: preset.label,
          api: preset.api,
          baseUrl: preset.baseUrl,
        }),
      ).toBe(expectedByPreset[preset.id]);
    }

    expect(resolveProviderBrandIcon({ id: "magpie" })).toBe("magpie");

    expect(resolveProviderBrandIcon({ baseUrl: "https://api.mistral.ai/v1" })).toBe("mistral");
    expect(resolveProviderBrandIcon({ baseUrl: "https://api.x.ai/v1" })).toBe("xai");
    expect(resolveProviderBrandIcon({ id: "moonshot" })).toBe("moonshot");
    expect(resolveProviderBrandIcon({ id: "qwen" })).toBe("qwen");
    expect(resolveProviderBrandIcon({ id: "zhipu" })).toBe("zhipu");
    expect(
      resolveProviderBrandIcon({
        id: "my-private-llm",
        label: "My Private LLM",
        api: "openai-completions",
        baseUrl: "https://llm.internal.example/v1",
      }),
    ).toBeNull();
  });

  it("sorts disabled providers to the bottom while preserving relative order", () => {
    const input = [
      { id: "a", enabled: false },
      { id: "b", enabled: true },
      { id: "c", enabled: false },
      { id: "d", enabled: true },
    ];
    expect(sortProvidersByEnabled(input).map((p) => p.id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
  });

  it("resolves effective provider id from explicit id or baseUrl hostname", () => {
    expect(resolveEffectiveProviderId("my-openai", "https://api.openai.com/v1")).toBe(
      "my-openai",
    );
    expect(resolveEffectiveProviderId("  ", "https://api.openai.com/v1")).toBe(
      "api-openai-com",
    );
    expect(resolveEffectiveProviderId("", "not-a-url")).toBe("");
  });

  it("suggests unique numeric suffix when provider id conflicts", () => {
    const existing = new Set(["openai", "openai-2", "ollama"]);
    expect(suggestUniqueProviderId("openai", existing)).toBe("openai-3");
    expect(suggestUniqueProviderId("openai-2", existing)).toBe("openai-3");
    expect(suggestUniqueProviderId("ollama", existing)).toBe("ollama-2");
    expect(suggestUniqueProviderId("deepseek", existing)).toBe("deepseek");
  });

  it("classifies validation errors into auth, timeout, endpoint, network, and unsupported", () => {
    expect(
      classifyValidationError({ status: "auth_error", error: "HTTP 401 Unauthorized" })
        .category,
    ).toBe("auth");
    expect(
      classifyValidationError({
        status: "offline",
        error: "The operation was aborted due to timeout",
      }).category,
    ).toBe("timeout");
    expect(
      classifyValidationError({
        status: "offline",
        error: "HTTP 404 Not Found from http://127.0.0.1:11434/models",
      }).category,
    ).toBe("endpoint");
    expect(
      classifyValidationError({
        status: "offline",
        error: "fetch failed: ECONNREFUSED",
      }).category,
    ).toBe("network");
    expect(
      classifyValidationError({
        status: "unsupported",
        error: "Runtime does not support external providers",
      }).category,
    ).toBe("unsupported");
  });

  it("pre-selects default tier only when exactly 1 model is available", () => {
    expect(computeInitialDefaultModelId([])).toBeNull();
    expect(computeInitialDefaultModelId([{ id: "llama3.2" }])).toBe("llama3.2");
    expect(
      computeInitialDefaultModelId([{ id: "gpt-4o" }, { id: "o3-mini" }]),
    ).toBeNull();
  });

  it("sorts providers into 3 buckets: enabled usable -> enabled pending sign-in/error -> disabled", () => {
    const providers = [
      { id: "disabled-1", enabled: false, status: "ok" as const },
      {
        id: "unsigned-sub",
        enabled: true,
        status: "ok" as const,
        accountSignIn: true,
        runtimeAuth: false,
      },
      { id: "unsupported-1", enabled: true, status: "unsupported" as const },
      { id: "usable-1", enabled: true, status: "ok" as const },
      {
        id: "signed-sub",
        enabled: true,
        status: "ok" as const,
        accountSignIn: true,
        runtimeAuth: true,
      },
    ];
    expect(sortProvidersByEnabled(providers).map((p) => p.id)).toEqual([
      "usable-1",
      "signed-sub",
      "unsigned-sub",
      "unsupported-1",
      "disabled-1",
    ]);
    expect(isProviderSignInRequired(providers[1]!)).toBe(true);
    expect(isProviderSignInRequired(providers[4]!)).toBe(false);
    expect(providerStatusTone("ok", true).tone).toBe("idle");
    expect(providerStatusTone("ok", false).tone).toBe("ok");
  });

  it("formats context window tokens according to active UI locale", () => {
    expect(formatContext(128_000, "zh-CN")).toBe("12.8万");
    expect(formatContext(128_000, "en")).toBe("128K");
    expect(formatContext(1_048_576, "en-US")).toBe("1.05M");
    expect(formatContext(undefined, "en")).toBeNull();
  });

  it("resolves friendly source badges, plugin display names, and localized status reasons", () => {
    const stubT = ((key: string, opts?: Record<string, unknown>) =>
      opts?.runtime
        ? `${key}:${String(opts.runtime)}`
        : key) as unknown as Parameters<typeof resolveProviderSourceBadge>[1];

    expect(
      resolveProviderSourceBadge(
        {
          source: "runtime",
          sourceLabel: "runtime",
          ownerPluginId: "models-pi",
          accountSignIn: true,
        },
        stubT,
      ),
    ).toBe("models.source.account");
    expect(
      resolveProviderSourceBadge(
        {
          source: "runtime",
          sourceLabel: "runtime",
          ownerPluginId: "models-pi",
          accountSignIn: false,
        },
        stubT,
      ),
    ).toBe("models.source.runtime");
    expect(
      resolveProviderSourceBadge(
        {
          source: "manual",
          sourceLabel: "manual",
          ownerPluginId: "models-custom",
          accountSignIn: false,
        },
        stubT,
      ),
    ).toBe("models.source.manual");
    expect(
      resolveProviderSourceBadge(
        {
          source: "plugin",
          sourceLabel: "models-magpie",
          ownerPluginId: "models-magpie",
          accountSignIn: false,
        },
        stubT,
        [{ id: "models-magpie", name: "Magpie" }],
      ),
    ).toBe("Magpie");
    expect(
      resolvePluginDisplayName({
        sourceLabel: "models-acme-gateway",
        ownerPluginId: "models-acme-gateway",
      }),
    ).toBe("Acme Gateway");
    const catalogT = ((key: string, opts?: Record<string, unknown>) =>
      key === "settings.plugins.catalog.models-magpie.name"
        ? "Magpie Model Gateway"
        : String(opts?.defaultValue ?? key)) as unknown as Parameters<
      typeof resolveProviderSourceBadge
    >[1];
    expect(
      resolveProviderSourceBadge(
        {
          source: "plugin",
          sourceLabel: "models-magpie",
          ownerPluginId: "models-magpie",
          accountSignIn: false,
        },
        catalogT,
        [{ id: "models-magpie", name: "Magpie 模型网关" }],
      ),
    ).toBe("Magpie Model Gateway");
    expect(
      resolveProviderStatusReason(
        {
          statusCode: "runtime_unsupported",
          statusRuntimeId: "dim",
        },
        stubT,
      ),
    ).toEqual({
      message: "models.statusReason.runtimeUnsupported:dim",
    });
    expect(
      resolveProviderStatusReason(
        { statusCode: "yielded_to_runtime" },
        stubT,
      ),
    ).toEqual({
      message: "models.statusReason.yieldedToRuntime",
    });
  });

  it("resolves multi-engine provider keys, engine labels, and compact origin tags generically", () => {
    const makeRuntime = (
      id: string,
      label: string,
      modelProviders: boolean,
    ): DesktopRuntimeEntry => ({
      id,
      label,
      source: "bundled",
      state: "ready",
      active: id === "pi",
      supportsRestart: true,
      supportsInstall: false,
      supportsCustomPath: true,
      capabilities: {
        subagents: true,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["default"],
      },
    });
    const runtimes: DesktopRuntimeEntry[] = [
      makeRuntime("pi", "PI", true),
      makeRuntime("dim", "Dim", false),
    ];
    expect(parseRuntimeIdFromProviderKey("runtime:pi/anthropic")).toBe("pi");
    expect(parseRuntimeIdFromProviderKey("runtime:dim/anthropic")).toBe("dim");
    expect(parseRuntimeIdFromProviderKey("magpie")).toBeNull();

    expect(
      resolveProviderKey({
        id: "anthropic",
        source: "runtime",
        runtimeId: "pi",
      }),
    ).toBe("runtime:pi/anthropic");
    expect(
      resolveProviderKey({
        id: "dim:anthropic",
        key: "runtime:dim/anthropic",
        source: "runtime",
        runtimeId: "dim",
      }),
    ).toBe("runtime:dim/anthropic");
    expect(
      resolveProviderKey({
        id: "magpie",
        source: "plugin",
      }),
    ).toBe("magpie");

    const stubT = ((key: string) => key) as unknown as Parameters<
      typeof resolveProviderSourceBadge
    >[1];

    expect(
      resolveProviderEngineLabel(
        { source: "runtime", runtimeId: "pi" },
        runtimes,
      ),
    ).toBe("PI");
    expect(
      resolveProviderEngineLabel(
        { source: "runtime", key: "runtime:dim/anthropic" },
        runtimes,
      ),
    ).toBe("Dim");

    expect(
      resolveProviderOriginTag(
        {
          source: "runtime",
          runtimeId: "dim",
          sourceLabel: "runtime",
          ownerPluginId: "models-pi",
        },
        { runtimes, t: stubT },
      ),
    ).toBe("Dim");
    expect(
      resolveProviderOriginTag(
        {
          source: "plugin",
          sourceLabel: "models-magpie",
          ownerPluginId: "models-magpie",
        },
        {
          plugins: [{ id: "models-magpie", name: "Magpie" }],
          runtimes,
          t: stubT,
        },
      ),
    ).toBe("Magpie");
    expect(
      resolveProviderOriginTag(
        {
          source: "manual",
          sourceLabel: "manual",
          ownerPluginId: "models-custom",
        },
        { runtimes, t: stubT },
      ),
    ).toBeNull();
  });

  it("groups catalog items per installed engine without merging across runtimes and locates attached providers", () => {
    const makeRuntime = (
      id: string,
      label: string,
      modelProviders: boolean,
    ): DesktopRuntimeEntry => ({
      id,
      label,
      source: "bundled",
      state: "ready",
      active: id === "pi",
      supportsRestart: true,
      supportsInstall: false,
      supportsCustomPath: true,
      capabilities: {
        subagents: true,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["default"],
      },
    });
    const runtimes: DesktopRuntimeEntry[] = [
      makeRuntime("pi", "PI", true),
      makeRuntime("dim", "Dim", false),
    ];

    const catalog: ProviderCatalogItem[] = [
      {
        key: "runtime:dim/anthropic",
        providerId: "anthropic",
        label: "Anthropic",
        source: "runtime",
        runtimeId: "dim",
        runtimeLabel: "Dim",
        requiresApiKey: true,
        added: false,
      },
      {
        key: "runtime:pi/anthropic",
        providerId: "anthropic",
        label: "Anthropic",
        source: "runtime",
        runtimeId: "pi",
        runtimeLabel: "PI",
        requiresApiKey: true,
        added: true,
      },
      {
        key: "magpie",
        providerId: "magpie",
        label: "Magpie",
        source: "plugin",
        pluginId: "models-magpie",
        added: true,
      },
    ];

    const grouped = groupProviderCatalogItems(catalog, runtimes);
    expect(grouped.runtimeGroups.map((g) => g.runtimeId)).toEqual([
      "pi",
      "dim",
    ]);
    expect(grouped.runtimeGroups[0]!.runtimeLabel).toBe("PI");
    expect(grouped.runtimeGroups[0]!.items.map((i) => i.key)).toEqual([
      "runtime:pi/anthropic",
    ]);
    expect(grouped.runtimeGroups[1]!.runtimeLabel).toBe("Dim");
    expect(grouped.runtimeGroups[1]!.items.map((i) => i.key)).toEqual([
      "runtime:dim/anthropic",
    ]);
    expect(grouped.pluginItems.map((i) => i.key)).toEqual(["magpie"]);

    const providers: DesktopProviderView[] = [
      {
        id: "anthropic",
        key: "runtime:pi/anthropic",
        runtimeId: "pi",
        label: "Anthropic",
        source: "runtime",
        sourceLabel: "runtime",
        ownerPluginId: "models-pi",
        api: "anthropic-messages",
        baseUrl: "",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 3,
      },
      {
        id: "dim:anthropic",
        key: "runtime:dim/anthropic",
        runtimeId: "dim",
        label: "Anthropic",
        source: "runtime",
        sourceLabel: "runtime",
        ownerPluginId: "models-pi",
        api: "anthropic-messages",
        baseUrl: "",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 2,
      },
    ];

    expect(findAttachedProvider(providers, catalog[0]!)?.id).toBe(
      "dim:anthropic",
    );
    expect(findAttachedProvider(providers, catalog[1]!)?.id).toBe("anthropic");
  });

  it("filters session models by bound runtimeId and runtime modelProviders capability", () => {
    const makeRuntime = (
      id: string,
      label: string,
      modelProviders: boolean,
    ): DesktopRuntimeEntry => ({
      id,
      label,
      source: "bundled",
      state: "ready",
      active: id === "pi",
      supportsRestart: true,
      supportsInstall: false,
      supportsCustomPath: true,
      capabilities: {
        subagents: true,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["default"],
      },
    });
    const runtimes: DesktopRuntimeEntry[] = [
      makeRuntime("pi", "PI", true),
      makeRuntime("dim", "Dim", false),
    ];

    const providerList: DesktopProviderView[] = [
      {
        id: "anthropic",
        key: "runtime:pi/anthropic",
        runtimeId: "pi",
        label: "Anthropic",
        source: "runtime",
        sourceLabel: "runtime",
        ownerPluginId: "models-pi",
        api: "anthropic-messages",
        baseUrl: "",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 1,
      },
      {
        id: "dim:anthropic",
        key: "runtime:dim/anthropic",
        runtimeId: "dim",
        label: "Anthropic",
        source: "runtime",
        sourceLabel: "runtime",
        ownerPluginId: "models-pi",
        api: "anthropic-messages",
        baseUrl: "",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 1,
      },
      {
        id: "magpie",
        key: "magpie",
        label: "Magpie",
        source: "plugin",
        sourceLabel: "models-magpie",
        ownerPluginId: "models-magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3000/v1",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 1,
      },
      {
        id: "disabled-custom",
        key: "disabled-custom",
        label: "Disabled Custom",
        source: "manual",
        sourceLabel: "manual",
        ownerPluginId: "models-custom",
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        hasApiKey: true,
        enabled: false,
        readOnly: false,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 1,
      },
    ];
    const providerById = new Map(providerList.map((p) => [p.id, p]));

    const models: EnrichedModelEntry[] = [
      {
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        ref: "anthropic/claude-sonnet-4",
        provider: "anthropic",
        providerLabel: "Anthropic",
        source: "runtime",
        runtimeId: "pi",
        available: true,
      },
      {
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4 (Dim)",
        ref: "dim:anthropic/claude-sonnet-4",
        provider: "dim:anthropic",
        providerLabel: "Anthropic",
        source: "runtime",
        runtimeId: "dim",
        available: true,
      },
      {
        id: "gpt-5",
        name: "GPT-5",
        ref: "magpie/gpt-5",
        provider: "magpie",
        providerLabel: "Magpie",
        source: "plugin",
        available: true,
      },
      {
        id: "gpt-4o-disabled",
        name: "GPT-4o (disabled)",
        ref: "magpie/gpt-4o-disabled",
        provider: "magpie",
        providerLabel: "Magpie",
        source: "plugin",
        available: false,
        disabled: true,
      },
      {
        id: "custom-1",
        name: "Custom 1",
        ref: "disabled-custom/custom-1",
        provider: "disabled-custom",
        providerLabel: "Disabled Custom",
        source: "manual",
        available: true,
      },
    ];

    // Session bound to PI (supports modelProviders: true) -> PI built-ins + Mira plugin/manual, excluding Dim built-ins & disabled
    expect(
      filterModelsForRuntime(models, providerById, {
        runtimeId: "pi",
        runtimes,
      }).map((m) => m.ref),
    ).toEqual(["anthropic/claude-sonnet-4", "magpie/gpt-5"]);

    // Session bound to Dim (modelProviders: false) -> ONLY Dim built-ins
    expect(
      filterModelsForRuntime(models, providerById, {
        runtimeId: "dim",
        runtimes,
      }).map((m) => m.ref),
    ).toEqual(["dim:anthropic/claude-sonnet-4"]);

    // Unscoped picker (e.g. Settings default tier slots) -> all enabled models
    expect(
      filterModelsForRuntime(models, providerById, {
        runtimeId: null,
        runtimes,
      }).map((m) => m.ref),
    ).toEqual([
      "anthropic/claude-sonnet-4",
      "dim:anthropic/claude-sonnet-4",
      "magpie/gpt-5",
    ]);
  });

  it("renders multi-engine ProviderList tags, AddProviderSourceStep runtime groups, and ProviderDetail detach/UA controls", async () => {
    await applyLanguage("zh-CN");
    const makeRuntime = (
      id: string,
      label: string,
      modelProviders: boolean,
    ): DesktopRuntimeEntry => ({
      id,
      label,
      source: "bundled",
      state: "ready",
      active: id === "pi",
      supportsRestart: true,
      supportsInstall: false,
      supportsCustomPath: true,
      capabilities: {
        subagents: true,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["default"],
      },
    });
    const runtimes = [
      makeRuntime("pi", "PI", true),
      makeRuntime("dim", "Dim", false),
    ];
    const providers: DesktopProviderView[] = [
      {
        id: "anthropic",
        key: "runtime:pi/anthropic",
        runtimeId: "pi",
        label: "Anthropic",
        source: "runtime",
        sourceLabel: "runtime",
        ownerPluginId: "models-pi",
        api: "anthropic-messages",
        baseUrl: "",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 4,
      },
      {
        id: "dim:anthropic",
        key: "runtime:dim/anthropic",
        runtimeId: "dim",
        label: "Anthropic",
        source: "runtime",
        sourceLabel: "runtime",
        ownerPluginId: "models-pi",
        api: "anthropic-messages",
        baseUrl: "",
        hasApiKey: false,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 2,
      },
      {
        id: "magpie",
        key: "magpie",
        label: "Magpie",
        source: "plugin",
        sourceLabel: "models-magpie",
        ownerPluginId: "models-magpie",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3000/v1",
        hasApiKey: true,
        enabled: true,
        readOnly: true,
        stale: false,
        accountSignIn: false,
        status: "ok",
        modelCount: 12,
      },
    ];

    const listHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ProviderList, {
          providers,
          runtimes,
          plugins: [{ id: "models-magpie", state: "active", name: "Magpie" }],
          totalCount: providers.length,
          selectedProviderId: "anthropic",
          query: "",
          onQueryChange: () => {},
          onSelectProvider: () => {},
          onStartAdd: () => {},
          onRefresh: () => {},
          onToggleEnabled: () => {},
          onOpenPlugins: () => {},
        }),
      ),
    );
    expect(listHtml).toContain(">PI<");
    expect(listHtml).toContain(">Dim<");
    expect(listHtml).toContain(">Magpie<");

    const addedKeys = new Set(
      providers
        .filter((p) => p.id !== "dim:anthropic")
        .map((p) => resolveProviderKey(p)),
    );
    const stepHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(AddProviderSourceStep, {
          catalogItems: [
            {
              key: "runtime:pi/anthropic",
              providerId: "anthropic",
              label: "Anthropic",
              source: "runtime",
              runtimeId: "pi",
              runtimeLabel: "PI",
              requiresApiKey: true,
              added: true,
            },
            {
              key: "runtime:dim/anthropic",
              providerId: "anthropic",
              label: "Anthropic",
              source: "runtime",
              runtimeId: "dim",
              runtimeLabel: "Dim",
              requiresApiKey: true,
              added: false,
            },
            {
              key: "magpie",
              providerId: "magpie",
              label: "Magpie",
              source: "plugin",
              pluginId: "models-magpie",
              added: true,
            },
          ],
          catalogLoading: false,
          catalogError: null,
          addedKeys,
          runtimes,
          plugins: [{ id: "models-magpie", state: "active", name: "Magpie" }],
          attachingKey: null,
          actionError: null,
          selectedPresetId: null,
          onChooseCatalogItem: () => {},
          onInstallRuntime: () => {},
          onChoosePreset: () => {},
          onChooseCustom: () => {},
          onChoosePlugins: () => {},
        }),
      ),
    );
    expect(stepHtml).toContain("PI 自带");
    expect(stepHtml).toContain("Dim 自带");
    expect(stepHtml).toContain("Mira 接入");
    expect(stepHtml).toContain("已添加");
    expect(stepHtml).toContain(
      'data-testid="provider-catalog-runtime:pi/anthropic"',
    );
    expect(stepHtml).toContain(
      'data-testid="provider-catalog-runtime:dim/anthropic"',
    );

    const detailHtml = renderToStaticMarkup(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ProviderDetail, {
          provider: providers[0]!,
          runtimes,
          models: [],
          tiers: [],
          apiOptions: ["anthropic-messages"],
          selectedModel: null,
          updating: false,
          toggling: false,
          testing: false,
          refreshing: false,
          removing: false,
          onUpdateProvider: async () => {},
          onToggleEnabled: async () => {},
          onToggleModelEnabled: async () => {},
          onRemoveProvider: async () => {},
          onDetachProvider: async () => {},
          onAttachProviderKey: async () => {},
          onTestProvider: async () => ({ ok: true }),
          onRefreshProvider: async (id) => ({
            ok: true,
            providerId: id,
            status: "ok",
            stale: false,
            modelCount: 0,
            modelIdsChanged: false,
          }),
          onLoginProvider: async () => {},
          onLogoutProvider: async () => {},
          onCancelLoginProvider: async () => {},
          onClearLoginError: () => {},
          onSetTier: () => {},
          onSelectModel: () => {},
          onOpenPlugins: () => {},
        }),
      ),
    );
    expect(detailHtml).toContain('data-testid="provider-remove-button"');
    expect(detailHtml).toContain("PI 自带");
    expect(detailHtml).toContain("User-Agent");
    expect(detailHtml).toContain("保存密钥");
  });
});
