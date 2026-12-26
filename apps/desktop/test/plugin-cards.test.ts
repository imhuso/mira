import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PluginCard } from "../src/components/plugins/PluginCard.tsx";
import { PluginDetailView } from "../src/components/plugins/PluginDetailView.tsx";
import {
  countPluginsByCategory,
  filterPlugins,
  groupPluginsByCategory,
  isBuiltinPlugin,
  PLUGIN_CATEGORY_ORDER,
  type PluginListItem,
  resolvePluginCategory,
  resolvePluginCategoryLabel,
  resolvePluginDisplayName,
  resolvePluginEnumLabel,
  resolvePluginFieldText,
} from "../src/components/plugins/plugin-types.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";

describe("plugin card filtering & rendering", () => {
  const samplePlugins: readonly PluginListItem[] = [
    {
      id: "ecosystem-discovery",
      name: "外部生态发现",
      description: "只读发现 AGENTS.md 与 SKILL.md",
      version: "0.1.0",
      builtin: true,
      extensionPoints: ["skill.source", "context.source"],
      hasSettings: true,
      readme: "# Ecosystem Discovery\n\nDetails",
      enabled: true,
      essential: false,
      state: "active",
    },
    {
      id: "community-jira",
      name: "Jira Sync",
      description: "External issue tracker bridge",
      version: "1.2.0",
      builtin: false,
      extensionPoints: ["tool"],
      enabled: false,
      essential: false,
      state: "off",
    },
  ];

  it("filters by all, enabled, builtin, external, and search query", () => {
    expect(isBuiltinPlugin(samplePlugins[0]!)).toBe(true);
    expect(isBuiltinPlugin(samplePlugins[1]!)).toBe(false);
    // Explicit builtin=false from Core is always honored; offline fallback excludes non-builtin plugins.
    expect(isBuiltinPlugin({ id: "sample-tool", builtin: false })).toBe(false);
    expect(isBuiltinPlugin({ id: "sample-tool" })).toBe(false);
    expect(isBuiltinPlugin({ id: "models-magpie" })).toBe(false);
    expect(isBuiltinPlugin({ id: "sample-report" })).toBe(false);
    expect(isBuiltinPlugin({ id: "memory-hindsight" })).toBe(false);
    expect(isBuiltinPlugin({ id: "github-issues" })).toBe(true);
    expect(isBuiltinPlugin({ id: "github-issues", builtin: false })).toBe(false);

    expect(filterPlugins(samplePlugins, "all", "")).toHaveLength(2);
    expect(filterPlugins(samplePlugins, "enabled", "").map((p) => p.id)).toEqual([
      "ecosystem-discovery",
    ]);
    expect(filterPlugins(samplePlugins, "builtin", "").map((p) => p.id)).toEqual([
      "ecosystem-discovery",
    ]);
    expect(filterPlugins(samplePlugins, "external", "").map((p) => p.id)).toEqual([
      "community-jira",
    ]);
    expect(filterPlugins(samplePlugins, "all", "skill.source").map((p) => p.id)).toEqual([
      "ecosystem-discovery",
    ]);
  });

  it("renders built-in badge and README indicator on built-in plugin cards, and omits built-in badge on external cards", () => {
    const builtinHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginCard, {
          plugin: samplePlugins[0]!,
          busy: false,
          onSelect: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(builtinHtml.includes("说明文档") || builtinHtml.includes("README")).toBe(true);
    expect(builtinHtml).toContain("skill.source");
    expect(builtinHtml.includes("内置") || builtinHtml.includes("Built-in")).toBe(true);

    const externalHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginCard, {
          plugin: samplePlugins[1]!,
          busy: false,
          onSelect: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(externalHtml).toContain("Jira Sync");
    expect(externalHtml.includes("说明文档") || externalHtml.includes("README")).toBe(true);
    expect(externalHtml).not.toContain("内置");
    expect(externalHtml).not.toContain("Built-in");
  });

  it("resolves localized plugin names, setting field labels/descriptions, and enum labels in both zh-CN and en", () => {
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");

    expect(resolvePluginDisplayName(tZh, { id: "github-issues" })).toBe("GitHub Issues 看板");
    expect(resolvePluginDisplayName(tEn, { id: "github-issues" })).toBe("GitHub Issues");
    const zhField = resolvePluginFieldText(tZh, "ecosystem-discovery", "agentsMd", {
      type: "boolean",
      description: "Load AGENTS.md context files from the workspace",
    });
    expect(zhField.hasTranslatedLabel).toBe(true);
    expect(zhField.label).toBe("加载 AGENTS.md");
    expect(zhField.description).toContain("AGENTS.md");

    const enField = resolvePluginFieldText(tEn, "github-issues", "repo", {
      type: "string",
      description: "目标 GitHub 仓库",
    });
    expect(enField.hasTranslatedLabel).toBe(true);
    expect(enField.label).toBe("Target Repository");
    expect(enField.description).toContain("owner/repo");

    expect(resolvePluginEnumLabel(tZh, "github-issues", "state", "open")).toEqual({
      label: "进行中 (open)",
      translated: true,
    });
    expect(resolvePluginEnumLabel(tEn, "github-issues", "state", "closed")).toEqual({
      label: "Closed",
      translated: true,
    });

    // External/unknown plugin fields gracefully fall back to raw schema metadata.
    const fallback = resolvePluginFieldText(tZh, "custom-ext", "apiKey", {
      type: "string",
      description: "Custom API key",
    });
    expect(fallback).toEqual({
      label: "apiKey",
      description: "Custom API key",
      hasTranslatedLabel: false,
    });
  });

  it("exposes the Console button and underline tab for enabled plugins contributing a ui.page", () => {
    const telegramPlugin: PluginListItem = {
      id: "telegram",
      name: "Telegram",
      version: "0.1.0",
      builtin: true,
      extensionPoints: ["channel", "ui.page"],
      hasSettings: true,
      enabled: true,
      essential: false,
      state: "active",
    };
    const telegramPage = {
      id: "telegram.channel",
      pluginId: "telegram",
      title: "Telegram",
      icon: "send",
      order: 10,
      scope: "global" as const,
    };

    const cardHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginCard, {
          plugin: telegramPlugin,
          busy: false,
          contributedPage: telegramPage,
          onSelect: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(cardHtml.includes("面板") || cardHtml.includes("Console")).toBe(true);

    const detailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginDetailView, {
          plugin: telegramPlugin,
          initialTab: "readme",
          contributedPage: telegramPage,
          snapshot: undefined,
          busyId: null,
          onBack: vi.fn(),
          onToggle: vi.fn(),
          onSaveField: async () => {},
          onUpdate: () => {},
          onRemove: () => {},
        }),
      ),
    );
    expect(detailHtml.includes("面板") || detailHtml.includes("Console")).toBe(true);

    const disabledDetailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginDetailView, {
          plugin: { ...telegramPlugin, enabled: false, state: "off" },
          initialTab: "console",
          contributedPage: telegramPage,
          snapshot: undefined,
          busyId: null,
          onBack: vi.fn(),
          onToggle: vi.fn(),
          onSaveField: async () => {},
          onUpdate: () => {},
          onRemove: () => {},
        }),
      ),
    );
    expect(disabledDetailHtml.includes("面板") || disabledDetailHtml.includes("Console")).toBe(
      false,
    );
  });

  it("shows the plugin readme in the UI language, falling back to the one provided", async () => {
    const previous = i18n.language;
    const render = (readme: PluginListItem["readme"]) =>
      renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(PluginDetailView, {
            plugin: { ...samplePlugins[1]!, readme },
            initialTab: "readme",
            snapshot: undefined,
            busyId: null,
            onBack: vi.fn(),
            onToggle: vi.fn(),
            onSaveField: async () => {},
            onUpdate: () => {},
            onRemove: () => {},
          }),
        ),
      );
    const both = { en: "English guide", zh: "中文指南" };
    try {
      for (const [language, shown, hidden] of [
        ["zh-CN", both.zh, both.en],
        ["en", both.en, both.zh],
      ] as const) {
        await i18n.changeLanguage(language);
        expect(render(both)).toContain(shown);
        expect(render(both)).not.toContain(hidden);
        // An external plugin (not built in) may ship a plain string or a single language.
        expect(render("Plain guide")).toContain("Plain guide");
        expect(render({ zh: "只有中文" })).toContain("只有中文");
        expect(render({ en: "English only" })).toContain("English only");
        expect(render({ zh: "  ", en: "Filled" })).toContain("Filled");
        expect(render({ zh: "已填写", en: "" })).toContain("已填写");
      }
    } finally {
      await i18n.changeLanguage(previous);
    }
  });

  it("classifies plugins by extensionPoints with strict priority and unknown fallback", () => {
    expect(resolvePluginCategory({ extensionPoints: ["model.provider"] })).toBe("model");
    expect(resolvePluginCategory({ extensionPoints: ["memory.provider"] })).toBe("memory");
    expect(resolvePluginCategory({ extensionPoints: ["channel"] })).toBe("channel");
    expect(resolvePluginCategory({ extensionPoints: ["skill.source"] })).toBe("capability");
    expect(resolvePluginCategory({ extensionPoints: ["mcp.source"] })).toBe("capability");
    expect(resolvePluginCategory({ extensionPoints: ["context.source"] })).toBe("capability");
    expect(resolvePluginCategory({ extensionPoints: ["web.search.provider"] })).toBe("capability");

    // Multi-extension-point priority regardless of array ordering:
    // model.provider > memory.provider > channel > capability sources > workflow
    expect(
      resolvePluginCategory({
        extensionPoints: ["ui.page", "skill.source", "model.provider"],
      }),
    ).toBe("model");
    expect(
      resolvePluginCategory({
        extensionPoints: ["channel", "memory.provider", "web.search.provider"],
      }),
    ).toBe("memory");
    expect(
      resolvePluginCategory({
        extensionPoints: ["ui.page", "command", "channel", "mcp.source"],
      }),
    ).toBe("channel");
    expect(
      resolvePluginCategory({
        extensionPoints: ["ui.page", "command", "context.source"],
      }),
    ).toBe("capability");

    // Unknown, empty, and undefined extension points fall back to workflow.
    expect(
      resolvePluginCategory({
        extensionPoints: ["ui.page", "command", "automation.source", "tool"],
      }),
    ).toBe("workflow");
    expect(resolvePluginCategory({ extensionPoints: ["custom.unknown.point"] })).toBe("workflow");
    expect(resolvePluginCategory({ extensionPoints: [] })).toBe("workflow");
    expect(resolvePluginCategory({})).toBe("workflow");
  });

  it("groups filtered plugins in canonical category order, omits empty groups, and localizes category labels", () => {
    const makePlugin = (
      id: string,
      extensionPoints?: readonly string[],
      enabled = true,
    ): PluginListItem => ({
      id,
      name: id,
      extensionPoints,
      enabled,
      essential: false,
      state: enabled ? "active" : "off",
    });

    const plugins: readonly PluginListItem[] = [
      makePlugin("sample-tool", ["ui.page", "command"], true),
      makePlugin("web-search", ["web.search.provider"], false),
      makePlugin("telegram", ["channel", "ui.page"], true),
      makePlugin("models-magpie", ["model.provider", "ui.status"], true),
      makePlugin("models-pi", ["model.provider"], true),
      makePlugin("unknown-ext", ["x.future.point"], true),
    ];

    // Memory group is empty and must be omitted; order follows PLUGIN_CATEGORY_ORDER.
    const allGroups = groupPluginsByCategory(plugins);
    expect(allGroups.map((g) => g.category)).toEqual([
      "model",
      "channel",
      "capability",
      "workflow",
    ]);
    expect(allGroups[0]?.items.map((p) => p.id)).toEqual(["models-magpie", "models-pi"]);
    expect(allGroups[3]?.items.map((p) => p.id)).toEqual(["sample-tool", "unknown-ext"]);

    // Filtering before grouping removes disabled capability group completely.
    const enabledGroups = groupPluginsByCategory(filterPlugins(plugins, "enabled", ""));
    expect(enabledGroups.map((g) => g.category)).toEqual(["model", "channel", "workflow"]);

    // Category labels exist in both zh-CN and en and participate in search.
    const tZh = i18n.getFixedT("zh-CN");
    const tEn = i18n.getFixedT("en");
    expect(PLUGIN_CATEGORY_ORDER.map((c) => resolvePluginCategoryLabel(tZh, c))).toEqual([
      "模型服务",
      "记忆",
      "通知渠道",
      "能力来源",
      "工作流与集成",
    ]);
    expect(PLUGIN_CATEGORY_ORDER.map((c) => resolvePluginCategoryLabel(tEn, c))).toEqual([
      "Model services",
      "Memory",
      "Notification channels",
      "Capability sources",
      "Workflows & integrations",
    ]);
    expect(filterPlugins(plugins, "all", "通知渠道", tZh).map((p) => p.id)).toEqual(["telegram"]);
    expect(filterPlugins(plugins, "all", "capability sources", tEn).map((p) => p.id)).toEqual([
      "web-search",
    ]);

    // Category counts and direct category quick-switch filtering.
    expect(countPluginsByCategory(plugins)).toEqual({
      model: 2,
      memory: 0,
      channel: 1,
      capability: 1,
      workflow: 2,
    });
    expect(filterPlugins(plugins, "all", "", tZh, "model").map((p) => p.id)).toEqual([
      "models-magpie",
      "models-pi",
    ]);
    expect(filterPlugins(plugins, "all", "", tZh, "channel").map((p) => p.id)).toEqual([
      "telegram",
    ]);
    expect(filterPlugins(plugins, "all", "", tZh, "memory")).toEqual([]);
  });

  it("renders recommended badge on recommended non-built-in plugins and supports searching by recommended", () => {
    const hindsightPlugin: PluginListItem = {
      id: "memory-hindsight",
      name: "Hindsight 记忆",
      description: "可选长期记忆后端",
      version: "0.1.0",
      builtin: false,
      recommended: true,
      extensionPoints: ["memory.provider"],
      enabled: false,
      essential: false,
      state: "off",
    };

    const cardHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginCard, {
          plugin: hindsightPlugin,
          busy: false,
          onSelect: vi.fn(),
          onToggle: vi.fn(),
        }),
      ),
    );
    expect(cardHtml.includes("推荐") || cardHtml.includes("Recommended")).toBe(true);
    expect(cardHtml).not.toContain("内置");
    expect(cardHtml).not.toContain("Built-in");

    const detailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(PluginDetailView, {
          plugin: hindsightPlugin,
          initialTab: "readme",
          snapshot: undefined,
          busyId: null,
          onBack: vi.fn(),
          onToggle: vi.fn(),
          onSaveField: async () => {},
          onUpdate: () => {},
          onRemove: () => {},
        }),
      ),
    );
    expect(detailHtml.includes("推荐") || detailHtml.includes("Recommended")).toBe(true);

    const tZh = i18n.getFixedT("zh-CN");
    expect(filterPlugins([samplePlugins[0]!, hindsightPlugin], "all", "推荐", tZh).map((p) => p.id)).toEqual([
      "memory-hindsight",
    ]);
    expect(filterPlugins([samplePlugins[0]!, hindsightPlugin], "external", "", tZh, "memory").map((p) => p.id)).toEqual([
      "memory-hindsight",
    ]);
  });
});
