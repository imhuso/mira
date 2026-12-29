import type { AutomationRecord, AutomationRunRecord } from "@mira/store-api";
import type { LegacyScheduledTask } from "../automation-service.ts";
import { AppError } from "../session-service.ts";
import { ENABLED_CHANGE_SCHEMA_PROPERTIES, enabledChangeOrigin } from "./automation-rpc.ts";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function toLegacyView(
  ctx: RpcContext,
  auto: AutomationRecord,
  lastRun?: AutomationRunRecord,
): LegacyScheduledTask {
  const base = ctx.automations.toLegacySchedule(auto);
  if (!lastRun) {
    return base;
  }
  const lastStatus: "ok" | "error" | undefined =
    lastRun.status === "ok"
      ? "ok"
      : lastRun.status === "error" || lastRun.status === "timeout"
        ? "error"
        : undefined;
  return {
    ...base,
    lastRunAt: lastRun.startedAt,
    ...(lastStatus ? { lastStatus } : {}),
    ...(lastRun.sessionIds[0] ? { lastSessionId: lastRun.sessionIds[0] } : {}),
    ...(lastRun.error ? { lastError: lastRun.error } : {}),
  };
}

/**
 * Compatibility aliases for legacy `schedule.*` commands.
 * Delegates all operations to `AutomationService` (`automation.*`).
 */
export function registerScheduleRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "schedule.list",
    domain: "schedule",
    action: "list",
    kind: "query",
    description: "List unattended scheduled tasks (compat alias for automation.list)",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: async () => {
      const items = ctx.automations.list();
      return Promise.all(
        items.map(async (auto) => {
          const runs = await ctx.automations.listRuns(auto.id, { limit: 1 });
          return toLegacyView(ctx, auto, runs[0]);
        }),
      );
    },
  });

  ctx.commands.register({
    id: "schedule.add",
    domain: "schedule",
    action: "add",
    kind: "command",
    description:
      "Create a recurring unattended scheduled task (compat alias for automation.create)",
    positionalArgs: ["name", "cwd", "prompt"],
    inputSchema: {
      type: "object",
      required: ["name", "cwd", "prompt"],
      properties: {
        name: { type: "string", description: "Short task name" },
        cwd: { type: "string", format: "local-path", description: "Workspace directory" },
        prompt: { type: "string", description: "Prompt to send on each run" },
        intervalSeconds: {
          type: "integer",
          description: "Interval in seconds (minimum 10, default 3600)",
        },
        enabled: {
          type: "boolean",
          description: "Whether the schedule starts enabled (default true)",
        },
        model: {
          type: "object",
          description: "Optional model ref { id, provider? } to pin for scheduled runs",
        },
      },
    },
    handler: async (p) => {
      const name = requireString(p, "name");
      const cwd = requireString(p, "cwd");
      const prompt = requireString(p, "prompt");
      const intervalRaw = p.intervalSeconds ?? 3600;
      const intervalSeconds = Number(intervalRaw);
      if (!Number.isFinite(intervalSeconds) || intervalSeconds < 10) {
        throw new RpcParamError('"intervalSeconds" must be a number >= 10');
      }
      const enabled = p.enabled === false ? false : true;
      const rawModel =
        p.model && typeof p.model === "object" && !Array.isArray(p.model)
          ? (p.model as Record<string, unknown>)
          : undefined;
      const modelStr =
        rawModel && typeof rawModel.id === "string" && rawModel.id.trim().length > 0
          ? typeof rawModel.provider === "string" && rawModel.provider.trim().length > 0
            ? `${rawModel.provider.trim()}/${rawModel.id.trim()}`
            : rawModel.id.trim()
          : undefined;

      const created = await ctx.automations.create({
        name,
        cwd,
        enabled,
        trigger: {
          kind: "interval",
          everySeconds: Math.max(60, Math.floor(intervalSeconds)),
        },
        action: {
          kind: "prompt",
          prompt,
          session: "new",
          ...(modelStr ? { model: modelStr } : {}),
        },
      });
      return toLegacyView(ctx, created);
    },
  });

  ctx.commands.register({
    id: "schedule.remove",
    domain: "schedule",
    action: "remove",
    kind: "command",
    description: "Delete a scheduled task by ID (compat alias for automation.remove)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Schedule ID" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const removed = await ctx.automations.remove(id);
      if (!removed) {
        throw new AppError("SESSION_NOT_FOUND", -32004, `Schedule "${id}" not found`, {
          id,
        });
      }
      return { ok: true, id };
    },
  });

  ctx.commands.register({
    id: "schedule.enable",
    domain: "schedule",
    action: "enable",
    kind: "command",
    description: "Enable a scheduled task (compat alias for automation.enable)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Schedule ID" },
        ...ENABLED_CHANGE_SCHEMA_PROPERTIES,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      const updated = await ctx.automations.setEnabled(id, true, enabledChangeOrigin(p, caller));
      const runs = await ctx.automations.listRuns(id, { limit: 1 });
      return toLegacyView(ctx, updated, runs[0]);
    },
  });

  ctx.commands.register({
    id: "schedule.disable",
    domain: "schedule",
    action: "disable",
    kind: "command",
    description: "Disable a scheduled task (compat alias for automation.disable)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Schedule ID" },
        ...ENABLED_CHANGE_SCHEMA_PROPERTIES,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      const updated = await ctx.automations.setEnabled(id, false, enabledChangeOrigin(p, caller));
      const runs = await ctx.automations.listRuns(id, { limit: 1 });
      return toLegacyView(ctx, updated, runs[0]);
    },
  });

  ctx.commands.register({
    id: "schedule.run",
    domain: "schedule",
    action: "run",
    kind: "command",
    description: "Trigger a scheduled task immediately (compat alias for automation.run)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Schedule ID" } },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const run = await ctx.automations.runNow(id, { wait: true });
      const auto = ctx.automations.get(id);
      if (!auto) {
        throw new AppError("SESSION_NOT_FOUND", -32004, `Schedule "${id}" not found`, {
          id,
        });
      }
      return toLegacyView(ctx, auto, run);
    },
  });
}
