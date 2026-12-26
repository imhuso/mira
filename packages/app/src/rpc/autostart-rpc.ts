import type { AutostartConfigPatch } from "@mira/ui-api";
import { AutostartError } from "../autostart/autostart-service.ts";
import { isRecord } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseOptionalBooleanParam(
  raw: unknown,
  name: string,
): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "on" || lower === "true" || lower === "1") {
      return true;
    }
    if (lower === "off" || lower === "false" || lower === "0") {
      return false;
    }
  }
  throw new RpcParamError(
    `Parameter "${name}" must be a boolean (true/false/on/off)`,
  );
}

const AUTOSTART_OUTPUT_SCHEMA = {
  type: "object",
  required: ["supported", "installed", "config"],
  properties: {
    supported: { type: "boolean" },
    installed: { type: "boolean" },
    config: {
      type: "object",
      required: ["enabled", "minimized"],
      properties: {
        enabled: { type: "boolean" },
        minimized: { type: "boolean" },
      },
    },
    manifestPath: { type: "string" },
    targetPath: { type: "string" },
    unsupportedReason: { type: "string" },
  },
} as const;

export function registerAutostartRpcCommands(ctx: RpcContext): void {
  const wrap = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof AutostartError) {
        throw new RpcParamError(err.message);
      }
      throw err;
    }
  };

  ctx.commands.register({
    id: "autostart.get",
    domain: "autostart",
    action: "get",
    aliases: ["status"],
    kind: "query",
    description:
      "Return desktop launch-at-login settings and OS login-item installation state",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: AUTOSTART_OUTPUT_SCHEMA,
    handler: () => ctx.autostart.getStatus(),
  });

  ctx.commands.register({
    id: "autostart.set",
    domain: "autostart",
    action: "set",
    kind: "command",
    description:
      "Update desktop launch-at-login and silent tray startup settings",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "boolean",
          description: "Launch Mira automatically when logging in (on|off)",
        },
        minimized: {
          type: "boolean",
          description:
            "Start silently in the system tray without opening the main window (on|off)",
        },
      },
    },
    outputSchema: AUTOSTART_OUTPUT_SCHEMA,
    handler: (params) => {
      const p = isRecord(params) ? params : {};
      const enabled = parseOptionalBooleanParam(p.enabled, "enabled");
      const minimized = parseOptionalBooleanParam(p.minimized, "minimized");
      if (enabled === undefined && minimized === undefined) {
        return ctx.autostart.getStatus();
      }
      const patch: AutostartConfigPatch = {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(minimized !== undefined ? { minimized } : {}),
      };
      return wrap(() => ctx.autostart.update(patch));
    },
  });

  ctx.commands.register({
    id: "autostart.enable",
    domain: "autostart",
    action: "enable",
    kind: "command",
    description: "Enable launching the Mira desktop app automatically on login",
    inputSchema: {
      type: "object",
      properties: {
        minimized: {
          type: "boolean",
          description:
            "Start silently in the system tray without opening the main window (on|off)",
        },
      },
    },
    outputSchema: AUTOSTART_OUTPUT_SCHEMA,
    handler: (params) => {
      const p = isRecord(params) ? params : {};
      const minimized = parseOptionalBooleanParam(p.minimized, "minimized");
      return wrap(() =>
        ctx.autostart.update({
          enabled: true,
          ...(minimized !== undefined ? { minimized } : {}),
        }),
      );
    },
  });

  ctx.commands.register({
    id: "autostart.disable",
    domain: "autostart",
    action: "disable",
    kind: "command",
    description: "Disable launching the Mira desktop app automatically on login",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: AUTOSTART_OUTPUT_SCHEMA,
    handler: () => wrap(() => ctx.autostart.update({ enabled: false })),
  });
}
