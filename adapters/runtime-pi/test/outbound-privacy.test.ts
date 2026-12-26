import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import { generateSummaryWithUsage, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  OutboundPrivacyFilter,
  OutboundPrivacyPass,
  OutboundPrivacyRestorer,
  OutboundPrivacyTarget,
  OutboundPrivacyText,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  type CacheWarmerModelLike,
  type CacheWarmerRequestOptionsLike,
  type CacheWarmerStreamLike,
  type CacheWarmingRefreshRecord,
  PromptCacheWarmer,
} from "../src/index.ts";
import { installOutboundPrivacy } from "../src/outbound-privacy.ts";

const REAL_PHONE = "13800138000";
const PHONE_PLACEHOLDER = "{{PHONE_ab12cd34}}";
const REAL_SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz";
const SECRET_PLACEHOLDER = "{{SECRET_ef56gh78}}";
const NOTE = "[privacy] placeholders restored locally";

/** Minimal pass mirroring the Core contract: literal replacement and a holding restorer. */
class FakePass implements OutboundPrivacyPass {
  readonly placeholderNote = NOTE;
  readonly seen: OutboundPrivacyText[] = [];
  readonly targets: OutboundPrivacyTarget[] = [];
  readonly replace = new Map<string, string>([
    [REAL_PHONE, PHONE_PLACEHOLDER],
    [REAL_SECRET, SECRET_PLACEHOLDER],
  ]);
  mask(texts: readonly OutboundPrivacyText[]): Promise<readonly string[]> {
    this.seen.push(...texts);
    // Signed text only swaps known values back to their placeholders, as Core does; it never
    // runs detection on the body, so new sensitive content there passes through unchanged.
    return Promise.resolve(
      texts.map((t) => {
        let out = t.text;
        for (const [real, placeholder] of this.replace) out = out.split(real).join(placeholder);
        return out;
      }),
    );
  }
  restore(text: string): string {
    let out = text;
    for (const [real, placeholder] of this.replace) out = out.split(placeholder).join(real);
    return out;
  }
  createRestorer(): OutboundPrivacyRestorer {
    let held = "";
    const placeholders = [...this.replace.values()];
    // Hold back the longest trailing prefix of a placeholder; a complete one is released at once.
    const splitTail = (text: string): [string, string] => {
      for (let len = Math.min(text.length, 64); len > 0; len--) {
        const suffix = text.slice(text.length - len);
        if (placeholders.some((p) => p.length > suffix.length && p.startsWith(suffix))) {
          return [text.slice(0, text.length - len), suffix];
        }
      }
      return [text, ""];
    };
    return {
      push: (delta) => {
        const [out, tail] = splitTail(held + delta);
        held = tail;
        return this.restore(out);
      },
      flush: () => {
        const out = this.restore(held);
        held = "";
        return out;
      },
    };
  }
}

interface Sent {
  model: Model<string>;
  context: Context;
  options?: StreamOptions;
}

const PHYSICAL = {
  api: "openai-completions",
  provider: "acme",
  id: "acme-1",
  baseUrl: "https://api.acme.test/v1",
} as Model<string>;
const VIRTUAL = {
  api: "pi-virtual",
  provider: "pi",
  id: "virtual-1",
  baseUrl: "https://virtual.test",
} as Model<string>;
const ANTHROPIC = {
  api: "anthropic-messages",
  provider: "acme",
  id: "claude-sonnet-4-5",
  baseUrl: "https://api.acme.test",
} as Model<string>;

function assistantMessage(
  content: AssistantMessage["content"],
  extra: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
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
    ...extra,
  };
}

/** Fake runtime that records what actually reaches the provider and streams a scripted reply. */
function makeRuntime(
  reply: (final: AssistantMessage) => AssistantMessageEvent[],
  final: () => AssistantMessage = () => assistantMessage([{ type: "text", text: "ok" }]),
) {
  const sent: Sent[] = [];
  const classified: unknown[] = [];
  const generated: unknown[] = [];
  const stream = (final: AssistantMessage): AssistantMessageEventStream => {
    const out = createAssistantMessageEventStream();
    queueMicrotask(() => {
      for (const event of reply(final)) out.push(event);
      out.end(final);
    });
    return out;
  };
  const runtime = {
    streamSimple(
      model: Model<string>,
      context: Context,
      options?: StreamOptions,
    ): AssistantMessageEventStream {
      sent.push({ model, context, ...(options ? { options } : {}) });
      if (model.api === "pi-virtual") {
        // PI's ModelRuntime resolves a virtual model by re-entering streamSimple.
        return runtime.streamSimple(PHYSICAL, context, options);
      }
      return stream(final());
    },
    stream(model: Model<string>, context: Context, options?: StreamOptions) {
      return runtime.streamSimple(model, context, options);
    },
    streamDeferred(model: Model<string>, _handle: unknown, options?: StreamOptions) {
      return runtime.streamSimple(model, { messages: [] }, options);
    },
    classify(_model: unknown, context: { state: unknown }) {
      classified.push(context.state);
      return Promise.resolve({ answers: {} });
    },
    generateImages(_model: unknown, context: { input: unknown }) {
      generated.push(context.input);
      return Promise.resolve({ output: [], stopReason: "stop" });
    },
  };
  return { runtime: runtime as unknown as ModelRuntime, sent, classified, generated };
}

function userContext(text: string, extra: Partial<Context> = {}): Context {
  return {
    systemPrompt: "You are helpful.",
    messages: [{ role: "user", content: text, timestamp: 1 }],
    ...extra,
  };
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function install(runtime: ModelRuntime, pass: FakePass, cwd?: string): void {
  const filter: OutboundPrivacyFilter = {
    begin(target) {
      pass.targets.push(target);
      return pass;
    },
  };
  installOutboundPrivacy(runtime, {
    filter: () => filter,
    cwdOf: (sessionId) => (sessionId ? cwd : undefined),
  });
}

describe("installOutboundPrivacy", () => {
  it("masks every outbound text and appends the note to the system prompt", async () => {
    const { runtime, sent } = makeRuntime((final) => [
      { type: "start", partial: final },
      { type: "done", reason: "stop", message: final },
    ]);
    const pass = new FakePass();
    install(runtime, pass, "/work/project");
    const context: Context = {
      systemPrompt: `You are helpful. Contact ${REAL_PHONE}.`,
      tools: [
        {
          name: "lookup",
          description: `Find ${REAL_PHONE}`,
          parameters: {
            type: "object",
            properties: { phone: { type: "string", description: `owner ${REAL_PHONE}` } },
          },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `my number is ${REAL_PHONE}` },
            { type: "text", text: `key ${REAL_SECRET}` },
          ],
          timestamp: 1,
        },
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c1", name: "lookup", arguments: { phone: REAL_PHONE } },
          ],
          api: PHYSICAL.api,
          provider: PHYSICAL.provider,
          model: PHYSICAL.id,
          usage: assistantMessage([]).usage,
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "lookup",
          content: [{ type: "text", text: `found ${REAL_PHONE}` }],
          isError: false,
          timestamp: 3,
        },
      ],
    };
    const events = await collect(
      runtime.streamSimple(PHYSICAL, context, { sessionId: "s1" } as StreamOptions),
    );
    expect(events.at(-1)?.type).toBe("done");
    expect(sent).toHaveLength(1);
    const raw = JSON.stringify(sent[0]!.context);
    expect(raw).not.toContain(REAL_PHONE);
    expect(raw).not.toContain(REAL_SECRET);
    expect(sent[0]!.context.systemPrompt).toContain(PHONE_PLACEHOLDER);
    expect(sent[0]!.context.systemPrompt).toContain(NOTE);
    expect(sent[0]!.context.tools?.[0]?.description).toContain(PHONE_PLACEHOLDER);
    expect(pass.targets[0]).toMatchObject({
      providerId: "acme",
      modelId: "acme-1",
      cwd: "/work/project",
    });
    // The caller's context object is never mutated.
    const firstUser = context.messages[0];
    const firstBlock =
      firstUser?.role === "user" && Array.isArray(firstUser.content)
        ? firstUser.content[0]
        : undefined;
    expect(firstBlock?.type === "text" ? firstBlock.text : "").toBe(`my number is ${REAL_PHONE}`);
  });

  it("injects the placeholder note into a context that has no system prompt", async () => {
    const { runtime, sent } = makeRuntime(() => []);
    const pass = new FakePass();
    install(runtime, pass);
    const context: Context = {
      messages: [{ role: "user", content: `x ${REAL_PHONE}`, timestamp: 1 }],
    };
    await collect(runtime.streamSimple(PHYSICAL, context, {} as StreamOptions));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.context.systemPrompt).toContain(NOTE);
    expect(JSON.stringify(sent[0]!.context)).not.toContain(REAL_PHONE);
    expect(context.systemPrompt).toBeUndefined();
  });

  it("surfaces Core's hold-back reason verbatim and sends nothing", async () => {
    const { runtime, sent } = makeRuntime(() => []);
    installOutboundPrivacy(runtime, {
      filter: () => ({
        begin() {
          throw Object.assign(
            new Error(
              "Request held back: it contains a value of type PHONE (11 characters), which privacy settings block. Nothing was sent.",
            ),
            { code: "PRIVACY_BLOCKED" },
          );
        },
      }),
      cwdOf: () => undefined,
    });
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext(`secret ${REAL_PHONE}`), {} as StreamOptions),
    );
    expect(sent).toHaveLength(0);
    const last = events.at(-1);
    expect(last?.type).toBe("error");
    if (last?.type !== "error") expect.fail("expected error");
    expect(last.error.stopReason).toBe("error");
    expect(last.error.errorMessage).toMatch(/^Request held back:/);
    expect(last.error.errorMessage).not.toContain(REAL_PHONE);
  });

  it("sends nothing when begin throws (no detector, blocked or failed policy)", async () => {
    const { runtime, sent } = makeRuntime(() => []);
    installOutboundPrivacy(runtime, {
      filter: () => ({
        begin() {
          throw Object.assign(new Error("PRIVACY_NO_DETECTOR: no detector"), {
            code: "PRIVACY_NO_DETECTOR",
          });
        },
      }),
      cwdOf: () => undefined,
    });
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext(`secret ${REAL_PHONE}`), {} as StreamOptions),
    );
    expect(sent).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("error");
    const last = events.at(-1);
    expect(last?.type === "error" ? last.error.errorMessage : "").toContain("PRIVACY_NO_DETECTOR");
    expect(last?.type === "error" ? last.error.errorMessage : "").not.toContain(REAL_PHONE);
  });

  it("sends nothing when masking rejects", async () => {
    const { runtime, sent } = makeRuntime(() => []);
    installOutboundPrivacy(runtime, {
      filter: () => ({
        begin: () => ({
          placeholderNote: NOTE,
          mask: () =>
            Promise.reject(
              Object.assign(new Error("PRIVACY_DETECT_FAILED"), { code: "PRIVACY_DETECT_FAILED" }),
            ),
          restore: (t) => t,
          createRestorer: () => ({ push: (t) => t, flush: () => "" }),
        }),
      }),
      cwdOf: () => undefined,
    });
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext(`x ${REAL_PHONE}`), {} as StreamOptions),
    );
    expect(sent).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("error");
  });

  it("restores streamed text split across placeholder boundaries and restores the final message", async () => {
    const reply = (): AssistantMessageEvent[] => {
      const final = assistantMessage([{ type: "text", text: `call ${PHONE_PLACEHOLDER} now` }]);
      const p1 = assistantMessage([{ type: "text", text: "call {{PHO" }]);
      const p2 = assistantMessage([{ type: "text", text: `call {{PHONE_ab` }]);
      const p3 = assistantMessage([{ type: "text", text: `call ${PHONE_PLACEHOLDER}` }]);
      const p4 = assistantMessage([{ type: "text", text: `call ${PHONE_PLACEHOLDER} now` }]);
      return [
        { type: "start", partial: p1 },
        { type: "text_start", contentIndex: 0, partial: p1 },
        { type: "text_delta", contentIndex: 0, delta: "call {{PHO", partial: p1 },
        { type: "text_delta", contentIndex: 0, delta: "NE_ab", partial: p2 },
        { type: "text_delta", contentIndex: 0, delta: "12cd34}}", partial: p3 },
        { type: "text_delta", contentIndex: 0, delta: " now", partial: p4 },
        {
          type: "text_end",
          contentIndex: 0,
          content: `call ${PHONE_PLACEHOLDER} now`,
          partial: p4,
        },
        { type: "done", reason: "stop", message: final },
      ];
    };
    const { runtime } = makeRuntime(reply);
    install(runtime, new FakePass());
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext("hi"), {} as StreamOptions),
    );
    let streamed = "";
    for (const event of events) {
      if (event.type === "text_delta") streamed += event.delta;
    }
    expect(streamed).toBe(`call ${REAL_PHONE} now`);
    expect(events.every((e) => e.type !== "text_delta" || !e.delta.includes("{{"))).toBe(true);
    const done = events.at(-1);
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.message.content[0]).toMatchObject({
        type: "text",
        text: `call ${REAL_PHONE} now`,
      });
    }
  });

  it("restores a placeholder delivered one character per delta", async () => {
    const final = assistantMessage([{ type: "text", text: `call ${PHONE_PLACEHOLDER} now` }]);
    const reply = (): AssistantMessageEvent[] => {
      const events: AssistantMessageEvent[] = [];
      let text = "";
      for (const ch of `call ${PHONE_PLACEHOLDER} now`) {
        text += ch;
        const partial = assistantMessage([{ type: "text", text }]);
        if (events.length === 0) {
          events.push({ type: "start", partial });
          events.push({ type: "text_start", contentIndex: 0, partial });
        }
        events.push({ type: "text_delta", contentIndex: 0, delta: ch, partial });
      }
      events.push({ type: "text_end", contentIndex: 0, content: text, partial: final });
      events.push({ type: "done", reason: "stop", message: final });
      return events;
    };
    const { runtime } = makeRuntime(reply);
    install(runtime, new FakePass());
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext("hi"), {} as StreamOptions),
    );
    let streamed = "";
    for (const event of events) {
      if (event.type === "text_delta") {
        streamed += event.delta;
        expect(event.delta).not.toContain("{{");
      }
    }
    expect(streamed).toBe(`call ${REAL_PHONE} now`);
    const done = events.at(-1);
    if (done?.type !== "done") expect.fail("expected done");
    expect(done.message.content[0]).toMatchObject({
      type: "text",
      text: `call ${REAL_PHONE} now`,
    });
  });

  it("restores tool call arguments and signed blocks without re-detecting signed text", async () => {
    const pass = new FakePass();
    const reply = (): AssistantMessageEvent[] => {
      const final = assistantMessage([
        { type: "thinking", thinking: `about ${SECRET_PLACEHOLDER}`, thinkingSignature: "sig-1" },
        {
          type: "toolCall",
          id: "c1",
          name: "lookup",
          arguments: { phone: PHONE_PLACEHOLDER },
          thoughtSignature: "sig-2",
        },
      ]);
      return [
        { type: "start", partial: final },
        { type: "done", reason: "toolUse", message: final },
      ];
    };
    const { runtime } = makeRuntime(reply);
    install(runtime, pass);
    const context: Context = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: `remember ${REAL_SECRET}`, thinkingSignature: "sig-a" },
            {
              type: "toolCall",
              id: "c0",
              name: "lookup",
              arguments: { phone: REAL_PHONE },
              thoughtSignature: "sig-b",
            },
          ],
          api: "anthropic-messages",
          provider: "acme",
          model: "acme-1",
          usage: assistantMessage([]).usage,
          stopReason: "toolUse",
          timestamp: 1,
        },
      ],
    };
    const events = await collect(runtime.streamSimple(PHYSICAL, context, {} as StreamOptions));
    expect(pass.seen.some((t) => t.signed && t.text.includes(REAL_SECRET))).toBe(true);
    const done = events.at(-1);
    if (done?.type === "done") {
      expect(done.message.content[0]).toMatchObject({
        type: "thinking",
        thinking: `about ${REAL_SECRET}`,
        thinkingSignature: "sig-1",
      });
      expect(done.message.content[1]).toMatchObject({
        type: "toolCall",
        arguments: { phone: REAL_PHONE },
        thoughtSignature: "sig-2",
      });
    } else {
      expect.fail("expected done");
    }
  });

  it("leaves redacted thinking untouched in both directions and never restores error text", async () => {
    const pass = new FakePass();
    const reply = (): AssistantMessageEvent[] => {
      const partial = assistantMessage([
        { type: "thinking", thinking: "opaque", thinkingSignature: "enc", redacted: true },
      ]);
      const final = assistantMessage(
        [
          { type: "thinking", thinking: "opaque", thinkingSignature: "enc", redacted: true },
          { type: "text", text: `x ${PHONE_PLACEHOLDER}` },
        ],
        { stopReason: "error", errorMessage: `failed for ${PHONE_PLACEHOLDER}` },
      );
      return [
        { type: "start", partial },
        { type: "thinking_start", contentIndex: 0, partial },
        { type: "thinking_end", contentIndex: 0, content: "opaque", partial },
        { type: "error", reason: "error", error: final },
      ];
    };
    const { runtime, sent } = makeRuntime(reply);
    install(runtime, pass);
    const context: Context = {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "encrypted-payload",
              thinkingSignature: "enc",
              redacted: true,
            },
          ],
          api: "anthropic-messages",
          provider: "acme",
          model: "acme-1",
          usage: assistantMessage([]).usage,
          stopReason: "stop",
          timestamp: 1,
        },
      ],
    };
    const events = await collect(runtime.streamSimple(PHYSICAL, context, {} as StreamOptions));
    const sentThinking = (sent[0]!.context.messages[0] as AssistantMessage).content[0];
    expect(sentThinking).toMatchObject({
      thinking: "encrypted-payload",
      thinkingSignature: "enc",
      redacted: true,
    });
    const done = events.at(-1);
    expect(done?.type).toBe("error");
    if (done?.type === "error") {
      expect(done.error.content[0]).toMatchObject({
        thinking: "opaque",
        thinkingSignature: "enc",
        redacted: true,
      });
      expect(done.error.content[1]).toMatchObject({ text: `x ${REAL_PHONE}` });
      expect(done.error.errorMessage).toContain(PHONE_PLACEHOLDER);
      expect(done.error.errorMessage).not.toContain(REAL_PHONE);
    }
  });

  it("masks a virtual model once, through the physical model it routes to", async () => {
    const reply = (): AssistantMessageEvent[] => {
      const final = assistantMessage([{ type: "text", text: `found ${PHONE_PLACEHOLDER}` }]);
      return [
        { type: "start", partial: final },
        { type: "text_start", contentIndex: 0, partial: final },
        {
          type: "text_delta",
          contentIndex: 0,
          delta: `found ${PHONE_PLACEHOLDER}`,
          partial: final,
        },
        { type: "done", reason: "stop", message: final },
      ];
    };
    const { runtime, sent } = makeRuntime(reply);
    const pass = new FakePass();
    install(runtime, pass);
    const events = await collect(
      runtime.streamSimple(VIRTUAL, userContext(`phone ${REAL_PHONE}`), {} as StreamOptions),
    );
    // The virtual entry is recorded first (unmasked), then the physical call it routes to.
    expect(sent.map((s) => s.model.id)).toEqual(["virtual-1", "acme-1"]);
    expect(pass.seen.filter((t) => t.text.includes(REAL_PHONE))).toHaveLength(1);
    const physical = sent[1]!.context;
    const noteCount = (JSON.stringify(physical).match(/placeholders restored locally/g) ?? [])
      .length;
    expect(noteCount).toBe(1);
    expect(JSON.stringify(physical)).not.toContain(REAL_PHONE);
    // The reply streamed back through the virtual entry is restored exactly once.
    let streamed = "";
    for (const event of events) {
      if (event.type === "text_delta") streamed += event.delta;
    }
    expect(streamed).toBe(`found ${REAL_PHONE}`);
    const done = events.at(-1);
    if (done?.type !== "done") expect.fail("expected done");
    expect(done.message.content[0]).toMatchObject({ type: "text", text: `found ${REAL_PHONE}` });
  });

  it("keeps the masked prefix byte-identical across turns", async () => {
    const { runtime, sent } = makeRuntime(() => []);
    const pass = new FakePass();
    install(runtime, pass);
    const first = userContext(`first ${REAL_PHONE}`);
    await collect(runtime.streamSimple(PHYSICAL, first, {} as StreamOptions));
    await collect(runtime.streamSimple(PHYSICAL, first, {} as StreamOptions));
    const second: Context = {
      ...first,
      messages: [
        ...first.messages,
        { role: "user", content: `second ${REAL_SECRET}`, timestamp: 2 },
      ],
    };
    await collect(runtime.streamSimple(PHYSICAL, second, {} as StreamOptions));
    expect(sent[0]!.context.systemPrompt).toBe(sent[1]!.context.systemPrompt);
    expect(sent[1]!.context.systemPrompt).toBe(sent[2]!.context.systemPrompt);
    expect(JSON.stringify(sent[1]!.context.messages)).toBe(
      JSON.stringify(sent[2]!.context.messages.slice(0, 1)),
    );
  });

  it("masks the plain stream(), classify() and generateImages() entry points", async () => {
    const { runtime, sent, classified, generated } = makeRuntime(() => []);
    const pass = new FakePass();
    install(runtime, pass);
    await collect(runtime.stream(PHYSICAL, userContext(`x ${REAL_PHONE}`), {} as never));
    expect(JSON.stringify(sent.at(-1)!.context)).not.toContain(REAL_PHONE);
    await runtime.classify(
      PHYSICAL as never,
      { state: { note: `x ${REAL_PHONE}` }, questions: {} } as never,
      {} as never,
    );
    expect(JSON.stringify(classified)).not.toContain(REAL_PHONE);
    expect(JSON.stringify(classified)).toContain(PHONE_PLACEHOLDER);
    await runtime.generateImages(
      PHYSICAL as never,
      { input: [{ type: "text", text: `draw ${REAL_PHONE}` }] } as never,
      {} as never,
    );
    expect(JSON.stringify(generated)).not.toContain(REAL_PHONE);
    expect(JSON.stringify(generated)).toContain(PHONE_PLACEHOLDER);
  });

  it("passes requests through untouched when the filter declines a target", async () => {
    const { runtime, sent } = makeRuntime(() => []);
    installOutboundPrivacy(runtime, { filter: () => undefined, cwdOf: () => undefined });
    const context = userContext(`local ${REAL_PHONE}`);
    await collect(runtime.streamSimple(PHYSICAL, context, {} as StreamOptions));
    expect(sent[0]!.context).toBe(context);
  });

  it("masks the real PI compaction summarization request and restores the summary", async () => {
    const summaryText = `summary ${PHONE_PLACEHOLDER}`;
    const { runtime, sent } = makeRuntime(
      (final) => [
        { type: "start", partial: final },
        { type: "text_start", contentIndex: 0, partial: final },
        { type: "text_delta", contentIndex: 0, delta: summaryText, partial: final },
        { type: "text_end", contentIndex: 0, content: summaryText, partial: final },
        { type: "done", reason: "stop", message: final },
      ],
      () => assistantMessage([{ type: "text", text: summaryText }]),
    );
    const pass = new FakePass();
    install(runtime, pass, "/work/project");
    // Real PI compaction input: the conversation is serialized into one user turn of the
    // summarization context, then sent through the guarded streamSimple.
    const messages = [
      { role: "user", content: [{ type: "text", text: `call me ${REAL_PHONE}` }], timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: `key ${REAL_SECRET}` }],
        api: PHYSICAL.api,
        provider: PHYSICAL.provider,
        model: PHYSICAL.id,
        usage: assistantMessage([]).usage,
        stopReason: "stop",
        timestamp: 2,
      },
      // PI's `AgentMessage` is not re-exported from the package root; these are real turns.
    ] as never;
    const result = await generateSummaryWithUsage(
      messages,
      PHYSICAL,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runtime.streamSimple.bind(runtime),
      undefined,
      undefined,
      undefined,
      "sess-1",
    );
    expect(sent).toHaveLength(1);
    const raw = JSON.stringify(sent[0]!.context);
    expect(raw).not.toContain(REAL_PHONE);
    expect(raw).not.toContain(REAL_SECRET);
    expect(raw).toContain(PHONE_PLACEHOLDER);
    expect(raw).toContain(SECRET_PLACEHOLDER);
    // normalizeContext folds the summarization prompt into a leading system message.
    const system = sent[0]!.context.messages[0];
    expect(system?.role).toBe("system");
    expect(raw).toContain("summarization assistant");
    expect(raw).toContain(NOTE);
    expect((sent[0]!.options as { sessionId?: string } | undefined)?.sessionId).toBe("sess-1");
    expect(pass.targets[0]).toMatchObject({
      providerId: "acme",
      modelId: "acme-1",
      cwd: "/work/project",
    });
    // The summary PI hands back carries real values again, never placeholders.
    expect(result.text).toBe(`summary ${REAL_PHONE}`);
  });

  it("masks the real cache-warming refresh with the prefix the formal request already sent", async () => {
    const hit = () =>
      assistantMessage([{ type: "text", text: "warm" }], {
        stopReason: "length",
        usage: {
          input: 5,
          output: 1,
          cacheRead: 100_000,
          cacheWrite: 0,
          totalTokens: 100_006,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
    const { runtime, sent } = makeRuntime(
      (final) => [
        { type: "start", partial: final },
        { type: "done", reason: "length", message: final },
      ],
      hit,
    );
    const pass = new FakePass();
    install(runtime, pass, "/work/project");
    const context = userContext(`my number is ${REAL_PHONE}`);
    await collect(runtime.streamSimple(ANTHROPIC, context, { sessionId: "s1" } as StreamOptions));
    expect(sent).toHaveLength(1);

    const timers: Array<{ ms: number; fn: () => void }> = [];
    const refreshed: CacheWarmingRefreshRecord[] = [];
    let release!: () => void;
    const refreshDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The warmer pi-runtime.ts arms per session, wired to the guarded runtime like production.
    const warmer = new PromptCacheWarmer({
      now: () => 5_000_000,
      setTimer: (fn, ms) => {
        const entry = { ms, fn };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
      getPromptTokens: () => 100_000,
      getConfig: () => ({ retention: "short", warming: true, idleWarming: false }),
      onRefreshEnd: (rec) => {
        refreshed.push(rec);
        release();
      },
      stream: (model, ctx, options) =>
        runtime.streamSimple(
          model as unknown as Model<string>,
          ctx as Context,
          options as unknown as StreamOptions,
        ) as unknown as CacheWarmerStreamLike,
    });
    warmer.start(
      {
        model: ANTHROPIC as unknown as CacheWarmerModelLike,
        context,
        options: { sessionId: "s1", cacheRetention: "short" } as CacheWarmerRequestOptionsLike,
      },
      () => true,
    );
    expect(timers).toHaveLength(1);
    warmer.onResponse({
      provider: ANTHROPIC.provider,
      model: ANTHROPIC.id,
      stopReason: "length",
      usage: { input: 1_000, output: 1, cacheRead: 99_000, cacheWrite: 0 },
    });
    timers[0]!.fn();
    await refreshDone;

    expect(refreshed[0]?.outcome).toBe("hit");
    expect(sent).toHaveLength(2);
    const warm = sent[1]!;
    expect(warm.options?.maxTokens).toBe(1);
    expect(warm.model.id).toBe(ANTHROPIC.id);
    // The warm replay carries exactly the prefix the formal request already sent.
    expect(JSON.stringify(warm.context.messages)).toBe(JSON.stringify(sent[0]!.context.messages));
    expect(warm.context.systemPrompt).toBe(sent[0]!.context.systemPrompt);
    for (const item of sent) {
      const raw = JSON.stringify(item.context);
      expect(raw).not.toContain(REAL_PHONE);
      expect(raw).toContain(PHONE_PLACEHOLDER);
    }
    expect(pass.seen.filter((t) => t.text.includes(REAL_PHONE))).toHaveLength(2);
  });

  it("keeps signatures byte-identical and limits signed blocks to known-value swaps", async () => {
    const unknown = "13900139000"; // same shape as REAL_PHONE, never seen by the vault
    const pass = new FakePass();
    const { runtime, sent } = makeRuntime(() => []);
    install(runtime, pass);
    const anthropic: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: `remember ${REAL_SECRET} and ${unknown}`,
          thinkingSignature: "sig-thinking",
        },
        { type: "thinking", thinking: "plain unchanged text", thinkingSignature: "sig-unknown" },
      ],
      api: "anthropic-messages",
      provider: "acme",
      model: "acme-1",
      usage: assistantMessage([]).usage,
      stopReason: "stop",
      timestamp: 1,
    };
    const google: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "text", text: `phone ${REAL_PHONE} and ${unknown}`, textSignature: "sig-text" },
        {
          type: "toolCall",
          id: "c1",
          name: "lookup",
          arguments: { phone: REAL_PHONE, note: unknown },
          thoughtSignature: "sig-arg",
        },
      ],
      api: "google-generative-ai",
      provider: "google",
      model: "gemini-1",
      usage: assistantMessage([]).usage,
      stopReason: "toolUse",
      timestamp: 2,
    };
    const context: Context = { systemPrompt: "You are helpful.", messages: [anthropic, google] };
    await collect(runtime.streamSimple(ANTHROPIC, context, {} as StreamOptions));
    expect(sent).toHaveLength(1);
    const outAnthropic = sent[0]!.context.messages[0] as AssistantMessage;
    const outGoogle = sent[0]!.context.messages[1] as AssistantMessage;

    // Signed thinking: signature byte-identical, only the known secret swapped back.
    expect(outAnthropic.content[0]).toMatchObject({
      type: "thinking",
      thinkingSignature: "sig-thinking",
      thinking: `remember ${SECRET_PLACEHOLDER} and ${unknown}`,
    });
    // A signed block that hits no known value is unchanged byte for byte.
    expect(JSON.stringify(outAnthropic.content[1])).toBe(JSON.stringify(anthropic.content[1]));
    // Google signs whole parts: both signature fields survive verbatim.
    expect(outGoogle.content[0]).toMatchObject({
      type: "text",
      textSignature: "sig-text",
      text: `phone ${PHONE_PLACEHOLDER} and ${unknown}`,
    });
    expect(outGoogle.content[1]).toMatchObject({
      type: "toolCall",
      thoughtSignature: "sig-arg",
      arguments: { phone: PHONE_PLACEHOLDER, note: unknown },
    });

    // The adapter hands signed bodies to the pass untouched and flagged `signed`; the pass
    // itself never runs detection on them, so new sensitive content stays as written.
    const signedSeen = pass.seen.filter((t) => t.signed).map((t) => t.text);
    expect(signedSeen).toContain(`remember ${REAL_SECRET} and ${unknown}`);
    expect(signedSeen).toContain("plain unchanged text");
    expect(signedSeen).toContain(`phone ${REAL_PHONE} and ${unknown}`);
    expect(signedSeen).toContain(unknown);
    expect(signedSeen.some((t) => t.includes("{{"))).toBe(false);

    const raw = JSON.stringify(sent[0]!.context);
    expect(raw).not.toContain(REAL_SECRET);
    expect(raw).not.toContain(REAL_PHONE);
    expect(raw).toContain(unknown);
    expect(raw).toContain(SECRET_PLACEHOLDER);
    expect(raw).toContain(PHONE_PLACEHOLDER);
  });

  it("restores whole text/thinking blocks carried in start events without leaking placeholders", async () => {
    const reply = (): AssistantMessageEvent[] => {
      const partial = assistantMessage([
        { type: "thinking", thinking: `check ${SECRET_PLACEHOLDER}` },
        { type: "text", text: `call ${PHONE_PLACEHOLDER} now` },
      ]);
      return [
        { type: "start", partial },
        { type: "thinking_start", contentIndex: 0, partial },
        {
          type: "thinking_end",
          contentIndex: 0,
          content: `check ${SECRET_PLACEHOLDER}`,
          partial,
        },
        { type: "text_start", contentIndex: 1, partial },
        {
          type: "text_end",
          contentIndex: 1,
          content: `call ${PHONE_PLACEHOLDER} now`,
          partial,
        },
        { type: "done", reason: "stop", message: partial },
      ];
    };
    const { runtime } = makeRuntime(reply);
    install(runtime, new FakePass());
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext("hi"), {} as StreamOptions),
    );

    const startTextIdx = events.findIndex((e) => e.type === "text_start");
    const firstTextDeltaIdx = events.findIndex((e) => e.type === "text_delta");
    expect(startTextIdx).toBeGreaterThanOrEqual(0);
    expect(firstTextDeltaIdx).toBeGreaterThan(startTextIdx);
    const startTextEvent = events[startTextIdx]!;
    if (startTextEvent.type === "text_start") {
      expect(startTextEvent.partial.content[1]).toMatchObject({ type: "text", text: "" });
    }

    const streamedText = events
      .filter((e): e is Extract<AssistantMessageEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    const streamedThinking = events
      .filter(
        (e): e is Extract<AssistantMessageEvent, { type: "thinking_delta" }> =>
          e.type === "thinking_delta",
      )
      .map((e) => e.delta)
      .join("");
    expect(streamedThinking).toBe(`check ${REAL_SECRET}`);
    expect(streamedText).toBe(`call ${REAL_PHONE} now`);
    expect(
      events.every(
        (e) =>
          (e.type !== "text_delta" && e.type !== "thinking_delta") ||
          !e.delta.includes("{{"),
      ),
    ).toBe(true);
  });

  it("restores a placeholder split between the start head and subsequent deltas without duplicating", async () => {
    const reply = (): AssistantMessageEvent[] => {
      const head = "call {{PHO";
      const tail1 = "NE_ab12cd34}}";
      const tail2 = " please";
      const p1 = assistantMessage([{ type: "text", text: head }]);
      const p2 = assistantMessage([{ type: "text", text: head + tail1 }]);
      const p3 = assistantMessage([{ type: "text", text: head + tail1 + tail2 }]);
      return [
        { type: "start", partial: p1 },
        { type: "text_start", contentIndex: 0, partial: p1 },
        { type: "text_delta", contentIndex: 0, delta: tail1, partial: p2 },
        { type: "text_delta", contentIndex: 0, delta: tail2, partial: p3 },
        { type: "text_end", contentIndex: 0, content: head + tail1 + tail2, partial: p3 },
        { type: "done", reason: "stop", message: p3 },
      ];
    };
    const { runtime } = makeRuntime(reply);
    install(runtime, new FakePass());
    const events = await collect(
      runtime.streamSimple(PHYSICAL, userContext("hi"), {} as StreamOptions),
    );

    let streamed = "";
    for (const event of events) {
      if (event.type === "text_delta") {
        expect(event.delta).not.toContain("{{");
        streamed += event.delta;
      }
    }
    expect(streamed).toBe(`call ${REAL_PHONE} please`);
  });
});
