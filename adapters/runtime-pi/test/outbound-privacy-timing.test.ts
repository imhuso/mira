import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { OutboundPrivacyFilter, OutboundPrivacyPass } from "@mira/runtime-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installOutboundPrivacy } from "../src/outbound-privacy.ts";

const PHYSICAL = {
  api: "openai-completions",
  provider: "magpie",
  id: "group/claude-opus",
  baseUrl: "https://api.acme.test/v1",
} as Model<string>;

function assistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: PHYSICAL.api,
    provider: PHYSICAL.provider,
    model: PHYSICAL.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function makeRuntime(): ModelRuntime {
  const runtime = {
    streamSimple(_model: Model<string>, _context: Context, _options?: StreamOptions): AssistantMessageEventStream {
      const out = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const final = assistantMessage("ok");
        out.push({ type: "done", reason: "stop", message: final });
        out.end(final);
      });
      return out;
    },
    stream(model: Model<string>, context: Context, options?: StreamOptions) {
      return runtime.streamSimple(model, context, options);
    },
    streamDeferred() {
      return createAssistantMessageEventStream();
    },
    classify: async () => ({ answers: {} }),
    generateImages: async () => ({ output: [], stopReason: "stop" }),
  };
  return runtime as unknown as ModelRuntime;
}

describe("outbound privacy slow-mask timing log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs one value-free warning line when masking exceeds threshold", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = makeRuntime();
    const secretBody = "SENSITIVE_USER_PROMPT_SHOULD_NOT_BE_LOGGED";

    const pass: OutboundPrivacyPass = {
      placeholderNote: "[note]",
      mask: async (texts) => {
        await new Promise((r) => setTimeout(r, 35));
        return texts.map((t) => t.text);
      },
      restore: (t) => t,
      createRestorer: () => ({ push: (d) => d, flush: () => "" }),
    };
    const filter: OutboundPrivacyFilter = { begin: () => pass };

    installOutboundPrivacy(runtime, {
      filter: () => filter,
      cwdOf: () => "/tmp",
      slowMaskLogMs: 20,
    });

    const stream = runtime.streamSimple(
      PHYSICAL,
      {
        systemPrompt: "sys",
        messages: [{ role: "user", content: secretBody, timestamp: 1 }],
      },
      { sessionId: "sess-timing-1" },
    );
    await stream.result();

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("[privacy] slow outbound mask");
    expect(line).toContain("provider=magpie");
    expect(line).toContain("model=group/claude-opus");
    expect(line).toContain("session=sess-timing-1");
    expect(line).toMatch(/maskMs=\d+/);
    expect(line).toContain("items=2");
    expect(line).not.toContain(secretBody);
  });

  it("logs outcome=aborted without message content when aborted after threshold", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = makeRuntime();
    const ac = new AbortController();
    const secretBody = "ABORTED_SECRET_PROMPT";

    const pass: OutboundPrivacyPass = {
      placeholderNote: "[note]",
      mask: async () => {
        await new Promise((r) => setTimeout(r, 35));
        ac.abort();
        throw new Error("aborted");
      },
      restore: (t) => t,
      createRestorer: () => ({ push: (d) => d, flush: () => "" }),
    };
    const filter: OutboundPrivacyFilter = { begin: () => pass };

    installOutboundPrivacy(runtime, {
      filter: () => filter,
      cwdOf: () => "/tmp",
      slowMaskLogMs: 20,
    });

    const stream = runtime.streamSimple(
      PHYSICAL,
      {
        systemPrompt: "sys",
        messages: [{ role: "user", content: secretBody, timestamp: 1 }],
      },
      { sessionId: "sess-timing-2", signal: ac.signal },
    );
    await stream.result();

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("[privacy] slow outbound mask");
    expect(line).toContain("outcome=aborted");
    expect(line).not.toContain(secretBody);
  });

  it("does not log when masking completes faster than threshold", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = makeRuntime();

    const pass: OutboundPrivacyPass = {
      placeholderNote: "[note]",
      mask: async (texts) => texts.map((t) => t.text),
      restore: (t) => t,
      createRestorer: () => ({ push: (d) => d, flush: () => "" }),
    };
    const filter: OutboundPrivacyFilter = { begin: () => pass };

    installOutboundPrivacy(runtime, {
      filter: () => filter,
      cwdOf: () => "/tmp",
      slowMaskLogMs: 3_000,
    });

    const stream = runtime.streamSimple(
      PHYSICAL,
      { messages: [{ role: "user", content: "fast", timestamp: 1 }] },
      { sessionId: "sess-timing-3" },
    );
    await stream.result();

    expect(warn).not.toHaveBeenCalled();
  });
});
