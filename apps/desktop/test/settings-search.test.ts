import { describe, expect, test } from "vitest";
import en from "../src/locales/en/translation.json" with { type: "json" };
import zhCN from "../src/locales/zh-CN/translation.json" with { type: "json" };
import {
  matchSettingsItemsByTab,
  SETTINGS_SEARCH_ITEMS,
  type SettingsTabMeta,
  type TranslateFn,
} from "../src/lib/settings-search.ts";
import type { SettingsTab } from "../src/store/settings-store.ts";

function makeTranslator(dict: Record<string, unknown>): TranslateFn {
  return (key, defaultValue) => {
    const parts = key.split(".");
    let cur: unknown = dict;
    for (const part of parts) {
      if (cur && typeof cur === "object" && part in cur) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return defaultValue ?? key;
      }
    }
    return typeof cur === "string" ? cur : (defaultValue ?? key);
  };
}

const TAB_META: Readonly<Partial<Record<SettingsTab, SettingsTabMeta>>> = {
  general: {
    id: "general",
    labelKey: "settings.tabs.general",
    groupKey: "settings.navGroups.general",
  },
  shortcuts: {
    id: "shortcuts",
    labelKey: "settings.tabs.shortcuts",
    groupKey: "settings.navGroups.general",
  },
  models: {
    id: "models",
    labelKey: "settings.tabs.models",
    groupKey: "settings.navGroups.agent",
  },
  defaultModels: {
    id: "defaultModels",
    labelKey: "settings.tabs.defaultModels",
    groupKey: "settings.navGroups.agent",
  },
  team: {
    id: "team",
    labelKey: "settings.tabs.team",
    groupKey: "settings.navGroups.agent",
  },
  tools: {
    id: "tools",
    labelKey: "settings.tabs.tools",
    groupKey: "settings.navGroups.extensions",
  },
  notifications: {
    id: "notifications",
    labelKey: "settings.tabs.notifications",
    groupKey: "settings.navGroups.system",
  },
  unattended: {
    id: "unattended",
    labelKey: "settings.tabs.unattended",
    groupKey: "settings.navGroups.system",
  },
  runtime: {
    id: "runtime",
    labelKey: "settings.tabs.runtime",
    groupKey: "settings.navGroups.system",
  },
  automation: {
    id: "automation",
    labelKey: "settings.tabs.automation",
    groupKey: "settings.navGroups.system",
  },
  changeGate: {
    id: "changeGate",
    labelKey: "settings.tabs.changeGate",
    groupKey: "settings.navGroups.system",
  },
  about: {
    id: "about",
    labelKey: "settings.tabs.about",
    labelDefault: "关于",
  },
};

describe("settings search index", () => {
  test("all search item ids are unique", () => {
    const ids = SETTINGS_SEARCH_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("returns concrete setting matches with section labels in zh-CN", () => {
    const t = makeTranslator(zhCN);
    const matches = matchSettingsItemsByTab("休眠", t, TAB_META);

    const generalMatches = matches.get("general") ?? [];
    expect(generalMatches.length).toBeGreaterThanOrEqual(2);
    expect(generalMatches.some((m) => m.id === "general.power.preventSleep")).toBe(
      true,
    );
    const preventSleep = generalMatches.find(
      (m) => m.id === "general.power.preventSleep",
    );
    expect(preventSleep?.sectionLabel).toBeTruthy();

    const unattendedMatches = matches.get("unattended") ?? [];
    expect(unattendedMatches.some((m) => m.id === "unattended.preventSleep")).toBe(
      true,
    );
  });

  test("matches multi-token queries across tab context and item label", () => {
    const t = makeTranslator(en);
    const matches = matchSettingsItemsByTab("general worktree", t, TAB_META);

    const generalMatches = matches.get("general") ?? [];
    expect(generalMatches.map((m) => m.id)).toContain("general.worktreeDir");
    expect(generalMatches.map((m) => m.id)).toContain(
      "general.defaultUseWorktree",
    );
  });

  test("marks advanced layered fields and team sub-tabs for direct locate", () => {
    const t = makeTranslator(en);
    const stallMatches = matchSettingsItemsByTab("stallMinutes", t, TAB_META);
    const teamMatches = stallMatches.get("team") ?? [];
    expect(teamMatches[0]?.id).toBe("team.watch.stallMinutes");
    expect(teamMatches[0]?.layeredAdvanced).toBe(true);
    expect(teamMatches[0]?.teamSubTab).toBe("policies");

    const hashlineMatches = matchSettingsItemsByTab("hashline", t, TAB_META);
    const toolMatches = hashlineMatches.get("tools") ?? [];
    expect(toolMatches[0]?.id).toBe("tools.edit.mode");
    expect(toolMatches[0]?.layeredAdvanced).toBe(true);
  });

  test("does not dump all child items when query only matches tab label", () => {
    const t = makeTranslator(zhCN);
    const matches = matchSettingsItemsByTab("通用", t, TAB_META);
    const generalMatches = matches.get("general") ?? [];
    // General items don't contain "通用" in their own labels/hints
    expect(generalMatches.length).toBe(0);
  });

  test("indexes change gate settings under the dedicated changeGate tab", () => {
    const tZh = makeTranslator(zhCN);
    const zhMatches = matchSettingsItemsByTab("需批准的标签", tZh, TAB_META);
    expect(
      (zhMatches.get("changeGate") ?? []).some((m) => m.id === "changeGate.blocked"),
    ).toBe(true);
    expect(zhMatches.get("general") ?? []).toEqual([]);

    const tEn = makeTranslator(en);
    const enMatches = matchSettingsItemsByTab("sql", tEn, TAB_META);
    expect(
      (enMatches.get("changeGate") ?? []).some((m) => m.id === "changeGate.sqlScan"),
    ).toBe(true);
  });
});
