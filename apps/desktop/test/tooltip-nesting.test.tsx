// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ProviderModelRow } from "../src/components/models/ProviderModelRow.tsx";
import type { EnrichedModelEntry } from "../src/components/models/model-display.ts";
import { Tooltip, TooltipProvider } from "../src/components/ui/tooltip.tsx";

describe("Tooltip nesting prevention", () => {
  afterEach(() => {
    cleanup();
  });

  it("suppresses inner Tooltip triggers nested inside an outer Tooltip", () => {
    render(
      <TooltipProvider>
        <Tooltip content="outer tip">
          <div data-testid="outer-trigger">
            <Tooltip content="inner tip">
              <span data-testid="inner-child">inner</span>
            </Tooltip>
          </div>
        </Tooltip>
      </TooltipProvider>,
    );

    const outer = screen.getByTestId("outer-trigger");
    const inner = screen.getByTestId("inner-child");
    expect(outer.hasAttribute("data-state")).toBe(true);
    expect(inner.hasAttribute("data-state")).toBe(false);
  });

  it("keeps ProviderModelRow model tooltip and redirect badge tooltip as independent siblings", () => {
    const model: EnrichedModelEntry = {
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
      ref: "magpie/native-agy/gemini-4-neon",
      name: "Gemini 4 Neon",
      source: "plugin",
      available: true,
      providerLabel: "Magpie",
    };

    const targetEntry: EnrichedModelEntry = {
      provider: "antigravity",
      id: "gemini-4-neon",
      ref: "antigravity/gemini-4-neon",
      name: "Gemini 4 Neon",
      source: "runtime",
      available: true,
      providerLabel: "Antigravity",
    };

    render(
      <TooltipProvider>
        <ProviderModelRow
          model={model}
          isManualProvider={false}
          isActive={false}
          assignedTiers={[]}
          redirectMatch={{
            rule: { from: "magpie/native-agy/*", to: "antigravity/*" },
            source: { channel: { id: "magpie" }, ref: model.ref, name: model.name, state: "available", inUse: false },
            targets: [
              {
                ref: "antigravity/gemini-4-neon",
                name: "Gemini 4 Neon",
                providerLabel: "Antigravity",
                channel: { id: "antigravity" },
                entry: targetEntry,
                state: "available",
                inUse: true,
              },
            ],
          }}
          onUse={vi.fn()}
          onToggleTier={vi.fn()}
          onToggleEnabled={vi.fn()}
          onRemove={vi.fn()}
        />
      </TooltipProvider>,
    );

    const modelLabels = screen.getAllByText("Gemini 4 Neon");
    const nameTrigger = modelLabels[0]?.closest("[data-state]");
    const redirectTrigger = modelLabels[1]?.closest("[data-state]");

    expect(nameTrigger).toBeTruthy();
    expect(redirectTrigger).toBeTruthy();
    expect(nameTrigger).not.toBe(redirectTrigger);
    expect(nameTrigger?.contains(redirectTrigger ?? null)).toBe(false);
    expect(redirectTrigger?.contains(nameTrigger ?? null)).toBe(false);
  });

  it("hides the redirect badge for disabled models", () => {
    const model: EnrichedModelEntry = {
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
      ref: "magpie/native-agy/gemini-4-neon",
      name: "Gemini 4 Neon",
      source: "plugin",
      available: true,
      disabled: true,
      providerLabel: "Magpie",
    };

    const targetEntry: EnrichedModelEntry = {
      provider: "antigravity",
      id: "gemini-4-neon",
      ref: "antigravity/gemini-4-neon",
      name: "Gemini 4 Neon",
      source: "runtime",
      available: true,
      providerLabel: "Antigravity",
    };

    render(
      <TooltipProvider>
        <ProviderModelRow
          model={model}
          isManualProvider={false}
          isActive={false}
          assignedTiers={[]}
          redirectMatch={{
            rule: { from: "magpie/native-agy/*", to: "antigravity/*" },
            source: { channel: { id: "magpie" }, ref: model.ref, name: model.name, state: "available", inUse: false },
            targets: [
              {
                ref: "antigravity/gemini-4-neon",
                name: "Gemini 4 Neon",
                providerLabel: "Antigravity",
                channel: { id: "antigravity" },
                entry: targetEntry,
                state: "available",
                inUse: true,
              },
            ],
          }}
          onUse={vi.fn()}
          onToggleTier={vi.fn()}
          onToggleEnabled={vi.fn()}
          onRemove={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(screen.getByText(/已禁用|Disabled/)).toBeTruthy();
    expect(screen.getAllByText("Gemini 4 Neon")).toHaveLength(1);
  });
});

describe("Tooltip content event isolation", () => {
  const originalMatchMedia = window.matchMedia;

  function mockCoarsePointer(coarse: boolean) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("coarse") ? coarse : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: originalMatchMedia,
    });
    vi.useRealTimers();
  });

  it("isolates click, doubleClick, mouseDown, and contextMenu inside desktop Tooltip while preserving inner actions and DismissableLayer", async () => {
    mockCoarsePointer(false);
    const parentClick = vi.fn();
    const parentDoubleClick = vi.fn();
    const parentMouseDown = vi.fn();
    const parentContextMenu = vi.fn();
    const innerAction = vi.fn();

    render(
      <TooltipProvider delayDuration={0}>
        <button
          type="button"
          onClick={parentClick}
          onDoubleClick={parentDoubleClick}
          onMouseDown={parentMouseDown}
          onContextMenu={parentContextMenu}
        >
          <Tooltip
            rich
            delayDuration={0}
            content={
              <div data-testid="tooltip-card-body">
                <span>antigravity/gemini-4-neon</span>
                <button type="button" onClick={innerAction}>
                  copy
                </button>
              </div>
            }
          >
            <span data-testid="tooltip-trigger-label">Gemini Neon</span>
          </Tooltip>
        </button>
      </TooltipProvider>,
    );

    const triggerLabel = screen.getByTestId("tooltip-trigger-label");
    fireEvent.pointerMove(triggerLabel, { pointerType: "mouse" });

    const cardBody = await screen.findByTestId("tooltip-card-body");
    const tooltipContent = cardBody.closest("[data-state]");
    expect(tooltipContent).toBeTruthy();
    expect(tooltipContent?.className).toContain("pointer-events-auto");

    fireEvent.mouseDown(cardBody);
    fireEvent.click(cardBody);
    fireEvent.doubleClick(cardBody);
    fireEvent.contextMenu(cardBody);

    expect(parentMouseDown).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentDoubleClick).not.toHaveBeenCalled();
    expect(parentContextMenu).not.toHaveBeenCalled();

    // Inner interactive button inside the tooltip still runs without bubbling to parent button.
    fireEvent.click(screen.getByRole("button", { name: "copy" }));
    expect(innerAction).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();

    // DismissableLayer regression: after pointerDown + click inside the tooltip,
    // a single outside pointerDown still dismisses the tooltip.
    fireEvent.pointerDown(cardBody, { pointerType: "mouse", button: 0 });
    fireEvent.click(cardBody);
    // Allow DismissableLayer's setTimeout(0) registration of document pointerdown listener.
    await new Promise((resolve) => setTimeout(resolve, 10));
    fireEvent.pointerDown(document.body, { pointerType: "mouse", button: 0 });
    await waitFor(() => {
      expect(screen.queryByTestId("tooltip-card-body")).toBeNull();
    });

    // Clicking the trigger itself still triggers the parent button normally.
    fireEvent.click(triggerLabel);
    expect(parentClick).toHaveBeenCalledTimes(1);
  });

  it("isolates click, doubleClick, mouseDown, and contextMenu inside touchPopover mode", async () => {
    mockCoarsePointer(true);
    const parentClick = vi.fn();
    const parentDoubleClick = vi.fn();
    const parentMouseDown = vi.fn();
    const parentContextMenu = vi.fn();

    render(
      <TooltipProvider delayDuration={0}>
        <div
          data-testid="clickable-parent"
          onClick={parentClick}
          onDoubleClick={parentDoubleClick}
          onMouseDown={parentMouseDown}
          onContextMenu={parentContextMenu}
        >
          <Tooltip
            rich
            touchPopover
            content={
              <div data-testid="touch-popover-body">
                <span>antigravity/gemini-4-neon</span>
              </div>
            }
          >
            <button type="button" data-testid="touch-trigger">
              Gemini Neon
            </button>
          </Tooltip>
        </div>
      </TooltipProvider>,
    );

    const trigger = screen.getByTestId("touch-trigger");
    fireEvent.click(trigger);
    expect(parentClick).toHaveBeenCalledTimes(1);
    parentClick.mockClear();

    const body = await screen.findByTestId("touch-popover-body");
    const popoverContent = body.closest("[data-state]");
    expect(popoverContent).toBeTruthy();
    expect(popoverContent?.className).toContain("pointer-events-auto");

    fireEvent.mouseDown(body);
    fireEvent.click(body);
    fireEvent.doubleClick(body);
    fireEvent.contextMenu(body);

    expect(parentMouseDown).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentDoubleClick).not.toHaveBeenCalled();
    expect(parentContextMenu).not.toHaveBeenCalled();
  });
});
