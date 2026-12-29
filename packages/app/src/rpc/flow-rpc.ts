import type { UserPromptDisplay } from "@mira/ui-api";
import { completeDirectoryPath } from "../session-recap-helpers.ts";
import { requireString } from "./params.ts";
import {
  parseSessionLaunchOptions,
  SESSION_LAUNCH_SCHEMA_PROPERTIES,
} from "../session-launch-options.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerFlowRpcCommands(ctx: RpcContext): void {
  // ---------------------------------------------------------------------------
  // E7: Prompt History (`prompt.history.search` / `prompt.history.import`)
  // CLI: `mira history search [query]` / `mira history import --from omp`
  // ---------------------------------------------------------------------------
  const searchHistoryInputSchema = {
    type: "object" as const,
    properties: {
      query: {
        type: "string" as const,
        description: "Optional substring query to filter prompt history",
      },
      cwd: {
        type: "string" as const,
        format: "local-path" as const,
        description: "Optional project directory to prioritize in results",
      },
      limit: {
        type: "integer" as const,
        description: "Maximum number of entries to return (default 50)",
        default: 50,
      },
      offset: {
        type: "integer" as const,
        description: "Result offset for pagination",
        default: 0,
      },
    },
  };

  const handleSearchHistory = async (p: Record<string, unknown>) => {
    const query = typeof p.query === "string" ? p.query : undefined;
    const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
    const limit =
      typeof p.limit === "number" && Number.isFinite(p.limit)
        ? p.limit
        : undefined;
    const offset =
      typeof p.offset === "number" && Number.isFinite(p.offset)
        ? p.offset
        : undefined;
    return ctx.promptHistory.search({ query, cwd, limit, offset });
  };

  const importHistoryInputSchema = {
    type: "object" as const,
    required: ["from"],
    properties: {
      from: {
        type: "string" as const,
        enum: ["omp"],
        description: "Source format to import from (e.g. omp)",
      },
      path: {
        type: "string" as const,
        format: "local-path" as const,
        description: "Optional custom path to the source SQLite database",
      },
    },
  };

  const handleImportHistory = async (p: Record<string, unknown>) => {
    const from = requireString(p, "from").toLowerCase();
    if (from !== "omp") {
      throw new RpcParamError(`Unsupported history import source "${from}"`);
    }
    const customPath = typeof p.path === "string" ? p.path : undefined;
    return ctx.promptHistory.importFromOmp(customPath);
  };

  ctx.commands.register({
    id: "prompt.history.search",
    domain: "prompt",
    action: "history.search",
    kind: "query",
    description: "Search persisted prompt input history (prioritizing current project)",
    positionalArgs: ["query"],
    inputSchema: searchHistoryInputSchema,
    outputSchema: { type: "array" },
    handler: handleSearchHistory,
  });

  ctx.commands.register({
    id: "history.search",
    domain: "history",
    action: "search",
    kind: "query",
    description: "Search persisted prompt input history (prioritizing current project)",
    positionalArgs: ["query"],
    inputSchema: searchHistoryInputSchema,
    outputSchema: { type: "array" },
    handler: handleSearchHistory,
  });

  ctx.commands.register({
    id: "prompt.history.import",
    domain: "prompt",
    action: "history.import",
    kind: "command",
    description: "Import prompt history from an external history database",
    inputSchema: importHistoryInputSchema,
    outputSchema: { type: "object" },
    handler: handleImportHistory,
  });

  ctx.commands.register({
    id: "history.import",
    domain: "history",
    action: "import",
    kind: "command",
    description: "Import prompt history from an external history database",
    inputSchema: importHistoryInputSchema,
    outputSchema: { type: "object" },
    handler: handleImportHistory,
  });

  ctx.commands.register({
    id: "prompt.complete",
    domain: "prompt",
    action: "complete",
    kind: "query",
    description: "Suggest the rest of the word being typed, learned locally from prompt history",
    positionalArgs: ["before"],
    inputSchema: {
      type: "object",
      required: ["before"],
      properties: {
        before: { type: "string", description: "Prompt text up to the caret" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p: Record<string, unknown>) =>
      ctx.composerCompletion.complete(requireString(p, "before")),
  });

  // ---------------------------------------------------------------------------
  // E6: Directory path completion for `/move <path>`
  // ---------------------------------------------------------------------------
  ctx.commands.register({
    id: "workspace.completePath",
    domain: "workspace",
    action: "completePath",
    kind: "query",
    description:
      "Complete directory paths for session migration (returns no sibling items when input is an exact existing directory)",
    positionalArgs: ["path"],
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Partial or full directory path",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Base directory for relative paths",
        },
        limit: {
          type: "integer",
          description: "Maximum number of suggestions",
          default: 30,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const query = typeof p.path === "string" ? p.path : "";
      const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit)
          ? p.limit
          : undefined;
      return completeDirectoryPath(query, cwd, { limit });
    },
  });

  // ---------------------------------------------------------------------------
  // E8: Core Slash Command helpers & Start-Work entrypoint (`commands.startPrompt`)
  // ---------------------------------------------------------------------------
  ctx.commands.register({
    id: "commands.expand",
    domain: "commands",
    action: "expand",
    kind: "query",
    description: "Expand a slash command prompt using the Core slash command registry",
    positionalArgs: ["text"],
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", description: "Raw slash command text" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace directory" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const text = requireString(p, "text");
      const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
      return ctx.slashCommands.expandSlashPrompt(text, cwd);
    },
  });

  ctx.commands.register({
    id: "commands.recordUsage",
    domain: "commands",
    action: "recordUsage",
    kind: "command",
    description: "Record usage of a slash command for frequency-based ordering",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Slash command name" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const name = requireString(p, "name");
      return ctx.slashCommands.recordUsage(name);
    },
  });

  ctx.commands.register({
    id: "commands.startPrompt",
    domain: "commands",
    action: "startPrompt",
    kind: "query",
    description: "Get the effective start-work prompt configured for a project",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Project working directory" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
      const prompt = ctx.slashCommands.getStartPrompt(cwd) ?? null;
      return {
        cwd: cwd ?? null,
        configured: prompt !== null,
        prompt,
      };
    },
  });

  ctx.commands.register({
    id: "commands.startWork",
    domain: "commands",
    action: "startWork",
    kind: "command",
    description: "Start work in a project using its configured commands.startPrompt",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Project working directory" },
        sessionId: {
          type: "string",
          description: "Optional existing session ID to send the start prompt to",
        },
        extraPrompt: {
          type: "string",
          description: "Optional extra instructions appended to the start prompt",
        },
        ...SESSION_LAUNCH_SCHEMA_PROPERTIES,
        wait: {
          type: "boolean",
          description: "Wait for the turn to complete before returning",
          default: false,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const configuredPrompt = ctx.slashCommands.getStartPrompt(cwd);
      const extra =
        typeof p.extraPrompt === "string" && p.extraPrompt.trim().length > 0
          ? p.extraPrompt.trim()
          : undefined;
      const baseText = configuredPrompt
        ? extra
          ? `${configuredPrompt}\n\n${extra}`
          : configuredPrompt
        : extra;

      if (!baseText) {
        throw new RpcParamError(
          'No "commands.startPrompt" is configured for this project and no extraPrompt was provided',
        );
      }
      const startSkill = await ctx.slashCommands.getStartSkillPrompt(cwd);
      const promptText = startSkill.prompt
        ? `${startSkill.prompt}\n\n${baseText}`
        : baseText;
      const display: UserPromptDisplay = {
        kind: "start-work",
        ...(startSkill.skill ? { skills: [startSkill.skill] } : {}),
        ...(configuredPrompt ? { instructions: configuredPrompt } : {}),
        ...(extra ? { extraPrompt: extra } : {}),
      };

      const existingSessionId =
        typeof p.sessionId === "string" && p.sessionId.trim().length > 0
          ? p.sessionId.trim()
          : undefined;
      const launch = parseSessionLaunchOptions(p);
      if (existingSessionId && Object.keys(launch).length > 0) {
        throw new RpcParamError(
          "Launch options (teamMode, rigor, shape) only apply to a new session, not to an existing one",
        );
      }
      const session = existingSessionId
        ? ctx.sessions.getSession(existingSessionId)
        : await ctx.sessions.createSession({
            cwd,
            leadGoverned: true,
            requireAvailableModel: true,
            preflightRouting: { enabled: true, context: promptText },
            ...launch,
          });
      if (!session) {
        throw new RpcParamError(`Session "${existingSessionId}" not found`);
      }

      await ctx.slashCommands.recordUsage("start");
      await ctx.promptHistory.recordPrompt(baseText, session.cwd);
      await ctx.sessions.ensureSessionModel(session.id);
      const turn = ctx.sessions.beginPrompt(
        session.id,
        { text: promptText },
        { display },
      );
      if (p.wait === true) {
        await turn;
        return { ok: true, sessionId: session.id, prompt: promptText };
      }
      void turn.catch(() => {});
      return { accepted: true, sessionId: session.id, prompt: promptText };
    },
  });
}
