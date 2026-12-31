/**
 * Core unified tool-use policy appended to every session's system prompt.
 */
export interface ToolPolicyOptions {
  readonly availableTools?: readonly string[];
  readonly readOnly?: boolean;
  readonly planState?: "off" | "planning" | "awaiting_approval" | "executing";
  /** @deprecated Tool policy is always generated in English. */
  readonly lang?: "zh" | "en";
}

export const CORE_TOOL_POLICY_HEADING = "# Tool policy";
/** @deprecated Legacy heading kept for compatibility with re-exports and persisted prompts. */
export const CORE_TOOL_POLICY_HEADING_ZH = "# 工具使用规则";

const AVAILABLE_TOOLS_LINE_PREFIX = "- Available tools in this session:";

export function hasCoreToolPolicyHeading(prompt: string): boolean {
  return (
    prompt.includes(CORE_TOOL_POLICY_HEADING) ||
    prompt.includes(CORE_TOOL_POLICY_HEADING_ZH)
  );
}

const WIDGET_POLICY_LINE =
  "- Visuals in replies: ```mermaid and ```svg fences render inline. When an interactive chart, calculator, or simulation explains something better than text, put a self-contained HTML fragment in a ```widget fence. It runs in a sandbox without network access: inline all CSS, JS, and data, load nothing from a CDN, and use the theme variables `--fg`, `--fg-muted`, `--bg`, `--surface`, `--border`, `--brand`, `--success`, `--warning`, `--danger`. A button may call `sendPrompt(\"...\")` to put a follow-up in the user's input box. Write pages and reports the user should keep as `.html` files instead; Mira previews them.";

export function buildCoreToolPolicy(options?: ToolPolicyOptions): string {
  const uniqueTools = options?.availableTools
    ? Array.from(
        new Set(
          options.availableTools
            .map((t) => t.trim())
            .filter((t) => t.length > 0),
        ),
      )
    : undefined;
  const toolSet = uniqueTools
    ? new Set(uniqueTools.map((t) => t.toLowerCase()))
    : undefined;
  const readOnly = options?.readOnly === true;
  const hasBash = !readOnly && (toolSet ? toolSet.has("bash") : true);
  const hasWriteTools =
    !readOnly && (toolSet ? toolSet.has("edit") || toolSet.has("write") : true);
  const hasSelectModel = toolSet
    ? toolSet.has("select_model") || toolSet.has("task")
    : true;
  const hasRemindMe = toolSet ? toolSet.has("remind_me") : true;
  const hasTodo = toolSet ? toolSet.has("todo") : true;
  const hasBrowser = toolSet ? toolSet.has("browser") || toolSet.has("task") : true;

  const lines: string[] = [CORE_TOOL_POLICY_HEADING];
  lines.push(
    "- Skills: when the task matches the description of a skill in the available skills list, you MUST first `read` its `SKILL.md` and follow its workflow before acting; read every matching skill. Skill content already attached in the user message need not be re-read.",
  );

  if (hasWriteTools) {
    lines.push(
      "- Always prefer dedicated tools over shell equivalents: `read` (never cat/head/tail/sed -n/ls), `grep` (never grep/rg in bash), `glob` (never find/fd in bash), `edit` / `write` (never sed -i, echo >, or heredocs).",
    );
  } else {
    lines.push(
      "- Always prefer dedicated read-only tools: `read`, `grep`, and `glob` (never shell commands or file-editing tools).",
    );
  }

  if (hasBash) {
    lines.push(
      "- Use `bash` only for running programs: builds, tests, git, package managers, and scripts. When large command output is spilled to `proc://spill/<id>`, inspect slices with `read` (`proc://spill/<id>:100-200`) or `grep` instead of re-running the command.",
    );
  } else {
    lines.push(
      "- `bash` is unavailable in this session. Do not call `bash` or any write/shell tool; accomplish the task strictly with the available tools listed for this session.",
    );
  }

  if ((readOnly || !hasBash) && uniqueTools && uniqueTools.length > 0) {
    lines.push(
      `${AVAILABLE_TOOLS_LINE_PREFIX} ${uniqueTools.map((t) => `\`${t}\``).join(", ")}.`,
    );
  }

  if (hasWriteTools) {
    lines.push(
      "- Inspect before editing: both `read` and `grep` return `[path#TAG]` headers and `line:hash|text` anchors, so lines returned by `grep` can be edited directly without a redundant `read`. For unfamiliar large files, use `read` with `path:outline` first, then read targeted `:start-end` slices. Batch multiple file reads with `;` (`a.ts:1-40;b.ts:10-30`). Do not re-read unchanged slices already in context or image attachments already delivered inline.",
    );
  } else {
    lines.push(
      "- For unfamiliar large files, use `read` with `path:outline` first, then read targeted `:start-end` slices. Batch multiple file reads with `;` (`a.ts:1-40;b.ts:10-30`). Do not re-read unchanged slices already in context or image attachments already delivered inline.",
    );
  }

  lines.push(
    hasBash
      ? "- Batch independent tool calls in parallel in a single turn; do not chain unrelated commands with `&&` just to save calls."
      : "- Batch independent read/search tool calls in parallel in a single turn.",
  );

  if (hasSelectModel) {
    lines.push(
      "- When the session is in Auto model mode, use `select_model` (`fast` | `default` | `strong`) early in a conversation or `task` (`effort`: `lo` | `med` | `hi`) for subagents; once substantial context is cached, avoid mid-session `select_model` downgrades for minor steps since switching models discards the prompt cache.",
    );
  }

  if (hasRemindMe) {
    lines.push(
      "- Waiting on CI, a deploy, a review, or any external result? Call `remind_me` (`after`/`at`/`cron` + a self-contained `prompt`) and end your turn — the session is woken with that prompt when due. Never `sleep`, poll in a loop, or `--watch` for more than a few seconds.",
    );
  }

  if (hasTodo) {
    lines.push(
      "- Track multi-step work with `todo`: for 3+ steps or several user-listed asks, `init` on your first turn (each user ask its own item); `done` each step as soon as it finishes and `start` the next, in the same turn as the real work; `append` newly found work, `drop` abandoned items. Never claim completion while items remain open.",
    );
  }

  lines.push(
    "- Subagent and background job results are delivered automatically via the session inbox; do not poll `read agent://` or `wait` in a loop. Never use `sleep` to poll or wait: run the command in the foreground with a larger bash `timeout` (max 600s), or use bash with `notify` regex or a `ready` probe.",
  );
  if (hasBash) {
    lines.push(
      "- Never run unconstrained recursive scans on `/`, `~`, `$HOME`, `/Users`, or `~/Library` (e.g. `find /`, `grep -r /`, `ls -R ~`): they can hang and trigger repeated macOS privacy prompts. Use `glob`/`grep` scoped to the workspace or a specific subdirectory, add `-maxdepth 2`, or on macOS use `mdfind -name \"<file>\"`. Non-service background bash jobs are terminated after 30 minutes.",
    );
  }
  if (hasBrowser) {
    lines.push(
      "- Research vs. real browser: for looking things up, reading docs/news, or extracting page content, use `web_search` to find sources and `web_fetch` to read them; do **not** open `browser` for that. Use `browser` only when a real page interaction is needed: front-end UI/responsive verification, click and form flows, pages behind a sign-in, screenshot evidence, console/network debugging, or when the user explicitly asks to look in a browser. Delegate longer browser flows, including verifying a local dev server you started, to the `browser` subagent role (put target URL, profile, and context in the task prompt since `browser` has no `read` tool). If the subagent's prose conflicts with `hostFacts`, always trust `hostFacts`.",
    );
  }
  lines.push(
    "- Virtual resources via `read`: cross-session search/transcripts (`session://search/<query>`, `session://list`, `session://<sessionId>[?turn=<n>]`), Git state (`git://status`, `git://diff`, `git://show/<ref>:<path>`), and GitHub issues/PRs when enabled (`issue://<n>`, `pr://<n>[/files|/diff|/comments]`). When referencing another Mira session in your reply, format it as `[<session title>](mira://session/<sessionId>)`.",
  );
  lines.push(
    "- Runnable commands for the user: whenever giving the user a shell or CLI command to run themselves, put it in a fenced ```bash code block (never only inline backticks) so they can run it with one click in chat. Give only one block to click per reply: join steps that can run straight through with `&&`; when a later step depends on an earlier result, an external condition (such as a PR being merged), or the user's confirmation, give only the current step, say what comes after it, suggest \"Run & Continue with AI\" from the run button's menu, and give the next command once you have seen the result. Never list several order-dependent blocks at once: blocks do not wait for each other, so clicking them in a row runs them concurrently. Several blocks are fine only for alternatives where the user picks one; say so explicitly.",
  );
  if (!readOnly) lines.push(WIDGET_POLICY_LINE);
  if (options?.planState === "planning" || options?.planState === "awaiting_approval") {
    lines.push(
      "- Plan Mode (read-only): workspace edits and mutating shell commands are disabled; only read-only inspection and read-only research subagents are allowed. Write the structured proposal to `plan.md` via `plan_write` (Goal, Current Evidence, Changes, Risks, Verification Steps, Open Questions), then call `exit_plan_mode` for user approval.",
    );
  } else if (options?.planState === "executing") {
    lines.push(
      "- Plan execution: follow the approved plan; before modifying any file outside the change list, update `plan.md` via `plan_write` first. Update `todo` items as you go and reconcile your final turn report against the plan todos.",
    );
  } else if (toolSet?.has("enter_plan_mode")) {
    lines.push(
      "- Plan Mode: for complex, multi-file, or risky tasks, call `enter_plan_mode` to suggest entering read-only Plan Mode first (requires user confirmation).",
    );
  }

  return lines.join("\n");
}

export function syncAvailableToolsInPolicyPrompt(
  prompt: string,
  availableTools: readonly string[],
  _lang?: "zh" | "en",
): string {
  const uniqueTools = Array.from(
    new Set(availableTools.map((t) => t.trim()).filter((t) => t.length > 0)),
  );
  if (uniqueTools.length === 0) return prompt;
  const line = `${AVAILABLE_TOOLS_LINE_PREFIX} ${uniqueTools.map((t) => `\`${t}\``).join(", ")}.`;

  const existingEnRe = /^- Available tools in this session:.*$/m;
  if (existingEnRe.test(prompt)) {
    return prompt.replace(existingEnRe, line);
  }
  const existingZhRe = /^- 本会话可用工具：.*$/m;
  if (existingZhRe.test(prompt)) {
    return prompt.replace(existingZhRe, line);
  }
  const bashEnRe = /^- `bash` is unavailable in this session\..*$/m;
  if (bashEnRe.test(prompt)) {
    return prompt.replace(bashEnRe, (match) => `${match}\n${line}`);
  }
  const bashZhRe = /^- 本会话中 `bash` 不可用。.*$/m;
  if (bashZhRe.test(prompt)) {
    return prompt.replace(bashZhRe, (match) => `${match}\n${line}`);
  }
  return `${prompt}\n\n${line}`;
}

export const CORE_TOOL_POLICY = buildCoreToolPolicy();
