import type { JsonSchema } from "@mira/ui-api";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const STATE_SCHEMA: JsonSchema = {
  type: "object",
  required: ["enabled", "count"],
  properties: {
    enabled: { type: "boolean" },
    count: { type: "integer", description: "Recorded entries" },
  },
};

export function registerDebugLogRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "debugLog.status",
    domain: "debugLog",
    action: "status",
    kind: "query",
    description: "Return whether the debug log is recording and how many entries it holds",
    inputSchema: { type: "object", properties: {} },
    outputSchema: STATE_SCHEMA,
    handler: () => ctx.debugLog.getState(),
  });

  ctx.commands.register({
    id: "debugLog.set",
    domain: "debugLog",
    action: "set",
    kind: "command",
    positionalArgs: ["state"],
    description:
      "Start (on) or stop (off) recording commands, events and failures for troubleshooting. Message text is not recorded; starting clears the previous recording",
    inputSchema: {
      type: "object",
      required: ["state"],
      properties: { state: { type: "string", enum: ["on", "off"] } },
    },
    outputSchema: STATE_SCHEMA,
    handler: (p) => {
      if (p.state !== "on" && p.state !== "off") {
        throw new RpcParamError('Parameter "state" must be "on" or "off"');
      }
      return ctx.debugLog.setEnabled(p.state === "on");
    },
  });

  ctx.commands.register({
    id: "debugLog.show",
    domain: "debugLog",
    action: "show",
    kind: "query",
    description: "Return the recorded debug log as text, oldest entry first",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string" } },
    },
    handler: () => ({ text: ctx.debugLog.getText() }),
  });

  ctx.commands.register({
    id: "debugLog.record",
    domain: "debugLog",
    action: "record",
    kind: "command",
    positionalArgs: ["name"],
    description: "Add an entry to the debug log; ignored while it is off",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "What happened, e.g. composer.esc" },
        detail: { type: "object", description: "Numbers, switches and IDs; other text is left out" },
      },
    },
    handler: (p) => {
      ctx.debugLog.record("ui", requireString(p, "name").slice(0, 80), p.detail);
      return { ok: true };
    },
  });
}
