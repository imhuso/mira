import { describe, expect, it } from "vitest";
import {
  formatUserPromptDisplayPlainText,
  formatUserPromptDisplaySummary,
  isUserPromptDisplay,
  parseLeadingSkillBlock,
  stripLeadingSkillBlock,
  type UserPromptDisplay,
} from "../src/index.ts";

describe("isUserPromptDisplay", () => {
  it("accepts minimal objects with kind === 'start-work'", () => {
    expect(isUserPromptDisplay({ kind: "start-work" })).toBe(true);
    expect(
      isUserPromptDisplay({
        kind: "start-work",
        skills: [{ name: "issue-to-work" }],
      }),
    ).toBe(true);
  });

  it("rejects non-objects, arrays, and other kinds", () => {
    expect(isUserPromptDisplay(null)).toBe(false);
    expect(isUserPromptDisplay(undefined)).toBe(false);
    expect(isUserPromptDisplay("start-work")).toBe(false);
    expect(isUserPromptDisplay([])).toBe(false);
    expect(isUserPromptDisplay({})).toBe(false);
    expect(isUserPromptDisplay({ kind: "other" })).toBe(false);
  });
});

describe("parseLeadingSkillBlock & stripLeadingSkillBlock", () => {
  it("parses a complete system skill block and strips location and leading newlines", () => {
    const raw = [
      '<skill name="issue-to-work" location="/Users/x/proj/SKILL.md">',
      "References are relative to /Users/x/proj.",
      "",
      "# Body",
      "Follow the issue workflow.",
      "</skill>",
      "",
      "#1089 标题",
    ].join("\n");

    const parsed = parseLeadingSkillBlock(raw);
    expect(parsed).toEqual({
      skill: { name: "issue-to-work" },
      rest: "#1089 标题",
    });
    expect(JSON.stringify(parsed)).not.toContain("location");
    expect(JSON.stringify(parsed)).not.toContain("/Users/x/proj");
    expect(stripLeadingSkillBlock(raw)).toBe("#1089 标题");
  });

  it("supports CRLF line endings and skill blocks at end of string", () => {
    const crlf =
      '<skill name="release" location="/tmp/SKILL.md">\r\nLine 1\r\n</skill>\r\n\r\nNext line';
    expect(parseLeadingSkillBlock(crlf)).toEqual({
      skill: { name: "release" },
      rest: "Next line",
    });

    const eof = '<skill name="release" location="/tmp/SKILL.md">\nLine 1\n</skill>';
    expect(parseLeadingSkillBlock(eof)).toEqual({
      skill: { name: "release" },
      rest: "",
    });
  });

  it("returns null and keeps text unchanged for malformed or non-leading skill blocks", () => {
    const cases = [
      // missing location
      '<skill name="issue-to-work">\nBody\n</skill>\n\n#1089',
      // unclosed
      '<skill name="issue-to-work" location="/Users/x/SKILL.md">\nBody\n#1089',
      // leading whitespace before opening tag
      ' <skill name="issue-to-work" location="/Users/x/SKILL.md">\nBody\n</skill>\n\n#1089',
      // leading newline before opening tag
      '\n<skill name="issue-to-work" location="/Users/x/SKILL.md">\nBody\n</skill>\n\n#1089',
      // empty body
      '<skill name="issue-to-work" location="/Users/x/SKILL.md">\n</skill>\n\n#1089',
      // whitespace-only body
      '<skill name="issue-to-work" location="/Users/x/SKILL.md">\n   \n\t\n</skill>\n\n#1089',
      // content on the same line as opening tag
      '<skill name="issue-to-work" location="/Users/x/SKILL.md">Body\n</skill>\n\n#1089',
      // closing tag appended to body line
      '<skill name="issue-to-work" location="/Users/x/SKILL.md">\nBody</skill>\n\n#1089',
      // trailing content on the same line as closing tag
      '<skill name="issue-to-work" location="/Users/x/SKILL.md">\nBody\n</skill> #1089',
      // empty name or location
      '<skill name="" location="/Users/x/SKILL.md">\nBody\n</skill>',
      '<skill name="issue-to-work" location="">\nBody\n</skill>',
      // normal user text
      "Please check #1089",
    ];

    for (const input of cases) {
      expect(parseLeadingSkillBlock(input)).toBeNull();
      expect(stripLeadingSkillBlock(input)).toBe(input);
    }
  });
});

describe("formatUserPromptDisplaySummary & formatUserPromptDisplayPlainText", () => {
  const display: UserPromptDisplay = {
    kind: "start-work",
    skills: [{ name: "issue-to-work", description: "Issue workflow" }, { name: "/check-code" }],
    issues: [
      {
        key: "github:acme/demo#1089",
        number: "#1089",
        title: "标题",
        labels: ["enhancement", "ui"],
        url: "https://github.com/acme/demo/issues/1089",
        body: "  Issue detail body text  ",
        comments: [
          {
            author: "alice",
            body: "Looks good",
            createdAt: "2026-04-10",
          },
          {
            author: "bob",
            body: "Add tests too",
          },
        ],
        providerLabel: "GitHub",
      },
      {
        key: "github:acme/demo#1090",
        number: "#1090",
        title: "无标签需求",
      },
    ],
    instructions: "  Work in the shared worktree only.  ",
    extraPrompt: "  Focus on edge cases.  ",
    promptText:
      '<skill name="issue-to-work" location="/Users/secret/SKILL.md">\nSECRET_SKILL_BODY\n</skill>\n\n#1089 标题',
  };

  it("formats compact summary without body, comments, instructions, skill body, or location", () => {
    const summary = formatUserPromptDisplaySummary(display);
    expect(summary).toBe(
      [
        "/issue-to-work",
        "/check-code",
        "#1089 标题 [enhancement, ui]",
        "#1090 无标签需求",
        "Focus on edge cases.",
      ].join("\n"),
    );
    expect(summary).not.toContain("Issue detail body text");
    expect(summary).not.toContain("Looks good");
    expect(summary).not.toContain("Work in the shared worktree only.");
    expect(summary).not.toContain("SECRET_SKILL_BODY");
    expect(summary).not.toContain("/Users/secret/SKILL.md");
  });

  it("returns empty string when summary has no displayable items", () => {
    expect(formatUserPromptDisplaySummary({ kind: "start-work" })).toBe("");
    expect(
      formatUserPromptDisplaySummary({
        kind: "start-work",
        instructions: "only instructions",
        extraPrompt: "   ",
      }),
    ).toBe("");
  });

  it("matches summary when includeDetails is omitted or false", () => {
    const summary = formatUserPromptDisplaySummary(display);
    expect(formatUserPromptDisplayPlainText(display)).toBe(summary);
    expect(formatUserPromptDisplayPlainText(display, {})).toBe(summary);
    expect(formatUserPromptDisplayPlainText(display, { includeDetails: false })).toBe(summary);
  });

  it("includes instructions, issue body, and comments when includeDetails is true, while excluding skill body and location", () => {
    const plain = formatUserPromptDisplayPlainText(display, { includeDetails: true });
    expect(plain).toContain("/issue-to-work");
    expect(plain).toContain("#1089 标题 [enhancement, ui]");
    expect(plain).toContain("Focus on edge cases.");
    expect(plain).toContain("Work in the shared worktree only.");
    expect(plain).toContain("Issue detail body text");
    expect(plain).toContain("alice (2026-04-10): Looks good");
    expect(plain).toContain("bob: Add tests too");
    expect(plain).not.toContain("SECRET_SKILL_BODY");
    expect(plain).not.toContain("/Users/secret/SKILL.md");
  });
});
