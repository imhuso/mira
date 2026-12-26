import type { AutopilotEventKind, AutopilotMode } from "@mira/store-api";
import {
  AUTOPILOT_EVENT_KINDS,
  AUTOPILOT_MAX_TARGET,
  isCliSurfaceCaller,
} from "./autopilot-service.ts";
import { AUTOPILOT_COPILOT_GUIDE } from "./autopilot-guide.ts";
import { optionalString, requireString } from "../rpc/params.ts";
import { RpcParamError, type RpcContext } from "../rpc/types.ts";

const CWD_SCHEMA = {
  type: "string",
  format: "local-path",
  description: "Project working directory",
} as const;

const DRIVER_EPOCH_SCHEMA = {
  type: "integer",
  description:
    "Optional driver generation returned by start/switch-driver; checked for CLI callers to reject superseded drivers",
} as const;

const VALID_EVENT_KINDS = new Set<string>(AUTOPILOT_EVENT_KINDS);

function parseOptionalDriverEpoch(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new RpcParamError('Parameter "driverEpoch" must be a positive integer');
  }
  return raw;
}

function parseOptionalCursorMap(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RpcParamError('Parameter "cursors" must be an object mapping cwd to seq');
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      throw new RpcParamError(`Invalid cursor for "${k}": expected a non-negative integer`);
    }
    out[k] = v;
  }
  return out;
}

function parseOptionalEpochMap(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RpcParamError(
      'Parameter "driverEpochs" must be an object mapping cwd to driverEpoch',
    );
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
      throw new RpcParamError(`Invalid driverEpoch for "${k}": expected a positive integer`);
    }
    out[k] = v;
  }
  return out;
}

function parseCwds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new RpcParamError('Parameter "cwds" must be a non-empty array of paths');
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new RpcParamError('Parameter "cwds" must contain non-empty path strings');
    }
    out.push(entry.trim());
  }
  return out;
}

function parseEventKinds(raw: unknown): readonly AutopilotEventKind[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new RpcParamError('Parameter "kinds" must be a non-empty array of event kinds');
  }
  const result: AutopilotEventKind[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_EVENT_KINDS.has(item.trim())) {
      throw new RpcParamError(
        `Invalid event kind "${String(item)}". Valid kinds: ${AUTOPILOT_EVENT_KINDS.join(", ")}`,
      );
    }
    const kind = item.trim() as AutopilotEventKind;
    if (!result.includes(kind)) result.push(kind);
  }
  return result;
}

function parseTarget(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > AUTOPILOT_MAX_TARGET
  ) {
    throw new RpcParamError(
      `Parameter "target" must be an integer between 1 and ${AUTOPILOT_MAX_TARGET}`,
    );
  }
  return raw;
}

function parseBatchSize(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new RpcParamError('Parameter "batchSize" must be a positive integer');
  }
  return raw;
}

export function registerAutopilotRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "autopilot.start",
    domain: "autopilot",
    action: "start",
    kind: "command",
    description:
      "Start project autopilot: batch-dispatch project issues under the selected driver",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Limit the run to these issue ids (`provider:key` or bare key); other board issues are never picked up",
        },
        target: {
          type: "integer",
          description:
            "Stop after this many issues are delivered (failed issues are replaced and do not count); omit to work until nothing is left",
        },
        batchSize: {
          type: "integer",
          description:
            "Max concurrent issues (positive integer, default 4); above 8 can strain the machine and model quotas",
        },
        mode: {
          type: "string",
          enum: ["rolling", "batch"],
          description: 'Scheduling mode: "rolling" (default, refill immediately) or "batch" (wait for whole batch)',
        },
        driver: {
          type: "string",
          description:
            'Pluggable autopilot driver ID (e.g. "external", "secretary", "unattended", "human", or a plugin driver ID). Run `mira autopilot drivers` to list available drivers.',
        },
        driverLabel: {
          type: "string",
          description:
            'Optional human-readable label for the active driver (e.g. "Antigravity" or "Claude Code")',
        },
        async: {
          type: "boolean",
          description:
            "Return immediately with the initial cursor and dispatch the first batch in background",
        },
        confirmBatches: {
          type: "boolean",
          description:
            "Pause before starting Batch 2+ and emit `batch_approval_pending` so the driver can review or override candidates via `autopilot.advance`",
        },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const rawIds = p.ids;
      let ids: string[] | undefined;
      if (rawIds !== undefined) {
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
          throw new RpcParamError(
            'Parameter "ids" must be a non-empty array of issue ids',
          );
        }
        ids = [];
        for (const raw of rawIds) {
          if (typeof raw !== "string" || raw.trim().length === 0) {
            throw new RpcParamError(
              'Parameter "ids" must contain non-empty strings',
            );
          }
          const normalized = raw.trim();
          if (!ids.includes(normalized)) ids.push(normalized);
        }
      }
      const batchSize = parseBatchSize(p.batchSize);
      const rawMode = optionalString(p, "mode");
      let mode: AutopilotMode | undefined;
      if (rawMode !== undefined) {
        if (rawMode !== "batch" && rawMode !== "rolling") {
          throw new RpcParamError(
            'Parameter "mode" must be "batch" or "rolling"',
          );
        }
        mode = rawMode;
      }
      const rawDriver = p.driver;
      let driver: string | undefined;
      if (rawDriver !== undefined) {
        if (typeof rawDriver !== "string" || rawDriver.trim().length === 0) {
          throw new RpcParamError('Parameter "driver" must be a non-empty string');
        }
        driver = rawDriver.trim();
      }
      const driverLabel = optionalString(p, "driverLabel");
      const target = parseTarget(p.target);
      const asyncStart = p.async === true;
      const confirmBatches = p.confirmBatches === true;
      return ctx.autopilot.start({
        cwd,
        ...(ids !== undefined ? { ids } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(batchSize !== undefined ? { batchSize } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(driver !== undefined ? { driver } : {}),
        ...(driverLabel !== undefined ? { driverLabel } : {}),
        ...(asyncStart ? { async: true } : {}),
        ...(confirmBatches ? { confirmBatches: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.switch-driver",
    domain: "autopilot",
    action: "switch-driver",
    kind: "command",
    description:
      "Switch the active autopilot driver for one, several, or all enabled projects without interrupting active sessions",
    inputSchema: {
      type: "object",
      required: ["driver"],
      properties: {
        cwd: CWD_SCHEMA,
        cwds: {
          type: "array",
          items: { type: "string", format: "local-path" },
          description: "List of project working directories to switch",
        },
        all: {
          type: "boolean",
          description: "Switch all currently enabled autopilot projects",
        },
        driver: {
          type: "string",
          description:
            'Target autopilot driver ID (e.g. "external", "secretary", "unattended", "human", or a plugin driver ID)',
        },
        driverLabel: {
          type: "string",
          description: "Optional human-readable label override for the new driver",
        },
      },
    },
    handler: async (p) => {
      const hasCwd = p.cwd !== undefined;
      const hasCwds = p.cwds !== undefined;
      const hasAll = p.all === true;
      if (p.all !== undefined && typeof p.all !== "boolean") {
        throw new RpcParamError('Parameter "all" must be a boolean');
      }
      const scopeCount = (hasCwd ? 1 : 0) + (hasCwds ? 1 : 0) + (hasAll ? 1 : 0);
      if (scopeCount !== 1) {
        throw new RpcParamError('Pass exactly one of "cwd", "cwds", or "all: true"');
      }
      const driver = requireString(p, "driver");
      const driverLabel = optionalString(p, "driverLabel");
      return ctx.autopilot.switchDriver({
        ...(hasCwd ? { cwd: requireString(p, "cwd") } : {}),
        ...(hasCwds ? { cwds: parseCwds(p.cwds) } : {}),
        ...(hasAll ? { all: true } : {}),
        driver,
        ...(driverLabel !== undefined ? { driverLabel } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.set-target",
    domain: "autopilot",
    action: "set-target",
    kind: "command",
    description:
      "Change how many issues a running autopilot should deliver (`--target N`), or remove the limit (`--all`)",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        target: {
          type: "integer",
          description: "New delivery target, counted from the start of the run",
        },
        all: {
          type: "boolean",
          description: "Remove the target and work until nothing is left",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const cwd = requireString(p, "cwd");
      const target = parseTarget(p.target);
      if ((target !== undefined) === (p.all === true)) {
        throw new RpcParamError('Pass exactly one of "target" or "all"');
      }
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.setTarget({
        cwd,
        target: target ?? null,
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.set-batch-size",
    domain: "autopilot",
    action: "set-batch-size",
    kind: "command",
    description:
      "Change how many issues a running autopilot works on at once (`--batchSize N`) without interrupting running work",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd", "batchSize"],
      properties: {
        cwd: CWD_SCHEMA,
        batchSize: {
          type: "integer",
          description:
            "Max concurrent issues (positive integer); above 8 can strain the machine and model quotas",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const cwd = requireString(p, "cwd");
      const batchSize = parseBatchSize(p.batchSize);
      if (batchSize === undefined) {
        throw new RpcParamError('Parameter "batchSize" is required');
      }
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.setBatchSize({
        cwd,
        batchSize,
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.clear-scope",
    domain: "autopilot",
    action: "clear-scope",
    kind: "command",
    description:
      "Let a running autopilot started with `--ids` pick up all project issues, without interrupting running work",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.clearScope({
        cwd: requireString(p, "cwd"),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.stop",
    domain: "autopilot",
    action: "stop",
    kind: "command",
    description:
      "Stop project autopilot and restore paused automations (`--afterCurrent` finishes current work first)",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        afterCurrent: {
          type: "boolean",
          description: "Start nothing new, finish the work in progress, then stop",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const cwd = requireString(p, "cwd");
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.stop({
        cwd,
        ...(p.afterCurrent === true ? { afterCurrent: true } : {}),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.resume",
    domain: "autopilot",
    action: "resume",
    kind: "command",
    description: "Cancel `stop --afterCurrent` and pick up new issues again",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.resume({
        cwd: requireString(p, "cwd"),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.status",
    domain: "autopilot",
    action: "status",
    kind: "query",
    description: "Get project autopilot status for one project or all projects",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_SCHEMA,
      },
    },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      return ctx.autopilot.status(cwd ? { cwd } : {});
    },
  });

  ctx.commands.register({
    id: "autopilot.batches",
    domain: "autopilot",
    action: "batches",
    kind: "query",
    description: "List autopilot batch history for a project",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        limit: {
          type: "integer",
          description: "Maximum number of most recent batches to return",
        },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const rawLimit = p.limit;
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        if (
          typeof rawLimit !== "number" ||
          !Number.isInteger(rawLimit) ||
          rawLimit < 1
        ) {
          throw new RpcParamError('Parameter "limit" must be a positive integer');
        }
        limit = rawLimit;
      }
      return ctx.autopilot.batches({
        cwd,
        ...(limit !== undefined ? { limit } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.guide",
    domain: "autopilot",
    action: "guide",
    kind: "query",
    description:
      "Print the co-pilot guide for external AI hosts driving autopilot with --driver external",
    inputSchema: { type: "object", properties: {} },
    handler: async () => AUTOPILOT_COPILOT_GUIDE,
  });

  ctx.commands.register({
    id: "autopilot.drivers",
    domain: "autopilot",
    action: "drivers",
    kind: "query",
    description:
      "List all registered autopilot drivers (built-in and plugin-contributed)",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: async () => {
      return ctx.autopilot.listDrivers();
    },
  });

  ctx.commands.register({
    id: "autopilot.events",
    domain: "autopilot",
    action: "events",
    kind: "query",
    description:
      "Read persisted autopilot events for a project after a cursor sequence number",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        after: {
          type: "integer",
          description: "Return events with seq strictly greater than this cursor (default 0)",
        },
        actionableOnly: {
          type: "boolean",
          description: "Only return actionable events requiring driver decision/intervention",
        },
        includeMilestones: {
          type: "boolean",
          description:
            "Also include key lifecycle milestone events (batch_started, batch_completed, item_started, item_progress, issue_updated, user_interjected, item_taken_over, item_reattached, intake_paused, intake_resumed, dispatch_held, dispatch_resumed, driver_changed, autopilot_stopped)",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...AUTOPILOT_EVENT_KINDS] },
          description: "Explicit list of event kinds to return",
        },
        limit: {
          type: "integer",
          description: "Maximum number of events to return (1-500, default 100)",
        },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const rawAfter = p.after;
      let after: number | undefined;
      if (rawAfter !== undefined) {
        if (typeof rawAfter !== "number" || !Number.isInteger(rawAfter) || rawAfter < 0) {
          throw new RpcParamError('Parameter "after" must be a non-negative integer');
        }
        after = rawAfter;
      }
      const rawLimit = p.limit;
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1) {
          throw new RpcParamError('Parameter "limit" must be a positive integer');
        }
        limit = rawLimit;
      }
      const actionableOnly = p.actionableOnly === true;
      const includeMilestones = p.includeMilestones === true;
      const kinds = parseEventKinds(p.kinds);
      return ctx.autopilot.events({
        cwd,
        ...(after !== undefined ? { after } : {}),
        ...(actionableOnly ? { actionableOnly: true } : {}),
        ...(includeMilestones ? { includeMilestones: true } : {}),
        ...(kinds ? { kinds } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.heartbeat",
    domain: "autopilot",
    action: "heartbeat",
    kind: "command",
    description:
      "Report that the external driver is still working on a decision, so the secretary does not take over",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_SCHEMA,
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
      required: ["cwd"],
      additionalProperties: false,
    },
    handler: async (p) => {
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.heartbeat({
        cwd: requireString(p, "cwd"),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.next",
    domain: "autopilot",
    action: "next",
    kind: "query",
    description:
      "Wait for the next autopilot event(s) for one, several, or all enabled projects (returns backlog immediately, or blocks until an event arrives, superseded, or autopilot stops)",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        cwd: CWD_SCHEMA,
        cwds: {
          type: "array",
          items: { type: "string", format: "local-path" },
          description: "Wait across multiple project working directories",
        },
        all: {
          type: "boolean",
          description:
            "Wait across all enabled projects plus any cwd named in cursors",
        },
        after: {
          type: "integer",
          description: "Last seen event cursor seq for single-project wait (default 0)",
        },
        cursors: {
          type: "object",
          description: "Map of project cwd to last seen event seq for multi-project wait",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
        driverEpochs: {
          type: "object",
          description: "Map of project cwd to driverEpoch for multi-project wait",
        },
        actionableOnly: {
          type: "boolean",
          description:
            "Wake only on actionable decision events (and terminal autopilot_stopped)",
        },
        includeMilestones: {
          type: "boolean",
          description:
            "When combined with actionableOnly, also wake on lifecycle milestones (batch_started, batch_completed, item_started, item_progress, issue_updated, user_interjected, item_taken_over, item_reattached, intake_paused, intake_resumed, dispatch_held, dispatch_resumed, driver_changed, autopilot_stopped)",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...AUTOPILOT_EVENT_KINDS] },
          description: "Explicit list of event kinds to wake on",
        },
        timeoutMs: {
          type: "integer",
          description:
            "Maximum wait time in milliseconds (0 = wait indefinitely until event or stop in CLI; 50-600000 per RPC, default 300000)",
        },
      },
    },
    handler: async (p, caller) => {
      const hasCwd = p.cwd !== undefined;
      const hasCwds = p.cwds !== undefined;
      const hasAll = p.all === true;
      if (p.all !== undefined && typeof p.all !== "boolean") {
        throw new RpcParamError('Parameter "all" must be a boolean');
      }
      const scopeCount = (hasCwd ? 1 : 0) + (hasCwds ? 1 : 0) + (hasAll ? 1 : 0);
      if (scopeCount !== 1) {
        throw new RpcParamError('Pass exactly one of "cwd", "cwds", or "all: true"');
      }
      const rawTimeout = p.timeoutMs;
      let timeoutMs: number | undefined;
      if (rawTimeout !== undefined) {
        if (
          typeof rawTimeout !== "number" ||
          !Number.isInteger(rawTimeout) ||
          rawTimeout < 0 ||
          (rawTimeout > 0 && rawTimeout < 50)
        ) {
          throw new RpcParamError(
            'Parameter "timeoutMs" must be 0 or an integer >= 50',
          );
        }
        timeoutMs = rawTimeout;
      }
      const actionableOnly = p.actionableOnly === true;
      const includeMilestones = p.includeMilestones === true;
      const kinds = parseEventKinds(p.kinds);
      const enforceDriverEpoch = isCliSurfaceCaller(caller);

      if (hasCwds || hasAll) {
        const cursors = parseOptionalCursorMap(p.cursors);
        const driverEpochs = parseOptionalEpochMap(p.driverEpochs);
        return ctx.autopilot.nextEventsMulti({
          ...(hasCwds ? { cwds: parseCwds(p.cwds) } : {}),
          ...(hasAll ? { all: true } : {}),
          ...(cursors ? { cursors } : {}),
          ...(driverEpochs ? { driverEpochs } : {}),
          ...(enforceDriverEpoch ? { enforceDriverEpoch: true } : {}),
          ...(actionableOnly ? { actionableOnly: true } : {}),
          ...(includeMilestones ? { includeMilestones: true } : {}),
          ...(kinds ? { kinds } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      }

      const cwd = requireString(p, "cwd");
      const rawAfter = p.after;
      let after: number | undefined;
      if (rawAfter !== undefined) {
        if (typeof rawAfter !== "number" || !Number.isInteger(rawAfter) || rawAfter < 0) {
          throw new RpcParamError('Parameter "after" must be a non-negative integer');
        }
        after = rawAfter;
      }
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.nextEvent({
        cwd,
        ...(after !== undefined ? { after } : {}),
        ...(actionableOnly ? { actionableOnly: true } : {}),
        ...(includeMilestones ? { includeMilestones: true } : {}),
        ...(kinds ? { kinds } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(enforceDriverEpoch ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.plan",
    domain: "autopilot",
    action: "plan",
    kind: "query",
    description:
      "Preview candidate issues that autopilot would select for the next batch without starting",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        batchSize: {
          type: "integer",
          description: "Issues per batch to preview (positive integer, default 4)",
        },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const batchSize = parseBatchSize(p.batchSize);
      return ctx.autopilot.plan({
        cwd,
        ...(batchSize !== undefined ? { batchSize } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.advance",
    domain: "autopilot",
    action: "advance",
    kind: "command",
    description:
      "Approve and dispatch the next autopilot batch after `batch_approval_pending` (optionally overriding candidate issue ids)",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: CWD_SCHEMA,
        ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional curated issue ids (`provider:key` or bare key) to dispatch instead of the previewed candidates",
        },
        async: {
          type: "boolean",
          description: "Return immediately and dispatch the next batch in background",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const cwd = requireString(p, "cwd");
      const rawIds = p.ids;
      let ids: string[] | undefined;
      if (rawIds !== undefined) {
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
          throw new RpcParamError(
            'Parameter "ids" must be a non-empty array of issue ids',
          );
        }
        ids = [];
        for (const raw of rawIds) {
          if (typeof raw !== "string" || raw.trim().length === 0) {
            throw new RpcParamError(
              'Parameter "ids" must contain non-empty strings',
            );
          }
          const normalized = raw.trim();
          if (!ids.includes(normalized)) ids.push(normalized);
        }
      }
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.advanceBatch({
        cwd,
        ...(ids !== undefined ? { ids } : {}),
        ...(p.async === true ? { async: true } : {}),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.prompt",
    domain: "autopilot",
    action: "prompt",
    kind: "command",
    description:
      "Send a driver-initiated prompt to an autopilot-managed session without triggering human takeover",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "text"],
      properties: {
        sessionId: {
          type: "string",
          description: "Managed session ID",
        },
        text: {
          type: "string",
          description: "Instruction or decision message from the active autopilot driver",
        },
        wait: {
          type: "boolean",
          description: "Wait for the turn to complete before returning (default false)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const text = requireString(p, "text");
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.promptSession({
        sessionId,
        text,
        ...(p.wait === true ? { wait: true } : {}),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.complete",
    domain: "autopilot",
    action: "complete",
    kind: "command",
    description:
      "Explicitly settle an autopilot-managed session as completed (e.g. no-PR closure or cross-repo follow-up finished), release its issue claim, and advance the batch",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: {
          type: "string",
          description: "Managed session ID",
        },
        archive: {
          type: "boolean",
          description: "Also safely archive the session if not already archived (default false)",
        },
        reason: {
          type: "string",
          description: "Optional note recorded on the `item_completed` event",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const reason = optionalString(p, "reason");
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.completeSession({
        sessionId,
        ...(p.archive === true ? { archive: true } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.takeover",
    domain: "autopilot",
    action: "takeover",
    kind: "command",
    description:
      "Explicitly take over a running autopilot-managed session so autopilot stops managing it",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: {
          type: "string",
          description: "Managed session ID to take over",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId").trim();
      if (!sessionId) {
        throw new RpcParamError('Parameter "sessionId" must be a non-empty string');
      }
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.takeoverSession({
        sessionId,
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "autopilot.adopt",
    domain: "autopilot",
    action: "adopt",
    kind: "command",
    description:
      "Hand a session back to the project's active autopilot run (reattaches a taken-over or failed item, or adopts a same-project issue session)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: {
          type: "string",
          description: "Session ID to hand back to autopilot",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId").trim();
      if (!sessionId) {
        throw new RpcParamError('Parameter "sessionId" must be a non-empty string');
      }
      const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
      return ctx.autopilot.adoptSession({
        sessionId,
        ...(driverEpoch !== undefined ? { driverEpoch } : {}),
        ...(isCliSurfaceCaller(caller) ? { enforceDriverEpoch: true } : {}),
      });
    },
  });
}
