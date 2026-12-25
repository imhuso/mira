import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { Button } from "../src/components/ui/button.tsx";
import { IconButton } from "../src/components/ui/icon-button.tsx";
import { SegmentedControl } from "../src/components/ui/segmented-control.tsx";
import { CodeSkeleton, ListSkeleton } from "../src/components/ui/skeleton.tsx";
import { Toaster } from "../src/components/ui/toast.tsx";
import { Kbd, Tooltip } from "../src/components/ui/tooltip.tsx";
import { toast, useToastStore } from "../src/store/toast-store.ts";

describe("refined UI primitives", () => {
  it("renders SegmentedControl options, counts, and aria-pressed state", () => {
    const html = renderToStaticMarkup(
      createElement(SegmentedControl, {
        ariaLabel: "Filter plugins",
        value: "enabled",
        onValueChange: vi.fn(),
        options: [
          { value: "all", label: "All", count: 6 },
          { value: "enabled", label: "Enabled", count: 4 },
        ],
      }),
    );
    expect(html).toContain('aria-label="Filter plugins"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Enabled");
    expect(html).toContain("4");
  });

  it("supports both inline and keycap Kbd variants", () => {
    const inlineHtml = renderToStaticMarkup(createElement(Kbd, null, "⌘K"));
    const capHtml = renderToStaticMarkup(
      createElement(Kbd, { variant: "cap" }, "⌘O"),
    );
    expect(inlineHtml).toContain("⌘K");
    expect(capHtml).toContain("⌘O");
    expect(capHtml).toContain("border");
  });

  it("applies token shadow, focus-visible ring, and tactile press feedback on Button without raw palette classes", () => {
    const secondaryHtml = renderToStaticMarkup(
      createElement(Button, { variant: "secondary" }, "Cancel"),
    );
    const dangerHtml = renderToStaticMarkup(
      createElement(Button, { variant: "danger" }, "Delete"),
    );
    expect(secondaryHtml).toContain("shadow-[var(--shadow-control)]");
    expect(secondaryHtml).toContain("focus-visible:ring-2");
    expect(secondaryHtml).toContain("active:scale-[0.985]");
    expect(dangerHtml).not.toContain("text-white");
    expect(dangerHtml).toContain("text-[var(--avatar-fg)]");
  });

  it("keeps IconButton square when size='sm' is passed and renders standalone Tooltip safely", () => {
    const iconSmHtml = renderToStaticMarkup(
      createElement(IconButton, { label: "Dismiss", size: "sm" }, "×"),
    );
    expect(iconSmHtml).toContain("size-6");
    expect(iconSmHtml).not.toContain("px-2.5");

    const tooltipHtml = renderToStaticMarkup(
      createElement(
        Tooltip,
        { content: "Helpful hint" },
        createElement("button", { type: "button" }, "Trigger"),
      ),
    );
    expect(tooltipHtml).toContain("Trigger");
  });

  it("renders anti-flicker CodeSkeleton, ListSkeleton, and unified Toaster stack", () => {
    const codeSkel = renderToStaticMarkup(
      createElement(CodeSkeleton, { lines: 4 }),
    );
    const listSkel = renderToStaticMarkup(
      createElement(ListSkeleton, { rows: 3 }),
    );
    expect(codeSkel).toContain('aria-busy="true"');
    expect(listSkel).toContain('aria-busy="true"');

    useToastStore.setState({ items: [] });
    expect(renderToStaticMarkup(createElement(Toaster))).toBe("");

    toast.success("Copied to clipboard", { id: "copy-test" });
    expect(useToastStore.getState().items).toHaveLength(1);
    const toastHtml = renderToStaticMarkup(
      createElement(Toaster, { items: useToastStore.getState().items }),
    );
    expect(toastHtml).toContain("Copied to clipboard");
    expect(toastHtml).toContain("ui-menu-surface");
    useToastStore.setState({ items: [] });
  });
});
