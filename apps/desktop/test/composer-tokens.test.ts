import { describe, expect, it } from "vitest";
import {
  type ComposerInlineTokenContext,
  detectComposerTrigger,
  findComposerInlineTokens,
  isTriggerOnCommittedToken,
} from "../src/components/composer/composer-tokens.ts";

const ctx: ComposerInlineTokenContext = {
  commandNames: new Set(["plan", "btw", "diff"]),
  skillNames: new Set(["release", "review"]),
  filePaths: new Set(["src/App.tsx"]),
  folderPaths: new Set(["src/"]),
  toolNames: new Set(["github"]),
};

describe("isTriggerOnCommittedToken", () => {
  it("keeps a committed slash command pill intact when deleting its trailing space", () => {
    // 1. User selected `/plan`, producing `"/plan "` with caret at 6.
    const committed = findComposerInlineTokens("/plan ", ctx, null);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      kind: "command",
      from: 0,
      to: 5,
      raw: "/plan",
    });

    // 2. User presses Backspace to remove the trailing space -> `"/plan"`, caret at 5.
    const nextText = "/plan";
    const detected = detectComposerTrigger(nextText, 5);
    expect(detected).toMatchObject({
      kind: "action",
      marker: "/",
      query: "plan",
      replaceStart: 0,
      replaceEnd: 5,
    });
    expect(isTriggerOnCommittedToken(nextText, detected, committed)).toBe(true);

    // Trigger is suppressed, so the pill remains intact for atomic Backspace deletion.
    const nextTokens = findComposerInlineTokens(nextText, ctx, null);
    expect(nextTokens).toHaveLength(1);
    expect(nextTokens[0]).toMatchObject({
      kind: "command",
      from: 0,
      to: 5,
      raw: "/plan",
    });
  });

  it("does not suppress trigger while typing a slash command from scratch", () => {
    const detected = detectComposerTrigger("/plan", 5);
    expect(detected).not.toBeNull();
    expect(isTriggerOnCommittedToken("/plan", detected, [])).toBe(false);

    // With trigger active, token is skipped so user can keep typing or delete char-by-char.
    expect(findComposerInlineTokens("/plan", ctx, detected)).toEqual([]);
  });

  it("re-enables trigger if the user appends characters after a committed pill", () => {
    const committed = findComposerInlineTokens("/plan ", ctx, null);
    const nextText = "/plans";
    const detected = detectComposerTrigger(nextText, 6);
    expect(detected).toMatchObject({
      replaceStart: 0,
      replaceEnd: 6,
      query: "plans",
    });
    expect(isTriggerOnCommittedToken(nextText, detected, committed)).toBe(
      false,
    );
  });

  it("works for skills and @file / @git mentions with preceding text", () => {
    const initial = "check /release and @src/App.tsx ";
    const committed = findComposerInlineTokens(initial, ctx, null);
    expect(committed.map((t) => t.raw)).toEqual(["/release", "@src/App.tsx"]);

    // Caret moves onto the end of `/release` (right before space)
    const skillTrigger = detectComposerTrigger(initial, "check /release".length);
    expect(isTriggerOnCommittedToken(initial, skillTrigger, committed)).toBe(
      true,
    );

    // Trailing space after `@src/App.tsx` is deleted
    const afterBackspace = "check /release and @src/App.tsx";
    const fileTrigger = detectComposerTrigger(
      afterBackspace,
      afterBackspace.length,
    );
    expect(
      isTriggerOnCommittedToken(afterBackspace, fileTrigger, committed),
    ).toBe(true);
  });
});
