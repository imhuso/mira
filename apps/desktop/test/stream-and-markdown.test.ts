import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { MarkdownContent } from "../src/components/MarkdownContent.tsx";
import { MessageBody } from "../src/components/MessageStream.tsx";
import {
  formatRelativeTurnTime,
  USER_COLLAPSE_MAX_HEIGHT,
  USER_EXPANDED_MAX_HEIGHT,
} from "../src/components/stream/MessageBody.tsx";
import { RollbackConfirmDialog } from "../src/components/stream/RollbackConfirmDialog.tsx";
import { ToolDetailView } from "../src/components/stream/ToolDetailView.tsx";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import { stripSubagentPromptBoilerplate } from "../src/lib/prompt-display.ts";
import { reconstructFromHistoryEvents } from "../src/store/session/stream-reducers.ts";
import { parseApprovalInfo } from "../src/lib/approval-display.ts";
import { highlightCodeLines } from "../src/lib/code-highlighter.ts";
import {
  onComposerDraftRequest,
  requestComposerDraft,
} from "../src/lib/composer-focus.ts";
import {
  healStreamingMarkdown,
  matchCalloutPrefix,
  parseFenceInfo,
} from "../src/lib/markdown-utils.ts";
import {
  buildCompactPatch,
  classifyTool,
  computeTurnFileStats,
  extractToolOutput,
  formatDuration,
  shortenWorkspacePath,
  stripAnsi,
  summarizeToolTarget,
} from "../src/lib/tool-display.ts";
import {
  resetSessionStore,
  useSessionStore,
} from "../src/store/session-store.ts";

describe("markdown-utils & code-highlighter", () => {
  it("heals incomplete streaming markdown without mutating completed content", () => {
    const rawFence = "Here is code:\n```ts\nconst x = 1;";
    expect(healStreamingMarkdown(rawFence, false)).toBe(rawFence);
    expect(healStreamingMarkdown(rawFence, true)).toBe(
      "Here is code:\n```ts\nconst x = 1;\n```",
    );

    // Unclosed inline code
    expect(healStreamingMarkdown("Check `reconcile(", true)).toBe(
      "Check `reconcile(`",
    );
    // Dangling opening tick with no text yet is hidden
    expect(healStreamingMarkdown("Check `", true)).toBe("Check ");

    // Trailing incomplete link hides raw partial URL mid-stream
    expect(
      healStreamingMarkdown("See [architecture](https://example.com/pa", true),
    ).toBe("See architecture");

    // Does NOT speculatively close `**` (prevents 600 <-> 400 font-weight jitter on globs/math)
    expect(healStreamingMarkdown("Glob **/src/*.ts", true)).toBe(
      "Glob **/src/*.ts",
    );
  });

  it("parses fence language aliases, file paths, and GitHub callout prefixes", () => {
    expect(parseFenceInfo("language-ts:src/kernel.ts")).toEqual({
      rawLang: "ts",
      displayLang: "ts",
      grammar: "typescript",
      filePath: "src/kernel.ts",
    });
    expect(parseFenceInfo("language-rs")).toEqual({
      rawLang: "rs",
      displayLang: "rs",
      grammar: "rust",
    });
    expect(matchCalloutPrefix("[!WARNING]\nWatch out")).toEqual({
      kind: "warning",
      restFirstText: "Watch out",
    });
  });

  it("highlights TypeScript code into dual-theme Shiki tokens via JS engine", async () => {
    const lines = await highlightCodeLines("const answer: number = 42;", "typescript");
    expect(lines).not.toBeNull();
    expect(lines!.length).toBe(1);
    const joined = lines![0]!.map((t) => t.content).join("");
    expect(joined).toBe("const answer: number = 42;");
    expect(lines![0]!.some((t) => Boolean(t.darkColor && t.lightColor))).toBe(true);
  });

  it("renders GitHub callouts, GFM tables, task lists, and streaming prose marker", () => {
    const md = [
      "> [!IMPORTANT]",
      "> Never bypass runtime-api.",
      "",
      "- [x] Check types",
      "- [ ] Push branch",
      "",
      "| Layer | Package |",
      "|---|---|",
      "| L2 | runtime-api |",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(MarkdownContent, { content: md, streaming: true }),
    );
    expect(html).toContain('data-streaming="true"');
    expect(html).toContain("Important");
    expect(html).toContain("Never bypass runtime-api.");
    expect(html).toContain('role="checkbox"');
    expect(html).toContain("<table>");
  });

  it("defers rendering collapsed ThinkingBlock markdown until expanded", () => {
    const html = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "m-think",
          role: "assistant",
          text: "Final answer",
          thinking: "SUPER_SECRET_COLLAPSED_THOUGHT_PAYLOAD",
          toolCalls: [],
          changedFiles: [],
          segments: [
            {
              kind: "thinking",
              id: "seg-t1",
              text: "SUPER_SECRET_COLLAPSED_THOUGHT_PAYLOAD",
              startedAt: 1000,
              endedAt: 2500,
            },
            {
              kind: "text",
              id: "seg-x1",
              text: "Final answer",
            },
          ],
          status: "done",
          timestamp: 2500,
        },
        textSizeClass: "text-[14px]",
      }),
    );
    expect(html).toContain("Final answer");
    // Collapsed thinking block must not mount/parse its markdown until opened
    expect(html).not.toContain("SUPER_SECRET_COLLAPSED_THOUGHT_PAYLOAD");
  });
});

describe("tool-display helpers", () => {
  it("classifies built-in and MCP tools and shortens workspace paths", () => {
    expect(classifyTool("read")).toEqual({ kind: "read", displayName: "read" });
    expect(classifyTool("mcp__playwright__browser_click")).toEqual({
      kind: "mcp",
      serverName: "playwright",
      displayName: "browser_click",
    });

    expect(
      shortenWorkspacePath(
        "/Users/me/mira/packages/kernel/src/kernel.ts",
        "/Users/me/mira",
      ),
    ).toBe("packages/kernel/src/kernel.ts");

    expect(
      summarizeToolTarget(
        "read",
        { path: "/Users/me/mira/src/App.tsx", offset: 10, limit: 30 },
        "/Users/me/mira",
      ),
    ).toBe("src/App.tsx:10–39");

    expect(
      summarizeToolTarget(
        "bash",
        { command: 'cd "/Users/me/mira" && bun run test' },
        "/Users/me/mira",
      ),
    ).toBe("bun run test");
  });

  it("unwraps MCP/PI content arrays, strips ANSI sequences, and computes inline edit patches", () => {
    expect(stripAnsi("\x1b[32m✓\x1b[0m 12 passed")).toBe("✓ 12 passed");

    const extracted = extractToolOutput({
      content: [{ type: "text", text: "\x1b[32mPASS\x1b[0m src/index.test.ts\n" }],
      details: { exitCode: 0 },
    });
    expect(extracted).toEqual({
      kind: "text",
      text: "PASS src/index.test.ts",
      lineCount: 1,
      exitCode: 0,
    });

    // Suppresses redundant `{ ok: true }` on edit tool
    expect(extractToolOutput({ ok: true }, "edit").kind).toBe("empty");

    const patch = buildCompactPatch("const a = 1;\nconst b = 2;", "const a = 1;\nconst b = 3;\nconst c = 4;");
    expect(patch.deletions).toBe(1);
    expect(patch.additions).toBe(2);
    expect(formatDuration(840)).toBe("840ms");
    expect(formatDuration(2450)).toBe("2.5s");
  });
});

describe("chronological message segments & rich stream rendering", () => {
  beforeEach(() => {
    resetSessionStore();
  });

  it("preserves interleaved text -> tools -> text chronological order and file diff stats", () => {
    const store = useSessionStore.getState();

    store.handleUiEvent({
      topic: "session.event",
      timestamp: 100,
      payload: {
        sessionId: "s-chrono",
        event: { type: "thinking.delta", text: "Checking file..." },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 200,
      payload: {
        sessionId: "s-chrono",
        event: { type: "text.delta", text: "First I will edit kernel.ts." },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 300,
      payload: {
        sessionId: "s-chrono",
        event: {
          type: "tool.start",
          id: "tc-edit",
          name: "edit",
          input: {
            path: "packages/kernel/src/kernel.ts",
            oldText: "return run();",
            newText: "await lock();\nreturn run();",
          },
        },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 450,
      payload: {
        sessionId: "s-chrono",
        event: { type: "tool.end", id: "tc-edit", output: { ok: true } },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 460,
      payload: {
        sessionId: "s-chrono",
        event: { type: "file.changed", path: "packages/kernel/src/kernel.ts" },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 500,
      payload: {
        sessionId: "s-chrono",
        event: { type: "text.delta", text: "Edit complete and verified." },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 600,
      payload: {
        sessionId: "s-chrono",
        event: { type: "turn.end", reason: "done" },
      },
    });

    const msg = useSessionStore.getState().messagesBySession["s-chrono"]?.[0]!;
    expect(msg.segments?.map((s) => s.kind)).toEqual([
      "thinking",
      "text",
      "tools",
      "text",
    ]);
    expect(msg.text).toBe(
      "First I will edit kernel.ts.\n\nEdit complete and verified.",
    );

    const stats = computeTurnFileStats(msg.toolCalls);
    expect(stats.get("packages/kernel/src/kernel.ts")).toEqual({
      additions: 1,
      deletions: 0,
    });

    const html = renderToStaticMarkup(
      createElement(MessageBody, {
        message: msg,
        textSizeClass: "text-[14.5px]",
        cwd: "/Users/me/mira",
      }),
    );

    // Pre-tool text appears BEFORE the tool group, and post-tool text appears AFTER!
    const idxIntro = html.indexOf("First I will edit kernel.ts.");
    const idxTool = html.indexOf("aria-expanded", idxIntro);
    const idxOutro = html.indexOf("Edit complete and verified.");
    expect(idxIntro).toBeGreaterThan(-1);
    expect(idxTool).toBeGreaterThan(idxIntro);
    expect(idxOutro).toBeGreaterThan(idxTool);
    // Changed file card includes +1 addition stat
    expect(html).toContain("+1");
  });

  it("humanizes raw errors and keeps the raw stack only behind a collapsed Details button", () => {
    const html = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "err-1",
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "error",
          error:
            "Connection refused (127.0.0.1:8787)\n    at Socket.connect (node:net:100)\n    at Client.send (client.ts:42)",
          timestamp: 1000,
        },
        textSizeClass: "text-[14.5px]",
      }),
    );

    expect(html).toContain("Network error. Check your connection and try again");
    expect(html).toContain("Details");
    // Raw text and stack frames are hidden until expanded
    expect(html).not.toContain("Connection refused (127.0.0.1:8787)");
    expect(html).not.toContain("at Socket.connect");
  });

  it("parses approval intent, inline diff, and high/sensitive risk levels without leaking internal envelope fields", () => {
    const highRiskBash = parseApprovalInfo(
      "bash",
      {
        toolCallId: "tc-99",
        toolName: "bash",
        mode: "default",
        input: { command: "rm -rf dist && git reset --hard HEAD~1" },
      },
      "/Users/me/mira",
    );
    expect(highRiskBash.risk).toBe("high");
    expect(highRiskBash.bashCommand).toBe(
      "rm -rf dist && git reset --hard HEAD~1",
    );
    expect(highRiskBash.fallbackDetailText).toBeNull();

    const outsideEdit = parseApprovalInfo(
      "write",
      {
        toolCallId: "tc-100",
        toolName: "write",
        mode: "auto",
        input: { path: "/etc/hosts", content: "127.0.0.1 local.test\n" },
      },
      "/Users/me/mira",
    );
    expect(outsideEdit.risk).toBe("sensitive");
    expect(outsideEdit.editInfo?.additions).toBe(1);
  });

  it("tracks background session approvals in session-store, renders inline approval cards, and expires stale approvals on turn.end", () => {
    const store = useSessionStore.getState();

    // User is on EmptyHome (activeSessionId === null) while background session s-bg requests approval
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 100,
      payload: {
        sessionId: "s-bg",
        event: { type: "text.delta", text: "Preparing to update config:" },
      },
    });
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 200,
      payload: {
        sessionId: "s-bg",
        event: {
          type: "approval.request",
          id: "req-1",
          action: "edit",
          detail: {
            toolCallId: "req-1",
            toolName: "edit",
            mode: "default",
            input: {
              path: "/Users/me/mira/src/config.ts",
              oldText: "const timeout = 1000;",
              newText: "const timeout = 5000;",
            },
          },
        },
      },
    });

    const midState = useSessionStore.getState();
    const bgApprovals = midState.approvalsBySession["s-bg"] ?? [];
    expect(bgApprovals).toHaveLength(1);
    expect(bgApprovals[0]?.status).toBe("pending");

    const bgMsg = midState.messagesBySession["s-bg"]?.[0]!;
    // Approval does not fragment ChatMessage.segments, keeping consecutive ToolGroups unified
    expect(bgMsg.segments?.map((s) => s.kind)).toEqual(["text"]);

    // Render pending ApprovalCard with 1-click "Allow session", diff preview, and no internal envelope fields
    const pendingHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: bgMsg,
        textSizeClass: "text-[14.5px]",
        cwd: "/Users/me/mira",
        approvals: bgApprovals,
        onDecideApproval: () => {},
      }),
    );
    expect(pendingHtml).toContain("Edit file");
    expect(pendingHtml).toContain("src/config.ts");
    expect(pendingHtml).toContain("const timeout = 5000;");
    expect(pendingHtml).toContain("Allow session");
    expect(pendingHtml).toContain("Instruct");
    expect(pendingHtml).not.toContain("toolCallId");

    // Turn ends (or approval resolves) -> disappears cleanly with zero leftover grey rows
    store.handleUiEvent({
      topic: "session.event",
      timestamp: 300,
      payload: {
        sessionId: "s-bg",
        event: { type: "turn.end", reason: "aborted" },
      },
    });
    const afterApprovals =
      useSessionStore.getState().approvalsBySession["s-bg"] ?? [];
    expect(afterApprovals[0]?.status).toBe("expired");

    const resolvedHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: useSessionStore.getState().messagesBySession["s-bg"]?.[0]!,
        textSizeClass: "text-[14.5px]",
        cwd: "/Users/me/mira",
        approvals: afterApprovals,
        onDecideApproval: () => {},
      }),
    );
    expect(resolvedHtml).not.toContain("Edit file");
  });

  it("replaces assistant refresh button with user-turn checkpoint rollback and restores draft on rollback", () => {
    // 1. Completed assistant turn never renders a Retry/Refresh button even when isLastAssistant + onRetry are passed
    const doneAssistantHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "a-done",
          role: "assistant",
          text: "Implemented checkpoint support.",
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "done",
          timestamp: Date.now(),
        },
        textSizeClass: "text-[14px]",
        isLastAssistant: true,
        onRetry: () => {},
      }),
    );
    expect(doneAssistantHtml).not.toContain('aria-label="Retry"');
    expect(doneAssistantHtml).not.toContain('aria-label="重试"');

    // 2. User turn renders a direct rollback trigger (no in-place edit button or double-click edit)
    const userCheckpointProps = {
      message: {
        id: "u-ckpt",
        role: "user" as const,
        text: "Refactor the auth middleware",
        thinking: "",
        toolCalls: [],
        changedFiles: [],
        checkpoint: { turnIndex: 0, canRestoreFiles: true },
        status: "done" as const,
        timestamp: Date.now(),
      },
      textSizeClass: "text-[14px]",
      cwd: "/Users/me/mira",
      onRollback: () => {},
    };
    const userCheckpointHtml = renderToStaticMarkup(
      createElement(MessageBody, userCheckpointProps),
    );
    expect(userCheckpointHtml).toMatch(/aria-label="(Revert here|回滚到此处)"/);
    expect(userCheckpointHtml).not.toMatch(/aria-label="(Edit|编辑)"/);
    expect(userCheckpointHtml).not.toMatch(/aria-label="(More actions|更多)"/);
    expect(userCheckpointHtml).not.toContain("<textarea");

    // 2b. Rollback confirmation dialog shows turn count, preview, and optional file restore toggle (off by default)
    const confirmHtml = renderToStaticMarkup(
      createElement(RollbackConfirmDialog, {
        open: true,
        messagePreview: "Refactor the auth middleware",
        turnsFromHere: 2,
        changedFilesFromHere: 3,
        canRestoreFiles: true,
        onConfirm: () => {},
        onCancel: () => {},
      }),
    );
    expect(confirmHtml).toMatch(/Revert to here\?|回滚到此处？/);
    expect(confirmHtml).toContain("Refactor the auth middleware");
    expect(confirmHtml).toContain("3");
    expect(confirmHtml).toContain('aria-checked="false"');

    const confirmDefaultRestoreHtml = renderToStaticMarkup(
      createElement(RollbackConfirmDialog, {
        open: true,
        messagePreview: "Refactor the auth middleware",
        turnsFromHere: 1,
        changedFilesFromHere: 2,
        canRestoreFiles: true,
        defaultRestoreFiles: true,
        onConfirm: () => {},
        onCancel: () => {},
      }),
    );
    expect(confirmDefaultRestoreHtml).toContain('aria-checked="true"');

    const confirmNoFilesHtml = renderToStaticMarkup(
      createElement(RollbackConfirmDialog, {
        open: true,
        messagePreview: "Just a question",
        turnsFromHere: 1,
        changedFilesFromHere: 0,
        canRestoreFiles: true,
        onConfirm: () => {},
        onCancel: () => {},
      }),
    );
    expect(confirmNoFilesHtml).not.toContain('role="switch"');

    // 3. session.checkpoint + session.rolled_back UI events truncate messages cleanly & draft prefill works
    const store = useSessionStore.getState();
    useSessionStore.setState((s) => ({
      messagesBySession: {
        ...s.messagesBySession,
        "s-rb": [
          {
            id: "u0",
            role: "user",
            text: "Turn zero",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1,
          },
          {
            id: "a0",
            role: "assistant",
            text: "Reply zero",
            thinking: "",
            toolCalls: [],
            changedFiles: ["a.ts"],
            status: "done",
            timestamp: 2,
          },
          {
            id: "u1",
            role: "user",
            text: "Turn one",
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 3,
          },
          {
            id: "a1",
            role: "assistant",
            text: "Reply one",
            thinking: "",
            toolCalls: [],
            changedFiles: ["b.ts"],
            status: "done",
            timestamp: 4,
          },
        ],
      },
    }));

    store.handleUiEvent({
      topic: "session.checkpoint",
      timestamp: 5,
      payload: { sessionId: "s-rb", turnIndex: 1, canRestoreFiles: true },
    });
    expect(
      useSessionStore.getState().messagesBySession["s-rb"]?.[2]?.checkpoint,
    ).toEqual({ turnIndex: 1, canRestoreFiles: true });

    store.handleUiEvent({
      topic: "session.rolled_back",
      timestamp: 6,
      payload: {
        sessionId: "s-rb",
        turnIndex: 1,
        promptText: "Turn one",
        filesRestored: true,
      },
    });
    expect(
      useSessionStore.getState().messagesBySession["s-rb"]?.map((m) => m.id),
    ).toEqual(["u0", "a0"]);

    let receivedDraft = "";
    const unsubDraft = onComposerDraftRequest((d) => {
      receivedDraft = d;
    });
    requestComposerDraft("Turn one");
    unsubDraft();
    expect(receivedDraft).toBe("Turn one");

    // 4. Consecutive thinking + tools + thinking + tools collapse into a single unified work trace header
    const multiWorkHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "a-multi",
          role: "assistant",
          text: "All checks passed.",
          thinking: "Step 1\nStep 2",
          toolCalls: [
            {
              id: "t1",
              name: "read",
              input: { path: "src/a.ts" },
              status: "done",
              startedAt: 100,
              endedAt: 200,
            },
            {
              id: "t2",
              name: "bash",
              input: { command: "bun run test" },
              status: "done",
              startedAt: 300,
              endedAt: 800,
            },
          ],
          segments: [
            { kind: "thinking", id: "th-1", text: "Step 1", startedAt: 50, endedAt: 100 },
            { kind: "tools", id: "tg-1", toolIds: ["t1"] },
            { kind: "thinking", id: "th-2", text: "Step 2", startedAt: 200, endedAt: 300 },
            { kind: "tools", id: "tg-2", toolIds: ["t2"] },
            { kind: "text", id: "tx-1", text: "All checks passed." },
          ],
          changedFiles: [],
          status: "done",
          timestamp: Date.now(),
        },
        textSizeClass: "text-[14px]",
        cwd: "/Users/me/mira",
      }),
    );
    expect(multiWorkHtml).toMatch(/Ran 1 command · Read 1 file|运行 1 条命令 · 查看 1 个文件/);
    // Collapsed into a single trace toggle rather than two separate Thought process rows
    expect(multiWorkHtml).not.toMatch(/Thought process|思考过程/);
  });

  it("renders CJK bold around punctuation cleanly and keeps non-file links unclickable", () => {
    const md = [
      "**会话流 Markdown（[MarkdownContent.tsx](apps/desktop/src/components/MarkdownContent.tsx)）**：",
      "",
      "1. 但 [L141](#L141) 不是文件，而 [code-highlighter.ts:103](apps/desktop/src/lib/code-highlighter.ts:103) 是文件。",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(MarkdownContent, { content: md }),
    );

    // Bold around CJK + punctuation renders as <strong>, never literal "**"
    expect(html).toContain("<strong>");
    expect(html).not.toContain("**");

    // Relative file links become clickable file chips (<button>), while bare `#L141` is plain <span> (not <a>)
    expect(html).toContain("MarkdownContent.tsx");
    expect(html).toContain("code-highlighter.ts");
    expect(html).toContain("#L103");
    expect(html).not.toContain('href="#L141"');
    expect(html).toContain("<span>L141</span>");
  });

  it("collapses settled eval tools cleanly into ToolGroup header, summarizes eval/task/wait, hides 1ms thinking noise, and deduplicates tool error output", () => {
    expect(
      summarizeToolTarget(
        "eval",
        { code: "console.log(await sh('cd /repo && ls -la temp/2313'))" },
        "/repo",
      ),
    ).toBe("ls -la temp/2313");
    expect(
      summarizeToolTarget("task", {
        tasks: [
          { name: "编码-后端", agent: "coder" },
          { name: "编码-界面", agent: "coder-ui" },
        ],
      }),
    ).toBe("编码-后端, 编码-界面");
    expect(
      summarizeToolTarget(
        "wait",
        {},
        undefined,
        JSON.stringify({ id: "agent_1", name: "编码-界面", status: "idle" }),
      ),
    ).toBe("编码-界面");

    // Collapsed ToolGroup with failed bash + settled eval calls shows 1 header (no leaked settled EvalStepsCards)
    const collapsedGroupHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "a-evals",
          role: "assistant",
          text: "Checked status.",
          thinking: "Quick check",
          toolCalls: [
            {
              id: "tb-err",
              name: "bash",
              input: { command: "git status" },
              output: { content: [{ type: "text", text: "Tool bash not found" }] },
              error: "Tool bash not found",
              status: "error",
              startedAt: 100,
              endedAt: 105,
            },
            {
              id: "te-1",
              name: "eval",
              input: { code: "await sh('git status --short')", title: "检查状态" },
              output: "clean",
              steps: [{ id: "s1", label: "git status --short", status: "ok", elapsedMs: 12 }],
              status: "done",
              startedAt: 110,
              endedAt: 130,
            },
            {
              id: "te-2",
              name: "eval",
              input: { code: "await sh('ls -la')" },
              output: "ok",
              status: "done",
              startedAt: 140,
              endedAt: 160,
            },
          ],
          segments: [
            { kind: "thinking", id: "th-fast", text: "Quick check", startedAt: 100, endedAt: 101 },
            { kind: "tools", id: "tg-evals", toolIds: ["tb-err", "te-1", "te-2"] },
            { kind: "text", id: "tx-done", text: "Checked status." },
          ],
          changedFiles: [],
          status: "done",
          timestamp: 200,
        },
        textSizeClass: "text-[14px]",
      }),
    );
    expect(collapsedGroupHtml).toMatch(/Ran 3 commands|运行 3 条命令/);
    expect(collapsedGroupHtml).toMatch(/1 failed|1 失败/);
    // Settled eval cards do NOT leak outside the collapsed ToolGroup
    expect(collapsedGroupHtml).not.toContain('data-testid="eval-steps-card"');

    // ToolDetailView does NOT render duplicate "Tool bash not found" output + error box
    const errDetailHtml = renderToStaticMarkup(
      createElement(ToolDetailView, {
        tool: {
          id: "tb-err",
          name: "bash",
          input: { command: "git status" },
          output: { content: [{ type: "text", text: "Tool bash not found" }] },
          error: "Tool bash not found",
          status: "error",
        },
      }),
    );
    const occurrences = errDetailHtml.split("Tool bash not found").length - 1;
    expect(occurrences).toBe(1);

    // Thinking-only block with 1ms duration omits spurious "1ms" badge
    const fastThinkHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "a-fast-think",
          role: "assistant",
          text: "Done.",
          thinking: "Brief thought",
          toolCalls: [],
          segments: [
            { kind: "thinking", id: "th-fast", text: "Brief thought", startedAt: 1000, endedAt: 1001 },
            { kind: "text", id: "tx-1", text: "Done." },
          ],
          changedFiles: [],
          status: "done",
          timestamp: 1002,
        },
        textSizeClass: "text-[14px]",
      }),
    );
    expect(fastThinkHtml).not.toContain("1ms");
  });

  it("strips subagent # Task / # Required Output Schema boilerplate and enforces expanded prompt height cap", () => {
    expect(USER_COLLAPSE_MAX_HEIGHT).toBe(160);
    expect(USER_EXPANDED_MAX_HEIGHT).toBe(360);
    expect(USER_EXPANDED_MAX_HEIGHT).toBeGreaterThan(USER_COLLAPSE_MAX_HEIGHT);

    const wrappedSubagentPrompt = [
      "# Task",
      "",
      "# Target",
      "Delete obsolete publication.ts dead code.",
      "",
      "# Required Output Schema",
      "",
      "Deliver `yield.data` (or your final JSON output) strictly matching this schema:",
      "```json",
      '{\n  "properties": {\n    "summary": {\n      "type": "string"\n    }\n  }\n}',
      "```",
    ].join("\n");

    expect(stripSubagentPromptBoilerplate(wrappedSubagentPrompt)).toBe(
      "# Target\nDelete obsolete publication.ts dead code.",
    );

    const reconstructed = reconstructFromHistoryEvents("s-child", [
      {
        seq: 1,
        timestamp: 1000,
        type: "session.user_prompt",
        payload: { text: wrappedSubagentPrompt, checkpoint: { turnIndex: 0 } },
      },
    ]);
    expect(reconstructed.messages[0]?.text).toBe(
      "# Target\nDelete obsolete publication.ts dead code.",
    );

    const bubbleHtml = renderToStaticMarkup(
      createElement(MessageBody, {
        message: {
          id: "u-subagent-1",
          role: "user",
          text: wrappedSubagentPrompt,
          thinking: "",
          toolCalls: [],
          changedFiles: [],
          status: "done",
          timestamp: 1000,
        },
        textSizeClass: "text-[14px]",
      }),
    );
    expect(bubbleHtml).toContain("Delete obsolete publication.ts dead code.");
    expect(bubbleHtml).not.toContain("Required Output Schema");
    expect(bubbleHtml).not.toContain("yield.data");
    expect(bubbleHtml).toContain('data-testid="user-bubble-scroll"');
  });

  it("formats relative turn time without emitting 0 minutes ago between 45s and 59s", () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTurnTime(now - 10_000, "zh-CN", now, "刚刚")).toBe(
      "刚刚",
    );
    expect(formatRelativeTurnTime(now - 50_000, "zh-CN", now, "刚刚")).toBe(
      "刚刚",
    );
    expect(formatRelativeTurnTime(now - 59_000, "en", now, "just now")).toBe(
      "just now",
    );
    expect(formatRelativeTurnTime(now - 60_000, "zh-CN", now, "刚刚")).toBe(
      "1分钟前",
    );
    expect(formatRelativeTurnTime(now - 60_000, "en", now, "just now")).toBe(
      "1m ago",
    );
  });

  it("keeps a running edit to one summary line in compact mode", () => {
    const html = renderToStaticMarkup(
      createElement(ToolGroup, {
        cwd: "/repo",
        tools: [
          {
            id: "tc-edit-2",
            name: "edit",
            status: "running",
            input: {
              path: "/repo/src/second.ts",
              oldText: "const second = 1;",
              newText: "const second = 2;",
            },
          },
        ],
      }),
    );
    expect(html).toContain("second.ts");
    expect(html).not.toContain('data-open="true"');
    expect(html).not.toContain("const second = 2;");
  });
});
