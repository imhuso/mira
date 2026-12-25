import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EvalStepsCard,
} from "../src/components/stream/EvalStepsCard.tsx";
import type { ToolCallItem } from "../src/store/session-store.ts";

describe("EvalStepsCard UI rendering", () => {
  it("highlights the active running step with ▶ and dims inactive steps", () => {
    const tool: ToolCallItem = {
      id: "tc-run-1",
      name: "bash",
      input: { command: "echo s1 && sleep 1 && echo s2" },
      status: "running",
      startedAt: Date.now() - 500,
      currentStepId: "l2",
      steps: [
        { id: "l1", label: "echo s1", status: "ok", elapsedMs: 4 },
        { id: "l2", label: "sleep 1", status: "running" },
        { id: "l3", label: "echo s2", status: "pending" },
      ],
    };

    const html = renderToStaticMarkup(createElement(EvalStepsCard, { tool }));
    expect(html).toContain("▶");
    expect(html).toContain('data-step-id="l2"');
    expect(html).toContain('data-step-active="true"');
    expect(html).toContain("opacity-50");
    // No blank placeholder output pane when steps exist and no output has arrived yet
    expect(html).not.toContain(">…</pre>");
  });

  it("pauses timer and hides output placeholder when awaiting approval", () => {
    const tool: ToolCallItem = {
      id: "tc-wait-1",
      name: "eval",
      input: { lang: "python", code: 'sh("head -60 README.md")' },
      status: "running",
      startedAt: Date.now() - 150_000,
    };

    const html = renderToStaticMarkup(
      createElement(EvalStepsCard, { tool, awaitingApproval: true }),
    );
    expect(html).toContain('data-testid="eval-awaiting-approval"');
    expect(html).not.toContain("execute ·");
    expect(html).not.toContain(">…</pre>");
    // Compact code preview is visible even before execution starts
    expect(html).toContain("head -60 README.md");
  });

  it("auto-sizes short output without fixed h-36 and hides expand button for 1-line output", () => {
    const shortTool: ToolCallItem = {
      id: "tc-short-1",
      name: "eval",
      input: { code: "return 42" },
      output: "42",
      status: "done",
      startedAt: 1000,
      endedAt: 1045,
    };
    const shortHtml = renderToStaticMarkup(
      createElement(EvalStepsCard, { tool: shortTool }),
    );
    expect(shortHtml).toContain("max-h-[180px]");
    expect(shortHtml).not.toContain("h-36");
    expect(shortHtml).toContain("return 42");
    expect(shortHtml).not.toContain('data-testid="eval-output-expand"');
    expect(shortHtml).toContain('data-open="false"');
    // Settled footer omits timeout cap (/ 60s)
    expect(shortHtml).not.toContain("/ 60s");

    // Long (>8 lines) output renders expand toggle with line count
    const longOutput = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n");
    const longTool: ToolCallItem = {
      ...shortTool,
      id: "tc-long-1",
      output: longOutput,
    };
    const longHtml = renderToStaticMarkup(
      createElement(EvalStepsCard, { tool: longTool }),
    );
    expect(longHtml).toContain('aria-expanded="false"');
    expect(longHtml).toContain("12");
  });

  it("renders embedded mode directly without duplicate outer toggle header and unwraps sh() summary", () => {
    const tool: ToolCallItem = {
      id: "tc-emb-1",
      name: "eval",
      input: { code: "console.log(await sh('git status --short'))" },
      output: "M src/index.ts",
      steps: [{ id: "s1", label: "git status --short", status: "ok", elapsedMs: 18 }],
      status: "done",
      startedAt: 1000,
      endedAt: 1020,
    };

    const standaloneHtml = renderToStaticMarkup(createElement(EvalStepsCard, { tool }));
    expect(standaloneHtml).toContain("git status --short");
    expect(standaloneHtml).toContain('aria-expanded="false"');

    const embeddedHtml = renderToStaticMarkup(
      createElement(EvalStepsCard, { tool, embedded: true }),
    );
    expect(embeddedHtml).toContain('data-embedded="true"');
    expect(embeddedHtml).toContain('data-open="true"');
    expect(embeddedHtml).not.toContain('aria-expanded="false"');
    expect(embeddedHtml).toContain("M src/index.ts");
  });
});
