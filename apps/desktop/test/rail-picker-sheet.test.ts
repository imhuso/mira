import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayoutMode } from "../src/lib/layout-mode.ts";

// SSR always resolves `wide` / fine pointer; drive the tier explicitly instead.
const layout = vi.hoisted(() => ({
  mode: "wide" as LayoutMode,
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

// Radix portals render nothing under SSR; render the sheet container inline instead.
vi.mock("../src/components/ui/adaptive-panel.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/ui/adaptive-panel.tsx")>();
  return {
    ...actual,
    AdaptivePanel: (props: {
      open: boolean;
      ariaLabel: string;
      detent?: string;
      children: React.ReactNode;
    }) =>
      props.open
        ? React.createElement(
            "div",
            {
              "data-mock-adaptive-panel": "",
              "data-detent": props.detent ?? "large",
              "aria-label": props.ariaLabel,
            },
            props.children,
          )
        : null,
  };
});

const { RailPicker, RailPickerPanel } = await import(
  "../src/components/models/picker/RailPicker.tsx"
);
const { buildModelRailDescriptors, buildPickItems, buildPickSections } = await import(
  "../src/components/models/picker/model-layout.ts"
);
const { TooltipProvider } = await import("../src/components/ui/tooltip.tsx");
const { DEMO_MODEL_ENTRIES, DEMO_PROVIDERS } = await import("../src/dev/fixtures.ts");
await import("../src/i18n/index.ts");
type PickRail = import("../src/components/models/picker/types.ts").PickRail;
type PickItem = import("../src/components/models/picker/types.ts").PickItem;

const LABELS = {
  freeKeyword: "免费",
  visionKeyword: "识图",
  toolsKeyword: "工具",
  thinkingKeyword: "思考",
} as Parameters<typeof buildPickItems>[2];

function fixture() {
  const providers = new Map(DEMO_PROVIDERS.map((p) => [p.id, p]));
  const items = buildPickItems(DEMO_MODEL_ENTRIES, providers, LABELS);
  const sections = buildPickSections(items);
  const rails: PickRail[] = buildModelRailDescriptors(items, sections, {
    all: "All",
    free: "Free",
  }).map((d) => ({
    key: d.key,
    label: d.label,
    depth: d.depth,
    icon: React.createElement("span"),
    ...(d.kind === "free" ? { filter: (m: PickItem) => m.free } : {}),
    ...(d.sectionKey ? { sections: [d.sectionKey] } : {}),
  }));
  return { items, sections, rails };
}

function renderPicker(open: boolean, extra: Record<string, unknown> = {}): string {
  const { items, sections, rails } = fixture();
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(RailPicker, {
        open,
        onOpenChange: () => {},
        value: "",
        onChange: () => {},
        items,
        sections,
        rails,
        trigger: React.createElement("button", { type: "button", id: "trig" }, "Model"),
        placeholder: "Filter models",
        ...extra,
      }),
    ),
  );
}

function renderPanel(props: Record<string, unknown>): string {
  const { items, sections, rails } = fixture();
  return renderToStaticMarkup(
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
        placeholder: "Filter models",
        ...props,
      }),
    ),
  );
}

afterEach(() => {
  layout.mode = "wide";
  layout.coarse = false;
});

describe("RailPicker compact bottom sheet", () => {
  it("compact: renders the panel in a large-detent sheet with filter chips instead of the rail", () => {
    layout.mode = "compact";
    layout.coarse = true;
    const html = renderPicker(true, {
      sheetFooter: React.createElement("div", { id: "effort-slot" }, "effort"),
      sheetLabel: "Select model",
    });
    expect(html).toContain("data-mock-adaptive-panel");
    expect(html).toContain('data-detent="large"');
    expect(html).toContain('aria-label="Select model"');
    expect(html).toContain("data-rail-picker-sheet");
    expect(html).toContain("data-rail-chips");
    // No fixed-width left rail column and no popover height formula.
    expect(html).not.toContain("w-[130px]");
    expect(html).not.toContain("--radix-popover-content-available-height");
    // Compact rows (PickerRow compactLayout) and the sheet-only footer slot.
    expect(html).toContain("h-12");
    expect(html).toContain('id="effort-slot"');
    // Trigger stays outside the sheet and exposes dialog semantics.
    expect(html.indexOf('id="trig"')).toBeLessThan(html.indexOf("data-mock-adaptive-panel"));
    expect(html).toMatch(
      /<button[^>]*aria-haspopup="dialog"[^>]*id="trig"|<button[^>]*id="trig"[^>]*aria-haspopup="dialog"/,
    );
    expect(html).toContain('aria-expanded="true"');
  });

  it("compact closed: only the trigger is rendered", () => {
    layout.mode = "compact";
    const html = renderPicker(false);
    expect(html).toContain('id="trig"');
    expect(html).toContain('data-state="closed"');
    expect(html).not.toContain("data-mock-adaptive-panel");
  });

  it("desktop: keeps the popover trigger and never mounts the sheet", () => {
    layout.mode = "wide";
    const html = renderPicker(false, {
      sheetFooter: React.createElement("div", { id: "effort-slot" }),
    });
    expect(html).toContain('id="trig"');
    expect(html).not.toContain("data-mock-adaptive-panel");
    expect(html).not.toContain("effort-slot");
  });
});

describe("RailPickerPanel layout variants", () => {
  it("popover layout keeps the left rail, autofocus and 13px search input", () => {
    const html = renderPanel({ layout: "popover" });
    expect(html).toContain("w-[130px]");
    expect(html).not.toContain("data-rail-chips");
    expect(html).toContain("--radix-popover-content-available-height");
    expect(html).toMatch(/<input[^>]*autofocus=""/);
    expect(html).toMatch(/<input[^>]*text-\[13px\]/);
    expect(html).not.toContain("data-rail-picker-sheet");
  });

  it("coarse pointer: search box never autofocuses and uses a 16px font", () => {
    const html = renderPanel({ layout: "popover", coarsePointer: true });
    expect(html).not.toMatch(/<input[^>]*autofocus/);
    expect(html).toMatch(/<input[^>]*text-\[16px\]/);
  });

  it("sheet layout renders one chip per rail with the same keys as the desktop rail", () => {
    const desktop = renderPanel({ layout: "popover" });
    const sheet = renderPanel({ layout: "sheet", coarsePointer: true });
    const keys = (html: string) => [...html.matchAll(/data-rail-key="([^"]+)"/g)].map((m) => m[1]);
    expect(keys(sheet)).toEqual(keys(desktop));
    expect(keys(sheet)).toContain("all");
    expect(keys(sheet)).toContain("star");
    // The "all" chip starts active.
    expect(sheet).toMatch(/aria-pressed="true"[^>]*data-rail-key="all"/);
    // Clear-search button gets the touch hit area.
    expect(sheet).toMatch(/<button[^>]*class="touch-target/);
  });
});
