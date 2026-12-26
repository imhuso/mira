import { describe, expect, it } from "vitest";
import {
  SIDEBAR_COLLAPSE_BELOW,
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SIDEBAR_MAIN_MIN,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  clampSidebarPreview,
  clampSidebarWidth,
  getEffectiveSidebarMax,
  resolveEdgeExpandPreview,
  resolveEdgeExpandRelease,
  resolveProportionalSidebarWidth,
  resolveSidebarRatio,
  resolveSidebarRelease,
} from "../src/components/SidebarResizer.tsx";
import { useSettingsStore } from "../src/store/settings-store.ts";

describe("sidebar drag release & hard-stop clamping", () => {
  it("exports design-system width constants", () => {
    expect(SIDEBAR_DEFAULT).toBe(260);
    expect(SIDEBAR_MIN).toBe(200);
    expect(SIDEBAR_MAX).toBe(400);
    expect(SIDEBAR_COLLAPSE_BELOW).toBe(140);
    expect(SIDEBAR_MAIN_MIN).toBe(360);
  });

  it("computes effective max width leaving at least 360px for main content", () => {
    expect(getEffectiveSidebarMax()).toBe(400);
    expect(getEffectiveSidebarMax(1280)).toBe(400);
    expect(getEffectiveSidebarMax(760)).toBe(400);
    expect(getEffectiveSidebarMax(700)).toBe(340);
    expect(getEffectiveSidebarMax(600)).toBe(240);
    expect(getEffectiveSidebarMax(500)).toBe(200);
    expect(getEffectiveSidebarMax(300)).toBe(200);
  });

  it("clamps committed sidebar widths to [200, max]", () => {
    expect(clampSidebarWidth(0)).toBe(200);
    expect(clampSidebarWidth(199)).toBe(200);
    expect(clampSidebarWidth(260)).toBe(260);
    expect(clampSidebarWidth(401)).toBe(400);
    expect(clampSidebarWidth(350, 300)).toBe(300);
  });

  it("hard-stops live drag preview widths to [200, max] so sidebar never squishes", () => {
    expect(clampSidebarPreview(-20)).toBe(200);
    expect(clampSidebarPreview(0)).toBe(200);
    expect(clampSidebarPreview(110)).toBe(200);
    expect(clampSidebarPreview(199)).toBe(200);
    expect(clampSidebarPreview(260)).toBe(260);
    expect(clampSidebarPreview(480)).toBe(400);
    expect(clampSidebarPreview(360, 320)).toBe(320);
  });

  it("collapses when released below 140", () => {
    expect(resolveSidebarRelease(139)).toBeNull();
    expect(resolveSidebarRelease(0)).toBeNull();
    expect(resolveSidebarRelease(-50)).toBeNull();
  });

  it("snaps back to the 200 minimum between 140 and 200", () => {
    expect(resolveSidebarRelease(140)).toBe(200);
    expect(resolveSidebarRelease(199)).toBe(200);
    expect(resolveSidebarRelease(200)).toBe(200);
  });

  it("keeps widths inside the range and caps at effectiveMax", () => {
    expect(resolveSidebarRelease(287)).toBe(287);
    expect(resolveSidebarRelease(400)).toBe(400);
    expect(resolveSidebarRelease(500)).toBe(400);
    expect(resolveSidebarRelease(380, 320)).toBe(320);
  });
});

describe("left-edge drag-to-expand preview & release", () => {
  it("previews smoothly below 140 with willCollapse=true and hard-stops to [200, max] at >= 140", () => {
    expect(resolveEdgeExpandPreview(-10)).toEqual({ width: 0, willCollapse: true });
    expect(resolveEdgeExpandPreview(80)).toEqual({ width: 80, willCollapse: true });
    expect(resolveEdgeExpandPreview(139)).toEqual({ width: 139, willCollapse: true });
    expect(resolveEdgeExpandPreview(140)).toEqual({ width: 200, willCollapse: false });
    expect(resolveEdgeExpandPreview(180)).toEqual({ width: 200, willCollapse: false });
    expect(resolveEdgeExpandPreview(310)).toEqual({ width: 310, willCollapse: false });
    expect(resolveEdgeExpandPreview(520)).toEqual({ width: 400, willCollapse: false });
    expect(resolveEdgeExpandPreview(360, 300)).toEqual({ width: 300, willCollapse: false });
  });

  it("stays collapsed when released below 140", () => {
    expect(resolveEdgeExpandRelease(0)).toBeNull();
    expect(resolveEdgeExpandRelease(80)).toBeNull();
    expect(resolveEdgeExpandRelease(139)).toBeNull();
  });

  it("expands and snaps to 200 when released in [140, 200)", () => {
    expect(resolveEdgeExpandRelease(140)).toBe(200);
    expect(resolveEdgeExpandRelease(175)).toBe(200);
    expect(resolveEdgeExpandRelease(199)).toBe(200);
  });

  it("expands to the dragged width within [200, max] and caps at max", () => {
    expect(resolveEdgeExpandRelease(200)).toBe(200);
    expect(resolveEdgeExpandRelease(310)).toBe(310);
    expect(resolveEdgeExpandRelease(400)).toBe(400);
    expect(resolveEdgeExpandRelease(520)).toBe(400);
    expect(resolveEdgeExpandRelease(380, 300)).toBe(300);
  });
});

describe("settings store sidebar width persistence", () => {
  it("preserves remembered sidebarWidth when collapsing and expanding", () => {
    useSettingsStore.getState().resetSettings();
    useSettingsStore.getState().updateSettings({ sidebarWidth: 320 });
    expect(useSettingsStore.getState().sidebarWidth).toBe(320);

    useSettingsStore.getState().updateSettings({ sidebarCollapsed: true });
    expect(useSettingsStore.getState().sidebarCollapsed).toBe(true);
    expect(useSettingsStore.getState().sidebarWidth).toBe(320);

    useSettingsStore.getState().updateSettings({ sidebarCollapsed: false });
    expect(useSettingsStore.getState().sidebarCollapsed).toBe(false);
    expect(useSettingsStore.getState().sidebarWidth).toBe(320);
  });

  it("clamps out-of-range sidebarWidth updates and persists proportional sidebarRatio", () => {
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().sidebarRatio).toBeCloseTo(
      SIDEBAR_DEFAULT_RATIO,
      5,
    );

    useSettingsStore.getState().updateSettings({ sidebarWidth: 50 });
    expect(useSettingsStore.getState().sidebarWidth).toBe(SIDEBAR_MIN);

    useSettingsStore.getState().updateSettings({ sidebarWidth: 900 });
    expect(useSettingsStore.getState().sidebarWidth).toBe(SIDEBAR_MAX);

    const ratio = resolveSidebarRatio(320, 1600);
    useSettingsStore
      .getState()
      .updateSettings({ sidebarWidth: 320, sidebarRatio: ratio });
    expect(useSettingsStore.getState().sidebarRatio).toBeCloseTo(0.2, 5);
    expect(resolveProportionalSidebarWidth(ratio, 1500)).toBe(300);
  });
});
