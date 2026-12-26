import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";

const layout = vi.hoisted(() => ({
  mode: "wide" as "wide" | "medium" | "compact",
  coarse: false,
}));

vi.mock("../src/lib/layout-mode.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/layout-mode.ts")>();
  return {
    ...actual,
    useLayoutMode: () => layout.mode,
    useIsCoarsePointer: () => layout.coarse,
  };
});

const { ThinkingEffortPanelBody } = await import(
  "../src/components/models/ThinkingEffortPanelBody.tsx"
);
const { ThinkingEffortPicker } = await import("../src/components/ThinkingEffortPicker.tsx");
const { UnifiedModelEffortControl } = await import(
  "../src/components/UnifiedModelEffortControl.tsx"
);

const noop = () => {};

describe("ThinkingEffortPanelBody", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("renders the slider at the active level with a model jump button", () => {
    const html = renderToStaticMarkup(
      createElement(ThinkingEffortPanelBody, {
        levels: ["low", "medium", "high"],
        activeLevel: "medium",
        modelDisplayName: "Test Model",
        onOpenModelPicker: noop,
        onCommitIndex: noop,
      }),
    );
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain('aria-valuemax="2"');
    expect(html).toContain("Test Model");
    expect(html).toContain("<button");
    // Desktop card keeps the small type scale.
    expect(html).toContain("text-[13px]");
    expect(html).not.toContain("text-[15px]");
  });

  it("renders a static model label without a jump handler and grows in compact layout", () => {
    const html = renderToStaticMarkup(
      createElement(ThinkingEffortPanelBody, {
        levels: ["low", "high"],
        activeLevel: "high",
        modelDisplayName: "Test Model",
        onCommitIndex: noop,
        compactLayout: true,
      }),
    );
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain("Test Model");
    expect(html).not.toContain("<button");
    expect(html).toContain("text-[15px]");
  });

  it("gives the slider a coarse-pointer hit area via touch-target", () => {
    const html = renderToStaticMarkup(
      createElement(ThinkingEffortPanelBody, {
        levels: ["low", "high"],
        activeLevel: "low",
        onCommitIndex: noop,
      }),
    );
    expect(html).toMatch(/role="slider"[^>]*class="[^"]*touch-target[^"]*h-7/);
  });
});

describe("ThinkingEffortPicker layout forms", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    layout.mode = "wide";
    layout.coarse = false;
  });

  const render = () =>
    renderToStaticMarkup(
      createElement(ThinkingEffortPicker, {
        triggerVariant: "select",
        allowFallbackLevels: true,
        modelRef: null,
        value: "medium",
        onChange: noop,
      }),
    );

  it("uses an anchored popover trigger on desktop", () => {
    const html = render();
    expect(html).toContain('data-testid="thinking-effort-trigger"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('data-effort-form="popover"');
    expect(html).not.toContain("touch-target");
  });

  it("opens a bottom sheet in compact layout and enlarges the trigger on coarse pointer", () => {
    layout.mode = "compact";
    layout.coarse = true;
    const html = render();
    expect(html).toContain('data-testid="thinking-effort-trigger"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('data-effort-form="sheet"');
    expect(html).not.toContain("aria-controls");
    expect(html).toContain("touch-target");
  });

  it("stretches UnifiedModelEffortControl to full width in compact layout", () => {
    const props = {
      value: null,
      onModelChange: noop,
      onEffortChange: noop,
    };
    const wide = renderToStaticMarkup(createElement(UnifiedModelEffortControl, props));
    expect(wide).toContain("w-[296px]");
    layout.mode = "compact";
    const compact = renderToStaticMarkup(createElement(UnifiedModelEffortControl, props));
    expect(compact).not.toContain("w-[296px]");
    expect(compact).toContain("w-full");
  });
});
