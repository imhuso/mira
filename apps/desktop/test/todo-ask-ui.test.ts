import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TodoBar } from "../src/components/composer/TodoBar.tsx";
import {
  AskFormCard,
  buildAskSubmissionAnswers,
  CUSTOM_OPTION_SENTINEL,
  isAskFieldValid,
  type AskFieldSpec,
} from "../src/components/stream/AskFormCard.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { extractAskDisplay } from "../src/lib/ask-display.ts";

describe("WP-4 TodoBar and AskFormCard", () => {
  it("renders TodoBar with active highlight and progress counter", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(TodoBar, {
          isWorking: true,
          items: [
            { id: "1", text: "Read architecture", status: "done", phase: "Prep" },
            { id: "2", text: "Build todo bar", status: "active", phase: "UI" },
            { id: "3", text: "Run tests", status: "pending" },
          ],
        }),
      ),
    );
    expect(html).toContain("session-todo-bar");
    expect(html).toContain("Build todo bar");
    expect(html).toContain("1/3");
    expect(html).toContain('data-todo-status="active"');
    expect(html).toContain("status-arc-spin");
    // Motion only plays on real transitions, never on mount.
    expect(html).not.toContain("ui-check-stroke");
    expect(html).not.toContain("todo-item-enter");
    // One segment per task, coloured by status.
    expect(html).toContain('data-todo-seg="done"');
    expect(html).toContain('data-todo-seg="active"');
    expect(html).toContain('data-todo-seg="pending"');
  });

  it("renders TodoBar all-done state, excludes dropped items from effective total, and shows clear/edit actions", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(TodoBar, {
          variant: "docked",
          items: [
            { id: "1", text: "Task one", status: "done", phase: "Prep" },
            { id: "2", text: "Task two", status: "done", phase: "Prep" },
            { id: "3", text: "Skipped task", status: "dropped" },
          ],
          onToggle: () => {},
          onEditText: () => {},
          onClear: () => {},
          onRemove: () => {},
        }),
      ),
    );
    expect(html).toContain('data-all-done="true"');
    expect(html).toContain('data-variant="docked"');
    expect(html).toContain("2/2");
    // Dropped tasks never occupy a progress segment.
    expect(html).not.toContain('data-todo-seg="dropped"');
    expect(html).toContain("Clear task list");
    expect(html).toContain("Edit task");
    // Deduplicated phase heading renders once for consecutive items sharing a phase
    expect(html.split(">Prep<").length - 1).toBe(1);
  });

  it("renders stepped AskFormCard with numbered options, custom input, and strips scripts/styles from HTML", () => {
    const html = renderToStaticMarkup(
      createElement(AskFormCard, {
        request: {
          askId: "ask_1",
          sessionId: "s1",
          title: "Release options",
          html: "<p>Pick target</p><script>alert(1)</script><style>body{}</style>",
          fields: [
            {
              name: "env",
              label: "Env",
              type: "single",
              required: true,
              options: [
                { value: "prod", label: "Prod" },
                { value: "staging", label: "Staging" },
              ],
            },
            {
              name: "flags",
              label: "Flags",
              type: "multi",
              options: [{ value: "dry", label: "Dry run" }],
            },
            { name: "note", label: "Note", type: "text", placeholder: "Optional" },
          ],
        },
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );

    expect(html).toContain("Release options");
    expect(html).toContain("<p>Pick target</p>");
    expect(html).not.toContain("alert(1)");
    expect(html).not.toContain("body{}");
    // Stepped navigation shows 1 / 3 and only renders step 1 initially
    expect(html).toContain("ask-step-nav");
    expect(html).toContain("1 / 3");
    expect(html).toContain("Prod");
    expect(html).toContain("Staging");
    expect(html).toContain("ask-custom-input");
    expect(html).not.toContain("Dry run");
  });

  it("renders cards deck field with custom input when single step", () => {
    const html = renderToStaticMarkup(
      createElement(AskFormCard, {
        request: {
          askId: "ask_cards",
          sessionId: "s1",
          fields: [
            {
              name: "preset",
              label: "Preset",
              type: "cards",
              options: [
                { value: "fast", label: "Fast", description: "Quick deploy" },
                { value: "safe", label: "Safe", description: "Canary rollout" },
              ],
            },
          ],
        },
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );

    expect(html).toContain("1 / 2");
    expect(html).toContain("Fast");
    expect(html).toContain("ask-custom-input");
  });

  it("constrains height, scrolls long description/html independently, and prevents pre/code horizontal overflow", () => {
    const longHtml = [
      "<h3>Release Summary v0.18.16</h3>",
      "<p>Includes <b>42 lines</b> of release notes and verification artifacts.</p>",
      "<ul>",
      ...Array.from(
        { length: 24 },
        (_, i) =>
          `<li>Item ${i + 1}: commit <code>${"a1b2c3d4e5f6".repeat(4)}_${i}</code> updated <code>apps/desktop/src/components/stream/AskFormCard.tsx</code></li>`,
      ),
      "</ul>",
      "<pre><code>bun run release --version 0.18.16 --notes 'very-long-command-line-argument-without-spaces-for-overflow-regression-check'</code></pre>",
      "<p>Line 1<br>Line 2</p>",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(AskFormCard, {
        request: {
          askId: "ask_long_release",
          sessionId: "s1",
          title: "确认发布 v0.18.16",
          description:
            "请仔细核对本次发版变更摘要与产物哈希值：sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          html: longHtml,
          fields: [
            {
              name: "confirm",
              label: "确认发布",
              type: "single",
              required: true,
              options: [
                { value: "yes", label: "立即发布" },
                { value: "draft", label: "仅创建草稿" },
                { value: "dry", label: "演练检查" },
                { value: "cancel", label: "暂不发布" },
              ],
            },
            {
              name: "channel",
              label: "发布渠道",
              type: "single",
              options: [
                { value: "stable", label: "正式版" },
                { value: "beta", label: "测试版" },
              ],
            },
            {
              name: "notify",
              label: "通知方式",
              type: "single",
              options: [
                { value: "all", label: "全员通知" },
                { value: "silent", label: "静默发布" },
              ],
            },
          ],
        },
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );

    // Card root constrains overall height to viewport and uses flex column layout
    expect(html).toMatch(
      /data-testid="ask-form-card"[^>]*class="[^"]*flex[^"]*max-h-\[min\(75vh,640px\)\][^"]*min-w-0[^"]*flex-col[^"]*overflow-hidden/,
    );
    // Header and footer remain pinned (shrink-0) so title and actions are never pushed out of view
    expect(html).toMatch(/data-testid="ask-form-header"[^>]*class="[^"]*shrink-0/);
    expect(html).toMatch(/data-testid="ask-form-footer"[^>]*class="[^"]*shrink-0/);
    // Description / HTML details scroll independently within a bounded region
    expect(html).toMatch(
      /data-testid="ask-form-details"[^>]*class="[^"]*min-w-0[^"]*overflow-y-auto[^"]*overscroll-contain[^"]*max-h-\[min\(36vh,260px\)\]/,
    );
    // Sanitized HTML container prevents horizontal overflow for <pre> and long <code>
    expect(html).toMatch(
      /data-testid="ask-form-html"[^>]*class="[^"]*min-w-0[^"]*max-w-full[^"]*overflow-x-hidden[^"]*\[&amp;_pre\]:max-w-full[^"]*\[&amp;_pre\]:overflow-x-auto/,
    );
    // Question body is also independently scrollable when options exceed remaining space
    expect(html).toMatch(
      /data-testid="ask-form-body"[^>]*class="[^"]*min-h-0[^"]*flex-1[^"]*overflow-y-auto/,
    );
    // Long HTML content and stepped controls render intact
    expect(html).toContain("<h3>Release Summary v0.18.16</h3>");
    expect(html).toContain("<pre><code>bun run release");
    expect(html).toContain("1 / 3");
    expect(html).toContain("立即发布");
  });

  it("omits ask-form-details container when neither description nor html is provided", () => {
    const html = renderToStaticMarkup(
      createElement(AskFormCard, {
        request: {
          askId: "ask_minimal",
          sessionId: "s1",
          fields: [{ name: "note", label: "Note", type: "text" }],
        },
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );

    expect(html).not.toContain('data-testid="ask-form-details"');
  });

  it("hides custom input when allowCustom is explicitly false", () => {
    const html = renderToStaticMarkup(
      createElement(AskFormCard, {
        request: {
          askId: "ask_no_custom",
          sessionId: "s1",
          fields: [
            {
              name: "confirm",
              label: "Proceed?",
              type: "single",
              allowCustom: false,
              options: [
                { value: "yes", label: "Yes" },
                { value: "no", label: "No" },
              ],
            },
          ],
        },
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );

    expect(html).toContain("Yes");
    expect(html).not.toContain("ask-custom-input");
  });

  it("builds submission answers and validates custom responses for single, multi, and cards", () => {
    const fields: AskFieldSpec[] = [
      {
        name: "plan",
        label: "Plan",
        type: "single",
        required: true,
        options: [{ value: "a", label: "Plan A" }],
      },
      {
        name: "scopes",
        label: "Scopes",
        type: "multi",
        required: true,
        options: [
          { value: "cat", label: "Category" },
          { value: "home", label: "Home" },
        ],
      },
      {
        name: "deck",
        label: "Deck",
        type: "cards",
        options: [{ value: "fast", label: "Fast" }],
      },
    ];

    expect(isAskFieldValid(fields[0]!, CUSTOM_OPTION_SENTINEL, "   ")).toBe(false);
    expect(isAskFieldValid(fields[0]!, CUSTOM_OPTION_SENTINEL, "Custom plan")).toBe(true);
    expect(isAskFieldValid(fields[1]!, [CUSTOM_OPTION_SENTINEL], "")).toBe(false);
    expect(isAskFieldValid(fields[1]!, [CUSTOM_OPTION_SENTINEL], "Extra page")).toBe(true);

    const answers = buildAskSubmissionAnswers(
      fields,
      {
        plan: CUSTOM_OPTION_SENTINEL,
        scopes: ["cat", CUSTOM_OPTION_SENTINEL],
        deck: CUSTOM_OPTION_SENTINEL,
      },
      {
        plan: "  Hybrid video + GIF  ",
        scopes: "  Search page  ",
        deck: "Custom deck",
      },
    );

    expect(answers).toEqual({
      plan: "Hybrid video + GIF",
      scopes: ["cat", "Search page"],
      deck: "Custom deck",
    });
  });

  it("classifies ask results superseded by a new user message separately from plain cancel and timeout", () => {
    const input = { title: "Pick option", fields: [{ name: "opt", label: "Opt", type: "text" }] };
    expect(
      extractAskDisplay(
        input,
        JSON.stringify({
          cancelled: true,
          unanswered: true,
          reason: "user_sent_new_message",
          note: "User sent a new message",
        }),
      )?.status,
    ).toBe("superseded");
    expect(extractAskDisplay(input, JSON.stringify({ cancelled: true }))?.status).toBe("cancelled");
    expect(
      extractAskDisplay(input, JSON.stringify({ cancelled: true, timedOut: true }))?.status,
    ).toBe("timedOut");
  });
});
