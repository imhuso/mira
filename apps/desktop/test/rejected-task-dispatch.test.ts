import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildAgentBatchEntries } from "../src/components/stream/AgentBatchCard.tsx";
import { ToolDetailView } from "../src/components/stream/ToolDetailView.tsx";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import { reconstructFromHistoryEvents } from "../src/store/session/stream-reducers.ts";
import type { ToolCallItem } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";

Object.assign(useSettingsStore.getInitialState(), { compactStream: false });

const REASON = "尚未派发任何任务：名称校验不通过";
const piOutput = (text: string) => ({ content: [{ type: "text", text }] });

const rejected: ToolCallItem = {
  id: "call_13608809434653337516",
  name: "task",
  input: { name: "triage-3374-research", task: "调研" },
  status: "error",
  error: REASON,
  output: REASON,
};

const created: ToolCallItem = {
  id: "call_5076437940229434533",
  name: "task",
  input: { name: "调研-白底图莫名显现", task: "调研" },
  status: "done",
  output: piOutput(
    JSON.stringify({
      agents: [{ id: "agent_807e8d41", name: "调研-白底图莫名显现", status: "running" }],
    }),
  ),
};

const twoTasks = {
  tasks: [
    { name: "甲", task: "任务甲" },
    { name: "乙", task: "任务乙" },
  ],
};

function renderGroup(tools: readonly ToolCallItem[]): string {
  return renderToStaticMarkup(createElement(ToolGroup, { tools }));
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe("rejected task dispatch", () => {
  it("creates no teammate for the rejected call and one for the accepted call", () => {
    expect(buildAgentBatchEntries(rejected)).toEqual([]);
    expect(buildAgentBatchEntries(created).map((e) => e.agentId)).toEqual(["agent_807e8d41"]);

    const html = renderGroup([rejected, created]);
    expect(count(html, 'data-testid="agent-batch-card"')).toBe(1);
    expect(html).not.toContain('data-testid="subagent-card"');
    expect(html).toContain(REASON);
  });

  it("treats string and content outputs alike and keeps the reason visible", () => {
    for (const output of [REASON, piOutput(REASON)]) {
      for (const error of [REASON, "tool failed", undefined]) {
        const tool: ToolCallItem = {
          id: "call_guard",
          name: "task",
          input: twoTasks,
          status: "error",
          output,
          ...(error ? { error } : {}),
        };
        expect(buildAgentBatchEntries(tool)).toEqual([]);
        const group = renderGroup([tool]);
        expect(group).not.toContain('data-testid="agent-batch-card"');
        expect(group).not.toContain('data-testid="subagent-card"');
        expect(group).not.toContain("ui-fade-in mt-1.5");
        expect(renderToStaticMarkup(createElement(ToolDetailView, { tool }))).toContain(REASON);
      }
    }
  });

  it("creates nothing for interrupted calls or JSON without agents", () => {
    const base = { id: "c", name: "task", input: twoTasks };
    expect(buildAgentBatchEntries({ ...base, status: "interrupted" })).toEqual([]);
    for (const output of [{ error: REASON }, { agents: [] }]) {
      expect(buildAgentBatchEntries({ ...base, status: "error", output })).toEqual([]);
      expect(
        buildAgentBatchEntries({ ...base, status: "done", output: JSON.stringify(output) }),
      ).toEqual([]);
    }
  });

  it("keeps running placeholders and really created teammates", () => {
    const base = { id: "c", name: "task", input: twoTasks };
    expect(buildAgentBatchEntries({ ...base, status: "running" }).map((e) => e.name)).toEqual([
      "甲",
      "乙",
    ]);
    for (const status of ["error", "interrupted"]) {
      const entries = buildAgentBatchEntries({
        ...base,
        status,
        progress: { kind: "subagent", agentId: "agent_1" },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ agentId: "agent_1", status: "failed" });
    }
    for (const status of ["running", "failed", "aborted"]) {
      const output = { agents: [{ id: "agent_2", name: "乙", status }] };
      const entries = buildAgentBatchEntries({ ...base, status: "done", output });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ agentId: "agent_2", status, assignment: "任务乙" });
    }
  });

  it("replays history into the same result as the live tool rows", () => {
    const rows = [rejected, created].flatMap((tool, i) => [
      { type: "tool.start", id: tool.id, name: tool.name, input: tool.input },
      { type: "tool.end", id: tool.id, output: tool.output, error: tool.error },
    ].map((event, j) => ({ event, seq: i * 2 + j + 2 })));
    const sessionId = "sess-1065";
    const { messages } = reconstructFromHistoryEvents(
      sessionId,
      [{ event: { type: "turn.start" }, seq: 1 }, ...rows].map(({ event, seq }) => ({
        seq,
        type: "session.event",
        timestamp: seq,
        payload: { sessionId, event },
      })) as never,
    );
    const tools = messages.flatMap((message) => ("toolCalls" in message ? message.toolCalls : []));
    expect(tools.map((t) => buildAgentBatchEntries(t).length)).toEqual([0, 1]);
  });
});
