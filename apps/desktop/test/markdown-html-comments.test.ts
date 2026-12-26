import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { remarkHideHtmlComments } from "../src/lib/markdown-utils.ts";

const render = (md: string) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkHideHtmlComments] }, md),
  );

describe("remarkHideHtmlComments", () => {
  it("hides an issue marker comment and keeps the rest", () => {
    const html = render("<!-- bug-report:2130228983773609985 -->\n> 来源：后台反馈 #1");
    expect(html).not.toContain("bug-report");
    expect(html).toContain("<blockquote>");
  });

  it("hides inline and multi-line comments", () => {
    expect(render("a <!-- x --> b")).toBe("<p>a  b</p>");
    expect(render("a\n\n<!--\nhidden\n-->\n\nb")).toBe("<p>a</p>\n<p>b</p>");
  });

  it("keeps comments inside fenced, indented and inline code", () => {
    expect(render("```html\n<!-- keep -->\n```")).toContain("&lt;!-- keep --&gt;");
    expect(render("    <!-- keep -->")).toContain("&lt;!-- keep --&gt;");
    expect(render("use `<!-- x -->` here")).toContain("<code>&lt;!-- x --&gt;</code>");
  });
});
