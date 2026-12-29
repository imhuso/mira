import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { MarkdownContent } from "../src/components/MarkdownContent.tsx";
import { normalizeCjkEmphasis } from "../src/lib/markdown-utils.ts";

const render = (content: string, streaming = false) =>
  renderToStaticMarkup(createElement(MarkdownContent, { content, streaming }));

const strongCount = (html: string) => html.split("<strong>").length - 1;

const LINK = "[Foo.java #L274](file:///repo/src/Foo.java#L274)";

describe("bold around file reference chips", () => {
  it.each([
    ["inline code", "**[P1] `Foo.java:274`**"],
    ["markdown link", `**[P1] ${LINK}**`],
    ["plain text", "**[P1] Foo.java #L274**"],
    ["CJK after the closing marker", "**[P1] `Foo.java:274`**说明"],
    ["CJK before the opening marker", "这是**[P1] `Foo.java:274`**"],
    ["CJK on both sides", "这是**[P1] `Foo.java:274`**说明"],
    ["only a chip, then a colon", "**`Foo.java:274`**："],
    ["only a chip between CJK", "见**`Foo.java:274`**处理"],
    ["link, then a colon", `**[P1] ${LINK}**：`],
    ["link, then CJK", `**[P1] ${LINK}**说明`],
    ["link between CJK", `见**${LINK}**处理`],
    ["list item", "- **[P1] `Foo.java:274`**说明"],
    ["table cell", "| a | b |\n| - | - |\n| **`Foo.java:274`**说明 | 见**`Bar.java:1`** |"],
    ["CJK quotes", "这是**「重点」**内容"],
    ["CJK parentheses", "**会话流（foo）**说明"],
    ["bold across a soft line break", "这是**「第一行\n第二行」**内容"],
    ["stray backtick before", "键 ` 之后**「重点」**内容"],
  ])("renders %s", (_name, content) => {
    const html = render(content);
    expect(strongCount(html)).toBeGreaterThanOrEqual(1);
    expect(html).not.toContain("**");
  });

  it("keeps the chip inside <strong>", () => {
    for (const content of ["这是**[P1] `Foo.java:274`**说明", `这是**[P1] ${LINK}**说明`]) {
      const strong = /<strong>([\s\S]*?)<\/strong>/.exec(render(content))?.[1] ?? "";
      expect(strong).toContain("[P1]");
      expect(strong).toContain("mira-file-chip");
      expect(strong).toContain("Foo.java");
      expect(strong).not.toContain("说明");
    }
  });

  it("keeps several bold runs on one line apart", () => {
    const html = render("先看**`A.java:1`**再看**`B.java:2`**，最后**（完）**结束");
    expect(strongCount(html)).toBe(3);
    expect(html).not.toContain("**");
  });

  it("leaves no helper characters in the output", () => {
    const html = render("这是**「重点」**内容\n\n    见**「a」**说");
    expect(html).toContain("见**「a」**说");
    expect(html).not.toMatch(/[\uFEFF\u200B]/);
  });

  it("closes bold while the message is still streaming", () => {
    const html = render("这是**[P1] `Foo.java:274`**说明", true);
    expect(strongCount(html)).toBe(1);
    expect(html).not.toContain("**");
  });

  it("leaves code, link targets, escapes and unrelated markers untouched", () => {
    for (const content of [
      "`见**「a」**说`",
      "```\n见**「a」**说\n```",
      "[说](/a/说**(b)**说.md)",
      "说\\**（a）",
      "Glob **/src/*.ts",
      "a ** b",
      "foo**(bar)**baz",
      "**bold** text",
    ]) {
      expect(normalizeCjkEmphasis(content)).toBe(content);
    }
  });
});
