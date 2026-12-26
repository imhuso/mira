import { describe, expect, it, vi } from "vitest";
import {
  fingerprintOutboundContext,
  PromptCacheInvalidationTracker,
} from "../src/cache-invalidation.ts";
import {
  PROTECTED_SHAKE_TOOL_NAMES,
  shakePiSession,
  type PiShakeEntry,
  type PiShakeSessionManager,
} from "../src/context-shake.ts";
import {
  ensureThinkingPrefixDropPayload,
  THINKING_BINDING_CONTROLS_BETA,
  toPiModelEntry,
} from "../src/pi-runtime.ts";

function createInMemorySessionManager(initialEntries: PiShakeEntry[]) {
  const entries: PiShakeEntry[] = [...initialEntries];
  let editSeq = 0;

  const manager: PiShakeSessionManager = {
    getBranch() {
      return entries;
    },
    buildContextEntries() {
      return entries;
    },
    appendContextEdit(targetId, replacement) {
      const id = `edit-${++editSeq}`;
      entries.push({
        id,
        type: "context_edit",
        targetId,
        replacement,
      });
      return id;
    },
    buildSessionContext() {
      const edits = new Map<string, { readonly content: unknown } | null>();
      for (const e of entries) {
        if (e.type === "context_edit" && e.targetId) {
          edits.set(e.targetId, e.replacement ?? null);
        }
      }
      const messages: unknown[] = [];
      for (const e of entries) {
        if (e.type !== "message" || !e.message) continue;
        const edit = edits.get(e.id);
        if (edit === null) continue;
        messages.push(
          edit !== undefined ? { ...e.message, content: edit.content } : e.message,
        );
      }
      return { messages };
    },
  };
  return { manager, entries };
}

describe("shakePiSession (E4)", () => {
  it("strips bulky older tool results outside keepRecentTurns and preserves recent turns", async () => {
    const bigOutput = "x".repeat(6000);
    const smallOutput = "ok";
    const { manager } = createInMemorySessionManager([
      { id: "m1", type: "message", message: { role: "user", content: "turn 1" } },
      {
        id: "m2",
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-1",
              name: "read",
              arguments: { path: "src/huge.ts" },
            },
          ],
        },
      },
      {
        id: "m3",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          content: [{ type: "text", text: bigOutput }],
        },
      },
      {
        id: "m4",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-small",
          toolName: "grep",
          content: [{ type: "text", text: smallOutput }],
        },
      },
      { id: "m5", type: "message", message: { role: "user", content: "turn 2" } },
      {
        id: "m6",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-2",
          toolName: "bash",
          content: [{ type: "text", text: "y".repeat(6000) }],
        },
      },
      { id: "m7", type: "message", message: { role: "user", content: "turn 3" } },
    ]);

    let replacedMessages: unknown[] | undefined;
    const agent = {
      replaceMessages(msgs: unknown[]) {
        replacedMessages = msgs;
      },
    };

    const res = await shakePiSession(manager, agent, {
      target: "all",
      minResultChars: 4000,
      keepRecentTurns: 2,
    });

    expect(res.target).toBe("all");
    expect(res.shakenCount).toBe(1);
    expect(res.freedChars).toBeGreaterThan(5500);
    expect(res.freedTokens).toBeGreaterThan(1500);
    expect(replacedMessages).toBeDefined();

    const shakenMsg = replacedMessages![2] as {
      content: Array<{ text: string }>;
    };
    expect(shakenMsg.content[0]!.text).toContain("Shaken tool result: read");
    expect(shakenMsg.content[0]!.text).toContain("src/huge.ts");

    // Recent turn 2's big tool output must remain untouched.
    const protectedMsg = replacedMessages![5] as {
      content: Array<{ text: string }>;
    };
    expect(protectedMsg.content[0]!.text).toHaveLength(6000);

    // Second shake is idempotent (0 newly shaken items).
    const second = await shakePiSession(manager, agent, {
      target: "all",
      minResultChars: 4000,
      keepRecentTurns: 2,
    });
    expect(second.shakenCount).toBe(0);
    expect(second.freedChars).toBe(0);
  });

  it("supports target='images' to strip only older image blocks without touching text tool results", async () => {
    const bigOutput = "z".repeat(8000);
    const { manager } = createInMemorySessionManager([
      {
        id: "u1",
        type: "message",
        message: {
          role: "user",
          content: [
            { type: "text", text: "check this screenshot" },
            { type: "image", mimeType: "image/png", data: "A".repeat(16000) },
          ],
        },
      },
      {
        id: "t1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text: bigOutput }],
        },
      },
      { id: "u2", type: "message", message: { role: "user", content: "recent 1" } },
      { id: "u3", type: "message", message: { role: "user", content: "recent 2" } },
    ]);

    const res = await shakePiSession(manager, undefined, {
      target: "images",
      minResultChars: 4000,
      keepRecentTurns: 2,
    });

    expect(res.target).toBe("images");
    expect(res.shakenCount).toBe(1);
    expect(res.freedChars).toBeGreaterThan(3000);

    const ctx = manager.buildSessionContext!();
    const u1 = ctx.messages[0] as { content: Array<{ type: string; text?: string }> };
    expect(u1.content.every((b) => b.type === "text")).toBe(true);
    expect(u1.content[1]?.text).toContain("Image stripped by shake");

    // Text-only bulky tool result was not touched by target="images".
    const t1 = ctx.messages[1] as { content: Array<{ text: string }> };
    expect(t1.content[0]?.text).toHaveLength(8000);
  });

  it("preview=true estimates savings with zero side effects (no edits, no spill, no message replace)", async () => {
    const bigOutput = "a".repeat(8000);
    const { manager, entries } = createInMemorySessionManager([
      { id: "u1", type: "message", message: { role: "user", content: "turn 1" } },
      {
        id: "t1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "bash",
          content: [{ type: "text", text: bigOutput }],
        },
      },
      { id: "u2", type: "message", message: { role: "user", content: "turn 2" } },
      { id: "u3", type: "message", message: { role: "user", content: "turn 3" } },
    ]);

    const entryCountBefore = entries.length;
    const spillSpy = vi.fn(async () => "proc://spill/should-not-be-called");
    const replaceSpy = vi.fn();

    const preview = await shakePiSession(
      manager,
      { replaceMessages: replaceSpy },
      {
        target: "all",
        minResultChars: 4000,
        keepRecentTurns: 2,
        preview: true,
        spillOriginal: spillSpy,
      },
    );

    expect(preview.shakenCount).toBe(1);
    expect(preview.freedChars).toBeGreaterThan(7500);
    expect(preview.freedTokens).toBeGreaterThan(2000);
    expect(preview.tokensBefore).toBeGreaterThan(preview.tokensAfter ?? 0);
    expect(entries).toHaveLength(entryCountBefore);
    expect(spillSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("preserves user messages (including images) and protected edit/decision/state tools when target='all'", async () => {
    const big = "p".repeat(6000);
    const protectedTools = [
      "edit",
      "write",
      "ast_edit",
      "plan_write",
      "apply_patch",
      "multi_edit",
      "notebook_edit",
      "ask",
      "report_outcome",
      "unattended_log",
      "enter_plan_mode",
      "exit_plan_mode",
      "team_mode",
      "todo",
      "set_session_note",
      "privacy",
      "yield",
    ];
    for (const name of protectedTools) {
      expect(PROTECTED_SHAKE_TOOL_NAMES.has(name)).toBe(true);
    }

    const { manager } = createInMemorySessionManager([
      {
        id: "u1",
        type: "message",
        message: {
          role: "user",
          content: [
            { type: "text", text: "keep my requirement and screenshot" },
            { type: "image", mimeType: "image/png", data: "B".repeat(12000) },
          ],
        },
      },
      {
        id: "t-edit",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c-edit",
          toolName: "Edit",
          content: [{ type: "text", text: big }],
        },
      },
      {
        id: "t-write",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c-write",
          toolName: "write",
          content: [{ type: "text", text: big }],
        },
      },
      {
        id: "t-ask",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c-ask",
          toolName: "ask",
          content: [{ type: "text", text: big }],
        },
      },
      {
        id: "t-outcome",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c-outcome",
          toolName: "report_outcome",
          content: [{ type: "text", text: big }],
        },
      },
      {
        id: "t-read",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c-read",
          toolName: "read",
          content: [{ type: "text", text: big }],
        },
      },
      { id: "u2", type: "message", message: { role: "user", content: "recent 1" } },
      { id: "u3", type: "message", message: { role: "user", content: "recent 2" } },
    ]);

    const res = await shakePiSession(manager, undefined, {
      target: "all",
      minResultChars: 4000,
      keepRecentTurns: 2,
    });

    // Only the `read` result should be shaken.
    expect(res.shakenCount).toBe(1);
    const ctx = manager.buildSessionContext!();
    const u1 = ctx.messages[0] as { content: Array<{ type: string }> };
    expect(u1.content.some((b) => b.type === "image")).toBe(true);
    for (const idx of [1, 2, 3, 4]) {
      const m = ctx.messages[idx] as { content: Array<{ text: string }> };
      expect(m.content[0]!.text).toHaveLength(6000);
    }
    const readMsg = ctx.messages[5] as { content: Array<{ text: string }> };
    expect(readMsg.content[0]!.text).toContain("Shaken tool result: read");
  });

  it("invokes spillOriginal and embeds read-full-output reference, falling back gracefully on error", async () => {
    const bigText = `line1\n${"k".repeat(6000)}`;
    const { manager } = createInMemorySessionManager([
      { id: "u1", type: "message", message: { role: "user", content: "turn 1" } },
      {
        id: "t1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-ok",
          toolName: "bash",
          content: [
            { type: "text", text: bigText },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
        },
      },
      {
        id: "t2",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-fail",
          toolName: "grep",
          content: [{ type: "text", text: "m".repeat(5000) }],
        },
      },
      { id: "u2", type: "message", message: { role: "user", content: "recent 1" } },
      { id: "u3", type: "message", message: { role: "user", content: "recent 2" } },
    ]);

    const captured: Array<{ toolName: string; toolCallId?: string; text: string }> = [];
    const res = await shakePiSession(manager, undefined, {
      target: "all",
      minResultChars: 4000,
      keepRecentTurns: 2,
      spillOriginal: async (input) => {
        captured.push(input);
        if (input.toolCallId === "call-fail") {
          throw new Error("disk full");
        }
        return "proc://spill/spill_42";
      },
    });

    expect(res.shakenCount).toBe(2);
    expect(captured).toHaveLength(2);
    expect(captured[0]!.toolName).toBe("bash");
    expect(captured[0]!.text).toContain("line1");
    expect(captured[0]!.text).toContain("[image image/png");

    const ctx = manager.buildSessionContext!();
    const t1 = ctx.messages[1] as { content: Array<{ text: string }> };
    expect(t1.content[0]!.text).toContain("read full output: proc://spill/spill_42");
    const t2 = ctx.messages[2] as { content: Array<{ text: string }> };
    expect(t2.content[0]!.text).toContain("Shaken tool result: grep");
    expect(t2.content[0]!.text).not.toContain("read full output:");
  });

  it("keeps post-shake message prefix byte-stable across subsequent turns (no history_rewrite)", async () => {
    const { manager, entries } = createInMemorySessionManager([
      { id: "u1", type: "message", message: { role: "user", content: "initial request" } },
      {
        id: "t1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text: "r".repeat(7000) }],
        },
      },
      { id: "u2", type: "message", message: { role: "user", content: "follow-up 1" } },
      { id: "u3", type: "message", message: { role: "user", content: "follow-up 2" } },
    ]);

    await shakePiSession(manager, undefined, {
      target: "all",
      minResultChars: 4000,
      keepRecentTurns: 2,
      spillOriginal: () => "proc://spill/s1",
    });

    const salt = new Uint8Array(32).fill(7);
    const invalidations: Array<{ reason: string }> = [];
    const tracker = new PromptCacheInvalidationTracker({ salt });
    tracker.registerSession("sess-stable", {
      onInvalidation: (rec) => invalidations.push({ reason: rec.reason }),
    });

    // Turn N (first request right after shake): builds cache with shaken prefix.
    const ctxN = manager.buildSessionContext!();
    const summaryN = fingerprintOutboundContext(
      { systemPrompt: "sys", tools: [], messages: ctxN.messages as never },
      salt,
    );
    tracker.recordCompletedOutbound({
      sessionId: "sess-stable",
      provider: "anthropic",
      model: "claude-opus-5-6",
      retention: "short",
      privacyPolicyHash: "off",
      summary: summaryN,
      usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 5000 },
      timestamp: 1_000_000,
    });

    // Turn N+1: append a new user message; existing prefix before it must match byte-for-byte.
    entries.push({
      id: "u4",
      type: "message",
      message: { role: "user", content: "follow-up 3" },
    });
    const ctxN1 = manager.buildSessionContext!();
    const summaryN1 = fingerprintOutboundContext(
      { systemPrompt: "sys", tools: [], messages: ctxN1.messages as never },
      salt,
      summaryN.messageCount,
    );
    expect(summaryN1.prefixHashAtPrevCount).toBe(summaryN.messagesPrefixHash);

    tracker.recordCompletedOutbound({
      sessionId: "sess-stable",
      provider: "anthropic",
      model: "claude-opus-5-6",
      retention: "short",
      privacyPolicyHash: "off",
      summary: summaryN1,
      usage: { inputTokens: 50, cacheReadTokens: 5000, cacheWriteTokens: 200 },
      timestamp: 1_030_000,
    });

    expect(invalidations).toHaveLength(0);
  });
});

describe("Opus 5.6 thinking block prefix check fallback (ensureThinkingPrefixDropPayload)", () => {
  it("adds block_binding=drop_block and thinking-binding-controls beta for adaptive thinking, idempotently", () => {
    const input = {
      model: "claude-opus-5-6",
      thinking: { type: "adaptive", display: "summarized" },
      betas: ["interleaved-thinking-2025-05-14"],
      messages: [],
    };
    const out = ensureThinkingPrefixDropPayload(input) as {
      thinking: { type: string; display: string; block_binding?: { prefix_mismatch_behavior?: string } };
      betas: string[];
    };
    expect(out.thinking.block_binding?.prefix_mismatch_behavior).toBe("drop_block");
    expect(out.betas).toEqual([
      "interleaved-thinking-2025-05-14",
      THINKING_BINDING_CONTROLS_BETA,
    ]);

    // Idempotent on second call (returns same object without duplicating beta).
    const second = ensureThinkingPrefixDropPayload(out);
    expect(second).toBe(out);
  });

  it("leaves disabled, budget-enabled, missing thinking, and invalid payloads untouched", () => {
    const disabled = { thinking: { type: "disabled" }, betas: ["a"] };
    expect(ensureThinkingPrefixDropPayload(disabled)).toBe(disabled);

    const budget = { thinking: { type: "enabled", budget_tokens: 2048 } };
    expect(ensureThinkingPrefixDropPayload(budget)).toBe(budget);

    const noThinking = { model: "claude-opus-5-6", messages: [] };
    expect(ensureThinkingPrefixDropPayload(noThinking)).toBe(noThinking);

    expect(ensureThinkingPrefixDropPayload(null)).toBeNull();
    expect(ensureThinkingPrefixDropPayload("raw")).toBe("raw");
  });

  it("is exception-safe when inspecting hostile payloads", () => {
    const hostile = {
      get thinking() {
        throw new Error("boom");
      },
    };
    expect(ensureThinkingPrefixDropPayload(hostile)).toBe(hostile);
  });

  it("confirms Opus 5.6 via toPiModelEntry sets forceAdaptiveThinking=true (the pi-ai path without block_binding)", () => {
    const entry = toPiModelEntry(
      {
        id: "claude-opus-5-6",
        name: "Claude Opus 5.6",
        api: "anthropic-messages",
        supportsThinking: true,
      },
      "https://api.anthropic.com",
    ) as { compat?: { forceAdaptiveThinking?: boolean } };
    expect(entry.compat?.forceAdaptiveThinking).toBe(true);
  });
});
