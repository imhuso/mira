import type { AgentStatus } from "@mira/store-api";
import {
  AGENT_CAPABILITY_NAMES,
  parseAgentCapabilities,
} from "../agent-capabilities.ts";
import {
  DRIVER_EPOCH_SCHEMA,
  assertSessionsDriverEpoch,
  optionalString,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const VALID_AGENT_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "waiting_approval",
  "idle",
  "aborted",
  "expired",
  "failed",
  "killed",
]);

export function registerAgentsRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "agents.list",
    domain: "agents",
    action: "list",
    kind: "query",
    description: "List subagents (optionally filtered by parent session or status)",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Filter by parent session ID",
        },
        session: {
          type: "string",
          description: "Alias for sessionId (--session)",
        },
        all: {
          type: "boolean",
          description: "Include all active sessions and terminal agents",
          default: false,
        },
        includeArchived: {
          type: "boolean",
          description:
            "Also include subagents belonging to archived or disposed sessions (--include-archived)",
          default: false,
        },
        status: {
          type: "string",
          description:
            "Optional status filter (queued|running|waiting_approval|idle|aborted|expired|failed|killed)",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const sid =
        p.all === true
          ? undefined
          : (optionalString(p, "sessionId") ?? optionalString(p, "session"));
      const includeArchived =
        p.includeArchived === true || p["include-archived"] === true;
      const rawStatus = optionalString(p, "status");
      if (rawStatus && !VALID_AGENT_STATUSES.has(rawStatus)) {
        throw new RpcParamError(`Invalid agent status "${rawStatus}"`);
      }
      return ctx.agents.listAgents({
        ...(sid ? { sessionId: sid } : {}),
        ...(rawStatus ? { status: rawStatus as AgentStatus } : {}),
        ...(includeArchived ? { includeArchived: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "agents.get",
    domain: "agents",
    action: "get",
    kind: "query",
    description: "Get detailed state of a single agent by ID, name, or child session ID",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Agent ID, name, or child session ID" },
      },
    },
    handler: async (p): Promise<unknown> => {
      const id = requireString(p, "id");
      const agent = ctx.agents.findAgent(id);
      if (!agent) {
        throw new RpcParamError(`Agent "${id}" not found`);
      }
      return agent;
    },
  });

  ctx.commands.register({
    id: "agents.spawn",
    domain: "agents",
    action: "spawn",
    kind: "command",
    description: "Spawn one or more subagents under a parent session",
    positionalArgs: ["sessionId", "task"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Parent session ID" },
        context: { type: "string", description: "Shared context for all spawned tasks" },
        tasks: {
          type: "array",
          description: "Batch of tasks to spawn concurrently",
          items: {
            type: "object",
            required: ["task"],
            properties: {
              agent: { type: "string" },
              name: { type: "string" },
              thread: { type: "string" },
              reviews: {
                type: "array",
                items: { type: "string" },
                description: "Peer agent names or IDs reviewed by this task",
              },
              capabilities: {
                type: "array",
                items: { type: "string", enum: [...AGENT_CAPABILITY_NAMES] },
                description:
                  "Optional capabilities required from the target role (write | exec | network | browser)",
              },
              task: { type: "string" },
              solutionSpace: { type: "string" },
              effort: { type: "string" },
              model: { type: "string" },
              isolated: { type: "boolean" },
              readOnly: {
                type: "boolean",
                description:
                  "Run this task read-only (no file edits, shell commands, or write tools), even on a writable role; also skips issue claim checks.",
              },
              outputSchema: { type: "object" },
            },
          },
        },
        role: { type: "string", description: "Role name for single-task CLI shorthand" },
        name: { type: "string", description: "Task name for single-task CLI shorthand" },
        thread: {
          type: "string",
          description: "Optional outcome thread ID from team://plan (`threads[].id`)",
        },
        reviews: {
          type: "array",
          items: { type: "string" },
          description: "Optional peer agent names or IDs reviewed by this agent",
        },
        capabilities: {
          type: "array",
          items: { type: "string", enum: [...AGENT_CAPABILITY_NAMES] },
          description:
            "Optional capabilities required from the target role (write | exec | network | browser)",
        },
        task: { type: "string", description: "Task prompt for single-task CLI shorthand" },
        effort: { type: "string", description: "Effort level (lo|med|hi)" },
        model: { type: "string", description: "Optional approved model override" },
        isolated: {
          type: "boolean",
          description:
            "Run task in an isolated git worktree. When omitted, writable roles dispatched from a main checkout with strict main-checkout protection are isolated automatically; pass false to opt out.",
        },
        readOnly: {
          type: "boolean",
          description:
            "Run task read-only (no file edits, shell commands, or write tools), even on a writable role; also skips issue claim checks.",
        },
        supersedesAgentId: {
          type: "string",
          description: "Optional failed/terminal agent ID superseded by this spawn",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const context = optionalString(p, "context");
      const supersedesAgentId = optionalString(p, "supersedesAgentId");
      if (Array.isArray(p.tasks) && p.tasks.length > 0) {
        const tasks = p.tasks.map((item) => {
          if (!item || typeof item !== "object") {
            throw new RpcParamError("Each task in tasks[] must be an object");
          }
          const rec = item as Record<string, unknown>;
          const taskText = typeof rec.task === "string" ? rec.task.trim() : "";
          if (!taskText) {
            throw new RpcParamError("Each task in tasks[] requires a non-empty 'task' string");
          }
          let capabilities: ReturnType<typeof parseAgentCapabilities>;
          if (rec.capabilities !== undefined) {
            try {
              capabilities = parseAgentCapabilities(rec.capabilities);
            } catch (err) {
              throw new RpcParamError(err instanceof Error ? err.message : String(err));
            }
          }
          return {
            ...(typeof rec.agent === "string" ? { agent: rec.agent } : {}),
            ...(typeof rec.name === "string" ? { name: rec.name } : {}),
            ...(typeof rec.thread === "string" && rec.thread.trim()
              ? { thread: rec.thread.trim() }
              : {}),
            ...(Array.isArray(rec.reviews)
              ? {
                  reviews: rec.reviews
                    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                    .map((x) => x.trim()),
                }
              : {}),
            ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
            task: taskText,
            ...(typeof rec.solutionSpace === "string"
              ? { solutionSpace: rec.solutionSpace }
              : {}),
            ...(typeof rec.effort === "string" ? { effort: rec.effort } : {}),
            ...(typeof rec.model === "string" ? { model: rec.model } : {}),
            ...(typeof rec.isolated === "boolean" ? { isolated: rec.isolated } : {}),
            ...(typeof rec.readOnly === "boolean" ? { readOnly: rec.readOnly } : {}),
            ...(rec.outputSchema &&
            typeof rec.outputSchema === "object" &&
            !Array.isArray(rec.outputSchema)
              ? { outputSchema: rec.outputSchema as Record<string, unknown> }
              : {}),
          };
        });
        return ctx.agents.spawn({
          parentSessionId: sessionId,
          ...(context ? { context } : {}),
          ...(supersedesAgentId ? { supersedesAgentId } : {}),
          tasks,
        });
      }

      const taskText = optionalString(p, "task");
      if (!taskText) {
        throw new RpcParamError(
          'Provide either "tasks" array or a positional "task" description.',
        );
      }
      const role = optionalString(p, "role");
      const name = optionalString(p, "name");
      const thread = optionalString(p, "thread");
      const effort = optionalString(p, "effort");
      const model = optionalString(p, "model");
      const reviews = Array.isArray(p.reviews)
        ? p.reviews
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim())
        : undefined;
      let capabilities: ReturnType<typeof parseAgentCapabilities>;
      if (p.capabilities !== undefined) {
        try {
          capabilities = parseAgentCapabilities(p.capabilities);
        } catch (err) {
          throw new RpcParamError(err instanceof Error ? err.message : String(err));
        }
      }
      return ctx.agents.spawn({
        parentSessionId: sessionId,
        ...(context ? { context } : {}),
        ...(supersedesAgentId ? { supersedesAgentId } : {}),
        tasks: [
          {
            ...(role ? { agent: role } : {}),
            ...(name ? { name } : {}),
            ...(thread ? { thread } : {}),
            ...(reviews && reviews.length > 0 ? { reviews } : {}),
            ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
            task: taskText,
            ...(effort ? { effort } : {}),
            ...(model ? { model } : {}),
            ...(typeof p.isolated === "boolean" ? { isolated: p.isolated } : {}),
            ...(typeof p.readOnly === "boolean" ? { readOnly: p.readOnly } : {}),
          },
        ],
      });
    },
  });

  ctx.commands.register({
    id: "agents.message",
    domain: "agents",
    action: "message",
    kind: "command",
    description: "Send a follow-up message to an active, idle, or aborted agent",
    positionalArgs: ["id", "text"],
    inputSchema: {
      type: "object",
      required: ["id", "text"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
        text: { type: "string", description: "Follow-up message text" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller): Promise<unknown> => {
      const id = requireString(p, "id");
      const rawText = requireString(p, "text");
      const rec = ctx.agents.findAgent(id);
      assertSessionsDriverEpoch(
        ctx,
        [rec?.parentSessionId, rec?.childSessionId],
        p.driverEpoch,
        caller,
      );
      const childSummary = rec?.childSessionId
        ? ctx.sessions.getSession(rec.childSessionId)
        : undefined;
      let effectiveText = rawText;
      if (rawText.trim().startsWith("/")) {
        const expansion = ctx.slashCommands.expandSlashPrompt(
          rawText,
          childSummary?.cwd,
        );
        if (expansion.matched && expansion.kind === "prompt") {
          void ctx.slashCommands.recordUsage(expansion.commandName).catch(() => {});
          effectiveText = expansion.expandedText;
        }
      }
      return ctx.agents.message(id, effectiveText);
    },
  });

  ctx.commands.register({
    id: "agents.stop",
    domain: "agents",
    action: "stop",
    kind: "command",
    description: "Stop a running agent's current turn (remains continuable)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
        reason: { type: "string", description: "Optional reason for stopping the agent" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const id = requireString(p, "id");
      const reason = optionalString(p, "reason");
      const rec = ctx.agents.findAgent(id);
      assertSessionsDriverEpoch(
        ctx,
        [rec?.parentSessionId, rec?.childSessionId],
        p.driverEpoch,
        caller,
      );
      return ctx.agents.stop(id, {
        by: "user",
        trigger: "stop",
        origin: "user",
        ...(reason ? { reason } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "agents.stopAll",
    domain: "agents",
    action: "stopAll",
    aliases: ["stop-all"],
    kind: "command",
    destructive: true,
    description:
      "Stop all queued and running subagents (optionally scoped to a parent session or agent ID list)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: 'Optional parent session ID (or "all")',
        },
        session: {
          type: "string",
          description: "Alias for sessionId (--session)",
        },
        agentIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of agent IDs or names to stop",
        },
        reason: {
          type: "string",
          description: "Optional reason for stopping the agents",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sid = optionalString(p, "sessionId") ?? optionalString(p, "session");
      const reason = optionalString(p, "reason");
      const agentIds = Array.isArray(p.agentIds)
        ? p.agentIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : undefined;
      const affected = ctx.agents.previewStopAllTargets({
        ...(sid ? { sessionId: sid } : {}),
        ...(agentIds && agentIds.length > 0 ? { agentIds } : {}),
      });
      assertSessionsDriverEpoch(
        ctx,
        affected.flatMap((a) => [a.parentSessionId, a.childSessionId]),
        p.driverEpoch,
        caller,
      );
      const res = await ctx.agents.stopAll({
        ...(sid ? { sessionId: sid } : {}),
        ...(agentIds && agentIds.length > 0 ? { agentIds } : {}),
        origin: "user",
        termination: {
          by: "user",
          trigger: "stop_all",
          ...(reason ? { reason } : {}),
        },
      });
      return { ok: true, ...res };
    },
  });

  ctx.commands.register({
    id: "agents.kill",
    domain: "agents",
    action: "kill",
    kind: "command",
    description: "Terminate an agent permanently (transcript remains readable)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
        reason: { type: "string", description: "Optional reason for terminating the agent" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const id = requireString(p, "id");
      const reason = optionalString(p, "reason");
      const rec = ctx.agents.findAgent(id);
      assertSessionsDriverEpoch(
        ctx,
        [rec?.parentSessionId, rec?.childSessionId],
        p.driverEpoch,
        caller,
      );
      return ctx.agents.kill(id, {
        by: "user",
        trigger: "kill",
        origin: "user",
        ...(reason ? { reason } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "agents.killAll",
    domain: "agents",
    action: "killAll",
    aliases: ["kill-all"],
    kind: "command",
    destructive: true,
    description:
      "Terminate all subagents under a parent session (or across all sessions)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: 'Optional parent session ID (or "all")',
        },
        session: {
          type: "string",
          description: "Alias for sessionId (--session)",
        },
        activeOnly: {
          type: "boolean",
          description: "Only terminate queued/running/waiting_approval agents",
          default: false,
        },
        reason: {
          type: "string",
          description: "Optional reason for terminating the agents",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sid = optionalString(p, "sessionId") ?? optionalString(p, "session");
      const reason = optionalString(p, "reason");
      const activeOnly =
        p.activeOnly === true || p["active-only"] === true;
      const affected = ctx.agents.previewKillAllTargets({
        ...(sid ? { sessionId: sid } : {}),
        ...(activeOnly ? { activeOnly: true } : {}),
      });
      assertSessionsDriverEpoch(
        ctx,
        affected.flatMap((a) => [a.parentSessionId, a.childSessionId]),
        p.driverEpoch,
        caller,
      );
      const res = await ctx.agents.killAll({
        ...(sid ? { sessionId: sid } : {}),
        ...(activeOnly ? { activeOnly: true } : {}),
        origin: "user",
        termination: {
          by: "user",
          trigger: "kill_all",
          ...(reason ? { reason } : {}),
        },
      });
      return { ok: true, ...res };
    },
  });

  ctx.commands.register({
    id: "agents.redispatch",
    domain: "agents",
    action: "redispatch",
    kind: "command",
    description: "Re-dispatch an agent's assignment with optional new role, model, or effort",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Original agent ID or name" },
        role: { type: "string", description: "Optional replacement role" },
        model: { type: "string", description: "Optional approved model override" },
        effort: { type: "string", description: "Optional effort override (lo|med|hi)" },
        prompt: {
          type: "string",
          description: "Optional follow-up instruction appended to the assignment",
        },
        inPlace: {
          type: "boolean",
          description:
            "Keep the existing child session and prior progress in-place instead of spawning a cold new subagent (--in-place, default false)",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller): Promise<unknown> => {
      const id = requireString(p, "id");
      const rec = ctx.agents.findAgent(id);
      assertSessionsDriverEpoch(
        ctx,
        [rec?.parentSessionId, rec?.childSessionId],
        p.driverEpoch,
        caller,
      );
      const role = optionalString(p, "role");
      const model = optionalString(p, "model");
      const effort = optionalString(p, "effort");
      const prompt = optionalString(p, "prompt");
      const inPlace = p.inPlace === true || p["in-place"] === true;
      return ctx.agents.redispatch(id, {
        ...(role ? { role } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(prompt ? { prompt } : {}),
        ...(inPlace ? { inPlace: true } : {}),
        origin: "user",
      });
    },
  });

  ctx.commands.register({
    id: "agents.tellLead",
    domain: "agents",
    action: "tellLead",
    aliases: ["tell-lead"],
    kind: "command",
    description:
      "Notify the root lead session about a teammate (wakes the lead) instead of redispatching blindly",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
        note: {
          type: "string",
          description: "Optional message note for the lead session",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const id = requireString(p, "id");
      const note = optionalString(p, "note");
      const rec = ctx.agents.findAgent(id);
      assertSessionsDriverEpoch(
        ctx,
        [rec?.parentSessionId, rec?.childSessionId],
        p.driverEpoch,
        caller,
      );
      return ctx.agents.notifyLead(id, note);
    },
  });

  ctx.commands.register({
    id: "agents.switchModel",
    domain: "agents",
    action: "switchModel",
    aliases: ["model", "switch-model"],
    kind: "command",
    description:
      "Switch an agent's model (and optional effort) in-place on its existing session, optionally continuing from prior progress (`mira agents model <id> <model> [--effort <level>] [--continue] [--prompt <text>]`)",
    positionalArgs: ["id", "model"],
    inputSchema: {
      type: "object",
      required: ["id", "model"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
        model: {
          type: "string",
          description: "Target model (`provider/modelId`, `@group`, or model ID)",
        },
        effort: {
          type: "string",
          description: "Optional thinking effort (`lo|med|hi` or `minimal|low|medium|high|xhigh`)",
        },
        continue: {
          type: "boolean",
          description:
            "Clear failure state and continue the agent immediately preserving conversation history (--continue)",
          default: false,
        },
        prompt: {
          type: "string",
          description: "Optional follow-up prompt sent when `--continue` is set",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller): Promise<unknown> => {
      const id = requireString(p, "id");
      const model = requireString(p, "model");
      const effort = optionalString(p, "effort");
      const prompt = optionalString(p, "prompt");
      const continueTurn = p.continue === true || p.continueTurn === true;
      if (continueTurn) {
        const rec = ctx.agents.findAgent(id);
        assertSessionsDriverEpoch(
          ctx,
          [rec?.parentSessionId, rec?.childSessionId],
          p.driverEpoch,
          caller,
        );
      }
      return ctx.agents.switchModel(id, model, {
        ...(effort ? { effort } : {}),
        ...(continueTurn ? { continueTurn: true } : {}),
        ...(prompt ? { prompt } : {}),
        origin: "user",
      });
    },
  });

  ctx.commands.register({
    id: "agents.dismiss",
    domain: "agents",
    action: "dismiss",
    kind: "command",
    description:
      "Dismiss pending attention on a non-active failed subagent (or batch-dismiss via --all / --session) while preserving its history",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Agent ID or name to dismiss",
        },
        sessionId: {
          type: "string",
          description: "Optional parent session ID filter",
        },
        session: {
          type: "string",
          description: "Alias for sessionId (--session)",
        },
        all: {
          type: "boolean",
          description: "Dismiss all visible non-active failed subagents (--all)",
          default: false,
        },
      },
    },
    handler: async (p) => {
      const id = optionalString(p, "id");
      const sid = optionalString(p, "sessionId") ?? optionalString(p, "session");
      const all = p.all === true;
      if (!id && !all && !sid) {
        throw new RpcParamError(
          'Provide an agent "id", "--session <sessionId>", or "--all".',
        );
      }
      const res = await ctx.agents.dismiss({
        ...(id ? { id } : {}),
        ...(sid ? { sessionId: sid } : {}),
        ...(all ? { all: true } : {}),
      });
      return { ok: true, ...res };
    },
  });

  ctx.commands.register({
    id: "agents.history",
    domain: "agents",
    action: "history",
    kind: "query",
    description: "Read compact transcript and yield output for an agent",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
      },
    },
    handler: (p) => ctx.agents.getHistory(requireString(p, "id")),
  });

  ctx.commands.register({
    id: "agents.isolation",
    domain: "agents",
    action: "isolation",
    kind: "command",
    description:
      "Apply, discard, or inspect an agent's isolated git worktree changes",
    positionalArgs: ["id", "action"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Agent ID or name" },
        action: {
          type: "string",
          enum: ["apply", "discard", "status", "diff"],
          description: "Isolation action (apply | discard | status | diff)",
          default: "status",
        },
        target: {
          type: "string",
          format: "local-path",
          description: "Target git checkout directory for apply (defaults to caller checkout)",
        },
        allowMain: {
          type: "boolean",
          description: "Explicitly allow applying patch into the main git checkout (--allow-main)",
          default: false,
        },
        allowDirty: {
          type: "boolean",
          description: "Allow applying patch when the target checkout has uncommitted changes (--allow-dirty)",
          default: false,
        },
        force: {
          type: "boolean",
          description: "Override safety guards (diverged HEAD / oversized patch / scope mismatch)",
          default: false,
        },
        maxFiles: {
          type: "number",
          description: "Maximum allowed changed files threshold for apply",
        },
        maxLines: {
          type: "number",
          description: "Maximum allowed changed lines threshold for apply",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller): Promise<unknown> => {
      const id = requireString(p, "id");
      const rawAction = (optionalString(p, "action") ?? "status").toLowerCase();
      if (rawAction === "diff") {
        return ctx.agents.inspectIsolationDiff(id);
      }
      if (rawAction !== "apply" && rawAction !== "discard" && rawAction !== "status") {
        throw new RpcParamError(
          `Invalid isolation action "${rawAction}". Expected "apply", "discard", "status", or "diff".`,
        );
      }
      if (rawAction === "apply" || rawAction === "discard") {
        const rec = ctx.agents.findAgent(id);
        assertSessionsDriverEpoch(
          ctx,
          [rec?.parentSessionId, rec?.childSessionId],
          p.driverEpoch,
          caller,
        );
      }
      const targetCwd = optionalString(p, "target");
      const allowMain = p.allowMain === true || p["allow-main"] === true;
      const allowDirty = p.allowDirty === true || p["allow-dirty"] === true;
      const force = p.force === true;
      const maxFiles = typeof p.maxFiles === "number" ? p.maxFiles : undefined;
      const maxLines = typeof p.maxLines === "number" ? p.maxLines : undefined;
      const applyOptions =
        targetCwd || allowMain || allowDirty || force || maxFiles !== undefined || maxLines !== undefined
          ? {
              ...(targetCwd ? { targetCwd } : {}),
              ...(allowMain ? { allowMainCheckout: true } : {}),
              ...(allowDirty ? { allowDirty: true } : {}),
              ...(force ? { force: true } : {}),
              ...(maxFiles !== undefined ? { maxFiles } : {}),
              ...(maxLines !== undefined ? { maxLines } : {}),
            }
          : undefined;
      return ctx.agents.handleIsolation(id, rawAction, applyOptions);
    },
  });
}
