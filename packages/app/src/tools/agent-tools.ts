import type { Kernel } from "@mira/kernel";
import {
  AGENT_FAILURE_REASONS,
  isAgentFailureReason,
  type AgentFailureReason,
} from "@mira/store-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import {
  AGENT_CAPABILITY_NAMES,
  parseAgentCapabilities,
} from "../agent-capabilities.ts";
import type { AgentService, SpawnTaskSpec } from "../agent-service.ts";
import {
  isMisplacedVerdictData,
  MISPLACED_VERDICT_ERROR,
  relaxOutputSchemaForVerdictChannel,
} from "../agent-verdict.ts";
import { readTeamParityConfig } from "../parity-config.ts";
import {
  isAgentIsolationInfo,
} from "../agent-isolation.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { RoleDescriptor, RoleRegistry } from "../role-registry.ts";
import type { SessionInboxService } from "../session-inbox.ts";
import {
  finalizeStoppedWork,
  formatAvailableRolesDescription,
} from "../session/session-helpers.ts";
export { formatAvailableRolesDescription };
import type { SessionService } from "../session-service.ts";
import type { BashJobManager } from "./bash-tool.ts";
import { serializeYieldText } from "../yield-delivery.ts";

export const CORE_AGENT_TOOLS_PROVIDER_ID = "mira.core.agent-tools";

export interface YieldSchemaValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Extracts structured JSON from a string `yield.data` payload when a subagent
 * (or a CLI-bridged model whose final text reply is wrapped into `{ data: text }`)
 * returns serialized JSON or a fenced `json` block while `outputSchema` expects
 * structured data.
 */
export function tryParseStructuredYieldString(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to fenced block extraction
    }
  }

  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const candidate = fencedMatches[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Ignore invalid JSON block and try earlier fenced blocks
    }
  }

  return undefined;
}

/**
 * Lightweight validator supporting both JSON Schema (`type`, `required`, `properties`,
 * `items`, `enum`) and JTD (`properties`, `optionalProperties`, `elements`, `type`).
 */
export function validateYieldSchema(
  data: unknown,
  schema: Readonly<Record<string, unknown>>,
  pathPrefix = "$",
): YieldSchemaValidationResult {
  const errors: string[] = [];

  const check = (
    value: unknown,
    node: Readonly<Record<string, unknown>>,
    loc: string,
  ): void => {
    // Enum constraint
    if (Array.isArray(node.enum)) {
      if (!node.enum.includes(value)) {
        errors.push(`${loc}: value must be one of [${node.enum.map(String).join(", ")}]`);
      }
      return;
    }

    // JTD / JSON Schema primitive or container type
    const declaredType = typeof node.type === "string" ? node.type : undefined;
    if (declaredType) {
      if (declaredType === "string" && typeof value !== "string") {
        errors.push(`${loc}: expected string, got ${typeof value}`);
        return;
      }
      if (
        (declaredType === "number" ||
          declaredType === "float64" ||
          declaredType === "float32") &&
        typeof value !== "number"
      ) {
        errors.push(`${loc}: expected number, got ${typeof value}`);
        return;
      }
      if (
        (declaredType === "integer" ||
          declaredType === "int32" ||
          declaredType === "uint32") &&
        (typeof value !== "number" || !Number.isInteger(value))
      ) {
        errors.push(`${loc}: expected integer`);
        return;
      }
      if (declaredType === "boolean" && typeof value !== "boolean") {
        errors.push(`${loc}: expected boolean, got ${typeof value}`);
        return;
      }
      if (declaredType === "array" && !Array.isArray(value)) {
        errors.push(`${loc}: expected array`);
        return;
      }
      if (declaredType === "object" && !isPlainObject(value)) {
        errors.push(`${loc}: expected object`);
        return;
      }
    }

    // Array items (JSON Schema `items` or JTD `elements`)
    const itemSchema = isPlainObject(node.items)
      ? node.items
      : isPlainObject(node.elements)
        ? node.elements
        : undefined;
    if (itemSchema) {
      if (!Array.isArray(value)) {
        errors.push(`${loc}: expected array`);
        return;
      }
      for (let i = 0; i < value.length; i++) {
        check(value[i], itemSchema, `${loc}[${i}]`);
      }
      return;
    }

    // Object properties (JSON Schema `properties` + `required`, or JTD `properties` + `optionalProperties`)
    const hasProps = isPlainObject(node.properties);
    const hasOptProps = isPlainObject(node.optionalProperties);
    const hasRequired = Array.isArray(node.required);

    if (hasProps || hasOptProps || hasRequired) {
      if (!isPlainObject(value)) {
        errors.push(`${loc}: expected object`);
        return;
      }

      // JSON Schema style: `required: [...]`
      if (hasRequired) {
        for (const reqKey of node.required as unknown[]) {
          if (typeof reqKey === "string" && !(reqKey in value)) {
            errors.push(`${loc}.${reqKey}: missing required field`);
          }
        }
      } else if (hasProps && !declaredType) {
        // JTD style: every key in `properties` is required when `required` array is absent
        for (const reqKey of Object.keys(node.properties as Record<string, unknown>)) {
          if (!(reqKey in value)) {
            errors.push(`${loc}.${reqKey}: missing required field`);
          }
        }
      }

      if (hasProps) {
        for (const [k, propSchema] of Object.entries(
          node.properties as Record<string, unknown>,
        )) {
          if (k in value && isPlainObject(propSchema)) {
            check(value[k], propSchema, `${loc}.${k}`);
          }
        }
      }

      if (hasOptProps) {
        for (const [k, propSchema] of Object.entries(
          node.optionalProperties as Record<string, unknown>,
        )) {
          if (k in value && isPlainObject(propSchema)) {
            check(value[k], propSchema, `${loc}.${k}`);
          }
        }
      }
    }
  };

  check(data, schema, pathPrefix);
  return { valid: errors.length === 0, errors };
}

export function buildTaskToolDefinition(
  roles: readonly RoleDescriptor[] = [],
  options: { readonly perCallModel?: boolean } = {},
): ToolDefinition {
  return {
    name: "task",
    description:
      "Dispatch concurrent subagents via `tasks[]` with optional shared `context`. Declare `capabilities` (`write`/`exec`/`network`/`browser`) when required so Core verifies role tools before creation. Read-only roles (e.g. reviewer, scout) have no bash/shell and cannot write workspace files (including temp/* reports); assign tasks needing shell commands (such as git diff) or file writes to a writable role (e.g. task, qa, coder). Non-blocking roles return immediately and deliver results via session inbox (do not poll)." +
      formatAvailableRolesDescription(roles),
    inputSchema: {
      type: "object",
      properties: {
        context: {
          type: "string",
          description: "Shared # Goal / # Contract context.",
        },
        tasks: {
          type: "array",
          items: {
            type: "object",
            required: ["task", "name"],
            properties: {
              agent: { type: "string", description: "Role name." },
              name: {
                type: "string",
                description:
                  "Required. Chinese 「角色-描述」, <=32 chars, e.g. 编码-门禁修复 / 评审-退款入账 / 检索-鉴权流程. Keep it short: no issue/PR numbers (the UI already shows them), no spaces or # ? / % .",
              },
              thread: {
                type: "string",
                description:
                  "Optional outcome thread id from `team://plan` (`threads[].id`, e.g. `backend`, `logs`) to bind this teammate directly to that outcome thread.",
              },
              task: { type: "string", description: "Task instructions." },
              solutionSpace: { type: "string" },
              effort: {
                type: "string",
                enum: ["lo", "med", "hi", "low", "medium", "high"],
              },
              ...(options.perCallModel
                ? { model: { type: "string", description: "Approved model override." } }
                : {}),
              isolated: {
                type: "boolean",
                description:
                  "Use isolated git worktree. If omitted in a strictly protected main checkout, writable roles are auto-isolated; pass false to opt out.",
              },
              reviews: {
                type: "array",
                items: { type: "string" },
                description:
                  "Optional peer agent names or IDs that this reviewer/QA inspects (enables direct-fix loop via agent://<author>/fix).",
              },
              capabilities: {
                type: "array",
                items: { type: "string", enum: [...AGENT_CAPABILITY_NAMES] },
                description:
                  "Optional capabilities required from the target role (`write`, `exec`, `network`, `browser`). Verified against the role's actual tools before creating any agent.",
              },
              outputSchema: { type: "object" },
            },
          },
        },
        prompt: { type: "string" },
        agent: {
          type: "string",
          description:
            "Optional default role name inherited by entries in `tasks[]` that omit `agent`.",
        },
        role: { type: "string" },
        thread: {
          type: "string",
          description: "Optional outcome thread id from `team://plan` (`threads[].id`).",
        },
        effort: {
          type: "string",
          enum: ["lo", "med", "hi", "low", "medium", "high"],
        },
        isolated: {
          type: "boolean",
          description: "Optional default `isolated` setting inherited by entries in `tasks[]`.",
        },
        reviews: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional peer agent names or IDs that this reviewer/QA inspects (enables direct-fix loop via agent://<author>/fix).",
        },
        capabilities: {
          type: "array",
          items: { type: "string", enum: [...AGENT_CAPABILITY_NAMES] },
          description:
            "Optional default capabilities inherited by entries in `tasks[]` that omit `capabilities`.",
        },
      },
    },
    annotations: {
      title: "Dispatch Subagents",
      readOnlyHint: false,
    },
    toolClass: "spawn",
  };
}

export const STOP_WORK_TOOL_DEFINITION: ToolDefinition = {
  name: "stop_work",
  description:
    "Stop descendant subagents and/or background jobs in the current session tree without deleting records or isolated worktrees (unmerged diffs remain readable via `agent://<id>/diff` and stopped agents can continue via `write agent://<id>`). Managed services stay running unless `includeServices: true` or explicitly named in `targets`. Pass exactly one of `all: true` or non-empty `targets`. For permanent termination that discards an agent's isolated worktree, use `write(\"proc://<id>/kill\", \"\")`.",
  inputSchema: {
    type: "object",
    properties: {
      all: {
        type: "boolean",
        description:
          "Set true (without `targets`) to stop every queued/running descendant agent and running non-service background job in this session tree.",
      },
      targets: {
        type: "array",
        items: { type: "string" },
        description:
          "Non-empty list of descendant agent IDs/names or background job/service IDs/names to stop (mutually exclusive with `all: true`).",
      },
      includeServices: {
        type: "boolean",
        description:
          "When `all: true`, also stop running managed services (default: false — services are kept).",
      },
    },
  },
  annotations: {
    title: "Stop Work",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

function inferHasUnmergedChanges(
  isolation: unknown,
): boolean | undefined {
  if (!isAgentIsolationInfo(isolation)) return undefined;
  if (
    isolation.status === "applied" ||
    isolation.status === "discarded" ||
    isolation.status === "no_changes"
  ) {
    return false;
  }
  if (
    isolation.status === "patch_ready" ||
    isolation.status === "conflict"
  ) {
    return true;
  }
  if ((isolation.linesAdded ?? 0) > 0 || (isolation.linesRemoved ?? 0) > 0) {
    return true;
  }
  return undefined;
}

export const AGENT_WAIT_TOOL_DEFINITION: ToolDefinition = {
  name: "wait",
  description:
    "Wait for the next in-flight child subagent to finish (do NOT call in root/lead sessions—inbox delivers results automatically; use only when a spawning subagent must block).",
  inputSchema: {
    type: "object",
    properties: {
      agentIds: {
        type: "array",
        items: { type: "string" },
      },
      timeout: {
        type: "number",
        description: "Timeout in seconds.",
      },
    },
  },
  annotations: {
    title: "Wait for In-Flight Work",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

export const YIELD_TOOL_DEFINITION: ToolDefinition = {
  name: "yield",
  description:
    "Subagent delivery tool: pass `{ data }` on completion (omit `type`), `{ error }` on failure, or `type: [fieldNames]` ONLY for partial mid-task incremental merges.",
  inputSchema: {
    type: "object",
    properties: {
      // Explicit `type` on purpose: some JSON Schema validators treat an untyped property as
      // object-shaped (or coerce oddly), rejecting stringified JSON/prose before the handler can
      // parse it — models often pass the result as a (fenced) JSON string. The handler still
      // parses string payloads itself.
      data: {
        type: ["object", "array", "string", "number", "boolean", "null"],
        description:
          "Structured result object (a JSON string is parsed). Never put a review/qa verdict here; use the top-level `verdict` argument.",
      },
      error: { type: "string" },
      failureReason: {
        type: "string",
        enum: [...AGENT_FAILURE_REASONS],
        description:
          "Optional (only when reporting `error`): structured failure reason (`capability` | `permission` | `quota_model` | `timeout` | `task_failed`; defaults to `task_failed`).",
      },
      verdict: {
        type: "object",
        description:
          "Structured verification verdict for review/qa roles (reviewsPeers), passed as this top-level argument next to `data` — a verdict inside `data` is rejected: `{ outcome: \"pass\" | \"changes_requested\" | \"fail\", commit?, findings: [{ file?, line?, problem, severity? }] }`.",
        properties: {
          outcome: { type: "string", enum: ["pass", "changes_requested", "fail"] },
          commit: { type: "string" },
          findings: {
            type: "array",
            items: {
              type: "object",
              required: ["problem"],
              properties: {
                file: { type: "string" },
                line: { type: "number" },
                problem: { type: "string" },
                severity: { type: "string" },
              },
            },
          },
        },
      },
      type: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional: ONLY pass when merging a partial follow-up into an earlier yield (e.g. [\"extra\"]). OMIT for normal completion delivery.",
      },
    },
  },
  annotations: {
    title: "Yield Subagent Result",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

const TASK_NAME_RE = /^\p{Script=Han}+(?:·\p{Script=Han}+)?-(?=[^\s#?/%.]*\p{Script=Han})[^\s#?/%.\d]+$/u;

/** Lead-facing task names must read as a short Chinese "<role>-<description>" so the UI groups them by role; issue numbers are shown elsewhere. */
export function isValidTaskName(name: string | undefined): boolean {
  return !!name && Array.from(name).length <= 32 && TASK_NAME_RE.test(name);
}

function parseReviewsList(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : undefined;
}

const TASKS_ARG_EXAMPLE =
  '{ "tasks": [{ "agent": "scout", "name": "检索-鉴权流程", "task": "<full instructions>" }] }';

/** Explains why `tasks` cannot be dispatched; `undefined` when every entry is usable. */
function describeInvalidTasks(args: Readonly<Record<string, unknown>>): string | undefined {
  const problems: string[] = [];
  if (Array.isArray(args.tasks)) {
    args.tasks.forEach((item: unknown, index) => {
      if (!isPlainObject(item)) {
        const got = item === null ? "null" : Array.isArray(item) ? "array" : typeof item;
        problems.push(`tasks[${index}] must be an object, got ${got}`);
      } else if (typeof item.task !== "string" || !item.task.trim()) {
        problems.push(`tasks[${index}].task must be a non-empty string`);
      }
    });
  }
  return problems.length > 0
    ? `Invalid "tasks": ${problems.join("; ")}. Nothing was dispatched. Expected: ${TASKS_ARG_EXAMPLE}`
    : undefined;
}

function parseTasksFromArgs(args: Readonly<Record<string, unknown>>): SpawnTaskSpec[] {
  // Permission mode is a user trust policy inherited from the parent session;
  // never allow LLM-supplied `permissionMode` arguments to downgrade subagents
  // (e.g. passing "auto" under a "turbo" parent session).
  const topAgent =
    typeof args.agent === "string" && args.agent.trim()
      ? args.agent.trim()
      : typeof args.role === "string" && args.role.trim()
        ? args.role.trim()
        : undefined;
  const topThread =
    typeof args.thread === "string" && args.thread.trim()
      ? args.thread.trim()
      : undefined;
  const topEffort = typeof args.effort === "string" ? args.effort : undefined;
  const topModel =
    typeof args.model === "string" && args.model.trim()
      ? args.model.trim()
      : undefined;
  const topIsolated =
    typeof args.isolated === "boolean" ? args.isolated : undefined;
  const topReviews = parseReviewsList(args.reviews);
  const topCapabilities =
    args.capabilities !== undefined
      ? parseAgentCapabilities(args.capabilities)
      : undefined;

  if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    const out: SpawnTaskSpec[] = [];
    for (const item of args.tasks) {
      if (!isPlainObject(item)) continue;
      const taskText = typeof item.task === "string" ? item.task.trim() : "";
      if (!taskText) continue;
      const resolvedAgent =
        typeof item.agent === "string" && item.agent.trim()
          ? item.agent.trim()
          : typeof item.role === "string" && item.role.trim()
            ? item.role.trim()
            : topAgent;
      const resolvedThread =
        typeof item.thread === "string" && item.thread.trim()
          ? item.thread.trim()
          : topThread;
      const resolvedEffort =
        typeof item.effort === "string" ? item.effort : topEffort;
      const resolvedModel =
        typeof item.model === "string" && item.model.trim()
          ? item.model.trim()
          : topModel;
      const resolvedIsolated =
        typeof item.isolated === "boolean" ? item.isolated : topIsolated;
      const resolvedReviews = parseReviewsList(item.reviews) ?? topReviews;
      const resolvedCapabilities =
        item.capabilities !== undefined
          ? parseAgentCapabilities(item.capabilities)
          : topCapabilities;
      out.push({
        ...(resolvedAgent ? { agent: resolvedAgent } : {}),
        ...(typeof item.name === "string" && item.name.trim()
          ? { name: item.name.trim() }
          : {}),
        ...(resolvedThread ? { thread: resolvedThread } : {}),
        task: taskText,
        ...(typeof item.solutionSpace === "string"
          ? { solutionSpace: item.solutionSpace }
          : {}),
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedIsolated !== undefined ? { isolated: resolvedIsolated } : {}),
        ...(resolvedReviews ? { reviews: resolvedReviews } : {}),
        ...(resolvedCapabilities && resolvedCapabilities.length > 0
          ? { capabilities: resolvedCapabilities }
          : {}),
        ...(isPlainObject(item.outputSchema)
          ? { outputSchema: item.outputSchema }
          : {}),
      });
    }
    return out;
  }

  // Backward-compatible single-task shorthand (`prompt` + `role` / `agent`)
  const legacyPrompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (legacyPrompt) {
    return [
      {
        ...(topAgent ? { agent: topAgent } : {}),
        ...(typeof args.name === "string" && args.name.trim()
          ? { name: args.name.trim() }
          : {}),
        ...(typeof args.thread === "string" && args.thread.trim()
          ? { thread: args.thread.trim() }
          : {}),
        task: legacyPrompt,
        ...(typeof args.effort === "string" ? { effort: args.effort } : {}),
        ...(typeof args.model === "string" && args.model.trim()
          ? { model: args.model.trim() }
          : {}),
        ...(topIsolated !== undefined ? { isolated: topIsolated } : {}),
        ...(topReviews ? { reviews: topReviews } : {}),
        ...(topCapabilities && topCapabilities.length > 0
          ? { capabilities: topCapabilities }
          : {}),
      },
    ];
  }

  return [];
}

export function createCoreAgentToolsProvider(kernel: Kernel): ToolProvider {
  const schemaRetryCounts = new Map<string, number>();

  return {
    id: CORE_AGENT_TOOLS_PROVIDER_ID,
    async listTools(): Promise<readonly ToolDefinition[]> {
      const rolesSvc = kernel.services.tryGet<RoleRegistry>("roles");
      const discovered = rolesSvc ? await rolesSvc.discoverRoles() : [];
      const configStore = kernel.services.tryGet<MiraConfigStore>("mira.config.store");
      return [
        buildTaskToolDefinition(discovered, {
          perCallModel: readTeamParityConfig(configStore).perCallModelEnabled,
        }),
        AGENT_WAIT_TOOL_DEFINITION,
        YIELD_TOOL_DEFINITION,
        STOP_WORK_TOOL_DEFINITION,
      ];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      const isEn = isEnglishUiLanguage(
        kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
      );
      const agents = kernel.services.tryGet<AgentService>("agents");
      if (!agents) {
        return {
          content: [
            {
              type: "text",
              text: isEn ? "AgentService is not available." : "智能体服务（AgentService）不可用。",
            },
          ],
          isError: true,
        };
      }

      const sessionId =
        (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
        (typeof call.arguments.sessionId === "string" && call.arguments.sessionId) ||
        "default";

      if (call.name === "stop_work") {
        if (agents.getByChildSessionId(sessionId)) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? "Only the main session may call `stop_work`."
                  : "仅主会话可调用 `stop_work`。",
              },
            ],
            isError: true,
          };
        }

        const rawAll = call.arguments.all;
        const rawTargets = call.arguments.targets;
        const rawIncludeServices = call.arguments.includeServices;

        if (rawAll !== undefined && typeof rawAll !== "boolean") {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? 'Invalid "all": expected a boolean.'
                  : '参数 "all" 无效：应为布尔值。',
              },
            ],
            isError: true,
          };
        }
        if (
          rawIncludeServices !== undefined &&
          typeof rawIncludeServices !== "boolean"
        ) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? 'Invalid "includeServices": expected a boolean.'
                  : '参数 "includeServices" 无效：应为布尔值。',
              },
            ],
            isError: true,
          };
        }
        let targets: string[] = [];
        if (rawTargets !== undefined) {
          if (!Array.isArray(rawTargets)) {
            return {
              content: [
                {
                  type: "text",
                  text: isEn
                    ? 'Invalid "targets": expected an array of non-empty strings.'
                    : '参数 "targets" 无效：应为非空字符串数组。',
                },
              ],
              isError: true,
            };
          }
          for (const entry of rawTargets) {
            if (typeof entry !== "string" || entry.trim().length === 0) {
              return {
                content: [
                  {
                    type: "text",
                    text: isEn
                      ? 'Invalid "targets": every entry must be a non-empty string.'
                      : '参数 "targets" 无效：每一项都必须是非空字符串。',
                  },
                ],
                isError: true,
              };
            }
            const clean = entry.trim();
            if (!targets.includes(clean)) {
              targets.push(clean);
            }
          }
        }

        const all = rawAll === true;
        const hasTargets = targets.length > 0;
        if (all === hasTargets) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? 'Specify exactly one of `all: true` or non-empty `targets`. Nothing was stopped.'
                  : "必须且只能指定 `all: true` 或非空 `targets` 其中之一，未停止任何任务。",
              },
            ],
            isError: true,
          };
        }

        const includeServices = rawIncludeServices === true;
        const descendants = agents.collectDescendantAgents(sessionId);
        const beforeStatusById = new Map(descendants.map((a) => [a.id, a.status]));
        const ownedSessionIds = new Set<string>([sessionId]);
        for (const a of descendants) {
          if (a.childSessionId) {
            ownedSessionIds.add(a.childSessionId);
          }
        }

        const bashJobs = kernel.services.tryGet<BashJobManager>("bashJobs");
        const inbox = kernel.services.tryGet<SessionInboxService>("inbox");

        let stoppedAgentRecords: readonly import("@mira/store-api").AgentRecord[] = [];
        let stoppedJobSnapshots: import("./bash-tool.ts").BashJobSnapshot[] = [];
        let keptServiceSnapshots: import("./bash-tool.ts").BashJobSnapshot[] = [];
        const notFound: string[] = [];

        const releaseInboxHold = inbox?.holdDelivery?.(sessionId);
        try {
          if (all) {
            const agentRes = await agents.stopAll({
              sessionId,
              suppressWakeups: true,
              termination: {
                by: "lead",
                trigger: "stop_work",
                reason: "主控调用 stop_work 停止全部工作",
              },
            });
            stoppedAgentRecords = agentRes.agents;
            if (bashJobs) {
              const jobRes = bashJobs.killJobsInSessions(ownedSessionIds, {
                includeServices,
              });
              stoppedJobSnapshots = jobRes.stoppedJobs;
              keptServiceSnapshots = jobRes.keptServices;
            }
          } else {
            const matchedAgentIds: string[] = [];
            const matchedJobs = new Map<string, import("./bash-tool.ts").BashJobSnapshot>();
            const treeJobs = bashJobs ? bashJobs.listJobsInSessions(ownedSessionIds) : [];

            for (const target of targets) {
              const agentMatches = descendants.filter(
                (a) =>
                  a.id === target ||
                  a.name === target ||
                  a.childSessionId === target,
              );
              if (agentMatches.length > 0) {
                for (const m of agentMatches) {
                  if (!matchedAgentIds.includes(m.id)) {
                    matchedAgentIds.push(m.id);
                  }
                }
                continue;
              }
              const jobMatches = treeJobs.filter(
                (j) =>
                  (j.id === target || j.name === target) &&
                  (j.status === "queued" || j.status === "running" || j.status === "ready"),
              );
              if (jobMatches.length > 0) {
                for (const j of jobMatches) {
                  matchedJobs.set(j.id, j);
                }
                continue;
              }
              notFound.push(target);
            }

            if (matchedAgentIds.length > 0) {
              const agentRes = await agents.stopAll({
                sessionId,
                agentIds: matchedAgentIds,
                suppressWakeups: true,
                termination: {
                  by: "lead",
                  trigger: "stop_work",
                  reason: "主控调用 stop_work 停止指定目标",
                },
              });
              stoppedAgentRecords = agentRes.agents;
            }
            if (bashJobs && matchedJobs.size > 0) {
              for (const job of matchedJobs.values()) {
                const killed = bashJobs.killJob(job.id, job.sessionId);
                if (killed) {
                  stoppedJobSnapshots.push(killed);
                }
              }
            }
            if (bashJobs) {
              keptServiceSnapshots = bashJobs
                .listJobsInSessions(ownedSessionIds)
                .filter(
                  (j) =>
                    j.kind === "service" &&
                    (j.status === "queued" || j.status === "running" || j.status === "ready") &&
                    !matchedJobs.has(j.id),
                );
            }
          }

          await finalizeStoppedWork({
            sessionId,
            scope: all ? "all" : "targets",
            stoppedAgentIds: stoppedAgentRecords.map((a) => a.id),
            stoppedJobIds: stoppedJobSnapshots.map((j) => j.id),
            inbox,
            emitEvent: (topic, payload) => kernel.events.emit(topic, payload),
          });
        } finally {
          releaseInboxHold?.();
        }

        const result = {
          stoppedAgents: stoppedAgentRecords.map((a) => {
            const hasUnmergedChanges = inferHasUnmergedChanges(a.isolation);
            return {
              id: a.id,
              name: a.name,
              role: a.role,
              previousStatus: beforeStatusById.get(a.id) ?? a.status,
              ...(hasUnmergedChanges !== undefined ? { hasUnmergedChanges } : {}),
            };
          }),
          stoppedJobs: stoppedJobSnapshots.map((j) => ({
            id: j.id,
            ...(j.name ? { name: j.name } : {}),
            command: j.command,
          })),
          keptServices: keptServiceSnapshots.map((j) => ({
            id: j.id,
            name: j.name ?? j.id,
          })),
          notFound,
        };

        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }

      if (call.name === "task") {
        const invalidTasks = describeInvalidTasks(call.arguments);
        if (invalidTasks) {
          return { content: [{ type: "text", text: invalidTasks }], isError: true };
        }
        let tasks: SpawnTaskSpec[];
        try {
          tasks = parseTasksFromArgs(call.arguments);
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
            isError: true,
          };
        }
        if (tasks.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `Missing required parameter "tasks" (non-empty array of task objects). Expected: ${TASKS_ARG_EXAMPLE}`,
              },
            ],
            isError: true,
          };
        }
        const badNames = tasks
          .map((t) => t.name)
          .filter((n) => !isValidTaskName(n));
        if (badNames.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Invalid task name(s): ${badNames.map((n) => JSON.stringify(n ?? "")).join(", ")}. Every task needs "name" in short Chinese 「角色-描述」 format (<=32 chars; role and description in Chinese; no issue/PR numbers, spaces or # ? / % .), e.g. 编码-门禁修复. Nothing was spawned; resend with fixed names.`
                  : `无效的任务名称：${badNames.map((n) => JSON.stringify(n ?? "")).join(", ")}。每个任务都需要简短中文「角色-描述」格式的 "name"（<=32 字符；角色和描述须为中文；不含 issue/PR 编号、空格或 # ? / % .），例如：编码-门禁修复。尚未派发任何任务，请修正名称后重试。`,
              },
            ],
            isError: true,
          };
        }
        const context =
          typeof call.arguments.context === "string"
            ? call.arguments.context
            : undefined;
        try {
          const result = await agents.spawn({
            parentSessionId: sessionId,
            cwd: ctx?.cwd,
            ...(context ? { context } : {}),
            tasks,
            ...(ctx?.signal ? { signal: ctx.signal } : {}),
          });
          for (const a of result.agents) {
            ctx?.report?.({
              kind: "subagent",
              agentId: a.id,
              status:
                a.status === "failed" || a.status === "killed"
                  ? "error"
                  : a.status === "idle"
                    ? "done"
                    : "running",
              summary: `[${a.role}] ${a.name}`,
            });
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    batchId: result.batchId,
                    agents: result.agents.map((a) => ({
                      id: a.id,
                      name: a.name,
                      role: a.role,
                      ...(a.threadId ? { threadId: a.threadId } : {}),
                      ...(a.reviews && a.reviews.length > 0 ? { reviews: a.reviews } : {}),
                      status: a.status,
                      ...(a.model ? { model: a.model } : {}),
                      ...(a.modelSwitch ? { modelSwitch: a.modelSwitch } : {}),
                      ...(a.childSessionId ? { childSessionId: a.childSessionId } : {}),
                      ...(a.yieldData !== undefined ? { yieldData: agents.leadYieldView(a) } : {}),
                      ...(a.error ? { error: a.error } : {}),
                      ...(result.autoIsolatedAgentIds?.includes(a.id)
                        ? { autoIsolated: true }
                        : {}),
                    })),
                    ...(result.autoIsolatedAgentIds && result.autoIsolatedAgentIds.length > 0
                      ? {
                          autoIsolationNote: isEn
                            ? "This repository has strict main-checkout protection enabled; writable subagents without an explicit `isolated` value were auto-isolated into their own git worktree. Pass `isolated: false` to opt out (writes to the main checkout will then be blocked)."
                            : "该仓库已开启主工作区严格保护，未指定 `isolated` 的可写队员已自动隔离到独立 git worktree（已自动隔离）。如需关闭请显式传 `isolated: false`（届时写入主工作区会被拦截）。",
                        }
                      : {}),
                    ...(result.warnings && result.warnings.length > 0
                      ? { warnings: result.warnings }
                      : {}),
                    note: "Subagents dispatched. For root/lead sessions, end your turn now instead of calling `wait` or polling—results will be delivered automatically via the session inbox and wake you up.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : String(err),
              },
            ],
            isError: true,
          };
        }
      }

      if (call.name === "wait") {
        const agentIds = Array.isArray(call.arguments.agentIds)
          ? call.arguments.agentIds.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : undefined;
        const timeoutSec =
          typeof call.arguments.timeout === "number" &&
          Number.isFinite(call.arguments.timeout) &&
          call.arguments.timeout > 0
            ? call.arguments.timeout
            : undefined;

        const res = await agents.waitForFirst(sessionId, {
          ...(agentIds ? { agentIds } : {}),
          ...(timeoutSec ? { timeoutSec } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        });

        if (res.timedOut) {
          return {
            content: [{ type: "text", text: res.message ?? "Timed out waiting." }],
            isError: true,
          };
        }
        if (!res.agent) {
          return {
            content: [
              {
                type: "text",
                text: res.message ?? "No in-flight agents to wait for.",
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                res.agent.yieldData !== undefined
                  ? { ...res.agent, yieldData: agents.leadYieldView(res.agent) }
                  : res.agent,
                null,
                2,
              ),
            },
          ],
        };
      }

      if (call.name === "yield") {
        const rec = agents.getByChildSessionId(sessionId);
        if (!rec) {
          return {
            content: [
              {
                type: "text",
                text: "`yield` can only be called by a subagent.",
              },
            ],
            isError: true,
          };
        }

        const errorText =
          typeof call.arguments.error === "string" && call.arguments.error.trim().length > 0
            ? call.arguments.error.trim()
            : undefined;
        const rawFailureReason = call.arguments.failureReason;
        let parsedFailureReason: AgentFailureReason | undefined;
        if (rawFailureReason !== undefined) {
          const normalized =
            typeof rawFailureReason === "string" ? rawFailureReason.trim() : "";
          if (!isAgentFailureReason(normalized)) {
            return {
              content: [
                {
                  type: "text",
                  text: isEn
                    ? `Invalid \`failureReason\` (${JSON.stringify(rawFailureReason)}). Supported values: ${AGENT_FAILURE_REASONS.join(", ")}.`
                    : `无效的 \`failureReason\`（${JSON.stringify(rawFailureReason)}）。支持值：${AGENT_FAILURE_REASONS.join(", ")}。`,
                },
              ],
              isError: true,
            };
          }
          parsedFailureReason = normalized;
        }
        const rawIncrementalFields = Array.isArray(call.arguments.type)
          ? call.arguments.type
              .filter((x): x is string => typeof x === "string")
              .map((x) => x.trim())
              .filter((x) => x.length > 0)
          : undefined;

        if (errorText) {
          const effectiveFailureReason: AgentFailureReason =
            parsedFailureReason ?? "task_failed";
          await agents.recordYield(sessionId, {
            error: errorText,
            failureReason: effectiveFailureReason,
          });
          schemaRetryCounts.delete(rec.id);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  accepted: true,
                  status: "failed",
                  error: errorText,
                  failureReason: effectiveFailureReason,
                }),
              },
            ],
          };
        }

        const rawVerdict = call.arguments.verdict;
        let data = call.arguments.data;
        if (data === undefined) {
          const extraEntries = Object.entries(call.arguments).filter(
            ([k]) =>
              k !== "data" &&
              k !== "error" &&
              k !== "failureReason" &&
              k !== "type" &&
              k !== "verdict",
          );
          if (extraEntries.length > 0) {
            data = Object.fromEntries(extraEntries);
          } else if (rawVerdict !== undefined) {
            data = { verdict: rawVerdict };
          }
        }

        if (data === undefined) {
          // Observed failure mode: models send only `{ type: ["findings", ...] }`, treating
          // `type` as the payload. Name their fields back so the retry carries the values.
          const fieldHint =
            rawIncrementalFields && rawIncrementalFields.length > 0
              ? ` \`type\` only names fields; it carries no values. Put the content itself in \`data\`, e.g. \`{ data: { ${rawIncrementalFields.map((f) => `"${f}": ...`).join(", ")} } }\`, and omit \`type\` unless merging into an earlier yield.`
              : "";
          return {
            content: [
              {
                type: "text",
                text: isEn
                  ? `Missing \`data\` (or \`error\`) in \`yield\` call.${fieldHint} Please call \`yield\` again with \`{ data: { ... } }\`.`
                  : `\`yield\` 调用缺少 \`data\`（或 \`error\`）。${fieldHint} 请使用 \`{ data: { ... } }\` 重新调用 \`yield\`。`,
              },
            ],
            isError: true,
          };
        }

        if (typeof data === "string") {
          const parsed = tryParseStructuredYieldString(data);
          if (parsed !== undefined) data = parsed;
        }

        // Models often pass status-like tokens (e.g. `type: ["done"]`) or list all output
        // fields on their first and only final delivery. Strip status-like tokens unless they
        // are actual keys in `data`, and treat a first-time delivery that already satisfies
        // `outputSchema` as a complete final delivery so schema/bash-wait/budget guards run.
        const YIELD_STATUS_TOKENS = new Set([
          "done",
          "complete",
          "completed",
          "final",
          "result",
          "ok",
          "success",
          "finish",
          "finished",
        ]);
        const dataKeys = isPlainObject(data) ? new Set(Object.keys(data)) : undefined;
        let incrementalFields = rawIncrementalFields?.filter(
          (f) => !YIELD_STATUS_TOKENS.has(f.toLowerCase()) || Boolean(dataKeys?.has(f)),
        );
        if (incrementalFields && incrementalFields.length === 0) {
          incrementalFields = undefined;
        }
        const sessions = kernel.services.tryGet<SessionService>("sessions");
        const parent = sessions?.getSession(rec.parentSessionId);
        const canReview =
          rec.outputSchema || (rawVerdict === undefined && isMisplacedVerdictData(data))
            ? await agents.canAgentReviewPeers(rec, parent?.cwd)
            : false;
        const effectiveOutputSchema =
          rec.outputSchema && canReview
            ? relaxOutputSchemaForVerdictChannel(rec.outputSchema, {
                hasTopLevelVerdict: rawVerdict !== undefined,
              })
            : rec.outputSchema;

        if (
          incrementalFields &&
          rec.yieldData === undefined &&
          effectiveOutputSchema &&
          isPlainObject(data) &&
          validateYieldSchema(data, effectiveOutputSchema).valid
        ) {
          incrementalFields = undefined;
        }

        const isIncremental = Boolean(incrementalFields && incrementalFields.length > 0);

        // Reject verdict-shaped `data` before `outputSchema` validation so
        // reviewsPeers roles always receive the unified top-level `verdict` correction
        // instead of a conflicting schema error, without burning a schema retry.
        if (
          !isIncremental &&
          rawVerdict === undefined &&
          canReview &&
          isMisplacedVerdictData(data)
        ) {
          return {
            content: [{ type: "text", text: MISPLACED_VERDICT_ERROR }],
            isError: true,
          };
        }

        // Schema validation when outputSchema is defined and this is not a partial incremental update
        let schemaWarning: string | undefined;
        if (effectiveOutputSchema && !isIncremental) {
          const validation = validateYieldSchema(data, effectiveOutputSchema);

          if (!validation.valid) {
            const configStore = kernel.services.tryGet<MiraConfigStore>("mira.config.store");
            const teamCfg = readTeamParityConfig(configStore, parent?.cwd, rec.role);
            const retries = (schemaRetryCounts.get(rec.id) ?? 0) + 1;
            schemaRetryCounts.set(rec.id, retries);

            if (teamCfg.yieldSchemaMode === "strict") {
              if (retries > teamCfg.yieldSchemaRetries) {
                const failReason = `Yield output failed strict schema validation after ${retries} attempts: ${validation.errors.join("; ")}`;
                await agents.recordYield(sessionId, {
                  error: failReason,
                  failureReason: "task_failed",
                });
                schemaRetryCounts.delete(rec.id);
                return {
                  content: [{ type: "text", text: failReason }],
                  isError: true,
                };
              }
              return {
                content: [
                  {
                    type: "text",
                    text: `[correction] Output schema validation failed (attempt ${retries}/${teamCfg.yieldSchemaRetries}, strict mode): ${validation.errors.join("; ")}. Fix and call \`yield\` again.`,
                  },
                ],
                isError: true,
              };
            }

            // Permissive mode: a plain-text delivery is accepted as `{ summary }` right away
            // (retrying only burns rounds; models rarely restructure prose). Structured but
            // invalid payloads still get up to yieldSchemaRetries correction attempts.
            if (typeof data === "string") {
              data = { summary: data };
              schemaWarning = `Plain-text delivery accepted as { summary }; did not match output schema: ${validation.errors.join("; ")}`;
            } else if (retries <= teamCfg.yieldSchemaRetries) {
              return {
                content: [
                  {
                    type: "text",
                    text: `[correction] Output schema warning (attempt ${retries}/${teamCfg.yieldSchemaRetries}): ${validation.errors.join("; ")}. Please adjust your \`data\` and call \`yield\` again.`,
                  },
                ],
                isError: true,
              };
            }
          }
        }

        // Wait for any running background bash jobs owned by this subagent before finalizing
        const bashJobs = kernel.services.tryGet<BashJobManager>("bashJobs");
        let waitedJobs = 0;
        if (bashJobs && (!incrementalFields || incrementalFields.length === 0)) {
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline) {
            const running = bashJobs
              .listJobs(sessionId)
              .filter((j) => j.status === "queued" || j.status === "running");
            if (running.length === 0) break;
            waitedJobs = running.length;
            await new Promise((r) => setTimeout(r, 100));
          }
        }

        // Full payload stays in the agent record; only the lead-facing copy is trimmed.
        const budget = agents.resolveTeamConfig(parent?.cwd, rec.role).replyMaxChars;
        const originalChars =
          budget !== undefined && budget > 0 ? serializeYieldText(data).length : 0;
        const overBudget = budget !== undefined && budget > 0 && originalChars > budget;

        const recorded = await agents.recordYield(sessionId, {
          data,
          ...(rawVerdict !== undefined ? { verdict: rawVerdict } : {}),
          ...(incrementalFields ? { incrementalFields } : {}),
        });
        schemaRetryCounts.delete(rec.id);

        if (!recorded.ok) {
          return {
            content: [{ type: "text", text: recorded.error ?? "Failed to record yield." }],
            isError: true,
          };
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                accepted: true,
                ...(incrementalFields ? { incrementalFields } : {}),
                ...(schemaWarning ? { schemaWarning } : {}),
                ...(recorded.warning ? { verdictWarning: recorded.warning } : {}),
                ...(waitedJobs > 0 ? { waitedBackgroundJobs: waitedJobs } : {}),
                ...(overBudget
                  ? {
                      truncated: true,
                      originalChars,
                      note: "Delivery exceeds replyMaxChars; the lead receives a trimmed copy and can read the full result on demand. No retry needed.",
                    }
                  : {}),
              }),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: isEn
              ? `Unknown agent tool: "${call.name}"`
              : `未知的智能体工具："${call.name}"`,
          },
        ],
        isError: true,
      };
    },
  };
}

export function registerCoreAgentTools(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (existing.some((p) => p.id === CORE_AGENT_TOOLS_PROVIDER_ID)) {
    return;
  }
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreAgentToolsProvider(kernel),
    "core",
  );
}
