import type {
  FlowConditionContribution,
  FlowRuleActionInput,
  FlowRuleInput,
  FlowScope,
  FlowService,
  FlowTriggerContribution,
} from "@mira/flow-api";
import type { CommandDefinition, CommandMetadata, PluginTone, UiLanguage } from "@mira/ui-api";
import { getMessages } from "./locales.ts";

export interface FlowCommandsDeps {
  readonly flow: FlowService;
  readonly getTriggers: () => readonly FlowTriggerContribution[];
  readonly getConditions: () => readonly FlowConditionContribution[];
  readonly listCommands: () => readonly CommandMetadata[];
  readonly uiLanguage: () => UiLanguage;
  readonly notify: (notice: {
    readonly title?: string;
    readonly message: string;
    readonly tone?: PluginTone;
  }) => void;
}

function parseJsonIfString(value: unknown, label: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new Error(
      `Invalid JSON for "${label}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRuleInput(raw: Record<string, unknown>): FlowRuleInput {
  const embedded = raw.rule !== undefined ? parseJsonIfString(raw.rule, "rule") : undefined;
  let source: Record<string, unknown>;
  if (embedded !== undefined) {
    if (!isPlainObject(embedded)) {
      throw new Error('Parameter "rule" must be a JSON object');
    }
    source = embedded;
  } else {
    source = raw;
  }

  const on = typeof source.on === "string" ? source.on.trim() : "";
  const rawOnParams = parseJsonIfString(source.onParams, "onParams");
  const rawWhen = parseJsonIfString(source.when, "when");
  const rawDo = parseJsonIfString(source.do, "do");
  const rawScope = parseJsonIfString(source.scope, "scope");
  const rawTags = parseJsonIfString(source.tags, "tags");
  const shellCwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;

  if (rawOnParams !== undefined && !isPlainObject(rawOnParams)) {
    throw new Error('Parameter "onParams" must be an object');
  }
  if (rawWhen !== undefined && !Array.isArray(rawWhen)) {
    throw new Error('Parameter "when" must be an array');
  }
  if (!Array.isArray(rawDo)) {
    throw new Error('Parameter "do" must be an array');
  }
  if (rawScope !== undefined && !isPlainObject(rawScope)) {
    throw new Error('Parameter "scope" must be an object');
  }
  if (rawTags !== undefined && !Array.isArray(rawTags)) {
    throw new Error('Parameter "tags" must be an array');
  }

  const scopeObj = rawScope as FlowScope | undefined;
  const effectiveScope: FlowScope | undefined =
    scopeObj?.cwd && scopeObj.cwd.trim()
      ? scopeObj
      : shellCwd
        ? { ...(scopeObj ?? {}), cwd: shellCwd }
        : scopeObj;

  return {
    ...(typeof source.name === "string" ? { name: source.name } : {}),
    on,
    ...(rawOnParams !== undefined ? { onParams: rawOnParams } : {}),
    ...(rawWhen !== undefined
      ? { when: rawWhen as readonly ({ readonly type: string } & Record<string, unknown>)[] }
      : {}),
    do: rawDo as readonly FlowRuleActionInput[],
    ...(typeof source.once === "boolean" ? { once: source.once } : {}),
    ...(typeof source.checkNow === "boolean" ? { checkNow: source.checkNow } : {}),
    ...(effectiveScope !== undefined ? { scope: effectiveScope } : {}),
    ...(rawTags !== undefined ? { tags: rawTags as readonly string[] } : {}),
  };
}

function requireId(raw: Record<string, unknown>): string {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) {
    throw new Error('Parameter "id" is required');
  }
  return id;
}

const VALID_TONES = new Set<PluginTone>(["default", "brand", "success", "warning", "danger"]);

export function createFlowCommands(deps: FlowCommandsDeps): readonly CommandDefinition[] {
  return [
    {
      id: "flow.create",
      domain: "flow",
      action: "create",
      kind: "command",
      cwdFromShell: true,
      description:
        "Create a deterministic task-flow rule from a JSON rule object or explicit fields",
      inputSchema: {
        type: "object",
        properties: {
          rule: {
            type: "string",
            description: "JSON rule object with on, onParams, when, do, once, checkNow, scope, tags",
          },
          cwd: {
            type: "string",
            format: "local-path",
            description: "Workspace directory; becomes scope.cwd when the rule omits scope",
          },
          name: { type: "string", description: "Optional human-readable rule name" },
          on: { type: "string", description: "Trigger id (from flow.trigger)" },
          onParams: { type: "object", description: "Trigger parameters" },
          when: { type: "array", description: "Array of condition objects with a type field" },
          do: { type: "array", description: "Array of action objects ({ command, args })" },
          once: { type: "boolean", description: "Stop after first successful run (default true)" },
          checkNow: { type: "boolean", description: "Evaluate once right after creation" },
          scope: { type: "object", description: "Optional scope ({ cwd })" },
          tags: { type: "array", items: { type: "string" }, description: "Opaque lookup tags" },
        },
      },
      outputSchema: { type: "object" },
      handler: (input) => deps.flow.create(parseRuleInput(input)),
    },
    {
      id: "flow.list",
      domain: "flow",
      action: "list",
      kind: "query",
      description: "List task-flow rules (active only by default)",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Filter by opaque tag" },
          cwd: { type: "string", format: "local-path", description: "Filter by scope cwd" },
          includeFinished: {
            type: "boolean",
            description: "Include done, failed, and cancelled rules",
            default: false,
          },
        },
      },
      outputSchema: { type: "array" },
      handler: (input) =>
        deps.flow.list({
          ...(typeof input.tag === "string" && input.tag.trim()
            ? { tag: input.tag.trim() }
            : {}),
          ...(typeof input.cwd === "string" && input.cwd.trim()
            ? { cwd: input.cwd.trim() }
            : {}),
          ...(input.includeFinished === true ? { includeFinished: true } : {}),
        }),
    },
    {
      id: "flow.get",
      domain: "flow",
      action: "get",
      kind: "query",
      description: "Get a task-flow rule and its evaluation/run log",
      positionalArgs: ["id"],
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", description: "Rule id" },
        },
      },
      outputSchema: { type: "object" },
      handler: async (input) => (await deps.flow.get(requireId(input))) ?? null,
    },
    {
      id: "flow.cancel",
      domain: "flow",
      action: "cancel",
      kind: "command",
      destructive: true,
      description:
        "Cancel a waiting, blocked, retry-wait, or failed task-flow rule (running rules cannot be cancelled)",
      positionalArgs: ["id"],
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", description: "Rule id" },
        },
      },
      outputSchema: { type: "object" },
      handler: (input) => deps.flow.cancel(requireId(input)),
    },
    {
      id: "flow.run",
      domain: "flow",
      action: "run",
      kind: "command",
      destructive: true,
      description:
        "Run a task-flow rule now (skips conditions, normal dispatch, still at most once for once-rules; retries failed or interrupted once-rules)",
      positionalArgs: ["id"],
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", description: "Rule id" },
        },
      },
      outputSchema: { type: "object" },
      handler: (input) => deps.flow.run(requireId(input)),
    },
    {
      id: "flow.check",
      domain: "flow",
      action: "check",
      kind: "command",
      description: "Trigger an immediate scan and condition check for one or all active rules",
      positionalArgs: ["id"],
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Optional rule id to check" },
        },
      },
      outputSchema: { type: "object" },
      handler: async (input) => {
        const id = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
        await deps.flow.check(id);
        return { ok: true };
      },
    },
    {
      id: "flow.catalog",
      domain: "flow",
      action: "catalog",
      kind: "query",
      description: "List available task-flow triggers, conditions, and action commands",
      inputSchema: {
        type: "object",
        properties: {},
      },
      outputSchema: { type: "object" },
      handler: () => ({
        triggers: deps.getTriggers().map((t) => ({
          id: t.id,
          title: t.title,
          description: t.description,
          paramsSchema: t.paramsSchema,
          ...(t.dataSchema ? { dataSchema: t.dataSchema } : {}),
        })),
        conditions: deps.getConditions().map((c) => ({
          id: c.id,
          title: c.title,
          description: c.description,
          paramsSchema: c.paramsSchema,
        })),
        actions: deps
          .listCommands()
          .filter((c) => c.automationAction === true)
          .map((c) => ({
            id: c.id,
            description: c.description,
            inputSchema: c.inputSchema,
            ...(c.safeguardOverrides ? { safeguardOverrides: c.safeguardOverrides } : {}),
          })),
      }),
    },
    {
      id: "flow.notify",
      domain: "flow",
      action: "notify",
      kind: "command",
      automationAction: true,
      description: "Send a notification through Mira's shared notification service",
      inputSchema: {
        type: "object",
        required: ["message"],
        properties: {
          title: { type: "string", description: "Optional notification title" },
          message: { type: "string", description: "Notification body message" },
          tone: {
            type: "string",
            enum: ["default", "brand", "success", "warning", "danger"],
            description: "Optional notification tone",
          },
        },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
      handler: (input) => {
        const message = typeof input.message === "string" ? input.message.trim() : "";
        if (!message) {
          throw new Error('Parameter "message" is required');
        }
        const title =
          typeof input.title === "string" && input.title.trim()
            ? input.title.trim()
            : getMessages(deps.uiLanguage()).defaultNotifyTitle;
        const tone =
          typeof input.tone === "string" && VALID_TONES.has(input.tone as PluginTone)
            ? (input.tone as PluginTone)
            : undefined;
        deps.notify({
          title,
          message,
          ...(tone ? { tone } : {}),
        });
        return { ok: true };
      },
    },
  ];
}
