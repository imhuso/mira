import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  groupSessionsWithSubagents,
  SubagentCard,
} from "../src/components/stream/SubagentCard.tsx";

describe("WP-5 SubagentCard & sidebar parent-child grouping", () => {
  it("renders SubagentCard with role, status, summary, and Open button", () => {
    const html = renderToStaticMarkup(
      createElement(SubagentCard, {
        agent: {
          agentId: "agent_1234",
          childSessionId: "sess-child-1",
          role: "reviewer",
          status: "done",
          summary: "Reviewed 4 files, no blocking issues found.",
        },
        onOpenSession: () => {},
      }),
    );
    expect(html).toContain("agent_1234");
    expect(html).toContain("Code Reviewer");
    expect(html).toContain("done");
    expect(html).toContain("Reviewed 4 files");
    expect(html).toContain("Open");
  });

  it("groups child sessions under their parent session for sidebar rendering", () => {
    const grouped = groupSessionsWithSubagents([
      { id: "p1" },
      { id: "c1", parentSessionId: "p1" },
      { id: "c2", parentSessionId: "p1" },
      { id: "p2" },
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.session.id).toBe("p1");
    expect(grouped[0]?.children.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(grouped[1]?.session.id).toBe("p2");
    expect(grouped[1]?.children).toEqual([]);
  });

  it("never leaks orphan subagents as top-level sessions and resolves nested subagents to root", () => {
    const grouped = groupSessionsWithSubagents([
      { id: "c-before-parent", parentSessionId: "p1" },
      { id: "c-nested", parentSessionId: "c-before-parent" },
      { id: "c-orphan", parentSessionId: "missing-parent" },
      { id: "p1" },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.session.id).toBe("p1");
    expect(grouped[0]?.children.map((c) => c.id)).toEqual([
      "c-before-parent",
      "c-nested",
    ]);
  });
});
