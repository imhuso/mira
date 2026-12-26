import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { parseModelRefString } from "../src/lib/turn-metrics.ts";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import type { ChatMessage } from "../src/store/session-store.ts";

describe("assistant footer model display", () => {
  it("always renders the actual model in the assistant message footer even without routed servedModel", () => {
    const message: ChatMessage = {
      id: "msg-108-1",
      role: "assistant",
      text: "Done.",
      thinking: "",
      toolCalls: [],
      changedFiles: [],
      status: "done",
      timestamp: 1_700_000_000_000,
    };

    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(MessageBody, {
          message,
          textSizeClass: "text-[14px]",
          hasPendingApproval: false,
          isLastAssistant: true,
          hasAvailableModel: true,
          supportsRewind: false,
          showTurnMetrics: false,
          modelInfo: {
            id: "devin/swe-2-1",
            provider: "magpie",
            name: "SWE-2.1",
          },
        }),
      ),
    );

    expect(html).toContain('data-testid="assistant-footer-model"');
    expect(html).toContain("SWE-2.1");
    // Direct model (not routed) must NOT render "本轮实际应答"
    expect(html).not.toContain("本轮实际应答");
  });

  it("parses model refs with and without a provider", () => {
    expect(parseModelRefString("magpie/devin/swe-2-1")).toEqual({ provider: "magpie", id: "devin/swe-2-1" });
    expect(parseModelRefString("gpt-5-mini")).toEqual({ id: "gpt-5-mini" });
  });
});
