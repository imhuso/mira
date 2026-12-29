// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { Composer } from "../src/components/Composer.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import {
  discardSessionDrafts,
  migrateLegacyExtras,
  readDraft,
  reviveDraft,
  saveComposerDraft,
  updateDraft,
} from "../src/lib/composer-drafts.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

// Built from parts so the test reads what earlier versions actually wrote.
const KEY = ["mira", "composerDrafts", "v1"].join(".");
const file = (name: string) => ({
  id: name,
  status: "ready" as const,
  name,
  path: `/repo/${name}`,
});
const comment = { id: "c1", filePath: "a.ts", lineContent: "x", comment: "why" };
/** What a new window sees: only what was written to storage. */
const restart = () => {
  const raw = localStorage.getItem(KEY);
  localStorage.clear();
  readDraft("none");
  if (raw !== null) localStorage.setItem(KEY, raw);
};

const initial = useSessionStore.getState();
// jsdom has no layout, which the editor measures after a change.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

beforeEach(() => {
  localStorage.clear();
  readDraft("none");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSessionStore.setState(initial, true);
});

describe("kept unsent content", () => {
  it("survives a restart with references only, not contents", () => {
    updateDraft("session:a", "attachments", [
      { ...file("a.png"), previewUrl: "blob:secret" },
      { id: "b", status: "saving", name: "b.png" },
    ]);
    updateDraft("session:a", "comments", [comment as never]);
    expect(localStorage.getItem(KEY)).not.toContain("blob:");
    restart();
    expect(readDraft("session:a").attachments.map((item) => item.path)).toEqual(["/repo/a.png"]);
    expect(readDraft("session:a").comments).toEqual([comment]);
    expect(readDraft("session:b").attachments).toEqual([]);
  });

  it("reads drafts written by earlier versions", () => {
    localStorage.setItem(KEY, JSON.stringify({ "session:a": { text: "old", updatedAt: 1 } }));
    expect(readDraft("session:a")).toMatchObject({ text: "old", attachments: [], comments: [] });
  });

  it("moves attachments set aside for an update into the last thread once", () => {
    localStorage.setItem("mira.lastActiveSessionId", "a");
    localStorage.setItem(
      "mira.updateRelaunchComposer",
      JSON.stringify({ attachments: [file("a.png")], references: [] }),
    );
    migrateLegacyExtras("new:/repo");
    migrateLegacyExtras("new:/repo");
    expect(readDraft("session:a").attachments).toHaveLength(1);
  });

  it("stays gone after the thread is archived or deleted, even for late writes", () => {
    saveComposerDraft("session:a", "text");
    updateDraft("session:a", "attachments", [file("a.png")]);
    discardSessionDrafts(["a"]);
    saveComposerDraft("session:a", "late");
    updateDraft("session:a", "attachments", [file("late.png")]);
    expect(localStorage.getItem(KEY)).toBeNull();
    reviveDraft("session:a");
    saveComposerDraft("session:a", "again");
    expect(readDraft("session:a").text).toBe("again");
  });

  it("keeps a bounded number of threads", () => {
    for (let i = 0; i < 60; i++) saveComposerDraft(`session:${i}`, "x");
    expect(Object.keys(JSON.parse(localStorage.getItem(KEY)!)).length).toBeLessThanOrEqual(40);
  });
});

const session = (id: string) => ({
  id,
  runtimeId: "pi",
  cwd: "/repo",
  status: "idle",
  createdAt: 1,
});
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const editor = () => document.querySelector<HTMLElement>(".cm-content")!;
/** Attachment tiles name their file only in labels. */
const tile = (name: string) => document.querySelector(`[aria-label*="${name}"]`);
const open = async (id: string) => {
  act(() => useSessionStore.setState({ activeSessionId: id } as never));
  await settle();
};

async function show(
  send: () => Promise<void>,
  missing: string[] = [],
  options?: {
    readonly running?: boolean;
    readonly addToTurn?: (...args: unknown[]) => Promise<void>;
  },
) {
  const sessions = [
    { ...session("a"), status: options?.running ? "running" : "idle" },
    session("b"),
  ];
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: "a",
    sessions,
    sessionsById: { a: sessions[0], b: sessions[1] },
    capabilities: {
      subagents: false,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      addToTurn: true,
      addToTurnAttachments: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["default"],
    },
    sendPrompt: send,
    queuePrompt: send,
    addToTurnPrompt: options?.addToTurn ?? send,
    steerPrompt: send,
  } as never);
  vi.spyOn(getCoreClient(), "query").mockImplementation((async (request: {
    name: string;
    params?: { paths?: string[] };
  }) => {
    if (request.name !== "attachment.resolve") throw new Error("offline");
    return {
      items: (request.params?.paths ?? []).map((raw) => ({
        raw,
        path: raw,
        exists: !missing.includes(raw),
      })),
    };
  }) as never);
  vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
  render(
    <TooltipProvider>
      <Composer />
    </TooltipProvider>,
  );
  await settle();
}

describe("composer across threads", () => {
  it("shows attachments only in their own thread", async () => {
    updateDraft("session:a", "attachments", [file("a.txt")]);
    await show(async () => {});
    expect(tile("a.txt")).not.toBeNull();
    await open("b");
    expect(tile("a.txt")).toBeNull();
    await open("a");
    expect(tile("a.txt")).not.toBeNull();
  });

  it("returns failed content to the thread it was sent from", async () => {
    let fail!: (error: Error) => void;
    const send = () => new Promise<void>((_resolve, reject) => (fail = reject));
    updateDraft("session:a", "attachments", [file("a.txt")]);
    saveComposerDraft("session:a", "hello");
    await show(send);
    fireEvent.keyDown(editor(), { key: "Enter", code: "Enter" });
    await settle();
    expect(readDraft("session:a").attachments).toEqual([]);
    await open("b");
    await act(async () => fail(new Error("no")));
    await settle();
    expect(readDraft("session:a").text).toBe("hello");
    expect(readDraft("session:a").attachments).toHaveLength(1);
    expect(readDraft("session:b")).toMatchObject({ text: "", attachments: [] });
  });

  it("marks a file that is gone and does not send it", async () => {
    const send = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
    updateDraft("session:a", "attachments", [file("gone.txt")]);
    saveComposerDraft("session:a", "hello");
    await show(send, ["/repo/gone.txt"]);
    expect(readDraft("session:a").attachments[0]?.status).toBe("error");
    fireEvent.keyDown(editor(), { key: "Enter", code: "Enter" });
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0])).not.toContain("gone.txt");
    expect(readDraft("session:a").attachments).toHaveLength(1);
  });

  it("restores failed addToTurn text, attachments, and references to the initiating thread without overwriting newer drafts and skips missing files", async () => {
    let fail!: (error: Error) => void;
    const addToTurn = vi.fn(
      (..._args: unknown[]) =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    updateDraft("session:a", "attachments", [file("ok.txt"), file("gone.txt")]);
    updateDraft("session:a", "references", [
      { sessionId: "ref-1", title: "Ref 1" },
    ]);
    saveComposerDraft("session:a", "mid-turn note");
    await show(async () => {}, ["/repo/gone.txt"], { running: true, addToTurn });

    // Open send options menu and pick "Add to current turn".
    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Ways to send"], button[aria-label="发送方式"]',
    )!;
    expect(trigger).not.toBeNull();
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => /add to current turn|补充到当前回合/i.test(el.textContent ?? ""),
    );
    expect(item).toBeDefined();
    fireEvent.click(item!);
    await settle();

    // Missing file was NOT sent and stayed behind in session:a; ok.txt and ref left for sending.
    expect(addToTurn).toHaveBeenCalledTimes(1);
    const callPayload = addToTurn.mock.calls[0]?.[0] as {
      sessionId?: string;
      text?: string;
      attachments?: Array<{ path?: string }>;
    };
    expect(callPayload.sessionId).toBe("a");
    expect(callPayload.attachments?.map((a) => a.path)).toEqual(["/repo/ok.txt"]);
    expect(readDraft("session:a").attachments.map((a) => a.name)).toEqual(["gone.txt"]);
    expect(readDraft("session:a").references).toEqual([]);

    // Switch to session:b and type newer content there before addToTurn rejects.
    await open("b");
    saveComposerDraft("session:b", "newer in b");
    updateDraft("session:b", "attachments", [file("b.txt")]);

    await act(async () => fail(new Error("delivery failed")));
    await settle();

    // Failed content returns to session:a; session:b is untouched.
    expect(readDraft("session:a").text).toBe("mid-turn note");
    expect(readDraft("session:a").attachments.map((a) => a.name).sort()).toEqual([
      "gone.txt",
      "ok.txt",
    ]);
    expect(readDraft("session:a").references.map((r) => r.sessionId)).toEqual(["ref-1"]);
    expect(readDraft("session:b").text).toBe("newer in b");
    expect(readDraft("session:b").attachments.map((a) => a.name)).toEqual(["b.txt"]);
  });

  it("does not overwrite newer text or non-error attachments typed in the same thread before addToTurn fails", async () => {
    let fail!: (error: Error) => void;
    const addToTurn = vi.fn(
      (..._args: unknown[]) =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    updateDraft("session:a", "attachments", [file("ok.txt")]);
    updateDraft("session:a", "references", [
      { sessionId: "ref-1", title: "Ref 1" },
    ]);
    saveComposerDraft("session:a", "old note");
    await show(async () => {}, [], { running: true, addToTurn });

    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Ways to send"], button[aria-label="发送方式"]',
    )!;
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => /add to current turn|补充到当前回合/i.test(el.textContent ?? ""),
    );
    fireEvent.click(item!);
    await settle();

    // User types newer text and attaches a newer file in the same session:a.
    act(() => {
      updateDraft("session:a", "attachments", [file("new.txt")]);
      updateDraft("session:a", "references", [
        { sessionId: "ref-2", title: "Ref 2" },
      ]);
      saveComposerDraft("session:a", "new note");
    });
    await act(async () => fail(new Error("delivery failed")));
    await settle();

    expect(readDraft("session:a").text).toBe("new note");
    expect(readDraft("session:a").attachments.map((a) => a.name)).toEqual(["new.txt"]);
    expect(readDraft("session:a").references.map((r) => r.sessionId)).toEqual(["ref-2"]);
  });
});
