import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { Composer } from "../src/components/Composer.tsx";
import { MessageStream } from "../src/components/MessageStream.tsx";
import { TurnRail } from "../src/components/stream/TurnRail.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import {
  INSPECTOR_COLLAPSE_BELOW,
  INSPECTOR_DEFAULT,
  INSPECTOR_DOCKED_MAIN_MIN,
  INSPECTOR_OVERLAY_BREAKPOINT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_DEFAULT_RATIO,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  THREAD_MAX_WIDTH,
  clampInspectorPreview,
  computeSplitLayout,
  resolveDefaultInspectorWidth,
  resolveInspectorDragPreview,
  resolveInspectorRelease,
  resolveSidebarRatio,
} from "../src/lib/split-layout.ts";
import { LAYOUT_WIDE_MIN, layoutModeForWidth } from "../src/lib/layout-mode.ts";

describe("3-column split-pane layout solver", () => {
  it("docks both sidebars cleanly on wide viewports with golden-ratio default inspector width", () => {
    const layout = computeSplitLayout({
      viewportWidth: 1440,
      sidebarCollapsed: false,
      sidebarWidth: SIDEBAR_DEFAULT,
      inspectorOpen: true,
      inspectorWidth: INSPECTOR_DEFAULT,
    });

    expect(layout.inspectorOverlay).toBe(false);
    expect(layout.renderedSidebarWidth).toBe(SIDEBAR_DEFAULT);
    // (1440 - 260) * 0.381966 = 450
    expect(layout.renderedInspectorWidth).toBe(
      resolveDefaultInspectorWidth(1440, SIDEBAR_DEFAULT),
    );
    expect(layout.renderedInspectorWidth).toBe(450);
    const mainWidth = 1440 - layout.renderedSidebarWidth - layout.renderedInspectorWidth;
    // Main : Inspector >= 1.618 (730 / 450 = 1.622)
    expect(mainWidth / layout.renderedInspectorWidth).toBeGreaterThanOrEqual(1.618);
    expect(layout.effectiveInspectorMax).toBe(
      1440 - SIDEBAR_DEFAULT - INSPECTOR_DOCKED_MAIN_MIN,
    );
    expect(layout.effectiveSidebarMax).toBe(SIDEBAR_MAX);
    expect(layout.inspectorExpandTarget).toBe(700);
  });

  it("scales default inspector width by golden ratio and clamps oversized saved widths", () => {
    // 1280px laptop window with 260px sidebar -> contentBudget = 1020 -> golden inspector = 389px, main = 631px
    const laptop = computeSplitLayout({
      viewportWidth: 1280,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      inspectorOpen: true,
      inspectorWidth: INSPECTOR_DEFAULT,
    });
    expect(laptop.inspectorOverlay).toBe(false);
    expect(laptop.renderedInspectorWidth).toBe(389);
    const laptopMain = 1280 - laptop.renderedSidebarWidth - laptop.renderedInspectorWidth;
    expect(laptopMain).toBe(631);
    expect(laptopMain / laptop.renderedInspectorWidth).toBeGreaterThanOrEqual(1.618);

    // Oversized custom saved width gets clamped so center keeps INSPECTOR_DOCKED_MAIN_MIN (480px)
    const clamped = computeSplitLayout({
      viewportWidth: 1320,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      inspectorOpen: true,
      inspectorWidth: 760,
    });
    expect(clamped.inspectorOverlay).toBe(false);
    expect(clamped.effectiveInspectorMax).toBe(
      1320 - 260 - INSPECTOR_DOCKED_MAIN_MIN,
    );
    expect(clamped.renderedInspectorWidth).toBe(580);
    expect(
      1320 - clamped.renderedSidebarWidth - clamped.renderedInspectorWidth,
    ).toBe(INSPECTOR_DOCKED_MAIN_MIN);
    expect(clamped.inspectorExpandTarget).toBeNull();
  });

  it("docks at INSPECTOR_MIN when the golden share is too narrow", () => {
    // 1200px wide with 260px sidebar -> contentBudget = 940 -> 940 * 0.382 = 359 < 380 (INSPECTOR_MIN)
    const withSidebar = computeSplitLayout({
      viewportWidth: 1200,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      inspectorOpen: true,
      inspectorWidth: INSPECTOR_DEFAULT,
    });
    expect(withSidebar.inspectorOverlay).toBe(false);
    expect(withSidebar.renderedInspectorWidth).toBe(INSPECTOR_MIN);

    // Collapsing left sidebar frees 1200px contentBudget -> golden inspector = 458px, main = 742px
    const withoutSidebar = computeSplitLayout({
      viewportWidth: 1200,
      sidebarCollapsed: true,
      sidebarWidth: 260,
      inspectorOpen: true,
      inspectorWidth: INSPECTOR_DEFAULT,
    });
    expect(withoutSidebar.inspectorOverlay).toBe(false);
    expect(withoutSidebar.renderedInspectorWidth).toBe(458);
    expect(
      (1200 - withoutSidebar.renderedInspectorWidth) /
        withoutSidebar.renderedInspectorWidth,
    ).toBeGreaterThanOrEqual(1.618);
  });

  it("never docks the inspector outside the wide tier (< LAYOUT_WIDE_MIN), even with the sidebar collapsed", () => {
    expect(INSPECTOR_OVERLAY_BREAKPOINT).toBe(LAYOUT_WIDE_MIN);
    for (const viewportWidth of [390, 699, 700, 920, 1023]) {
      const layout = computeSplitLayout({
        viewportWidth,
        sidebarCollapsed: true,
        sidebarWidth: 260,
        inspectorOpen: true,
        inspectorWidth: INSPECTOR_DEFAULT,
      });
      expect(layoutModeForWidth(viewportWidth)).not.toBe("wide");
      expect(layout.inspectorOverlay).toBe(true);
      expect(layout.inspectorExpandTarget).toBeNull();
    }
  });

  it("docks the inspector from the first wide width (1024) when the content budget allows", () => {
    const layout = computeSplitLayout({
      viewportWidth: LAYOUT_WIDE_MIN,
      sidebarCollapsed: true,
      sidebarWidth: 260,
      inspectorOpen: true,
      inspectorWidth: INSPECTOR_DEFAULT,
    });
    expect(layoutModeForWidth(LAYOUT_WIDE_MIN)).toBe("wide");
    expect(layout.inspectorOverlay).toBe(false);
    expect(layout.renderedInspectorWidth).toBeGreaterThanOrEqual(INSPECTOR_MIN);
    expect(LAYOUT_WIDE_MIN - layout.renderedInspectorWidth).toBeGreaterThanOrEqual(
      INSPECTOR_DOCKED_MAIN_MIN,
    );
  });

  it("keeps the chat column usable at every width and restores the saved panel width when widened", () => {
    const solve = (viewportWidth: number) =>
      computeSplitLayout({
        viewportWidth,
        sidebarCollapsed: false,
        sidebarWidth: SIDEBAR_MAX,
        inspectorOpen: true,
        inspectorWidth: 700,
      });
    // 840 (desktop minimum) is `medium`: the panel is a closable drawer, not a column.
    expect(solve(840).inspectorOverlay).toBe(true);
    for (const viewportWidth of [1024, 1280, 1920]) {
      const layout = solve(viewportWidth);
      expect(layout.inspectorOverlay).toBe(false);
      expect(layout.renderedInspectorWidth).toBeGreaterThanOrEqual(INSPECTOR_MIN);
      expect(
        viewportWidth - layout.renderedSidebarWidth - layout.renderedInspectorWidth,
      ).toBeGreaterThanOrEqual(360);
    }
    expect(solve(1024).renderedInspectorWidth).toBe(INSPECTOR_MIN);
    expect(solve(1024).renderedSidebarWidth).toBe(SIDEBAR_MIN);
    expect(solve(1920).renderedInspectorWidth).toBe(700);
  });

  it("limits left sidebar max width when inspector is open and docked", () => {
    const layout = computeSplitLayout({
      viewportWidth: 1280,
      sidebarCollapsed: false,
      sidebarWidth: 260,
      inspectorOpen: true,
      inspectorWidth: 460,
    });
    expect(layout.inspectorOverlay).toBe(false);
    expect(layout.effectiveSidebarMax).toBe(
      1280 - 460 - INSPECTOR_DOCKED_MAIN_MIN,
    );
    expect(layout.effectiveSidebarMax).toBe(340);
    expect(layout.renderedSidebarWidth).toBe(260);
    expect(layout.effectiveSidebarMax).toBeGreaterThanOrEqual(SIDEBAR_MIN);
  });

  it("scales left sidebar synchronously with viewportWidth via sidebarRatio and clamps to [200, 400]", () => {
    const widths = [920, 1100, 1300, 1440, 1728, 2200].map(
      (vw) =>
        computeSplitLayout({
          viewportWidth: vw,
          sidebarCollapsed: false,
          sidebarWidth: SIDEBAR_DEFAULT,
          sidebarRatio: SIDEBAR_DEFAULT_RATIO,
          inspectorOpen: false,
          inspectorWidth: INSPECTOR_DEFAULT,
        }).renderedSidebarWidth,
    );

    expect(widths).toEqual([
      SIDEBAR_MIN, // 920 * 0.2 = 184 -> clamped to 200
      220, // 1100 * 0.2
      260, // 1300 * 0.2 (SIDEBAR_DEFAULT)
      288, // 1440 * 0.2
      346, // round(1728 * 0.2)
      SIDEBAR_MAX, // 2200 * 0.2 = 440 -> clamped to 400
    ]);

    // Custom dragged width (e.g. 360px on a 1440px window = 25%) scales proportionally on resize without jumping on release
    const customRatio = resolveSidebarRatio(360, 1440);
    expect(
      computeSplitLayout({
        viewportWidth: 1440,
        sidebarCollapsed: false,
        sidebarWidth: 360,
        sidebarRatio: customRatio,
        inspectorOpen: false,
        inspectorWidth: INSPECTOR_DEFAULT,
      }).renderedSidebarWidth,
    ).toBe(360);
    expect(
      computeSplitLayout({
        viewportWidth: 1200,
        sidebarCollapsed: false,
        sidebarWidth: 360,
        sidebarRatio: customRatio,
        inspectorOpen: false,
        inspectorWidth: INSPECTOR_DEFAULT,
      }).renderedSidebarWidth,
    ).toBe(300);
  });
});

describe("inspector drag preview & release clamping", () => {
  it("hard-stops preview width to [INSPECTOR_MIN, max] without jumping below collapse threshold", () => {
    expect(resolveInspectorDragPreview(180, 800)).toEqual({
      width: INSPECTOR_MIN,
      willCollapse: true,
    });
    expect(resolveInspectorDragPreview(INSPECTOR_COLLAPSE_BELOW - 1, 800)).toEqual({
      width: INSPECTOR_MIN,
      willCollapse: true,
    });
    expect(resolveInspectorDragPreview(INSPECTOR_COLLAPSE_BELOW, 800)).toEqual({
      width: INSPECTOR_MIN,
      willCollapse: false,
    });
    expect(resolveInspectorDragPreview(620, 800)).toEqual({
      width: 620,
      willCollapse: false,
    });
    expect(resolveInspectorDragPreview(1100, 700)).toEqual({
      width: 700,
      willCollapse: false,
    });
  });

  it("collapses on release below INSPECTOR_COLLAPSE_BELOW and clamps otherwise", () => {
    expect(resolveInspectorRelease(200, 800)).toBeNull();
    expect(resolveInspectorRelease(239, 800)).toBeNull();
    expect(resolveInspectorRelease(240, 800)).toBe(INSPECTOR_MIN);
    expect(resolveInspectorRelease(300, 800)).toBe(INSPECTOR_MIN);
    expect(resolveInspectorRelease(580, 800)).toBe(580);
    expect(resolveInspectorRelease(950, 720)).toBe(720);
    expect(clampInspectorPreview(1000, INSPECTOR_MAX)).toBe(INSPECTOR_MAX);
  });
});

describe("responsive full-width thread column & compact gutters", () => {
  it("aligns MessageStream and Composer on mira-thread-gutter + mira-thread-col capped at 1200px", () => {
    expect(THREAD_MAX_WIDTH).toBe(1200);

    const streamHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(MessageStream)),
    );
    expect(streamHtml).toContain("mira-thread-gutter");
    expect(streamHtml).toContain("mira-thread-col");
    expect(streamHtml).not.toContain("max-w-[840px]");
    expect(streamHtml).not.toContain("lg:px-12");

    const composerHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(Composer)),
    );
    expect(composerHtml).toContain("mira-thread-gutter");
    expect(composerHtml).toContain("mira-thread-col");
    expect(composerHtml).not.toContain("max-w-[840px]");
    expect(composerHtml).not.toContain("lg:px-12");

    const railHtml = renderToStaticMarkup(
      createElement(TurnRail, {
        turns: [
          { turnIndex: 0, messageId: "u1", messageIndex: 0, preview: "One" },
          { turnIndex: 1, messageId: "u2", messageIndex: 2, preview: "Two" },
        ],
        activeTurnIndex: 0,
        onSelectTurn: () => {},
      }),
    );
    expect(railHtml).toContain("mira-turn-rail-host");
  });
});
