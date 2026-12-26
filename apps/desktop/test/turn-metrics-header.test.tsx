// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";

describe("turn metrics card header", () => {
  beforeEach(() => {
    // Touch devices open the card on tap, which avoids hover timing.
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
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("names a routed model exactly like the message footer and keeps the turn's effort", async () => {
    render(
      <TooltipProvider>
        <MessageBody
          message={{
            id: "m-991",
            role: "assistant",
            text: "Done.",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1_700_000_000_000,
            servedModel: "mistral-vibe/deepseek-v4-1-flash-1017",
            servedModelVia: "group/deepseek-v4.1-flash",
            turnMetrics: {
              startedAt: 1_700_000_000_000,
              endedAt: 1_700_000_001_700,
              inputTokens: 206,
              outputTokens: 95,
              cacheReadTokens: 22_000,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              steps: 1,
              thinkingLevel: "high",
            },
          }}
          textSizeClass="text-[14px]"
          hasPendingApproval={false}
          isLastAssistant
          hasAvailableModel
          supportsRewind={false}
          showTurnMetrics
          modelInfo={{
            id: "group/deepseek-v4.1-flash",
            provider: "magpie",
            name: "DeepSeek V4.1 Flash",
          }}
        />
      </TooltipProvider>,
    );
    const footerName = screen
      .getByTestId("assistant-footer-model")
      .querySelector("[data-model-name]")?.textContent;
    expect(footerName).toBeTruthy();

    fireEvent.click(screen.getByTestId("turn-metrics-bar"));

    const header = (await screen.findByText(i18n.t("stream.metrics.title"))).parentElement;
    expect(header?.querySelector("[data-model-name]")?.textContent).toBe(footerName);
    expect(header?.querySelector("[data-model-effort]")?.textContent).toContain(
      i18n.t("thinkingEffort.levels.high.label"),
    );
  });

  it("shows cumulative upstream (including cache writes) with cumulative aria label when peak is absent", () => {
    render(
      <TooltipProvider>
        <MessageBody
          message={{
            id: "m-1063-bar",
            role: "assistant",
            text: "Done.",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1_700_000_000_000,
            turnMetrics: {
              startedAt: 1_700_000_000_000,
              endedAt: 1_700_000_001_000,
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadTokens: 3_000,
              cacheWriteTokens: 5_000,
              reasoningTokens: 0,
              contextTokens: 2_500,
              steps: 1,
            },
          }}
          textSizeClass="text-[14px]"
          hasPendingApproval={false}
          isLastAssistant
          hasAvailableModel
          supportsRewind={false}
          showTurnMetrics
          modelInfo={{
            id: "gemini-4-neon",
            provider: "antigravity",
            name: "Gemini 4 Neon",
            contextWindow: 1_048_576,
          }}
        />
      </TooltipProvider>,
    );

    const bar = screen.getByTestId("turn-metrics-bar");
    const upArrow = bar.querySelector(`[aria-label="${i18n.t("stream.metrics.upstreamTotal")}"]`);
    expect(upArrow).not.toBeNull();
    // 1,000 + 3,000 + 5,000 = 9,000 (includes cache writes)
    expect(upArrow?.parentElement?.textContent).toBe("↑9000");
  });
});
