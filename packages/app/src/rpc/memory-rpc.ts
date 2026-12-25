import {
  parseOptionalCwd,
  parseScopeParam,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseOptionalBool(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return raw;
  throw new RpcParamError(`Invalid "${field}": expected boolean`);
}

function parseOptionalInt(
  raw: unknown,
  field: string,
  min: number,
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= min) {
    return raw;
  }
  throw new RpcParamError(`Invalid "${field}": expected integer >= ${min}`);
}

export function registerMemoryRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "memory.list",
    domain: "memory",
    action: "list",
    kind: "query",
    description: "List stored memories for the active scope and provider",
    inputSchema: {
      type: "object",
      properties: {
        global: {
          type: "boolean",
          description: "Use global memory scope instead of current project",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
        offset: {
          type: "integer",
          description: "Pagination offset (default 0)",
        },
        limit: {
          type: "integer",
          description: "Maximum items to return (default 100)",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) =>
      ctx.memory.list({
        ...(parseOptionalCwd(p.cwd) ? { cwd: parseOptionalCwd(p.cwd) } : {}),
        ...(parseOptionalBool(p.global, "global") !== undefined
          ? { global: parseOptionalBool(p.global, "global") }
          : {}),
        ...(parseOptionalInt(p.offset, "offset", 0) !== undefined
          ? { offset: parseOptionalInt(p.offset, "offset", 0) }
          : {}),
        ...(parseOptionalInt(p.limit, "limit", 1) !== undefined
          ? { limit: parseOptionalInt(p.limit, "limit", 1) }
          : {}),
      }),
  });

  ctx.commands.register({
    id: "memory.add",
    domain: "memory",
    action: "add",
    kind: "command",
    description: "Add a memory item via the active memory provider",
    positionalArgs: ["content"],
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: {
          type: "string",
          description: "Memory content to store",
        },
        context: {
          type: "string",
          description: "Optional topic or context tag",
        },
        global: {
          type: "boolean",
          description: "Store in global memory scope instead of project scope",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const content = requireString(p, "content");
      const context =
        typeof p.context === "string" && p.context.trim().length > 0
          ? p.context.trim()
          : undefined;
      const globalFlag = parseOptionalBool(p.global, "global");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.memory.add({
        content,
        ...(context ? { context } : {}),
        ...(globalFlag !== undefined ? { global: globalFlag } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "memory.forget",
    domain: "memory",
    action: "forget",
    kind: "command",
    description: "Forget (delete or invalidate) a memory item by id",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Memory item identifier",
        },
        global: {
          type: "boolean",
          description: "Target global memory scope",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id");
      const globalFlag = parseOptionalBool(p.global, "global");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.memory.forget({
        id,
        ...(globalFlag !== undefined ? { global: globalFlag } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "memory.search",
    domain: "memory",
    action: "search",
    kind: "query",
    description:
      "Search memories (semantic recall when supported, or full-text filter fallback)",
    positionalArgs: ["query"],
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Search query text",
        },
        limit: {
          type: "integer",
          description: "Maximum results to return (default 20)",
        },
        global: {
          type: "boolean",
          description: "Search global memory scope",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const query = requireString(p, "query");
      const limit = parseOptionalInt(p.limit, "limit", 1);
      const globalFlag = parseOptionalBool(p.global, "global");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.memory.search({
        query,
        ...(limit !== undefined ? { limit } : {}),
        ...(globalFlag !== undefined ? { global: globalFlag } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "memory.reflect",
    domain: "memory",
    action: "reflect",
    kind: "query",
    description:
      "Synthesize an answer from accumulated memories (returns business error if unsupported)",
    positionalArgs: ["question"],
    inputSchema: {
      type: "object",
      required: ["question"],
      properties: {
        question: {
          type: "string",
          description: "Question to reflect on",
        },
        global: {
          type: "boolean",
          description: "Reflect over global memory scope",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const question = requireString(p, "question");
      const globalFlag = parseOptionalBool(p.global, "global");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.memory.reflect({
        question,
        ...(globalFlag !== undefined ? { global: globalFlag } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "memory.status",
    domain: "memory",
    action: "status",
    kind: "query",
    description:
      "Show active memory provider, scope, bank/file name, configuration, mental models, and last error",
    inputSchema: {
      type: "object",
      properties: {
        global: {
          type: "boolean",
          description: "Inspect global memory scope",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const globalFlag = parseOptionalBool(p.global, "global");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.memory.getStatus({
        ...(globalFlag !== undefined ? { global: globalFlag } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "memory.config.set",
    domain: "memory",
    action: "config.set",
    kind: "command",
    description:
      "Update or reset a memory config setting (provider, inject, scoping, retainEveryNTurns, recallTimeoutMs, injectMaxChars, a provider option <providerId>.<key>, or all with null/inherit)",
    positionalArgs: ["key", "value"],
    inputSchema: {
      type: "object",
      required: ["key", "value"],
      properties: {
        key: {
          type: "string",
          description:
            "Config key: provider | inject | scoping | retainEveryNTurns | recallTimeoutMs | injectMaxChars | <providerId>.<key> | all",
        },
        value: {
          description:
            'New setting value, or null / "inherit" to clear a scoped override back to global',
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description:
            "Target layer / 目标层: global = ~/.mira/config.yml (all projects / 本机所有项目); " +
            "project = <repo>/.mira/config.yml (committed to git / 提交进 git); " +
            "local = ~/.mira/projects/<id>/config.yml (this machine only, outside the repo / 仅本机、在仓库外). " +
            "Default: local when --cwd is given, otherwise global / 默认：给了 --cwd 时为 local，否则 global",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Project directory; without --scope the change applies to this project only (local layer) / 项目目录；不给 --scope 时只改本项目（local 层）",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const key = requireString(p, "key");
      if (!("value" in p) || p.value === undefined) {
        throw new RpcParamError('Missing required parameter "value"');
      }
      const cwd = parseOptionalCwd(p.cwd);
      const scope = parseScopeParam(p.scope, cwd ? "local" : "global");
      return ctx.memory.setConfigKey(key, p.value, scope, cwd);
    },
  });
}
