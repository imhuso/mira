import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PrivacyService } from "@mira/app";
import { createKernel, type Kernel } from "@mira/kernel";
import { builtinPlugins } from "@mira/plugins-all";
import { installOutboundPrivacy, type OutboundPrivacyHost } from "@mira/runtime-pi";
import { afterEach, describe, expect, it } from "vitest";

/** Extension point declared by `@mira/privacy-api`; CLI does not depend on that package directly. */
const PRIVACY_DETECTOR_EXTENSION_POINT = "privacy.detector";

/** A value the real `privacy-rules` detector classifies as API_KEY (assembled so it is not a lookup hit). */
const REAL_KEY = ["sk-or-v1", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4"].join("-");
const MODEL = {
  provider: "test-provider",
  id: "test-model",
  api: "openai-completions",
  baseUrl: "https://api.example.test/v1",
};

type Sent = Record<string, unknown>;

interface FakeRuntime {
  sent: Sent[];
  streamSimple: (model: unknown, context: Sent, options?: unknown) => unknown;
  stream: (model: unknown, context: Sent, options?: unknown) => unknown;
  streamDeferred: (model: unknown, handle: unknown, options?: unknown) => unknown;
  classify: (model: unknown, context: Sent, options?: unknown) => unknown;
  generateImages: (model: unknown, context: Sent, options?: unknown) => unknown;
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "privacy-e2e-"));
  dirs.push(dir);
  return dir;
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

/** Assistant event stream with just enough shape for `installOutboundPrivacy` to relay it. */
function fakeStream(events: readonly Sent[], final: Sent) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
    result: async () => final,
  };
}

function message(content: Sent[], extra: Sent = {}): Sent {
  return {
    role: "assistant",
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    content,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop",
    timestamp: 0,
    ...extra,
  };
}

/** A runtime whose lowest-level vendor call never leaves the process. */
function fakeRuntime(
  reply: () => { readonly events: readonly Sent[]; readonly final: Sent },
): FakeRuntime {
  const runtime: FakeRuntime = {
    sent: [],
    streamSimple: (_model, context) => {
      runtime.sent.push(context);
      const { events, final } = reply();
      return fakeStream(events, final);
    },
    stream: (_model, context) => {
      runtime.sent.push(context);
      const { events, final } = reply();
      return fakeStream(events, final);
    },
    streamDeferred: () => fakeStream([], message([])),
    classify: () => ({}) as never,
    generateImages: () => Promise.resolve({}) as never,
  };
  return runtime;
}

async function collect(stream: AsyncIterable<unknown>): Promise<Sent[]> {
  const seen: Sent[] = [];
  for await (const event of stream) seen.push(event as Sent);
  return seen;
}

function privacyService(
  kernel: Kernel,
  extra: { storedSecrets?: () => Promise<readonly string[]>; lists?: string } = {},
) {
  const dataDir = tempDir();
  if (extra.lists !== undefined) writeFileSync(path.join(dataDir, "lists.json"), extra.lists);
  return new PrivacyService(kernel, {
    dataDir,
    readConfig: () => ({ enabled: true, secrets: true, personal: false, model: false, modelId: "astrlink-guard", kinds: {}, providers: {} }),
    ...(extra.storedSecrets ? { storedSecrets: extra.storedSecrets } : {}),
  });
}

async function kernelWithRules(): Promise<Kernel> {
  const kernel = createKernel();
  const plugin = builtinPlugins.find((p) => p.id === "privacy-rules");
  if (!plugin) throw new Error("privacy-rules plugin missing from @mira/plugins-all");
  kernel.register(plugin);
  await kernel.reconcile();
  return kernel;
}

function install(runtime: FakeRuntime, service: PrivacyService): void {
  const host: OutboundPrivacyHost = { filter: () => service, cwdOf: () => undefined };
  installOutboundPrivacy(runtime as never, host);
}

describe("end-to-end outbound privacy (real Core, real rules, real adapter hook)", () => {
  it("masks the outbound request and restores the reply and tool arguments", async () => {
    const kernel = await kernelWithRules();
    const service = privacyService(kernel);
    const runtime = fakeRuntime(() => ({ events: [], final: message([]) }));
    let placeholder = "";
    runtime.streamSimple = (_model, context) => {
      runtime.sent.push(context);
      placeholder = /\{\{API_KEY_[a-z2-7]{8}\}\}/.exec(JSON.stringify(context))?.[0] ?? "";
      const text = `key is ${placeholder}`;
      const partial = message([{ type: "text", text }]);
      return fakeStream(
        [
          { type: "text_start", contentIndex: 0, partial: message([{ type: "text", text: "" }]) },
          { type: "text_delta", contentIndex: 0, delta: text, partial },
          { type: "text_end", contentIndex: 0, content: text, partial },
          {
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: { id: "t1", name: "lookup", arguments: { key: placeholder } },
            partial,
          },
          {
            type: "done",
            reason: "stop",
            message: message([
              { type: "text", text },
              { type: "toolCall", id: "t1", name: "lookup", arguments: { key: placeholder } },
            ]),
          },
        ],
        message([
          { type: "text", text },
          { type: "toolCall", id: "t1", name: "lookup", arguments: { key: placeholder } },
        ]),
      );
    };
    install(runtime, service);

    const events = await collect(
      runtime.streamSimple(MODEL, {
        systemPrompt: "be helpful",
        messages: [{ role: "user", content: `use ${REAL_KEY}` }],
      }) as AsyncIterable<unknown>,
    );

    expect(runtime.sent).toHaveLength(1);
    const outbound = JSON.stringify(runtime.sent[0]);
    expect(outbound).not.toContain(REAL_KEY);
    expect(outbound).toContain("{{API_KEY_");
    expect(placeholder).toMatch(/^\{\{API_KEY_[a-z2-7]{8}\}\}$/);

    const textDeltas = events
      .filter((e) => e.type === "text_delta" && e.contentIndex === 0)
      .map((e) => String(e.delta));
    expect(textDeltas.join("")).toBe(`key is ${REAL_KEY}`);
    const toolEnd = events.find((e) => e.type === "toolcall_end");
    expect(field(field(toolEnd, "toolCall"), "arguments")).toMatchObject({ key: REAL_KEY });

    const done = events.find((e) => e.type === "done");
    const content = field(field(done, "message"), "content");
    expect(Array.isArray(content)).toBe(true);
    expect((content as Sent[]).some((block) => field(block, "text") === `key is ${REAL_KEY}`)).toBe(
      true,
    );
  });

  it.each([
    ["no detection plugin", async () => ({ kernel: createKernel() })],
    [
      "a detector that throws",
      async () => {
        const kernel = createKernel();
        const throwing = {
          id: "throwing",
          kinds: [{ kind: "API_KEY", category: "secret", label: { zh: "密钥", en: "API key" } }],
          detect: () => {
            throw new Error(`boom ${REAL_KEY}`);
          },
        };
        kernel.contributions.add(PRIVACY_DETECTOR_EXTENSION_POINT, throwing, "test");
        return { kernel };
      },
    ],
    [
      "a corrupted word list",
      async () => ({ kernel: await kernelWithRules(), lists: "{not json" }),
    ],
    [
      "a keychain read failure",
      async () => ({
        kernel: await kernelWithRules(),
        storedSecrets: async (): Promise<readonly string[]> => {
          throw new Error(`keychain locked ${REAL_KEY}`);
        },
      }),
    ],
  ] as const)("sends nothing when %s", async (_label, setup) => {
    const { kernel, ...rest } = await setup();
    const service = privacyService(kernel, rest);
    const runtime = fakeRuntime(() => ({ events: [], final: message([]) }));
    install(runtime, service);

    const events = await collect(
      runtime.streamSimple(MODEL, {
        messages: [{ role: "user", content: `use ${REAL_KEY}` }],
      }) as AsyncIterable<unknown>,
    );

    expect(runtime.sent).toHaveLength(0);
    const error = events.find((e) => e.type === "error");
    expect(error).toBeDefined();
    expect(JSON.stringify(error)).not.toContain(REAL_KEY);
  });
});
