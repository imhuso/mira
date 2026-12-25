import type { RpcContext } from "./types.ts";

export function registerHeavyTasksRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "heavyTasks.status",
    domain: "heavyTasks",
    action: "status",
    kind: "query",
    description:
      "Show machine-wide heavy command slots, active holders, and queued waiters",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: {
      type: "object",
      required: ["enabled", "limit", "holders", "waiting"],
      properties: {
        enabled: { type: "boolean" },
        limit: { type: "integer" },
        holders: { type: "array" },
        waiting: { type: "array" },
      },
    },
    handler: () => ctx.heavyTasks.snapshot(),
  });
}
