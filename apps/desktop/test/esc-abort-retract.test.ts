import type { RuntimeCapabilities } from "@mira/runtime-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onComposerDraftRequest } from "../src/lib/composer-focus.ts";
import {
  getCoreClient,
  resetSessionStore,
  useSessionStore,
} from "../src/store/session-store.ts";
import type { ChatMessage } from "../src/store/session/types.ts";

const SESSION = "s-esc";

function message(partial: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage {
  return {
    text: "",
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp: 1,
    ...partial,
  };
}

function seed(assistant: Partial<ChatMessage>, rewind: RuntimeCapabilities["rewind"] = "in-place") {
  useSessionStore.setState({
    activeSessionId: SESSION,
    capabilities: { rewind } as RuntimeCapabilities,
    messagesBySession: {
      [SESSION]: [
        message({ id: "u-0", role: "user", text: "earlier" }),
        message({ id: "a-0", role: "assistant", text: "done" }),
        message({
          id: "u-1",
          role: "user",
          text: "hello there",
          attachments: [{ type: "image", path: "/tmp/a.png" }],
          checkpoint: { turnIndex: 1, canRestoreFiles: true },
        }),
        message({ id: "a-1", role: "assistant", status: "streaming", ...assistant }),
      ],
    },
  });
}

describe("abortOrRetract (Esc while running)", () => {
  const drafts: { text: string; attachments?: readonly unknown[] }[] = [];
  let unsubscribe: () => void;
  const sent: { name: string; payload?: unknown }[] = [];
  let restore: () => void;

  beforeEach(() => {
    resetSessionStore();
    drafts.length = 0;
    sent.length = 0;
    unsubscribe = onComposerDraftRequest((text, attachments) => {
      drafts.push({ text, ...(attachments ? { attachments } : {}) });
    });
    const spy = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockImplementation(async (cmd: { name: string; payload?: unknown }) => {
        sent.push(cmd);
        if (cmd.name === "session.rollback") {
          return { ok: true, turnIndex: 1, promptText: "hello there", filesRestored: false };
        }
        return { ok: true };
      });
    restore = () => spy.mockRestore();
  });

  afterEach(() => {
    unsubscribe();
    restore();
  });

  const names = () => sent.map((c) => c.name);

  it("retracts the turn and refills the composer when there is no output yet", async () => {
    seed({});
    await useSessionStore.getState().abortOrRetract();

    expect(names()).toEqual(["session.abort", "session.rollback"]);
    expect(sent[1]).toMatchObject({
      payload: { sessionId: SESSION, turnIndex: 1, restoreFiles: false },
    });
    expect(useSessionStore.getState().messagesBySession[SESSION]?.map((m) => m.id)).toEqual([
      "u-0",
      "a-0",
    ]);
    expect(drafts).toEqual([
      { text: "hello there", attachments: [{ type: "image", path: "/tmp/a.png" }] },
    ]);
  });

  it("only aborts when the assistant already produced output", async () => {
    seed({ thinking: "planning" });
    await useSessionStore.getState().abortOrRetract();

    expect(names()).toEqual(["session.abort"]);
    const list = useSessionStore.getState().messagesBySession[SESSION]!;
    expect(list.map((m) => m.id)).toEqual(["u-0", "a-0", "u-1", "a-1"]);
    expect(list[3]!.status).toBe("aborted");
    expect(drafts).toEqual([]);
  });

  it("aborts and refills without rollback when the runtime cannot rewind", async () => {
    seed({}, "none");
    await useSessionStore.getState().abortOrRetract();

    expect(names()).toEqual(["session.abort"]);
    expect(useSessionStore.getState().messagesBySession[SESSION]).toHaveLength(4);
    expect(drafts).toEqual([
      { text: "hello there", attachments: [{ type: "image", path: "/tmp/a.png" }] },
    ]);
  });
});
