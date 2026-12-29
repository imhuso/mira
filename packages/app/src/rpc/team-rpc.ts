import * as path from "node:path";
import { captureGitTargetSnapshot, collectWorkspaceChanges } from "../agent-verdict.ts";
import { isValidThinkingLevel } from "../mira-config.ts";
import { normalizeEffortToThinkingLevel } from "../role-registry.ts";
import { AppError } from "../session-service.ts";
import { importTeamConfig } from "../team-import.ts";
import type { TeamRigorLevel } from "../team-rigor.ts";
import {
  DRIVER_EPOCH_SCHEMA,
  assertSessionsDriverEpoch,
  optionalString,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function safeParseJsonArray(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text.split(",");
  }
}

function resolveTargetMainSessionId(
  ctx: RpcContext,
  p: Record<string, unknown>,
  options: { readonly allowCwdFallback?: boolean; readonly cwd?: string } = {},
): string {
  const explicit = optionalString(p, "sessionId") ?? optionalString(p, "session");
  if (explicit) {
    return explicit;
  }

  const sessions = ctx.sessions
    .listSessions()
    .filter((s) => !s.parentSessionId && !s.archived && s.status !== "disposed");

  const sorted = [...sessions].sort((a, b) => {
    const aAt = a.lastActiveAt ?? a.createdAt ?? 0;
    const bAt = b.lastActiveAt ?? b.createdAt ?? 0;
    return bAt - aAt;
  });

  if (options.cwd) {
    const targetCwd = path.resolve(options.cwd);
    const matching = sorted.find((s) => path.resolve(s.cwd) === targetCwd);
    if (matching) return matching.id;
  }

  if (sorted.length > 0) {
    return sorted[0]!.id;
  }

  if (options.allowCwdFallback && options.cwd) {
    return "default";
  }

  throw new AppError(
    "SESSION_NOT_FOUND",
    -32004,
    "No active main session found. Pass --session <sessionId> or create a session first.",
  );
}

export function registerTeamRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "team.roles",
    domain: "team",
    action: "roles",
    kind: "query",
    description: "List available team roles (built-in, plugin, and workspace overrides)",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Optional workspace path for role overrides" },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => ctx.roles.discoverRoles(optionalString(p, "cwd")),
  });

  ctx.commands.register({
    id: "team.role.setEnabled",
    domain: "team",
    action: "role.setEnabled",
    kind: "command",
    description: "Enable or disable a discovered team agent role in the target configuration layer",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name", "enabled"],
      properties: {
        name: { type: "string", description: "Agent role name (e.g. coder, reviewer, qa)" },
        enabled: { type: "boolean", description: "Whether the role is enabled" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration layer (default: global)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace path when scope is project or local",
        },
      },
    },
    handler: async (p) => {
      const name = requireString(p, "name").trim();
      if (!name) {
        throw new RpcParamError('Role "name" must be non-empty');
      }
      if (typeof p.enabled !== "boolean") {
        throw new RpcParamError('"enabled" must be a boolean');
      }
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : "global";
      const cwd = optionalString(p, "cwd");
      const currentEffective = ctx.configService.getEffectiveConfig(cwd).agents.disabled;
      const lowerName = name.toLowerCase();
      const nextDisabled = p.enabled
        ? currentEffective.filter((r) => r.toLowerCase() !== lowerName)
        : currentEffective.some((r) => r.toLowerCase() === lowerName)
          ? [...currentEffective]
          : [...currentEffective, name];

      ctx.configService.set("agents.disabled", nextDisabled, {
        scope,
        ...(cwd ? { cwd } : {}),
      });
      ctx.getConfigStore().invalidateCache();
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "agents.disabled",
        scope,
        value: nextDisabled,
      });
      const roles = await ctx.roles.discoverRoles(cwd);
      return {
        ok: true,
        name,
        enabled: p.enabled,
        scope,
        disabledRoles: nextDisabled,
        roles,
      };
    },
  });

  ctx.commands.register({
    id: "team.role.reorder",
    domain: "team",
    action: "role.reorder",
    kind: "command",
    description:
      "Set the display order of team agent roles; listed roles come first, the rest keep their order",
    inputSchema: {
      type: "object",
      required: ["order"],
      properties: {
        order: {
          type: "array",
          items: { type: "string" },
          description: 'Agent role names in display order, e.g. \'["coder","reviewer"]\'',
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration layer (default: global)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace path when scope is project or local",
        },
      },
    },
    handler: async (p) => {
      const raw = typeof p.order === "string" ? safeParseJsonArray(p.order) : p.order;
      if (!Array.isArray(raw)) {
        throw new RpcParamError('"order" must be an array of role names');
      }
      const order = [
        ...new Set(
          raw
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ];
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : "global";
      const cwd = optionalString(p, "cwd");
      ctx.configService.set("agents.order", order, {
        scope,
        ...(cwd ? { cwd } : {}),
      });
      ctx.getConfigStore().invalidateCache();
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "agents.order",
        scope,
        value: order,
      });
      const roles = await ctx.roles.discoverRoles(cwd);
      return { ok: true, scope, order, roles };
    },
  });

  ctx.commands.register({
    id: "team.role.get",
    domain: "team",
    action: "role.get",
    kind: "query",
    description: "Get full metadata and system prompt body for a single agent role",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Role name" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: async (p) => {
      const name = requireString(p, "name").trim();
      const cwd = optionalString(p, "cwd");
      const role = await ctx.roles.getRole(name, cwd);
      if (!role) {
        throw new AppError("ROLE_NOT_FOUND", -32004, `Role "${name}" not found`, {
          name,
        });
      }
      return role;
    },
  });

  ctx.commands.register({
    id: "team.role.save",
    domain: "team",
    action: "role.save",
    kind: "command",
    description:
      "Create or override an agent role Markdown definition in global, local (out-of-repo project), or project scope",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name", "body"],
      properties: {
        name: { type: "string", description: "Role identifier (e.g. coder, reviewer, re)" },
        label: {
          description:
            'Display name string, localized map ({ "zh-CN": "...", "en": "..." }), or null to clear',
        },
        description: { type: "string", description: "Short role summary" },
        body: { type: "string", description: "Role Markdown system prompt body" },
        model: {
          description: 'Model spec ("@group", "provider/model[:effort]", array of fallbacks, or null to clear)',
        },
        thinkingLevel: {
          description: "Default thinking level (low/medium/high/xhigh/max or null)",
        },
        readOnly: { type: "boolean", description: "Restrict role to read-only tools" },
        blocking: { type: "boolean", description: "Block lead turn until role finishes" },
        askUser: { type: "boolean", description: "Allow role to ask user directly" },
        reviewsPeers: {
          type: "boolean",
          description: "Allow role to send structured direct-fix requests via agent://<author>/fix",
        },
        tools: {
          description: "Explicit tool whitelist (array of names, comma-separated string, or null)",
        },
        spawns: {
          description: 'Allowed child roles ("*", array of role names, comma-separated string, or null)',
        },
        autoloadSkills: {
          description: "Skills automatically injected into this role (array, comma-separated string, or null)",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target scope (defaults to local when cwd is set, else global)",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace path for local/project scope" },
      },
    },
    handler: async (p) => {
      const name = requireString(p, "name").trim();
      if (typeof p.body !== "string") {
        throw new RpcParamError('Parameter "body" must be a string');
      }
      const cwd = optionalString(p, "cwd");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : cwd
            ? "local"
            : "global";

      const parseListOrNull = (val: unknown): readonly string[] | null | undefined => {
        if (val === undefined) return undefined;
        if (val === null || val === "") return null;
        if (Array.isArray(val)) {
          const items = val
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter(Boolean);
          return items.length > 0 ? items : null;
        }
        if (typeof val === "string") {
          const items = val
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
          return items.length > 0 ? items : null;
        }
        return undefined;
      };

      let model: string | readonly string[] | null | undefined;
      if (p.model === null || p.model === "") {
        model = null;
      } else if (typeof p.model === "string") {
        model = p.model.trim();
      } else if (Array.isArray(p.model)) {
        const list = p.model
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim());
        model = list.length > 0 ? list : null;
      }

      let thinkingLevel: ReturnType<typeof normalizeEffortToThinkingLevel> | null | undefined;
      if (p.thinkingLevel === null || p.thinkingLevel === "") {
        thinkingLevel = null;
      } else if (typeof p.thinkingLevel === "string") {
        const normalized = normalizeEffortToThinkingLevel(p.thinkingLevel);
        if (!normalized && !isValidThinkingLevel(p.thinkingLevel)) {
          throw new RpcParamError(`Invalid "thinkingLevel": "${p.thinkingLevel}"`);
        }
        thinkingLevel = normalized;
      }

      let spawns: readonly string[] | "*" | null | undefined;
      if (p.spawns === "*") {
        spawns = "*";
      } else {
        spawns = parseListOrNull(p.spawns);
      }

      let label: string | Readonly<Record<string, string>> | null | undefined;
      if (p.label === null || p.label === "") {
        label = null;
      } else if (typeof p.label === "string") {
        label = p.label.trim();
      } else if (p.label && typeof p.label === "object" && !Array.isArray(p.label)) {
        const map: Record<string, string> = {};
        for (const [k, v] of Object.entries(p.label as Record<string, unknown>)) {
          if (typeof v === "string" && k.trim() && v.trim()) {
            map[k.trim()] = v.trim();
          }
        }
        label = Object.keys(map).length > 0 ? map : null;
      }

      const role = await ctx.roles.saveRole({
        name,
        ...(label !== undefined ? { label } : {}),
        ...(typeof p.description === "string" ? { description: p.description } : {}),
        body: p.body,
        ...(model !== undefined ? { model } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(typeof p.readOnly === "boolean" ? { readOnly: p.readOnly } : {}),
        ...(typeof p.blocking === "boolean" ? { blocking: p.blocking } : {}),
        ...(typeof p.askUser === "boolean" ? { askUser: p.askUser } : {}),
        ...(typeof p.reviewsPeers === "boolean" ? { reviewsPeers: p.reviewsPeers } : {}),
        ...(parseListOrNull(p.tools) !== undefined
          ? { tools: parseListOrNull(p.tools) }
          : {}),
        ...(spawns !== undefined ? { spawns } : {}),
        ...(parseListOrNull(p.autoloadSkills) !== undefined
          ? { autoloadSkills: parseListOrNull(p.autoloadSkills) }
          : {}),
        scope,
        ...(cwd ? { cwd } : {}),
      });

      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: `role.${name}`,
        scope,
      });
      return {
        ok: true,
        scope,
        role,
        roles: await ctx.roles.discoverRoles(cwd),
      };
    },
  });

  ctx.commands.register({
    id: "team.role.delete",
    domain: "team",
    action: "role.delete",
    kind: "command",
    description:
      "Delete a custom or overridden agent role in global, local, or project scope (reverts to inherited fallback if present)",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Role name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target scope (defaults to local when cwd is set, else global)",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace path for local/project scope" },
      },
    },
    handler: async (p) => {
      const name = requireString(p, "name").trim();
      const cwd = optionalString(p, "cwd");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : cwd
            ? "local"
            : "global";
      const res = await ctx.roles.deleteRole({
        name,
        scope,
        ...(cwd ? { cwd } : {}),
      });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: `role.${name}`,
        scope,
      });
      return {
        ok: true,
        name,
        scope,
        ...res,
        roles: await ctx.roles.discoverRoles(cwd),
      };
    },
  });

  ctx.commands.register({
    id: "team.profile.get",
    domain: "team",
    action: "profile.get",
    kind: "query",
    description: "Read the effective team profile (local > project > compat > global)",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: (p) => ctx.teamMode.getTeamProfile(optionalString(p, "cwd")),
  });

  ctx.commands.register({
    id: "team.profile.set",
    domain: "team",
    action: "profile.set",
    kind: "command",
    description: "Save team profile Markdown in global, local (out-of-repo project), or project scope",
    positionalArgs: ["content"],
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "Markdown content for team profile" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target scope (defaults to local when cwd is set, else global)",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace path for local/project scope" },
      },
    },
    handler: (p) => {
      if (typeof p.content !== "string") {
        throw new RpcParamError('Parameter "content" must be a string');
      }
      const cwd = optionalString(p, "cwd");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : cwd
            ? "local"
            : "global";
      const res = ctx.teamMode.setTeamProfile({
        content: p.content,
        scope,
        ...(cwd ? { cwd } : {}),
      });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "team.profile",
        scope,
      });
      return res;
    },
  });

  ctx.commands.register({
    id: "team.profile.reset",
    domain: "team",
    action: "profile.reset",
    kind: "command",
    destructive: true,
    description: "Remove team profile override in global, local, or project scope to restore inheritance",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target scope (defaults to local when cwd is set, else global)",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace path for local/project scope" },
      },
    },
    handler: (p) => {
      const cwd = optionalString(p, "cwd");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : cwd
            ? "local"
            : "global";
      const res = ctx.teamMode.resetTeamProfile({
        scope,
        ...(cwd ? { cwd } : {}),
      });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "team.profile",
        scope,
      });
      return res;
    },
  });

  ctx.commands.register({
    id: "team.flows",
    domain: "team",
    action: "flows",
    kind: "query",
    description: "List available team orchestration flows",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.teams.listFlows(),
  });

  ctx.commands.register({
    id: "team.list",
    domain: "team",
    action: "list",
    kind: "query",
    description: "List team runs ordered by newest first (archived sessions omitted by default)",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: {
          type: "boolean",
          description: "Include runs belonging to archived or disposed sessions (--include-archived)",
          default: false,
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const includeArchived =
        p.includeArchived === true || p["include-archived"] === true;
      return ctx.teams.listRuns({ includeArchived });
    },
  });

  ctx.commands.register({
    id: "team.get",
    domain: "team",
    action: "get",
    kind: "query",
    description: "Get a team run and its step/gate state by ID",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Team run ID" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      const run = ctx.teams.getRun(id);
      if (!run) {
        throw new AppError("SESSION_NOT_FOUND", -32004, `Team run "${id}" not found`, { id });
      }
      return run;
    },
  });

  ctx.commands.register({
    id: "team.start",
    domain: "team",
    action: "start",
    kind: "command",
    description: "Start a new team workflow run (default flow: code-review-test)",
    positionalArgs: ["cwd", "goal"],
    inputSchema: {
      type: "object",
      required: ["cwd", "goal"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Workspace directory" },
        goal: { type: "string", description: "Task goal for the team" },
        flow: { type: "string", description: "Flow ID (default: code-review-test)" },
        parentSessionId: { type: "string", description: "Optional parent session ID" },
        autoDispatch: {
          type: "boolean",
          description: "Automatically spawn a subagent session for the initial role step",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const cwd = requireString(p, "cwd");
      const goal = requireString(p, "goal");
      const flowId = optionalString(p, "flow");
      const parentSessionId = optionalString(p, "parentSessionId");
      const autoDispatch = p.autoDispatch === true;
      if (autoDispatch && parentSessionId) {
        assertSessionsDriverEpoch(ctx, [parentSessionId], p.driverEpoch, caller);
      }
      return ctx.teams.startRun({
        cwd,
        goal,
        ...(flowId ? { flowId } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(autoDispatch ? { autoDispatch } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "team.advance",
    domain: "team",
    action: "advance",
    kind: "command",
    description: "Mark the current role step complete and advance to the next step or gate",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Team run ID" },
        summary: { type: "string", description: "Optional summary of completed work" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const id = requireString(p, "id");
      const run = ctx.teams.getRun(id);
      assertSessionsDriverEpoch(ctx, [run?.parentSessionId], p.driverEpoch, caller);
      const summary = optionalString(p, "summary");
      return ctx.teams.advanceStep(id, summary);
    },
  });

  ctx.commands.register({
    id: "team.gate.pass",
    domain: "team",
    action: "gate.pass",
    kind: "command",
    description: "Approve/pass a gate step in a team run",
    positionalArgs: ["id", "stepId"],
    inputSchema: {
      type: "object",
      required: ["id", "stepId"],
      properties: {
        id: { type: "string", description: "Team run ID" },
        stepId: { type: "string", description: "Gate step ID (e.g. review, test)" },
        reason: { type: "string", description: "Optional approval note" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const id = requireString(p, "id");
      const run = ctx.teams.getRun(id);
      assertSessionsDriverEpoch(ctx, [run?.parentSessionId], p.driverEpoch, caller);
      const stepId = requireString(p, "stepId");
      const reason = optionalString(p, "reason");
      return ctx.teams.passGate(id, stepId, reason);
    },
  });

  ctx.commands.register({
    id: "team.gate.block",
    domain: "team",
    action: "gate.block",
    kind: "command",
    description: "Block/reject a gate step in a team run",
    positionalArgs: ["id", "stepId"],
    inputSchema: {
      type: "object",
      required: ["id", "stepId"],
      properties: {
        id: { type: "string", description: "Team run ID" },
        stepId: { type: "string", description: "Gate step ID (e.g. review, test)" },
        reason: { type: "string", description: "Reason for blocking" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const id = requireString(p, "id");
      const run = ctx.teams.getRun(id);
      assertSessionsDriverEpoch(ctx, [run?.parentSessionId], p.driverEpoch, caller);
      const stepId = requireString(p, "stepId");
      const reason = optionalString(p, "reason");
      return ctx.teams.blockGate(id, stepId, reason);
    },
  });

  ctx.commands.register({
    id: "team.abort",
    domain: "team",
    action: "abort",
    kind: "command",
    description: "Abort an active team run",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Team run ID" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const id = requireString(p, "id");
      const run = ctx.teams.getRun(id);
      assertSessionsDriverEpoch(ctx, [run?.parentSessionId], p.driverEpoch, caller);
      return ctx.teams.abortRun(id);
    },
  });

  // T10: Team Mode, Guard & Batch Manifest commands
  ctx.commands.register({
    id: "team.mode.get",
    domain: "team",
    action: "mode.get",
    kind: "query",
    description:
      "Get per-session team mode, lead guard state, and config diagnostics; scope=project returns the project default for new sessions (see `team rigor` for merge rigor)",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId" },
        scope: {
          type: "string",
          enum: ["session", "project"],
          description: "session (default) or project (default for new sessions in cwd)",
        },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: (p) => {
      const cwd = optionalString(p, "cwd");
      if (optionalString(p, "scope") === "project") {
        return ctx.teamMode.getProjectDefaultStatus(cwd ?? process.cwd());
      }
      const sid = resolveTargetMainSessionId(ctx, p, { allowCwdFallback: true, cwd });
      return ctx.teamMode.getStatus(sid, cwd);
    },
  });

  ctx.commands.register({
    id: "team.mode.set",
    domain: "team",
    action: "mode.set",
    kind: "command",
    description:
      "Set per-session team mode (`on|off`); use `team rigor` to manage merge rigor",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId" },
        mode: { type: "string", enum: ["on", "off"], description: "Team mode" },
        userLocked: {
          type: "boolean",
          description: "Lock team mode so the lead cannot turn it off autonomously",
        },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: (p) => {
      const cwd = optionalString(p, "cwd");
      const sid = resolveTargetMainSessionId(ctx, p, { cwd });
      const rawMode = optionalString(p, "mode")?.toLowerCase();
      if (rawMode && rawMode !== "on" && rawMode !== "off") {
        throw new RpcParamError(`Invalid team mode "${rawMode}". Expected "on" or "off".`);
      }
      const userLocked =
        typeof p.userLocked === "boolean" ? p.userLocked : undefined;
      return ctx.teamMode.setMode({
        sessionId: sid,
        ...(rawMode ? { mode: rawMode as "on" | "off" } : {}),
        manual: true,
        actor: "user",
        ...(userLocked !== undefined ? { userLocked } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  const VALID_TEAM_MODE_ACTIONS = new Set([
    "on",
    "off",
    "status",
  ]);

  const handleSessionOrTeamMode = (rawParams: Record<string, unknown>) => {
    // Support both `mira session team <action> [--session <id>]` and
    // `mira session team <id> <action>` (consistent with `session.permission <id> <mode>`).
    let p = rawParams;
    const rawFirst = optionalString(rawParams, "action");
    const rawSecond = optionalString(rawParams, "sessionId");
    if (
      rawFirst &&
      !VALID_TEAM_MODE_ACTIONS.has(rawFirst.toLowerCase()) &&
      rawSecond &&
      VALID_TEAM_MODE_ACTIONS.has(rawSecond.toLowerCase())
    ) {
      p = { ...rawParams, sessionId: rawFirst, action: rawSecond };
    }

    const cwd = optionalString(p, "cwd");
    const rawAction = (optionalString(p, "action") ?? "status").toLowerCase();
    const lock =
      typeof p.lock === "boolean"
        ? p.lock
        : typeof p.userLocked === "boolean"
          ? p.userLocked
          : undefined;
    if (rawAction === "status") {
      const sid = resolveTargetMainSessionId(ctx, p, { allowCwdFallback: true, cwd });
      return ctx.teamMode.getStatus(sid, cwd);
    }
    const sid = resolveTargetMainSessionId(ctx, p, { cwd });
    if (rawAction === "on" || rawAction === "off") {
      return ctx.teamMode.setMode({
        sessionId: sid,
        mode: rawAction,
        manual: true,
        actor: "user",
        ...(lock !== undefined ? { userLocked: rawAction === "off" ? false : lock } : {}),
        ...(cwd ? { cwd } : {}),
      });
    }
    throw new RpcParamError(
      `Invalid team mode action "${rawAction}". Expected on, off, or status.`,
    );
  };

  ctx.commands.register({
    id: "team.mode",
    domain: "team",
    action: "mode",
    kind: "command",
    description:
      "Inspect or toggle team mode (`on|off|status`); use `team rigor` for merge rigor",
    positionalArgs: ["action"],
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["on", "off", "status"],
          description: "Action (on | off | status)",
          default: "status",
        },
        lock: {
          type: "boolean",
          description: "Lock team mode so the lead cannot turn it off autonomously (default true on 'on')",
        },
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace directory" },
      },
    },
    handler: handleSessionOrTeamMode,
  });

  ctx.commands.register({
    id: "session.team",
    domain: "session",
    action: "team",
    kind: "command",
    description:
      "Inspect or toggle session-level team mode (`on|off|status`) with CLI/UI parity; use `team rigor` for merge rigor",
    positionalArgs: ["action", "sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["on", "off", "status"],
          description: "Action (on | off | status)",
          default: "status",
        },
        lock: {
          type: "boolean",
          description: "Lock team mode so the lead cannot turn it off autonomously (default true on 'on')",
        },
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace directory" },
      },
    },
    handler: handleSessionOrTeamMode,
  });

  ctx.commands.register({
    id: "team.guard",
    domain: "team",
    action: "guard",
    kind: "command",
    description: "Toggle or inspect the team lead boundary guard (`on|off|status`)",
    positionalArgs: ["action"],
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["on", "off", "status"],
          description: "Guard action (on | off | status)",
          default: "status",
        },
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace directory" },
      },
    },
    handler: (p) => {
      const cwd = optionalString(p, "cwd");
      const rawAction = (optionalString(p, "action") ?? "status").toLowerCase();
      if (rawAction === "status") {
        const sid = resolveTargetMainSessionId(ctx, p, { allowCwdFallback: true, cwd });
        return ctx.teamMode.getStatus(sid, cwd);
      }
      if (rawAction === "on" || rawAction === "off") {
        const sid = resolveTargetMainSessionId(ctx, p, { cwd });
        return ctx.teamMode.setGuard({
          sessionId: sid,
          enabled: rawAction === "on",
          ...(cwd ? { cwd } : {}),
        });
      }
      throw new RpcParamError(`Invalid team guard action "${rawAction}". Expected on, off, or status.`);
    },
  });

  ctx.commands.register({
    id: "team.batch.get",
    domain: "team",
    action: "batch.get",
    kind: "query",
    description: "Read the session-scoped team plan summary for Agent Hub compatibility",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Optional session ID" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: (p) => {
      const sid = optionalString(p, "sessionId");
      const cwd = optionalString(p, "cwd");
      return ctx.teamMode.getBatchManifest(sid, cwd);
    },
  });

  ctx.commands.register({
    id: "team.plan.get",
    domain: "team",
    action: "plan.get",
    aliases: ["plan"],
    kind: "query",
    cwdFromShell: true,
    description: "Inspect the session-scoped outcome plan (`team://plan`) and synthesized thread states",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      const explicitSid =
        optionalString(p, "sessionId") ?? optionalString(p, "session");
      const sid =
        explicitSid ??
        (() => {
          try {
            return resolveTargetMainSessionId(ctx, p, {
              allowCwdFallback: true,
              cwd,
            });
          } catch {
            return "";
          }
        })();
      if (!sid) {
        return {
          found: false,
          sessionId: "",
          plan: null,
          threads: [],
          unassignedAgentIds: [],
          totalTasks: 0,
          completedTasks: 0,
        };
      }
      return ctx.teamMode.getPlan(sid);
    },
  });

  ctx.commands.register({
    id: "team.plan.set",
    domain: "team",
    action: "plan.set",
    kind: "command",
    cwdFromShell: true,
    description:
      "Write or update the session-scoped team outcome plan (`mira team plan set --shape <shape> [--deviationReason <text>] [--goal <title>] [--summary <text>] [--threads '<json>'] [--contracts '<json>']`)",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
        shape: {
          type: "string",
          description:
            "Team shape: solo|delegate|boost|swarm|milestone; required on the first write unless the session was created with --shape",
        },
        deviationReason: {
          type: "string",
          description: "Why the shape differs from the sizing suggestion",
        },
        goal: {
          description: "Overall goal title string or `{ title, summary }` object (--goal)",
        },
        summary: {
          type: "string",
          description: "Optional goal summary (--summary)",
        },
        threads: {
          description:
            "Outcome threads array or JSON array string (`[{ id, title, goal?, tasks }]`)",
        },
        contracts: {
          description:
            "Interface contracts array or JSON array string (`[{ id, title, body, owners? }]`)",
        },
        plan: {
          description: "Full TeamPlanManifest object or JSON string",
        },
      },
    },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      const sid = resolveTargetMainSessionId(ctx, p, { cwd });

      let payload: unknown;
      if (p.plan !== undefined) {
        if (typeof p.plan === "string") {
          try {
            payload = JSON.parse(p.plan);
          } catch (err) {
            throw new RpcParamError(
              `Invalid JSON in --plan: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } else {
          payload = p.plan;
        }
      } else {
        const rawGoal = p.goal;
        const summary = optionalString(p, "summary");
        const shape = optionalString(p, "shape");
        const deviationReason = optionalString(p, "deviationReason");
        let parsedThreads: unknown;
        if (typeof p.threads === "string") {
          if (p.threads.trim()) {
            try {
              parsedThreads = JSON.parse(p.threads);
            } catch (err) {
              throw new RpcParamError(
                `Invalid JSON in --threads: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else {
            parsedThreads = [];
          }
        } else if (Array.isArray(p.threads)) {
          parsedThreads = p.threads;
        } else if (p.threads !== undefined) {
          throw new RpcParamError('"threads" must be a JSON array.');
        }

        let parsedContracts: unknown;
        if (typeof p.contracts === "string") {
          if (p.contracts.trim()) {
            try {
              parsedContracts = JSON.parse(p.contracts);
            } catch (err) {
              throw new RpcParamError(
                `Invalid JSON in --contracts: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else {
            parsedContracts = [];
          }
        } else if (Array.isArray(p.contracts)) {
          parsedContracts = p.contracts;
        } else if (p.contracts !== undefined) {
          throw new RpcParamError('"contracts" must be a JSON array.');
        }

        const goalObj =
          typeof rawGoal === "string"
            ? { title: rawGoal, ...(summary ? { summary } : {}) }
            : rawGoal && typeof rawGoal === "object" && !Array.isArray(rawGoal)
              ? {
                  ...(rawGoal as Record<string, unknown>),
                  ...(summary ? { summary } : {}),
                }
              : undefined;
        payload = {
          version: 1,
          ...(shape ? { shape } : {}),
          ...(deviationReason ? { deviationReason } : {}),
          ...(goalObj !== undefined ? { goal: goalObj } : {}),
          ...(parsedThreads !== undefined ? { threads: parsedThreads } : {}),
          ...(parsedContracts !== undefined ? { contracts: parsedContracts } : {}),
        };
      }

      try {
        return await ctx.teamMode.setPlan(sid, payload);
      } catch (err) {
        throw new RpcParamError(
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  });

  ctx.commands.register({
    id: "team.plan.clear",
    domain: "team",
    action: "plan.clear",
    kind: "command",
    destructive: true,
    cwdFromShell: true,
    description: "Clear the session-scoped team outcome plan (`mira team plan clear`)",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      const sid = resolveTargetMainSessionId(ctx, p, { cwd });
      return ctx.teamMode.clearPlan(sid);
    },
  });

  ctx.commands.register({
    id: "team.contract.get",
    domain: "team",
    action: "contract.get",
    aliases: ["contract"],
    kind: "query",
    cwdFromShell: true,
    positionalArgs: ["id"],
    description:
      "Read a versioned interface contract declared in `team://plan` (`mira team contract get <id> [--version <n>]`)",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Contract ID (`<id>` or `<id>@<version>`)",
        },
        version: {
          type: "integer",
          description: "Optional specific contract version number (--version)",
        },
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: async (p) => {
      const rawId = requireString(p, "id").trim().replace(/^contract:\/\//i, "");
      if (!rawId) {
        throw new RpcParamError('Contract "id" must be non-empty.');
      }
      let cleanId = rawId;
      let ver: number | undefined;
      if (typeof p.version === "number" && Number.isFinite(p.version)) {
        if (!Number.isInteger(p.version) || p.version < 1) {
          throw new RpcParamError('"version" must be a positive integer.');
        }
        ver = p.version;
      } else if (typeof p.version === "string" && p.version.trim().length > 0) {
        const parsed = Number(p.version.trim());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new RpcParamError('"version" must be a positive integer.');
        }
        ver = parsed;
      }

      const atIdx = rawId.lastIndexOf("@");
      if (atIdx > 0) {
        const suffix = rawId.slice(atIdx + 1);
        if (!/^\d+$/.test(suffix) || Number(suffix) < 1) {
          throw new RpcParamError(
            `Invalid contract version in "${rawId}". Expected <id>@<positive-integer>.`,
          );
        }
        cleanId = rawId.slice(0, atIdx);
        if (ver === undefined) {
          ver = Number(suffix);
        }
      }

      const cwd = optionalString(p, "cwd");
      const explicitSid =
        optionalString(p, "sessionId") ?? optionalString(p, "session");
      const sid =
        explicitSid ??
        (() => {
          try {
            return resolveTargetMainSessionId(ctx, p, {
              allowCwdFallback: true,
              cwd,
            });
          } catch {
            return "";
          }
        })();
      if (!sid) {
        return {
          found: false,
          sessionId: "",
          id: cleanId,
          ...(ver !== undefined ? { requestedVersion: ver } : {}),
          availableVersions: [],
          contract: null,
          current: null,
        };
      }
      return ctx.teamMode.getContract(sid, cleanId, ver);
    },
  });

  ctx.commands.register({
    id: "team.timeline.get",
    domain: "team",
    action: "timeline.get",
    aliases: ["timeline"],
    kind: "query",
    cwdFromShell: true,
    description:
      "Read the session-scoped collaboration event timeline (`mira team timeline [--session <id>] [--since <ts|iso>] [--limit <n>]`)",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
        since: {
          description:
            "Filter events at or after this epoch ms timestamp or ISO-8601 date string (--since)",
        },
        limit: {
          type: "integer",
          description: "Maximum number of most recent events to return (--limit)",
        },
      },
    },
    handler: async (p) => {
      let since: number | undefined;
      if (typeof p.since === "number" && Number.isFinite(p.since)) {
        since = p.since;
      } else if (typeof p.since === "string" && p.since.trim().length > 0) {
        const trimmed = p.since.trim();
        if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
          since = Number(trimmed);
        } else {
          const parsedTs = Date.parse(trimmed);
          if (Number.isNaN(parsedTs)) {
            throw new RpcParamError(
              `Invalid --since value "${trimmed}". Expected epoch timestamp (ms) or ISO-8601 date string.`,
            );
          }
          since = parsedTs;
        }
      }

      let limit: number | undefined;
      if (typeof p.limit === "number" && Number.isFinite(p.limit)) {
        if (!Number.isInteger(p.limit) || p.limit < 1) {
          throw new RpcParamError('"limit" must be a positive integer.');
        }
        limit = p.limit;
      } else if (typeof p.limit === "string" && p.limit.trim().length > 0) {
        const parsedLimit = Number(p.limit.trim());
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
          throw new RpcParamError('"limit" must be a positive integer.');
        }
        limit = parsedLimit;
      }

      const cwd = optionalString(p, "cwd");
      const explicitSid =
        optionalString(p, "sessionId") ?? optionalString(p, "session");
      const sid =
        explicitSid ??
        (() => {
          try {
            return resolveTargetMainSessionId(ctx, p, {
              allowCwdFallback: true,
              cwd,
            });
          } catch {
            return "";
          }
        })();
      if (!sid) {
        return { sessionId: "", events: [], total: 0 };
      }
      return ctx.teamMode.timeline(sid, {
        ...(since !== undefined ? { since } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "team.sizing.suggest",
    domain: "team",
    action: "sizing.suggest",
    aliases: ["sizing"],
    kind: "query",
    cwdFromShell: true,
    description:
      "Compute a zero-LLM team sizing recommendation (`solo` | `solo+verify` | `slices`) from GitHub issue metadata, task prompt, and workspace layout",
    inputSchema: {
      type: "object",
      properties: {
        issue: {
          type: "integer",
          description: "Optional GitHub issue number (--issue N)",
        },
        prompt: {
          type: "string",
          description: "Optional task description text",
        },
        files: {
          type: "string",
          description: "Optional comma-separated (or JSON array) of candidate/changed file paths (--files)",
        },
        predictedRigor: {
          type: "string",
          enum: ["self", "standard", "strict"],
          description: "Optional opening rigor prediction level (--predicted-rigor)",
        },
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Alias for sessionId (--session)" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace path" },
      },
    },
    handler: async (p) => {
      let issue: number | undefined;
      if (typeof p.issue === "number" && Number.isFinite(p.issue)) {
        if (!Number.isInteger(p.issue) || p.issue < 1) {
          throw new RpcParamError('"issue" must be a positive integer.');
        }
        issue = p.issue;
      } else if (typeof p.issue === "string" && p.issue.trim().length > 0) {
        const cleaned = p.issue.trim().replace(/^#/, "");
        const parsed = Number(cleaned);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new RpcParamError('"issue" must be a positive integer.');
        }
        issue = parsed;
      }
      const prompt = optionalString(p, "prompt");
      const cwd = optionalString(p, "cwd");
      const explicitSid =
        optionalString(p, "sessionId") ?? optionalString(p, "session");
      const filesRaw = p.files;
      const files = Array.isArray(filesRaw)
        ? filesRaw.map(String).map((s) => s.trim()).filter(Boolean)
        : typeof filesRaw === "string" && filesRaw.trim().length > 0
          ? (safeParseJsonArray(filesRaw) as unknown[])
              .map(String)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const rawPredicted =
        optionalString(p, "predictedRigor") ?? optionalString(p, "predicted-rigor");
      let predictedRigor: { readonly level: TeamRigorLevel } | undefined;
      if (rawPredicted !== undefined) {
        if (
          rawPredicted !== "self" &&
          rawPredicted !== "standard" &&
          rawPredicted !== "strict"
        ) {
          throw new RpcParamError(
            `Invalid "predictedRigor": "${rawPredicted}". Expected "self" | "standard" | "strict".`,
          );
        }
        predictedRigor = { level: rawPredicted };
      }
      return ctx.teamMode.suggestSizing({
        ...(explicitSid ? { sessionId: explicitSid } : {}),
        ...(issue !== undefined ? { issue } : {}),
        ...(prompt ? { prompt } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(predictedRigor ? { predictedRigor } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "team.directFix.set",
    domain: "team",
    action: "directFix.set",
    aliases: ["direct-fix.set", "direct-fix"],
    kind: "command",
    description:
      "Enable or disable constrained peer-reviewer direct-fix routing (`team.directFix.enabled`)",
    positionalArgs: ["enabled"],
    inputSchema: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: {
          type: "boolean",
          description: "Whether peer-reviewer direct-fix routing is enabled",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description:
            "Target configuration layer (defaults to local when cwd is set, else global)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace path when scope is project or local",
        },
      },
    },
    handler: (p) => {
      let enabled: boolean;
      if (typeof p.enabled === "boolean") {
        enabled = p.enabled;
      } else if (typeof p.enabled === "string") {
        const lower = p.enabled.trim().toLowerCase();
        if (lower === "true" || lower === "on" || lower === "1") {
          enabled = true;
        } else if (lower === "false" || lower === "off" || lower === "0") {
          enabled = false;
        } else {
          throw new RpcParamError('"enabled" must be a boolean (true or false)');
        }
      } else {
        throw new RpcParamError('"enabled" must be a boolean');
      }

      const cwd = optionalString(p, "cwd");
      let scope: "global" | "project" | "local";
      if (p.scope === undefined) {
        scope = cwd ? "local" : "global";
      } else if (
        p.scope === "global" ||
        p.scope === "project" ||
        p.scope === "local"
      ) {
        scope = p.scope;
      } else {
        throw new RpcParamError(
          `Invalid "scope": "${String(p.scope)}". Expected global, project, or local.`,
        );
      }
      if ((scope === "project" || scope === "local") && !cwd) {
        throw new RpcParamError(`Scope "${scope}" requires "cwd".`);
      }

      ctx.configService.set("team.directFix.enabled", enabled, {
        scope,
        ...(cwd ? { cwd } : {}),
      });
      ctx.getConfigStore().invalidateCache();
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "team.directFix.enabled",
        scope,
        value: enabled,
        ...(cwd ? { cwd } : {}),
      });
      return {
        ok: true,
        enabled,
        scope,
        effective: ctx.configService.getEffectiveConfig(cwd).team.directFix.enabled,
      };
    },
  });

  ctx.commands.register({
    id: "team.alerts.list",
    domain: "team",
    action: "alerts.list",
    kind: "query",
    description: "List recent member watch alerts (team.alert) optionally filtered by agent or parent session",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Optional agent ID filter" },
        parentSessionId: {
          type: "string",
          description: "Filter alerts to this parent session and its descendant members (--parent-session-id)",
        },
        sessionId: {
          type: "string",
          description: "Alias for parentSessionId (--session-id)",
        },
        includeArchived: {
          type: "boolean",
          description: "Include alerts belonging to archived or disposed sessions (--include-archived)",
          default: false,
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const agentId = optionalString(p, "agentId") ?? optionalString(p, "agent-id");
      const parentSessionId =
        optionalString(p, "parentSessionId") ??
        optionalString(p, "parent-session-id") ??
        optionalString(p, "sessionId") ??
        optionalString(p, "session-id");
      const includeArchived =
        p.includeArchived === true || p["include-archived"] === true;
      return ctx.teamWatch.listAlerts({
        ...(agentId ? { agentId } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(includeArchived ? { includeArchived: true } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "team.import",
    domain: "team",
    action: "import",
    kind: "command",
    destructive: true,
    description:
      "Idempotently import external team configuration (model roles, budgets, guard, watch) into Mira config",
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description: "Source format (omp)",
          default: "omp",
        },
        dryRun: {
          type: "boolean",
          description: "Preview changes without writing files (--dry-run)",
          default: false,
        },
        overwrite: {
          type: "boolean",
          description: "Overwrite existing user-configured keys (--overwrite)",
          default: false,
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory for project-scoped rules",
        },
      },
    },
    handler: (p) => {
      const from = optionalString(p, "from") ?? "omp";
      const dryRun = p.dryRun === true || p["dry-run"] === true;
      const overwrite = p.overwrite === true;
      const cwd = optionalString(p, "cwd");
      const res = importTeamConfig({
        from,
        dryRun,
        overwrite,
        ...(cwd ? { cwd } : {}),
        configService: ctx.configService,
      });
      if (!dryRun && res.appliedCount > 0) {
        ctx.getConfigStore().invalidateCache();
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "team.import",
          appliedCount: res.appliedCount,
        });
      }
      return res;
    },
  });

  ctx.commands.register({
    id: "team.rigor.get",
    domain: "team",
    action: "rigor.get",
    aliases: ["rigor"],
    kind: "query",
    description: "Inspect effective team rigor configuration and session rigor overrides / 查看当前严谨度配置与会话状态",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Optional session ID" },
        session: { type: "string", description: "Optional session ID alias" },
        cwd: { type: "string", format: "local-path", description: "Optional repository path" },
      },
    },
    handler: (p) => {
      const sid = optionalString(p, "sessionId") ?? optionalString(p, "session");
      const explicitCwd = optionalString(p, "cwd");
      const shellCwd = optionalString(p, "shellCwd");
      const cwd = explicitCwd ?? (!sid ? shellCwd : undefined);
      return ctx.teamMode.getRigorStatus({
        ...(sid ? { sessionId: sid } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "team.rigor.check",
    domain: "team",
    action: "rigor.check",
    kind: "query",
    description: "Compute rigor level and check merge verdict readiness for given files/head/labels / 按真实改动计算严谨度并检查合并结论就绪状态",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Repository path" },
        sessionId: { type: "string", description: "Optional session ID" },
        session: { type: "string", description: "Optional session ID alias" },
        files: {
          type: "string",
          description: "Comma-separated (or JSON array) of changed file paths",
        },
        head: { type: "string", description: "Optional HEAD commit SHA" },
        labels: {
          type: "string",
          description: "Optional comma-separated (or JSON array) of issue/PR labels",
        },
        patch: { type: "string", description: "Optional diff patch text" },
      },
    },
    handler: async (p) => {
      const sid = optionalString(p, "sessionId") ?? optionalString(p, "session");
      const explicitCwd = optionalString(p, "cwd");
      const shellCwd = optionalString(p, "shellCwd");
      const cwd = explicitCwd ?? (!sid ? shellCwd : undefined);
      const headSha = optionalString(p, "head");
      const patch = optionalString(p, "patch");
      const hasExplicitFiles = p.files !== undefined;
      const filesRaw = p.files;
      const files = Array.isArray(filesRaw)
        ? filesRaw.map(String).map((s) => s.trim()).filter(Boolean)
        : typeof filesRaw === "string"
          ? filesRaw.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      const labelsRaw = p.labels;
      const labels = Array.isArray(labelsRaw)
        ? labelsRaw.map(String).map((s) => s.trim()).filter(Boolean)
        : typeof labelsRaw === "string"
          ? labelsRaw.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      if (!hasExplicitFiles && !patch && !headSha) {
        if (sid) {
          return ctx.teamMode.checkSessionRigorReadiness(sid, {
            ...(cwd ? { cwd } : {}),
            ...(labels.length > 0 ? { labels } : {}),
          });
        }
        if (cwd) {
          const [snapshot, changes] = await Promise.all([
            captureGitTargetSnapshot(cwd),
            collectWorkspaceChanges(cwd),
          ]);
          return ctx.teamMode.checkMergeReadiness({
            cwd,
            ...(snapshot.headCommit ? { headSha: snapshot.headCommit } : {}),
            files: changes.files,
            ...(changes.patch ? { patch: changes.patch } : {}),
            ...(labels.length > 0 ? { labels } : {}),
          });
        }
      }
      return ctx.teamMode.checkMergeReadiness({
        ...(cwd ? { cwd } : {}),
        ...(sid ? { sessionId: sid } : {}),
        ...(headSha ? { headSha } : {}),
        files,
        ...(patch ? { patch } : {}),
        ...(labels.length > 0 ? { labels } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "team.rigor.raise",
    domain: "team",
    action: "rigor.raise",
    kind: "command",
    destructive: true,
    description: "Raise session rigor floor (upward only; defaults to strict) / 上调会话严谨度下限（只升不降，默认 strict）",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        session: { type: "string", description: "Target session ID alias" },
        to: { type: "string", enum: ["standard", "strict"], description: "Target rigor level (default: strict)" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: (p) => {
      const cwd = optionalString(p, "cwd");
      const sid = resolveTargetMainSessionId(ctx, p, { cwd });
      const rawTo = optionalString(p, "to") ?? "strict";
      if (rawTo !== "standard" && rawTo !== "strict") {
        throw new RpcParamError('Invalid "to": expected "standard" | "strict"');
      }
      const level = ctx.teamMode.raiseRigor(sid, rawTo);
      return { ok: true, sessionId: sid, raised: level };
    },
  });

  ctx.commands.register({
    id: "team.rigor.lower.request",
    domain: "team",
    action: "rigor.lower.request",
    aliases: ["rigor.lower"],
    kind: "command",
    description: "Request user-only in-session approval card to lower rigor for the current HEAD commit / 发起用户批准卡片以针对当前提交下调严谨度",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["to", "reason"],
      properties: {
        sessionId: { type: "string" },
        session: { type: "string" },
        to: { type: "string", enum: ["self", "standard"], description: "Target lower rigor level" },
        reason: { type: "string", description: "Why lowering rigor is safe for this commit" },
        head: { type: "string", description: "Optional HEAD commit SHA to pin the approval" },
        wait: { type: "boolean", description: "Wait for user approval decision instead of returning pending immediately (default: false)" },
        cwd: { type: "string", format: "local-path" },
      },
    },
    handler: async (p) => {
      const explicitCwd = optionalString(p, "cwd");
      const shellCwd = optionalString(p, "shellCwd");
      const sid = resolveTargetMainSessionId(ctx, p, { cwd: explicitCwd ?? shellCwd });
      const to = requireString(p, "to");
      if (to !== "self" && to !== "standard") {
        throw new RpcParamError('Invalid "to": expected "self" | "standard"');
      }
      const reason = requireString(p, "reason").trim();
      if (!reason) {
        throw new RpcParamError('"reason" must be non-empty');
      }
      const headSha = optionalString(p, "head");
      const wait = p.wait === true || p.wait === "true";
      return ctx.teamMode.requestRigorLower({
        sessionId: sid,
        to,
        reason,
        wait,
        ...(headSha ? { headSha } : {}),
        ...(explicitCwd ? { cwd: explicitCwd } : {}),
      });
    },
  });
}
