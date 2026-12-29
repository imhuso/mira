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

async function show(send: () => Promise<void>, missing: string[] = []) {
  const sessions = [session("a"), session("b")];
  useSessionStore.setState({
    connectionState: "connected",
    activeSessionId: "a",
    sessions,
    sessionsById: { a: sessions[0], b: sessions[1] },
    sendPrompt: send,
    queuePrompt: send,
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
});
