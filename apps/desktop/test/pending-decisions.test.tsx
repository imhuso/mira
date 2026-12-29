// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { DecisionDock, OtherDecisionsBar } from "../src/components/decision/PendingDecisions.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { type PendingAsk, selectPendingDecisions } from "../src/lib/pending-decisions.ts";
import { usePendingAsksStore } from "../src/store/pending-decisions-store.ts";
import { type ApprovalItem, getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const approval = (id: string, sessionId: string, detail: unknown = {}): ApprovalItem => ({
  id,
  sessionId,
  action: "bash",
  detail,
  status: "pending",
  timestamp: 1,
});

const ask = (askId: string, sessionId: string): PendingAsk => ({
  askId,
  sessionId,
  createdAt: 1,
  title: `Title ${askId}`,
  fields: [{ name: "note", label: "Note", type: "text", required: true }],
});

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.matchMedia = ((query: string) => {
    const min = /min-width:\s*([\d.]+)px/.exec(query);
    const max = /max-width:\s*([\d.]+)px/.exec(query);
    const matches =
      Boolean(min || max) && (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
    return {
      matches,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    };
  }) as never;
  window.dispatchEvent(new Event("resize"));
}

describe("selectPendingDecisions", () => {
  const parents: Record<string, string> = { child: "root", grandchild: "child" };
  const base = {
    sessionsById: {},
    parentOf: (id: string) => parents[id],
  };

  it("shows the whole task's decisions from any of its sessions, and nothing else", () => {
    const params = {
      ...base,
      approvalsBySession: { grandchild: [approval("a1", "grandchild")] },
      asks: [ask("q1", "root"), ask("q2", "elsewhere")],
    };
    for (const sessionId of ["root", "child", "grandchild"]) {
      const task = selectPendingDecisions({ ...params, range: "task", sessionId });
      expect(task.map((d) => ("askId" in d ? d.askId : d.id))).toEqual(["a1", "q1"]);
      const others = selectPendingDecisions({ ...params, range: "others", sessionId });
      expect(others.map((d) => ("askId" in d ? d.askId : d.id))).toEqual(["q2"]);
    }
  });

  it("shows a forwarded teammate approval once, keeping the copy that names the teammate", () => {
    const own = approval("a1", "child");
    const forwarded = approval("a1", "root", { sourceAgentName: "Coder" });
    for (const approvalsBySession of [
      { child: [own], root: [forwarded] },
      { root: [forwarded], child: [own] },
    ]) {
      expect(
        selectPendingDecisions({
          ...base,
          range: "task",
          sessionId: "child",
          approvalsBySession,
          asks: [],
        }),
      ).toEqual([forwarded]);
    }
  });

  it("hides decisions of archived tasks, including those held by teammates", () => {
    expect(
      selectPendingDecisions({
        ...base,
        sessionsById: { root: { archived: true } },
        range: "others",
        sessionId: null,
        approvalsBySession: { child: [approval("a1", "child")] },
        asks: [ask("q1", "root")],
      }),
    ).toEqual([]);
  });
});

describe("answering", () => {
  beforeEach(() => {
    useSessionStore.setState({ approvalsBySession: {}, sessionsById: {} });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    usePendingAsksStore.setState({ asks: [] });
  });
  const realRespondApproval = useSessionStore.getState().respondApproval;

  it("answers another session's ask from the bar without switching sessions", async () => {
    setWidth(1440);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({ ok: true } as never);
    usePendingAsksStore.setState({ asks: [ask("bar1", "other")] });
    const before = useSessionStore.getState().activeSessionId;
    render(
      <TooltipProvider>
        <OtherDecisionsBar sessionId="current" />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("ask-form-card")).toBeNull();
    fireEvent.click(screen.getByTestId("other-decisions-bar"));
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: "hello" } });
    fireEvent.submit(screen.getByTestId("ask-form-card"));
    await waitFor(() => expect(usePendingAsksStore.getState().asks).toEqual([]));
    expect(dispatch).toHaveBeenCalledWith({
      name: "session.answer",
      payload: { sessionId: "other", askId: "bar1", answers: { note: "hello" } },
    });
    expect(useSessionStore.getState().activeSessionId).toBe(before);
  });

  it("on phones opens from a summary, survives a failed submit, and keeps the draft after closing", async () => {
    setWidth(390);
    vi.spyOn(getCoreClient(), "dispatch").mockRejectedValue(new Error("offline"));
    vi.spyOn(getCoreClient(), "query").mockRejectedValue(new Error("offline"));
    const pending = ask("phone1", "s1");
    usePendingAsksStore.setState({ asks: [pending] });
    render(
      <TooltipProvider>
        <DecisionDock decisions={[pending]} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("ask-form-card")).toBeNull();
    fireEvent.click(screen.getByTestId("decision-summary"));
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: "keep me" } });
    fireEvent.submit(screen.getByTestId("ask-form-card"));
    await screen.findByRole("alert");
    expect(usePendingAsksStore.getState().asks).toHaveLength(1);

    fireEvent.keyDown(screen.getByTestId("decision-dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("ask-form-card")).toBeNull());
    fireEvent.click(screen.getByTestId("decision-summary"));
    expect((screen.getByLabelText(/Note/) as HTMLInputElement).value).toBe("keep me");
  });

  it("does not reopen the phone sheet by itself for the next request", async () => {
    setWidth(390);
    const wrap = (decisions: readonly PendingAsk[]) => (
      <TooltipProvider>
        <DecisionDock decisions={decisions} />
      </TooltipProvider>
    );
    const view = render(wrap([ask("n1", "s1")]));
    fireEvent.click(screen.getByTestId("decision-summary"));
    expect(screen.getByTestId("ask-form-card")).toBeTruthy();
    view.rerender(wrap([]));
    await act(async () => {});
    view.rerender(wrap([ask("n2", "s1")]));
    expect(screen.getByTestId("decision-summary")).toBeTruthy();
    expect(screen.queryByTestId("ask-form-card")).toBeNull();
  });

  it("on reconnect expires approvals answered elsewhere and adds missed ones", async () => {
    useSessionStore.setState({ approvalsBySession: { s1: [approval("gone", "s1")] } });
    vi.spyOn(getCoreClient(), "subscribe").mockReturnValue(() => {});
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: { name: string }) =>
      q.name === "session.asks"
        ? { asks: [ask("missed", "s2")] }
        : [{ id: "new", sessionId: "s2", action: "bash", createdAt: 2 }]) as never);
    const stop = usePendingAsksStore.getState().sync();
    await waitFor(() => {
      const map = useSessionStore.getState().approvalsBySession;
      expect(map.s1?.[0]?.status).toBe("expired");
      expect(map.s2?.[0]).toMatchObject({ id: "new", status: "pending" });
      expect(usePendingAsksStore.getState().asks.map((a) => a.askId)).toEqual(["missed"]);
    });
    stop();
  });

  it("needs a click for high-risk and merge approvals, and says so", async () => {
    setWidth(1440);
    const respondApproval = vi.fn(async () => {});
    useSessionStore.setState({ respondApproval });
    const merge = {
      kind: "merge-approval",
      prNumber: 7,
      headSha: "abcdef1234",
      rules: ["touches CI"],
    };
    for (const [detail, button] of [
      [{ command: "rm -rf dist" }, /^Approve/],
      [merge, /^Approve merge/],
      // Incomplete, so the generic card shows it.
      [{ kind: "merge-approval", rules: ["touches CI"] }, /^Approve/],
      [{ command: "ls", userOnly: true }, /^Approve/],
    ] as const) {
      const item = approval("risky", "s1", detail);
      render(
        <TooltipProvider>
          <DecisionDock decisions={[item]} />
        </TooltipProvider>,
      );
      expect(screen.getByText(/Shortcuts can't approve it/)).toBeTruthy();
      const keys = [...document.querySelectorAll("kbd")].map((kbd) => kbd.textContent);
      expect(keys.filter((key) => key !== "Esc")).toEqual([]);
      expect(document.activeElement).toBe(document.body);
      for (const mods of [{}, { shiftKey: true }, { ctrlKey: true }, { metaKey: true, shiftKey: true }]) {
        fireEvent.keyDown(document.body, { key: "Enter", ...mods });
      }
      expect(respondApproval).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: button }));
      expect(respondApproval).toHaveBeenCalledWith("s1", "risky", { kind: "allow", scope: "once" });
      respondApproval.mockClear();
      cleanup();
    }
  });

  it("keeps the shortcuts of ordinary approvals, and Escape spares unsent text", () => {
    setWidth(1440);
    const respondApproval = vi.fn(async () => {});
    useSessionStore.setState({ respondApproval });
    const composer = (draft: boolean) => (
      <TooltipProvider>
        <div data-composer-dropzone data-has-draft={draft ? "true" : undefined} />
        <DecisionDock decisions={[approval("plain", "s1", { command: "ls" })]} />
      </TooltipProvider>
    );
    const view = render(composer(true));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(respondApproval).not.toHaveBeenCalled();
    view.rerender(composer(false));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(respondApproval).toHaveBeenLastCalledWith("s1", "plain", { kind: "deny" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(respondApproval).toHaveBeenLastCalledWith("s1", "plain", {
      kind: "allow",
      scope: "once",
    });
  });

  it("shows a readable message when answering an approval fails", async () => {
    useSessionStore.setState({
      respondApproval: realRespondApproval,
      approvalsBySession: { s1: [approval("a1", "s1")] },
    });
    vi.spyOn(getCoreClient(), "dispatch").mockRejectedValue(new Error("connect ECONNREFUSED ::1"));
    await useSessionStore.getState().respondApproval("s1", "a1", { kind: "deny" });
    const item = useSessionStore.getState().approvalsBySession.s1?.[0];
    expect(item).toMatchObject({ status: "pending", submitting: false });
    expect(item?.error).toBeTruthy();
    expect(item?.error).not.toContain("ECONNREFUSED");
  });
});
