import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import type { ToolProgress } from "@mira/tool-api";
import { describe, expect, it, vi } from "vitest";
import { MiraConfigStore } from "../src/mira-config.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import {
  AskManager,
  registerCoreAskTool,
  sanitizeAskHtml,
  SESSION_ASK_RESOLVED_TOPIC,
} from "../src/tools/ask-tool.ts";
import type { SessionOutcome } from "@mira/ui-api";
import { createCoreOutcomeToolProvider } from "../src/tools/report-outcome-tool.ts";
import { registerCoreTodoTool, TodoManager } from "../src/tools/todo-tool.ts";

function createInMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  return {
    kv: {
      async get<T>(key: string) {
        return kvMap.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix = "") {
        return [...kvMap.keys()].filter((k) => k.startsWith(prefix));
      },
    },
    events: {
      async append() {
        throw new Error("not used");
      },
      async read() {
        return [];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    async close() {},
  };
}

describe("WP-4 Core todo and ask tools", () => {
  it("persists todo items per session via store.kv, reports progress, and exposes session.todo RPC", async () => {
    const kernel = new Kernel();
    const store = createInMemoryStore();
    kernel.services.register("store", store, "test");
    const router = new CoreRpcRouter(kernel);
    const todos = registerCoreTodoTool(kernel);

    const progressEvents: ToolProgress[] = [];
    const initRes = await todos.execute(
      {
        action: "init",
        items: [
          { id: "a", text: "Read docs", phase: "Plan" },
          { id: "b", text: "Implement code", phase: "Build" },
        ],
      },
      {
        metadata: { sessionId: "sess-todo-1" },
        report: (p) => progressEvents.push(p),
      },
    );
    expect(initRes.isError).toBeFalsy();
    expect(progressEvents[0]?.kind).toBe("todo");

    // First item is auto-activated
    const afterInit = (await router.dispatch("session.todo", {
      sessionId: "sess-todo-1",
    })) as { items: Array<{ id: string; status: string }> };
    expect(afterInit.items.map((i) => `${i.id}:${i.status}`)).toEqual([
      "a:active",
      "b:pending",
    ]);

    // Marking "a" done advances "b" to active
    await todos.execute(
      { action: "done", id: "a" },
      { metadata: { sessionId: "sess-todo-1" } },
    );

    // Reloading from a fresh TodoManager backed by the same store proves persistence
    const freshManager = new TodoManager(kernel);
    const persisted = await freshManager.getTodos("sess-todo-1");
    expect(persisted.map((i) => `${i.id}:${i.status}`)).toEqual([
      "a:done",
      "b:active",
    ]);
  });

  it("applies concurrent todo calls in order instead of last-writer-wins", async () => {
    const kernel = new Kernel();
    kernel.services.register("store", createInMemoryStore(), "test");
    const todos = registerCoreTodoTool(kernel);
    const ctx = { metadata: { sessionId: "sess-todo-race" } };
    await todos.execute(
      {
        action: "init",
        items: [
          { id: "1", text: "one" },
          { id: "2", text: "two" },
          { id: "3", text: "three" },
        ],
      },
      ctx,
    );

    // Runtimes dispatch same-turn tool calls in parallel.
    await Promise.all([
      todos.execute({ action: "done", id: "1" }, ctx),
      todos.execute({ action: "start", id: "2" }, ctx),
    ]);

    const items = await new TodoManager(kernel).getTodos("sess-todo-race");
    expect(items.map((i) => `${i.id}:${i.status}`)).toEqual([
      "1:done",
      "2:active",
      "3:pending",
    ]);
  });

  it("sanitizes ask HTML strictly against allowlist (no scripts, styles, or event handlers)", () => {
    const dirty =
      '<div onclick="alert(1)" style="color:red"><h3>Choose</h3><script>evil()</script><style>body{display:none}</style><p>Safe <strong>text</strong></p><iframe src="https://x"></iframe></div>';
    const clean = sanitizeAskHtml(dirty);
    expect(clean).toContain("<div><h3>Choose</h3><p>Safe <strong>text</strong></p></div>");
    expect(clean).not.toContain("script");
    expect(clean).not.toContain("style");
    expect(clean).not.toContain("onclick");
    expect(clean).not.toContain("iframe");
  });

  it("keeps only http(s) hrefs on ask HTML links", () => {
    expect(
      sanitizeAskHtml('<a href="https://github.com/o/r/issues/1?a=1&b=2" onclick="x()">#1</a>'),
    ).toBe('<a href="https://github.com/o/r/issues/1?a=1&amp;b=2">#1</a>');
    expect(sanitizeAskHtml('<a href="javascript:alert(1)">x</a>')).toBe("<a>x</a>");
    expect(sanitizeAskHtml('<a href="https://x.y/" style="a" onmouseover="b">x</a>')).toBe(
      '<a href="https://x.y/">x</a>',
    );
  });

  it("blocks ask tool until answered via session.answer --json or cancelled", async () => {
    const kernel = new Kernel();
    const router = new CoreRpcRouter(kernel);
    const asks = registerCoreAskTool(kernel);

    // 1. Submit answer via RPC
    const askPromise = asks.execute(
      {
        title: "Deploy target",
        fields: [
          {
            name: "env",
            label: "Environment",
            type: "single",
            options: [
              { value: "staging", label: "Staging" },
              { value: "prod", label: "Production" },
            ],
          },
        ],
      },
      { metadata: { sessionId: "sess-ask-1" } },
    );

    const pending = asks.listPending("sess-ask-1");
    expect(pending).toHaveLength(1);
    const askId = pending[0]!.askId;

    await router.dispatch("session.answer", {
      sessionId: "sess-ask-1",
      askId,
      json: '{"env":"staging"}',
    });

    const toolResult = await askPromise;
    expect(toolResult.isError).toBeFalsy();
    const text = toolResult.content[0]?.type === "text" ? toolResult.content[0].text : "";
    expect(JSON.parse(text)).toEqual({ env: "staging" });

    // 2. Cancel returns { cancelled: true }
    const ask2Promise = asks.execute(
      { title: "Confirm", fields: [] },
      { metadata: { sessionId: "sess-ask-1" } },
    );
    const ask2Id = asks.listPending("sess-ask-1")[0]!.askId;
    await router.dispatch("session.answer", {
      sessionId: "sess-ask-1",
      askId: ask2Id,
      cancelled: true,
    });
    const res2 = await ask2Promise;
    expect(JSON.parse(res2.content[0]?.type === "text" ? res2.content[0].text : "{}")).toEqual({
      cancelled: true,
    });

    // Standalone manager sanity check
    expect(new AskManager().listPending()).toEqual([]);
  });

  it("validates timeoutSeconds bounds (10–3600 integer)", async () => {
    const kernel = new Kernel();
    const asks = registerCoreAskTool(kernel);

    for (const invalid of [9, 3601, 15.5, "60", null]) {
      const res = await asks.execute(
        { title: "Check", fields: [], timeoutSeconds: invalid },
        { metadata: { sessionId: "sess-timeout-val" } },
      );
      expect(res.isError).toBe(true);
      expect(asks.listPending("sess-timeout-val")).toHaveLength(0);
    }
  });

  it("resolves with timeoutAnswers and timedOut: true on timeout, and emits session.ask.resolved", async () => {
    vi.useFakeTimers();
    try {
      const kernel = new Kernel();
      const asks = registerCoreAskTool(kernel);
      const resolvedEvents: unknown[] = [];
      kernel.events.on(SESSION_ASK_RESOLVED_TOPIC, (ev) => {
        resolvedEvents.push(ev);
      });

      const askPromise = asks.execute(
        {
          title: "Start implementation?",
          timeoutSeconds: 60,
          timeoutAnswers: { proceed: "暂不开工" },
          fields: [
            {
              name: "proceed",
              label: "是否开工",
              type: "single",
              required: true,
              allowCustom: false,
              options: [
                { value: "start", label: "立即开工" },
                { value: "skip", label: "暂不开工" },
              ],
            },
          ],
        },
        { metadata: { sessionId: "sess-timeout-1" } },
      );

      const pending = asks.listPending("sess-timeout-1");
      expect(pending).toHaveLength(1);
      expect(pending[0]?.timeoutSeconds).toBe(60);
      expect(pending[0]?.expiresAt).toBeTypeOf("number");

      await vi.advanceTimersByTimeAsync(60_000);

      const result = await askPromise;
      expect(result.isError).toBeFalsy();
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      expect(JSON.parse(text)).toEqual({
        proceed: "skip",
        timedOut: true,
      });
      expect(asks.listPending("sess-timeout-1")).toHaveLength(0);
      expect(resolvedEvents).toHaveLength(1);
      expect(resolvedEvents[0]).toMatchObject({
        sessionId: "sess-timeout-1",
        askId: pending[0]!.askId,
        cancelled: false,
        timedOut: true,
        answers: { proceed: "skip" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats timeout with missing or invalid timeoutAnswers as cancelled with timedOut: true", async () => {
    vi.useFakeTimers();
    try {
      const kernel = new Kernel();
      const asks = registerCoreAskTool(kernel);
      const resolvedEvents: unknown[] = [];
      kernel.events.on(SESSION_ASK_RESOLVED_TOPIC, (ev) => {
        resolvedEvents.push(ev);
      });

      // 1. Missing timeoutAnswers
      const p1 = asks.execute(
        { title: "Confirm", fields: [], timeoutSeconds: 10 },
        { metadata: { sessionId: "sess-timeout-cancel" } },
      );
      expect(asks.listPending("sess-timeout-cancel")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      const r1 = await p1;
      expect(JSON.parse(r1.content[0]?.type === "text" ? r1.content[0].text : "{}")).toEqual({
        cancelled: true,
        timedOut: true,
      });
      expect(asks.listPending("sess-timeout-cancel")).toHaveLength(0);

      // 2. Invalid timeoutAnswers (disallowed option when allowCustom: false)
      const p2 = asks.execute(
        {
          title: "Pick one",
          timeoutSeconds: 10,
          timeoutAnswers: { choice: "invalid_option" },
          fields: [
            {
              name: "choice",
              label: "Choice",
              type: "single",
              required: true,
              allowCustom: false,
              options: [{ value: "a", label: "A" }],
            },
          ],
        },
        { metadata: { sessionId: "sess-timeout-cancel" } },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const r2 = await p2;
      expect(JSON.parse(r2.content[0]?.type === "text" ? r2.content[0].text : "{}")).toEqual({
        cancelled: true,
        timedOut: true,
      });
      expect(asks.listPending("sess-timeout-cancel")).toHaveLength(0);
      expect(resolvedEvents).toHaveLength(2);
      expect(resolvedEvents[0]).toMatchObject({ cancelled: true, timedOut: true });
      expect(resolvedEvents[1]).toMatchObject({ cancelled: true, timedOut: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears timer when answered early or aborted so timeout does not fire later", async () => {
    vi.useFakeTimers();
    try {
      const kernel = new Kernel();
      const router = new CoreRpcRouter(kernel);
      const asks = registerCoreAskTool(kernel);
      const resolvedEvents: unknown[] = [];
      kernel.events.on(SESSION_ASK_RESOLVED_TOPIC, (ev) => {
        resolvedEvents.push(ev);
      });

      // 1. Answered early
      const p1 = asks.execute(
        {
          title: "Deploy?",
          timeoutSeconds: 30,
          timeoutAnswers: { env: "staging" },
          fields: [
            {
              name: "env",
              label: "Env",
              type: "single",
              options: [
                { value: "staging", label: "Staging" },
                { value: "prod", label: "Prod" },
              ],
            },
          ],
        },
        { metadata: { sessionId: "sess-early" } },
      );
      const ask1Id = asks.listPending("sess-early")[0]!.askId;
      await router.dispatch("session.answer", {
        sessionId: "sess-early",
        askId: ask1Id,
        answers: { env: "prod" },
      });
      const r1 = await p1;
      expect(JSON.parse(r1.content[0]?.type === "text" ? r1.content[0].text : "{}")).toEqual({
        env: "prod",
      });

      // Advancing past timeout should not emit extra resolved events
      await vi.advanceTimersByTimeAsync(60_000);
      expect(resolvedEvents).toHaveLength(1);
      expect(asks.listPending("sess-early")).toHaveLength(0);

      // 2. Aborted before timeout
      const ac = new AbortController();
      const p2 = asks.execute(
        {
          title: "Abortable?",
          timeoutSeconds: 30,
          timeoutAnswers: { ok: "yes" },
          fields: [{ name: "ok", label: "OK", type: "text" }],
        },
        { metadata: { sessionId: "sess-early" }, signal: ac.signal },
      );
      expect(asks.listPending("sess-early")).toHaveLength(1);
      ac.abort();
      const r2 = await p2;
      expect(JSON.parse(r2.content[0]?.type === "text" ? r2.content[0].text : "{}")).toEqual({
        cancelled: true,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(resolvedEvents).toHaveLength(2);
      expect(asks.listPending("sess-early")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves unattended ask interception even when timeoutSeconds is provided", async () => {
    const kernel = new Kernel();
    let interceptedCount = 0;
    kernel.services.register(
      "unattended",
      {
        shouldInterceptAsk: (sessionId: string) => {
          interceptedCount += 1;
          return sessionId === "sess-unattended";
        },
      },
      "core",
    );
    const asks = registerCoreAskTool(kernel);
    const res = await asks.execute(
      {
        title: "Need decision",
        timeoutSeconds: 60,
        timeoutAnswers: { choice: "a" },
        fields: [
          {
            name: "choice",
            label: "Choice",
            type: "single",
            options: [{ value: "a", label: "A" }],
          },
        ],
      },
      { metadata: { sessionId: "sess-unattended" } },
    );
    expect(interceptedCount).toBe(1);
    const parsed = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}");
    expect(parsed.intercepted).toBe(true);
    expect(parsed.unattended).toBe(true);
    expect(asks.listPending("sess-unattended")).toHaveLength(0);
  });

  it("blocks report_outcome done/can_close when unfinished todos exist, allows background/needs_user/blocked and completed lists", async () => {
    const kernel = new Kernel();
    kernel.services.register("store", createInMemoryStore(), "test");
    let language = "zh-CN";
    kernel.services.register(
      "mira.config.store",
      { read: () => ({ language }) },
      "test",
    );
    let savedOutcome: SessionOutcome | null = null;
    const getSavedOutcome = (): SessionOutcome | null => savedOutcome;
    const setSessionOutcome = vi.fn((_id: string, outcome: SessionOutcome | null) => {
      savedOutcome = outcome;
    });
    kernel.services.register(
      "sessions",
      {
        getSession: (id: string) => (id === "sess-outcome" ? { id } : undefined),
        getSessionOutcome: () => savedOutcome,
        setSessionOutcome,
        continueSession: vi.fn(async () => undefined),
      },
      "test",
    );
    const todos = registerCoreTodoTool(kernel);
    const outcomeProvider = createCoreOutcomeToolProvider(kernel);
    const callOutcome = (state: string, summary = "Finished") =>
      outcomeProvider.callTool(
        { id: "call-1", name: "report_outcome", arguments: { state, summary } },
        { metadata: { sessionId: "sess-outcome" } },
      );

    // Empty todo list does not block done
    const emptyRes = await callOutcome("done", "All clear");
    expect(emptyRes.isError).toBeFalsy();
    expect(setSessionOutcome).toHaveBeenCalledTimes(1);
    savedOutcome = null;
    setSessionOutcome.mockClear();

    // Populate todos: t1 active, t2 pending
    await todos.execute(
      {
        action: "init",
        items: [
          { id: "t1", text: "Fix race condition" },
          { id: "t2", text: "Add regression tests" },
        ],
      },
      { metadata: { sessionId: "sess-outcome" } },
    );

    // done is rejected in zh-CN and outcome is not persisted
    const doneBlockedZh = await callOutcome("done");
    expect(doneBlockedZh.isError).toBe(true);
    const zhText =
      doneBlockedZh.content[0]?.type === "text" ? doneBlockedZh.content[0].text : "";
    expect(zhText).toContain("t1");
    expect(zhText).toContain("Fix race condition");
    expect(zhText).toContain("t2");
    expect(zhText).toContain("Add regression tests");
    expect(zhText).toContain("done");
    expect(zhText).toContain("drop");
    expect(setSessionOutcome).not.toHaveBeenCalled();
    expect(savedOutcome).toBeNull();

    // can_close is also rejected, and respects English UI language
    language = "en";
    const canCloseBlockedEn = await callOutcome("can_close");
    expect(canCloseBlockedEn.isError).toBe(true);
    const enText =
      canCloseBlockedEn.content[0]?.type === "text" ? canCloseBlockedEn.content[0].text : "";
    expect(enText).toContain('Cannot report "can_close"');
    expect(enText).toContain("t1");
    expect(enText).toContain("t2");
    expect(enText).toContain("drop");
    expect(setSessionOutcome).not.toHaveBeenCalled();

    // background / needs_user / blocked are allowed even with unfinished todos
    for (const nonTerminal of ["background", "needs_user", "blocked"] as const) {
      const res = await callOutcome(nonTerminal, `State ${nonTerminal}`);
      expect(res.isError).toBeFalsy();
    }
    expect(setSessionOutcome).toHaveBeenCalledTimes(3);
    setSessionOutcome.mockClear();
    savedOutcome = null;

    // Same-turn todo(done t1) + todo(drop t2) + report_outcome(done): the gate waits for queued writes
    const [, , doneOk] = await Promise.all([
      todos.execute({ action: "done", id: "t1" }, { metadata: { sessionId: "sess-outcome" } }),
      todos.execute({ action: "drop", id: "t2" }, { metadata: { sessionId: "sess-outcome" } }),
      callOutcome("done", "Completed"),
    ]);
    expect(doneOk.isError).toBeFalsy();
    expect(setSessionOutcome).toHaveBeenCalledTimes(1);
    expect(getSavedOutcome()?.state).toBe("done");

    const canCloseOk = await callOutcome("can_close", "Ready to close");
    expect(canCloseOk.isError).toBeFalsy();
    expect(setSessionOutcome).toHaveBeenCalledTimes(2);
    expect(getSavedOutcome()?.state).toBe("can_close");
  });

  it("supersedes pending blocking asks and openDecisions for a session without affecting other sessions", async () => {
    vi.useFakeTimers();
    try {
      const kernel = new Kernel();
      const asks = registerCoreAskTool(kernel);
      const resolvedEvents: unknown[] = [];
      kernel.events.on(SESSION_ASK_RESOLVED_TOPIC, (ev) => {
        resolvedEvents.push(ev);
      });

      // Blocking ask on target session (with timeout to verify timer cleanup)
      const askPromise = asks.execute(
        {
          title: "Pick approach",
          timeoutSeconds: 60,
          fields: [{ name: "choice", label: "Choice", type: "text" }],
        },
        { metadata: { sessionId: "sess-sup-1" } },
      );
      const blockingAskId = asks.listPending("sess-sup-1")[0]!.askId;

      // Non-blocking openDecision on target session
      const decisionResults: Array<{ readonly cancelled: boolean; readonly answers?: unknown }> = [];
      const decisionView = asks.openDecision(
        {
          sessionId: "sess-sup-1",
          title: "Next step",
          fields: [{ name: "action", label: "Action", type: "single", options: [{ value: "a", label: "A" }] }],
        },
        (res) => {
          decisionResults.push(res);
        },
      );

      // Pending ask on another session must remain untouched
      const otherPromise = asks.execute(
        { title: "Other session question", fields: [] },
        { metadata: { sessionId: "sess-sup-2" } },
      );
      const otherAskId = asks.listPending("sess-sup-2")[0]!.askId;

      const count = asks.supersedeForUserMessage("sess-sup-1");
      expect(count).toBe(2);
      expect(asks.listPending("sess-sup-1")).toHaveLength(0);
      expect(asks.listPending("sess-sup-2")).toHaveLength(1);

      const toolResult = await askPromise;
      expect(toolResult.isError).toBeFalsy();
      const parsed = JSON.parse(
        toolResult.content[0]?.type === "text" ? toolResult.content[0].text : "{}",
      );
      expect(parsed).toMatchObject({
        cancelled: true,
        unanswered: true,
        reason: "user_sent_new_message",
      });
      expect(typeof parsed.note).toBe("string");
      expect(parsed.note.length).toBeGreaterThan(0);

      expect(decisionResults).toEqual([{ cancelled: true }]);
      expect(resolvedEvents).toHaveLength(2);
      expect(resolvedEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: "sess-sup-1",
            askId: blockingAskId,
            cancelled: true,
            superseded: true,
          }),
          expect.objectContaining({
            sessionId: "sess-sup-1",
            askId: decisionView.askId,
            cancelled: true,
            superseded: true,
          }),
        ]),
      );

      // Timer was cleared — advancing past timeout must not emit extra resolved events
      await vi.advanceTimersByTimeAsync(120_000);
      expect(resolvedEvents).toHaveLength(2);

      // Clean up other session's pending ask
      expect(asks.answer("sess-sup-2", otherAskId, { answers: { ok: true } })).toBe(true);
      await otherPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("supersedes pending asks via session.prompt (mode=queue) and session.steer, while leaving native slash actions untouched", async () => {
    const kernel = new Kernel();
    const router = new CoreRpcRouter(kernel);
    const asks = registerCoreAskTool(kernel);
    const queuedPrompts: Array<{ sessionId: string; text: string }> = [];
    const steeredPrompts: Array<{ sessionId: string; text?: string }> = [];
    const compactCalls: string[] = [];

    vi.spyOn(router.sessions, "getSession").mockImplementation((id) =>
      id === "sess-rpc-1"
        ? ({ id, cwd: "/tmp/repo", status: "running" } as ReturnType<
            typeof router.sessions.getSession
          >)
        : undefined,
    );
    vi.spyOn(router.sessions, "ensureSessionModel").mockResolvedValue(undefined);
    vi.spyOn(router.sessions, "enqueuePrompt").mockImplementation((sessionId, input) => {
      queuedPrompts.push({ sessionId, text: input.text });
      return {
        queued: true as const,
        item: { id: "q-1", text: input.text, createdAt: Date.now() },
        position: 1,
      };
    });
    vi.spyOn(router.sessions, "steerSession").mockImplementation(async (sessionId, opts) => {
      steeredPrompts.push({ sessionId, text: opts.input?.text });
      return { turn: Promise.resolve() };
    });
    vi.spyOn(router.sessions, "compactSession").mockImplementation(async (sessionId) => {
      compactCalls.push(sessionId);
      return {
        ok: true,
        summary: "compacted",
        compacted: true,
      } as unknown as Awaited<ReturnType<typeof router.sessions.compactSession>>;
    });

    // 1. Native slash action (/compact) must NOT supersede pending ask
    const ask1Promise = asks.execute(
      { title: "Confirm?", fields: [] },
      { metadata: { sessionId: "sess-rpc-1" } },
    );
    await router.dispatch("session.prompt", {
      sessionId: "sess-rpc-1",
      text: "/compact",
    });
    expect(compactCalls).toEqual(["sess-rpc-1"]);
    expect(asks.listPending("sess-rpc-1")).toHaveLength(1);

    // 2. session.prompt with mode=queue supersedes pending ask and enqueues the user message
    const promptRes = (await router.dispatch("session.prompt", {
      sessionId: "sess-rpc-1",
      text: "Skip that, just run tests",
      mode: "queue",
    })) as { accepted: boolean; queued: boolean; queueId: string };
    expect(promptRes).toMatchObject({ accepted: true, queued: true, queueId: "q-1" });
    expect(queuedPrompts).toEqual([
      { sessionId: "sess-rpc-1", text: "Skip that, just run tests" },
    ]);
    expect(asks.listPending("sess-rpc-1")).toHaveLength(0);

    const ask1Result = await ask1Promise;
    const ask1Parsed = JSON.parse(
      ask1Result.content[0]?.type === "text" ? ask1Result.content[0].text : "{}",
    );
    expect(ask1Parsed).toMatchObject({
      cancelled: true,
      unanswered: true,
      reason: "user_sent_new_message",
    });
    // Must not duplicate user message text into tool output
    expect(JSON.stringify(ask1Parsed)).not.toContain("Skip that, just run tests");

    // 3. session.steer also supersedes pending ask before steering
    const ask2Promise = asks.execute(
      { title: "Another question", fields: [] },
      { metadata: { sessionId: "sess-rpc-1" } },
    );
    expect(asks.listPending("sess-rpc-1")).toHaveLength(1);
    const steerRes = (await router.dispatch("session.steer", {
      sessionId: "sess-rpc-1",
      text: "Change direction now",
    })) as { accepted: boolean; steered: boolean };
    expect(steerRes).toMatchObject({ accepted: true, steered: true });
    expect(steeredPrompts).toEqual([
      { sessionId: "sess-rpc-1", text: "Change direction now" },
    ]);
    expect(asks.listPending("sess-rpc-1")).toHaveLength(0);
    const ask2Result = await ask2Promise;
    expect(
      JSON.parse(ask2Result.content[0]?.type === "text" ? ask2Result.content[0].text : "{}"),
    ).toMatchObject({
      cancelled: true,
      unanswered: true,
      reason: "user_sent_new_message",
    });
  });

  it("cancelForSession cancels asks with plain cancelled=true and respects includeSubagentAsks", async () => {
    const kernel = new Kernel();
    const asks = registerCoreAskTool(kernel);
    const resolvedEvents: Array<Record<string, unknown>> = [];
    kernel.events.on(SESSION_ASK_RESOLVED_TOPIC, (ev) => {
      resolvedEvents.push(ev as Record<string, unknown>);
    });

    const mainBlocking = asks.execute(
      { title: "Main ask", fields: [] },
      { metadata: { sessionId: "sess-cancel-1" } },
    );
    const mainDecision = asks.openDecision(
      { sessionId: "sess-cancel-1", title: "Decision", fields: [] },
      () => {},
    );
    const subagentDecision = asks.openDecision(
      {
        sessionId: "sess-cancel-1",
        title: "Subagent ask",
        fields: [],
        sourceAgentId: "agent_sub_1",
      },
      () => {},
    );
    const otherSession = asks.openDecision(
      { sessionId: "sess-cancel-2", title: "Other", fields: [] },
      () => {},
    );

    // Non-cascade cancel leaves subagent ask and other session untouched
    expect(asks.cancelForSession("sess-cancel-1", { includeSubagentAsks: false })).toBe(2);
    const mainResult = await mainBlocking;
    const parsed = JSON.parse(
      mainResult.content[0]?.type === "text" ? mainResult.content[0].text : "{}",
    );
    expect(parsed).toEqual({ cancelled: true });
    expect(asks.listPending("sess-cancel-1").map((a) => a.askId)).toEqual([
      subagentDecision.askId,
    ]);
    expect(asks.listPending("sess-cancel-2").map((a) => a.askId)).toEqual([
      otherSession.askId,
    ]);
    expect(resolvedEvents.map((e) => e.askId)).toContain(mainDecision.askId);
    expect(resolvedEvents.every((e) => e.superseded !== true)).toBe(true);

    // Default (includeSubagentAsks: true) cancels remaining subagent ask too
    expect(asks.cancelForSession("sess-cancel-1")).toBe(1);
    expect(asks.listPending("sess-cancel-1")).toEqual([]);
    expect(asks.listPending("sess-cancel-2")).toHaveLength(1);
  });

  it("cancels stale pending asks on continueSession, outcome replacement, abort, rollback, archive, and non-shutdown dispose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-asks-"));
    const kvMap = new Map<string, unknown>();
    let seq = 0;
    const runtime: AgentRuntime = {
      id: "fake",
      supportedApis: () => [],
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: true,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async createSession(): Promise<RuntimeSession> {
        const sid = `rt_${++seq}`;
        return {
          ref: { runtimeId: "fake", sessionId: sid },
          async *prompt() {
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
          async rewindToTurn() {
            return {};
          },
        };
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listModels() {
        return [{ provider: "fake", id: "fake-1", name: "Fake 1" }];
      },
    };
    const store: Store = {
      kv: {
        async get<T>(key: string) {
          return kvMap.get(key) as T | undefined;
        },
        async set(key: string, value: unknown) {
          kvMap.set(key, structuredClone(value));
        },
        async delete(key: string) {
          return kvMap.delete(key);
        },
        async list(prefix = "") {
          return [...kvMap.keys()].filter((k) => k.startsWith(prefix));
        },
      },
      events: {
        async append(input) {
          return {
            seq: ++seq,
            id: input.id ?? `e_${seq}`,
            type: input.type,
            timestamp: Date.now(),
            streamId: input.streamId,
            payload: input.payload,
          };
        },
        async read() {
          return [];
        },
        async deleteFromSeq() {
          return 0;
        },
      },
      async close() {},
    };

    try {
      const kernel = new Kernel();
      kernel.services.register("store", store, "core");
      kernel.services.register(
        "config.mira",
        new MiraConfigStore(path.join(dir, "config.yml")),
        "core",
      );
      kernel.services.register("runtime", runtime, "core");
      const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
        headless: true,
      });
      const asks = kernel.services.get<AskManager>("asks");
      const outcomeProvider = createCoreOutcomeToolProvider(kernel);

      const s1 = await router.sessions.createSession({
        cwd: dir,
        model: { provider: "fake", id: "fake-1" },
      });
      const report = (sessionId: string, args: Record<string, unknown>) =>
        outcomeProvider.callTool(
          { id: `call_${++seq}`, name: "report_outcome", arguments: args },
          { metadata: { sessionId } },
        );

      // 1. report_outcome(needs_user, options) -> continueSession supersedes stale openDecision ask
      await report(s1.id, {
        state: "needs_user",
        summary: "请确认推送",
        options: [{ label: "已执行推送" }, { label: "改走 PR" }],
      });
      expect(asks.listPending(s1.id)).toHaveLength(1);
      const cont = await router.sessions.continueSession(s1.id, { force: true, wait: true });
      await cont.turn;
      expect(asks.listPending(s1.id)).toEqual([]);

      // 2. Replacing report_outcome cancels the previous openDecision ask (both needs_user->needs_user and needs_user->background)
      await report(s1.id, {
        state: "needs_user",
        summary: "选择方案 1",
        options: [{ label: "A" }, { label: "B" }],
      });
      const firstAskId = asks.listPending(s1.id)[0]!.askId;
      await report(s1.id, {
        state: "needs_user",
        summary: "选择方案 2",
        options: [{ label: "C" }, { label: "D" }],
      });
      const pendingAfterSecond = asks.listPending(s1.id);
      expect(pendingAfterSecond).toHaveLength(1);
      expect(pendingAfterSecond[0]!.askId).not.toBe(firstAskId);
      expect(pendingAfterSecond[0]!.title).toBe("选择方案 2");

      await report(s1.id, {
        state: "background",
        summary: "已确认推送，等待门禁",
      });
      expect(asks.listPending(s1.id)).toEqual([]);
      expect(router.sessions.getSessionOutcome(s1.id)?.state).toBe("background");

      // 3. abort cancels main ask while preserving subagent ask unless cascade=true
      await report(s1.id, {
        state: "needs_user",
        summary: "待中止提问",
        options: [{ label: "继续" }, { label: "放弃" }],
      });
      const subAsk = asks.openDecision(
        {
          sessionId: s1.id,
          title: "子代理提问",
          fields: [],
          sourceAgentId: "agent_sub_879",
        },
        () => {},
      );
      expect(asks.listPending(s1.id)).toHaveLength(2);
      await router.sessions.abort(s1.id);
      expect(asks.listPending(s1.id).map((a) => a.askId)).toEqual([subAsk.askId]);
      await router.sessions.abort(s1.id, { cascade: true });
      expect(asks.listPending(s1.id)).toEqual([]);

      // 4. rollbackSession cancels pending ask and clears stale outcome
      await report(s1.id, {
        state: "needs_user",
        summary: "待回滚提问",
        options: [{ label: "X" }, { label: "Y" }],
      });
      expect(asks.listPending(s1.id)).toHaveLength(1);
      await router.sessions.rollbackSession(s1.id, { turnIndex: 0 });
      expect(asks.listPending(s1.id)).toEqual([]);
      expect(router.sessions.getSessionOutcome(s1.id)).toBeNull();

      // 5. archiveSession cancels pending asks
      const s2 = await router.sessions.createSession({ cwd: dir });
      await report(s2.id, {
        state: "needs_user",
        summary: "待归档提问",
        options: [{ label: "A" }, { label: "B" }],
      });
      expect(asks.listPending(s2.id)).toHaveLength(1);
      await router.sessions.archiveSession(s2.id, { force: true });
      expect(asks.listPending(s2.id)).toEqual([]);

      // 6. disposeSession cancels asks on real disposal, but keeps persisted outcome.askId on shutdown (keepPersisted=true)
      const s3 = await router.sessions.createSession({ cwd: dir });
      await report(s3.id, {
        state: "needs_user",
        summary: "待销毁提问",
        options: [{ label: "A" }, { label: "B" }],
      });
      expect(asks.listPending(s3.id)).toHaveLength(1);
      await router.sessions.disposeSession(s3.id);
      expect(asks.listPending(s3.id)).toEqual([]);

      const s4 = await router.sessions.createSession({ cwd: dir });
      router.sessions.setSessionNote(s4.id, "Keep persisted on shutdown");
      await report(s4.id, {
        state: "needs_user",
        summary: "重启保留提问",
        options: [{ label: "A" }, { label: "B" }],
      });
      const s4AskId = asks.listPending(s4.id)[0]!.askId;
      await new Promise((r) => setTimeout(r, 20));
      await router.sessions.disposeSession(s4.id, { keepPersisted: true });
      const persistedS4 = kvMap.get(`session:${s4.id}`) as {
        outcome?: { askId?: string };
      };
      expect(persistedS4?.outcome?.askId).toBe(s4AskId);

      router.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
