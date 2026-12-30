import path from "node:path";
import type {
  ApprovalRequestId,
  ModelRef,
  PermissionMode,
  ThinkingLevel,
  UserAttachment,
  UserInput,
} from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolProvider,
} from "@mira/tool-api";
import type {
  CallerContext,
  SessionInterruptedBy,
  UserPromptDisplay,
} from "@mira/ui-api";
import type { AskManager } from "../tools/ask-tool.ts";
import {
  MAX_BACKGROUND_JOB_MS,
  type BashJobManager,
} from "../tools/bash-tool.ts";
import type { TodoManager } from "../tools/todo-tool.ts";
import { extractSessionTurns } from "../session-recap-helpers.ts";
import {
  isValidPermissionMode,
  isValidThinkingLevel,
  VALID_PERMISSION_MODES,
  VALID_THINKING_LEVELS,
} from "../mira-config.ts";
import { parseModelRefString } from "../model-service.ts";
import { stripSubagentAssignmentBoilerplate } from "../role-registry.ts";
import {
  AppError,
  type CreateSessionOptions,
  type PromptTurnOptions,
  type PromptTurnOrigin,
} from "../session-service.ts";
import {
  parseSessionLaunchOptions,
  SESSION_LAUNCH_SCHEMA_PROPERTIES,
} from "../session-launch-options.ts";
import { SESSION_APPROVAL_USER_ALLOWED_TOPIC } from "../session/session-helpers.ts";
import { isCliSurfaceCaller } from "../autopilot/autopilot-service.ts";
import { normalizeInterruptNote } from "../session-interrupt.ts";
import { attributeDecision } from "../unattended-attribution.ts";
import { isUserOnlyRequest } from "../user-only-guard.ts";
import {
  DRIVER_EPOCH_SCHEMA,
  assertSessionsDriverEpoch,
  isRecord,
  optionalBoolean,
  optionalString,
  parseAttachments,
  parseDecision,
  parseMcpServers,
  parseOptionalDriverEpoch,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function rootSessionIdOf(ctx: RpcContext, sessionId: string): string {
  const seen = new Set<string>();
  let current = sessionId;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = ctx.sessions.getSession(current)?.parentSessionId;
    if (!parent) break;
    current = parent;
  }
  return current;
}

/** Identifies who issued `session.abort`, with the same rules as delegated decisions. */
function resolveAbortSource(
  ctx: RpcContext,
  sessionId: string,
  p: Record<string, unknown>,
  caller?: CallerContext,
): SessionInterruptedBy {
  const reason = normalizeInterruptNote(p.reason);
  const invokerSessionId = optionalString(p, "invokerSessionId");
  const driverEpoch = parseOptionalDriverEpoch(p.driverEpoch);
  const attribution = attributeDecision({
    targetSessionId: sessionId,
    ...(caller ? { caller } : {}),
    ...(invokerSessionId ? { invokerSessionId } : {}),
    ...(driverEpoch !== undefined ? { driverEpoch } : {}),
    ...(p.cliInteractive === true ? { cliInteractive: true } : {}),
    getSession: (id) => ctx.sessions.getSession(id),
    getRootSessionId: (id) => rootSessionIdOf(ctx, id),
  });
  if (!attribution.record) return { kind: "user", ...(reason ? { reason } : {}) };
  const { kind, id } = attribution.decider;
  // Only real names are stored; clients localize the generic ones by `kind`.
  const driver = ctx.autopilot?.getSessionDriverContext?.(sessionId)?.driver;
  const label =
    kind !== "external"
      ? undefined
      : driver?.id === "external" && driver.label
        ? driver.label
        : invokerSessionId
          ? ctx.sessions.getSession(invokerSessionId)?.title
          : undefined;
  return {
    kind,
    ...(id ? { id } : {}),
    ...(label ? { label } : {}),
    ...(reason ? { reason } : {}),
  };
}

function normalizeRetryPromptText(text: string): string {
  return stripSubagentAssignmentBoilerplate(text).trim();
}

function retryAttachmentsSignature(
  attachments?: readonly UserAttachment[],
): string {
  if (!attachments || attachments.length === 0) return "[]";
  return JSON.stringify(
    attachments.map((a) => ({
      type: a.type,
      path: a.path ?? null,
      name: a.name ?? null,
      mimeType: a.mimeType ?? null,
      size: typeof a.size === "number" && Number.isFinite(a.size) ? a.size : null,
      content: a.content ?? null,
    })),
  );
}

export function registerSessionRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "session.list",
    domain: "session",
    action: "list",
    kind: "query",
    description: "List or search sessions across projects (archived sessions omitted by default)",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: {
          type: "boolean",
          description: "Include archived sessions in the result",
          default: false,
        },
        search: {
          type: "string",
          description:
            "Search sessions by ID, title, recap, or transcript content (SQLite FTS)",
        },
        limit: {
          type: "integer",
          description: "Maximum number of results when searching",
          default: 50,
        },
        hasNote: {
          type: "boolean",
          description: "Filter sessions by whether they have a note attached",
        },
        rootsOnly: {
          type: "boolean",
          description: "Exclude subagent child sessions when true",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      const includeArchived = p.includeArchived === true;
      const hasNote =
        typeof p.hasNote === "boolean" ? p.hasNote : undefined;
      const rootsOnly =
        typeof p.rootsOnly === "boolean" ? p.rootsOnly : undefined;
      const explicitLimit =
        typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit > 0
          ? p.limit
          : undefined;
      const search = typeof p.search === "string" ? p.search.trim() : "";
      if (search.length > 0) {
        return ctx.sessions.searchSessions(search, {
          includeArchived,
          limit: explicitLimit,
          ...(hasNote !== undefined ? { hasNote } : {}),
        });
      }
      return ctx.sessions.listSessions({
        includeArchived,
        ...(hasNote !== undefined ? { hasNote } : {}),
        ...(rootsOnly !== undefined ? { rootsOnly } : {}),
        ...(explicitLimit !== undefined ? { limit: explicitLimit } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.recap",
    domain: "session",
    action: "recap",
    kind: "command",
    description: "Generate or fetch a concise leave recap for an idle session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        force: {
          type: "boolean",
          description: "Force regeneration regardless of idle threshold",
          default: false,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.sessions.generateRecap(sessionId, { force: p.force === true });
    },
  });

  ctx.commands.register({
    id: "session.taskUsage",
    domain: "session",
    action: "taskUsage",
    kind: "query",
    description:
      "Aggregate token and cost totals for a session together with all its subagent descendant sessions",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: {
          type: "string",
          description: "Root session ID (the lead/main session of the task)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.status.getTaskUsage(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.suggest",
    domain: "session",
    action: "suggest",
    kind: "command",
    description:
      "Fetch, generate, or clear the next-turn prompt suggestion for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        force: {
          type: "boolean",
          description: "Force regeneration even if a suggestion is cached",
          default: false,
        },
        clear: {
          type: "boolean",
          description: "Clear the current prompt suggestion for the session",
          default: false,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.sessions.suggestNextPrompt(sessionId, {
        force: p.force === true,
        clear: p.clear === true,
      });
    },
  });

  ctx.commands.register({
    id: "session.titlePrompt",
    domain: "session",
    action: "titlePrompt",
    kind: "query",
    description:
      "Resolve the session title system prompt file (.mira/TITLE_SYSTEM.md or compat)",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Project working directory" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      return ctx.sessions.resolveTitlePrompt(cwd);
    },
  });

  ctx.commands.register({
    id: "session.move",
    domain: "session",
    action: "move",
    kind: "command",
    description:
      "Move a session to another working directory (auto-continues if previous turn was waiting for a move)",
    positionalArgs: ["sessionId", "cwd"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "cwd"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        cwd: { type: "string", format: "local-path", description: "Destination working directory path" },
        autoContinue: {
          type: "boolean",
          description:
            "Automatically continue if the previous turn was waiting for a directory move (default true)",
          default: true,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: { type: "object" },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const cwd = requireString(p, "cwd");
      const autoContinue =
        typeof p.autoContinue === "boolean" ? p.autoContinue : true;
      if (autoContinue) {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      }
      return ctx.sessions.moveSession(sessionId, cwd, { autoContinue });
    },
  });

  ctx.commands.register<{ cwd: string }>({
    id: "git.status",
    domain: "git",
    action: "status",
    kind: "query",
    description: "Inspect git repository status for a working directory",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory path",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["isRepo"],
      properties: {
        isRepo: { type: "boolean" },
        branch: { type: "string" },
        detached: { type: "boolean" },
        head: { type: "string" },
        dirty: { type: "boolean" },
      },
    },
    handler: (input) => ctx.git.status(input.cwd),
  });

  ctx.commands.register<{ cwd: string }>({
    id: "git.branches",
    domain: "git",
    action: "branches",
    kind: "query",
    description: "List local git branches sorted by most recent commit",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory path",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["local"],
      properties: {
        current: { type: "string" },
        local: { type: "array", items: { type: "string" } },
      },
    },
    handler: (input) => ctx.git.branches(input.cwd),
  });

  ctx.commands.register({
    id: "session.get",
    domain: "session",
    action: "get",
    kind: "query",
    description: "Get summary of a single session by ID",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: (p) => {
      const sessionId = requireString(p, "sessionId");
      const found = ctx.sessions.getSession(sessionId);
      return found ? ctx.deeplinks.enrichSession(found) : null;
    },
  });

  ctx.commands.register({
    id: "session.create",
    domain: "session",
    action: "create",
    kind: "command",
    description: "Create a new agent session in a workspace directory",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Working directory for the session" },
        model: {
          type: "object",
          description: "Initial model reference ({ id, provider? })",
          properties: {
            id: { type: "string" },
            provider: { type: "string" },
          },
          required: ["id"],
        },
        systemPrompt: { type: "string", description: "Optional system prompt" },
        mcpServers: { type: "array", description: "Optional MCP server specs" },
        metadata: { type: "object", description: "Arbitrary session metadata" },
        permissionMode: {
          type: "string",
          enum: VALID_PERMISSION_MODES,
          description: "Session permission mode override (review | default | auto | turbo)",
        },
        thinkingLevel: {
          type: "string",
          enum: VALID_THINKING_LEVELS,
          description: "Session thinking effort override (none | off | minimal | low | medium | high | xhigh | max)",
        },
        worktree: {
          type: "boolean",
          description:
            "Enable isolated worktree mode (eagerly created when worktreeBranch is given, otherwise bound when created)",
        },
        worktreeBranch: {
          type: "string",
          description:
            "Branch name to eagerly create or reuse in the project worktree directory when worktree is true",
        },
        ...SESSION_LAUNCH_SCHEMA_PROPERTIES,
        leadGoverned: {
          type: "boolean",
          description:
            "Govern lead model selection, runtime fallback, and mid-session changes by session.leadCandidates",
        },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const mcpServers = parseMcpServers(p.mcpServers);
      if (p.metadata !== undefined && !isRecord(p.metadata)) {
        throw new RpcParamError('Parameter "metadata" must be an object');
      }
      if (isRecord(p.metadata) && p.metadata.role === "secretary") {
        throw new AppError(
          "SECRETARY_ROLE_RESERVED",
          -32602,
          'Session role "secretary" is reserved for Core and can only be opened via secretary.open',
        );
      }
      let permissionMode: PermissionMode | undefined;
      if (p.permissionMode !== undefined) {
        if (!isValidPermissionMode(p.permissionMode)) {
          throw new RpcParamError(
            'Invalid "permissionMode": expected "review" | "default" | "auto" | "turbo"',
          );
        }
        permissionMode = p.permissionMode;
      }
      let thinkingLevel: ThinkingLevel | undefined;
      if (p.thinkingLevel !== undefined) {
        if (!isValidThinkingLevel(p.thinkingLevel)) {
          throw new RpcParamError(
            `Invalid "thinkingLevel": expected ${VALID_THINKING_LEVELS.map((l) => `"${l}"`).join(" | ")}`,
          );
        }
        thinkingLevel = p.thinkingLevel;
      }
      if (p.worktree !== undefined && typeof p.worktree !== "boolean") {
        throw new RpcParamError('Parameter "worktree" must be a boolean');
      }
      if (p.worktreeBranch !== undefined && typeof p.worktreeBranch !== "string") {
        throw new RpcParamError('Parameter "worktreeBranch" must be a string');
      }
      const launch = parseSessionLaunchOptions(p);
      if (p.leadGoverned !== undefined && typeof p.leadGoverned !== "boolean") {
        throw new RpcParamError('Parameter "leadGoverned" must be a boolean');
      }
      if (p.operatorInitiated !== undefined && typeof p.operatorInitiated !== "boolean") {
        throw new RpcParamError('Parameter "operatorInitiated" must be a boolean');
      }
      const opts: CreateSessionOptions = {
        cwd,
        ...(isRecord(p.model) && typeof p.model.id === "string"
          ? {
              model: {
                id: p.model.id,
                ...(typeof p.model.provider === "string"
                  ? { provider: p.model.provider }
                  : {}),
              },
            }
          : {}),
        ...(typeof p.systemPrompt === "string"
          ? { systemPrompt: p.systemPrompt }
          : {}),
        ...(mcpServers ? { mcpServers } : {}),
        ...(isRecord(p.metadata) ? { metadata: p.metadata } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(typeof p.worktree === "boolean" ? { worktree: p.worktree } : {}),
        ...(typeof p.worktreeBranch === "string" && p.worktreeBranch.trim()
          ? { worktreeBranch: p.worktreeBranch.trim() }
          : {}),
        ...launch,
        ...(typeof p.leadGoverned === "boolean"
          ? { leadGoverned: p.leadGoverned }
          : {}),
        // Note: `operatorInitiated` is intentionally omitted from `inputSchema.properties`
        // so CLI flags cannot pass it; only desktop UI RPC payloads supply it.
        ...(p.operatorInitiated === true ? { operatorInitiated: true } : {}),
      };
      const created = await ctx.sessions.createSession(opts);
      return ctx.deeplinks.enrichSession(created);
    },
  });

  ctx.commands.register({
    id: "session.prompt",
    domain: "session",
    action: "prompt",
    kind: "command",
    description: "Send a user prompt turn to an existing session",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        text: {
          type: "string",
          description: "Prompt text (may be omitted when attaching an image)",
        },
        image: {
          type: "string",
          description: "Optional local image path to attach to this turn",
        },
        attachments: { type: "array", description: "Optional attachments" },
        wait: {
          type: "boolean",
          description: "Wait for the turn to complete before returning",
          default: false,
        },
        mode: {
          type: "string",
          enum: ["queue", "steer"],
          description:
            "Delivery mode when the session is already running: 'queue' appends to the FIFO queue; 'steer' aborts the active turn and sends immediately",
        },
        teamMode: {
          type: "boolean",
          description:
            "Optional explicit team mode toggle to apply before running this prompt turn",
        },
        retryTurnIndex: {
          type: "integer",
          description:
            "Optional 0-based user turn index being retried; Core verifies content matches the original turn and restores its origin",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      if (p.text !== undefined && typeof p.text !== "string") {
        throw new RpcParamError('Missing or invalid string parameter "text"');
      }
      let retryTurnIndex: number | undefined;
      if (p.retryTurnIndex !== undefined) {
        const rawIdx = p.retryTurnIndex;
        const parsedIdx =
          typeof rawIdx === "number"
            ? rawIdx
            : typeof rawIdx === "string" && rawIdx.trim().length > 0
              ? Number(rawIdx)
              : Number.NaN;
        if (!Number.isInteger(parsedIdx) || parsedIdx < 0) {
          throw new RpcParamError(
            'Invalid non-negative integer parameter "retryTurnIndex"',
          );
        }
        retryTurnIndex = parsedIdx;
      }

      let rawText = typeof p.text === "string" ? p.text : "";
      const parsedAttachments = parseAttachments(p.attachments);
      let mergedAttachments: UserAttachment[] = parsedAttachments
        ? [...parsedAttachments]
        : [];

      if (p.image !== undefined) {
        if (typeof p.image !== "string" || p.image.trim().length === 0) {
          throw new RpcParamError(
            'Parameter "image" must be a non-empty file path string',
          );
        }
        const sessionCwd = ctx.sessions.getSession(sessionId)?.cwd;
        const [resolved] = ctx.attachments.resolvePaths(
          [p.image],
          sessionCwd,
        );
        if (!resolved?.exists || resolved.kind !== "image") {
          throw new RpcParamError(
            `Image file not found or unsupported format: "${p.image}"`,
          );
        }
        mergedAttachments.push({
          type: "image",
          path: resolved.path,
          name: resolved.name,
          ...(resolved.mimeType ? { mimeType: resolved.mimeType } : {}),
          ...(resolved.size !== undefined ? { size: resolved.size } : {}),
        });
      }

      // Restore turn origin from Core state only (never trust client-supplied source/inboxMeta).
      let retryOrigin: PromptTurnOrigin | undefined;
      if (retryTurnIndex !== undefined) {
        const originTurn = await ctx.sessions.resolveRetryTurn(
          sessionId,
          retryTurnIndex,
        );
        if (!originTurn) {
          throw new RpcParamError(
            `Original turn ${retryTurnIndex} not found for retry on session "${sessionId}"`,
          );
        }
        const hasProvidedContent =
          p.text !== undefined ||
          p.attachments !== undefined ||
          p.image !== undefined;
        if (hasProvidedContent) {
          if (
            normalizeRetryPromptText(rawText) !==
            normalizeRetryPromptText(originTurn.promptText)
          ) {
            throw new RpcParamError(
              'Parameter "text" does not match the original turn referenced by "retryTurnIndex"',
            );
          }
          if (
            retryAttachmentsSignature(mergedAttachments) !==
            retryAttachmentsSignature(originTurn.attachments)
          ) {
            throw new RpcParamError(
              'Parameter "attachments" does not match the original turn referenced by "retryTurnIndex"',
            );
          }
        }
        rawText = originTurn.promptText;
        mergedAttachments = originTurn.attachments
          ? [...originTurn.attachments]
          : [];
        retryOrigin = originTurn.origin;
      }

      if (rawText.length === 0 && mergedAttachments.length === 0) {
        throw new RpcParamError('Missing or invalid string parameter "text"');
      }

      const sessionSummary = ctx.sessions.getSession(sessionId);
      const sessionCwd = sessionSummary?.cwd;
      const isNonUserOrigin = Boolean(
        retryOrigin &&
          ((retryOrigin.source && retryOrigin.source !== "user") ||
            retryOrigin.programmatic),
      );

      // Record user prompt into Core SQLite input history (E7)
      if (!isNonUserOrigin && rawText.trim().length > 0) {
        void ctx.promptHistory.recordPrompt(rawText, sessionCwd).catch(() => {});
      }

      const wait = p.wait === true;
      const mode =
        p.mode === "queue" || p.mode === "steer" ? p.mode : undefined;

      // E8: Core-side slash command expansion & native action dispatch (CLI & UI parity)
      let effectiveText = rawText;
      let expandedCommand: string | undefined;
      let expandedDisplay: UserPromptDisplay | undefined;
      if (
        !isNonUserOrigin &&
        rawText.trim().startsWith("/") &&
        mergedAttachments.length === 0
      ) {
        const expansion = ctx.slashCommands.expandSlashPrompt(rawText, sessionCwd);
        if (expansion.matched) {
          void ctx.slashCommands.recordUsage(expansion.commandName).catch(() => {});
          if (expansion.kind === "action") {
            if (expansion.action === "compact") {
              const res = await ctx.sessions.compactSession(
                sessionId,
                expansion.args || undefined,
              );
              return { ...res, command: expansion.commandName };
            }
            if (expansion.action === "shake") {
              const res = await ctx.sessions.shakeSession(sessionId, {
                target: expansion.args === "images" ? "images" : "all",
              });
              return { ...res, command: expansion.commandName };
            }
            if (expansion.action === "move") {
              if (!expansion.args) {
                throw new RpcParamError(
                  'Usage: /move <directory> (missing target directory path)',
                );
              }
              const res = await ctx.sessions.moveSession(sessionId, expansion.args);
              return { ...res, command: expansion.commandName };
            }
            if (expansion.action === "start") {
              const startPrompt = ctx.slashCommands.getStartPrompt(sessionCwd);
              if (!startPrompt) {
                throw new RpcParamError(
                  'No "commands.startPrompt" is configured for this project',
                );
              }
              const startSkill =
                await ctx.slashCommands.getStartSkillPrompt(sessionCwd);
              const startText = expansion.args
                ? `${startPrompt}\n\n${expansion.args}`
                : startPrompt;
              effectiveText = startSkill.prompt
                ? `${startSkill.prompt}\n\n${startText}`
                : startText;
              expandedDisplay = {
                kind: "start-work",
                ...(startSkill.skill ? { skills: [startSkill.skill] } : {}),
                instructions: startPrompt,
                ...(expansion.args.trim()
                  ? { extraPrompt: expansion.args.trim() }
                  : {}),
                promptText: effectiveText,
              };
              expandedCommand = expansion.commandName;
            }
            if (expansion.action === "btw") {
              if (!expansion.args) {
                throw new RpcParamError("Usage: /btw <question>");
              }
              const cmd = ctx.commands.get("session.btw");
              const res = cmd
                ? await cmd.handler({ sessionId, question: expansion.args })
                : undefined;
              return { ...(typeof res === "object" && res !== null ? res : { result: res }), command: expansion.commandName };
            }
            if (expansion.action === "unattended") {
              const tokens = expansion.args.split(/\s+/).filter(Boolean);
              const sub = tokens[0]?.toLowerCase();
              const solo = tokens.includes("--solo") || tokens[1]?.toLowerCase() === "solo";
              const note =
                tokens
                  .filter((t, i) => i > 0 && t !== "--solo" && !(i === 1 && t.toLowerCase() === "solo"))
                  .join(" ")
                  .trim() || undefined;
              const cmdId =
                sub === "on"
                  ? "unattended.on"
                  : sub === "off"
                    ? "unattended.off"
                    : sub === "report"
                      ? "unattended.report"
                      : sub === "resume"
                        ? "unattended.resume"
                        : "unattended.status";
              const cmd = ctx.commands.get(cmdId);
              const res = cmd
                ? await cmd.handler({
                    sessionId,
                    ...(solo ? { solo: true } : {}),
                    ...(sub === "on" && note ? { note } : {}),
                    ...(sub === "off" ? { resumeSession: true } : {}),
                    ...(sessionCwd ? { repoRoot: sessionCwd, cwd: sessionCwd } : {}),
                  })
                : undefined;
              return { ...(typeof res === "object" && res !== null ? res : { result: res }), command: expansion.commandName };
            }
            if (expansion.action === "copy") {
              const target = expansion.args.toLowerCase() === "cmd" ? "cmd" : "code";
              const turns = extractSessionTurns(await ctx.sessions.getHistory(sessionId));
              const lastAssistant = [...turns].reverse().find((t) => t.assistant?.trim());
              return { ok: true, command: expansion.commandName, target, text: lastAssistant?.assistant ?? "" };
            }
            if (expansion.action === "plugin") {
              if (expansion.coreCommandId) {
                const cmd = ctx.commands.get(expansion.coreCommandId);
                const res = cmd
                  ? await cmd.handler({
                      sessionId,
                      ...(sessionCwd ? { cwd: sessionCwd } : {}),
                      ...(expansion.args ? { args: expansion.args } : {}),
                    })
                  : undefined;
                return {
                  ...(typeof res === "object" && res !== null ? res : { result: res }),
                  command: expansion.commandName,
                };
              }
              return {
                ok: true,
                command: expansion.commandName,
              };
            }
          } else {
            effectiveText = expansion.expandedText;
            expandedCommand = expansion.commandName;
          }
        }
      }

      // Slash commands expand only for the runtime. Persist the user-visible raw
      // input (e.g. `/review auth`) so history & UI render the sent command itself.
      const runtimeText = effectiveText !== rawText ? effectiveText : undefined;
      const basePromptOptions: PromptTurnOptions | undefined =
        retryOrigin || runtimeText !== undefined || expandedDisplay !== undefined
          ? {
              ...(retryOrigin ?? {}),
              ...(runtimeText !== undefined ? { runtimeText } : {}),
              ...(expandedDisplay !== undefined
                ? { display: expandedDisplay }
                : {}),
            }
          : undefined;
      const input: UserInput = {
        text: rawText,
        ...(mergedAttachments.length > 0
          ? { attachments: mergedAttachments }
          : {}),
      };
      if (!retryOrigin?.source || retryOrigin.source === "user") {
        ctx.kernel.services
          .tryGet<AskManager>("asks")
          ?.supersedeForUserMessage(sessionId);
      }
      const shortcut = ctx.sessions.getSessionExperienceConfig(sessionCwd).continueShortcut;
      if (
        !isNonUserOrigin &&
        !mode &&
        shortcut.length > 0 &&
        effectiveText.trim() === shortcut &&
        mergedAttachments.length === 0
      ) {
        const res = await ctx.sessions.continueSession(sessionId, {
          wait,
          force: true,
        });
        if (wait) {
          return { ok: true, continued: true };
        }
        void res.turn.catch(() => {});
        return { accepted: true, continued: true };
      }
      if (mode === "steer") {
        const { turn } = await ctx.sessions.steerSession(sessionId, {
          input,
          ...(basePromptOptions ? { promptOptions: basePromptOptions } : {}),
        });
        if (ctx.sessions.getSession(sessionId)?.parentSessionId) {
          ctx.agents.trackExternalTurn(sessionId, turn, {
            reason: "User steer",
            allowFailed: true,
          });
        }
        if (wait) {
          await turn;
          return {
            ok: true,
            steered: true,
            ...(expandedCommand ? { expandedCommand } : {}),
          };
        }
        void turn.catch(() => {});
        return {
          accepted: true,
          steered: true,
          ...(expandedCommand ? { expandedCommand } : {}),
        };
      }
      // Upgrade drain: new prompts are queued (persisted) for the new Core.
      if (mode === "queue" || (mode !== "steer" && ctx.sessions.isDraining())) {
        await ctx.sessions.ensureSessionModel(sessionId);
        const res = ctx.sessions.enqueuePrompt(sessionId, input, basePromptOptions);
        if (res.queued) {
          return {
            accepted: true,
            queued: true,
            queueId: res.item.id,
            position: res.position,
            ...(expandedCommand ? { expandedCommand } : {}),
          };
        }
        if (ctx.sessions.getSession(sessionId)?.parentSessionId) {
          ctx.agents.trackExternalTurn(sessionId, res.turn, {
            reason: "User follow-up",
            allowFailed: true,
          });
        }
        if (wait) {
          await res.turn;
          return {
            ok: true,
            queued: false,
            ...(expandedCommand ? { expandedCommand } : {}),
          };
        }
        void res.turn.catch(() => {});
        return {
          accepted: true,
          queued: false,
          ...(expandedCommand ? { expandedCommand } : {}),
        };
      }
      if (p.teamMode !== undefined && typeof p.teamMode !== "boolean") {
        throw new RpcParamError('Parameter "teamMode" must be a boolean');
      }
      const promptOpts: PromptTurnOptions | undefined =
        typeof p.teamMode === "boolean" || basePromptOptions
          ? {
              ...(basePromptOptions ?? {}),
              ...(typeof p.teamMode === "boolean" ? { teamMode: p.teamMode } : {}),
            }
          : undefined;
      await ctx.sessions.ensureSessionModel(sessionId);
      const turn = ctx.sessions.beginPrompt(sessionId, input, promptOpts);
      if (ctx.sessions.getSession(sessionId)?.parentSessionId) {
        ctx.agents.trackExternalTurn(sessionId, turn, {
          reason: "User follow-up",
          allowFailed: true,
        });
      }
      if (wait) {
        await turn;
        return {
          ok: true,
          ...(expandedCommand ? { expandedCommand } : {}),
        };
      }
      void turn.catch(() => {
        // Error is already reflected in session.updated status & lastError.
      });
      return {
        accepted: true,
        ...(expandedCommand ? { expandedCommand } : {}),
      };
    },
  });

  ctx.commands.register({
    id: "session.queue",
    domain: "session",
    action: "queue",
    kind: "query",
    description: "List queued follow-up prompts for a session",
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
      return {
        sessionId,
        queue: ctx.sessions.getQueue(sessionId),
      };
    },
  });

  ctx.commands.register({
    id: "session.addToTurn",
    domain: "session",
    action: "addToTurn",
    kind: "command",
    description:
      "Add a message to a running turn without aborting it or its current action",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        text: {
          type: "string",
          description: "Message text to add to the running turn",
        },
        image: {
          type: "string",
          description: "Optional local image path to attach",
        },
        attachments: { type: "array", description: "Optional attachments" },
        requestId: {
          type: "string",
          description: "Optional idempotency key to prevent duplicate delivery",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      if (p.text !== undefined && typeof p.text !== "string") {
        throw new RpcParamError('Missing or invalid string parameter "text"');
      }
      const rawText = typeof p.text === "string" ? p.text : "";
      const parsedAttachments = parseAttachments(p.attachments);
      const mergedAttachments: UserAttachment[] = parsedAttachments
        ? [...parsedAttachments]
        : [];
      if (p.image !== undefined) {
        if (typeof p.image !== "string" || p.image.trim().length === 0) {
          throw new RpcParamError(
            'Parameter "image" must be a non-empty file path string',
          );
        }
        const sessionCwd = ctx.sessions.getSession(sessionId)?.cwd;
        const [resolved] = ctx.attachments.resolvePaths([p.image], sessionCwd);
        if (!resolved?.exists || resolved.kind !== "image") {
          throw new RpcParamError(
            `Image file not found or unsupported format: "${p.image}"`,
          );
        }
        mergedAttachments.push({
          type: "image",
          path: resolved.path,
          name: resolved.name,
          ...(resolved.mimeType ? { mimeType: resolved.mimeType } : {}),
          ...(resolved.size !== undefined ? { size: resolved.size } : {}),
        });
      }
      if (rawText.length === 0 && mergedAttachments.length === 0) {
        throw new RpcParamError(
          'Provide "text" or attachments to add to the running turn',
        );
      }
      const requestId = optionalString(p, "requestId");
      const input: UserInput = {
        text: rawText,
        ...(mergedAttachments.length > 0
          ? { attachments: mergedAttachments }
          : {}),
      };
      const { turn, ...result } = await ctx.sessions.addToTurn(sessionId, {
        input,
        ...(requestId ? { requestId } : {}),
      });
      if (turn) {
        if (ctx.sessions.getSession(sessionId)?.parentSessionId) {
          ctx.agents.trackExternalTurn(sessionId, turn, {
            reason: "User follow-up",
            allowFailed: true,
          });
        }
        void turn.catch(() => {});
      }
      return result;
    },
  });

  ctx.commands.register({
    id: "session.steer",
    domain: "session",
    action: "steer",
    kind: "command",
    description:
      "Force-push a prompt immediately by interrupting the active turn (accepts new text or an existing queueId)",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        text: { type: "string", description: "Prompt text to steer with" },
        queueId: {
          type: "string",
          description: "Optional queued prompt ID to promote and run now",
        },
        attachments: { type: "array", description: "Optional attachments" },
        wait: {
          type: "boolean",
          description: "Wait for the steered turn to complete",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const queueId =
        typeof p.queueId === "string" && p.queueId.trim().length > 0
          ? p.queueId.trim()
          : undefined;
      let input: UserInput | undefined;
      if (!queueId) {
        const rawText = typeof p.text === "string" ? p.text : "";
        const parsedAttachments = parseAttachments(p.attachments);
        if (rawText.length === 0 && (!parsedAttachments || parsedAttachments.length === 0)) {
          throw new RpcParamError(
            'Provide either "text" (or "attachments") or "queueId" to steer',
          );
        }
        input = {
          text: rawText,
          ...(parsedAttachments && parsedAttachments.length > 0
            ? { attachments: parsedAttachments }
            : {}),
        };
      }
      ctx.kernel.services.tryGet<AskManager>("asks")?.supersedeForUserMessage(sessionId);
      const { turn } = await ctx.sessions.steerSession(sessionId, {
        ...(input ? { input } : {}),
        ...(queueId ? { queueId } : {}),
      });
      if (p.wait === true) {
        await turn;
        return { ok: true, steered: true };
      }
      void turn.catch(() => {});
      return { accepted: true, steered: true };
    },
  });

  ctx.commands.register({
    id: "session.dequeue",
    domain: "session",
    action: "dequeue",
    kind: "command",
    description:
      "Remove a queued follow-up prompt (defaults to popping the last queued item)",
    positionalArgs: ["sessionId", "queueId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        queueId: {
          type: "string",
          description: "Optional queued prompt ID (defaults to last item)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const queueId =
        typeof p.queueId === "string" && p.queueId.trim().length > 0
          ? p.queueId.trim()
          : undefined;
      return ctx.sessions.dequeuePrompt(sessionId, queueId);
    },
  });

  ctx.commands.register({
    id: "session.status",
    domain: "session",
    action: "status",
    kind: "query",
    description:
      "Inspect current activity state, timestamps, and outcome of a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.sessions.getSessionStatus(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.outcome",
    domain: "session",
    action: "outcome",
    kind: "query",
    description: "Get the structured conclusion outcome for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: (p) => {
      const sessionId = requireString(p, "sessionId");
      return {
        sessionId,
        outcome: ctx.sessions.getSessionOutcome(sessionId),
      };
    },
  });

  ctx.commands.register({
    id: "session.continue",
    domain: "session",
    action: "continue",
    kind: "command",
    description:
      "Continue an interrupted, stalled, or idle session from where it left off",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        prompt: {
          type: "string",
          description: "Optional custom continuation prompt",
        },
        wait: {
          type: "boolean",
          description: "Wait for the continuation turn to complete",
          default: false,
        },
        force: {
          type: "boolean",
          description:
            "Force a continuation turn even when the session is idle without a pending outcome",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const wait = p.wait === true;
      const force = p.force === true;
      const prompt =
        typeof p.prompt === "string" && p.prompt.trim().length > 0
          ? p.prompt.trim()
          : undefined;
      const res = await ctx.sessions.continueSession(sessionId, {
        ...(prompt ? { prompt } : {}),
        ...(force ? { force: true } : {}),
        wait,
      });
      if (res.skipped) {
        return {
          ok: true,
          sessionId,
          skipped: true,
          reason: res.reason ?? "nothing_to_continue",
        };
      }
      if (wait) {
        return {
          ok: true,
          sessionId,
          ...(res.timedOut ? { timedOut: true } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      }
      void res.turn.catch(() => {});
      return { accepted: true, sessionId };
    },
  });

  ctx.commands.register({
    id: "session.shake",
    domain: "session",
    action: "shake",
    kind: "command",
    description:
      "Trim bulky older tool results or images out of model context without calling a model",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        target: {
          type: "string",
          enum: ["all", "images"],
          description: 'What to shake: "all" (default) or "images" only',
        },
        images: {
          type: "boolean",
          description: 'Shorthand for target="images" (CLI --images flag)',
          default: false,
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      if (
        p.target !== undefined &&
        p.target !== "all" &&
        p.target !== "images"
      ) {
        throw new RpcParamError(
          'Invalid "target": expected "all" | "images"',
        );
      }
      const target =
        p.images === true || p.target === "images" ? "images" : "all";
      return ctx.sessions.shakeSession(sessionId, { target });
    },
  });

  ctx.commands.register({
    id: "session.compact",
    domain: "session",
    action: "compact",
    kind: "command",
    description:
      "Compact conversation history in-place to free up the model context window",
    positionalArgs: ["sessionId", "instructions"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        instructions: {
          type: "string",
          description: "Optional focus instructions for compaction",
        },
        autoOrder: {
          type: "boolean",
          description: "Try configured compaction.methodOrder in sequence",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const instructions =
        typeof p.instructions === "string" && p.instructions.trim().length > 0
          ? p.instructions.trim()
          : undefined;
      if (p.autoOrder === true) {
        return ctx.sessions.compactSessionByOrder(sessionId, instructions);
      }
      return ctx.sessions.compactSession(sessionId, instructions);
    },
  });

  ctx.commands.register({
    id: "attachment.save",
    domain: "attachment",
    action: "save",
    kind: "command",
    description:
      "Persist a base64-encoded clipboard or uploaded image into Mira's local attachment store",
    positionalArgs: ["dataBase64"],
    inputSchema: {
      type: "object",
      required: ["dataBase64"],
      properties: {
        dataBase64: {
          type: "string",
          description: "Base64 image payload or data:image/...;base64,... URL",
        },
        mimeType: {
          type: "string",
          description: "Optional MIME type hint (e.g. image/png)",
        },
        name: {
          type: "string",
          description: "Optional original filename",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["path", "name", "mimeType", "size"],
      properties: {
        path: { type: "string" },
        name: { type: "string" },
        mimeType: { type: "string" },
        size: { type: "number" },
      },
    },
    handler: (p) => {
      const dataBase64 = requireString(p, "dataBase64");
      return ctx.attachments.saveImage({
        dataBase64,
        ...(typeof p.mimeType === "string" && p.mimeType.trim().length > 0
          ? { mimeType: p.mimeType.trim() }
          : {}),
        ...(typeof p.name === "string" && p.name.trim().length > 0
          ? { name: p.name.trim() }
          : {}),
      });
    },
  });

  ctx.commands.register({
    id: "attachment.resolve",
    domain: "attachment",
    action: "resolve",
    kind: "query",
    description:
      "Resolve one or more candidate file paths and classify existing images, files, or directories",
    positionalArgs: ["path"],
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Single file path to inspect",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Batch of candidate file paths to inspect",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional working directory for resolving relative paths",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        items: { type: "array" },
      },
    },
    handler: (p) => {
      const rawList: string[] = [];
      if (typeof p.path === "string" && p.path.trim().length > 0) {
        rawList.push(p.path);
      }
      if (p.paths !== undefined) {
        if (!Array.isArray(p.paths) || !p.paths.every((x) => typeof x === "string")) {
          throw new RpcParamError(
            'Parameter "paths" must be an array of strings',
          );
        }
        rawList.push(...(p.paths as string[]));
      }
      if (rawList.length === 0) {
        throw new RpcParamError(
          'Provide either "path" (string) or "paths" (non-empty string array)',
        );
      }
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim().length > 0
          ? p.cwd.trim()
          : undefined;
      return {
        items: ctx.attachments.resolvePaths(rawList, cwd),
      };
    },
  });

  ctx.commands.register({
    id: "attachment.read",
    domain: "attachment",
    action: "read",
    kind: "query",
    description:
      "Read a verified local image file as a data URL for UI preview rendering",
    positionalArgs: ["path"],
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description: "Absolute, ~/, file://, or workspace-relative image path",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional working directory for relative image paths",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["exists", "path"],
      properties: {
        exists: { type: "boolean" },
        path: { type: "string" },
        name: { type: "string" },
        mimeType: { type: "string" },
        size: { type: "number" },
        dataUrl: { type: "string" },
      },
    },
    handler: (p) => {
      const filePath = requireString(p, "path");
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim().length > 0
          ? p.cwd.trim()
          : undefined;
      return ctx.attachments.readImage(filePath, cwd);
    },
  });

  ctx.commands.register({
    id: "session.abort",
    domain: "session",
    action: "abort",
    kind: "command",
    description:
      "Abort the currently running turn in a session (pass --cascade to also stop all queued and running subagents, --jobs to also kill running non-service background jobs in the session tree)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        cascade: {
          type: "boolean",
          description:
            "Emergency stop: also stop all queued and running subagents spawned by this session (default: false)",
          default: false,
        },
        jobs: {
          type: "boolean",
          description:
            "Also kill running non-service background jobs in the session tree (default: false)",
          default: false,
        },
        takeQueue: {
          type: "boolean",
          description:
            "Remove the user's unsent prompts from the queue and return them as takenQueue (default: false)",
          default: false,
        },
        reason: {
          type: "string",
          description: "Why the session is being stopped; shown to the user",
        },
        invokerSessionId: {
          type: "string",
          description: "Internal caller session ID injected automatically by CLI inside agent shells",
        },
        cliInteractive: {
          type: "boolean",
          description: "Internal interactive TTY signal injected by CLI for attribution only (never relaxes permission checks)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const cascade =
        p.cascade === true ||
        p.cascade === "true" ||
        p.cascade === "1" ||
        p.all === true;
      const jobs =
        p.jobs === true ||
        p.jobs === "true" ||
        p.jobs === "1";
      const takeQueue =
        p.takeQueue === true ||
        p.takeQueue === "true" ||
        p.takeQueue === "1";
      const res = await ctx.sessions.abort(sessionId, {
        cascade,
        jobs,
        ...(takeQueue ? { takeQueue } : {}),
        interruptedBy: resolveAbortSource(ctx, sessionId, p, caller),
      });
      return {
        ok: true,
        ...(res && res.stoppedAgentsCount > 0
          ? { stoppedAgentsCount: res.stoppedAgentsCount }
          : {}),
        ...(jobs
          ? { stoppedJobsCount: res?.stoppedJobsCount ?? 0 }
          : {}),
        ...(takeQueue ? { takenQueue: res?.takenQueue ?? [] } : {}),
      };
    },
  });

  ctx.commands.register({
    id: "session.rollback",
    domain: "session",
    action: "rollback",
    kind: "command",
    description:
      "Roll back a session to before the specified 0-based turn index, optionally restoring workspace files. Stops its subagents and background jobs and empties its queue unless --keepWork is set",
    positionalArgs: ["sessionId", "turnIndex"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "turnIndex"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        turnIndex: {
          type: "integer",
          description:
            "0-based user turn index to roll back to (removes this turn and subsequent turns)",
        },
        restoreFiles: {
          type: "boolean",
          description:
            "Also restore workspace files to the pre-turn Git checkpoint snapshot",
          default: false,
        },
        keepWork: {
          type: "boolean",
          description:
            "Leave subagents, background jobs and queued prompts alone; only the running turn stops",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "ok",
        "sessionId",
        "turnIndex",
        "promptText",
        "filesRestored",
        "droppedTurns",
      ],
      properties: {
        ok: { type: "boolean" },
        sessionId: { type: "string" },
        turnIndex: { type: "integer" },
        promptText: { type: "string" },
        filesRestored: { type: "boolean" },
        droppedTurns: { type: "integer" },
        undoToken: {
          type: "string",
          description: "Pass to session.rollbackUndo to undo this rollback (until the next turn starts)",
        },
        takenQueue: {
          type: "array",
          description: "Unsent user prompts removed from the queue, oldest first",
        },
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const rawTurn = p.turnIndex;
      const parsedTurn =
        typeof rawTurn === "number"
          ? rawTurn
          : typeof rawTurn === "string" && rawTurn.trim().length > 0
            ? Number(rawTurn)
            : Number.NaN;
      if (!Number.isInteger(parsedTurn) || parsedTurn < 0) {
        throw new RpcParamError(
          'Missing or invalid non-negative integer parameter "turnIndex"',
        );
      }
      if (
        p.restoreFiles !== undefined &&
        typeof p.restoreFiles !== "boolean"
      ) {
        throw new RpcParamError('Parameter "restoreFiles" must be a boolean');
      }
      if (p.keepWork !== undefined && typeof p.keepWork !== "boolean") {
        throw new RpcParamError('Parameter "keepWork" must be a boolean');
      }
      return ctx.sessions.rollbackSession(sessionId, {
        turnIndex: parsedTurn,
        restoreFiles: p.restoreFiles === true,
        keepWork: p.keepWork === true,
      });
    },
  });

  ctx.commands.register({
    id: "session.rollbackUndo",
    domain: "session",
    action: "rollbackUndo",
    kind: "command",
    description:
      "Undo the latest rollback or edit of a session, restoring the removed turns (and files, if the rollback restored them); valid until the next turn starts",
    positionalArgs: ["sessionId", "undoToken"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "undoToken"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        undoToken: {
          type: "string",
          description: "undoToken returned by session.rollback or session.edit",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "sessionId", "filesRestored"],
      properties: {
        ok: { type: "boolean" },
        sessionId: { type: "string" },
        filesRestored: { type: "boolean" },
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.sessions.undoRollback(
        sessionId,
        requireString(p, "undoToken"),
      );
    },
  });

  ctx.commands.register({
    id: "session.edit",
    domain: "session",
    action: "edit",
    kind: "command",
    description:
      "Edit a past user turn and resend it: rolls back to before the 0-based turn and starts it again with the new text (undoable with session.rollbackUndo)",
    positionalArgs: ["sessionId", "turnIndex", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "turnIndex", "text"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        turnIndex: {
          type: "integer",
          description: "0-based user turn index to edit (this turn and later turns are replaced)",
        },
        text: { type: "string", description: "New prompt text for the turn" },
        attachments: { type: "array", description: "Optional attachments" },
        restoreFiles: {
          type: "boolean",
          description: "Also restore workspace files to the pre-turn Git checkpoint snapshot",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "sessionId", "turnIndex", "filesRestored"],
      properties: {
        ok: { type: "boolean" },
        sessionId: { type: "string" },
        turnIndex: { type: "integer" },
        filesRestored: { type: "boolean" },
        undoToken: { type: "string" },
        takenQueue: {
          type: "array",
          description: "Unsent user prompts removed from the queue, oldest first",
        },
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const rawTurn = p.turnIndex;
      const turnIndex =
        typeof rawTurn === "number"
          ? rawTurn
          : typeof rawTurn === "string" && rawTurn.trim().length > 0
            ? Number(rawTurn)
            : Number.NaN;
      if (!Number.isInteger(turnIndex) || turnIndex < 0) {
        throw new RpcParamError(
          'Missing or invalid non-negative integer parameter "turnIndex"',
        );
      }
      if (typeof p.text !== "string") {
        throw new RpcParamError('Missing or invalid string parameter "text"');
      }
      const attachments = parseAttachments(p.attachments);
      if (p.text.trim().length === 0 && !attachments?.length) {
        throw new RpcParamError('Missing or invalid string parameter "text"');
      }
      if (p.restoreFiles !== undefined && typeof p.restoreFiles !== "boolean") {
        throw new RpcParamError('Parameter "restoreFiles" must be a boolean');
      }
      return ctx.sessions.editSession(sessionId, {
        turnIndex,
        text: p.text,
        ...(attachments?.length ? { attachments } : {}),
        restoreFiles: p.restoreFiles === true,
      });
    },
  });

  ctx.commands.register({
    id: "session.setModel",
    domain: "session",
    action: "setModel",
    aliases: ["model"],
    kind: "command",
    description: "Switch the model (and optional thinking effort) used by an existing session",
    positionalArgs: ["sessionId", "model"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "model"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        model: {
          description: "Model reference (provider/model or { id, provider? })",
          properties: {
            id: { type: "string" },
            provider: { type: "string" },
          },
        },
        thinkingLevel: {
          type: "string",
          enum: VALID_THINKING_LEVELS,
          description: "Optional thinking effort override (none | off | minimal | low | medium | high | xhigh | max)",
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      let model: ModelRef | null;
      if (
        p.model === null ||
        (typeof p.model === "string" &&
          (p.model.trim() === "" || p.model.trim().toLowerCase() === "auto"))
      ) {
        model = null;
      } else if (typeof p.model === "string" && p.model.trim().length > 0) {
        model = parseModelRefString(p.model);
      } else if (isRecord(p.model) && typeof p.model.id === "string") {
        model = {
          id: p.model.id,
          ...(typeof p.model.provider === "string"
            ? { provider: p.model.provider }
            : {}),
        };
      } else {
        throw new RpcParamError('Missing or invalid "model" parameter');
      }
      let thinkingLevel: ThinkingLevel | undefined;
      if (p.thinkingLevel !== undefined) {
        const normalized =
          typeof p.thinkingLevel === "string"
            ? p.thinkingLevel.trim().toLowerCase()
            : p.thinkingLevel;
        if (!isValidThinkingLevel(normalized)) {
          throw new RpcParamError(
            `Invalid "thinkingLevel": expected ${VALID_THINKING_LEVELS.map((l) => `"${l}"`).join(" | ")}`,
          );
        }
        thinkingLevel = normalized;
      }
      if (p.operatorInitiated !== undefined && typeof p.operatorInitiated !== "boolean") {
        throw new RpcParamError('Parameter "operatorInitiated" must be a boolean');
      }
      // Note: `operatorInitiated` is intentionally omitted from `inputSchema.properties`
      // so CLI flags cannot pass it; only desktop UI RPC payloads supply it.
      await ctx.sessions.setModel(
        sessionId,
        model,
        thinkingLevel,
        p.operatorInitiated === true ? { operatorInitiated: true } : undefined,
      );
      return {
        ok: true,
        model,
        ...(thinkingLevel ? { thinkingLevel } : {}),
      };
    },
  });

  // ------------------------------------------------------------------
  // Model & Provider management commands
  // ------------------------------------------------------------------

  ctx.commands.register({
    id: "session.approvals",
    domain: "session",
    action: "approvals",
    kind: "query",
    description:
      "List pending approval requests for a session (or across all sessions if omitted)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Optional target session ID; omit to list across all sessions",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const sessionId =
        typeof p.sessionId === "string" && p.sessionId.trim().length > 0
          ? p.sessionId.trim()
          : undefined;
      return ctx.sessions.listPendingApprovals(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.respond",
    domain: "session",
    action: "respond",
    kind: "command",
    description: "Respond to an approval request in a session",
    positionalArgs: ["sessionId", "requestId"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "requestId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        requestId: { type: "string", description: "Approval request ID" },
        kind: {
          type: "string",
          enum: ["allow", "deny"],
          description: 'Shorthand decision kind ("allow" | "deny") when --decision is omitted',
        },
        scope: {
          type: "string",
          enum: ["once", "session", "always"],
          description: "Optional scope when using --kind shorthand",
        },
        reason: {
          type: "string",
          description: "Optional reason when using --kind shorthand",
        },
        decision: {
          type: "object",
          description: 'Approval decision ({ kind: "allow"|"deny", scope?, reason? })',
          required: ["kind"],
          properties: {
            kind: { type: "string", enum: ["allow", "deny"] },
            scope: { type: "string", enum: ["once", "session", "always"] },
            reason: { type: "string" },
          },
        },
        basis: {
          type: "string",
          description: "Optional rationale recorded in the delegated decision ledger",
        },
        reversible: {
          type: "boolean",
          description: "Optional reversibility hint (may only tighten to false; allowed approvals are always irreversible)",
        },
        irreversibleReason: {
          type: "string",
          description: "Optional reason when marking reversible=false",
        },
        invokerSessionId: {
          type: "string",
          description: "Internal caller session ID injected automatically by CLI inside agent shells",
        },
        cliInteractive: {
          type: "boolean",
          description: "Internal interactive TTY signal injected by CLI for attribution only (never relaxes permission checks)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const reqId = requireString(p, "requestId") as ApprovalRequestId;
      const rawDecision =
        p.decision !== undefined
          ? p.decision
          : typeof p.kind === "string"
            ? {
                kind: p.kind,
                ...(typeof p.scope === "string" ? { scope: p.scope } : {}),
                ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
              }
            : undefined;
      const decision = parseDecision(rawDecision);
      const pending = ctx.sessions
        .listPendingApprovals()
        .find((rec) => rec.id === reqId);
      // Hard-gate enforcement: user-only cards (high-risk merges, rigor-lower,
      // built-in/custom hard gates) may only be allowed by the human operator in Mira's
      // interactive desktop or mobile UI — never from an agent's shell, IM, or external CLI.
      // Denying stays allowed for every caller so an agent/driver can cancel the card.
      if (
        pending &&
        decision.kind === "allow" &&
        isUserOnlyRequest(pending)
      ) {
        const invoker =
          typeof p.invokerSessionId === "string" ? p.invokerSessionId.trim() : "";
        if (invoker) {
          throw new AppError(
            "APPROVAL_USER_ONLY",
            -32010,
            "这张卡片只能由你本人在 Mira 应用里处理，代理会话内的调用已拒绝。",
            { requestId: reqId, invokerSessionId: invoker },
          );
        }
        if (caller && caller.kind !== "local" && caller.kind !== "remote") {
          throw new AppError(
            "APPROVAL_USER_ONLY",
            -32010,
            "这张卡片只能在 Mira 应用（电脑或手机）里处理。",
            { requestId: reqId, callerKind: caller.kind },
          );
        }
        if (
          caller?.surface === "cli" ||
          (caller?.kind === "remote" && caller.platform === "cli")
        ) {
          throw new AppError(
            "APPROVAL_USER_ONLY",
            -32010,
            "这张高危确认卡片只能由你本人在 Mira 桌面端或移动端界面中点击批准，已拒绝通过 CLI / 外部驱动自动放行。",
            {
              requestId: reqId,
              callerKind: caller.kind,
              callerSurface: caller.surface ?? "cli",
            },
          );
        }
      }
      const pendingDetailObj =
        pending?.detail &&
        typeof pending.detail === "object" &&
        !Array.isArray(pending.detail)
          ? (pending.detail as Record<string, unknown>)
          : undefined;
      const pendingChildSessionId =
        typeof pendingDetailObj?.childSessionId === "string"
          ? pendingDetailObj.childSessionId
          : undefined;
      assertSessionsDriverEpoch(
        ctx,
        [sessionId, pending?.sessionId, pendingChildSessionId],
        p.driverEpoch,
        caller,
      );
      const respondResult = await ctx.sessions.respond(sessionId, reqId, decision);
      // Agent shells, the CLI and automations answer cards too; only the user's own answer counts.
      const byUser =
        !(typeof p.invokerSessionId === "string" && p.invokerSessionId.trim()) &&
        (caller?.surface === "desktop-ui" ||
          (caller?.surface === "mobile-ui" && caller.platform !== "cli") ||
          caller?.kind === "remote-chat");
      if (byUser && decision.kind === "allow" && respondResult?.settled === true && pending) {
        ctx.kernel.events.emit(SESSION_APPROVAL_USER_ALLOWED_TOPIC, {
          sessionId: pending.sessionId,
          detail: pending.detail,
        });
      }
      if (respondResult?.settled === true && ctx.unattended?.recordApprovalDecision) {
        try {
          const invoker =
            typeof p.invokerSessionId === "string" && p.invokerSessionId.trim()
              ? p.invokerSessionId.trim()
              : undefined;
          const driverEpoch =
            typeof p.driverEpoch === "number" && Number.isInteger(p.driverEpoch)
              ? p.driverEpoch
              : undefined;
          await ctx.unattended.recordApprovalDecision({
            sessionId,
            requestId: reqId,
            pending,
            decision,
            ...(typeof p.basis === "string" && p.basis.trim()
              ? { basis: p.basis.trim() }
              : {}),
            ...(typeof p.reversible === "boolean" ? { reversible: p.reversible } : {}),
            ...(typeof p.irreversibleReason === "string" &&
            p.irreversibleReason.trim()
              ? { irreversibleReason: p.irreversibleReason.trim() }
              : {}),
            caller,
            ...(invoker ? { invokerSessionId: invoker } : {}),
            ...(driverEpoch !== undefined ? { driverEpoch } : {}),
            ...(p.cliInteractive === true ? { cliInteractive: true } : {}),
          });
        } catch (err) {
          console.error("[session.respond] failed to record delegated decision:", err);
        }
      }
      return { ok: true };
    },
  });

  ctx.commands.register({
    id: "session.update",
    domain: "session",
    action: "update",
    kind: "command",
    description:
      "Update user annotations on a session (title, pinned, sortOrder, projectCwd, archived)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        title: { type: "string", description: "Custom session title" },
        pinned: {
          type: "boolean",
          description: "Pin or unpin session; a newly pinned session goes to the top of the pinned list",
        },
        sortOrder: {
          type: "number",
          description:
            "Position among pinned sessions of all projects, smallest first; ignored for unpinned sessions, which always sort automatically",
        },
        projectCwd: {
          type: "string",
          format: "local-path",
          description: "Target project workspace path to group this session under",
        },
        archived: { type: "boolean", description: "Archive or unarchive session" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      if (typeof p.archived === "boolean") {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      }
      return ctx.sessions.updateSession(
        sessionId,
        {
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
          ...(typeof p.sortOrder === "number" ? { sortOrder: p.sortOrder } : {}),
          ...(typeof p.projectCwd === "string"
            ? { projectCwd: p.projectCwd }
            : {}),
          ...(typeof p.archived === "boolean" ? { archived: p.archived } : {}),
        },
        // A user-chosen project must survive later moves (internal callers never set this).
        { projectCwdExplicit: true },
      );
    },
  });

  ctx.commands.register({
    id: "session.reorder",
    domain: "session",
    action: "reorder",
    kind: "command",
    description:
      "Reorder pinned sessions across all projects and optionally pin/unpin a session or set its project",
    inputSchema: {
      type: "object",
      required: ["sessionIds"],
      properties: {
        sessionIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Pinned session IDs in the wanted order; unpinned IDs are ignored and pinned sessions left out keep their relative place",
        },
        movedSessionId: {
          type: "string",
          description: "Optional session ID that was dragged/moved",
        },
        projectCwd: {
          type: "string",
          format: "local-path",
          description: "Optional target project path for movedSessionId",
        },
        pinned: {
          type: "boolean",
          description:
            "Pin or unpin movedSessionId; a new pin missing from sessionIds goes to the top",
        },
      },
    },
    handler: (p) => {
      if (
        !Array.isArray(p.sessionIds) ||
        !p.sessionIds.every((id): id is string => typeof id === "string")
      ) {
        throw new RpcParamError(
          'Parameter "sessionIds" must be an array of strings',
        );
      }
      return ctx.sessions.reorderSessions({
        sessionIds: p.sessionIds,
        ...(typeof p.movedSessionId === "string"
          ? { movedSessionId: p.movedSessionId }
          : {}),
        ...(typeof p.projectCwd === "string"
          ? { projectCwd: p.projectCwd }
          : {}),
        ...(typeof p.pinned === "boolean" ? { pinned: p.pinned } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.archive",
    domain: "session",
    action: "archive",
    kind: "command",
    description: "Archive a session (hides it from the default list while keeping its transcript)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        force: {
          type: "boolean",
          description:
            "Archive even when the delivery check reports unfinished work (default: false)",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.sessions.archiveSession(sessionId, {
        force: p.force === true,
      });
    },
  });

  ctx.commands.register({
    id: "session.delivery",
    domain: "session",
    action: "delivery",
    kind: "query",
    description:
      "Show whether a session's work is actually delivered (uncommitted, unpushed, missing PR, PR open, merged)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        cached: {
          type: "boolean",
          description:
            "Return the last recorded result instead of checking live (default: false)",
          default: false,
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      if (p.cached === true) {
        return ctx.sessions.getCachedSessionDelivery(sessionId);
      }
      return ctx.sessions.inspectSessionDelivery(sessionId, { withForeignChanges: true });
    },
  });

  ctx.commands.register({
    id: "session.delivery.set",
    domain: "session",
    action: "delivery.set",
    kind: "command",
    description:
      'Override how far this session must deliver before it can be archived ("default" restores the project rule)',
    positionalArgs: ["sessionId", "requires"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "requires"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        requires: {
          type: "string",
          enum: ["default", "none", "pushed", "pr", "merged"],
          description: "Delivery requirement",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const requires = requireString(p, "requires");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      if (
        requires !== "default" &&
        requires !== "none" &&
        requires !== "pushed" &&
        requires !== "pr" &&
        requires !== "merged"
      ) {
        throw new RpcParamError(
          'Invalid "requires": expected "default" | "none" | "pushed" | "pr" | "merged"',
        );
      }
      return ctx.sessions.setSessionDeliveryRequirement(
        sessionId,
        requires === "default" ? null : requires,
      );
    },
  });

  ctx.commands.register({
    id: "session.delivery.continue",
    domain: "session",
    action: "delivery.continue",
    kind: "command",
    description:
      "Ask the session to finish its outstanding delivery steps (commit, push, open or merge PR)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.sessions.continueSessionDelivery(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.unarchive",
    domain: "session",
    action: "unarchive",
    kind: "command",
    description: "Restore an archived session back to the active list",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: (p) => {
      const sessionId = requireString(p, "sessionId");
      return ctx.sessions.unarchiveSession(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.unarchiveMany",
    domain: "session",
    action: "unarchiveMany",
    kind: "command",
    description:
      "Restore several archived sessions at once (e.g. undo a batch clean); each restore cascades to subagent sessions",
    inputSchema: {
      type: "object",
      required: ["sessionIds"],
      properties: {
        sessionIds: {
          type: "array",
          items: { type: "string" },
          description: "Root session IDs to restore",
        },
      },
    },
    handler: (p) => {
      if (!Array.isArray(p.sessionIds)) {
        throw new RpcParamError('Parameter "sessionIds" must be an array');
      }
      const sessionIds = p.sessionIds.filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      return ctx.sessions.unarchiveSessions(sessionIds);
    },
  });

  ctx.commands.register({
    id: "session.dispose",
    domain: "session",
    action: "dispose",
    kind: "command",
    description: "Abort and dispose an existing session",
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
      return ctx.sessions.disposeSession(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.clean",
    domain: "session",
    action: "clean",
    kind: "command",
    destructive: true,
    description:
      "Batch archive or permanently delete idle completed sessions (optionally scoped to a project and preserving recent/pinned sessions)",
    positionalArgs: ["projectCwd"],
    inputSchema: {
      type: "object",
      properties: {
        projectCwd: {
          type: "string",
          format: "local-path",
          description: "Optional project workspace directory path",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Alias for projectCwd (--cwd)",
        },
        mode: {
          type: "string",
          enum: ["archive", "dispose"],
          description:
            'Cleanup mode: "archive" (default, reversible) or "dispose" (permanent delete)',
          default: "archive",
        },
        keepRecent: {
          type: "integer",
          description:
            "Keep the N most recently active eligible sessions untouched (default: 0)",
          default: 0,
        },
        olderThanDays: {
          type: "number",
          description:
            "Only clean sessions inactive for more than N days",
        },
        excludeSessionIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional session IDs to exclude from cleanup",
        },
        sessionIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional allowlist: only these root session IDs are cleaned (pinned/busy sessions are still skipped)",
        },
        includePinned: {
          type: "boolean",
          description: "Also clean pinned sessions (default: false)",
          default: false,
        },
        includeArchived: {
          type: "boolean",
          description:
            "Also purge already-archived sessions when mode=dispose (default: false)",
          default: false,
        },
        includeUndelivered: {
          type: "boolean",
          description:
            "Also clean sessions with undelivered work, open todos or a pending reminder (default: false)",
          default: false,
        },
        dryRun: {
          type: "boolean",
          description:
            "Preview matching sessions without archiving or deleting (default: false)",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      parseOptionalDriverEpoch(p.driverEpoch);
      const projectCwd =
        typeof p.projectCwd === "string" && p.projectCwd.trim().length > 0
          ? p.projectCwd.trim()
          : typeof p.cwd === "string" && p.cwd.trim().length > 0
            ? p.cwd.trim()
            : undefined;
      const rawMode =
        typeof p.mode === "string" ? p.mode.trim().toLowerCase() : "archive";
      if (rawMode !== "archive" && rawMode !== "dispose") {
        throw new RpcParamError(
          'Invalid "mode": expected "archive" | "dispose"',
        );
      }
      const rawKeep = p.keepRecent ?? p["keep-recent"];
      const keepRecent =
        typeof rawKeep === "number"
          ? rawKeep
          : typeof rawKeep === "string" && rawKeep.trim().length > 0
            ? Number(rawKeep)
            : 0;
      if (!Number.isFinite(keepRecent) || keepRecent < 0) {
        throw new RpcParamError(
          'Parameter "keepRecent" must be a non-negative number',
        );
      }
      const rawOlder = p.olderThanDays ?? p["older-than-days"];
      const olderThanDays =
        typeof rawOlder === "number"
          ? rawOlder
          : typeof rawOlder === "string" && rawOlder.trim().length > 0
            ? Number(rawOlder)
            : undefined;
      if (
        olderThanDays !== undefined &&
        (!Number.isFinite(olderThanDays) || olderThanDays < 0)
      ) {
        throw new RpcParamError(
          'Parameter "olderThanDays" must be a non-negative number',
        );
      }
      const excludeSessionIds = Array.isArray(p.excludeSessionIds)
        ? p.excludeSessionIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : undefined;
      const sessionIds = Array.isArray(p.sessionIds)
        ? p.sessionIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : undefined;
      const includePinned =
        p.includePinned === true || p["include-pinned"] === true;
      const includeArchived =
        p.includeArchived === true || p["include-archived"] === true;
      const dryRun = p.dryRun === true || p["dry-run"] === true;
      const includeUndelivered =
        p.includeUndelivered === true || p["include-undelivered"] === true;
      const cleanOptions = {
        ...(projectCwd ? { projectCwd } : {}),
        mode: rawMode as "archive" | "dispose",
        keepRecent,
        ...(olderThanDays !== undefined ? { olderThanDays } : {}),
        ...(excludeSessionIds ? { excludeSessionIds } : {}),
        ...(sessionIds ? { sessionIds } : {}),
        includePinned,
        includeArchived,
        includeUndelivered,
      };
      if (
        !dryRun &&
        isCliSurfaceCaller(caller) &&
        typeof ctx.autopilot?.assertSessionDriverEpoch === "function"
      ) {
        return ctx.sessions.cleanSessions(
          {
            ...cleanOptions,
            dryRun,
          },
          {
            beforeExecute: (targetIds) => {
              assertSessionsDriverEpoch(ctx, targetIds, p.driverEpoch, caller);
            },
          },
        );
      }

      return ctx.sessions.cleanSessions({
        ...cleanOptions,
        dryRun,
      });
    },
  });

  ctx.commands.register({
    id: "session.setPermissionMode",
    domain: "session",
    action: "setPermissionMode",
    aliases: ["permission"],
    kind: "command",
    description: "Set the tool permission mode for an existing session",
    positionalArgs: ["sessionId", "mode"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "mode"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        mode: {
          type: "string",
          enum: VALID_PERMISSION_MODES,
          description: "Permission mode (review | default | auto | turbo)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const modeRaw = requireString(p, "mode");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      if (!isValidPermissionMode(modeRaw)) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid permission mode "${modeRaw}": expected review | default | auto | turbo`,
          { mode: modeRaw },
        );
      }
      return ctx.sessions.setPermissionMode(sessionId, modeRaw);
    },
  });

  ctx.commands.register({
    id: "session.setThinkingLevel",
    domain: "session",
    action: "setThinkingLevel",
    aliases: ["thinking", "effort"],
    kind: "command",
    description: "Set the thinking effort level for an existing session",
    positionalArgs: ["sessionId", "level"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "level"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        level: {
          type: "string",
          enum: VALID_THINKING_LEVELS,
          description:
            "Thinking effort level (none | off | minimal | low | medium | high | xhigh | max)",
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const levelRaw = requireString(p, "level").trim().toLowerCase();
      if (!isValidThinkingLevel(levelRaw)) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid thinking level "${levelRaw}": expected ${VALID_THINKING_LEVELS.join(" | ")}`,
          { level: levelRaw },
        );
      }
      return ctx.sessions.setThinkingLevel(sessionId, levelRaw);
    },
  });

  ctx.commands.register({
    id: "session.setWorktree",
    domain: "session",
    action: "setWorktree",
    kind: "command",
    description:
      "Enable or disable Agent-created worktree mode on an idle session before worktree creation",
    positionalArgs: ["sessionId", "enabled"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "enabled"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        enabled: {
          type: "boolean",
          description: "Whether Agent worktree mode is enabled",
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const enabled =
        p.enabled === true || p.enabled === "true" || p.enabled === "1"
          ? true
          : p.enabled === false || p.enabled === "false" || p.enabled === "0"
            ? false
            : undefined;
      if (enabled === undefined) {
        throw new RpcParamError('Parameter "enabled" must be a boolean');
      }
      return ctx.sessions.setWorktreeMode(sessionId, enabled);
    },
  });

  ctx.commands.register({
    id: "session.bindWorktree",
    domain: "session",
    action: "bindWorktree",
    kind: "command",
    description:
      "Bind a session to an existing git worktree of its repository, so its directory, branch and delivery state follow that worktree",
    positionalArgs: ["sessionId", "path"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "path"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        path: { type: "string", description: "Absolute path of the worktree" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const worktreePath = requireString(p, "path");
      if (!path.isAbsolute(worktreePath)) {
        throw new RpcParamError('Parameter "path" must be an absolute path');
      }
      return ctx.sessions.bindSessionWorktree(sessionId, worktreePath);
    },
  });

  // ------------------------------------------------------------------
  // Core configuration, plugin management, and secret commands
  // ------------------------------------------------------------------

  ctx.commands.register({
    id: "session.history",
    domain: "session",
    action: "history",
    kind: "query",
    description: "Read persisted prompt and runtime event history for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        afterSeq: {
          type: "integer",
          description: "Only return events with seq > afterSeq",
        },
        beforeSeq: {
          type: "integer",
          description: "Only return events with seq < beforeSeq",
        },
        limit: {
          type: "integer",
          description: "Maximum number of events to return",
        },
        tailLimit: {
          type: "integer",
          description:
            "Return up to the latest N events in chronological order (turn-aligned when older events remain)",
        },
        maxToolOutputChars: {
          type: "integer",
          description:
            "Optional per-event truncation limit for oversized historical tool.end string outputs",
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const page = await ctx.sessions.getHistoryPage(sessionId, {
        ...(typeof p.afterSeq === "number" ? { afterSeq: p.afterSeq } : {}),
        ...(typeof p.beforeSeq === "number" ? { beforeSeq: p.beforeSeq } : {}),
        ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        ...(typeof p.tailLimit === "number" ? { tailLimit: p.tailLimit } : {}),
        ...(typeof p.maxToolOutputChars === "number"
          ? { maxToolOutputChars: p.maxToolOutputChars }
          : {}),
      });
      return {
        sessionId,
        events: page.events,
        hasMore: page.hasMore,
        earliestSeq: page.earliestSeq,
      };
    },
  });

  ctx.commands.register({
    id: "session.cacheInvalidations",
    domain: "session",
    action: "cacheInvalidations",
    aliases: ["cache-invalidations"],
    kind: "query",
    description:
      "Inspect prompt-cache invalidation records for a session (reasons, salted hashes, lengths, and token counts; never contains prompt text or secrets)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        limit: {
          type: "integer",
          description: "Maximum number of recent records to return (default 50)",
          default: 50,
        },
        reason: {
          type: "string",
          enum: [
            "system_prompt",
            "tools",
            "history_rewrite",
            "privacy_policy",
            "expired",
            "upstream_miss",
            "unknown",
          ],
          description: "Optional invalidation reason filter",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit > 0
          ? p.limit
          : 50;
      const reason =
        typeof p.reason === "string" && p.reason.trim().length > 0
          ? (p.reason.trim() as import("@mira/runtime-api").PromptCacheInvalidationReason)
          : undefined;
      return ctx.sessions.getCacheInvalidations(sessionId, {
        limit,
        ...(reason ? { reason } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.contextShakeDecisions",
    domain: "session",
    action: "contextShakeDecisions",
    aliases: ["context-shake-decisions"],
    kind: "query",
    description:
      "Inspect cache-aware smart context shake decision records for a session (reasons, estimated cost/benefit, token counts; never contains prompt text or secrets)",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        limit: {
          type: "integer",
          description: "Maximum number of recent records to return (default 50)",
          default: 50,
        },
        decision: {
          type: "string",
          enum: ["would_shake", "shaken", "skipped"],
          description: "Optional decision outcome filter",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit > 0
          ? p.limit
          : 50;
      const decision =
        p.decision === "would_shake" ||
        p.decision === "shaken" ||
        p.decision === "skipped"
          ? p.decision
          : undefined;
      return ctx.sessions.getContextShakeDecisions(sessionId, {
        limit,
        ...(decision ? { decision } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.contextShakeReplay",
    domain: "session",
    action: "contextShakeReplay",
    aliases: ["context-shake-replay"],
    kind: "query",
    description:
      "Replay recorded session usage history to compare baseline total cost and request count against cache-aware smart context shaking",
    inputSchema: {
      type: "object",
      properties: {
        sessionIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of session IDs to replay (defaults to recent sessions)",
        },
        limit: {
          type: "integer",
          description: "Maximum number of recent sessions to replay when sessionIds is omitted (default 20)",
          default: 20,
        },
        cutPercent: {
          type: "integer",
          description:
            "Assumed percentage of active context freed per shake (1-90, default 25)",
          default: 25,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionIds = Array.isArray(p.sessionIds)
        ? p.sessionIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : undefined;
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit > 0
          ? p.limit
          : 20;
      const cutPercent =
        typeof p.cutPercent === "number" && Number.isFinite(p.cutPercent)
          ? p.cutPercent
          : 25;
      return ctx.sessions.replayContextShake({
        ...(sessionIds && sessionIds.length > 0 ? { sessionIds } : {}),
        limit,
        cutPercent,
      });
    },
  });

  ctx.commands.register({
    id: "events.replay",
    domain: "events",
    action: "replay",
    kind: "query",
    description: "Replay persisted events from the SQLite event log after a sequence number",
    inputSchema: {
      type: "object",
      properties: {
        afterSeq: {
          type: "integer",
          description: "Return events strictly after this sequence number",
        },
        streamId: {
          type: "string",
          description: "Optional stream ID (e.g. sessionId)",
        },
        type: {
          type: "string",
          description: "Optional event topic filter",
        },
        limit: {
          type: "integer",
          description: "Maximum number of events to return (default 5000, max 10000)",
        },
      },
    },
    handler: async (p) => {
      const store = ctx.kernel.services.tryGet<Store>("store");
      if (!store) {
        return { events: [], hasMore: false };
      }
      const requestedLimit =
        typeof p.limit === "number" && Number.isFinite(p.limit) && p.limit > 0
          ? Math.min(10_000, Math.floor(p.limit))
          : 5_000;
      const rawEvents = await store.events.read({
        ...(typeof p.afterSeq === "number" ? { afterSeq: p.afterSeq } : {}),
        ...(typeof p.streamId === "string" && p.streamId.length > 0
          ? { streamId: p.streamId }
          : {}),
        ...(typeof p.type === "string" && p.type.length > 0
          ? { type: p.type }
          : {}),
        limit: requestedLimit + 1,
      });
      const hasMore = rawEvents.length > requestedLimit;
      const events = hasMore ? rawEvents.slice(0, requestedLimit) : rawEvents;
      const sanitized = events.map((row) => {
        if (row.type !== "session.user_prompt" || !row.streamId) return row;
        const summary = ctx.sessions.getSession(row.streamId);
        if (!summary?.parentSessionId) return row;
        const payload = row.payload as Record<string, unknown> | undefined;
        if (!payload || typeof payload.text !== "string") return row;
        const cleaned = stripSubagentAssignmentBoilerplate(payload.text);
        if (cleaned === payload.text) return row;
        return { ...row, payload: { ...payload, text: cleaned } };
      });
      return { events: sanitized, hasMore };
    },
  });

  ctx.commands.register({
    id: "session.jobs",
    domain: "session",
    action: "jobs",
    kind: "query",
    description: "List background jobs and long-running services for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: 'Session ID (or "all" for all sessions)',
        },
      },
    },
    handler: (p) => {
      const bashJobs = ctx.kernel.services.tryGet<BashJobManager>("bashJobs");
      const sessionId =
        typeof p.sessionId === "string" && p.sessionId.trim().length > 0
          ? p.sessionId.trim()
          : undefined;
      return {
        jobs: bashJobs ? bashJobs.listJobs(sessionId) : [],
        maxBackgroundJobMs: bashJobs
          ? bashJobs.getMaxBackgroundJobMs()
          : MAX_BACKGROUND_JOB_MS,
      };
    },
  });

  ctx.commands.register({
    id: "session.job.kill",
    domain: "session",
    action: "job.kill",
    kind: "command",
    description: "Kill a background job or stop a long-running service",
    positionalArgs: ["sessionId", "jobId"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "jobId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        jobId: {
          type: "string",
          description: "Background job ID (e.g. bg_1) or service name",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const jobId = requireString(p, "jobId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      const bashJobs = ctx.kernel.services.tryGet<BashJobManager>("bashJobs");
      const killed = bashJobs?.killJob(jobId, sessionId) ?? null;
      if (!killed) {
        throw new RpcParamError(
          `Job or service "${jobId}" not found in session "${sessionId}"`,
        );
      }
      return { ok: true, job: killed };
    },
  });

  ctx.commands.register({
    id: "session.todo",
    domain: "session",
    action: "todo",
    kind: "query",
    description: "Get the current todo checklist for a session",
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
      const todos = ctx.kernel.services.tryGet<TodoManager>("todos");
      return {
        sessionId,
        items: todos ? await todos.getTodos(sessionId) : [],
      };
    },
  });

  ctx.commands.register({
    id: "session.todo.add",
    domain: "session",
    action: "todo.add",
    kind: "command",
    description: "Add a new task item to a session's todo checklist",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "text"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        text: { type: "string", description: "Task description" },
        phase: { type: "string", description: "Optional phase tag" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const text = requireString(p, "text");
      const phase = typeof p.phase === "string" ? p.phase : undefined;
      const todos = ctx.kernel.services.tryGet<TodoManager>("todos");
      const items = todos ? await todos.addItem(sessionId, text, phase) : [];
      return { sessionId, items };
    },
  });

  ctx.commands.register({
    id: "session.todo.update",
    domain: "session",
    action: "todo.update",
    kind: "command",
    description: "Update a todo item's status or text",
    positionalArgs: ["sessionId", "id"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "id"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        id: { type: "string", description: "Todo item ID" },
        status: {
          type: "string",
          enum: ["pending", "active", "done", "dropped"],
          description: "New status",
        },
        text: { type: "string", description: "Updated task text" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const id = requireString(p, "id");
      const status =
        p.status === "pending" ||
        p.status === "active" ||
        p.status === "done" ||
        p.status === "dropped"
          ? p.status
          : undefined;
      const text = typeof p.text === "string" ? p.text : undefined;
      const todos = ctx.kernel.services.tryGet<TodoManager>("todos");
      const items = todos
        ? await todos.updateItem(sessionId, id, {
            ...(status ? { status } : {}),
            ...(text !== undefined ? { text } : {}),
          })
        : [];
      return { sessionId, items };
    },
  });

  ctx.commands.register({
    id: "session.todo.remove",
    domain: "session",
    action: "todo.remove",
    kind: "command",
    description: "Remove a todo item from a session checklist",
    positionalArgs: ["sessionId", "id"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "id"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        id: { type: "string", description: "Todo item ID" },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const id = requireString(p, "id");
      const todos = ctx.kernel.services.tryGet<TodoManager>("todos");
      const items = todos ? await todos.removeItem(sessionId, id) : [];
      return { sessionId, items };
    },
  });

  ctx.commands.register({
    id: "session.todo.clear",
    domain: "session",
    action: "todo.clear",
    kind: "command",
    description: "Clear all todo items for a session",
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
      const todos = ctx.kernel.services.tryGet<TodoManager>("todos");
      const items = todos ? await todos.clearItems(sessionId) : [];
      return { sessionId, items };
    },
  });

  ctx.commands.register({
    id: "session.asks",
    domain: "session",
    action: "asks",
    kind: "query",
    description: "List pending interactive ask forms for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
      },
    },
    handler: (p) => {
      const sessionId =
        typeof p.sessionId === "string" && p.sessionId.trim().length > 0
          ? p.sessionId.trim()
          : undefined;
      const asks = ctx.kernel.services.tryGet<AskManager>("asks");
      return {
        asks: asks ? asks.listPending(sessionId) : [],
      };
    },
  });

  ctx.commands.register({
    id: "session.answer",
    domain: "session",
    action: "answer",
    kind: "command",
    description: "Submit an answer (or cancel) for a pending ask form in a session",
    positionalArgs: ["sessionId", "askId"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "askId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        askId: { type: "string", description: "Pending ask request ID" },
        cancelled: { type: "boolean", description: "Cancel the ask form" },
        answers: {
          type: "object",
          description: "Key-value map of form answers",
        },
        json: {
          type: "string",
          description: "JSON string of form answers (for CLI --json '{...}')",
        },
        basis: {
          type: "string",
          description: "Optional rationale recorded in the delegated decision ledger",
        },
        reversible: {
          type: "boolean",
          description: "Optional reversibility hint (may only tighten to false, never loosen)",
        },
        irreversibleReason: {
          type: "string",
          description: "Optional reason when marking reversible=false",
        },
        invokerSessionId: {
          type: "string",
          description: "Internal caller session ID injected automatically by CLI inside agent shells",
        },
        cliInteractive: {
          type: "boolean",
          description: "Internal interactive TTY signal injected by CLI for attribution only (never relaxes permission checks)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const askId = requireString(p, "askId");
      const asks = ctx.kernel.services.tryGet<AskManager>("asks");
      if (!asks) {
        throw new RpcParamError("Ask service is not available");
      }
      let answers: Record<string, unknown> | undefined;
      let cancelled = p.cancelled === true;
      if (typeof p.json === "string" && p.json.trim().length > 0) {
        try {
          const parsed = JSON.parse(p.json) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (parsed.cancelled === true) {
              cancelled = true;
            } else {
              answers = parsed;
            }
          }
        } catch {
          throw new RpcParamError('Invalid "--json" payload: expected valid JSON object');
        }
      } else if (isRecord(p.answers)) {
        answers = p.answers;
      }

      const pendingAsk =
        asks.getPending(sessionId, askId) ??
        asks.listPending?.().find((a) => a.askId === askId);
      if (pendingAsk && isUserOnlyRequest(pendingAsk) && !cancelled) {
        const invoker =
          typeof p.invokerSessionId === "string" ? p.invokerSessionId.trim() : "";
        if (invoker) {
          throw new AppError(
            "ASK_USER_ONLY",
            -32010,
            "该高危提问表单只能由你本人在 Mira 应用中亲自作答，代理会话内的调用已拒绝。",
            { askId, invokerSessionId: invoker },
          );
        }
        if (caller && caller.kind !== "local" && caller.kind !== "remote") {
          throw new AppError(
            "ASK_USER_ONLY",
            -32010,
            "该高危提问表单只能在 Mira 应用（电脑或手机）中作答。",
            { askId, callerKind: caller.kind },
          );
        }
        if (
          caller?.surface === "cli" ||
          (caller?.kind === "remote" && caller.platform === "cli")
        ) {
          throw new AppError(
            "ASK_USER_ONLY",
            -32010,
            "该高危提问表单只能由你本人在 Mira 桌面端或移动端界面中亲自作答，已拒绝通过 CLI / 外部驱动代答。",
            {
              askId,
              callerKind: caller.kind,
              callerSurface: caller.surface ?? "cli",
            },
          );
        }
      }

      assertSessionsDriverEpoch(
        ctx,
        [sessionId, pendingAsk?.sessionId],
        p.driverEpoch,
        caller,
      );

      const ok = asks.answer(sessionId, askId, {
        cancelled,
        ...(answers ? { answers } : {}),
      });
      if (!ok) {
        throw new RpcParamError(
          `Pending ask "${askId}" not found in session "${sessionId}"`,
        );
      }
      if (!cancelled && pendingAsk && ctx.unattended?.recordAskDecision) {
        const invoker =
          typeof p.invokerSessionId === "string" && p.invokerSessionId.trim()
            ? p.invokerSessionId.trim()
            : undefined;
        const driverEpoch =
          typeof p.driverEpoch === "number" && Number.isInteger(p.driverEpoch)
            ? p.driverEpoch
            : undefined;
        return ctx.unattended
          .recordAskDecision({
            ask: pendingAsk,
            answers,
            cancelled: false,
            ...(typeof p.basis === "string" && p.basis.trim()
              ? { basis: p.basis.trim() }
              : {}),
            ...(typeof p.reversible === "boolean" ? { reversible: p.reversible } : {}),
            ...(typeof p.irreversibleReason === "string" &&
            p.irreversibleReason.trim()
              ? { irreversibleReason: p.irreversibleReason.trim() }
              : {}),
            caller,
            ...(invoker ? { invokerSessionId: invoker } : {}),
            ...(driverEpoch !== undefined ? { driverEpoch } : {}),
            ...(p.cliInteractive === true ? { cliInteractive: true } : {}),
          })
          .catch((err: unknown) => {
            console.error("[session.answer] failed to record delegated decision:", err);
          })
          .then(() => ({ ok: true, askId, cancelled }));
      }
      return { ok: true, askId, cancelled };
    },
  });

  ctx.commands.register({
    id: "session.agents",
    domain: "session",
    action: "agents",
    kind: "query",
    description: "List spawned subagents and their statuses for a session",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: 'Parent session ID (or "all" for all sessions)',
        },
      },
    },
    handler: (p) => {
      const sessionId =
        typeof p.sessionId === "string" && p.sessionId.trim().length > 0
          ? p.sessionId.trim()
          : undefined;
      const managed = ctx.agents.listAgents(
        sessionId ? { sessionId } : undefined,
      );
      return { agents: managed };
    },
  });

  ctx.commands.register({
    id: "session.agent.kill",
    domain: "session",
    action: "agent.kill",
    kind: "command",
    description: "Kill a running subagent spawned by a session",
    positionalArgs: ["sessionId", "agentId"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "agentId"],
      properties: {
        sessionId: { type: "string", description: "Parent session ID" },
        agentId: { type: "string", description: "Subagent ID (e.g. agent_xxxx)" },
        reason: { type: "string", description: "Optional reason for terminating the subagent" },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const agentId = requireString(p, "agentId");
      const reason = optionalString(p, "reason");
      if (agentId === "all") {
        const allCandidates = ctx.agents.previewKillAllTargets({
          sessionId,
          activeOnly: true,
        });
        assertSessionsDriverEpoch(
          ctx,
          allCandidates.flatMap((a) => [a.parentSessionId, a.childSessionId]),
          p.driverEpoch,
          caller,
        );
        const res = await ctx.agents.killAll({
          sessionId,
          activeOnly: true,
          termination: {
            by: "user",
            trigger: "kill_all",
            ...(reason ? { reason } : {}),
          },
        });
        return {
          ok: true,
          killedCount: res.killedCount,
          agents: res.agents,
        };
      }
      const candidates = ctx.agents.listAgents(
        sessionId === "all" ? undefined : { sessionId },
      );
      const found = candidates.find(
        (a) =>
          a.id === agentId ||
          a.name === agentId ||
          a.childSessionId === agentId,
      );
      if (!found) {
        throw new RpcParamError(
          `Subagent "${agentId}" not found in session "${sessionId}"`,
        );
      }
      assertSessionsDriverEpoch(
        ctx,
        [sessionId === "all" ? undefined : sessionId, found.parentSessionId, found.childSessionId],
        p.driverEpoch,
        caller,
      );
      const killed = await ctx.agents.kill(found.id, {
        by: "user",
        trigger: "kill",
        ...(reason ? { reason } : {}),
      });
      return { ok: true, agent: killed };
    },
  });

  ctx.commands.register({
    id: "session.inbox",
    domain: "session",
    action: "inbox",
    kind: "command",
    description:
      "Inspect, deliver, or clear queued background reports in a session inbox",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        deliver: {
          type: "boolean",
          description: "Deliver all pending inbox items immediately",
          default: false,
        },
        clear: {
          type: "boolean",
          description: "Clear pending inbox items without delivering",
          default: false,
        },
        includeDelivered: {
          type: "boolean",
          description: "Include already delivered items",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      if (p.clear === true) {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
        return ctx.inbox.clear(sessionId, {
          includeDelivered: p.includeDelivered === true,
        });
      }
      if (p.deliver === true) {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
        return ctx.inbox.deliver(sessionId, { force: true });
      }
      const items = await ctx.inbox.list(sessionId, {
        includeDelivered: p.includeDelivered === true,
      });
      return {
        sessionId,
        paused: ctx.inbox.isPaused(sessionId),
        pendingCount: items.filter((i) => i.deliveredAt === undefined).length,
        items,
      };
    },
  });

  ctx.commands.register({
    id: "session.inbox.list",
    domain: "session",
    action: "inbox.list",
    kind: "query",
    description: "List queued background reports in a session inbox",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        includeDelivered: {
          type: "boolean",
          description: "Include already delivered items",
          default: false,
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const items = await ctx.inbox.list(sessionId, {
        includeDelivered: p.includeDelivered === true,
      });
      return {
        sessionId,
        paused: ctx.inbox.isPaused(sessionId),
        pendingCount: items.filter((i) => i.deliveredAt === undefined).length,
        items,
      };
    },
  });

  ctx.commands.register({
    id: "session.inbox.deliver",
    domain: "session",
    action: "inbox.deliver",
    kind: "command",
    description: "Force immediate delivery of pending session inbox items",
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
      return ctx.inbox.deliver(sessionId, { force: true });
    },
  });

  ctx.commands.register({
    id: "session.inbox.clear",
    domain: "session",
    action: "inbox.clear",
    kind: "command",
    description: "Clear pending (or all) items from a session inbox",
    positionalArgs: ["sessionId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        includeDelivered: {
          type: "boolean",
          description: "Also delete delivered inbox history",
          default: false,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      return ctx.inbox.clear(sessionId, {
        includeDelivered: p.includeDelivered === true,
      });
    },
  });

  ctx.commands.register({
    id: "session.btw",
    domain: "session",
    action: "btw",
    kind: "command",
    description:
      "Ask a side question using a read-only snapshot of the current session without writing back to the main thread",
    positionalArgs: ["sessionId", "question"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "question"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        question: { type: "string", description: "Side question text" },
        history: {
          type: "array",
          description: "Optional prior btw follow-up turns",
          items: {
            type: "object",
            properties: {
              role: { type: "string", enum: ["user", "assistant"] },
              text: { type: "string" },
            },
          },
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const question = requireString(p, "question");
      const rawHistory = Array.isArray(p.history) ? p.history : undefined;
      const history = rawHistory
        ?.filter(
          (item): item is { role: "user" | "assistant"; text: string } =>
            typeof item === "object" &&
            item !== null &&
            ((item as { role?: unknown }).role === "user" ||
              (item as { role?: unknown }).role === "assistant") &&
            typeof (item as { text?: unknown }).text === "string",
        );
      return ctx.sessions.btw(sessionId, question, history ? { history } : undefined);
    },
  });

  ctx.commands.register({
    id: "session.runShell",
    domain: "session",
    action: "runShell",
    aliases: ["run-shell"],
    kind: "command",
    description:
      "Execute a manual shell command in the session directory, optionally making its output visible to the AI on the next turn",
    positionalArgs: ["sessionId", "command"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "command"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        command: { type: "string", description: "Shell command to execute" },
        includeInContext: {
          type: "boolean",
          description:
            "True (!) so the AI sees the output on the next turn; false (!!) to keep local-only",
          default: true,
        },
        wait: {
          type: "boolean",
          description:
            "Await command completion before returning (default true; pass false for streaming UI)",
          default: true,
        },
        autoContinue: {
          type: "boolean",
          description:
            "Automatically start a continuation turn once the command completes (when includeInContext is true)",
          default: false,
        },
        source: {
          type: "string",
          enum: ["composer", "codeblock", "cli"],
          description: "UI/CLI entry point that triggered the command",
        },
        timeoutMs: {
          type: "integer",
          description: "Execution timeout in milliseconds (default 300000)",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: { type: "object" },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const command = requireString(p, "command");
      const includeInContext = p.includeInContext !== false;
      const wait = p.wait !== false;
      const autoContinue = p.autoContinue === true;
      if (includeInContext || autoContinue) {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      }
      const source =
        p.source === "composer" || p.source === "codeblock" || p.source === "cli"
          ? p.source
          : undefined;
      const timeoutMs =
        typeof p.timeoutMs === "number" &&
        Number.isFinite(p.timeoutMs) &&
        p.timeoutMs > 0
          ? Math.floor(p.timeoutMs)
          : undefined;
      return ctx.userShell.runShell({
        sessionId,
        command,
        includeInContext,
        wait,
        autoContinue,
        ...(source ? { source } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(caller?.kind ? { callerKind: caller.kind } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.abortShell",
    domain: "session",
    action: "abortShell",
    aliases: ["abort-shell"],
    kind: "command",
    description: "Cancel a running manual shell command in a session",
    positionalArgs: ["sessionId", "runId"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        runId: {
          type: "string",
          description:
            "Optional shell run ID (when omitted, cancels all active user shell commands in the session)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const runId =
        typeof p.runId === "string" && p.runId.trim()
          ? p.runId.trim()
          : undefined;
      return ctx.userShell.abortShell(sessionId, runId);
    },
  });

  ctx.commands.register({
    id: "session.setShellContext",
    domain: "session",
    action: "setShellContext",
    aliases: ["set-shell-context"],
    kind: "command",
    description:
      "Toggle whether a manual shell execution's output is visible to the AI in session context",
    positionalArgs: ["sessionId", "runId"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "runId", "includeInContext"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        runId: { type: "string", description: "Target shell run ID" },
        includeInContext: {
          type: "boolean",
          description: "True to include in AI context; false to hide from AI",
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    outputSchema: { type: "object" },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const runId = requireString(p, "runId");
      if (typeof p.includeInContext !== "boolean") {
        throw new RpcParamError(
          'Parameter "includeInContext" must be a boolean',
        );
      }
      if (p.includeInContext) {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      }
      return ctx.userShell.setContextVisibility({
        sessionId,
        runId,
        includeInContext: p.includeInContext,
      });
    },
  });

  ctx.commands.register({
    id: "session.openShellInTerminal",
    domain: "session",
    action: "openShellInTerminal",
    aliases: ["open-shell-in-terminal"],
    kind: "command",
    description:
      "Open an external terminal application in the session working directory and run a shell command interactively",
    positionalArgs: ["sessionId", "command"],
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        sessionId: {
          type: "string",
          description: "Target session ID used to resolve working directory",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description:
            "Optional explicit working directory when session is not yet materialized",
        },
        command: { type: "string", description: "Shell command to execute" },
        appId: {
          type: "string",
          description:
            "Optional terminal application ID (defaults to user's configured terminal or first installed terminal)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const command = requireString(p, "command");
      const sessionId =
        typeof p.sessionId === "string" && p.sessionId.trim()
          ? p.sessionId.trim()
          : undefined;
      const explicitCwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const session = sessionId ? ctx.sessions.getSession(sessionId) : undefined;
      const cwd = session?.cwd ?? explicitCwd ?? process.cwd();
      const appId =
        typeof p.appId === "string" && p.appId.trim()
          ? p.appId.trim()
          : undefined;
      return ctx.openIn.openTerminalCommand({
        cwd,
        command,
        ...(appId ? { appId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "session.runPython",
    domain: "session",
    action: "runPython",
    kind: "command",
    description:
      "Run a quick Python snippet ($ / $$) using the eval kernel, optionally injecting output into session context",
    positionalArgs: ["sessionId", "code"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "code"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        code: { type: "string", description: "Python code to execute" },
        includeInContext: {
          type: "boolean",
          description: "True ($) to inject output into session context; false ($$) to keep local",
          default: true,
        },
        driverEpoch: DRIVER_EPOCH_SCHEMA,
      },
    },
    handler: async (p, caller) => {
      const sessionId = requireString(p, "sessionId");
      const code = requireString(p, "code");
      const includeInContext = p.includeInContext !== false;
      if (includeInContext) {
        assertSessionsDriverEpoch(ctx, [sessionId], p.driverEpoch, caller);
      }
      const session = ctx.sessions.getSession(sessionId);
      const cwd = session?.cwd ?? process.cwd();
      const started = Date.now();
      let evalProvider: ToolProvider | undefined;
      for (const prov of ctx.kernel.contributions.getAll<ToolProvider>(
        TOOL_EXTENSION_POINT,
      )) {
        const defs = await prov.listTools();
        if (defs.some((t) => t.name === "eval")) {
          evalProvider = prov;
          break;
        }
      }
      if (!evalProvider) {
        return {
          ok: false,
          code,
          output: "Python eval kernel is not registered",
          isError: true,
          durationMs: 0,
          includeInContext: false,
        };
      }
      const evalRes = await evalProvider.callTool(
        {
          id: `py_${Date.now()}`,
          name: "eval",
          arguments: { code, lang: "python" },
        },
        { cwd, metadata: { sessionId } },
      );
      const durationMs = Date.now() - started;
      const output = evalRes.content
        .map((c: { type: string; text?: string }) =>
          c.type === "text" ? (c.text ?? "") : JSON.stringify(c),
        )
        .join("\n")
        .trim();
      if (includeInContext && session) {
        await ctx.inbox.enqueue({
          sessionId,
          kind: "system.notice",
          sourceId: "composer.python",
          payload: {
            title: `$ ${code.split("\n")[0]?.slice(0, 60) ?? "python"}`,
            body: `Python (\`eval\` kernel, ${durationMs}ms):\n\n\`\`\`python\n${code}\n\`\`\`\n\nOutput:\n\`\`\`\n${output.slice(0, 8000) || "(no output)"}\n\`\`\``,
          },
        });
      }
      return {
        ok: !evalRes.isError,
        code,
        output,
        isError: evalRes.isError === true,
        durationMs,
        includeInContext,
      };
    },
  });

  ctx.commands.register({
    id: "session.note.get",
    domain: "session",
    action: "note.get",
    kind: "query",
    description: "Get the plain-text note attached to a session",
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
      const note = ctx.sessions.getSessionNote(sessionId);
      return { sessionId, note };
    },
  });

  ctx.commands.register({
    id: "session.note.set",
    domain: "session",
    action: "note.set",
    kind: "command",
    description: "Set or update the plain-text note (up to 500 chars) on a session",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId", "text"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        text: {
          type: "string",
          description: "Plain-text note body (1..500 characters)",
        },
        author: {
          type: "string",
          enum: ["user", "agent"],
          description: "Note author (defaults to user; agent cannot overwrite a user note)",
          default: "user",
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const text = requireString(p, "text");
      const rawAuthor = optionalString(p, "author");
      let author: "user" | "agent" = "user";
      if (rawAuthor !== undefined) {
        if (rawAuthor !== "user" && rawAuthor !== "agent") {
          throw new RpcParamError(`Invalid author "${rawAuthor}" (expected "user" or "agent")`);
        }
        author = rawAuthor;
      }
      return ctx.sessions.setSessionNote(sessionId, text, author);
    },
  });

  ctx.commands.register({
    id: "session.note.clear",
    domain: "session",
    action: "note.clear",
    kind: "command",
    description: "Clear the note attached to a session",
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
      return ctx.sessions.clearSessionNote(sessionId);
    },
  });

  ctx.commands.register({
    id: "session.note",
    domain: "session",
    action: "note",
    kind: "command",
    description: "View, set, or clear a session note (pass text to set, --clear to remove, or omit both to view)",
    positionalArgs: ["sessionId", "text"],
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Target session ID" },
        text: {
          type: "string",
          description: "Optional plain-text note to set (1..500 characters)",
        },
        clear: {
          type: "boolean",
          description: "Clear the existing note on the session",
          default: false,
        },
      },
    },
    handler: async (p) => {
      const sessionId = requireString(p, "sessionId");
      const clear = optionalBoolean(p, "clear") === true;
      const text = optionalString(p, "text");
      if (clear) {
        return ctx.sessions.clearSessionNote(sessionId);
      }
      if (text !== undefined) {
        return ctx.sessions.setSessionNote(sessionId, text, "user");
      }
      const note = ctx.sessions.getSessionNote(sessionId);
      return { sessionId, note };
    },
  });
}
