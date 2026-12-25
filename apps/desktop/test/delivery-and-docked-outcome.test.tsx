import type { SessionOutcome } from "@mira/ui-api";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { isOutcomeDeliveryMismatch, type SessionDelivery } from "../src/lib/delivery.ts";
import { sessionLane } from "../src/lib/project-status.ts";
import type { SessionSummary } from "../src/store/session-store.ts";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const {
  OutcomeBanner,
  hasVisibleTrailingAssistantText,
  shouldShowInlineOutcomeBanner,
} = await import("../src/components/stream/OutcomeBanner.tsx");

function makeDelivery(state: SessionDelivery["state"], archivable: boolean): SessionDelivery {
  return {
    sessionId: "s1",
    target: "worktree",
    shared: false,
    state,
    archivable,
    checkedAt: Date.now(),
  };
}

describe("pr_open delivery lane & docked outcome card", () => {
  it("does not classify done + pr_open as a delivery mismatch or problem lane", () => {
    const session = {
      id: "s-pr",
      runtimeId: "pi",
      cwd: "/tmp/repo",
      status: "idle" as const,
      createdAt: 1,
      outcome: {
        state: "done" as const,
        summary: "PR 已提交待人工合并",
        source: "reported" as const,
        updatedAt: 2,
      },
      delivery: makeDelivery("pr_open", false),
    } as SessionSummary;

    expect(isOutcomeDeliveryMismatch(session)).toBe(false);
    expect(sessionLane(session, new Set())).toBe("wrapping");
  });

  it("still flags done + uncommitted/unpushed/no_pr as mismatch (problem lane)", () => {
    for (const state of ["uncommitted", "unpushed", "no_pr"] as const) {
      const session = {
        id: `s-${state}`,
        runtimeId: "pi",
        cwd: "/tmp/repo",
        status: "idle" as const,
        createdAt: 1,
        outcome: {
          state: "done" as const,
          summary: "Done",
          source: "reported" as const,
          updatedAt: 2,
        },
        delivery: makeDelivery(state, false),
      } as SessionSummary;
      expect(isOutcomeDeliveryMismatch(session)).toBe(true);
      expect(sessionLane(session, new Set())).toBe("problem");
    }
  });

  it("renders Ask-style docked OutcomeBanner for needs_user with todos and actions", () => {
    const outcome: SessionOutcome = {
      state: "needs_user",
      summary: "评审卡在运费：请确认处理方式",
      userTodo: ["确认运费是否单独一行可勾选"],
      source: "reported",
      updatedAt: Date.now(),
    };
    const html = renderToStaticMarkup(
      <OutcomeBanner
        variant="docked"
        outcome={outcome}
        onReply={() => {}}
        onArchive={() => {}}
      />,
    );
    expect(html).toContain('data-testid="outcome-docked-card"');
    expect(html).toContain("评审卡在运费：请确认处理方式");
    expect(html).toContain("确认运费是否单独一行可勾选");
    expect(html).toContain("outcome.reply");
    expect(html).toContain("outcome.handledArchive");
  });

  it("shows inline OutcomeBanner fallback when session finishes without visible trailing assistant text", () => {
    const doneOutcome: SessionOutcome = {
      state: "done",
      summary: "#3031 未开工，已释放认领锁并挂到 2027-01-17 自动开工",
      detail: "线上版本上线未满 30 天会话有效期，已挂起到点自动复核。",
      source: "reported",
      updatedAt: Date.now(),
    };

    const toolOnlyMessages = [
      { role: "user" as const, text: "继续" },
      { role: "assistant" as const, text: "", segments: [{ kind: "tools" as const, id: "t1", toolIds: ["c1"] }] },
    ];
    expect(hasVisibleTrailingAssistantText(toolOnlyMessages)).toBe(false);
    expect(shouldShowInlineOutcomeBanner(doneOutcome, "idle", toolOnlyMessages)).toBe(true);
    // Suppressed while history is loading or session is still running
    expect(shouldShowInlineOutcomeBanner(doneOutcome, "idle", toolOnlyMessages, true)).toBe(false);
    expect(shouldShowInlineOutcomeBanner(doneOutcome, "running", toolOnlyMessages)).toBe(false);

    // Normal turn with visible reply text does not duplicate inline banner unless userTodo exists
    const repliedMessages = [
      { role: "user" as const, text: "继续" },
      { role: "assistant" as const, text: "已处理完成。" },
    ];
    expect(hasVisibleTrailingAssistantText(repliedMessages)).toBe(true);
    expect(shouldShowInlineOutcomeBanner(doneOutcome, "idle", repliedMessages)).toBe(false);
    expect(
      shouldShowInlineOutcomeBanner(
        { ...doneOutcome, userTodo: ["核对生产配置"] },
        "idle",
        repliedMessages,
      ),
    ).toBe(true);

    // Earlier turn had text, latest inbox turn was tool-only -> still triggers fallback
    const multiTurnSilentTail = [
      { role: "user" as const, text: "开始" },
      { role: "assistant" as const, text: "第一轮回复" },
      { role: "user" as const, text: "## Background Delivery" },
      { role: "assistant" as const, text: "" },
    ];
    expect(hasVisibleTrailingAssistantText(multiTurnSilentTail)).toBe(false);
    expect(shouldShowInlineOutcomeBanner(doneOutcome, "idle", multiTurnSilentTail)).toBe(true);

    // Inline OutcomeBanner renders both summary and detail cleanly
    const html = renderToStaticMarkup(<OutcomeBanner outcome={doneOutcome} />);
    expect(html).toContain(doneOutcome.summary);
    expect(html).toContain(doneOutcome.detail!);
  });
});
