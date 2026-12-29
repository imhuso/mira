/**
 * Core unified tool-use policy appended to every session's system prompt.
 */
export interface ToolPolicyOptions {
  readonly availableTools?: readonly string[];
  readonly readOnly?: boolean;
  readonly planState?: "off" | "planning" | "awaiting_approval" | "executing";
  readonly lang?: "zh" | "en";
}

export const CORE_TOOL_POLICY_HEADING = "# Tool policy";
export const CORE_TOOL_POLICY_HEADING_ZH = "# 工具使用规则";

const AVAILABLE_TOOLS_LINE_PREFIX_EN = "- Available tools in this session:";
const AVAILABLE_TOOLS_LINE_PREFIX_ZH = "- 本会话可用工具：";

export function hasCoreToolPolicyHeading(prompt: string): boolean {
  return (
    prompt.includes(CORE_TOOL_POLICY_HEADING) ||
    prompt.includes(CORE_TOOL_POLICY_HEADING_ZH)
  );
}

const WIDGET_POLICY_LINE =
  "- Visuals in replies: ```mermaid and ```svg fences render inline. When an interactive chart, calculator, or simulation explains something better than text, put a self-contained HTML fragment in a ```widget fence. It runs in a sandbox without network access: inline all CSS, JS, and data, load nothing from a CDN, and use the theme variables `--fg`, `--fg-muted`, `--bg`, `--surface`, `--border`, `--brand`, `--success`, `--warning`, `--danger`. A button may call `sendPrompt(\"...\")` to put a follow-up in the user's input box. Write pages and reports the user should keep as `.html` files instead; Mira previews them.";

export function buildCoreToolPolicy(options?: ToolPolicyOptions): string {
  const lang = options?.lang ?? "en";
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

  if (lang === "zh") {
    const lines: string[] = [CORE_TOOL_POLICY_HEADING_ZH];
    lines.push(
      "- 技能（skills）：任务与可用技能列表中某个技能的描述相符时，必须先用 `read` 读取其 `SKILL.md` 并严格按其流程执行，再开始行动；多个相符时都读。用户消息里已附带的技能正文无需重复读取。",
    );

    if (hasWriteTools) {
      lines.push(
        "- 优先使用专用工具，不要用 shell 替代：`read`（不用 cat/head/tail/sed -n/ls）、`grep`（不用 bash 跑 grep/rg）、`glob`（不用 bash 跑 find/fd）、`edit` / `write`（不用 sed -i、echo > 或 heredoc）。",
      );
    } else {
      lines.push(
        "- 优先使用只读专用工具：`read`、`grep`、`glob`（不要调用 shell 命令或写文件工具）。",
      );
    }

    if (hasBash) {
      lines.push(
        "- 仅在需要执行程序时使用 `bash`：构建、测试、git、包管理器与脚本。命令输出过大被落盘到 `proc://spill/<id>` 时，用 `read`（`proc://spill/<id>:100-200`）或 `grep` 按切片查看，不要重跑命令。",
      );
    } else {
      lines.push(
        "- 本会话中 `bash` 不可用。严禁调用 `bash` 或任何写入/命令执行工具，仅使用下方列出的本会话可用工具完成任务。",
      );
    }

    if ((readOnly || !hasBash) && uniqueTools && uniqueTools.length > 0) {
      lines.push(
        `${AVAILABLE_TOOLS_LINE_PREFIX_ZH}${uniqueTools.map((t) => `\`${t}\``).join("、")}。`,
      );
    }

    if (hasWriteTools) {
      lines.push(
        "- 修改前先定位：`read` 与 `grep` 均返回 `[path#TAG]` 头部和 `line:hash|text` 锚点，因此 `grep` 返回的行可直接用于 `edit`，无需重复 `read`。面对不熟悉的大文件时先用 `read` 的 `path:outline` 看结构，再读目标 `:start-end` 片段；多文件读取可用 `;` 批量合并（`a.ts:1-40;b.ts:10-30`）；上下文里已有且未变动的片段或用户消息已内联附带的图片附件不要重复 `read`。",
      );
    } else {
      lines.push(
        "- 面对不熟悉的大文件时先用 `read` 的 `path:outline` 看结构，再读目标 `:start-end` 片段；多文件读取可用 `;` 批量合并（`a.ts:1-40;b.ts:10-30`）；上下文里已有且未变动的片段或用户消息已内联附带的图片附件不要重复 `read`。",
      );
    }

    lines.push(
      hasBash
        ? "- 在同一轮内并行发起互不依赖的工具调用；不要为了省调用而把无关命令用 `&&` 串起来。"
        : "- 在同一轮内并行发起互不依赖的只读/检索工具调用。",
    );

    if (hasSelectModel) {
      lines.push(
        "- 会话处于自动模型模式时，可在会话初期用 `select_model`（`fast` | `default` | `strong`）或派发子代理用 `task`（`effort`: `lo` | `med` | `hi`）匹配复杂度；已积累较长上下文后不要为短期小步骤调用 `select_model` 降档切模，以免丢失提示缓存造成更高重算成本。",
      );
    }

    if (hasRemindMe) {
      lines.push(
        "- 需要等待 CI、部署、评审或外部结果时，调用 `remind_me`（`after`/`at`/`cron` + 自包含的 `prompt`）并结束本轮，到期后会话会自动被唤醒。禁止 `sleep`、循环轮询或长时间 `--watch`。",
      );
    }

    if (hasTodo) {
      lines.push(
        "- 多步骤任务用 `todo` 维护清单：任务有 3 步以上或用户列出多项要求时，开工第一轮就 `init`（用户的每一项单独列出）；每完成一步立即 `done` 并 `start` 下一步，与该轮实际操作同轮调用；中途发现的新事项用 `append` 补进，放弃的用 `drop`。清单仍有未完成项时不得宣称完成。",
      );
    }

    lines.push(
      "- 子代理与后台任务结果会通过会话收件箱自动送达；不要循环轮询 `read agent://` 或 `wait`。",
    );
    if (hasBrowser) {
      lines.push(
        "- 查资料与真实浏览器分工：检索信息、查文档、看新闻或读网页内容，一律用 `web_search` 找来源、`web_fetch` 读正文，**不要**为此开 `browser`。只有需要真实页面交互才用 `browser`：前端 UI/响应式验收、点击与表单流程、需要登录态的页面、截图取证、控制台/网络排错，或用户明确要求「用浏览器看」。本轮启动了本地服务需要验收时，委派专职 `browser` 子代理（目标 URL、Profile 与背景直接写入任务描述，因 `browser` 角色无 `read` 权限）。若子代理结论与交付信封中的宿主核验记录 `hostFacts` 冲突，一律以 `hostFacts` 为准。",
      );
    }
    lines.push(
      "- 通过 `read` 访问虚拟资源：跨会话搜索/记录（`session://search/<query>`、`session://list`、`session://<sessionId>[?turn=<n>]`）、Git 状态（`git://status`、`git://diff`、`git://show/<ref>:<path>`），以及启用时的 GitHub Issue/PR（`issue://<n>`、`pr://<n>[/files|/diff|/comments]`）。回复中引用其他 Mira 会话时使用 `[<会话标题>](mira://session/<sessionId>)` 格式。",
    );
    lines.push(
      "- 向用户提供由用户本人执行的 shell / CLI 命令时，放在 ```bash 代码块中（不要只写行内反引号），以便用户在对话界面一键点击运行。每次回复只给一个需要用户点击的代码块：能连续跑完的步骤用 `&&` 合成一条；后一步要看前一步结果、要等外部条件（如 PR 合并）或需要用户先确认的，只给当前这一步，说明做完后还有什么，并提示用户在运行按钮的下拉菜单选「执行并让 AI 继续」，看到结果后再给下一条。⛔ 不要一次列出多个有先后关系的代码块：各代码块互不等待，用户连续点击会同时执行。只有供用户任选其一的替代方案才可并列多个代码块，并写明只需选一个。",
    );
    if (!readOnly) lines.push(WIDGET_POLICY_LINE);
    if (options?.planState === "planning" || options?.planState === "awaiting_approval") {
      lines.push(
        "- 计划模式（只读）：当前处于计划阶段，禁止修改工作区文件或执行写类 shell 命令，仅可只读调研或派发只读调研子代理。使用 `plan_write` 将方案写入会话 `plan.md`（须含目标、现状证据、改动清单、风险、验证步骤、待决问题六段），完成后调用 `exit_plan_mode` 提交用户审批。",
      );
    } else if (options?.planState === "executing") {
      lines.push(
        "- 计划执行期：严格按已批准方案执行；若需改动清单之外的文件，先用 `plan_write` 更新计划再动手。每完成一项立即更新 `todo`，回合结束报告逐项对照计划待办。",
      );
    } else if (toolSet?.has("enter_plan_mode")) {
      lines.push(
        "- 计划模式：遇到跨多文件、架构复杂或高风险任务时，可调用 `enter_plan_mode` 建议用户先进入计划模式对齐方案（需用户确认后生效，模型不可自行解锁写权限）。",
      );
    }

    return lines.join("\n");
  }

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
      `${AVAILABLE_TOOLS_LINE_PREFIX_EN} ${uniqueTools.map((t) => `\`${t}\``).join(", ")}.`,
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
      "- Research vs. real browser: for looking things up, reading docs/news, or extracting page content, use `web_search` to find sources and `web_fetch` to read them; do **not** open `browser` for that. Use `browser` only when a real page interaction is needed: front-end UI/responsive verification, click and form flows, pages behind a sign-in, screenshot evidence, console/network debugging, or when the user explicitly asks to look in a browser. To verify a local dev server you started, delegate to the `browser` subagent role (put target URL, profile, and context in the task prompt since `browser` has no `read` tool). If the subagent's prose conflicts with `hostFacts`, always trust `hostFacts`.",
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
  lang?: "zh" | "en",
): string {
  const uniqueTools = Array.from(
    new Set(availableTools.map((t) => t.trim()).filter((t) => t.length > 0)),
  );
  if (uniqueTools.length === 0) return prompt;
  const isZh =
    lang === "zh" ||
    (lang === undefined && prompt.includes(CORE_TOOL_POLICY_HEADING_ZH));
  const line = isZh
    ? `${AVAILABLE_TOOLS_LINE_PREFIX_ZH}${uniqueTools.map((t) => `\`${t}\``).join("、")}。`
    : `${AVAILABLE_TOOLS_LINE_PREFIX_EN} ${uniqueTools.map((t) => `\`${t}\``).join(", ")}.`;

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

export const CORE_TOOL_POLICY = buildCoreToolPolicy({ lang: "en" });
