// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ModelHealthEntriesPanel } from "../src/components/models/ModelHealthEntriesPanel.tsx";
import { findModelHealthEntry } from "../src/components/models/model-health-format.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useSessionStore } from "../src/store/session-store.ts";
import type { DesktopModelHealthEntry } from "../src/store/session/types.ts";
import { useToastStore } from "../src/store/toast-store.ts";

const now = 1_800_000_000_000;

function modelEntry(
  overrides: Partial<DesktopModelHealthEntry> = {},
): DesktopModelHealthEntry {
  return {
    key: "antigravity/gemini-pro",
    scope: "model",
    provider: "antigravity",
    modelId: "gemini-pro",
    kind: "rate-limit",
    state: "cooling",
    reason: "429 Too Many Requests",
    since: now - 10_000,
    until: now + 60_000,
    consecutiveFailures: 2,
    ...overrides,
  };
}

function providerEntry(
  overrides: Partial<DesktopModelHealthEntry> = {},
): DesktopModelHealthEntry {
  return {
    key: "openai",
    scope: "provider",
    provider: "openai",
    kind: "quota-exhausted",
    state: "cooling",
    reason: "quota exhausted",
    since: now - 10_000,
    until: now + 120_000,
    consecutiveFailures: 1,
    ...overrides,
  };
}

describe("findModelHealthEntry", () => {
  it("prefers the exact model entry over its provider entry", () => {
    const model = modelEntry();
    const provider = providerEntry({ provider: "antigravity", key: "antigravity" });
    expect(findModelHealthEntry([provider, model], "antigravity", "gemini-pro")).toBe(model);
  });

  it("falls back to the provider entry when the model itself has none", () => {
    const provider = providerEntry({ provider: "antigravity", key: "antigravity" });
    expect(findModelHealthEntry([provider], "antigravity", "gemini-pro")).toBe(provider);
  });
});

describe("ModelHealthEntriesPanel", () => {
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn();
    useToastStore.setState({ items: [] });
  });
  afterEach(() => cleanup());

  it("offers probing for models and cooling channels but not paused channels", async () => {
    const probeModelHealth = vi.fn(async () => ({ ok: true, latencyMs: 120 }));
    const clearModelHealth = vi.fn(async () => {});
    useSessionStore.setState({
      modelHealthEntries: [
        modelEntry(),
        providerEntry({ provider: "antigravity", key: "antigravity" }),
      ],
      probeModelHealth,
      clearModelHealth,
    } as never);

    render(
      <TooltipProvider>
        <ModelHealthEntriesPanel
          entries={[
            modelEntry(),
            providerEntry(),
            providerEntry({ key: "paused", provider: "paused", kind: "manual-pause", state: "paused" }),
          ]}
          showHeader
        />
      </TooltipProvider>,
    );

    const probeButtons = screen.getAllByRole("button", {
      name: /Probe again|重新探测/,
    });
    expect(probeButtons).toHaveLength(2);

    fireEvent.click(probeButtons[1]!);

    expect(probeModelHealth).toHaveBeenCalledWith("openai");
    await waitFor(() => {
      const items = useToastStore.getState().items;
      expect(items).toHaveLength(1);
      expect(items[0]!.tone).toBe("success");
      expect(items[0]!.message).toContain("openai");
    });
  });

  it("reports a failed probe as an error toast with the humanized reason", async () => {
    const probeModelHealth = vi.fn(async () => ({
      ok: false,
      error: "429 Too Many Requests",
    }));
    useSessionStore.setState({
      modelHealthEntries: [modelEntry()],
      probeModelHealth,
      clearModelHealth: vi.fn(async () => {}),
    } as never);

    render(
      <TooltipProvider>
        <ModelHealthEntriesPanel entries={[modelEntry()]} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Probe again|重新探测/ }));

    await waitFor(() => {
      const items = useToastStore.getState().items;
      expect(items).toHaveLength(1);
      expect(items[0]!.tone).toBe("error");
      expect(items[0]!.message).toContain("antigravity/gemini-pro");
    });
  });
});
