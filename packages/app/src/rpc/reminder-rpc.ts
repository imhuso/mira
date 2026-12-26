import { AppError } from "../errors.ts";
import { toReminderView } from "../tools/reminder-tool.ts";
import {
  DRIVER_EPOCH_SCHEMA,
  assertSessionsDriverEpoch,
  optionalString,
  requireString,
} from "./params.ts";
import type { RpcContext } from "./types.ts";

/**
 * Session reminders: `remind_me` parity. Each reminder is an automation whose
 * prompt is delivered back into the owning session; these are session-scoped shortcuts.
 */
export function registerReminderRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "session.reminder.add",
    domain: "session",
    action: "reminder.add",
    aliases: ["remind"],
    kind: "command",
    description:
      "Wake a session later with a prompt (exactly one of --at, --after or --cron); creates a reminder automation",
    positionalArgs: ["sessionId", "prompt"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "prompt"],
      properties: {
        sessionId: { type: "string", description: "Session to wake" },
        prompt: { type: "string", description: "Instruction delivered when due" },
        at: { type: "string", description: "Absolute time (ISO 8601 or epoch ms)" },
        after: { type: "string", description: "Delay from now (e.g. 30m, 2h, 1d)" },
        cron: { type: "string", description: "5-field cron expression (repeats)" },
        timezone: { type: "string", description: "Optional IANA timezone for cron" },
        label: { type: "string", description: "Short label" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: { type: "object" },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const at = optionalString(p, "at");
      const after = optionalString(p, "after");
      const cron = optionalString(p, "cron");
      const timezone = optionalString(p, "timezone");
      const label = optionalString(p, "label");
      const created = await ctx.automations.createReminder({
        sessionId,
        prompt: requireString(p, "prompt"),
        ...(at ? { at } : {}),
        ...(after ? { after } : {}),
        ...(cron ? { cron } : {}),
        ...(timezone ? { timezone } : {}),
        ...(label ? { label } : {}),
      });
      return toReminderView(created);
    },
  });

  ctx.commands.register({
    id: "session.reminder.list",
    domain: "session",
    action: "reminder.list",
    aliases: ["reminders"],
    kind: "query",
    description: "List a session's pending reminders",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: { sessionId: { type: "string", description: "Owning session" } },
    },
    outputSchema: { type: "array" },
    handler: (p) => ctx.automations.listReminders(requireString(p, "sessionId")).map(toReminderView),
  });

  ctx.commands.register({
    id: "session.reminder.cancel",
    domain: "session",
    action: "reminder.cancel",
    kind: "command",
    description: "Cancel one of a session's reminders",
    positionalArgs: ["sessionId", "id"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "id"],
      properties: {
        sessionId: { type: "string", description: "Owning session" },
        id: { type: "string", description: "Reminder id" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: { type: "object" },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const id = requireString(p, "id");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      if (!(await ctx.automations.cancelReminder(sessionId, id))) {
        throw new AppError("REMINDER_NOT_FOUND", -32004, `No reminder "${id}" in session "${sessionId}"`, {
          sessionId,
          id,
        });
      }
      return { ok: true, id };
    },
  });
}
