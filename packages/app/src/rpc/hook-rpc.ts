import { optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerHookRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "hook.list",
    domain: "hook",
    action: "list",
    kind: "query",
    description:
      "List registered hooks with fail mode (open/closed) and call/block/failure metrics",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.hooks.listHooks(),
  });

  ctx.commands.register({
    id: "hook.rules",
    domain: "hook",
    action: "rules",
    kind: "query",
    description:
      "List effective danger-floor guard rules (built-in + configured + compatibility rules)",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory to evaluate layered rules and skips",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const cwd = optionalString(p, "cwd");
      return ctx.hooks.listDangerFloorRules(cwd);
    },
  });

  ctx.commands.register({
    id: "hook.test",
    domain: "hook",
    action: "test",
    kind: "query",
    description:
      "Dry-run tool.before hooks (including danger-floor and plugin guards) against a command or tool invocation",
    positionalArgs: ["command"],
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Optional shell command string to evaluate against hooks",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional working directory for project rules and repo skip lookup",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID for session-scoped hooks",
        },
        toolName: {
          type: "string",
          description: "Optional tool name (defaults to bash when command is supplied)",
        },
        args: {
          type: "object",
          description: "Optional structured tool arguments JSON object",
        },
      },
    },
    handler: (p) => {
      const command = optionalString(p, "command");
      const cwd = optionalString(p, "cwd");
      const sessionId =
        optionalString(p, "sessionId") ?? optionalString(p, "session-id");
      const toolName =
        optionalString(p, "toolName") ??
        optionalString(p, "tool-name") ??
        "bash";
      const rawArgs =
        p.args && typeof p.args === "object" && !Array.isArray(p.args)
          ? (p.args as Record<string, unknown>)
          : undefined;
      if (!command && !rawArgs) {
        throw new RpcParamError(
          'Missing required parameter "command" or "args"',
        );
      }
      return ctx.hooks.evaluate({
        phase: "tool.before",
        toolName,
        ...(sessionId ? { sessionId } : {}),
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
        args: rawArgs ?? (command ? { command } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "hook.skip.add",
    domain: "hook",
    action: "skip.add",
    kind: "command",
    description:
      "Skip a danger-floor rule for a repository (stored in user global ~/.mira/config.yml)",
    positionalArgs: ["ruleId"],
    inputSchema: {
      type: "object",
      required: ["ruleId"],
      properties: {
        ruleId: {
          type: "string",
          description: "Danger-floor rule ID to skip for this repository",
        },
        repo: {
          type: "string",
          format: "local-path",
          description: "Repository path (defaults to current working directory)",
        },
      },
    },
    handler: (p) => {
      const ruleId = requireString(p, "ruleId");
      const repo = optionalString(p, "repo") ?? process.cwd();
      return ctx.hooks.addSkipRule(ruleId, repo);
    },
  });

  ctx.commands.register({
    id: "hook.skip.list",
    domain: "hook",
    action: "skip.list",
    kind: "query",
    description: "List repository-scoped danger-floor skip rules",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const repo = optionalString(p, "repo");
      return ctx.hooks.listSkipRules(repo);
    },
  });

  ctx.commands.register({
    id: "hook.skip.remove",
    domain: "hook",
    action: "skip.remove",
    kind: "command",
    description: "Remove a repository-scoped danger-floor skip rule",
    positionalArgs: ["ruleId"],
    inputSchema: {
      type: "object",
      required: ["ruleId"],
      properties: {
        ruleId: {
          type: "string",
          description: "Danger-floor rule ID to restore",
        },
        repo: {
          type: "string",
          format: "local-path",
          description: "Repository path (defaults to current working directory)",
        },
      },
    },
    handler: (p) => {
      const ruleId = requireString(p, "ruleId");
      const repo = optionalString(p, "repo") ?? process.cwd();
      return ctx.hooks.removeSkipRule(ruleId, repo);
    },
  });
}
