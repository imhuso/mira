import type { StoredSecretaryProposalStatus } from "@mira/store-api";
import { AppError } from "../errors.ts";
import type { SecretaryConfigPatch } from "../secretary/secretary-service.ts";
import { optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseCsvOrArray(raw: unknown): readonly string[] | undefined {
  if (Array.isArray(raw)) {
    return raw
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "none" || trimmed === "[]") {
      return [];
    }
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

export function registerSecretaryRpcCommands(ctx: RpcContext): void {
  const getHandler = () => ctx.secretary.getStatus();
  const requireEnabled = () => {
    if (!ctx.secretary.isEnabled()) {
      throw new AppError(
        "SECRETARY_DISABLED",
        -32054,
        "Secretary plugin is disabled. Enable the secretary plugin to use this command.",
      );
    }
  };

  ctx.commands.register({
    id: "secretary.get",
    domain: "secretary",
    action: "get",
    kind: "query",
    description:
      "Inspect Secretary configuration, active session ID, and dispatch/proposal counts",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: getHandler,
  });

  ctx.commands.register({
    id: "secretary.status",
    domain: "secretary",
    action: "status",
    kind: "query",
    description:
      "Inspect Secretary configuration, active session ID, and dispatch/proposal counts",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: getHandler,
  });

  ctx.commands.register({
    id: "secretary.set",
    domain: "secretary",
    action: "set",
    kind: "command",
    description:
      "Update Secretary trusted/visible projects, concurrency cap, and model (dispatch autonomy follows presence)",
    inputSchema: {
      type: "object",
      properties: {
        trusted: {
          type: "string",
          description:
            "Comma-separated trusted project IDs/paths (or 'none' to clear)",
        },
        trustedProjects: {
          type: "array",
          items: { type: "string" },
          description: "Array of trusted project IDs or paths",
        },
        visible: {
          type: "string",
          description:
            "Comma-separated visible project IDs/paths (or 'none' for all projects)",
        },
        visibleProjects: {
          type: "array",
          items: { type: "string" },
          description: "Array of visible project IDs or paths",
        },
        maxRunning: {
          type: "integer",
          description: "Maximum concurrent running dispatched sessions (1..20)",
        },
        maxGoalContinues: {
          type: "integer",
          description: "Maximum automatic goal continuation turns (0..50)",
        },
        model: {
          type: "string",
          description:
            'Secretary model spec "provider/id[:effort]", stored as modelRoles.secretary; empty clears it (falls back to the default model)',
        },
        driverModel: {
          type: "string",
          description:
            'Model for Autopilot driving turns "provider/id[:effort]", stored as secretary.driverModel; empty clears it (falls back to the secretary model)',
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const trusted =
        parseCsvOrArray(p.trustedProjects) ?? parseCsvOrArray(p.trusted);
      const visible =
        parseCsvOrArray(p.visibleProjects) ?? parseCsvOrArray(p.visible);

      const rawMaxRunning = p.maxRunning ?? p["max-running"];
      const maxRunning =
        rawMaxRunning !== undefined ? Number(rawMaxRunning) : undefined;
      const rawMaxContinues = p.maxGoalContinues ?? p["max-goal-continues"];
      const maxGoalContinues =
        rawMaxContinues !== undefined ? Number(rawMaxContinues) : undefined;

      const patch: SecretaryConfigPatch = {
        ...(trusted !== undefined ? { trustedProjects: trusted } : {}),
        ...(visible !== undefined ? { visibleProjects: visible } : {}),
        ...(maxRunning !== undefined ? { maxRunning } : {}),
        ...(maxGoalContinues !== undefined ? { maxGoalContinues } : {}),
        ...(typeof p.model === "string" ? { model: p.model } : {}),
        ...(typeof p.driverModel === "string" ? { driverModel: p.driverModel } : {}),
      };
      return ctx.secretary.updateConfig(patch);
    },
  });

  ctx.commands.register({
    id: "secretary.open",
    domain: "secretary",
    action: "open",
    kind: "command",
    description:
      "Return the most recent active Secretary session, create a new one, or resume a historical Secretary session by ID",
    inputSchema: {
      type: "object",
      properties: {
        new: {
          type: "boolean",
          description:
            "Start a fresh Secretary session. While the secretary is busy this waits until it is idle (`switchPending: true`)",
          default: false,
        },
        interrupt: {
          type: "boolean",
          description:
            "Switch immediately even if the secretary is busy; stops its running turn and cancels open questions",
          default: false,
        },
        sessionId: {
          type: "string",
          description:
            "Optional historical Secretary session ID to restore as the active Secretary session",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const sessionId = optionalString(p, "sessionId");
      return ctx.secretary.openSession({
        createNew: p.new === true,
        interrupt: p.interrupt === true,
        ...(sessionId ? { sessionId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "secretary.history",
    domain: "secretary",
    action: "history",
    kind: "query",
    description:
      "List historical and active root Secretary sessions (including archived, excluding disposed)",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum sessions to return (default 30, max 100)",
          default: 30,
        },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      requireEnabled();
      const rawLimit = p.limit;
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        const n = typeof rawLimit === "number" ? rawLimit : Number(rawLimit);
        if (!Number.isFinite(n) || n < 1) {
          throw new RpcParamError(
            'Invalid "limit": expected positive integer',
          );
        }
        limit = Math.min(100, Math.trunc(n));
      }
      return ctx.secretary.listSecretaryHistory(
        limit !== undefined ? { limit } : undefined,
      );
    },
  });

  ctx.commands.register({
    id: "secretary.resume",
    domain: "secretary",
    action: "resume",
    kind: "command",
    description:
      "Restore a historical Secretary session as the current active Secretary session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: {
          type: "string",
          description: "Target Secretary session ID to resume",
        },
        interrupt: {
          type: "boolean",
          description:
            "Switch immediately even if the secretary is busy; stops its running turn and cancels open questions",
          default: false,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const sessionId = requireString(p, "sessionId");
      return ctx.secretary.resumeSession(sessionId, { interrupt: p.interrupt === true });
    },
  });

  ctx.commands.register({
    id: "secretary.board",
    domain: "secretary",
    action: "board",
    kind: "query",
    description:
      "Get the full Secretary workbench snapshot (dispatches, pending proposals, grants, schedules, config)",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: async () => {
      requireEnabled();
      return ctx.secretary.getBoardSnapshot();
    },
  });

  ctx.commands.register({
    id: "secretary.wake",
    domain: "secretary",
    action: "wake",
    kind: "command",
    description:
      "Deliver a scheduled or external wake-up prompt into the active Secretary session inbox",
    positionalArgs: ["prompt"],
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Prompt text delivered to Secretary",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const prompt = requireString(p, "prompt");
      return ctx.secretary.wake(prompt);
    },
  });

  ctx.commands.register({
    id: "secretary.note.list",
    domain: "secretary",
    action: "note.list",
    kind: "query",
    description: "List requirements and tasks the secretary remembers",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: async () => {
      requireEnabled();
      return ctx.secretary.notes.list();
    },
  });

  ctx.commands.register({
    id: "secretary.note.save",
    domain: "secretary",
    action: "note.save",
    kind: "command",
    description: "Add or update a requirement or task the secretary remembers",
    positionalArgs: ["text"],
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", description: "Note text (at most 500 characters)" },
        project: {
          type: "string",
          description: "Project ID, name or path (default: every project)",
        },
        kind: {
          type: "string",
          enum: ["requirement", "task"],
          description: "Note kind (default requirement)",
        },
        id: { type: "string", description: "Note ID to update instead of adding" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const kind = optionalString(p, "kind");
      if (kind !== undefined && kind !== "requirement" && kind !== "task") {
        throw new RpcParamError('Parameter "kind" must be "requirement" or "task"');
      }
      const id = optionalString(p, "id");
      const project = optionalString(p, "project");
      return ctx.secretary.notes.save({
        text: requireString(p, "text"),
        ...(kind ? { kind } : {}),
        ...(id ? { id } : {}),
        ...(project ? { project } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "secretary.note.remove",
    domain: "secretary",
    action: "note.remove",
    kind: "command",
    description: "Remove a requirement or task the secretary remembers",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Note ID" } },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      return ctx.secretary.notes.remove(requireString(p, "id"));
    },
  });

  ctx.commands.register({
    id: "secretary.proposal.list",
    domain: "secretary",
    action: "proposal.list",
    kind: "query",
    description: "List Secretary action proposals",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [
            "pending",
            "executing",
            "completed",
            "failed",
            "rejected",
            "expired",
          ],
          description: "Optional proposal status filter",
        },
        limit: {
          type: "integer",
          description: "Maximum proposals to return (default 50)",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      requireEnabled();
      const status = optionalString(p, "status") as
        | StoredSecretaryProposalStatus
        | undefined;
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit)
          ? p.limit
          : undefined;
      return ctx.secretary.dispatch.listProposals({
        ...(status ? { status } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "secretary.proposal.accept",
    domain: "secretary",
    action: "proposal.accept",
    kind: "command",
    description:
      "Atomically accept and execute a pending Secretary proposal (guaranteed single execution across concurrent clients)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Proposal ID" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const id = requireString(p, "id");
      return ctx.secretary.dispatch.acceptProposal(id);
    },
  });

  ctx.commands.register({
    id: "secretary.proposal.reject",
    domain: "secretary",
    action: "proposal.reject",
    kind: "command",
    description: "Reject a pending Secretary proposal",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Proposal ID" },
        reason: { type: "string", description: "Optional rejection note" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const id = requireString(p, "id");
      const reason = optionalString(p, "reason");
      return ctx.secretary.dispatch.rejectProposal(id, reason);
    },
  });

  ctx.commands.register({
    id: "secretary.grant",
    domain: "secretary",
    action: "grant",
    kind: "command",
    description:
      "Authorize Secretary to send follow-up messages to or stop an existing user session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const sessionId = requireString(p, "sessionId");
      return ctx.secretary.dispatch.grantSession(sessionId, "user_command");
    },
  });

  ctx.commands.register({
    id: "secretary.revoke",
    domain: "secretary",
    action: "revoke",
    kind: "command",
    description: "Revoke Secretary's authorization on a granted user session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      requireEnabled();
      const sessionId = requireString(p, "sessionId");
      return ctx.secretary.dispatch.revokeGrant(sessionId);
    },
  });

  ctx.commands.register({
    id: "secretary.audit",
    domain: "secretary",
    action: "audit",
    kind: "query",
    description: "List Secretary write-operation audit log entries",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "string",
          description: "Optional Unix ms timestamp or ISO-8601 date string",
        },
        limit: {
          type: "integer",
          description: "Max entries to return (default 50)",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      requireEnabled();
      let since: number | undefined;
      if (typeof p.since === "number" && Number.isFinite(p.since)) {
        since = p.since;
      } else if (typeof p.since === "string" && p.since.trim()) {
        const num = Number(p.since.trim());
        if (Number.isFinite(num)) {
          since = num;
        } else {
          const parsed = Date.parse(p.since.trim());
          if (!Number.isNaN(parsed)) {
            since = parsed;
          } else {
            throw new RpcParamError(
              'Invalid "since": expected Unix ms integer or ISO date string',
            );
          }
        }
      }
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit)
          ? p.limit
          : 50;
      return ctx.secretary.listAudit({
        ...(since !== undefined ? { since } : {}),
        limit,
      });
    },
  });
}
