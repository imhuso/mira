// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import {
  ModelDisplay,
  resolveModelDisplay,
} from "../src/components/models/ModelDisplay.tsx";
import type { EnrichedModelEntry } from "../src/components/models/model-display.ts";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useSessionStore } from "../src/store/session-store.ts";

const PROVIDERS = [
  { id: "magpie", label: "Magpie", api: "openai-completions" },
  { id: "antigravity", label: "Antigravity" },
  { id: "my-relay", label: "My Relay", api: "openai-completions" },
] as const;

const ENTRIES: readonly EnrichedModelEntry[] = [
  {
    ref: "magpie/anthropic/claude-sonnet-4",
    id: "anthropic/claude-sonnet-4",
    provider: "magpie",
    providerLabel: "Magpie",
    name: "Claude Sonnet 4",
    displayName: "Claude Sonnet 4",
    owner: "anthropic",
    group: "Anthropic",
    source: "plugin",
    available: true,
  },
  {
    ref: "magpie/group/team-coder",
    id: "group/team-coder",
    provider: "magpie",
    providerLabel: "Magpie",
    name: "Team Coder",
    displayName: "Team Coder",
    group: "路由组",
    source: "plugin",
    available: true,
  },
  {
    ref: "my-relay/gpt-5-mini",
    id: "gpt-5-mini",
    provider: "my-relay",
    providerLabel: "My Relay",
    name: "GPT-5 Mini",
    displayName: "GPT-5 Mini",
    source: "manual",
    available: true,
  },
  {
    ref: "magpie/opendesign/custom-model",
    id: "opendesign/custom-model",
    provider: "magpie",
    providerLabel: "Magpie",
    name: "Custom Model",
    displayName: "Custom Model",
    owner: "opendesign",
    ownerIcon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    group: "Open Design",
    source: "plugin",
    available: true,
  },
];

describe("resolveModelDisplay", () => {
  it("leads with the provider icon by default (inline, chip, trigger) and keeps model brand icon in row mode", () => {
    const entry = ENTRIES[0]!;
    for (const mode of ["inline", "chip", "trigger"] as const) {
      const resolved = resolveModelDisplay({ mode, entry }, ENTRIES, PROVIDERS);
      expect(resolved?.name).toBe("Claude Sonnet 4");
      expect(resolved?.icon).toEqual({ kind: "brand", brand: "magpie" });
    }

    const row = resolveModelDisplay({ mode: "row", entry }, ENTRIES, PROVIDERS);
    expect(row?.name).toBe("Claude Sonnet 4");
    expect(row?.icon).toEqual({ kind: "brand", brand: "claude" });
  });

  it("renders provider icon initial tile for custom configured providers", () => {
    const entry = ENTRIES[2]!;
    const resolved = resolveModelDisplay({ mode: "inline", entry }, ENTRIES, PROVIDERS);
    expect(resolved?.icon).toEqual({
      kind: "provider",
      lookup: {
        id: "my-relay",
        label: "My Relay",
        api: "openai-completions",
        baseUrl: undefined,
      },
    });
  });

  it("uses the provider icon for wildcard redirect patterns just like exact rules", () => {
    const exact = resolveModelDisplay(
      { mode: "inline", model: "magpie/anthropic/claude-sonnet-4" },
      ENTRIES,
      PROVIDERS,
    );
    const wildcard = resolveModelDisplay(
      { mode: "inline", model: "magpie/*" },
      ENTRIES,
      PROVIDERS,
    );
    expect(exact?.icon).toEqual({ kind: "brand", brand: "magpie" });
    expect(wildcard?.icon).toEqual({ kind: "brand", brand: "magpie" });
    expect(wildcard?.isWildcard).toBe(true);
    expect(wildcard?.name).toBe("magpie/*");
  });

  it("falls back for unconfigured upstream names: ownerIcon -> upstream brand -> model brand -> cpu", () => {
    const customImg = resolveModelDisplay(
      { mode: "inline", model: "opendesign/deepseek-v4.1-flash" },
      ENTRIES,
      PROVIDERS,
    );
    expect(customImg?.icon).toEqual({
      kind: "image",
      src: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      label: "Open Design",
    });

    const cursor = resolveModelDisplay(
      { mode: "inline", model: "cursor/composer-2.5" },
      ENTRIES,
      PROVIDERS,
    );
    expect(cursor?.icon).toEqual({ kind: "brand", brand: "cursor" });

    const modelFallback = resolveModelDisplay(
      { mode: "inline", model: "unlisted-relay/deepseek-r1" },
      [],
      PROVIDERS,
    );
    expect(modelFallback?.icon).toEqual({ kind: "brand", brand: "deepseek" });

    const cpuFallback = resolveModelDisplay(
      { mode: "inline", model: "unlisted-relay/mystery-model" },
      [],
      PROVIDERS,
    );
    expect(cpuFallback?.icon).toEqual({ kind: "cpu" });
  });

  it("shows routing icon for generic routing buckets in row mode and provider icon in inline mode", () => {
    const entry = ENTRIES[1]!;
    expect(resolveModelDisplay({ mode: "row", entry }, ENTRIES, PROVIDERS)?.icon).toEqual({
      kind: "routing",
    });
    expect(resolveModelDisplay({ mode: "inline", entry }, ENTRIES, PROVIDERS)?.icon).toEqual({
      kind: "brand",
      brand: "magpie",
    });
  });

  it("parses optional :effort suffixes on model specs", () => {
    const resolved = resolveModelDisplay(
      { mode: "inline", model: "magpie/anthropic/claude-sonnet-4:high" },
      ENTRIES,
      PROVIDERS,
    );
    expect(resolved?.name).toBe("Claude Sonnet 4");
    expect(resolved?.modelRef).toBe("magpie/anthropic/claude-sonnet-4");
    expect(resolved?.effort).toBe("high");
    expect(resolved?.icon).toEqual({ kind: "brand", brand: "magpie" });
  });
});

describe("ModelDisplay rendering", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders inline, chip, row, and trigger modes with consistent structure", () => {
    useSessionStore.setState({
      modelEntries: [...ENTRIES],
      providers: [...PROVIDERS] as never,
    });

    const inline = render(<ModelDisplay model="magpie/anthropic/claude-sonnet-4" effort="high" />);
    expect(inline.container.innerHTML).toContain('data-model-display="inline"');
    expect(inline.container.innerHTML).toContain('data-model-name=""');
    expect(inline.container.innerHTML).toContain("Claude Sonnet 4");
    expect(inline.container.innerHTML).toContain('data-model-effort=""');
    inline.unmount();

    const chip = render(
      <ModelDisplay
        mode="chip"
        model="magpie/anthropic/claude-sonnet-4"
        available={false}
        qualifier="Magpie"
        inUseLabel="In use"
      />,
    );
    expect(chip.container.innerHTML).toContain('data-model-display="chip"');
    expect(chip.container.innerHTML).toContain("line-through");
    expect(chip.container.innerHTML).toContain("· Magpie");
    expect(chip.container.innerHTML).toContain('aria-label="In use"');
    chip.unmount();

    const row = render(<ModelDisplay mode="row" entry={ENTRIES[0]!} pickTitle />);
    expect(row.container.innerHTML).toContain('data-model-display="row"');
    expect(row.container.innerHTML).toContain('data-pick-title="true"');
    row.unmount();

    const trigger = render(<ModelDisplay mode="trigger" entry={ENTRIES[0]!} effort="medium" />);
    expect(trigger.container.innerHTML).toContain('data-model-display="trigger"');
    expect(trigger.container.innerHTML).toContain("Claude Sonnet 4");
    expect(trigger.container.innerHTML).toContain('data-model-effort=""');
    trigger.unmount();

    const wildcard = render(<ModelDisplay model="magpie/*" />);
    expect(wildcard.container.innerHTML).toContain("font-mono");
    expect(wildcard.container.innerHTML).toContain("magpie/*");
    wildcard.unmount();
  });

  it("opens the hover detail card when detail is enabled", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useSessionStore.setState({
      modelEntries: [...ENTRIES],
      providers: [...PROVIDERS] as never,
    });

    render(
      <TooltipProvider>
        <ModelDisplay model="magpie/anthropic/claude-sonnet-4" detail />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByText("Claude Sonnet 4"));
    const card = await screen.findByText("magpie/anthropic/claude-sonnet-4");
    expect(card.closest("[data-model-identity-card]")).toBeTruthy();
  });
});

describe("ModelFallbackNotice rendering", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders collapsed divider and expanded detail rows with ModelDisplay", () => {
    useSessionStore.setState({
      modelEntries: [
        {
          ref: "google-ai-ultra/gemini-helium",
          id: "gemini-helium",
          provider: "google-ai-ultra",
          providerLabel: "Google AI Ultra plan",
          name: "Gemini Helium",
          source: "plugin",
          available: true,
        },
        {
          ref: "antigravity/gemini-helium",
          id: "gemini-helium",
          provider: "antigravity",
          providerLabel: "Antigravity",
          name: "Gemini Helium",
          source: "plugin",
          available: true,
        },
      ],
      providers: [
        { id: "google-ai-ultra", label: "Google AI Ultra plan" },
        { id: "antigravity", label: "Antigravity" },
      ] as never,
    });

    const { container } = render(
      <TooltipProvider>
        <MessageBody
          message={{
            id: "msg-fallback-1",
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1_700_000_000_000,
            modelFallback: {
              from: "google-ai-ultra/gemini-helium",
              to: "antigravity/gemini-helium",
              reason: "global cooldown (quota-exhausted): 429",
              count: 2,
            },
          }}
          textSizeClass="text-[14px]"
          hasPendingApproval={false}
          isLastAssistant={false}
          hasAvailableModel
          supportsRewind={false}
          showTurnMetrics={false}
        />
      </TooltipProvider>,
    );

    const collapsed = container.querySelectorAll('[data-model-display="inline"]');
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]?.textContent).toContain("Gemini Helium");
    expect(collapsed[0]?.textContent).toContain("Google AI Ultra plan");
    expect(collapsed[1]?.textContent).toContain("Gemini Helium");
    expect(collapsed[1]?.textContent).toContain("Antigravity");

    fireEvent.click(screen.getByRole("button"));

    const expanded = container.querySelectorAll('dl [data-model-display="inline"]');
    expect(expanded).toHaveLength(2);
    expect(expanded[0]?.textContent).toContain("Gemini Helium");
    expect(expanded[0]?.textContent).toContain("Google AI Ultra plan");
    expect(expanded[1]?.textContent).toContain("Gemini Helium");
    expect(expanded[1]?.textContent).toContain("Antigravity");
  });

  it("omits provider qualifier in collapsed divider when from and to have different model names", () => {
    useSessionStore.setState({
      modelEntries: [
        {
          ref: "google-ai-ultra/gemini-helium",
          id: "gemini-helium",
          provider: "google-ai-ultra",
          providerLabel: "Google AI Ultra plan",
          name: "Gemini Helium",
          source: "plugin",
          available: true,
        },
        {
          ref: "antigravity/claude-opus-4",
          id: "claude-opus-4",
          provider: "antigravity",
          providerLabel: "Antigravity",
          name: "Claude Opus 4",
          source: "plugin",
          available: true,
        },
      ],
      providers: [
        { id: "google-ai-ultra", label: "Google AI Ultra plan" },
        { id: "antigravity", label: "Antigravity" },
      ] as never,
    });

    const { container } = render(
      <TooltipProvider>
        <MessageBody
          message={{
            id: "msg-fallback-2",
            role: "assistant",
            text: "",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1_700_000_000_000,
            modelFallback: {
              from: "google-ai-ultra/gemini-helium",
              to: "antigravity/claude-opus-4",
              reason: "global cooldown (quota-exhausted): 429",
              count: 1,
            },
          }}
          textSizeClass="text-[14px]"
          hasPendingApproval={false}
          isLastAssistant={false}
          hasAvailableModel
          supportsRewind={false}
          showTurnMetrics={false}
        />
      </TooltipProvider>,
    );

    const collapsed = container.querySelectorAll('[data-model-display="inline"]');
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]?.textContent).toBe("Gemini Helium");
    expect(collapsed[1]?.textContent).toBe("Claude Opus 4");
  });
});

describe("single model component guardrail", () => {
  it("forbids importing ModelIcon, ModelIdentityLabel, or ModelVendorBadge outside components/models/", () => {
    const sources = import.meta.glob<string>(
      [
        "../src/components/**/*.{ts,tsx}",
        "!../src/components/models/**",
      ],
      { query: "?raw", import: "default", eager: true },
    );
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    const offenders = Object.entries(sources)
      .filter(([, text]) => /\b(ModelIdentityLabel|ModelIcon|ModelVendorBadge)\b/.test(text))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});
