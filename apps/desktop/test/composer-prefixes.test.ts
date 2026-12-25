import { describe, expect, it } from "vitest";
import {
  extractLastCodeBlock,
  extractLastShellCommand,
  getNextThinkingLevel,
  matchesKeybindingString,
  parseComposerPrefixCommand,
} from "../src/lib/composer-prefixes.ts";

describe("E11 & E15 composer prefix commands and shortcuts", () => {
  it("parses ?, /btw, !, !!, $, $$, /copy, and /unattended prefixes", () => {
    expect(parseComposerPrefixCommand("? what is this port?")).toEqual({
      kind: "btw",
      question: "what is this port?",
    });
    expect(parseComposerPrefixCommand("/btw explain cache")).toEqual({
      kind: "btw",
      question: "explain cache",
    });
    expect(parseComposerPrefixCommand("! git status")).toEqual({
      kind: "shell",
      command: "git status",
      includeInContext: true,
    });
    expect(parseComposerPrefixCommand("!! ls -la")).toEqual({
      kind: "shell",
      command: "ls -la",
      includeInContext: false,
    });
    expect(parseComposerPrefixCommand("$ print(1+1)")).toEqual({
      kind: "python",
      code: "print(1+1)",
      includeInContext: true,
    });
    expect(parseComposerPrefixCommand("$$ 2 ** 10")).toEqual({
      kind: "python",
      code: "2 ** 10",
      includeInContext: false,
    });
    expect(parseComposerPrefixCommand("/copy code")).toEqual({
      kind: "copy",
      target: "code",
    });
    expect(parseComposerPrefixCommand("/copy cmd")).toEqual({
      kind: "copy",
      target: "cmd",
    });
    expect(parseComposerPrefixCommand("/unattended on --solo overnight")).toEqual({
      kind: "unattended",
      action: "on",
      solo: true,
      note: "overnight",
    });
    expect(parseComposerPrefixCommand("/unattended report")).toEqual({
      kind: "unattended",
      action: "report",
      solo: false,
    });
    expect(parseComposerPrefixCommand("/unattended resume")).toEqual({
      kind: "unattended",
      action: "resume",
      solo: false,
    });

    // Respects config toggles
    expect(
      parseComposerPrefixCommand("! ls", { shellPrefix: false }),
    ).toBeNull();
    expect(
      parseComposerPrefixCommand("$ 1+1", { pythonPrefix: false }),
    ).toBeNull();
  });

  it("extracts last code block and shell command for /copy", () => {
    const msgs = [
      {
        role: "assistant",
        text: "First:\n```ts\nconst a = 1;\n```\nThen:\n```bash\nbun run test\n```",
      },
    ];
    expect(extractLastCodeBlock(msgs)).toBe("bun run test");
    expect(extractLastShellCommand(msgs)).toBe("bun run test");
  });

  it("cycles thinking level and matches Shift+Tab keybinding", () => {
    expect(getNextThinkingLevel("low")).toBe("medium");
    expect(getNextThinkingLevel("xhigh")).toBe("off");
    expect(
      matchesKeybindingString(
        { key: "Tab", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false },
        "Shift+Tab",
      ),
    ).toBe(true);
  });
});
