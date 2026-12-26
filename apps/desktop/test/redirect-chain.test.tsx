// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import type { DirectRedirectMatch } from "../src/components/models/model-redirect-match.ts";
import { RedirectChain } from "../src/components/models/RedirectChain.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";

const match: DirectRedirectMatch = {
  rule: { from: "gateway/*", to: ["ultra/*", "antigravity/*"] },
  source: { channel: { id: "gateway" }, ref: "gateway/neon", name: "Gemini Neon", state: "available", inUse: false },
  targets: [
    {
      ref: "ultra/neon",
      name: "Gemini Neon",
      providerLabel: "Google AI Ultra",
      channel: { id: "ultra", label: "Google AI Ultra" },
      qualifier: "Google AI Ultra",
      state: "cooling",
      inUse: false,
    },
    {
      ref: "antigravity/neon",
      name: "Gemini Neon",
      providerLabel: "Antigravity",
      channel: { id: "antigravity", label: "Antigravity" },
      qualifier: "Antigravity",
      state: "available",
      inUse: true,
    },
  ],
};

function renderChain(naturalWidth: number, slotWidth: number) {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(naturalWidth);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(slotWidth);
  const { container } = render(
    <TooltipProvider>
      <RedirectChain match={match} />
    </TooltipProvider>,
  );
  return container.querySelector<HTMLElement>("[data-redirect-chain]")!;
}

describe("RedirectChain", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows every target with its channel, state and the one in use", () => {
    const chain = renderChain(300, 400);
    expect(chain.textContent).toBe(
      "→Gemini Neon· Google AI Ultra→Gemini Neon· Antigravity",
    );
    const [first, second] = within(chain).getAllByText("Gemini Neon");
    expect(first?.className).toContain("line-through");
    expect(second?.className).not.toContain("line-through");
    expect(within(second!.parentElement!).getByRole("img", { name: /使用中|In use/ })).toBeTruthy();
    expect(screen.getAllByRole("img", { name: /使用中|In use/ })).toHaveLength(1);
  });

  it("shows the target in use and +N when the chain does not fit", () => {
    const chain = renderChain(300, 150);
    const visible = chain.querySelector(":scope > :not([aria-hidden])");
    expect(visible?.textContent).toBe("→Gemini Neon· Antigravity+1");
  });
});
