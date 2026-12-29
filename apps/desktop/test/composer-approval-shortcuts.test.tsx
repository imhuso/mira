// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { Composer } from "../src/components/Composer.tsx";
import { DecisionDock } from "../src/components/decision/PendingDecisions.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { requestComposerDraft } from "../src/lib/composer-focus.ts";
import { type ApprovalItem, getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const HIGH_RISK = { command: "rm -rf dist" };
const MERGE = { kind: "merge-approval", prNumber: 7, headSha: "abcdef1234", rules: [] };
const LOW_RISK = { command: "ls" };

const initial = useSessionStore.getState();
const respondApproval = vi.fn(async () => {});
const send = vi.fn(async () => {});

/** The composer with the approval docked above it, as in a running session. */
function show(detail: unknown, draft = "") {
  const approval: ApprovalItem = {
    id: "a1",
    sessionId: "s1",
    action: "bash",
    detail,
    status: "pending",
    timestamp: 1,
  };
  const session = { id: "s1", runtimeId: "pi", cwd: "/repo", status: "running", createdAt: 1 };
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: "s1",
    sessions: [session],
    sessionsById: { s1: session },
    approvalsBySession: { s1: [approval] },
    respondApproval,
    sendPrompt: send,
    queuePrompt: send,
    steerPrompt: send,
  } as never);
  render(
    <TooltipProvider>
      <DecisionDock decisions={[approval]} />
      <Composer />
    </TooltipProvider>,
  );
  if (draft) act(() => requestComposerDraft(draft));
  expect(editor().textContent).toContain(draft);
}

const editor = () => document.querySelector<HTMLElement>(".cm-content")!;
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

async function press(key: string, mods: Record<string, boolean> = {}) {
  fireEvent.keyDown(editor(), { key, code: key, ...mods });
  await settle();
}

// jsdom has no layout, which the editor measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

beforeEach(() => {
  localStorage.clear();
  respondApproval.mockClear();
  send.mockClear();
  vi.spyOn(getCoreClient(), "query").mockRejectedValue(new Error("offline"));
  vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSessionStore.setState(initial, true);
});

describe("approval shortcuts in the composer", () => {
  it.each([
    ["high-risk", HIGH_RISK],
    ["merge", MERGE],
  ])("never approves a %s approval; only plain Enter sends what is typed", async (_name, detail) => {
    show(detail);
    await press("Enter");
    await press("Enter", { ctrlKey: true });
    cleanup();
    show(detail, "wait");
    await press("Enter", { ctrlKey: true });
    await press("Enter", { metaKey: true, shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    expect(editor().textContent).toContain("wait");

    await press("Enter");
    expect(send).toHaveBeenCalledTimes(1);
    expect(respondApproval).not.toHaveBeenCalled();
  });

  it("still approves an ordinary approval", async () => {
    show(LOW_RISK);
    await press("Enter");
    expect(respondApproval).toHaveBeenCalledTimes(1);
    expect(respondApproval).toHaveBeenLastCalledWith("s1", "a1", { kind: "allow", scope: "once" });
    cleanup();
    show(LOW_RISK, "wait");
    await press("Enter", { ctrlKey: true });
    expect(respondApproval).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it("denies on Escape only when nothing is typed", async () => {
    show(LOW_RISK, "wait");
    await press("Escape");
    expect(respondApproval).not.toHaveBeenCalled();
    cleanup();
    localStorage.clear();
    show(LOW_RISK);
    await press("Escape");
    expect(respondApproval).toHaveBeenCalledTimes(1);
    expect(respondApproval).toHaveBeenLastCalledWith("s1", "a1", { kind: "deny" });
  });

  it("neither denies nor approves while the card's reply field holds text", async () => {
    show(LOW_RISK);
    fireEvent.click(screen.getByRole("button", { name: "Instruct" }));
    const reply = screen.getByPlaceholderText(/Tell the agent what to do instead/);
    fireEvent.change(reply, { target: { value: "use another folder" } });
    await press("Escape");
    await press("Enter");
    expect(respondApproval).not.toHaveBeenCalled();
    fireEvent.change(reply, { target: { value: "" } });
    await press("Escape");
    expect(respondApproval).toHaveBeenLastCalledWith("s1", "a1", { kind: "deny" });
  });
});
