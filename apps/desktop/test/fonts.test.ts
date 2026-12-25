import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CODE_FONT,
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_UI_FONT,
  DEFAULT_UI_FONT_STACK,
  DESKTOP_CODE_FONT_PRESETS,
  DESKTOP_UI_FONT_PRESETS,
  isCodeFontPresetId,
  isUiFontPresetId,
  resolveCodeFontStack,
  resolveUiFontStack,
  sanitizeFontPreference,
} from "../src/lib/fonts.ts";
import {
  registerCoreSettingsBridge,
  useSettingsStore,
  type CoreSettingsBridgePayload,
} from "../src/store/settings-store.ts";

describe("Desktop font presets, resolution, and Core sync", () => {
  beforeEach(() => {
    registerCoreSettingsBridge(null);
    useSettingsStore.getState().resetSettings();
  });

  it("resolves built-in UI and code font presets and safely formats custom system font names", () => {
    expect(DESKTOP_UI_FONT_PRESETS.length).toBeGreaterThanOrEqual(5);
    expect(DESKTOP_CODE_FONT_PRESETS.length).toBeGreaterThanOrEqual(4);
    expect(isUiFontPresetId("system")).toBe(true);
    expect(isUiFontPresetId("serif")).toBe(true);
    expect(isUiFontPresetId("LXGW WenKai")).toBe(false);
    expect(isCodeFontPresetId("jetbrains-mono")).toBe(true);
    expect(isCodeFontPresetId("Maple Mono")).toBe(false);

    expect(resolveUiFontStack("system")).toBe(DEFAULT_UI_FONT_STACK);
    expect(resolveUiFontStack("mono")).toBe("var(--font-mono)");
    expect(resolveUiFontStack("LXGW WenKai")).toBe(
      `"LXGW WenKai", ${DEFAULT_UI_FONT_STACK}`,
    );
    expect(resolveUiFontStack("MiSans, sans-serif")).toBe(
      `"MiSans", sans-serif, ${DEFAULT_UI_FONT_STACK}`,
    );

    expect(resolveCodeFontStack("system")).toBe(DEFAULT_CODE_FONT_STACK);
    expect(resolveCodeFontStack("Maple Mono")).toBe(
      `"Maple Mono", ${DEFAULT_CODE_FONT_STACK}`,
    );

    expect(sanitizeFontPreference("  LXGW WenKai;{}  ")).toBe("LXGW WenKai");
    expect(sanitizeFontPreference("   ")).toBeUndefined();
  });

  it("syncs fontFamily and codeFontFamily through coreSettingsBridge and applyRemoteSetting", () => {
    const dispatched: CoreSettingsBridgePayload[] = [];
    registerCoreSettingsBridge((patch) => {
      dispatched.push(patch);
    });

    expect(useSettingsStore.getState().fontFamily).toBe(DEFAULT_UI_FONT);
    expect(useSettingsStore.getState().codeFontFamily).toBe(DEFAULT_CODE_FONT);

    useSettingsStore.getState().updateSettings({
      fontFamily: "serif",
      codeFontFamily: "jetbrains-mono",
    });
    expect(useSettingsStore.getState().fontFamily).toBe("serif");
    expect(useSettingsStore.getState().codeFontFamily).toBe("jetbrains-mono");
    expect(dispatched).toEqual([
      { fontFamily: "serif" },
      { codeFontFamily: "jetbrains-mono" },
    ]);

    // Remote update from Core / CLI does not echo back to coreSettingsBridge
    useSettingsStore.getState().applyRemoteSetting({
      fontFamily: "LXGW WenKai",
      codeFontFamily: "fira-code",
    });
    expect(useSettingsStore.getState().fontFamily).toBe("LXGW WenKai");
    expect(useSettingsStore.getState().codeFontFamily).toBe("fira-code");
    expect(dispatched).toHaveLength(2);
  });
});
