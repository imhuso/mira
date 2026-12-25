import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  StreamOptions,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  OutboundPrivacyFilter,
  OutboundPrivacyPass,
  OutboundPrivacyRestorer,
  OutboundPrivacyText,
  PromptCacheInvalidationRecord,
  RuntimeContextFile,
  RuntimeSkillSpec,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPiRuntime,
  evaluatePromptCacheOutcome,
  extractOutboundUsageCounts,
  fingerprintOutboundContext,
  installOutboundPrivacy,
  PromptCacheInvalidationTracker,
} from "../src/index.ts";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedAnthropicRequest {
  readonly url: string;
  readonly body: {
    readonly model?: string;
    readonly system?: unknown;
    readonly tools?: unknown;
    readonly messages?: unknown[];
  };
  readonly rawBody: string;
}

interface MockUsageReply {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly text?: string;
}

async function startMockAnthropicServer(
  nextUsage: () => MockUsageReply,
): Promise<{
  readonly baseUrl: string;
  readonly captured: CapturedAnthropicRequest[];
}> {
  const captured: CapturedAnthropicRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsed: CapturedAnthropicRequest["body"] = {};
      try {
        parsed = JSON.parse(rawBody) as CapturedAnthropicRequest["body"];
      } catch {
        // ignore
      }
      captured.push({ url: req.url ?? "", body: parsed, rawBody });

      const reply = nextUsage();
      const text = reply.text ?? "Acknowledged.";
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const events = [
        {
          type: "message_start",
          message: {
            id: `msg_${captured.length}`,
            type: "message",
            role: "assistant",
            model: parsed.model ?? "claude-test",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: reply.inputTokens,
              output_tokens: 1,
              cache_creation_input_tokens: reply.cacheWriteTokens,
              cache_read_input_tokens: reply.cacheReadTokens,
            },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: reply.outputTokens },
        },
        { type: "message_stop" },
      ];
      for (const ev of events) {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      res.end();
    });
  });
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    captured,
  };
}

async function drainTurn(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ev of iter) {
    // drain
  }
}

describe("PI adapter real wire request stability, live compaction refresh, privacy masking & cache invalidation reasons", () => {
  it("keeps wire tools, system, and prior messages byte-for-byte identical after resume, applies latest snapshot after live compaction, and never leaks secrets into invalidation records", async () => {
    const cwd = makeTempDir();
    const agentDir = makeTempDir();
    const agentsPath = path.join(cwd, "AGENTS.md");
    const skillPath = path.join(cwd, "SKILL.md");

    let usageIdx = 0;
    const usagePlan: MockUsageReply[] = [
      // Turn 1: initial cache write
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 4_000 },
      // Turn 2 (after resume with pinned snapshot + update block): full cache read hit!
      { inputTokens: 80, outputTokens: 10, cacheReadTokens: 4_000, cacheWriteTokens: 120 },
      // Turn 3 (compaction summary generation inside PI compact())
      {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        text: "Compacted summary of earlier discussion.",
      },
      // Turn 4 (first prompt after live compaction + updatePromptContext -> expected reset, no false invalidation)
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 3_500 },
    ];
    const mockServer = await startMockAnthropicServer(
      () => usagePlan[Math.min(usageIdx++, usagePlan.length - 1)]!,
    );

    const rt = createPiRuntime({ agentDir });
    rt.registerModelProvider({
      id: "mock-anth",
      label: "Mock Anthropic",
      api: "anthropic-messages",
      baseUrl: mockServer.baseUrl,
      requiresApiKey: false,
      apiKey: async () => undefined,
      models: [
        {
          id: "claude-test",
          name: "Claude Test",
          provider: "mock-anth",
          api: "anthropic-messages",
          contextWindow: 200_000,
          maxOutputTokens: 4_096,
        },
      ],
    });

    const v1ContextFiles: RuntimeContextFile[] = [
      { path: agentsPath, content: "RULE_V1_MARKER: keep prefix stable" },
    ];
    const v1Skills: RuntimeSkillSpec[] = [
      {
        name: "alpha-skill",
        description: "SKILL_V1_DESC",
        filePath: skillPath,
        baseDir: cwd,
      },
    ];
    const tools = [
      {
        name: "read",
        description: "Read file tool v1",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        execute: async () => ({ content: [{ type: "text" as const, text: "file-content" }] }),
      },
      {
        name: "custom_probe",
        description: "Probe tool v1",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
      },
    ];

    const invalidations: PromptCacheInvalidationRecord[] = [];
    let latestFingerprint:
      | Parameters<NonNullable<Parameters<typeof rt.createSession>[0]["onCacheFingerprint"]>>[0]
      | undefined;

    const session1 = await rt.createSession({
      cwd,
      model: { provider: "mock-anth", id: "claude-test" },
      systemPrompt: "BASE_SYSTEM_PROMPT",
      contextFiles: v1ContextFiles,
      skills: v1Skills,
      tools,
      compaction: { enabled: true, thresholdPercent: 80, keepRecentTokens: 10 },
      promptCache: { retention: "short", warming: false },
      onCacheFingerprint: (fp) => {
        latestFingerprint = fp;
      },
      onCacheInvalidation: (rec) => {
        invalidations.push(rec);
      },
    });

    await drainTurn(
      session1.prompt({
        text: "hello turn 1 with enough content to exceed keepRecentTokens during compaction later on ".repeat(4),
      }),
    );
    expect(mockServer.captured.length).toBe(1);
    const req1 = mockServer.captured[0]!.body;
    expect(mockServer.captured[0]!.rawBody).toContain("RULE_V1_MARKER");
    expect(mockServer.captured[0]!.rawBody).toContain("SKILL_V1_DESC");

    // Simulate idle eviction / restart: dispose live PI session and resume with pinned v1 snapshot
    const sessionRef = session1.ref;
    await session1.dispose();

    const session2 = await rt.resumeSession(sessionRef, {
      cwd,
      model: { provider: "mock-anth", id: "claude-test" },
      systemPrompt: "BASE_SYSTEM_PROMPT",
      contextFiles: v1ContextFiles,
      skills: v1Skills,
      tools,
      compaction: { enabled: true, thresholdPercent: 80, keepRecentTokens: 10 },
      promptCache: { retention: "short", warming: false },
      initialCacheFingerprint: latestFingerprint,
      onCacheFingerprint: (fp) => {
        latestFingerprint = fp;
      },
      onCacheInvalidation: (rec) => {
        invalidations.push(rec);
      },
    });

    await drainTurn(
      session2.prompt({
        text: `${"hello turn 2 context padding ".repeat(4)}\n\n<mira_context_update>\n[Context file updated]\nRULE_V2_MARKER\n</mira_context_update>`,
      }),
    );
    expect(mockServer.captured.length).toBe(2);
    const req2 = mockServer.captured[1]!.body;

    // Wire-level byte-for-byte assertions on tools, system, and prior messages!
    // Note: Anthropic moves the trailing `cache_control` breakpoint to the latest user message each turn.
    const stripCacheControl = (msgs: readonly unknown[] | undefined) =>
      JSON.stringify(msgs, (key, val) => (key === "cache_control" ? undefined : val));
    expect(JSON.stringify(req2.tools)).toBe(JSON.stringify(req1.tools));
    expect(JSON.stringify(req2.system)).toBe(JSON.stringify(req1.system));
    expect(stripCacheControl(req2.messages?.slice(0, req1.messages!.length))).toBe(
      stripCacheControl(req1.messages),
    );
    // Latest user turn carries the update block
    expect(JSON.stringify(req2.messages?.at(-1))).toContain("RULE_V2_MARKER");
    // No spurious cache invalidation on turn 1 or cache-hit turn 2
    expect(invalidations).toEqual([]);

    // Live compaction inside PI + updatePromptContext -> next wire request uses v2 snapshot directly
    await session2.compact?.("summarize");
    await session2.updatePromptContext?.({
      contextFiles: [{ path: agentsPath, content: "RULE_V2_LIVE_COMPACT" }],
      skills: [
        {
          name: "alpha-skill",
          description: "SKILL_V2_LIVE_COMPACT",
          filePath: skillPath,
          baseDir: cwd,
        },
      ],
    });
    await drainTurn(session2.prompt({ text: "hello after compact" }));

    const reqAfterCompact = mockServer.captured.at(-1)!;
    expect(reqAfterCompact.rawBody).toContain("RULE_V2_LIVE_COMPACT");
    expect(reqAfterCompact.rawBody).toContain("SKILL_V2_LIVE_COMPACT");
    expect(reqAfterCompact.rawBody).not.toContain("RULE_V1_MARKER");
    expect(reqAfterCompact.rawBody).not.toContain("SKILL_V1_DESC");
    // Expected compaction reset MUST NOT be misreported as an invalidation
    expect(invalidations).toEqual([]);

    await session2.dispose();
    await rt.dispose();
  });

  it("masks entire outbound request immediately when privacy is enabled/tightened and attributes invalidation to privacy_policy without leaking raw secrets", async () => {
    const SECRET_API_KEY = "sk-ant-api03-SUPER_SECRET_VALUE_9999";
    const SECRET_EMAIL = "alice.confidential@example.com";

    let privacyMode: "off" | "secrets" | "secrets+personal" = "off";
    const sentContexts: Context[] = [];
    let reqCounter = 0;

    const model: Model<string> = {
      api: "anthropic-messages",
      provider: "acme",
      id: "claude-opus",
      name: "Claude Opus",
      baseUrl: "https://api.acme.test",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4_096,
    };

    const usageByReq = [
      // Req 1 (privacy off): establishes cache
      { input: 50, cacheRead: 0, cacheWrite: 2_000 },
      // Req 2 (privacy enabled -> secrets): cache invalidated
      { input: 50, cacheRead: 0, cacheWrite: 2_100 },
      // Req 3 (privacy tightened -> secrets+personal): cache invalidated again
      { input: 50, cacheRead: 100, cacheWrite: 2_150 },
    ];

    const fakeModelRuntime = {
      streamSimple(
        m: Model<string>,
        context: Context,
        _options?: StreamOptions,
      ): AssistantMessageEventStream {
        sentContexts.push(context);
        const u = usageByReq[reqCounter++]!;
        const finalMsg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: m.api,
          provider: m.provider,
          model: m.id,
          usage: {
            input: u.input,
            output: 10,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
            totalTokens: u.input + 10 + u.cacheRead + u.cacheWrite,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        const out = createAssistantMessageEventStream();
        queueMicrotask(() => {
          out.push({ type: "done", reason: "stop", message: finalMsg } as AssistantMessageEvent);
          out.end(finalMsg);
        });
        return out;
      },
      stream(m: Model<string>, context: Context, options?: StreamOptions) {
        return this.streamSimple(m, context, options);
      },
      streamDeferred() {
        throw new Error("unused");
      },
      classify: async () => ({ answers: {} }),
      generateImages: async () => ({ output: [], stopReason: "stop" as const }),
    };

    const filter: OutboundPrivacyFilter = {
      policyFingerprint: () =>
        privacyMode === "off"
          ? "off"
          : privacyMode === "secrets"
            ? "aaaaaaaaaaaaaaaa"
            : "bbbbbbbbbbbbbbbb",
      begin: (): OutboundPrivacyPass | undefined => {
        if (privacyMode === "off") return undefined;
        const modeNow = privacyMode;
        return {
          placeholderNote: "[privacy-note]",
          mask: async (texts: readonly OutboundPrivacyText[]) =>
            texts.map((t) => {
              let out = t.text.split(SECRET_API_KEY).join("{{API_KEY_11111111}}");
              if (modeNow === "secrets+personal") {
                out = out.split(SECRET_EMAIL).join("{{EMAIL_22222222}}");
              }
              return out;
            }),
          restore: (s) => s,
          createRestorer: (): OutboundPrivacyRestorer => ({
            push: (d) => d,
            flush: () => "",
          }),
        };
      },
    };

    const tracker = new PromptCacheInvalidationTracker();
    const invalidations: PromptCacheInvalidationRecord[] = [];
    tracker.registerSession("sess-priv", {
      onInvalidation: (rec) => invalidations.push(rec),
    });

    installOutboundPrivacy(fakeModelRuntime as unknown as ModelRuntime, {
      filter: () => filter,
      cwdOf: () => "/tmp/project",
      onOutboundCompleted: ({ model: m, context, options, policyFingerprint, message, timestamp }) => {
        if (!options?.sessionId) return;
        tracker.recordCompletedOutbound({
          sessionId: options.sessionId,
          provider: m.provider,
          model: m.id,
          privacyPolicyHash: policyFingerprint,
          summary: tracker.fingerprintContext(context, options.sessionId),
          usage: extractOutboundUsageCounts(message),
          timestamp,
        });
      },
    });

    const baseContext: Context = {
      systemPrompt: `System instructions mentioning ${SECRET_API_KEY}`,
      messages: [
        {
          role: "user",
          content: `Contact ${SECRET_EMAIL} with key ${SECRET_API_KEY}`,
          timestamp: 1,
        },
      ],
    };

    // Turn 1: privacy off -> raw values sent
    await fakeModelRuntime.streamSimple(model, baseContext, { sessionId: "sess-priv" }).result();
    expect(JSON.stringify(sentContexts[0])).toContain(SECRET_API_KEY);
    expect(JSON.stringify(sentContexts[0])).toContain(SECRET_EMAIL);
    expect(invalidations).toHaveLength(0);

    // Turn 2: enable secrets privacy -> NEXT request immediately masks SECRET_API_KEY everywhere
    privacyMode = "secrets";
    await fakeModelRuntime.streamSimple(model, baseContext, { sessionId: "sess-priv" }).result();
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.stringify(sentContexts[1])).not.toContain(SECRET_API_KEY);
    expect(JSON.stringify(sentContexts[1])).toContain("{{API_KEY_11111111}}");
    expect(JSON.stringify(sentContexts[1])).toContain(SECRET_EMAIL);

    // Turn 3: tighten to include personal -> NEXT request immediately masks SECRET_EMAIL too
    privacyMode = "secrets+personal";
    await fakeModelRuntime.streamSimple(model, baseContext, { sessionId: "sess-priv" }).result();
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.stringify(sentContexts[2])).not.toContain(SECRET_API_KEY);
    expect(JSON.stringify(sentContexts[2])).not.toContain(SECRET_EMAIL);
    expect(JSON.stringify(sentContexts[2])).toContain("{{EMAIL_22222222}}");

    expect(invalidations.map((r) => r.reason)).toEqual(["privacy_policy", "privacy_policy"]);
    const serializedRecords = JSON.stringify(invalidations);
    expect(serializedRecords).not.toContain(SECRET_API_KEY);
    expect(serializedRecords).not.toContain(SECRET_EMAIL);
    expect(serializedRecords).not.toContain("System instructions");
  });

  it("classifies all 7 invalidation reasons accurately, suppresses first-turn & expected resets, and keeps records free of prompt text & secrets", () => {
    const salt = new Uint8Array(32).fill(7);
    const secretMarker = "TOP_SECRET_TOKEN_XYZ_98765";
    const baseCtx: Context = {
      systemPrompt: `Base system ${secretMarker}`,
      tools: [
        {
          name: "read",
          description: "Read file",
          parameters: { type: "object", properties: { path: { type: "string" } } } as unknown as object,
        },
      ],
      messages: [
        { role: "user", content: `First prompt ${secretMarker}`, timestamp: 1 },
      ],
    };

    const t0 = 1_700_000_000_000;
    const baseSummary = fingerprintOutboundContext(baseCtx, salt);

    // 0. First request -> no invalidation; persisted fingerprint stays O(1) constant size
    const first = evaluatePromptCacheOutcome({
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: baseSummary,
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_000 },
        timestamp: t0,
      },
      salt,
    });
    expect(first.invalidation).toBeUndefined();
    const prev = first.nextFingerprint;
    expect(Buffer.byteLength(JSON.stringify(prev), "utf8")).toBeLessThan(600);
    expect(prev.messageCount).toBe(1);

    // 1. system_prompt
    const sysChanged = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: fingerprintOutboundContext({ ...baseCtx, systemPrompt: "Changed system" }, salt),
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_100 },
        timestamp: t0 + 30_000,
      },
      salt,
    });
    expect(sysChanged.invalidation?.reason).toBe("system_prompt");

    // 2. tools
    const toolsChanged = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: fingerprintOutboundContext(
          {
            ...baseCtx,
            tools: [
              ...(baseCtx.tools ?? []),
              { name: "write", description: "Write file", parameters: { type: "object" } as unknown as object },
            ],
          },
          salt,
        ),
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_200 },
        timestamp: t0 + 30_000,
      },
      salt,
    });
    expect(toolsChanged.invalidation?.reason).toBe("tools");

    // 3. history_rewrite (detected via O(1) rolling prefix hash at previous messageCount)
    const historyChanged = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: fingerprintOutboundContext(
          {
            ...baseCtx,
            messages: [
              { role: "user", content: "Rewritten first prompt", timestamp: 1 },
              { role: "user", content: "Second turn appended", timestamp: 2 },
            ],
          },
          salt,
          prev.messageCount,
        ),
        usage: { inputTokens: 100, cacheReadTokens: 1_000, cacheWriteTokens: 4_000 },
        timestamp: t0 + 30_000,
      },
      salt,
    });
    expect(historyChanged.invalidation?.reason).toBe("history_rewrite");

    // 3b. Appending a new turn without rewriting prior messages -> NOT history_rewrite
    const cleanAppendSummary = fingerprintOutboundContext(
      {
        ...baseCtx,
        messages: [
          ...baseCtx.messages,
          { role: "user", content: "Second turn appended cleanly", timestamp: 2 },
        ],
      },
      salt,
      prev.messageCount,
    );
    const cleanAppendHit = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: cleanAppendSummary,
        usage: { inputTokens: 100, cacheReadTokens: 5_000, cacheWriteTokens: 100 },
        timestamp: t0 + 30_000,
      },
      salt,
    });
    expect(cleanAppendHit.invalidation).toBeUndefined();

    // 4. privacy_policy
    const privacyChanged = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "1122334455667788",
        summary: fingerprintOutboundContext({ ...baseCtx, systemPrompt: "Masked system" }, salt),
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_000 },
        timestamp: t0 + 30_000,
      },
      salt,
    });
    expect(privacyChanged.invalidation?.reason).toBe("privacy_policy");

    // 5. expired (> 5m for short retention, unchanged prefix)
    const expired = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: baseSummary,
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_000 },
        timestamp: t0 + 6 * 60_000,
      },
      salt,
    });
    expect(expired.invalidation?.reason).toBe("expired");

    // 6. upstream_miss (within 5m TTL, identical prefix, yet cache read dropped to 0)
    const upstreamMiss = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: baseSummary,
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_000 },
        timestamp: t0 + 60_000,
      },
      salt,
    });
    expect(upstreamMiss.invalidation?.reason).toBe("upstream_miss");

    // 7. unknown (unmarked model switch with unchanged prefix within TTL)
    const unknown = evaluatePromptCacheOutcome({
      previous: prev,
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-other",
        retention: "short",
        privacyPolicyHash: "off",
        summary: baseSummary,
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5_000 },
        timestamp: t0 + 60_000,
      },
      salt,
    });
    expect(unknown.invalidation?.reason).toBe("unknown");

    // Expected compaction reset suppresses invalidation
    const expectedCompaction = evaluatePromptCacheOutcome({
      previous: prev,
      expectedReset: "compaction",
      observation: {
        sessionId: "s",
        provider: "acme",
        model: "claude-opus",
        retention: "short",
        privacyPolicyHash: "off",
        summary: fingerprintOutboundContext({ ...baseCtx, systemPrompt: "Fresh post-compact" }, salt),
        usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 3_000 },
        timestamp: t0 + 30_000,
      },
      salt,
    });
    expect(expectedCompaction.invalidation).toBeUndefined();

    // Verify zero leakage of prompt text or secret across all emitted records
    const allRecords = [
      sysChanged.invalidation,
      toolsChanged.invalidation,
      historyChanged.invalidation,
      privacyChanged.invalidation,
      expired.invalidation,
      upstreamMiss.invalidation,
      unknown.invalidation,
    ];
    const dumped = JSON.stringify(allRecords);
    expect(dumped).not.toContain(secretMarker);
    expect(dumped).not.toContain("Base system");
    expect(dumped).not.toContain("First prompt");
    expect(dumped).not.toContain("Read file");
  });
});
