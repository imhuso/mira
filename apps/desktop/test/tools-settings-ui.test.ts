import { describe, expect, test } from "vitest";
import { shouldCloseInspectorOnEscape } from "../src/components/InspectorPanel.tsx";
import {
  compactLspServers,
  CORE_CODING_TOOL_ORDER,
  partitionSettingsTools,
  type EffectiveToolItem,
  type LspServerStatusItem,
} from "../src/components/settings/tool-settings-catalog.ts";
import { i18n } from "../src/i18n/index.ts";
import {
  matchSettingsItemsByTab,
  SETTINGS_SEARCH_ITEMS,
} from "../src/lib/settings-search.ts";

describe("tool-settings-catalog", () => {
  test("partitions core coding tools from system/plugin tools and replaces raw LLM prompt text with localized copy", async () => {
    await i18n.changeLanguage("zh-CN");
    const sampleTools: readonly EffectiveToolItem[] = [
      {
        name: "retain",
        source: "plugin",
        providerId: "memory",
        enabled: true,
        description: "Persist durable long-term memories.",
      },
      {
        name: "ask",
        source: "core",
        providerId: "mira.core.ask",
        enabled: false,
        description:
          "Display an interactive form (do not manually number options or add an Other option).",
      },
      {
        name: "edit",
        source: "core",
        providerId: "mira.core.file-tools",
        enabled: true,
        variant: "hashline",
        description: "Edit files via hashline patches anchored to [path#TAG].",
      },
      {
        name: "read",
        source: "core",
        providerId: "mira.core.file-tools",
        enabled: true,
        description: "Read files, :outline, SQLite/ZIP, returns [path#TAG].",
      },
      {
        name: "bash",
        source: "core",
        providerId: "mira.core.bash",
        enabled: true,
        description: "Run shell commands with auto-background promotion.",
      },
    ];

    const { coreTools, secondaryTools } = partitionSettingsTools(
      sampleTools,
      i18n.t.bind(i18n),
      "zh-CN",
    );

    expect(coreTools.map((c) => c.item.name)).toEqual(["read", "edit", "bash"]);
    expect(CORE_CODING_TOOL_ORDER.indexOf("read")).toBeLessThan(
      CORE_CODING_TOOL_ORDER.indexOf("bash"),
    );

    const readEntry = coreTools.find((c) => c.item.name === "read")!;
    expect(readEntry.title).toBe("读取文件");
    expect(readEntry.summary).not.toContain("[path#TAG]");

    // Disabled secondary tools float to the top so turned-off items are immediately visible
    expect(secondaryTools.map((s) => s.item.name)).toEqual(["ask", "retain"]);
    expect(secondaryTools[0]!.title).toBe("交互式提问");
    expect(secondaryTools[0]!.summary).not.toContain("manually number");
  });

  test("deduplicates fallback language servers for the same language while keeping active/installed status", () => {
    const servers: readonly LspServerStatusItem[] = [
      {
        id: "typescript",
        label: "TypeScript / JavaScript Language Service",
        languageId: "typescript",
        extensions: [".ts", ".tsx"],
        source: "core",
        status: "idle",
        activeWorkspaces: 0,
      },
      {
        id: "basedpyright",
        label: "BasedPyright (Python)",
        languageId: "python",
        extensions: [".py", ".pyi"],
        source: "core",
        status: "not-installed",
        activeWorkspaces: 0,
      },
      {
        id: "pyright",
        label: "Pyright (Python)",
        languageId: "python",
        extensions: [".py", ".pyi"],
        source: "core",
        status: "not-installed",
        activeWorkspaces: 0,
      },
      {
        id: "gopls",
        label: "gopls (Go)",
        languageId: "go",
        extensions: [".go"],
        source: "core",
        status: "running",
        activeWorkspaces: 2,
      },
    ];

    const compacted = compactLspServers(servers);
    expect(compacted.map((c) => c.shortLabel)).toEqual([
      "TypeScript / JS",
      "Python",
      "Go",
    ]);
    const py = compacted.find((c) => c.shortLabel === "Python")!;
    expect(py.status).toBe("not-installed");
    expect(py.serverLabel).toContain("BasedPyright");
    expect(py.serverLabel).toContain("Pyright");

    const go = compacted.find((c) => c.shortLabel === "Go")!;
    expect(go.status).toBe("running");
    expect(go.activeWorkspaces).toBe(2);
  });

  test("shouldCloseInspectorOnEscape yields to TEXTAREA and IME composition", () => {
    const baseEvent = {
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      keyCode: 27,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    };

    expect(
      shouldCloseInspectorOnEscape(baseEvent, {
        hasBlockingOverlay: false,
        activeElement: {
          tagName: "TEXTAREA",
          closest: (sel: string) =>
            sel === '[data-inspector-panel="true"]' ? ({} as Element) : null,
        } as unknown as Element,
      }),
    ).toBe(false);

    expect(
      shouldCloseInspectorOnEscape(baseEvent, {
        hasBlockingOverlay: false,
        activeElement: {
          tagName: "TEXTAREA",
          closest: () => null,
        } as unknown as Element,
      }),
    ).toBe(true);

    expect(
      shouldCloseInspectorOnEscape(
        { ...baseEvent, isComposing: true, keyCode: 229 },
        { hasBlockingOverlay: false, activeElement: null },
      ),
    ).toBe(false);

    expect(
      shouldCloseInspectorOnEscape(baseEvent, {
        hasBlockingOverlay: false,
        activeElement: { tagName: "BUTTON" } as unknown as Element,
      }),
    ).toBe(true);
  });

  test("settings search entries have unique IDs and match localized queries", async () => {
    const uniqueIds = new Set<string>();
    for (const item of SETTINGS_SEARCH_ITEMS) {
      expect(uniqueIds.has(item.id)).toBe(false);
      uniqueIds.add(item.id);
    }

    await i18n.changeLanguage("zh-CN");
    const byTab = matchSettingsItemsByTab(
      "代码智能",
      (key, fallback) => i18n.t(key) || fallback || key,
      {},
    );
    expect((byTab.get("tools") ?? []).length).toBeGreaterThan(0);
  });
});
