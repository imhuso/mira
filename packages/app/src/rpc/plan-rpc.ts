import type { PermissionMode } from "@mira/runtime-api";
import { AppError } from "../errors.ts";
import {
  DRIVER_EPOCH_SCHEMA,
  assertSessionsDriverEpoch,
  optionalBoolean,
  optionalString,
  requireString,
} from "./params.ts";
import type { RpcContext } from "./types.ts";

const VALID_PERMISSION_MODES: readonly PermissionMode[] = [
  "review",
  "default",
  "auto",
  "turbo",
];

function parsePermissionMode(raw: string | undefined): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if ((VALID_PERMISSION_MODES as readonly string[]).includes(trimmed)) {
    return trimmed as PermissionMode;
  }
  throw new AppError(
    "INVALID_CONFIG_VALUE",
    -32602,
    `Invalid permission mode "${raw}": expected review | default | auto | turbo`,
    { permissionMode: raw },
  );
}

export function registerPlanRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "session.plan.set",
    domain: "session",
    action: "plan.set",
    kind: "command",
    description: "Enable or disable Plan Mode for a session",
    positionalArgs: ["sessionId", "mode"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        enabled: { type: "boolean", description: "True to enter planning, false to turn off" },
        mode: {
          type: "string",
          enum: ["on", "off"],
          description: "Alternative to enabled: 'on' or 'off'",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const enabledFlag = optionalBoolean(p, "enabled");
      const modeStr = optionalString(p, "mode")?.trim().toLowerCase();
      let enabled: boolean;
      if (enabledFlag !== undefined) {
        enabled = enabledFlag;
      } else if (modeStr === "on" || modeStr === "true") {
        enabled = true;
      } else if (modeStr === "off" || modeStr === "false") {
        enabled = false;
      } else {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          'Missing or invalid "enabled" (boolean) or "mode" ("on" | "off")',
        );
      }
      return ctx.planMode.setEnabled(sessionId, enabled);
    },
  });

  ctx.commands.register({
    id: "session.plan.on",
    domain: "session",
    action: "plan.on",
    kind: "command",
    description: "Enter read-only Plan Mode for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.planMode.setEnabled(sessionId, true);
    },
  });

  ctx.commands.register({
    id: "session.plan.off",
    domain: "session",
    action: "plan.off",
    kind: "command",
    description: "Exit Plan Mode for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.planMode.setEnabled(sessionId, false);
    },
  });

  ctx.commands.register({
    id: "session.plan.show",
    domain: "session",
    action: "plan.show",
    kind: "query",
    description: "Show the current plan state, plan.md contents, comments, and revision history for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.planMode.show(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.plan.approve",
    domain: "session",
    action: "plan.approve",
    kind: "command",
    description: "Approve a submitted plan, set execution permission mode, and begin execution",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        permissionMode: {
          type: "string",
          enum: VALID_PERMISSION_MODES,
          description: "Execution permission mode (default: auto)",
          default: "auto",
        },
        permission: {
          type: "string",
          enum: VALID_PERMISSION_MODES,
          description: "Alias for permissionMode (CLI --permission)",
        },
        autoStart: {
          type: "boolean",
          description: "Automatically start the execution turn (default: true)",
          default: true,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const rawPerm =
        optionalString(p, "permissionMode") ?? optionalString(p, "permission");
      const permissionMode = parsePermissionMode(rawPerm) ?? "auto";
      const autoStart = optionalBoolean(p, "autoStart");
      return ctx.planMode.approve(sessionId, {
        permissionMode,
        ...(autoStart !== undefined ? { autoStart } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.plan.start",
    domain: "session",
    action: "plan.start",
    kind: "command",
    description: "Start (or retry) the execution turn of an approved plan; queues behind a running turn",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.planMode.startExecution(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.plan.report",
    domain: "session",
    action: "plan.report",
    kind: "query",
    description:
      "Compare an approved plan with what actually ran: execution started, todo progress, planned vs written files",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.planMode.executionReport(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.plan.revise",
    domain: "session",
    action: "plan.revise",
    kind: "command",
    description: "Return a submitted plan to planning state with revision feedback",
    positionalArgs: ["sessionId", "feedback"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        feedback: {
          type: "string",
          description: "Revision feedback (may be omitted if section comments exist)",
        },
        autoStart: {
          type: "boolean",
          description: "Automatically start the revision turn (default: true)",
          default: true,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const feedback = optionalString(p, "feedback") ?? "";
      const autoStart = optionalBoolean(p, "autoStart");
      return ctx.planMode.revise(sessionId, feedback, {
        ...(autoStart !== undefined ? { autoStart } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.plan.reject",
    domain: "session",
    action: "plan.reject",
    kind: "command",
    description: "Abandon a submitted plan and return the session to off state",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.planMode.reject(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.plan.dismiss",
    domain: "session",
    action: "plan.dismiss",
    kind: "command",
    description: "Dismiss a model's suggestion to enter Plan Mode",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.planMode.dismissSuggestion(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.plan.comment.add",
    domain: "session",
    action: "plan.comment.add",
    kind: "command",
    description: "Add a section comment to a session's plan",
    positionalArgs: ["sessionId", "section", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "section", "text"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        section: { type: "string", description: "Target plan section title" },
        text: { type: "string", description: "Comment body" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const section = requireString(p, "section");
      const text = requireString(p, "text");
      return ctx.planMode.addComment(sessionId, section, text);
    },
  });

  ctx.commands.register({
    id: "session.plan.comment.remove",
    domain: "session",
    action: "plan.comment.remove",
    kind: "command",
    description: "Remove a section comment from a session's plan",
    positionalArgs: ["sessionId", "commentId"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "commentId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        commentId: { type: "string", description: "Comment ID to remove" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const commentId = requireString(p, "commentId");
      return ctx.planMode.removeComment(sessionId, commentId);
    },
  });
}
