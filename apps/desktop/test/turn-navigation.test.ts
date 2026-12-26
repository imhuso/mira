import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { TurnRail } from "../src/components/stream/TurnRail.tsx";
import {
  computeVisibleTurnDots,
  extractTurnAnchors,
  resolveActiveTurnIndex,
  summarizeTurnPrompt,
} from "../src/lib/turn-navigation.ts";
import type { ChatMessage } from "../src/store/session-store.ts";

function makeMsg(
  id: string,
  role: "user" | "assistant",
  text: string,
): ChatMessage {
  return {
    id,
    role,
    text,
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp: 1_700_000_000_000,
    hasEvent: true,
  };
}

describe("turn-navigation", () => {
  it("extracts ordered user turn anchors and sanitizes multi-line previews", () => {
    const messages: ChatMessage[] = [
      makeMsg("u1", "user", "  归档挪到那里了？\n顺便看看侧栏  "),
      makeMsg("a1", "assistant", "挪到了设置与命令面板。"),
      makeMsg("u2", "user", "太隐秘了。可以在主界面上有一个按钮，点击后通过弹窗列出来？"),
      makeMsg("a2", "assistant", "已放在左下角。"),
      makeMsg("u3", "user", "A".repeat(80)),
    ];

    const turns = extractTurnAnchors(messages);
    expect(turns).toHaveLength(3);
    expect(turns[0]).toEqual({
      turnIndex: 0,
      messageIndex: 0,
      messageId: "u1",
      preview: "归档挪到那里了？ 顺便看看侧栏",
    });
    expect(turns[1]?.turnIndex).toBe(1);
    expect(turns[1]?.messageIndex).toBe(2);
    expect(turns[2]?.turnIndex).toBe(2);
    expect(turns[2]?.messageIndex).toBe(4);
    expect(turns[2]?.preview.endsWith("…")).toBe(true);
    expect(summarizeTurnPrompt("   \n\t  ")).toBe("");
  });

  it("resolves active turn across top, reading line, bottom snap, and non-scrollable viewports", () => {
    const offsets = [0, 320, 780, 1250, 1520, 1740];

    // Empty & single turn
    expect(
      resolveActiveTurnIndex({
        turnOffsets: [],
        scrollTop: 0,
        clientHeight: 800,
        scrollHeight: 800,
      }),
    ).toBe(-1);
    expect(
      resolveActiveTurnIndex({
        turnOffsets: [0],
        scrollTop: 0,
        clientHeight: 800,
        scrollHeight: 1200,
      }),
    ).toBe(0);

    // Entire multi-turn thread fits without scrolling -> highlights latest turn
    expect(
      resolveActiveTurnIndex({
        turnOffsets: [0, 180, 360],
        scrollTop: 0,
        clientHeight: 800,
        scrollHeight: 800,
      }),
    ).toBe(2);

    // Scrolled to very top -> first turn
    expect(
      resolveActiveTurnIndex({
        turnOffsets: offsets,
        scrollTop: 0,
        clientHeight: 800,
        scrollHeight: 2000,
      }),
    ).toBe(0);

    // Middle scroll: scrollTop=600, anchorY = 600 + 800*0.35 = 880 -> turn #2 (offset 780)
    expect(
      resolveActiveTurnIndex({
        turnOffsets: offsets,
        scrollTop: 600,
        clientHeight: 800,
        scrollHeight: 2000,
      }),
    ).toBe(2);

    // Scrolled to bottom (maxScroll = 1200, scrollTop = 1190) -> highlights last turn (#5)
    // even when multiple short turns fit near the bottom of the viewport
    expect(
      resolveActiveTurnIndex({
        turnOffsets: offsets,
        scrollTop: 1190,
        clientHeight: 800,
        scrollHeight: 2000,
      }),
    ).toBe(5);
  });

  it("applies sliding window and edge dot scaling when turns exceed maxVisible", () => {
    const manyMessages: ChatMessage[] = [];
    for (let i = 0; i < 20; i++) {
      manyMessages.push(makeMsg(`u-${i}`, "user", `Prompt ${i + 1}`));
      manyMessages.push(makeMsg(`a-${i}`, "assistant", `Reply ${i + 1}`));
    }
    const turns = extractTurnAnchors(manyMessages);
    expect(turns).toHaveLength(20);

    // Middle active turn (index 10) with window of 9 -> [6..14], both edges scaled down
    const midWindow = computeVisibleTurnDots(turns, 10, 9);
    expect(midWindow).toHaveLength(9);
    expect(midWindow[0]?.turn.turnIndex).toBe(6);
    expect(midWindow[0]?.scale).toBe("xs");
    expect(midWindow[1]?.scale).toBe("sm");
    expect(midWindow[4]?.turn.turnIndex).toBe(10);
    expect(midWindow[4]?.active).toBe(true);
    expect(midWindow[4]?.scale).toBe("md");
    expect(midWindow[7]?.scale).toBe("sm");
    expect(midWindow[8]?.turn.turnIndex).toBe(14);
    expect(midWindow[8]?.scale).toBe("xs");

    // At very bottom (index 19) -> top edge scaled, bottom edge active at normal scale
    const endWindow = computeVisibleTurnDots(turns, 19, 9);
    expect(endWindow[0]?.turn.turnIndex).toBe(11);
    expect(endWindow[0]?.scale).toBe("xs");
    expect(endWindow[8]?.turn.turnIndex).toBe(19);
    expect(endWindow[8]?.active).toBe(true);
    expect(endWindow[8]?.scale).toBe("md");
  });

  it("hides TurnRail for < 2 turns and renders accessible turn buttons for >= 2 turns", () => {
    const single = extractTurnAnchors([makeMsg("u1", "user", "Only one")]);
    expect(
      renderToStaticMarkup(
        createElement(TurnRail, {
          turns: single,
          activeTurnIndex: 0,
          onSelectTurn: () => {},
        }),
      ),
    ).toBe("");

    const multi = extractTurnAnchors([
      makeMsg("u1", "user", "First question"),
      makeMsg("a1", "assistant", "First answer"),
      makeMsg("u2", "user", "Second question"),
      makeMsg("a2", "assistant", "Second answer"),
    ]);
    const html = renderToStaticMarkup(
      createElement(TurnRail, {
        turns: multi,
        activeTurnIndex: 1,
        onSelectTurn: () => {},
      }),
    );
    expect(html).toContain('data-turn-index="0"');
    expect(html).toContain('data-turn-index="1"');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain("mira-turn-active-bead");
    // Slot 1 active bead centered at 1 * 10 + (10 - 5.5) / 2 = 12.25px
    expect(html).toContain("translate3d(-50%, 12.25px, 0)");
  });
});
