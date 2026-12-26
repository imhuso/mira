import { parseOptionalCwd, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerHabitsRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "habits.list",
    domain: "habits",
    action: "list",
    kind: "query",
    description: "List recorded project habits",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
        category: {
          type: "string",
          description: "Optional habit category filter",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const cwd = parseOptionalCwd(p.cwd);
      let category: string | undefined;
      if (p.category !== undefined && p.category !== null) {
        if (typeof p.category !== "string") {
          throw new RpcParamError('Invalid "category": expected string');
        }
        category = p.category.trim() || undefined;
      }
      return ctx.habits.list({
        ...(cwd ? { cwd } : {}),
        ...(category ? { category } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "habits.forget",
    domain: "habits",
    action: "forget",
    kind: "command",
    description: "Delete a recorded habit entry by id",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Habit record id to remove",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory path",
        },
      },
      required: ["id"],
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.habits.forget({
        id,
        ...(cwd ? { cwd } : {}),
      });
    },
  });
}
