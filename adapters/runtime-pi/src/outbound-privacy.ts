import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type JsonObject,
  type JsonValue,
  type Message,
  type TextContent,
  type Tool,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  OutboundPrivacyFilter,
  OutboundPrivacyPass,
  OutboundPrivacyRestorer,
  OutboundPrivacyText,
} from "@mira/runtime-api";

type StreamFn = ModelRuntime["streamSimple"];
type StreamModel = Parameters<StreamFn>[0];
type StreamContext = Parameters<StreamFn>[1];

/**
 * API id of PI's virtual catalog entries. They are resolved to a physical model inside
 * `ModelRuntime.streamSimple`, which re-enters that same method; masking them here as well would
 * run the filter twice on one request.
 */
const VIRTUAL_MODEL_API = "pi-virtual";

function isVirtual(model: StreamModel): boolean {
  return model.api === VIRTUAL_MODEL_API;
}

/** Texts of one request, in visiting order. */
class TextCollector {
  readonly items: OutboundPrivacyText[] = [];
  add(text: string, extra?: Omit<OutboundPrivacyText, "text">): string {
    if (text.length > 0) this.items.push({ text, ...extra });
    return text;
  }
}

type Visit = (text: string, extra?: Omit<OutboundPrivacyText, "text">) => string;

function mapJson(value: JsonValue, visit: Visit, signed: boolean, field?: string): JsonValue {
  if (typeof value === "string") {
    return visit(value, { ...(field ? { field } : {}), ...(signed ? { signed } : {}) });
  }
  if (Array.isArray(value)) return value.map((v: JsonValue) => mapJson(v, visit, signed, field));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, mapJson(v as JsonValue, visit, signed, k)]),
    );
  }
  return value;
}

/** Schemas go as written except for their descriptions, so vendors can still validate them. */
function mapDescriptions(value: unknown, visit: Visit): unknown {
  if (Array.isArray(value)) return value.map((v) => mapDescriptions(v, visit));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      k === "description" && typeof v === "string" ? visit(v) : mapDescriptions(v, visit),
    ]),
  );
}

function mapTool(tool: Tool, visit: Visit): Tool {
  return {
    ...tool,
    description: visit(tool.description),
    parameters: mapDescriptions(tool.parameters, visit) as object,
  };
}

function mapContent<T extends { readonly type: string }>(
  content: string | readonly T[],
  visit: Visit,
): string | T[] {
  if (typeof content === "string") return visit(content);
  return content.map((block) =>
    block.type === "text"
      ? { ...block, text: visit((block as unknown as TextContent).text) }
      : block,
  );
}

function mapMessage(msg: Message, visit: Visit): Message {
  switch (msg.role) {
    case "system":
      return {
        ...msg,
        content: mapContent(msg.content, visit),
        ...(msg.sections
          ? {
              sections: Object.fromEntries(
                Object.entries(msg.sections).map(([k, v]) => [k, v === null ? null : visit(v)]),
              ),
            }
          : {}),
        ...(msg.toolsAdded ? { toolsAdded: msg.toolsAdded.map((t) => mapTool(t, visit)) } : {}),
      };
    case "user":
      return { ...msg, content: mapContent(msg.content, visit) };
    case "toolResult":
      return { ...msg, content: mapContent(msg.content, visit) as typeof msg.content };
    case "assistant": {
      // Google signs whole parts; other vendors sign only their thinking blocks.
      const signsParts = msg.api.startsWith("google");
      return {
        ...msg,
        content: msg.content.map((block) => {
          if (block.type === "text") {
            const signed = signsParts && Boolean(block.textSignature);
            return { ...block, text: visit(block.text, signed ? { signed } : undefined) };
          }
          if (block.type === "thinking") {
            if (block.redacted) return block;
            const signed = Boolean(block.thinkingSignature);
            return { ...block, thinking: visit(block.thinking, signed ? { signed } : undefined) };
          }
          const signed = signsParts && Boolean(block.thoughtSignature);
          return { ...block, arguments: mapJson(block.arguments, visit, signed) as JsonObject };
        }),
      };
    }
  }
}

function mapContext(context: StreamContext, visit: Visit): StreamContext {
  const raw = context as { systemPrompt?: string; tools?: Tool[]; messages: Message[] };
  return {
    ...context,
    ...(raw.systemPrompt !== undefined ? { systemPrompt: visit(raw.systemPrompt) } : {}),
    ...(raw.tools ? { tools: raw.tools.map((t) => mapTool(t, visit)) } : {}),
    messages: raw.messages.map((m) => mapMessage(m, visit)),
  } as StreamContext;
}

/**
 * The note goes to the end of the system prompt whenever there is one, masked values or not, so
 * the first masked value mid-conversation does not change the cached prefix.
 */
function withNote(context: StreamContext, note: string, masked: boolean): StreamContext {
  const raw = context as { systemPrompt?: string; messages: Message[] };
  if (raw.systemPrompt) {
    return { ...context, systemPrompt: `${raw.systemPrompt}\n\n${note}` } as StreamContext;
  }
  const first = raw.messages[0];
  if (first?.role === "system") {
    const content =
      typeof first.content === "string"
        ? `${first.content}\n\n${note}`
        : [...first.content, { type: "text" as const, text: `\n\n${note}` }];
    return {
      ...context,
      messages: [{ ...first, content }, ...raw.messages.slice(1)],
    } as StreamContext;
  }
  return masked ? ({ ...context, systemPrompt: note } as StreamContext) : context;
}

async function maskWith<T>(
  pass: OutboundPrivacyPass,
  map: (visit: Visit) => T,
): Promise<{
  readonly value: T;
  readonly masked: boolean;
  readonly itemCount: number;
  readonly totalChars: number;
}> {
  const collector = new TextCollector();
  map((text, extra) => collector.add(text, extra));
  const totalChars = collector.items.reduce((sum, item) => sum + item.text.length, 0);
  const masked = await pass.mask(collector.items);
  let next = 0;
  const value = map((text) => (text.length > 0 ? masked[next++]! : text));
  return {
    value,
    masked: masked.some((t, i) => t !== collector.items[i]!.text),
    itemCount: collector.items.length,
    totalChars,
  };
}

function restoreMessage(msg: AssistantMessage, pass: OutboundPrivacyPass): AssistantMessage {
  const restore: Visit = (text) => pass.restore(text);
  return {
    ...msg,
    content: msg.content.map((block) => {
      if (block.type === "text") return { ...block, text: restore(block.text) };
      // Redacted thinking is an opaque encrypted payload the vendor alone reads.
      if (block.type === "thinking") {
        return block.redacted ? block : { ...block, thinking: restore(block.thinking) };
      }
      return { ...block, arguments: mapJson(block.arguments, restore, false) as JsonObject };
    }),
    // `errorMessage` stays as produced: error surfaces must never carry real values.
  };
}

/** Rewrites one response stream so consumers only ever see real values. */
class StreamRestorer {
  private readonly open = new Map<
    number,
    {
      readonly restorer: OutboundPrivacyRestorer;
      readonly type: "text_delta" | "thinking_delta";
      text: string;
      /**
       * Raw length already pushed to `restorer` when start carried non-empty
       * text (guards against shared mutable `partial` double-pushing deltas).
       */
      rawConsumed?: number;
    }
  >();
  /** Restored text of finished blocks. */
  private readonly closed = new Map<number, string>();

  constructor(
    private readonly pass: OutboundPrivacyPass,
    private readonly emit: (event: AssistantMessageEvent) => void,
  ) {}

  push(event: AssistantMessageEvent): void {
    switch (event.type) {
      case "text_start":
      case "thinking_start": {
        const kind = event.type === "text_start" ? "text" : "thinking";
        let initialRaw = "";
        let block:
          | {
              readonly restorer: OutboundPrivacyRestorer;
              readonly type: "text_delta" | "thinking_delta";
              text: string;
              rawConsumed?: number;
            }
          | undefined;
        if (!this.redacted(event.partial, event.contentIndex)) {
          initialRaw = this.rawText(event.partial, event.contentIndex, kind) ?? "";
          block = {
            restorer: this.pass.createRestorer(),
            type: kind === "text" ? "text_delta" : "thinking_delta",
            text: "",
            ...(initialRaw.length > 0 ? { rawConsumed: initialRaw.length } : {}),
          };
          this.open.set(event.contentIndex, block);
        }
        this.emit({ ...event, partial: this.partial(event.partial) });
        if (block && initialRaw.length > 0) {
          const delta = block.restorer.push(initialRaw);
          if (delta) {
            block.text += delta;
            this.emit({
              type: block.type,
              contentIndex: event.contentIndex,
              delta,
              partial: this.partial(event.partial),
            });
          }
        }
        return;
      }
      case "text_delta":
      case "thinking_delta": {
        const block = this.open.get(event.contentIndex);
        let rawDelta = event.delta;
        if (block && block.rawConsumed !== undefined) {
          const kind = event.type === "text_delta" ? "text" : "thinking";
          const rawNow = this.rawText(event.partial, event.contentIndex, kind);
          if (rawNow === undefined || rawNow.length <= block.rawConsumed) {
            return;
          }
          rawDelta = rawNow.slice(block.rawConsumed);
          block.rawConsumed = rawNow.length;
        }
        const delta = block ? block.restorer.push(rawDelta) : this.pass.restore(rawDelta);
        if (block) block.text += delta;
        if (delta) this.emit({ ...event, delta, partial: this.partial(event.partial) });
        return;
      }
      case "text_end":
      case "thinking_end": {
        const block = this.open.get(event.contentIndex);
        if (
          block &&
          block.rawConsumed !== undefined &&
          event.content.length > block.rawConsumed
        ) {
          const tailRaw = event.content.slice(block.rawConsumed);
          block.rawConsumed = event.content.length;
          const tailDelta = block.restorer.push(tailRaw);
          if (tailDelta) {
            block.text += tailDelta;
            this.emit({
              type: block.type,
              contentIndex: event.contentIndex,
              delta: tailDelta,
              partial: this.partial(event.partial),
            });
          }
        }
        this.flush(event.contentIndex, event.partial);
        const redacted = this.redacted(event.partial, event.contentIndex);
        const content = redacted ? event.content : this.pass.restore(event.content);
        this.open.delete(event.contentIndex);
        this.closed.set(event.contentIndex, content);
        this.emit({ ...event, content, partial: this.partial(event.partial) });
        return;
      }
      case "toolcall_end":
        this.emit({
          ...event,
          toolCall: {
            ...event.toolCall,
            arguments: mapJson(
              event.toolCall.arguments,
              (t) => this.pass.restore(t),
              false,
            ) as JsonObject,
          },
          partial: this.partial(event.partial),
        });
        return;
      case "done":
        for (const index of this.open.keys()) this.flush(index, event.message);
        this.emit({ ...event, message: restoreMessage(event.message, this.pass) });
        return;
      case "error":
        for (const index of this.open.keys()) this.flush(index, event.error);
        this.emit({ ...event, error: restoreMessage(event.error, this.pass) });
        return;
      default:
        // `toolcall_delta` keeps its raw JSON fragment; consumers read the restored `partial`.
        this.emit({ ...event, partial: this.partial(event.partial) });
    }
  }

  private rawText(
    partial: AssistantMessage,
    index: number,
    kind: "text" | "thinking",
  ): string | undefined {
    const block = partial.content[index];
    if (!block) return undefined;
    if (kind === "text") return block.type === "text" ? block.text : undefined;
    return block.type === "thinking" && !block.redacted ? block.thinking : undefined;
  }

  private redacted(partial: AssistantMessage, index: number): boolean {
    const block = partial.content[index];
    return block?.type === "thinking" && block.redacted === true;
  }

  private flush(index: number, partial: AssistantMessage): void {
    const block = this.open.get(index);
    const rest = block?.restorer.flush();
    if (!block || !rest) return;
    block.text += rest;
    this.emit({
      type: block.type,
      contentIndex: index,
      delta: rest,
      partial: this.partial(partial),
    });
  }

  private partial(source: AssistantMessage): AssistantMessage {
    return {
      ...source,
      content: source.content.map((block, i) => {
        if (block.type === "toolCall") {
          return {
            ...block,
            arguments: mapJson(block.arguments, (t) => this.pass.restore(t), false) as JsonObject,
          };
        }
        const text = this.open.get(i)?.text ?? this.closed.get(i);
        if (text === undefined) return block;
        return block.type === "text" ? { ...block, text } : { ...block, thinking: text };
      }),
    };
  }
}

function failedMessage(model: StreamModel, error: unknown, aborted: boolean): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

export interface OutboundCompletedEvent {
  readonly model: StreamModel;
  readonly context: StreamContext;
  readonly options?: Parameters<StreamFn>[2];
  readonly policyFingerprint: string;
  readonly message: AssistantMessage;
  readonly timestamp: number;
}

const DEFAULT_SLOW_MASK_LOG_MS = 3_000;

export interface OutboundPrivacyHost {
  filter(): OutboundPrivacyFilter | undefined;
  cwdOf(sessionId: string | undefined): string | undefined;
  /** Invoked after each non-error outbound stream completes, receiving the final (post-masking) context. */
  onOutboundCompleted?(event: OutboundCompletedEvent): void;
  /** Log one value-free timing line when outbound privacy masking exceeds this duration (default 3000ms). */
  readonly slowMaskLogMs?: number;
}

/**
 * Routes every request of a shared model runtime through the privacy filter. Installed on the
 * instance because the session proxy, compaction, one-shot completions, cache warming and virtual
 * model routing all end up in these methods. PI's `before_provider_request` hook is not used: it
 * swallows handler errors and sends the original payload.
 */
export function installOutboundPrivacy(rt: ModelRuntime, host: OutboundPrivacyHost): void {
  const begin = (model: StreamModel, options?: { sessionId?: string; signal?: AbortSignal }) => {
    const cwd = host.cwdOf(options?.sessionId);
    return host.filter()?.begin({
      providerId: model.provider,
      modelId: model.id,
      baseUrl: model.baseUrl,
      // A known working directory means the id is one of Mira's sessions.
      ...(cwd ? { cwd, sessionId: options!.sessionId! } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  };

  const relay = (
    model: StreamModel,
    signal: AbortSignal | undefined,
    pass: OutboundPrivacyPass,
    start: () => Promise<AssistantMessageEventStream>,
  ): AssistantMessageEventStream => {
    const outer = createAssistantMessageEventStream();
    void (async () => {
      try {
        const inner = await start();
        const restorer = new StreamRestorer(pass, (event) => outer.push(event));
        for await (const event of inner) restorer.push(event);
        outer.end(restoreMessage(await inner.result(), pass));
      } catch (error) {
        const aborted = signal?.aborted === true;
        const message = failedMessage(model, error, aborted);
        outer.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
        outer.end(message);
      }
    })();
    return outer;
  };

  const notifyOutboundCompleted = (
    model: StreamModel,
    finalContext: StreamContext,
    options: Parameters<StreamFn>[2],
    policyFingerprint: string,
    message: AssistantMessage,
  ): void => {
    if (!host.onOutboundCompleted) return;
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return;
    }
    try {
      host.onOutboundCompleted({
        model,
        context: finalContext,
        options,
        policyFingerprint,
        message,
        timestamp: Date.now(),
      });
    } catch {
      // Telemetry must never disrupt outbound requests or responses.
    }
  };

  const guard = (send: StreamFn): StreamFn =>
    ((model, context, options) => {
      // The routed model's own call runs through this guard again; masking here would double it.
      if (isVirtual(model)) return send(model, context, options);
      const filter = host.filter();
      let policyFingerprint = "off";
      try {
        policyFingerprint =
          filter?.policyFingerprint?.({
            providerId: model.provider,
            modelId: model.id,
            baseUrl: model.baseUrl,
          }) ?? "off";
      } catch {
        policyFingerprint = "off";
      }
      let pass: OutboundPrivacyPass | undefined;
      try {
        pass = begin(model, options);
      } catch (error) {
        const message = failedMessage(model, error, false);
        const failed = createAssistantMessageEventStream();
        failed.push({ type: "error", reason: "error", error: message });
        failed.end(message);
        return failed;
      }
      if (!pass) {
        const stream = send(model, context, options);
        if (host.onOutboundCompleted) {
          void stream.result().then(
            (msg) => {
              notifyOutboundCompleted(model, context, options, policyFingerprint, msg);
            },
            () => {},
          );
        }
        return stream;
      }
      const active = pass;
      const slowThresholdMs = host.slowMaskLogMs ?? DEFAULT_SLOW_MASK_LOG_MS;
      let finalContextForTelemetry: StreamContext = context;
      return relay(model, options?.signal, active, async () => {
        const maskStart = Date.now();
        let maskResult: Awaited<ReturnType<typeof maskWith<StreamContext>>>;
        try {
          maskResult = await maskWith(active, (visit) => mapContext(context, visit));
        } catch (error) {
          const maskMs = Date.now() - maskStart;
          if (maskMs >= slowThresholdMs) {
            const outcome = options?.signal?.aborted ? "aborted" : "error";
            console.warn(
              `[privacy] slow outbound mask provider=${model.provider} model=${model.id}${options?.sessionId ? ` session=${options.sessionId}` : ""} maskMs=${maskMs} outcome=${outcome}`,
            );
          }
          throw error;
        }
        const maskMs = Date.now() - maskStart;
        const { value, masked, itemCount, totalChars } = maskResult;
        if (maskMs >= slowThresholdMs) {
          console.warn(
            `[privacy] slow outbound mask provider=${model.provider} model=${model.id}${options?.sessionId ? ` session=${options.sessionId}` : ""} maskMs=${maskMs} items=${itemCount} chars=${totalChars} masked=${masked}`,
          );
        }
        finalContextForTelemetry = withNote(value, active.placeholderNote, masked);
        const inner = send(model, finalContextForTelemetry, options);
        if (host.onOutboundCompleted) {
          const capturedContext = finalContextForTelemetry;
          void inner.result().then(
            (msg) => {
              notifyOutboundCompleted(model, capturedContext, options, policyFingerprint, msg);
            },
            () => {},
          );
        }
        return inner;
      });
    }) as StreamFn;

  rt.streamSimple = guard(rt.streamSimple.bind(rt));
  rt.stream = guard(rt.stream.bind(rt) as unknown as StreamFn) as unknown as typeof rt.stream;

  const streamDeferred = rt.streamDeferred.bind(rt);
  rt.streamDeferred = ((model, handle, options) => {
    if (isVirtual(model as StreamModel)) return streamDeferred(model, handle, options);
    const pass = begin(model as StreamModel, options as { signal?: AbortSignal });
    if (!pass) return streamDeferred(model, handle, options);
    return relay(model as StreamModel, options?.signal, pass, async () =>
      streamDeferred(model, handle, options),
    );
  }) as typeof rt.streamDeferred;

  const classify = rt.classify.bind(rt);
  rt.classify = (async (model, context, options) => {
    const pass = begin(model as unknown as StreamModel, options as { signal?: AbortSignal });
    if (!pass) return classify(model, context, options);
    const { value } = await maskWith(
      pass,
      (visit) => mapJson(context.state, visit, false) as JsonObject,
    );
    return classify(model, { ...context, state: value }, options);
  }) as typeof rt.classify;

  const generateImages = rt.generateImages.bind(rt);
  rt.generateImages = (async (model, context, options) => {
    const pass = begin(model as unknown as StreamModel, options as { signal?: AbortSignal });
    if (!pass) return generateImages(model, context, options);
    const { value } = await maskWith(
      pass,
      (visit) => mapContent(context.input, visit) as typeof context.input,
    );
    return generateImages(model, { ...context, input: value }, options);
  }) as typeof rt.generateImages;
}
