import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { streamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import type { RuntimeEvent } from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { createEventMapperState, mapPiEvent, toPiModelEntry } from "../src/index.ts";

function collectText(events: readonly RuntimeEvent[]): string {
  return events
    .filter((e): e is Extract<RuntimeEvent, { readonly type: "text.delta" }> => e.type === "text.delta")
    .map((e) => e.text)
    .join("");
}

function collectThinking(events: readonly RuntimeEvent[]): string {
  return events
    .filter(
      (e): e is Extract<RuntimeEvent, { readonly type: "thinking.delta" }> =>
        e.type === "thinking.delta",
    )
    .map((e) => e.text)
    .join("");
}

function runSequence(
  rawEvents: readonly unknown[],
  logger?: { warn?: (msg: string) => void; debug?: (msg: string) => void },
): RuntimeEvent[] {
  const state = createEventMapperState();
  const out: RuntimeEvent[] = [];
  for (const ev of rawEvents) {
    out.push(...mapPiEvent(ev, state, logger));
  }
  return out;
}

describe("assistant text & thinking reconciliation", () => {
  it("emits whole text and thinking blocks delivered via start + end without deltas", () => {
    const partialThinking = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Step 1: analyze" }],
    };
    const partialBoth = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Step 1: analyze" },
        { type: "text", text: "Final answer." },
      ],
      usage: { input: 10, output: 5 },
    };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_start",
          contentIndex: 0,
          partial: partialThinking,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_end",
          contentIndex: 0,
          content: "Step 1: analyze",
          partial: partialThinking,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_start",
          contentIndex: 1,
          partial: partialBoth,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 1,
          content: "Final answer.",
          partial: partialBoth,
        },
      },
      { type: "message_end", message: partialBoth },
      { type: "agent_end" },
    ]);

    expect(collectThinking(events)).toBe("Step 1: analyze");
    expect(collectText(events)).toBe("Final answer.");
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "turn.end", reason: "done" });
  });

  it("emits head in start followed by deltas without losing or duplicating text", () => {
    const p1 = { role: "assistant", content: [{ type: "text", text: "Hello " }] };
    const p2 = { role: "assistant", content: [{ type: "text", text: "Hello world" }] };
    const p3 = { role: "assistant", content: [{ type: "text", text: "Hello world!" }] };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: p1 },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "world",
          partial: p2,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "!",
          partial: p3,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Hello world!",
          partial: p3,
        },
      },
      { type: "message_end", message: p3 },
    ]);

    expect(collectText(events)).toBe("Hello world!");
  });

  it("does not duplicate when shared mutable partial is already ahead at text_start", () => {
    // Simulate PI queuing text_start and text_delta with the SAME mutable partial object
    // that already contains the later deltas by the time text_start is mapped.
    const sharedPartial = {
      role: "assistant",
      content: [{ type: "text", text: "Part A + Part B" }],
    };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_start",
          contentIndex: 0,
          partial: sharedPartial,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "Part A",
          partial: sharedPartial,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: " + Part B",
          partial: sharedPartial,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Part A + Part B",
          partial: sharedPartial,
        },
      },
      { type: "message_end", message: sharedPartial },
    ]);

    expect(collectText(events)).toBe("Part A + Part B");
  });

  it("emits normal plain-mode deltas + end + message_end exactly once", () => {
    const empty = { role: "assistant", content: [{ type: "text", text: "" }] };
    const p1 = { role: "assistant", content: [{ type: "text", text: "foo" }] };
    const p2 = { role: "assistant", content: [{ type: "text", text: "foobar" }] };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: empty },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "foo",
          partial: p1,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "bar",
          partial: p2,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "foobar",
          partial: p2,
        },
      },
      {
        type: "message_end",
        message: { ...p2, usage: { input: 5, output: 2 } },
      },
    ]);

    expect(collectText(events)).toBe("foobar");
    expect(events.map((e) => e.type)).toEqual(["text.delta", "text.delta", "usage"]);
  });

  it("reconciles text on message_end alone and emits it before usage", () => {
    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "thought" },
            { type: "text", text: "answer" },
          ],
          usage: { input: 10, output: 4 },
        },
      },
    ]);

    expect(events.map((e) => e.type)).toEqual(["thinking.delta", "text.delta", "usage"]);
    expect(collectThinking(events)).toBe("thought");
    expect(collectText(events)).toBe("answer");
  });

  it("reconciles on done before usage and does not duplicate on subsequent message_end", () => {
    const finalMsg = {
      role: "assistant",
      content: [{ type: "text", text: "done-only text" }],
      usage: { input: 3, output: 2 },
    };
    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "done", reason: "stop", message: finalMsg },
      },
      { type: "message_end", message: finalMsg },
    ]);

    expect(events.map((e) => e.type)).toEqual(["text.delta", "usage"]);
    expect(collectText(events)).toBe("done-only text");
  });

  it("reconciles missing tail at message_end", () => {
    const empty = { role: "assistant", content: [{ type: "text", text: "" }] };
    const partial = { role: "assistant", content: [{ type: "text", text: "Hello" }] };
    const finalMsg = {
      role: "assistant",
      content: [{ type: "text", text: "Hello, world!" }],
      usage: { input: 5, output: 3 },
    };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: empty },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "Hello",
          partial,
        },
      },
      { type: "message_end", message: finalMsg },
    ]);

    expect(events.map((e) => e.type)).toEqual(["text.delta", "text.delta", "usage"]);
    expect(collectText(events)).toBe("Hello, world!");
  });

  it("handles two text blocks around a tool call", () => {
    const before = {
      role: "assistant",
      content: [{ type: "text", text: "Let me check. " }],
    };
    const after = {
      role: "assistant",
      content: [
        { type: "text", text: "Let me check. " },
        { type: "toolCall", id: "tc-1", name: "read", arguments: {} },
        { type: "text", text: "Done checking." },
      ],
    };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: before },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Let me check. ",
          partial: before,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 2, partial: after },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 2,
          content: "Done checking.",
          partial: after,
        },
      },
      { type: "message_end", message: after },
    ]);

    expect(collectText(events)).toBe("Let me check. Done checking.");
  });

  it("never emits redacted thinking blocks", () => {
    const redactedPartial = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "[Reasoning redacted]", redacted: true },
        { type: "text", text: "Visible reply" },
      ],
    };

    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_start",
          contentIndex: 0,
          partial: redactedPartial,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_end",
          contentIndex: 0,
          content: "[Reasoning redacted]",
          partial: redactedPartial,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_start",
          contentIndex: 1,
          partial: redactedPartial,
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 1,
          content: "Visible reply",
          partial: redactedPartial,
        },
      },
      { type: "message_end", message: redactedPartial },
    ]);

    expect(collectThinking(events)).toBe("");
    expect(collectText(events)).toBe("Visible reply");
  });

  it("does not duplicate diverged content and logs lengths only (never content)", () => {
    const warns: string[] = [];
    const empty = { role: "assistant", content: [{ type: "text", text: "" }] };
    const p1 = { role: "assistant", content: [{ type: "text", text: "secret-alpha" }] };

    const events = runSequence(
      [
        { type: "message_start" },
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: empty },
        },
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "text_delta",
            contentIndex: 0,
            delta: "secret-alpha",
            partial: p1,
          },
        },
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "text_end",
            contentIndex: 0,
            content: "different-secret-beta",
            partial: p1,
          },
        },
      ],
      { warn: (msg) => warns.push(msg) },
    );

    expect(collectText(events)).toBe("secret-alpha");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("emittedLen=12");
    expect(warns[0]).toContain("finalLen=21");
    expect(warns[0]).not.toContain("secret-alpha");
    expect(warns[0]).not.toContain("different-secret-beta");
  });

  it("skips reconciliation when block kind at an index differs from recorded kind", () => {
    const empty = { role: "assistant", content: [{ type: "thinking", thinking: "" }] };
    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: empty },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_delta",
          contentIndex: 0,
          delta: "hmm",
          partial: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] },
        },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "mismatched" }],
        },
      },
    ]);

    expect(collectThinking(events)).toBe("hmm");
    expect(collectText(events)).toBe("");
  });

  it("resets state across messages so identical text in a second message is still emitted", () => {
    const msg = {
      role: "assistant",
      content: [{ type: "text", text: "OK" }],
    };
    const events = runSequence([
      { type: "message_start" },
      { type: "message_end", message: msg },
      { type: "message_start" },
      { type: "message_end", message: msg },
    ]);

    expect(events.filter((e) => e.type === "text.delta")).toEqual([
      { type: "text.delta", text: "OK" },
      { type: "text.delta", text: "OK" },
    ]);
  });

  it("does not re-emit text at message_end when unindexed deltas were already emitted", () => {
    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Hi" },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hi" }],
        },
      },
    ]);

    expect(collectText(events)).toBe("Hi");
  });

  it("preserves error state on error message_end even when partial text is reconciled", () => {
    const events = runSequence([
      { type: "message_start" },
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "upstream 503",
          content: [{ type: "text", text: "partial before fail" }],
        },
      },
      { type: "agent_end" },
    ]);

    expect(collectText(events)).toBe("partial before fail");
    expect(events.at(-1)).toEqual({
      type: "turn.end",
      reason: "error",
      error: "upstream 503",
    });
  });

  it("handles real pi-ai Anthropic SSE stream delivering a whole text block in content_block_start", async () => {
    const sse = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id: "msg_whole_1103",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "Whole block without delta" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 6 },
        },
      },
      {
        event: "message_stop",
        data: { type: "message_stop" },
      },
    ]
      .map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`)
      .join("");

    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(sse);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const entry = toPiModelEntry(
        {
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          api: "anthropic-messages",
        },
        baseUrl,
      );
      const model = {
        ...entry,
        provider: "mock",
        contextWindow: 200_000,
        maxTokens: 4096,
      };
      const stream = streamSimple(
        model as unknown as Parameters<typeof streamSimple>[0],
        {
          messages: [{ role: "user", content: "hi", timestamp: 0 }],
        } as unknown as Parameters<typeof streamSimple>[1],
        { apiKey: "test", maxRetries: 0 },
      );

      const state = createEventMapperState();
      const mapped: RuntimeEvent[] = [];
      mapped.push(...mapPiEvent({ type: "message_start" }, state));
      for await (const ev of stream) {
        if (ev.type === "done" || ev.type === "error") {
          continue;
        }
        mapped.push(
          ...mapPiEvent(
            { type: "message_update", assistantMessageEvent: ev },
            state,
          ),
        );
      }
      const finalMessage = await stream.result();
      mapped.push(...mapPiEvent({ type: "message_end", message: finalMessage }, state));
      mapped.push(...mapPiEvent({ type: "agent_end" }, state));

      expect(collectText(mapped)).toBe("Whole block without delta");
      expect(mapped.at(-1)).toEqual({ type: "turn.end", reason: "done" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
