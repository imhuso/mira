// @vitest-environment jsdom
import type { AttentionItem, AttentionKind } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { SidebarSessionGroup } from "../src/components/sidebar/SidebarSessionGroup.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { describeWaitReason, groupAttentionBySession } from "../src/lib/session-wait-reason.ts";
import type { SessionSummary } from "../src/store/session-store.ts";

const t = i18n.t.bind(i18n) as TFunction;

function item(kind: AttentionKind, over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: over.id ?? `${kind}-1`,
    kind,
    sessionId: "s-1",
    title: "SERVER-TITLE my thread",
    summary: "rm -rf /secret/path",
    createdAt: 1,
    actions: [],
    ...over,
  };
}

const bashApproval = item("approval", {
  subject: "bash",
  detail: JSON.stringify({ toolName: "bash", input: { command: "cat /secret/path" } }),
});

describe("describeWaitReason", () => {
  it("gives approval, question and failure distinct reasons without raw text", () => {
    const reasons = [bashApproval, item("ask", { subject: "Which database?" }), item("failed")].map(
      (it) => describeWaitReason([it], t)!,
    );
    expect(new Set(reasons).size).toBe(3);
    expect(reasons[0]).toContain(t("approval.intent.bash"));
    expect(reasons[1]).toContain("Which database?");
    expect(reasons.join()).not.toMatch(/secret|SERVER-TITLE/);
  });

  it("shows the count and the most urgent item when several are pending", () => {
    const text = describeWaitReason([item("failed"), bashApproval], t)!;
    expect(text).toContain("2");
    expect(text).toContain(t("sidebar.wait.approval"));
  });

  it("falls back to a generic notice for a kind it does not know", () => {
    const unknown = item("something-new" as AttentionKind, { subject: "/secret/path" });
    expect(describeWaitReason([unknown], t)).toBe(t("sidebar.wait.other"));
  });

  it("returns nothing once every item is resolved", () => {
    expect(describeWaitReason([], t)).toBeUndefined();
    expect(groupAttentionBySession([item("alert", { sessionId: undefined })]).size).toBe(0);
  });

  it("describes stalled sessions from structured duration and tool without raw text", async () => {
    const prevLang = i18n.language;
    try {
      await i18n.changeLanguage("en");
      const withTool = item("stalled", {
        subject: "bash",
        detail: JSON.stringify({ minutes: 12, toolName: "bash" }),
      });
      const quietOnly = item("stalled", {
        detail: JSON.stringify({ minutes: 10 }),
      });
      const enWithTool = describeWaitReason([withTool], t)!;
      expect(enWithTool).toBe("Stalled · 12 min · bash");
      expect(enWithTool).not.toMatch(/secret|SERVER-TITLE/);
      expect(describeWaitReason([quietOnly], t)).toBe("Stalled · 10 min");

      // Urgency: stalled outranks failed/agent-attention, yields to approval.
      expect(describeWaitReason([item("failed"), withTool], t)).toContain("Stalled");
      expect(describeWaitReason([withTool, bashApproval], t)).toContain(
        t("sidebar.wait.approval"),
      );

      await i18n.changeLanguage("zh-CN");
      expect(describeWaitReason([withTool], t)).toBe("已停滞 · 12 分钟 · bash");
      expect(describeWaitReason([quietOnly], t)).toBe("已停滞 · 10 分钟");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });
});

describe("collapsed subagents", () => {
  const session = (id: string): SessionSummary => ({
    id,
    runtimeId: "pi",
    cwd: "/repo",
    status: "idle",
    createdAt: 1,
  });
  const render = (childrenExpanded: boolean, items: readonly AttentionItem[]) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SidebarSessionGroup, {
          group: { session: session("parent"), children: [session("child")] },
          childrenExpanded,
          onToggleChildren: () => {},
          otherCleanableCount: 0,
          list: {
            waitingSessionIds: new Set(items.map((i) => i.sessionId!)),
            attentionBySession: groupAttentionBySession(items),
            activeSessionId: null,
            sessionTitles: {},
            onSelectSession: () => {},
            onRenameSession: () => {},
            onTogglePinSession: () => {},
            onArchiveSession: () => {},
            onDisposeSession: () => {},
          },
        }),
      ),
    );
  const items = [
    item("ask", { sessionId: "parent", subject: "Parent question" }),
    item("approval", { sessionId: "child", subject: "bash", id: "child-approval" }),
  ];
  const merged = describeWaitReason([items[1]!, items[0]!], t)!;

  it("counts a collapsed subagent's items on the parent row only", () => {
    expect(render(false, items)).toContain(merged);
    expect(render(true, items)).not.toContain(merged);
  });

  it("keeps rows with a reason on one line, naming it for screen readers only", () => {
    const html = render(true, items);
    const root = document.createElement("div");
    root.innerHTML = html;
    for (const [id, own] of [["parent", items[0]!], ["child", items[1]!]] as const) {
      const row = root.querySelector(`[data-sidebar-session-id="${id}"]`)!;
      const reason = describeWaitReason([own], t)!;
      const hidden = [...row.querySelectorAll(".sr-only")].find((el) => el.textContent === reason);
      expect(hidden).toBeDefined();
      hidden!.remove();
      expect(row.textContent).not.toContain(reason);
    }
    expect(html).not.toMatch(/min-h-\[4\dpx\]/);
  });
});
