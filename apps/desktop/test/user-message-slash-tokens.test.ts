import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { MessageBody } from "../src/components/stream/MessageBody.tsx";
import { resolveSlashEntryDescription } from "../src/components/stream/UserSlashToken.tsx";
import {
  lookupSlashCommandEntry,
  primeSlashCommandCatalog,
  type SlashCommandCatalog,
} from "../src/lib/slash-command-catalog.ts";
import { splitUserMessageTokens } from "../src/lib/user-message-tokens.ts";

const catalog = {
  skillNames: new Set(["issue-to-work"]),
  commandNames: new Set(["plan", "review"]),
};

describe("splitUserMessageTokens", () => {
  it("splits skills and commands into token segments while keeping the rest of the message intact", () => {
    const segments = splitUserMessageTokens(
      "/issue-to-work 帮我看 #12，然后用 /review 检查",
      catalog,
    );
    expect(segments.map((segment) => segment.kind)).toEqual(["token", "text", "token", "text"]);
    expect(segments[0]).toMatchObject({
      kind: "token",
      token: { kind: "skill", label: "/issue-to-work", skillName: "issue-to-work" },
    });
    expect(segments[1]).toEqual({ kind: "text", text: " 帮我看 #12，然后用 " });
    expect(segments[2]).toMatchObject({
      kind: "token",
      token: { kind: "command", label: "/review", commandName: "review" },
    });
    expect(segments[3]).toEqual({ kind: "text", text: " 检查" });
  });

  it("leaves file paths and unknown slash tokens as plain text", () => {
    expect(splitUserMessageTokens("/Users/me/project and /unknown", catalog)).toEqual([
      { kind: "text", text: "/Users/me/project and /unknown" },
    ]);
  });
});

describe("user message slash blocks", () => {
  it("renders sent skills and commands as inline blocks inside the same user bubble", () => {
    const cwd = "/tmp/mira-user-slash-project";
    primeSlashCommandCatalog(cwd, [
      {
        name: "issue-to-work",
        kind: "skill",
        source: "skill",
        description: "Issue workflow",
        usageCount: 0,
      },
      {
        name: "review",
        kind: "prompt",
        source: "builtin",
        description: "Review changes",
        usageCount: 0,
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "u-slash-1",
          role: "user",
          text: "/issue-to-work 处理 #12 然后 /review",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "done",
          timestamp: 1000,
        },
        cwd,
        textSizeClass: "text-[14px]",
      }),
    );

    expect(html).toContain('data-testid="user-bubble-scroll"');
    expect(html).toContain('data-slash-token="skill"');
    expect(html).toContain('data-slash-token="command"');
    expect(html).toContain('aria-label="/issue-to-work: Issue workflow"');
    expect(html).toContain("/issue-to-work");
    expect(html).toContain("/review");
    expect(html).toContain("处理 #12 然后");
  });

  it("looks up slash entry metadata case-insensitively and resolves description / descriptionKey", () => {
    const skillEntry = {
      name: "clean-my-mac",
      kind: "skill" as const,
      source: "skill" as const,
      description: "扫描这台 Mac 的磁盘占用，列出建议清理项",
      usageCount: 0,
    };
    const cmdEntry = {
      name: "plan",
      kind: "action" as const,
      source: "builtin" as const,
      description: "Fallback plan description",
      descriptionKey: "composer.teamMode.label",
      usageCount: 0,
    };
    const fullCatalog: SlashCommandCatalog = {
      skillNames: new Set([skillEntry.name]),
      commandNames: new Set([cmdEntry.name]),
      skillsByName: new Map([
        [skillEntry.name, skillEntry],
        [skillEntry.name.toLowerCase(), skillEntry],
      ]),
      commandsByName: new Map([
        [cmdEntry.name, cmdEntry],
        [cmdEntry.name.toLowerCase(), cmdEntry],
      ]),
    };

    const resolvedSkill = lookupSlashCommandEntry(fullCatalog, {
      kind: "skill",
      skillName: "Clean-My-Mac",
    });
    expect(resolvedSkill?.description).toBe("扫描这台 Mac 的磁盘占用，列出建议清理项");
    expect(resolveSlashEntryDescription(resolvedSkill, (k) => k)).toBe(
      "扫描这台 Mac 的磁盘占用，列出建议清理项",
    );

    const resolvedCmd = lookupSlashCommandEntry(fullCatalog, {
      kind: "command",
      commandName: "PLAN",
    });
    expect(resolveSlashEntryDescription(resolvedCmd, (k) => `translated:${k}`)).toBe(
      "translated:composer.teamMode.label",
    );
  });
});
