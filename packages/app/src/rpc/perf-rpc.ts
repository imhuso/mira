import type { Store } from "@mira/store-api";
import {
  MAX_PERF_INTERVAL_MS,
  MIN_PERF_INTERVAL_MS,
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

function parseOptionalIntervalParam(
  raw: unknown,
  name: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const num =
    typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : raw;
  if (
    typeof num !== "number" ||
    !Number.isInteger(num) ||
    num < MIN_PERF_INTERVAL_MS ||
    num > MAX_PERF_INTERVAL_MS
  ) {
    throw new RpcParamError(
      `Parameter "${name}" must be an integer between ${MIN_PERF_INTERVAL_MS} and ${MAX_PERF_INTERVAL_MS}`,
    );
  }
  return num;
}

export function registerPerfRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "perf.get",
    domain: "perf",
    action: "get",
    aliases: ["config", "status"],
    kind: "query",
    description:
      "Return the performance HUD visibility and sampling interval settings",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: {
      type: "object",
      required: ["enabled", "intervalMs"],
      properties: {
        enabled: { type: "boolean" },
        intervalMs: { type: "integer" },
      },
    },
    handler: () => ctx.perf.getConfig(),
  });

  ctx.commands.register({
    id: "perf.set",
    domain: "perf",
    action: "set",
    kind: "command",
    positionalArgs: ["state"],
    description:
      "Update performance HUD visibility (on|off|toggle) and/or sampling interval in milliseconds",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          enum: ["on", "off", "toggle", "true", "false"],
          description:
            "Optional positional shorthand: on, off, or toggle",
        },
        enabled: {
          type: "boolean",
          description: "Show or hide the bottom-right performance HUD",
        },
        intervalMs: {
          type: "integer",
          description: `Sampling interval in milliseconds (${MIN_PERF_INTERVAL_MS}-${MAX_PERF_INTERVAL_MS})`,
        },
        interval: {
          type: "integer",
          description: `Alias for --intervalMs (${MIN_PERF_INTERVAL_MS}-${MAX_PERF_INTERVAL_MS})`,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["enabled", "intervalMs"],
      properties: {
        enabled: { type: "boolean" },
        intervalMs: { type: "integer" },
      },
    },
    handler: (p) => {
      let enabled = parseOptionalBooleanParam(p.enabled, "enabled");
      if (p.state !== undefined) {
        if (enabled !== undefined) {
          throw new RpcParamError(
            'Specify either positional "state" or "--enabled", not both',
          );
        }
        if (typeof p.state !== "string") {
          throw new RpcParamError(
            'Parameter "state" must be one of: on, off, toggle',
          );
        }
        const norm = p.state.trim().toLowerCase();
        if (norm === "toggle") {
          enabled = !ctx.perf.getConfig().enabled;
        } else if (norm === "on" || norm === "true" || norm === "1") {
          enabled = true;
        } else if (norm === "off" || norm === "false" || norm === "0") {
          enabled = false;
        } else {
          throw new RpcParamError(
            `Invalid state "${p.state}"; expected on, off, or toggle`,
          );
        }
      }

      if (p.interval !== undefined && p.intervalMs !== undefined) {
        throw new RpcParamError(
          'Specify either "--interval" or "--intervalMs", not both',
        );
      }
      const intervalMs =
        parseOptionalIntervalParam(p.intervalMs, "intervalMs") ??
        parseOptionalIntervalParam(p.interval, "interval");

      if (enabled === undefined && intervalMs === undefined) {
        throw new RpcParamError(
          "Provide at least one setting to update (on|off|toggle, --enabled, or --intervalMs)",
        );
      }
      return ctx.perf.updateConfig({ enabled, intervalMs });
    },
  });

  ctx.commands.register({
    id: "perf.toggle",
    domain: "perf",
    action: "toggle",
    kind: "command",
    description: "Toggle the bottom-right performance HUD on or off",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: {
      type: "object",
      required: ["enabled", "intervalMs"],
      properties: {
        enabled: { type: "boolean" },
        intervalMs: { type: "integer" },
      },
    },
    handler: () => ctx.perf.toggle(),
  });

  ctx.commands.register({
    id: "perf.snapshot",
    domain: "perf",
    action: "snapshot",
    aliases: ["show", "metrics"],
    kind: "query",
    description:
      "Sample real-time Core, process-tree, system, SQLite, and session workload performance metrics",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: {
      type: "object",
      required: [
        "config",
        "core",
        "processTree",
        "system",
        "storage",
        "workload",
        "sampledAt",
      ],
    },
    handler: () => ctx.perf.getSnapshot(),
  });

  ctx.commands.register({
    id: "db.compact",
    domain: "db",
    action: "compact",
    kind: "command",
    description:
      "Prune stale SQLite rows, reclaim free pages (or run full VACUUM), and truncate the WAL",
    inputSchema: {
      type: "object",
      properties: {
        vacuum: {
          type: "boolean",
          description:
            "Run full SQLite VACUUM in addition to incremental vacuum (default: false)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "beforeBytes",
        "afterBytes",
        "reclaimedBytes",
        "vacuumed",
        "pruned",
      ],
      properties: {
        beforeBytes: { type: "integer" },
        afterBytes: { type: "integer" },
        reclaimedBytes: { type: "integer" },
        vacuumed: { type: "boolean" },
        pruned: { type: "object" },
      },
    },
    handler: (p) => {
      const vacuum = parseOptionalBooleanParam(p.vacuum, "vacuum") ?? false;
      const store = ctx.kernel.services.tryGet<Store>("store");
      if (!store?.compactStorage) {
        return {
          beforeBytes: 0,
          afterBytes: 0,
          reclaimedBytes: 0,
          vacuumed: false,
          pruned: {
            inboxDeleted: 0,
            agentsDeleted: 0,
            orphanEventsDeleted: 0,
          },
        };
      }
      return store.compactStorage({ vacuum });
    },
  });
}
