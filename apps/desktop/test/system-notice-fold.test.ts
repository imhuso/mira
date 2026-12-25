import { describe, expect, it } from "vitest";
import { foldSystemNotices } from "../src/lib/system-notice-fold.ts";
import type { ChatMessage, SystemNoticeKind } from "../src/store/session/types.ts";

function msg(
  id: string,
  role: ChatMessage["role"],
  source?: ChatMessage["source"],
  noticeKind?: SystemNoticeKind,
): ChatMessage {
  return {
    id,
    role,
    ...(source ? { source } : {}),
    ...(noticeKind ? { noticeKind } : {}),
    text: "",
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp: 0,
  };
}

describe("foldSystemNotices", () => {
  const stream: readonly ChatMessage[] = [
    msg("u1", "user"),
    msg("a1", "assistant"),
    msg("s1", "user", "system", "unattended-resume"),
    msg("a2", "assistant"),
    msg("s2", "user", "system", "unattended-resume"),
    msg("a3", "assistant"),
    msg("s3", "user", "system", "unattended-resume"),
    msg("a4", "assistant"),
    msg("u2", "user"),
    msg("s4", "user", "system", "yield-reminder"),
    msg("a5", "assistant"),
  ];

  it("hides repeated notices of a run behind its first row but keeps assistant replies", () => {
    const { messages, runs } = foldSystemNotices(stream, new Set());
    expect(messages.map((m) => m.id)).toEqual([
      "u1", "a1", "s1", "a2", "a3", "a4", "u2", "s4", "a5",
    ]);
    expect(runs.get("s1")).toEqual({ id: "s1", count: 3, kind: "unattended-resume", mixed: false });
    // A user prompt ends the run: the later notice starts a fresh single run.
    expect(runs.get("s4")?.count).toBe(1);
  });

  it("shows every notice once the run is expanded", () => {
    const { messages } = foldSystemNotices(stream, new Set(["s1"]));
    expect(messages).toBe(stream);
  });

  it("labels mixed-kind runs as mixed", () => {
    const { runs } = foldSystemNotices(
      [
        msg("s1", "user", "system", "yield-reminder"),
        msg("a1", "assistant"),
        msg("s2", "user", "system", "context-handoff"),
      ],
      new Set(),
    );
    expect(runs.get("s1")).toEqual({ id: "s1", count: 2, kind: undefined, mixed: true });
  });

  it("an inbox delivery breaks a run", () => {
    const { runs } = foldSystemNotices(
      [
        msg("s1", "user", "system", "unattended-resume"),
        msg("i1", "user", "inbox"),
        msg("s2", "user", "system", "unattended-resume"),
      ],
      new Set(),
    );
    expect(runs.get("s1")?.count).toBe(1);
    expect(runs.get("s2")?.count).toBe(1);
  });
});
