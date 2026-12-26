import type { StatusLinePreset, StatusUsageDisplayMode } from "@mira/ui-api";
import { RpcParamError, type RpcContext } from "./types.ts";

const VALID_PRESETS = new Set<StatusLinePreset>([
  "minimal",
  "default",
  "full",
  "custom",
]);

const VALID_USAGE_DISPLAY = new Set<StatusUsageDisplayMode>([
  "used",
  "remaining",
]);

function parseOptionalStringArray(
  value: unknown,
  paramName: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new RpcParamError(`Parameter "${paramName}" must be an array of strings`);
  }
  return value;
}

export function registerStatusRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "status.get",
    domain: "status",
    action: "get",
    aliases: ["show"],
    kind: "query",
    description: "Return the aggregated status line items for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Target session id (defaults to the most recent active session)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["sessionId", "enabled", "preset", "hidden", "items", "updatedAt"],
      properties: {
        sessionId: { type: "string" },
        enabled: { type: "boolean" },
        preset: {
          type: "string",
          enum: ["minimal", "default", "full", "custom"],
        },
        hidden: { type: "array", items: { type: "string" } },
        leftOrder: { type: "array", items: { type: "string" } },
        centerOrder: { type: "array", items: { type: "string" } },
        rightOrder: { type: "array", items: { type: "string" } },
        usageDisplay: { type: "string", enum: ["used", "remaining"] },
        items: { type: "array" },
        updatedAt: { type: "number" },
      },
    },
    handler: (p) => {
      if (p.sessionId !== undefined && typeof p.sessionId !== "string") {
        throw new RpcParamError('Parameter "sessionId" must be a string');
      }
      return ctx.status.getSnapshot(
        typeof p.sessionId === "string" ? p.sessionId : undefined,
      );
    },
  });

  ctx.commands.register({
    id: "status.configure",
    domain: "status",
    action: "configure",
    kind: "command",
    description:
      "Configure session status line visibility, preset (minimal|default|full|custom), hidden items, and left/center/right ordering",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "boolean",
          description: "Whether the session status line is enabled",
        },
        preset: {
          type: "string",
          enum: ["minimal", "default", "full", "custom"],
          description: "Density preset (minimal, default, full, custom)",
        },
        hidden: {
          type: "array",
          items: { type: "string" },
          description:
            "List of status item ids to hide (JSON array, e.g. '[\"session.cost\"]')",
        },
        leftOrder: {
          type: "array",
          items: { type: "string" },
          description: "Ordered status item ids placed in the left group",
        },
        centerOrder: {
          type: "array",
          items: { type: "string" },
          description: "Ordered status item ids placed in the center group",
        },
        rightOrder: {
          type: "array",
          items: { type: "string" },
          description: "Ordered status item ids placed in the right group",
        },
        usageDisplay: {
          type: "string",
          enum: ["used", "remaining"],
          description:
            "How provider quota percentage is displayed in session.usage (used | remaining)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["enabled", "preset", "hidden"],
      properties: {
        enabled: { type: "boolean" },
        preset: {
          type: "string",
          enum: ["minimal", "default", "full", "custom"],
        },
        hidden: { type: "array", items: { type: "string" } },
        leftOrder: { type: "array", items: { type: "string" } },
        centerOrder: { type: "array", items: { type: "string" } },
        rightOrder: { type: "array", items: { type: "string" } },
        usageDisplay: {
          type: "string",
          enum: ["used", "remaining"],
        },
      },
    },
    handler: (p) => {
      let enabled: boolean | undefined;
      if (p.enabled !== undefined) {
        if (typeof p.enabled !== "boolean") {
          throw new RpcParamError('Parameter "enabled" must be a boolean');
        }
        enabled = p.enabled;
      }

      let preset: StatusLinePreset | undefined;
      if (p.preset !== undefined) {
        if (
          typeof p.preset !== "string" ||
          !VALID_PRESETS.has(p.preset as StatusLinePreset)
        ) {
          throw new RpcParamError(
            'Parameter "preset" must be one of: minimal, default, full, custom',
          );
        }
        preset = p.preset as StatusLinePreset;
      }

      const hidden = parseOptionalStringArray(p.hidden, "hidden");
      const leftOrder = parseOptionalStringArray(p.leftOrder, "leftOrder");
      const centerOrder = parseOptionalStringArray(p.centerOrder, "centerOrder");
      const rightOrder = parseOptionalStringArray(p.rightOrder, "rightOrder");

      let usageDisplay: StatusUsageDisplayMode | undefined;
      if (p.usageDisplay !== undefined) {
        if (
          typeof p.usageDisplay !== "string" ||
          !VALID_USAGE_DISPLAY.has(p.usageDisplay as StatusUsageDisplayMode)
        ) {
          throw new RpcParamError(
            'Parameter "usageDisplay" must be one of: used, remaining',
          );
        }
        usageDisplay = p.usageDisplay as StatusUsageDisplayMode;
      }

      if (
        enabled === undefined &&
        preset === undefined &&
        hidden === undefined &&
        leftOrder === undefined &&
        centerOrder === undefined &&
        rightOrder === undefined &&
        usageDisplay === undefined
      ) {
        return ctx.status.getConfig();
      }
      return ctx.status.configure({
        enabled,
        preset,
        hidden,
        leftOrder,
        centerOrder,
        rightOrder,
        usageDisplay,
      });
    },
  });
}
