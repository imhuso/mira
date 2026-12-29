import { beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { sendOptions, type SendContext } from "../src/lib/send-options.ts";
import { resetNewThreadSend, sendToNewThread } from "../src/lib/send-to-new-thread.ts";
import { getCoreClient, resetSessionStore, useSessionStore } from "../src/store/session-store.ts";
import type { SessionSummary } from "../src/store/session/types.ts";

const context: SendContext = {
  isRunning: false,
  connected: true,
  runtimeAvailable: true,
  hasContent: true,
  savingAttachments: false,
  hasTarget: true,
  submitting: false,
  supportsAddToTurn: true,
  supportsAddToTurnAttachments: true,
  hasAttachments: false,
  supportsSteer: true,
  hasSourceThread: true,
  creatingThread: false,
  localCommand: false,
};
const usable = (ctx: Partial<SendContext>) =>
  sendOptions({ ...context, ...ctx }).map((o) => [o.id, o.blocker ?? null]);

describe("ways to send", () => {
  it("lists what applies to idle and running threads", () => {
    expect(usable({})).toEqual([
      ["send", null],
      ["newThread", null],
    ]);
    expect(usable({ isRunning: true })).toEqual([
      ["queue", null],
      ["addToTurn", null],
      ["steer", null],
      ["newThread", null],
    ]);
    expect(usable({ isRunning: true, supportsAddToTurn: false })).toEqual([
      ["queue", null],
      ["addToTurn", "addToTurnUnsupported"],
      ["steer", null],
      ["newThread", null],
    ]);
    expect(
      usable({
        isRunning: true,
        supportsAddToTurn: true,
        supportsAddToTurnAttachments: false,
        hasAttachments: true,
      }),
    ).toEqual([
      ["queue", null],
      ["addToTurn", "addToTurnAttachmentsUnsupported"],
      ["steer", null],
      ["newThread", null],
    ]);
    expect(
      usable({
        isRunning: true,
        supportsAddToTurn: true,
        supportsAddToTurnAttachments: true,
        hasAttachments: true,
      })[1],
    ).toEqual(["addToTurn", null]);
    expect(usable({ isRunning: true, supportsSteer: false })[2]).toEqual([
      "steer",
      "steerUnsupported",
    ]);
    expect(
      sendOptions({ ...context, isRunning: true }).map((o) => [o.id, o.keys]),
    ).toEqual([
      ["queue", "Enter"],
      ["addToTurn", ""],
      ["steer", "Mod+Enter"],
      ["newThread", "Mod+Shift+Enter"],
    ]);
  });
});

const source = {
  id: "s-1",
  runtimeId: "pi",
  cwd: "/tmp/repo",
  status: "running",
  createdAt: 1,
} as SessionSummary;

describe("send to a new thread", () => {
  let created: number;
  let prompts: string[];
  let failing: string | null;

  beforeEach(() => {
    resetSessionStore();
    resetNewThreadSend();
    created = 0;
    prompts = [];
    failing = null;
    useSessionStore.setState({
      sessions: [source],
      activeSessionId: "s-1",
      newSessionWorktreeByCwd: { "/tmp/repo": false },
    });
    vi.spyOn(getCoreClient(), "dispatch").mockImplementation((async (command: {
      name: string;
      payload: { sessionId?: string };
    }) => {
      if (command.name === failing) throw new Error("offline");
      if (command.name === "session.create") {
        created += 1;
        return { ...source, id: `new-${created}`, status: "idle" };
      }
      prompts.push(command.payload.sessionId!);
      return undefined;
    }) as never);
  });

  const send = () =>
    sendToNewThread({
      source,
      title: "hello",
      buildText: async () => "hello",
      attachments: [],
    });

  it("creates one thread for a repeated trigger and stays on the current one", async () => {
    const results = await Promise.all([send(), send()]);
    expect(results).toEqual(["new-1", null]);
    expect(created).toBe(1);
    expect(prompts).toEqual(["new-1"]);
    expect(useSessionStore.getState().activeSessionId).toBe("s-1");
  });

  it("reports a failed creation and allows another try", async () => {
    failing = "session.create";
    await expect(send()).rejects.toThrow("offline");
    failing = null;
    await expect(send()).resolves.toBe("new-1");
  });

  it("does not create a second thread when only the message failed", async () => {
    failing = "session.prompt";
    await expect(send()).rejects.toThrow("offline");
    failing = null;
    await expect(send()).resolves.toBe("new-1");
    expect(created).toBe(1);
  });
});
