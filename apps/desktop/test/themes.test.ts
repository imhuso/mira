import { beforeEach, describe, expect, it } from "vitest";
import {
  COLOR_THEME_IDS,
  DEFAULT_COLOR_THEME,
  DESKTOP_THEME_PRESETS,
  isColorThemeId,
  isThemeMode,
} from "../src/lib/themes.ts";
import {
  registerCoreSettingsBridge,
  useSettingsStore,
  type CoreSettingsBridgePayload,
} from "../src/store/settings-store.ts";

describe("Desktop built-in themes and settings sync", () => {
  beforeEach(() => {
    registerCoreSettingsBridge(null);
    useSettingsStore.getState().resetSettings();
  });

  it("defines distinct dual-mode swatches for all 9 built-in themes including light-green mint & sage", () => {
    expect(COLOR_THEME_IDS).toContain("mint");
    expect(COLOR_THEME_IDS).toContain("sage");
    expect(COLOR_THEME_IDS).toHaveLength(9);
    expect(DESKTOP_THEME_PRESETS.map((p) => p.id)).toEqual([
      ...COLOR_THEME_IDS,
    ]);

    const lightBgs = new Set<string>();
    const lightSidebars = new Set<string>();
    const lightBubbles = new Set<string>();
    const darkBgs = new Set<string>();
    const darkSidebars = new Set<string>();

    for (const preset of DESKTOP_THEME_PRESETS) {
      expect(isColorThemeId(preset.id)).toBe(true);
      expect(preset.light.bg).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.light.sidebar).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.light.surface).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.light.bubble).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.light.sendBg).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.dark.bg).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.dark.sidebar).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.dark.surface).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.dark.bubble).toMatch(/^#[0-9a-f]{6}$/i);
      expect(preset.dark.sendBg).toMatch(/^#[0-9a-f]{6}$/i);

      lightBgs.add(preset.light.bg.toLowerCase());
      lightSidebars.add(preset.light.sidebar.toLowerCase());
      lightBubbles.add(preset.light.bubble.toLowerCase());
      darkBgs.add(preset.dark.bg.toLowerCase());
      darkSidebars.add(preset.dark.sidebar.toLowerCase());
    }

    // Every built-in theme must have a genuinely distinct canvas, sidebar, and bubble color
    expect(lightBgs.size).toBe(DESKTOP_THEME_PRESETS.length);
    expect(lightSidebars.size).toBe(DESKTOP_THEME_PRESETS.length);
    expect(lightBubbles.size).toBe(DESKTOP_THEME_PRESETS.length);
    expect(darkBgs.size).toBe(DESKTOP_THEME_PRESETS.length);
    expect(darkSidebars.size).toBe(DESKTOP_THEME_PRESETS.length);

    expect(isColorThemeId("invalid")).toBe(false);
    expect(isThemeMode("system")).toBe(true);
    expect(isThemeMode("invalid")).toBe(false);
  });

  it("syncs theme and colorTheme changes through coreSettingsBridge and applyRemoteSetting", () => {
    const dispatched: CoreSettingsBridgePayload[] = [];
    registerCoreSettingsBridge((patch) => {
      dispatched.push(patch);
    });

    expect(useSettingsStore.getState().colorTheme).toBe(DEFAULT_COLOR_THEME);

    useSettingsStore
      .getState()
      .updateSettings({ theme: "light", colorTheme: "mint" });
    expect(useSettingsStore.getState().theme).toBe("light");
    expect(useSettingsStore.getState().colorTheme).toBe("mint");
    expect(dispatched).toEqual([{ theme: "light" }, { colorTheme: "mint" }]);

    // Remote update from Core / CLI does not echo back to coreSettingsBridge
    useSettingsStore
      .getState()
      .applyRemoteSetting({ theme: "dark", colorTheme: "tokyo" });
    expect(useSettingsStore.getState().theme).toBe("dark");
    expect(useSettingsStore.getState().colorTheme).toBe("tokyo");
    expect(dispatched).toHaveLength(2);
  });

  it("restores Core theme and colorTheme when local cache is reset/defaulted without backfilling over Core", () => {
    // Local cache is reset to defaults (`system` / `graphite`)
    expect(useSettingsStore.getState().theme).toBe("system");
    expect(useSettingsStore.getState().colorTheme).toBe(DEFAULT_COLOR_THEME);

    const backfill = useSettingsStore.getState().syncSettingsFromCore(
      {
        theme: "light",
        colorTheme: "nord",
        defaultCwd: null,
        systemPrompt: null,
      },
      { migrateLegacy: true },
    );

    expect(useSettingsStore.getState().theme).toBe("light");
    expect(useSettingsStore.getState().colorTheme).toBe("nord");
    expect(backfill.backfillTheme).toBeUndefined();
    expect(backfill.backfillColorTheme).toBeUndefined();
  });
});
