import type { PresenceModeInput } from "../presence-service.ts";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const PRESENCE_MODES: readonly PresenceModeInput[] = ["present", "away", "auto"];

export function registerPresenceRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "presence.get",
    domain: "presence",
    action: "get",
    kind: "query",
    description: "Show whether the owner is present or away, and why",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.presence.get(),
  });

  ctx.commands.register({
    id: "presence.set",
    domain: "presence",
    action: "set",
    kind: "command",
    description:
      "Mark the owner present or away (manual override), or return to automatic detection",
    positionalArgs: ["mode"],
    inputSchema: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: {
          type: "string",
          enum: [...PRESENCE_MODES],
          description: "present | away | auto (follow display sleep + idle time)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const mode = requireString(p, "mode") as PresenceModeInput;
      if (!PRESENCE_MODES.includes(mode)) {
        throw new RpcParamError(`Invalid "mode": expected one of ${PRESENCE_MODES.join(", ")}`);
      }
      if (mode === "auto") {
        return ctx.presence.set("auto");
      }
      // Manual present/away is the global unattended switch: one state, batch + report stay consistent.
      await ctx.unattended.set({ scope: "all", on: mode === "away" });
      return ctx.presence.get();
    },
  });
}
