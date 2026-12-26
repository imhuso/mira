import { describe, expect, it } from "vitest";
import type { UserPromptDisplay } from "@mira/ui-api";
import { extractUserPromptPreview } from "../src/components/stream/MessageBody.tsx";
import { buildSessionOverview } from "../src/lib/session-overview.ts";
import { extractTurnAnchors } from "../src/lib/turn-navigation.ts";
import {
  resolveUserStartPrompt,
  userPromptCleanText,
  userStartPromptCopyText,
} from "../src/lib/user-start-display.ts";
import {
  mergePromptDisplayIntoMessages,
  reconstructFromHistoryEvents,
} from "../src/store/session/stream-reducers.ts";
import type { ChatMessage } from "../src/store/session/types.ts";

const SKILL_BLOCK =
  '<skill name="issue-to-work" location="/Users/me/.mira/skills/issue-to-work/SKILL.md">\nSECRET SKILL BODY\n</skill>';
const LEGACY_TEXT = `${SKILL_BLOCK}\n\n#12 Fix login\nDetails here`;

const DISPLAY: UserPromptDisplay = {
  kind: "start-work",
  skills: [{ name: "issue-to-work", description: "Issue workflow" }],
  issues: [
    {
      key: "o/r#12",
      number: "#12",
      title: "Fix login",
      labels: ["bug"],
      body: "COLLAPSED BODY",
      comments: [{ author: "amy", body: "COLLAPSED COMMENT" }],
    },
  ],
  extraPrompt: "Keep it small",
};

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: "u1",
    role: "user",
    text: "",
    thinking: "",
    toolCalls: [],
    changedFiles: [],
    status: "done",
    timestamp: 1000,
    ...overrides,
  };
}

function expectClean(text: string) {
  expect(text).not.toContain("SECRET SKILL BODY");
  expect(text).not.toContain("SKILL.md");
  expect(text).not.toContain("<skill");
  expect(text).not.toContain("COLLAPSED");
}

describe("resolveUserStartPrompt", () => {
  it("prefers structured display data", () => {
    expect(resolveUserStartPrompt({ text: LEGACY_TEXT, display: DISPLAY })).toEqual({
      kind: "structured",
      display: DISPLAY,
    });
  });

  it("ignores display data that has nothing to show", () => {
    expect(resolveUserStartPrompt({ text: "hi", display: { kind: "start-work" } })).toBeNull();
  });

  it("recognizes older messages only when Mira sent them", () => {
    expect(resolveUserStartPrompt({ text: LEGACY_TEXT, programmatic: true })).toEqual({
      kind: "legacy",
      skill: { name: "issue-to-work" },
      restText: "#12 Fix login\nDetails here",
      fullPrompt: LEGACY_TEXT,
    });
    expect(resolveUserStartPrompt({ text: LEGACY_TEXT })).toBeNull();
    expect(resolveUserStartPrompt({ text: LEGACY_TEXT, programmatic: false })).toBeNull();
  });

  it("rejects malformed or non-leading skill blocks", () => {
    for (const text of [
      '<skill name="a" location="/x">\nno closing tag',
      '<skill name="a">\nbody\n</skill>\n\nrest',
      `hello\n${LEGACY_TEXT}`,
    ]) {
      expect(resolveUserStartPrompt({ text, programmatic: true })).toBeNull();
    }
  });
});

describe("start prompt text", () => {
  it("copies a clean summary of structured prompts", () => {
    const text = userStartPromptCopyText({ text: LEGACY_TEXT, display: DISPLAY });
    expect(text).toBe("/issue-to-work\n#12 Fix login [bug]\nKeep it small");
  });

  it("copies older prompts without the skill content", () => {
    const text = userStartPromptCopyText({ text: LEGACY_TEXT, programmatic: true });
    expect(text).toBe("/issue-to-work\n#12 Fix login\nDetails here");
    expect(userStartPromptCopyText({ text: SKILL_BLOCK, programmatic: true })).toBe(
      "/issue-to-work",
    );
  });

  it("falls back without leaking the skill when the summary is empty", () => {
    const display: UserPromptDisplay = { kind: "start-work", instructions: "Do the work" };
    expectClean(userStartPromptCopyText({ text: LEGACY_TEXT, display }));
  });

  it("leaves ordinary and hand-typed messages untouched", () => {
    expect(userStartPromptCopyText({ text: LEGACY_TEXT })).toBe(LEGACY_TEXT);
    expect(userPromptCleanText({ text: LEGACY_TEXT })).toBe(LEGACY_TEXT);
    expect(extractUserPromptPreview("plain")).toBe("plain");
  });

  it("keeps rollback, turn navigation, and overview previews clean", () => {
    for (const fields of [{ display: DISPLAY }, { programmatic: true }]) {
      const user = message({ text: LEGACY_TEXT, ...fields });
      const assistant = message({
        id: "a1",
        role: "assistant",
        text: "ok",
        turnMetrics: {
          startedAt: 1000,
          endedAt: 2000,
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          steps: 1,
        },
      });
      const rollback = extractUserPromptPreview(user.text, fields);
      expect(rollback).toContain("Fix login");
      expectClean(rollback);

      const anchor = extractTurnAnchors([user, assistant])[0]!.preview;
      expect(anchor).toContain("Fix login");
      expectClean(anchor);

      const overview = buildSessionOverview({
        activeSession: null,
        sessions: [],
        messages: [user, assistant],
        scopedMessages: [user, assistant],
        sessionChangedFiles: [],
        toolStatsMap: new Map(),
        sessionUsage: { inputTokens: 0, outputTokens: 0, cost: 0 },
        modelEntries: [],
        effectiveCwd: "/repo",
      });
      const preview = overview.turnSeries[0]?.promptPreview;
      expect(preview).toBe("display" in fields ? "/issue-to-work" : "#12 Fix login");
    }
  });
});

describe("store mapping", () => {
  it("restores display and programmatic from history", () => {
    const { messages } = reconstructFromHistoryEvents(
      "s1",
      [
        {
          seq: 1,
          type: "session.user_prompt",
          timestamp: 1000,
          payload: { text: LEGACY_TEXT, display: DISPLAY, programmatic: true },
        },
        {
          seq: 2,
          type: "session.user_prompt",
          timestamp: 2000,
          payload: { text: "next", display: { kind: "other" }, programmatic: "yes" },
        },
      ] as unknown as Parameters<typeof reconstructFromHistoryEvents>[1],
      { sessionRunning: false },
    );
    const users = messages.filter((m) => m.role === "user");
    expect(users[0]).toMatchObject({ text: LEGACY_TEXT, display: DISPLAY, programmatic: true });
    expect(users[1]).not.toHaveProperty("display");
    expect(users[1]).not.toHaveProperty("programmatic");
  });

  it("upgrades the matching local message", () => {
    const list = [
      message({ id: "u1", text: "first", checkpoint: { turnIndex: 0, canRestoreFiles: true } }),
      message({ id: "a1", role: "assistant" }),
      message({ id: "u2", text: "/start", checkpoint: { turnIndex: 1, canRestoreFiles: true } }),
    ];
    const byTurn = mergePromptDisplayIntoMessages(list, { display: DISPLAY }, 0);
    expect(byTurn[0]!.display).toBe(DISPLAY);
    expect(byTurn[2]).toBe(list[2]);

    const latest = mergePromptDisplayIntoMessages(list, { display: DISPLAY });
    expect(latest[0]).toBe(list[0]);
    expect(latest[2]).toMatchObject({ text: "/start", display: DISPLAY });
  });

  it("matches the recorded turn when only the tail of the history is loaded", () => {
    const list = [
      message({ id: "u8", checkpoint: { turnIndex: 8, canRestoreFiles: true } }),
      message({ id: "u9", checkpoint: { turnIndex: 9, canRestoreFiles: true } }),
    ];
    const merged = mergePromptDisplayIntoMessages(list, { display: DISPLAY }, 8);
    expect(merged[0]!.display).toBe(DISPLAY);
    expect(merged[1]).toBe(list[1]);
  });

  it("returns the same list when there is no display data", () => {
    const list = [message({ text: "hi" })];
    expect(mergePromptDisplayIntoMessages(list, {}, 0)).toBe(list);
    expect(mergePromptDisplayIntoMessages(list, { display: { kind: "x" } }, 0)).toBe(list);
  });
});
