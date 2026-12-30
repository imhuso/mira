export const SESSION_EVENT_TOPIC = "session.event";
export const SESSION_UPDATED_TOPIC = "session.updated";
export const SESSION_APPROVAL_RESOLVED_TOPIC = "session.approval.resolved";
/** The user themselves allowed a pending request from an app or chat surface. */
export const SESSION_APPROVAL_USER_ALLOWED_TOPIC = "session.approval.userAllowed";
export const SESSION_MOVED_TOPIC = "session.moved";
export const SESSION_RECAP_UPDATED_TOPIC = "session.recap.updated";
export const SESSION_PROMPT_SUGGESTION_UPDATED_TOPIC =
  "session.promptSuggestion.updated";
export const SESSION_USER_PROMPT_TOPIC = "session.user_prompt";
export const SESSION_CHECKPOINT_TOPIC = "session.checkpoint";
export const SESSION_ROLLED_BACK_TOPIC = "session.rolled_back";
export const SESSION_ROLLBACK_UNDONE_TOPIC = "session.rollback_undone";
export const SESSION_QUEUE_UPDATED_TOPIC = "session.queue_updated";
export const SESSION_COMPACTED_TOPIC = "session.compacted";
export const SESSION_SHAKEN_TOPIC = "session.shaken";
export const SESSION_ACTIVITY_TOPIC = "session.activity";
export const SESSION_ACTIVITY_CHANGED_TOPIC = "session.activity.changed";
export const SESSION_OUTCOME_CHANGED_TOPIC = "session.outcome.changed";
export const SESSION_DELIVERY_CHANGED_TOPIC = "session.delivery.changed";
export const SESSION_NOTE_UPDATED_TOPIC = "session.note.updated";
export const SESSION_SHELL_STARTED_TOPIC = "session.shell.started";
export const SESSION_SHELL_OUTPUT_TOPIC = "session.shell.output";
export const SESSION_SHELL_FINISHED_TOPIC = "session.shell.finished";
export const SESSION_SHELL_UPDATED_TOPIC = "session.shell.updated";
export const SESSION_WORK_STOPPED_TOPIC = "session.work_stopped";

export interface SessionWorkStoppedPayload {
  readonly sessionId: string;
  readonly scope: "all" | "targets";
  readonly stoppedAgentIds: readonly string[];
  readonly stoppedJobIds: readonly string[];
}

export interface WorkStoppedInboxFilterItem {
  readonly kind: string;
  readonly sourceId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface WorkStoppedPostStopInput {
  readonly sessionId: string;
  readonly scope: "all" | "targets";
  readonly stoppedAgentIds: readonly string[];
  readonly stoppedJobIds: readonly string[];
  readonly inbox?: {
    dropPendingByFilter(
      sessionId: string,
      predicate: (item: WorkStoppedInboxFilterItem) => boolean,
    ): Promise<number>;
  };
  readonly emitEvent: (topic: string, payload: SessionWorkStoppedPayload) => void;
}

/**
 * Shared post-stop cleanup used by both `stop_work` and full `session.abort`
 * (`cascade: true, jobs: true`): silently drops pending inbox items belonging
 * to the stopped work (plus root-level wake notices when `scope === "all"`)
 * and emits `session.work_stopped`.
 */
export async function finalizeStoppedWork(
  input: WorkStoppedPostStopInput,
): Promise<SessionWorkStoppedPayload> {
  const { sessionId, scope, stoppedAgentIds, stoppedJobIds, inbox, emitEvent } = input;
  const stoppedAgentIdSet = new Set(stoppedAgentIds);
  const stoppedJobIdSet = new Set(stoppedJobIds);
  const isAll = scope === "all";

  if (inbox && sessionId !== "default") {
    await inbox.dropPendingByFilter(sessionId, (item) => {
      if (
        stoppedAgentIdSet.has(item.sourceId) ||
        stoppedJobIdSet.has(item.sourceId)
      ) {
        return true;
      }
      const payloadAgentId =
        typeof item.payload.agentId === "string"
          ? item.payload.agentId
          : undefined;
      if (payloadAgentId && stoppedAgentIdSet.has(payloadAgentId)) {
        return true;
      }
      for (const id of stoppedAgentIdSet) {
        if (
          item.sourceId === `verifier-terminated:${id}` ||
          item.sourceId === `worktree:${id}`
        ) {
          return true;
        }
      }
      if (item.kind === "system.notice") {
        if (isAll) {
          if (
            item.sourceId === "stalled-waiters" ||
            item.sourceId === "core-recovery" ||
            item.sourceId.startsWith("silence:")
          ) {
            return true;
          }
        } else if (item.sourceId === "stalled-waiters") {
          const notice = item.payload.notice as
            | { readonly agents?: ReadonlyArray<{ readonly id?: unknown }> }
            | undefined;
          const listed = Array.isArray(notice?.agents)
            ? notice.agents
                .map((a) => (typeof a?.id === "string" ? a.id : ""))
                .filter(Boolean)
            : [];
          if (
            listed.length > 0 &&
            listed.every((id) => stoppedAgentIdSet.has(id))
          ) {
            return true;
          }
        }
      }
      return false;
    });
  }

  const eventPayload: SessionWorkStoppedPayload = {
    sessionId,
    scope,
    stoppedAgentIds: [...stoppedAgentIdSet],
    stoppedJobIds: [...stoppedJobIdSet],
  };
  emitEvent(SESSION_WORK_STOPPED_TOPIC, eventPayload);
  return eventPayload;
}

export const INTERRUPTED_TOOL_ERROR = "SESSION_INTERRUPTED";
export const DEFAULT_CONTINUE_PROMPT =
  "Continue from where you left off. Check the current state and complete the remaining steps.";
export const DEFAULT_CONTINUE_PROMPT_ZH =
  "继续刚才未完成的工作，先检查当前状态并完成剩余步骤。";

export const PROMPT_SUGGESTION_SYSTEM_PROMPT = [
  "Predict the single most likely next short prompt the human user will send to the coding assistant after this turn.",
  "Rules:",
  "1. Write strictly from the USER's perspective as a direct imperative or question (e.g. 'Run the tests', 'Commit these changes', '运行测试验证一下', '帮我提交代码'). NEVER write in the assistant's voice.",
  "2. Match the user's language (Chinese if the user wrote Chinese, English if English).",
  "3. Output ONLY one concise line (max 80 characters). No quotes, no bullets, no numbering, no markdown, no explanation.",
  "4. If there is no clear next step, output exactly NONE.",
].join("\n");

export const DEFAULT_TITLE_SYSTEM_PROMPT = [
  "Generate a concise, descriptive title for this coding assistant session based on the user's request.",
  "Rules:",
  "1. Match the user's primary language (e.g. Chinese if the user wrote Chinese, English if English).",
  "2. Keep it short and scannable: about 6-18 Chinese characters or 3-7 English words (max 64 characters).",
  "3. Focus on the concrete task, problem, or topic; omit greetings, filler words, and polite phrases.",
  "4. Output ONLY the single-line title text. No quotes, no markdown, no bullets, no trailing period, and no prefix like 'Title:'.",
].join("\n");

/**
 * Note: SessionService binds a worktree matching `suggestedBranch`, or one it can prove the
 * session created (see `detectAgentCreatedWorktree`): it appeared at a path named in the
 * session's own command, or its directory / branch names one of its Issue numbers. The
 * example command below must therefore keep the literal target path.
 */
export function buildAgentWorktreeInstruction(worktree: {
  readonly repoRoot: string;
  readonly projectWorktreeDir: string;
  readonly suggestedBranch?: string;
}): string {
  const suggested = worktree.suggestedBranch?.trim();
  const branchExample = suggested || "mira/<task-slug>";
  return [
    "<mira_worktree_instruction>",
    "Worktree isolation mode is enabled for this session. The git worktree has NOT been created yet — you (the Agent) must create it.",
    `Main repository root: ${worktree.repoRoot}`,
    `Project worktree parent directory: ${worktree.projectWorktreeDir}`,
    ...(suggested
      ? [
          `Suggested branch / slug (unless project rules specify otherwise): ${suggested}`,
        ]
      : []),
    "",
    "Rules you must follow:",
    `1. Do NOT modify files, stage changes, or switch branches inside the main checkout (${worktree.repoRoot}).`,
    `2. Before making any code changes (at the start of your work), create a new isolated git worktree inside "${worktree.projectWorktreeDir}/<task-slug>" with a concise branch name derived from the user's task (following project rules if any), for example:`,
    `   mkdir -p "${worktree.projectWorktreeDir}" && git -C "${worktree.repoRoot}" worktree add -b "${branchExample}" "${worktree.projectWorktreeDir}/<task-slug>" HEAD`,
    `3. Perform all subsequent file reads, edits, builds, tests, and git commands inside that newly created worktree directory ("${worktree.projectWorktreeDir}/<task-slug>").`,
    "</mira_worktree_instruction>",
  ].join("\n");
}

export function parseLeadRouterJsonDecision(
  rawText: string,
  candidateCount: number,
): { readonly index: number; readonly reason?: string } | null {
  if (!rawText || candidateCount <= 0) return null;
  const trimmed = rawText.trim();
  const fenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const braceStart = fenced.indexOf("{");
  const braceEnd = fenced.lastIndexOf("}");
  const jsonSlice =
    braceStart >= 0 && braceEnd > braceStart
      ? fenced.slice(braceStart, braceEnd + 1)
      : fenced;
  try {
    const parsed = JSON.parse(jsonSlice) as {
      index?: unknown;
      reason?: unknown;
    };
    const idx =
      typeof parsed.index === "number"
        ? parsed.index
        : typeof parsed.index === "string"
          ? Number.parseInt(parsed.index, 10)
          : Number.NaN;
    if (Number.isInteger(idx) && idx >= 0 && idx < candidateCount) {
      const reason =
        typeof parsed.reason === "string" && parsed.reason.trim().length > 0
          ? parsed.reason.trim().slice(0, 80)
          : undefined;
      return { index: idx, ...(reason ? { reason } : {}) };
    }
  } catch {
    // Fall back to leading integer match (e.g. "1" or "1: complex task")
  }
  const numMatch = /^(\d{1,2})\b(?:\s*[:：-]\s*(.+))?/.exec(fenced);
  if (numMatch) {
    const idx = Number.parseInt(numMatch[1]!, 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < candidateCount) {
      const reason = numMatch[2]?.trim().slice(0, 80);
      return { index: idx, ...(reason ? { reason } : {}) };
    }
  }
  return null;
}

export function sanitizePromptSuggestion(raw: string): string | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  let text = lines[0]!;
  // Strip common list/prefix wrappers or surrounding quotes/backticks.
  text = text
    .replace(
      /^(?:[-*•>]\s+|\d+[.)]\s+|(?:next|suggestion|建议|下一步)[:：]\s*)/i,
      "",
    )
    .replace(/^["'`「『“]+|["'`」』”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return null;
  if (/^(?:none|null|n\/a|无|没有)$/i.test(text)) return null;
  if (text.length > 140) {
    text = text.slice(0, 140).trim();
  }
  return text.length > 0 ? text : null;
}

export function sanitizeGeneratedTitle(raw: string): string | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  let text = lines[0]!;
  text = text
    .replace(/^(?:[-*•>#]+\s+|\d+[.)]\s+)/, "")
    .replace(/^(?:(?:session\s+)?title|标题|会话标题)[:：]\s*/i, "")
    .replace(/[。.;；]+$/, "")
    .replace(/^["'`「『“*#]+|["'`」』”*]+$/g, "")
    .replace(/[。.;；]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return null;
  if (text.length > 64) {
    text = text.slice(0, 64).trim();
  }
  return text.length > 0 ? text : null;
}

const SUBAGENT_SCHEMA_MARKER =
  "\n\n# Required Output Schema\n\nDeliver `yield.data` (or your final JSON output) strictly matching this schema:\n```json\n";
const SUBAGENT_TASK_HEADER = "# Task\n\n";
const SUBAGENT_INSTANCE_HEADER = "# Agent Instance\n\n";
const SUBAGENT_CONTEXT_HEADER = "# Context\n\n";
const SUBAGENT_CONTEXT_TASK_SEP = "\n\n# Task\n\n";
const SUBAGENT_SOLUTION_SPACE_SEP = "\n\n# Solution Space\n\n";

/**
 * Strips the synthetic `# Agent Instance` / `# Context` / `# Task` / `# Solution Space` /
 * `# Required Output Schema` envelope produced by `formatSubagentAssignmentPrompt`
 * so legacy persisted subagent user turns render only the clean task assignment.
 */
export function stripSubagentAssignmentBoilerplate(raw: string): string {
  if (!raw.includes("# Task")) return raw;
  const normalized = raw.includes("\r\n") ? raw.replace(/\r\n/g, "\n") : raw;
  if (!normalized.includes(SUBAGENT_TASK_HEADER)) return raw;

  let body = normalized.trimEnd();
  let matchedEnvelope = false;

  const schemaIdx = body.lastIndexOf(SUBAGENT_SCHEMA_MARKER);
  if (schemaIdx >= 0 && body.endsWith("```")) {
    const jsonStart = schemaIdx + SUBAGENT_SCHEMA_MARKER.length;
    const closingFence = body.indexOf("\n```", jsonStart);
    if (closingFence === body.length - 4) {
      body = body.slice(0, schemaIdx);
      matchedEnvelope = true;
    }
  }

  let afterTask: string | undefined;
  if (body.startsWith(SUBAGENT_TASK_HEADER)) {
    afterTask = body.slice(SUBAGENT_TASK_HEADER.length);
  } else if (
    body.startsWith(SUBAGENT_CONTEXT_HEADER) ||
    body.startsWith(SUBAGENT_INSTANCE_HEADER)
  ) {
    const leadHeaderLen = body.startsWith(SUBAGENT_INSTANCE_HEADER)
      ? SUBAGENT_INSTANCE_HEADER.length
      : SUBAGENT_CONTEXT_HEADER.length;
    const taskSepIdx = body.indexOf(SUBAGENT_CONTEXT_TASK_SEP, leadHeaderLen);
    if (taskSepIdx >= 0) {
      afterTask = body.slice(taskSepIdx + SUBAGENT_CONTEXT_TASK_SEP.length);
      matchedEnvelope = true;
    }
  }

  if (afterTask === undefined) {
    return raw;
  }

  const solIdx = afterTask.indexOf(SUBAGENT_SOLUTION_SPACE_SEP);
  if (solIdx >= 0) {
    afterTask = afterTask.slice(0, solIdx);
    matchedEnvelope = true;
  }

  if (!matchedEnvelope) {
    return raw;
  }

  const cleaned = afterTask.trim();
  return cleaned.length > 0 ? cleaned : raw;
}

export const READ_ONLY_TOOL_NAMES: readonly string[] = [
  "read",
  "grep",
  "glob",
  "lsp",
  "web_search",
  "todo",
  "wait",
  "yield",
  "ask",
];

const SUBAGENT_MAIN_ONLY_TOOLS = new Set([
  "team_mode",
  "stop_work",
  "unattended_mode",
  "unattended_log",
  "automation",
  "report_outcome",
  "set_session_note",
  "mcp_sign_in",
  "select_model",
  "issue_claim",
  "github_issue_overlap",
]);

const SUBAGENT_EXPLICIT_ONLY_TOOLS = new Set([
  "retain",
  "reflect",
  "recall",
]);

const MECHANICAL_ROLE_EXCLUDED_TOOLS = new Set([
  "browser",
  "debug",
  "eval",
  "web_search",
  "todo",
]);

const BACKEND_CODER_EXCLUDED_TOOLS = new Set(["browser", "debug"]);

const OPS_ROLE_EXCLUDED_TOOLS = new Set([
  "browser",
  "debug",
  "lsp",
  "ast_edit",
]);

/**
 * Determines whether a tool should be excluded from a subagent's tool surface.
 */
export function isToolExcludedForSubagentRole(
  toolName: string,
  options: {
    readonly roleName?: string;
    readonly canSpawn: boolean;
    readonly allowedTools?: ReadonlySet<string>;
  },
): boolean {
  if (toolName === "task" || toolName === "wait") {
    return !options.canSpawn;
  }
  if (SUBAGENT_MAIN_ONLY_TOOLS.has(toolName)) {
    return !options.allowedTools?.has(toolName);
  }
  if (SUBAGENT_EXPLICIT_ONLY_TOOLS.has(toolName)) {
    return !options.allowedTools?.has(toolName);
  }
  if (options.allowedTools) {
    return false;
  }
  const role = options.roleName?.trim().toLowerCase() ?? "";
  if (!role) return false;
  if (
    role === "chore" ||
    role.startsWith("chore-") ||
    role === "sonic" ||
    role.startsWith("sonic-")
  ) {
    return MECHANICAL_ROLE_EXCLUDED_TOOLS.has(toolName);
  }
  if (
    (role === "coder" || role.startsWith("coder-")) &&
    !role.includes("-ui")
  ) {
    return BACKEND_CODER_EXCLUDED_TOOLS.has(toolName);
  }
  if (role === "ops" || role.startsWith("ops-")) {
    return OPS_ROLE_EXCLUDED_TOOLS.has(toolName);
  }
  if (role === "qa" || role.startsWith("qa-")) {
    return toolName === "debug";
  }
  return false;
}

export interface RoleSummaryDescriptorLike {
  readonly name: string;
  readonly description: string;
  readonly modelDescription?: string;
  readonly readOnly?: boolean;
  readonly blocking?: boolean;
  readonly tools?: readonly string[];
  readonly disabled?: boolean;
  readonly error?: string;
  readonly forbiddenByGuard?: boolean;
}

function summarizeRoleDescription(raw: string, maxChars = 76): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const sentenceMatch = /^(.+?[。！？!?]|.+?\.(?=\s|$))/.exec(normalized);
  const firstSentence = (sentenceMatch ? sentenceMatch[1]! : normalized).trim();
  if (firstSentence.length <= maxChars) {
    return firstSentence;
  }
  return `${firstSentence.slice(0, maxChars - 1).trimEnd()}…`;
}

function isDefaultReadOnlyToolList(tools: readonly string[]): boolean {
  if (tools.length !== READ_ONLY_TOOL_NAMES.length) return false;
  return tools.every((t, idx) => t === READ_ONLY_TOOL_NAMES[idx]);
}

export function formatAvailableRolesDescription(
  roles: readonly RoleSummaryDescriptorLike[],
  allowedSpawns?: readonly string[] | "*",
): string {
  const spawnSet =
    Array.isArray(allowedSpawns) && allowedSpawns.length > 0
      ? new Set(allowedSpawns)
      : undefined;
  const active = roles.filter(
    (r) =>
      !r.disabled &&
      !r.error &&
      !r.forbiddenByGuard &&
      (!spawnSet || spawnSet.has(r.name)),
  );
  if (active.length === 0) return "";
  const lines = active.map((r) => {
    const flags: string[] = [];
    if (r.readOnly) flags.push("read-only: no bash, no workspace writes");
    if (r.blocking) flags.push("blocking");
    if (
      r.tools &&
      r.tools.length > 0 &&
      !(r.readOnly && isDefaultReadOnlyToolList(r.tools))
    ) {
      flags.push(`tools: ${r.tools.join(",")}`);
    }
    const tag = flags.length > 0 ? ` [${flags.join("; ")}]` : "";
    return `- \`${r.name}\`${tag}: ${summarizeRoleDescription(r.modelDescription ?? r.description)}`;
  });
  return `\n\nAvailable roles:\n${lines.join("\n")}`;
}

/**
 * Native CLI bridge models (`native-<cli>/...`) run their own tool loop inside the
 * vendor CLI; Mira's tools are never invoked. Sessions served by such a model must
 * not be held to tool-dependent contracts (team dispatch, report_outcome, verdicts).
 */
export function isToolLessServedModel(
  model?: { readonly id?: string } | null,
): boolean {
  const id = model?.id?.trim();
  return Boolean(id && id.startsWith("native-"));
}
