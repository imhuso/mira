import type { SlashCommandEntry } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { selectRootMcpEntries } from "../src/components/composer/ComposerAddMenu.tsx";
import {
  buildTriggerSuggestions,
  parseMoveSlashCommand,
} from "../src/components/composer/ComposerTriggerMenu.tsx";
import {
  applyTokenReplacement,
  detectComposerTrigger,
  extractWorkspaceFolders,
  findComposerInlineTokens,
  formatWorkspaceRef,
  insertAtCursor,
  resolveToolIconCategory,
  scorePathMatch,
  scoreSkillMatch,
} from "../src/components/composer/composer-tokens.ts";
import type { CapabilitySummaryView } from "../src/lib/capabilities-client.ts";

describe("composer-tokens", () => {
  it("detects @mention triggers at start, after whitespace, and after CJK / punctuation without space", () => {
    expect(detectComposerTrigger("@", 1)).toEqual({
      kind: "mention",
      marker: "@",
      query: "",
      replaceStart: 0,
      replaceEnd: 1,
    });
    expect(detectComposerTrigger("check @src/App", 14)).toEqual({
      kind: "mention",
      marker: "@",
      query: "src/App",
      replaceStart: 6,
      replaceEnd: 14,
    });
    expect(detectComposerTrigger("帮我看下@App.tsx", 12)).toEqual({
      kind: "mention",
      marker: "@",
      query: "App.tsx",
      replaceStart: 4,
      replaceEnd: 12,
    });
    expect(detectComposerTrigger("参考（@docs", 8)).toEqual({
      kind: "mention",
      marker: "@",
      query: "docs",
      replaceStart: 3,
      replaceEnd: 8,
    });
    expect(detectComposerTrigger("user@example.com", 16)).toBeNull();
  });

  it("detects /action triggers including after CJK without hijacking URLs or file paths", () => {
    expect(detectComposerTrigger("/", 1)).toEqual({
      kind: "action",
      marker: "/",
      query: "",
      replaceStart: 0,
      replaceEnd: 1,
    });
    expect(detectComposerTrigger("执行/release", 10)).toEqual({
      kind: "action",
      marker: "/",
      query: "release",
      replaceStart: 2,
      replaceEnd: 10,
    });
    expect(detectComposerTrigger("/Users/alice/demo", 17)).toBeNull();
    expect(detectComposerTrigger("https://example.com", 19)).toBeNull();
  });

  it("only triggers on canonical @ and / markers and ignores # or $ tokens", () => {
    expect(detectComposerTrigger("#diff", 5)).toBeNull();
    expect(detectComposerTrigger("issue #123", 10)).toBeNull();
    expect(detectComposerTrigger("$release-check", 14)).toBeNull();
    expect(detectComposerTrigger("costs $100", 10)).toBeNull();
    expect(scoreSkillMatch("release-check", "Verify checklist", "release")!).toBeLessThan(
      scoreSkillMatch("lint", "Run before release", "release")!,
    );
  });

  it("replaces trigger tokens, extracts folders, and ranks basename matches highest", () => {
    expect(
      applyTokenReplacement("帮我看下@App", 4, 8, "@apps/desktop/src/App.tsx"),
    ).toEqual({
      nextText: "帮我看下@apps/desktop/src/App.tsx ",
      nextCursor: 30,
    });
    expect(insertAtCursor("帮我看下", 4, 4, "@", false)).toEqual({
      nextText: "帮我看下@",
      nextCursor: 5,
    });
    expect(insertAtCursor("hello", 5, 5, "@", false)).toEqual({
      nextText: "hello @",
      nextCursor: 7,
    });
    expect(
      formatWorkspaceRef("/Users/me/mira/src/index.ts", "/Users/me/mira"),
    ).toBe("@src/index.ts");
    expect(
      extractWorkspaceFolders([
        "apps/desktop/src/App.tsx",
        "packages/app/src/index.ts",
      ]),
    ).toEqual([
      "apps/",
      "apps/desktop/",
      "apps/desktop/src/",
      "packages/",
      "packages/app/",
      "packages/app/src/",
    ]);
    expect(scorePathMatch("apps/desktop/src/App.tsx", "app.tsx")).toBe(0);
    expect(
      scorePathMatch("apps/desktop/src/App.tsx", "app")! <
        scorePathMatch("packages/cli/src/wrapper.ts", "app")!,
    ).toBe(true);
    expect(resolveToolIconCategory("playwright-browser")).toBe("browser");
  });
});

describe("buildTriggerSuggestions", () => {
  const summary: CapabilitySummaryView = {
    cwd: "/Users/me/mira",
    mcpServers: [
      {
        name: "playwright",
        transport: "stdio",
        command: "bunx",
        source: "project",
        enabled: true,
        trustState: "trusted",
      },
      {
        name: "untrusted-mcp",
        transport: "stdio",
        command: "sh",
        source: "project",
        enabled: true,
        trustState: "untrusted",
      },
    ],
    skills: [
      {
        name: "release-check",
        description: "Verify release checklist",
        filePath: "/Users/me/mira/.mira/skills/release-check/SKILL.md",
        baseDir: "/Users/me/mira/.mira/skills/release-check",
        source: "project",
        sourceLabel: "Project",
        enabled: true,
      },
    ],
    contextFiles: [{ path: "/Users/me/mira/AGENTS.md", source: "compat" }],
    ruleDirs: ["docs/rules"],
    ruleFiles: [
      {
        name: "api-design.md",
        relativePath: "docs/rules/api-design.md",
        filePath: "/Users/me/mira/docs/rules/api-design.md",
        dir: "docs/rules",
        source: "project",
      },
    ],
    pluginTools: [
      {
        providerId: "memory",
        name: "recall_notes",
        description: "Search workspace memory",
      },
    ],
    trust: null,
  };

  it("shows clean Browse categories + trusted MCP on bare @ without dumping raw files or internal plugin tools", () => {
    const items = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "",
        replaceStart: 0,
        replaceEnd: 1,
      },
      workspaceFiles: [
        "apps/desktop/src/App.tsx",
        "README.md",
        "bun.lock",
        "package-lock.json",
      ],
      sessions: [
        {
          sessionId: "sess-1",
          title: "Fix auth token refresh",
          cwd: "/Users/me/mira",
          projectName: "mira",
        },
      ],
      summary,
      t: (k) => k,
    });

    const ids = items.map((x) => x.id);
    expect(ids).toEqual([
      "browse:rules",
      "browse:files",
      "browse:conversations",
      "git:@git:diff",
      "mcp:playwright",
    ]);
    expect(ids).not.toContain("mcp:untrusted-mcp");
    expect(ids).not.toContain("tool:memory:recall_notes");
    expect(ids).not.toContain("file:apps/desktop/src/App.tsx");
    expect(ids).not.toContain("file:bun.lock");

    // Drill-down into Rules lists manual ruleFiles (NOT auto-injected contextFiles)
    const rulesScope = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "",
        replaceStart: 0,
        replaceEnd: 1,
      },
      browseScope: "rules",
      workspaceFiles: [],
      summary,
      t: (k) => k,
    });
    expect(rulesScope.map((x) => x.insertText)).toEqual([
      "@docs/rules/api-design.md",
    ]);

    // When no rule directories are configured, Rules scope offers a configure entry
    const emptyRulesScope = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "",
        replaceStart: 0,
        replaceEnd: 1,
      },
      browseScope: "rules",
      workspaceFiles: [],
      summary: { ...summary, ruleDirs: [], ruleFiles: [] },
      onConfigureRules: () => {},
      t: (k) => k,
    });
    expect(emptyRulesScope[0]?.id).toBe("rule:configure");

    // Drill-down into Files hides lockfiles when query is empty
    const filesScope = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "",
        replaceStart: 0,
        replaceEnd: 1,
      },
      browseScope: "files",
      workspaceFiles: ["apps/desktop/src/App.tsx", "bun.lock"],
      summary,
      t: (k) => k,
    });
    expect(filesScope.map((x) => x.id)).toContain("file:apps/desktop/src/App.tsx");
    expect(filesScope.map((x) => x.id)).not.toContain("file:bun.lock");

    // Drill-down into Conversations returns searchable session refs
    const convScope = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "auth",
        replaceStart: 0,
        replaceEnd: 5,
      },
      browseScope: "conversations",
      workspaceFiles: [],
      sessions: [
        {
          sessionId: "sess-1",
          title: "Fix auth token refresh",
          cwd: "/Users/me/mira",
          projectName: "mira",
        },
      ],
      summary,
      t: (k) => k,
    });
    expect(convScope[0]?.kind).toBe("conversation");
    expect(convScope[0]?.sessionRef?.sessionId).toBe("sess-1");

    // Direct `@query` searches across git, MCP, conversations, folders, and files
    const stagedItems = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "staged",
        replaceStart: 0,
        replaceEnd: 7,
      },
      workspaceFiles: ["apps/desktop/src/App.tsx"],
      summary,
      t: (k) => k,
    });
    expect(stagedItems.map((x) => x.id)).toContain("git:@git:staged");
  });

  it("shows only enabled skills in / menu and keeps UI/settings commands out of chat input", () => {
    const mentionItems = buildTriggerSuggestions({
      trigger: {
        kind: "mention",
        marker: "@",
        query: "",
        replaceStart: 0,
        replaceEnd: 1,
      },
      workspaceFiles: [],
      summary,
      t: (k) => k,
    });
    expect(mentionItems.some((x) => x.kind === "skill")).toBe(false);

    const coreSlashCommands: readonly SlashCommandEntry[] = [
      {
        name: "plan",
        kind: "prompt",
        source: "builtin",
        description: "Plan carefully",
        descriptionKey: "composer.slashCommands.plan",
        icon: "plan",
        usageCount: 3,
      },
      {
        name: "grill-me",
        kind: "prompt",
        source: "builtin",
        description: "Interview me",
        descriptionKey: "composer.slashCommands.grillMe",
        icon: "grill-me",
        usageCount: 1,
      },
      {
        name: "review",
        kind: "prompt",
        source: "builtin",
        description: "Review changes",
        descriptionKey: "composer.slashCommands.review",
        icon: "review",
        usageCount: 2,
      },
      {
        name: "compact",
        kind: "prompt",
        source: "builtin",
        description: "Compact context",
        descriptionKey: "composer.slashCommands.compact",
        icon: "compact",
        usageCount: 0,
      },
      {
        name: "fix",
        kind: "prompt",
        source: "builtin",
        description: "Fix error",
        descriptionKey: "composer.slashCommands.fix",
        icon: "fix",
        usageCount: 0,
      },
      {
        name: "new",
        kind: "action",
        source: "builtin",
        description: "New thread",
        descriptionKey: "composer.slashCommands.new",
        icon: "new",
        uiAction: "new",
        usageCount: 0,
      },
      {
        name: "diff",
        kind: "action",
        source: "builtin",
        description: "Open diff",
        descriptionKey: "composer.slashCommands.diff",
        icon: "diff",
        uiAction: "diff",
        usageCount: 0,
      },
      {
        name: "release-check",
        kind: "skill",
        source: "skill",
        description: "Verify release checklist",
        usageCount: 0,
      },
    ];

    const slashItems = buildTriggerSuggestions({
      trigger: {
        kind: "action",
        marker: "/",
        query: "",
        replaceStart: 0,
        replaceEnd: 1,
      },
      workspaceFiles: [],
      summary,
      coreSlashCommands,
      slashActions: {
        onNewThread: () => {},
        onOpenDiff: () => {},
        onOpenSettingsTab: () => {},
      },
      t: (k) => k,
    });

    const ids = slashItems.map((x) => x.id);
    expect(ids).toContain("cmd:plan");
    expect(ids).toContain("cmd:grill-me");
    expect(ids).toContain("cmd:review");
    expect(ids).toContain("cmd:compact");
    expect(ids).toContain("cmd:fix");
    expect(ids).toContain("cmd:new");
    expect(ids).toContain("cmd:diff");
    expect(ids).toContain("skill:release-check");

    const skillItem = slashItems.find((x) => x.id === "skill:release-check");
    expect(skillItem?.label).toBe("release-check");
    expect(skillItem?.insertText).toBe("/release-check");

    expect(parseMoveSlashCommand("/move /tmp/project")).toEqual({
      matched: true,
      targetPath: "/tmp/project",
    });
    expect(parseMoveSlashCommand("/move /tmp/my folder/sub dir")).toEqual({
      matched: true,
      targetPath: "/tmp/my folder/sub dir",
    });
    expect(parseMoveSlashCommand('/move "/tmp/my folder"')).toEqual({
      matched: true,
      targetPath: '"/tmp/my folder"',
    });
    expect(parseMoveSlashCommand("/move '/tmp/my folder'")).toEqual({
      matched: true,
      targetPath: "'/tmp/my folder'",
    });
    expect(parseMoveSlashCommand("/move ~/work/repo")).toEqual({
      matched: true,
      targetPath: "~/work/repo",
    });
    expect(parseMoveSlashCommand("/move ../sibling/dir")).toEqual({
      matched: true,
      targetPath: "../sibling/dir",
    });
    expect(parseMoveSlashCommand("/move\t/tmp/tab-dir")).toEqual({
      matched: true,
      targetPath: "/tmp/tab-dir",
    });
    expect(parseMoveSlashCommand("/move\n/tmp/newline-dir")).toEqual({
      matched: true,
      targetPath: "/tmp/newline-dir",
    });
    expect(parseMoveSlashCommand("/move   ")).toBeNull();
    expect(parseMoveSlashCommand("normal text")).toBeNull();
  });
});

describe("findComposerInlineTokens", () => {
  const ctx = {
    skillNames: new Set(["release-check", "code-review"]),
    commandNames: new Set(["plan", "compact", "review"]),
    filePaths: new Set(["apps/desktop/src/App.tsx", "AGENTS.md"]),
    folderPaths: new Set(["apps/desktop/"]),
    toolNames: new Set(["playwright", "recall_notes"]),
  };

  it("identifies built-in /command tokens alongside /skill tokens", () => {
    const tokens = findComposerInlineTokens("/compact focus on auth", ctx);
    expect(tokens).toEqual([
      {
        kind: "command",
        from: 0,
        to: 8,
        raw: "/compact",
        label: "/compact",
        commandName: "compact",
        clickable: false,
      },
    ]);
  });

  it("identifies completed /skill, @git, @file, @folder, and @tool tokens including CJK boundaries", () => {
    const text =
      "帮我用/release-check检查 @apps/desktop/src/App.tsx 和 @git:diff 再调用 @playwright";
    const tokens = findComposerInlineTokens(text, ctx);
    expect(tokens).toEqual([
      {
        kind: "skill",
        from: 3,
        to: 17,
        raw: "/release-check",
        label: "/release-check",
        skillName: "release-check",
        clickable: true,
      },
      {
        kind: "file",
        from: 20,
        to: 45,
        raw: "@apps/desktop/src/App.tsx",
        label: "@App.tsx",
        filePath: "apps/desktop/src/App.tsx",
        clickable: true,
      },
      {
        kind: "git",
        from: 48,
        to: 57,
        raw: "@git:diff",
        label: "@git:diff",
        clickable: true,
      },
      {
        kind: "tool",
        from: 62,
        to: 73,
        raw: "@playwright",
        label: "@playwright",
        toolCategory: "browser",
        clickable: false,
      },
    ]);
  });

  it("skips the token currently being typed in an activeTrigger so completion is uninterrupted", () => {
    const text = "/release-check /code-review";
    const activeTrigger = detectComposerTrigger(text, text.length);
    const tokens = findComposerInlineTokens(text, ctx, activeTrigger);
    expect(tokens.map((t) => t.raw)).toEqual(["/release-check"]);
  });

  it("ignores URLs, filesystem paths, emails, and unknown slash commands", () => {
    const text =
      "Visit https://example.com/release-check or /Users/me/release-check or user@AGENTS.md or /unknown-cmd";
    expect(findComposerInlineTokens(text, ctx)).toEqual([]);
  });
});

describe("selectRootMcpEntries", () => {
  const mk = (
    name: string,
    enabled: boolean,
    trustState: "trusted" | "untrusted" = "trusted",
  ) => ({
    name,
    transport: "stdio" as const,
    command: "bunx",
    source: "project" as const,
    enabled,
    trustState,
  });

  it("caps root + menu MCP entries to 2 and prioritizes untrusted then enabled servers", () => {
    const servers = [
      mk("disabled-a", false, "trusted"),
      mk("enabled-a", true, "trusted"),
      mk("untrusted-b", true, "untrusted"),
      mk("enabled-c", true, "trusted"),
    ];
    expect(selectRootMcpEntries(servers).map((s) => s.name)).toEqual([
      "untrusted-b",
      "enabled-a",
    ]);
    expect(selectRootMcpEntries([mk("only-one", true)]).map((s) => s.name)).toEqual([
      "only-one",
    ]);
    expect(selectRootMcpEntries([])).toEqual([]);
  });
});
