import type {
  UnattendedDeciderKind,
  UnattendedDecisionStatus,
  UnattendedOptionItem,
} from "@mira/store-api";
import { assertUserOnlyAction } from "../unattended-attribution.ts";
import {
  DRIVER_EPOCH_SCHEMA,
  assertSessionsDriverEpoch,
  optionalBoolean,
  optionalString,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseOptionalDeciderKind(
  p: Record<string, unknown>,
  key = "decider",
): UnattendedDeciderKind | undefined {
  const raw = optionalString(p, key);
  if (raw === undefined) return undefined;
  if (
    raw === "user" ||
    raw === "secretary" ||
    raw === "external" ||
    raw === "session"
  ) {
    return raw;
  }
  throw new RpcParamError(
    `Invalid "${key}": expected "user" | "secretary" | "external" | "session"`,
  );
}

function parseOptionalDecisionStatus(
  p: Record<string, unknown>,
  key = "status",
): UnattendedDecisionStatus | undefined {
  const raw = optionalString(p, key);
  if (raw === undefined) return undefined;
  if (raw === "active" || raw === "reversed" || raw === "withdrawn") {
    return raw;
  }
  throw new RpcParamError(
    `Invalid "${key}": expected "active" | "reversed" | "withdrawn"`,
  );
}

function resolveSoloScope(ctx: RpcContext, sessionId?: string): string {
  if (sessionId?.trim()) {
    return sessionId.trim();
  }
  const latestMain = ctx.sessions
    .listSessions()
    .find((s) => !s.parentSessionId && !s.archived && s.status !== "disposed");
  if (!latestMain) {
    throw new RpcParamError(
      'Flag "--solo" requires an active session or explicit "--sessionId <id>"',
    );
  }
  return latestMain.id;
}

function parseRpcOptions(raw: unknown): UnattendedOptionItem[] | undefined {
  let parsed = raw;
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
  }
  if (!Array.isArray(parsed)) return undefined;
  const out: UnattendedOptionItem[] = [];
  for (const item of parsed) {
    if (typeof item === "string" && item.trim()) {
      out.push({ label: item.trim() });
      continue;
    }
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      if (!label) continue;
      const consequence =
        typeof rec.consequence === "string" && rec.consequence.trim()
          ? rec.consequence.trim()
          : undefined;
      out.push({ label, ...(consequence ? { consequence } : {}) });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function registerUnattendedRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "unattended.set",
    domain: "unattended",
    action: "set",
    kind: "command",
    description:
      'Enable or disable unattended mode (global "all" by default, or a specific sessionId)',
    inputSchema: {
      type: "object",
      required: ["on"],
      properties: {
        scope: {
          type: "string",
          description: 'Scope: "all" (default) or a session ID',
        },
        on: {
          type: "boolean",
          description: "True to enable unattended mode, false to disable",
        },
        note: {
          type: "string",
          description: "Optional run note",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional working directory to associate repository root",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const on = optionalBoolean(p, "on");
      if (on === undefined) {
        throw new RpcParamError('Parameter "on" (boolean) is required');
      }
      const scope = optionalString(p, "scope") ?? "all";
      const note = optionalString(p, "note");
      const cwd = optionalString(p, "cwd");
      if (scope !== "all") {
        assertSessionsDriverEpoch(ctx, [scope], p.driverEpoch, caller);
      }
      return ctx.unattended.set({ scope, on, note, cwd });
    },
  });

  ctx.commands.register({
    id: "unattended.on",
    domain: "unattended",
    action: "on",
    kind: "command",
    destructive: true,
    description:
      "Turn unattended mode on globally (or --solo for a single session)",
    inputSchema: {
      type: "object",
      properties: {
        solo: {
          type: "boolean",
          description: "Apply only to a single session instead of global mode",
        },
        sessionId: {
          type: "string",
          description:
            "Context session ID (used for cwd resolution, or target session when --solo is set)",
        },
        note: {
          type: "string",
          description: "Optional note describing the unattended task",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional working directory",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const solo = optionalBoolean(p, "solo") === true;
      const sessionId = optionalString(p, "sessionId");
      const scope = solo ? resolveSoloScope(ctx, sessionId) : "all";
      if (solo) {
        assertSessionsDriverEpoch(ctx, [scope], p.driverEpoch, caller);
      }
      const note = optionalString(p, "note");
      const explicitCwd = optionalString(p, "cwd");
      const cwd =
        explicitCwd ??
        (sessionId ? ctx.sessions.getSession(sessionId)?.cwd : undefined);
      return ctx.unattended.set({ scope, on: true, note, cwd });
    },
  });

  ctx.commands.register({
    id: "unattended.off",
    domain: "unattended",
    action: "off",
    kind: "command",
    description: "Turn unattended mode off and generate a summary report",
    inputSchema: {
      type: "object",
      properties: {
        solo: {
          type: "boolean",
          description: "Turn off only a single session scope",
        },
        sessionId: {
          type: "string",
          description:
            "Context session ID (or target session when --solo is set)",
        },
        resumeSession: {
          type: "boolean",
          description:
            "When true and sessionId has unresolved blockers from this run, send the recovery prompt to that session",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const solo = optionalBoolean(p, "solo") === true;
      const sessionId = optionalString(p, "sessionId");
      const resumeSession = optionalBoolean(p, "resumeSession") === true;
      const scope = solo ? resolveSoloScope(ctx, sessionId) : "all";
      const checkSessions = [
        ...(solo ? [scope] : []),
        ...(resumeSession && sessionId ? [sessionId] : []),
      ];
      if (checkSessions.length > 0) {
        assertSessionsDriverEpoch(ctx, checkSessions, p.driverEpoch, caller);
      }
      const cwd = sessionId ? ctx.sessions.getSession(sessionId)?.cwd : undefined;
      const res = await ctx.unattended.set({ scope, on: false, cwd });
      if (
        resumeSession &&
        sessionId &&
        (res.report?.unresolvedBlockers.some((b) => b.sessionId === sessionId) ??
          false)
      ) {
        await ctx.unattended.resumeWithBlockers({
          sessionId,
          repoRoot: cwd,
          batchId: res.report?.batchId,
        });
      }
      return res;
    },
  });

  ctx.commands.register({
    id: "unattended.status",
    domain: "unattended",
    action: "status",
    kind: "query",
    description: "Show current unattended mode state and unresolved blocker counts",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Optional session ID to check effective unattended state",
        },
      },
    },
    handler: async (p) => {
      const sessionId = optionalString(p, "sessionId");
      return ctx.unattended.status(sessionId);
    },
  });

  ctx.commands.register({
    id: "unattended.report",
    domain: "unattended",
    action: "report",
    kind: "query",
    description: "Generate an unattended summary report with decisions and blockers",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Optional session ID",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path",
        },
      },
    },
    handler: async (p) => {
      const sessionId = optionalString(p, "sessionId");
      const repoRoot = optionalString(p, "repoRoot");
      return ctx.unattended.generateReport({ sessionId, repoRoot });
    },
  });

  ctx.commands.register({
    id: "unattended.blockers",
    domain: "unattended",
    action: "blockers",
    kind: "query",
    description: "List unresolved (or all) blockers in the unattended ledger",
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID filter",
        },
        all: {
          type: "boolean",
          description: "Include resolved blockers",
        },
      },
    },
    handler: async (p) => {
      const repoRoot = optionalString(p, "repoRoot");
      const sessionId = optionalString(p, "sessionId");
      const includeResolved = optionalBoolean(p, "all") === true;
      return ctx.unattended.listBlockers({
        repoRoot,
        sessionId,
        includeResolved,
      });
    },
  });

  ctx.commands.register({
    id: "unattended.decisions",
    domain: "unattended",
    action: "decisions",
    kind: "query",
    description:
      "List delegated and autonomous decisions recorded in the ledger (filterable by project, decider, status, unseen)",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Optional project name or path filter",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID filter",
        },
        decider: {
          type: "string",
          enum: ["user", "secretary", "external", "session"],
          description: "Optional decider kind filter",
        },
        status: {
          type: "string",
          enum: ["active", "reversed", "withdrawn"],
          description: "Optional decision status filter",
        },
        unseen: {
          type: "boolean",
          description: "When true, return only decisions not yet marked as seen",
        },
      },
    },
    handler: async (p) => {
      const project = optionalString(p, "project");
      const repoRoot = optionalString(p, "repoRoot");
      const sessionId = optionalString(p, "sessionId");
      const decider = parseOptionalDeciderKind(p, "decider");
      const status = parseOptionalDecisionStatus(p, "status");
      const unseen = optionalBoolean(p, "unseen") === true;
      return ctx.unattended.listDecisions({
        ...(project ? { project } : {}),
        ...(repoRoot ? { repoRoot } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(decider ? { decider } : {}),
        ...(status ? { status } : {}),
        ...(unseen ? { unseen: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "unattended.reverse",
    domain: "unattended",
    action: "reverse",
    kind: "command",
    description:
      "Reverse or withdraw an active delegated decision and deliver the user's change back to the session (user-only)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Decision ledger entry ID to reverse or withdraw",
        },
        choice: {
          type: "string",
          description: "New user choice overriding the prior delegated decision",
        },
        note: {
          type: "string",
          description: "Optional note or instructions accompanying the reversal",
        },
        withdraw: {
          type: "boolean",
          description:
            "Withdraw the prior delegated decision and ask the session to re-ask the user",
        },
        invokerSessionId: {
          type: "string",
          description:
            "Internal caller session ID injected automatically by CLI inside agent shells",
        },
      },
    },
    handler: async (p, caller) => {
      const invoker = optionalString(p, "invokerSessionId");
      assertUserOnlyAction(caller, invoker, "改判或撤回代决");
      const id = requireString(p, "id");
      const choice = optionalString(p, "choice");
      const note = optionalString(p, "note");
      const withdraw = optionalBoolean(p, "withdraw") === true;
      if (!withdraw && !choice?.trim() && !note?.trim()) {
        throw new RpcParamError(
          'unattended.reverse requires "--choice", "--note", or "--withdraw"',
        );
      }
      return ctx.unattended.reverseDecision(id, {
        ...(choice ? { choice } : {}),
        ...(note ? { note } : {}),
        ...(withdraw ? { withdraw: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "unattended.redeliver",
    domain: "unattended",
    action: "redeliver",
    kind: "command",
    description:
      "Retry delivering an undelivered decision reversal back to its session (user-only)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Reversal decision entry ID (or the reversed original entry ID)",
        },
        invokerSessionId: {
          type: "string",
          description:
            "Internal caller session ID injected automatically by CLI inside agent shells",
        },
      },
    },
    handler: async (p, caller) => {
      const invoker = optionalString(p, "invokerSessionId");
      assertUserOnlyAction(caller, invoker, "重试送达改判");
      const id = requireString(p, "id");
      return ctx.unattended.redeliverDecision(id);
    },
  });

  ctx.commands.register({
    id: "unattended.seen",
    domain: "unattended",
    action: "seen",
    kind: "command",
    description:
      "Mark delegated decisions as seen by IDs or filter so automatic cleanup may retire them later (user-only)",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Decision entry IDs to mark as seen",
        },
        id: {
          type: "string",
          description: "Single decision entry ID shorthand",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID filter",
        },
        decider: {
          type: "string",
          enum: ["user", "secretary", "external", "session"],
          description: "Optional decider kind filter",
        },
        status: {
          type: "string",
          enum: ["active", "reversed", "withdrawn"],
          description: "Optional decision status filter",
        },
        all: {
          type: "boolean",
          description: "Mark all unseen decisions as seen",
        },
        invokerSessionId: {
          type: "string",
          description:
            "Internal caller session ID injected automatically by CLI inside agent shells",
        },
      },
    },
    handler: async (p, caller) => {
      const invoker = optionalString(p, "invokerSessionId");
      assertUserOnlyAction(caller, invoker, "标记代决已看过");
      const singleId = optionalString(p, "id");
      const rawIds = Array.isArray(p.ids)
        ? p.ids.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      const ids = [
        ...rawIds,
        ...(singleId?.trim() ? [singleId.trim()] : []),
      ];
      const repoRoot = optionalString(p, "repoRoot");
      const sessionId = optionalString(p, "sessionId");
      const decider = parseOptionalDeciderKind(p, "decider");
      const status = parseOptionalDecisionStatus(p, "status");
      const all = optionalBoolean(p, "all") === true;
      if (
        ids.length === 0 &&
        !repoRoot &&
        !sessionId &&
        !decider &&
        !status &&
        !all
      ) {
        throw new RpcParamError(
          "unattended.seen requires ids/id, a filter (repoRoot/sessionId/decider/status), or --all",
        );
      }
      return ctx.unattended.markDecisionsSeen({
        ...(ids.length > 0 ? { ids } : {}),
        ...(repoRoot ? { repoRoot } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(decider ? { decider } : {}),
        ...(status ? { status } : {}),
        ...(all ? { all: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "unattended.incidents",
    domain: "unattended",
    action: "incidents",
    kind: "query",
    description: "List runtime failures and stall incidents recorded in the unattended ledger",
    inputSchema: {
      type: "object",
      properties: {
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID filter",
        },
      },
    },
    handler: async (p) => {
      const repoRoot = optionalString(p, "repoRoot");
      const sessionId = optionalString(p, "sessionId");
      return ctx.unattended.listLedger({
        repoRoot,
        sessionId,
        kind: "incident",
        includeResolved: true,
      });
    },
  });

  ctx.commands.register({
    id: "unattended.resolve",
    domain: "unattended",
    action: "resolve",
    kind: "command",
    description:
      "Mark an unattended blocker (by ID or code like B1) as resolved; auto-clears repo ledger once unattended is off and all blockers are resolved",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Blocker code (e.g. B1) or ledger entry ID",
        },
        choice: {
          type: "string",
          description: "Selected option label",
        },
        note: {
          type: "string",
          description: "Optional resolution note",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path to disambiguate short codes",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID to disambiguate short codes",
        },
        resumeSession: {
          type: "boolean",
          description:
            "When true, also deliver the user choice and resume step to the originating session",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      const choice = optionalString(p, "choice");
      const note = optionalString(p, "note");
      const repoRoot = optionalString(p, "repoRoot");
      const sessionId = optionalString(p, "sessionId");
      const resumeSession = optionalBoolean(p, "resumeSession") === true;
      const existing = await ctx.unattended.previewResolveBlocker(id, {
        choice,
        note,
        repoRoot,
        sessionId,
        resumeSession,
      });
      assertSessionsDriverEpoch(
        ctx,
        [existing?.sessionId, sessionId],
        p.driverEpoch,
        caller,
      );
      return ctx.unattended.resolveBlocker(id, {
        choice,
        note,
        repoRoot,
        sessionId,
        resumeSession,
      });
    },
  });

  ctx.commands.register({
    id: "unattended.resolve-batch",
    domain: "unattended",
    action: "resolve-batch",
    kind: "command",
    description:
      "Batch-ignore or resolve multiple unattended blockers (e.g. by IDs, topic, session, or repo)",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of blocker IDs or codes (e.g. B1, B2)",
        },
        topic: {
          type: "string",
          description: "Optional topic filter (e.g. hard-gate:secret-read)",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID filter",
        },
        note: {
          type: "string",
          description: "Optional batch resolution note",
        },
        choice: {
          type: "string",
          description: "Optional batch resolution choice label",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const idsRaw = p.ids;
      const ids = Array.isArray(idsRaw)
        ? idsRaw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : undefined;
      const topic = optionalString(p, "topic");
      const repoRoot = optionalString(p, "repoRoot");
      const sessionId = optionalString(p, "sessionId");
      const note = optionalString(p, "note");
      const choice = optionalString(p, "choice");
      if ((!ids || ids.length === 0) && !topic && !repoRoot && !sessionId) {
        throw new RpcParamError(
          "unattended.resolve-batch requires at least one filter: ids, topic, sessionId, or repoRoot.",
        );
      }
      const targets = await ctx.unattended.previewResolveBlockersBatch({
        ...(ids && ids.length > 0 ? { ids } : {}),
        ...(topic ? { topic } : {}),
        ...(repoRoot ? { repoRoot } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      assertSessionsDriverEpoch(
        ctx,
        [...targets.map((t) => t.sessionId), sessionId],
        p.driverEpoch,
        caller,
      );
      return ctx.unattended.resolveBlockersBatch({
        ...(ids && ids.length > 0 ? { ids } : {}),
        ...(topic ? { topic } : {}),
        ...(repoRoot ? { repoRoot } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(note ? { note } : {}),
        ...(choice ? { choice } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "unattended.resume",
    domain: "unattended",
    action: "resume",
    kind: "command",
    description:
      "Send the unattended recovery instruction to a session so the agent asks all unresolved blockers in one form and resumes",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target main session ID",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path filter",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = optionalString(p, "sessionId");
      const repoRoot = optionalString(p, "repoRoot");
      const resolvedTarget = await ctx.unattended.previewResumeTargetSessionId({
        sessionId,
        repoRoot,
      });
      assertSessionsDriverEpoch(
        ctx,
        [resolvedTarget, sessionId],
        p.driverEpoch,
        caller,
      );
      return ctx.unattended.resumeWithBlockers({ sessionId, repoRoot });
    },
  });

  ctx.commands.register({
    id: "unattended.log",
    domain: "unattended",
    action: "log",
    kind: "command",
    description: "Record a decision or blocker in the unattended ledger",
    positionalArgs: ["kind", "summary"],
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: {
          type: "string",
          enum: ["decision", "blocker", "blocked"],
          description: "Ledger entry kind",
        },
        summary: {
          type: "string",
          description: "Short summary (optional when structured fields are given)",
        },
        detail: {
          type: "string",
          description: "Optional details",
        },
        topic: {
          type: "string",
          description: "decision: topic",
        },
        choice: {
          type: "string",
          description: "decision: chosen option",
        },
        basis: {
          type: "string",
          description: "decision: rationale",
        },
        point: {
          type: "string",
          description: "blocked: workflow step",
        },
        question: {
          type: "string",
          description: "blocked: question",
        },
        options: {
          type: "array",
          description: "blocked: array (or JSON string) of candidate options",
        },
        recommend: {
          type: "string",
          description: "blocked: recommended option",
        },
        resume: {
          type: "string",
          description: "blocked: resume step",
        },
        scene: {
          type: "string",
          description: "blocked: branch/PR/HEAD context",
        },
        issue: {
          type: "string",
          description: "blocked: linked issue",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID",
        },
        repoRoot: {
          type: "string",
          format: "local-path",
          description: "Optional repository path",
        },
        eventKey: {
          type: "string",
          description:
            "Optional stable event key (e.g. ask:<id> or approval:<id>) to enrich an existing decision with basis or tighten reversibility",
        },
        reversible: {
          type: "boolean",
          description:
            "Optional reversibility hint (may only tighten to false, never loosen)",
        },
        irreversibleReason: {
          type: "string",
          description: "Optional reason when reversible=false",
        },
        invokerSessionId: {
          type: "string",
          description:
            "Internal caller session ID injected automatically by CLI inside agent shells",
        },
      },
    },
    handler: async (p, caller) => {
      const kindRaw = requireString(p, "kind");
      if (
        kindRaw !== "decision" &&
        kindRaw !== "blocker" &&
        kindRaw !== "blocked"
      ) {
        throw new RpcParamError(
          'Parameter "kind" must be "decision" or "blocker"',
        );
      }
      const summary = optionalString(p, "summary");
      const detail = optionalString(p, "detail");
      const topic = optionalString(p, "topic");
      const choice = optionalString(p, "choice");
      const basis = optionalString(p, "basis");
      const point = optionalString(p, "point");
      const question = optionalString(p, "question");
      const options = parseRpcOptions(p.options);
      const recommend = optionalString(p, "recommend");
      const resume = optionalString(p, "resume");
      const scene = optionalString(p, "scene");
      const issue = optionalString(p, "issue");
      const sessionId = optionalString(p, "sessionId") ?? "cli";
      const repoRoot = optionalString(p, "repoRoot");
      const eventKey = optionalString(p, "eventKey");
      const reversible = optionalBoolean(p, "reversible");
      const irreversibleReason = optionalString(p, "irreversibleReason");
      const invokerSessionId = optionalString(p, "invokerSessionId");
      return ctx.unattended.logEntry({
        sessionId,
        kind: kindRaw === "decision" ? "decision" : "blocker",
        summary,
        detail,
        topic,
        choice,
        basis,
        point,
        question,
        options,
        recommend,
        resume,
        scene,
        issue,
        repoRoot,
        ...(eventKey ? { eventKey } : {}),
        ...(reversible !== undefined ? { reversible } : {}),
        ...(irreversibleReason ? { irreversibleReason } : {}),
        ...(invokerSessionId ? { invokerSessionId } : {}),
        ...(caller && (caller.surface === "cli" || invokerSessionId) ? { caller } : {}),
        source: "lead",
      });
    },
  });
}
