import {
  MAX_POWER_GRACE_SECONDS,
  MAX_POWER_MAX_HOLD_MINUTES,
  MIN_POWER_GRACE_SECONDS,
  MIN_POWER_MAX_HOLD_MINUTES,
} from "../mira-config.ts";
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

function parseOptionalIntParam(
  raw: unknown,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < min ||
    raw > max
  ) {
    throw new RpcParamError(
      `Parameter "${name}" must be an integer between ${min} and ${max}`,
    );
  }
  return raw;
}

export function registerPowerRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "power.get",
    domain: "power",
    action: "get",
    aliases: ["status"],
    kind: "query",
    description:
      "Return keep-running and sleep-prevention settings along with current assertion state",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: {
      type: "object",
      required: [
        "config",
        "state",
        "graceRemainingSeconds",
        "heldSeconds",
        "supported",
        "maxHoldReached",
        "updatedAt",
      ],
      properties: {
        config: {
          type: "object",
          properties: {
            keepRunning: { type: "boolean" },
            preventSleep: { type: "boolean" },
            graceSeconds: { type: "integer" },
            maxHoldMinutes: { type: "integer" },
          },
        },
        state: { type: "string", enum: ["idle", "holding", "grace"] },
        graceRemainingSeconds: { type: "integer" },
        heldSeconds: { type: "integer" },
        supported: { type: "boolean" },
        unsupportedReason: { type: "string" },
        maxHoldReached: { type: "boolean" },
        updatedAt: { type: "number" },
      },
    },
    handler: () => ctx.power.getStatus(),
  });

  ctx.commands.register({
    id: "power.set",
    domain: "power",
    action: "set",
    kind: "command",
    description:
      "Update keep-running and sleep-prevention settings (effective immediately)",
    inputSchema: {
      type: "object",
      properties: {
        keepRunning: {
          type: "boolean",
          description: "Keep running in tray when closing the window (on|off)",
        },
        preventSleep: {
          type: "boolean",
          description: "Prevent idle system sleep while tasks are running (on|off)",
        },
        grace: {
          type: "integer",
          description: `Grace period in seconds after tasks finish (${MIN_POWER_GRACE_SECONDS}-${MAX_POWER_GRACE_SECONDS})`,
        },
        graceSeconds: {
          type: "integer",
          description: `Alias for --grace (${MIN_POWER_GRACE_SECONDS}-${MAX_POWER_GRACE_SECONDS})`,
        },
        maxHold: {
          type: "integer",
          description: `Maximum continuous hold duration in minutes (${MIN_POWER_MAX_HOLD_MINUTES}-${MAX_POWER_MAX_HOLD_MINUTES})`,
        },
        maxHoldMinutes: {
          type: "integer",
          description: `Alias for --max-hold (${MIN_POWER_MAX_HOLD_MINUTES}-${MAX_POWER_MAX_HOLD_MINUTES})`,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "config",
        "state",
        "graceRemainingSeconds",
        "heldSeconds",
        "supported",
        "maxHoldReached",
        "updatedAt",
      ],
    },
    handler: async (p) => {
      const keepRunning = parseOptionalBooleanParam(
        p.keepRunning,
        "keepRunning",
      );
      const preventSleep = parseOptionalBooleanParam(
        p.preventSleep,
        "preventSleep",
      );

      if (p.grace !== undefined && p.graceSeconds !== undefined) {
        throw new RpcParamError(
          'Specify either "grace" or "graceSeconds", not both',
        );
      }
      const rawGrace = p.graceSeconds !== undefined ? p.graceSeconds : p.grace;
      const graceSeconds = parseOptionalIntParam(
        rawGrace,
        p.graceSeconds !== undefined ? "graceSeconds" : "grace",
        MIN_POWER_GRACE_SECONDS,
        MAX_POWER_GRACE_SECONDS,
      );

      if (p.maxHold !== undefined && p.maxHoldMinutes !== undefined) {
        throw new RpcParamError(
          'Specify either "maxHold" or "maxHoldMinutes", not both',
        );
      }
      const rawMaxHold =
        p.maxHoldMinutes !== undefined ? p.maxHoldMinutes : p.maxHold;
      const maxHoldMinutes = parseOptionalIntParam(
        rawMaxHold,
        p.maxHoldMinutes !== undefined ? "maxHoldMinutes" : "maxHold",
        MIN_POWER_MAX_HOLD_MINUTES,
        MAX_POWER_MAX_HOLD_MINUTES,
      );

      if (
        keepRunning === undefined &&
        preventSleep === undefined &&
        graceSeconds === undefined &&
        maxHoldMinutes === undefined
      ) {
        return ctx.power.getStatus();
      }

      return ctx.power.updateConfig({
        ...(keepRunning !== undefined ? { keepRunning } : {}),
        ...(preventSleep !== undefined ? { preventSleep } : {}),
        ...(graceSeconds !== undefined ? { graceSeconds } : {}),
        ...(maxHoldMinutes !== undefined ? { maxHoldMinutes } : {}),
      });
    },
  });
}
