import { describe, expect, it, vi } from "vitest";
import { Kernel } from "@mira/kernel";
import type { SessionOutcome } from "@mira/ui-api";
import { AttentionService } from "../src/attention/attention-service.js";
import type { SessionService, SessionSummary } from "../src/session-service.js";
import { AskManager } from "../src/tools/ask-tool.js";
import {
  createCoreOutcomeToolProvider,
  OUTCOME_DECISION_FIELD,
} from "../src/tools/report-outcome-tool.js";
import type { UnattendedService } from "../src/unattended-service.js";

function setup() {
  const kernel = new Kernel();
  kernel.services.register("store", {
    kv: { get: async () => undefined, set: async () => undefined },
  });
  let session: SessionSummary = {
    id: "s-203",
    runtimeId: "pi",
    cwd: "/tmp/mira-test-203",
    status: "idle",
    createdAt: 1000,
    permissionMode: "auto",
    permissionSource: "settings",
  };
  const continueSession = vi.fn(async () => undefined);
  const sessions = {
    getSession: (id: string) => (id === session.id ? session : undefined),
    getSessionOutcome: (id: string) => (id === session.id ? (session.outcome ?? null) : null),
    setSessionOutcome: (id: string, outcome: SessionOutcome | null) => {
      if (id !== session.id) return;
      const { outcome: _drop, ...rest } = session;
      session = outcome ? { ...rest, outcome } : rest;
      kernel.events.emit("session.outcome.changed", { sessionId: id });
    },
    continueSession,
    listSessions: () => [session],
    listPendingApprovals: () => [],
  };
  kernel.services.register("sessions", sessions);
  const asks = new AskManager(kernel);
  kernel.services.register("asks", asks);
  const attention = new AttentionService({
    kernel,
    sessions: sessions as unknown as SessionService,
    agents: { listAgents: () => [] } as never,
    unattended: { listBlockers: async () => [] } as unknown as UnattendedService,
    automations: { list: () => [] } as never,
  });
  const report = (args: Record<string, unknown>) =>
    createCoreOutcomeToolProvider(kernel).callTool(
      { id: "call-203", name: "report_outcome", arguments: args },
      { metadata: { sessionId: session.id } } as never,
    );
  return { asks, attention, continueSession, report, sessionId: session.id };
}

describe("blocked/needs_user outcome options become one choice card", () => {
  it("outcome with options surfaces only as an ask card; answering resumes with the choice", async () => {
    const { asks, attention, continueSession, report, sessionId } = setup();
    await report({
      state: "blocked",
      summary: "需要选择发布方式",
      options: [{ label: "A" }, { label: "B" }],
      recommend: "B",
    });

    const items = (await attention.list()).filter((i) => i.sessionId === sessionId);
    expect(items.map((i) => i.kind)).toEqual(["ask"]);
    const card = items[0]!;
    const optionActions = card.actions.filter((a) => a.command === "session.answer" && a.params.answers);
    expect(optionActions.map((a) => a.label)).toEqual(["A", "B"]);
    expect(optionActions.find((a) => a.primary)?.label).toBe("B");

    const askId = String(card.actions[0]!.params.askId);
    expect(asks.answer(sessionId, askId, { answers: { [OUTCOME_DECISION_FIELD]: "B" } })).toBe(true);

    expect(await attention.list()).toEqual([]);
    expect(continueSession).toHaveBeenCalledTimes(1);
    expect(continueSession).toHaveBeenCalledWith(sessionId, { prompt: "B", force: true });
  });

  it.each([
    ["picked option", "replace", "你来替换"],
    ["free-text reply", "你来替换吧。", "你来替换吧。"],
  ])("resumes with the user's own words: %s", async (_name, choice, prompt) => {
    const { asks, continueSession, report, sessionId } = setup();
    await report({
      state: "needs_user",
      summary: "谁来替换",
      options: [{ label: "你来替换", value: "replace" }, { label: "我自己来" }],
    });
    const askId = asks.listPending(sessionId)[0]!.askId;
    asks.answer(sessionId, askId, { answers: { [OUTCOME_DECISION_FIELD]: choice } });

    expect(continueSession).toHaveBeenCalledWith(sessionId, { prompt, force: true });
  });

  it("cancelling the choice keeps the session in the queue as a plain outcome item", async () => {
    const { asks, attention, report, sessionId } = setup();
    await report({
      state: "needs_user",
      summary: "等你决定",
      options: [{ label: "A" }, { label: "B" }],
    });
    const askId = asks.listPending(sessionId)[0]!.askId;
    asks.answer(sessionId, askId, { cancelled: true });

    const items = (await attention.list()).filter((i) => i.sessionId === sessionId);
    expect(items.map((i) => i.kind)).toEqual(["outcome"]);
  });

  it("blocked outcome without options becomes an outcome item with continue/archive", async () => {
    const { asks, attention, report, sessionId } = setup();
    await report({ state: "blocked", summary: "缺少访问凭证" });
    expect(asks.listPending(sessionId)).toEqual([]);

    const items = (await attention.list()).filter((i) => i.sessionId === sessionId);
    expect(items.map((i) => i.kind)).toEqual(["outcome"]);
    expect(items[0]!.actions.map((a) => a.command)).toEqual(["session.continue", "session.archive"]);
    expect(items[0]!.actions[0]!.params).toEqual({ sessionId, force: true });
  });

  it("rejects can_close with userTodo and done/can_close with options, while allowing done with handoff userTodo", async () => {
    const { report } = setup();

    const canCloseWithTodo = await report({
      state: "can_close",
      summary: "复核完成",
      userTodo: ["选定方案 A 或 B"],
    });
    expect(canCloseWithTodo.isError).toBe(true);

    const doneWithOptions = await report({
      state: "done",
      summary: "复核完成，请选方案",
      options: [{ label: "方案 A" }, { label: "方案 B" }],
    });
    expect(doneWithOptions.isError).toBe(true);

    const canCloseWithOptions = await report({
      state: "can_close",
      summary: "请选方案",
      options: [{ label: "方案 A" }, { label: "方案 B" }],
    });
    expect(canCloseWithOptions.isError).toBe(true);

    const doneWithHandoffTodo = await report({
      state: "done",
      summary: "已提 PR，待用户批准合并",
      userTodo: ["点击批准合并卡片"],
    });
    expect(doneWithHandoffTodo.isError).toBeUndefined();
  });
});
