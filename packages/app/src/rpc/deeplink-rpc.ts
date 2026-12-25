import type {
  PluginNavigateTarget,
  SessionInspectorTargetTab,
  UiNavigateSource,
} from "@mira/ui-api";
import { DeepLinkError } from "../deeplink-service.ts";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const VALID_SOURCES: readonly UiNavigateSource[] = [
  "deeplink",
  "http",
  "cli",
  "shell",
  "ui",
];

function parseOptionalInt(
  raw: unknown,
  field: string,
  minValue: number,
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < minValue) {
    throw new RpcParamError(
      `Parameter "${field}" must be an integer >= ${minValue}`,
    );
  }
  return raw;
}

function parseNavigateTargetFromParams(
  p: Readonly<Record<string, unknown>>,
): PluginNavigateTarget {
  const kind = requireString(p, "kind");
  switch (kind) {
    case "session": {
      const sessionId = requireString(p, "sessionId");
      const cwd = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const turn = parseOptionalInt(p.turn, "turn", 0);
      let tab: SessionInspectorTargetTab | undefined;
      if (p.tab !== undefined) {
        if (p.tab !== "review" && p.tab !== "overview") {
          throw new RpcParamError(
            'Parameter "tab" must be "review" or "overview"',
          );
        }
        tab = p.tab;
      }
      const file =
        typeof p.file === "string" && p.file.trim() ? p.file.trim() : undefined;
      const line = parseOptionalInt(p.line, "line", 1);
      const endLine = parseOptionalInt(p.endLine, "endLine", 1);
      if ((line !== undefined || endLine !== undefined) && !file) {
        throw new RpcParamError(
          'Parameters "line" and "endLine" require "file" to be set',
        );
      }
      return {
        kind: "session",
        sessionId,
        ...(cwd ? { cwd } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(tab ? { tab } : {}),
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      };
    }
    case "workspace": {
      return {
        kind: "workspace",
        cwd: requireString(p, "cwd"),
      };
    }
    case "new-session": {
      const cwd = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const prompt = typeof p.prompt === "string" && p.prompt ? p.prompt : undefined;
      const title =
        typeof p.title === "string" && p.title.trim() ? p.title.trim() : undefined;
      return {
        kind: "new-session",
        ...(cwd ? { cwd } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(title ? { title } : {}),
      };
    }
    case "page": {
      const pageId = requireString(p, "pageId");
      const itemId =
        typeof p.itemId === "string" && p.itemId.trim()
          ? p.itemId.trim()
          : undefined;
      const filter = typeof p.filter === "string" && p.filter ? p.filter : undefined;
      const cwd = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return {
        kind: "page",
        pageId,
        ...(itemId ? { itemId } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }
    case "plugin-settings": {
      return {
        kind: "plugin-settings",
        pluginId: requireString(p, "pluginId"),
      };
    }
    case "settings": {
      const section =
        typeof p.section === "string" && p.section.trim()
          ? p.section.trim()
          : undefined;
      return {
        kind: "settings",
        ...(section ? { section } : {}),
      };
    }
    case "url": {
      return {
        kind: "url",
        url: requireString(p, "url"),
      };
    }
    default:
      throw new RpcParamError(
        `Invalid target kind "${kind}": expected "session" | "workspace" | "new-session" | "page" | "plugin-settings" | "settings" | "url"`,
      );
  }
}

export function registerDeepLinkRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "deeplink.build",
    domain: "deeplink",
    action: "build",
    kind: "query",
    description:
      "Build a canonical mira:// deep link (and signed local openUrl when Core server is active) for a navigation target",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: {
          type: "string",
          enum: [
            "session",
            "workspace",
            "new-session",
            "page",
            "plugin-settings",
            "settings",
            "url",
          ],
          description: "Navigation target kind",
        },
        sessionId: { type: "string", description: "Session ID (when kind=session)" },
        cwd: { type: "string", format: "local-path", description: "Workspace path" },
        turn: {
          type: "integer",
          description: "0-based user turn index to focus (when kind=session)",
        },
        tab: {
          type: "string",
          enum: ["review", "overview"],
          description: "Right inspector tab to open (when kind=session)",
        },
        file: {
          type: "string",
          description: "File path to open in the right viewer (when kind=session)",
        },
        line: {
          type: "integer",
          description: "1-based start line (requires file)",
        },
        endLine: {
          type: "integer",
          description: "1-based end line (requires file)",
        },
        prompt: {
          type: "string",
          description: "Draft prompt pre-fill text (when kind=new-session; never auto-submitted)",
        },
        title: { type: "string", description: "Optional draft title" },
        pageId: { type: "string", description: "Plugin page ID (when kind=page)" },
        itemId: { type: "string", description: "Item ID to select (when kind=page)" },
        filter: { type: "string", description: "Filter query (when kind=page)" },
        pluginId: {
          type: "string",
          description: "Plugin ID (when kind=plugin-settings)",
        },
        section: {
          type: "string",
          description: "Settings tab section (when kind=settings)",
        },
        url: {
          type: "string",
          description: "External http(s)/mailto URL (when kind=url)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      try {
        const target = parseNavigateTargetFromParams(p);
        return ctx.deeplinks.build(target);
      } catch (err) {
        if (err instanceof DeepLinkError) {
          throw new RpcParamError(err.message);
        }
        throw err;
      }
    },
  });

  ctx.commands.register({
    id: "deeplink.parse",
    domain: "deeplink",
    action: "parse",
    kind: "query",
    description:
      "Parse and validate a mira:// URI (or session ID shorthand) into a structured navigation target without triggering UI navigation",
    positionalArgs: ["uri"],
    inputSchema: {
      type: "object",
      required: ["uri"],
      properties: {
        uri: {
          type: "string",
          description: "mira:// deep link, /open/... URL, or session ID shorthand",
        },
        allowShorthand: {
          type: "boolean",
          description: "Allow bare or #-prefixed session IDs (default true)",
          default: true,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const uri = requireString(p, "uri");
      try {
        return await ctx.deeplinks.resolve(uri, {
          allowShorthand: p.allowShorthand !== false,
        });
      } catch (err) {
        if (err instanceof DeepLinkError) {
          throw new RpcParamError(err.message);
        }
        throw err;
      }
    },
  });

  ctx.commands.register({
    id: "deeplink.open",
    domain: "deeplink",
    action: "open",
    kind: "command",
    description:
      "Resolve a mira:// deep link (or session ID shorthand) and navigate the connected Mira desktop window to that target",
    positionalArgs: ["uri"],
    inputSchema: {
      type: "object",
      required: ["uri"],
      properties: {
        uri: {
          type: "string",
          description: "mira:// deep link, /open/... URL, or session ID shorthand",
        },
        source: {
          type: "string",
          enum: VALID_SOURCES,
          description: "Origin of the navigation request",
        },
        allowShorthand: {
          type: "boolean",
          description: "Allow bare or #-prefixed session IDs (default true)",
          default: true,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const uri = requireString(p, "uri");
      let source: UiNavigateSource = "cli";
      if (typeof p.source === "string") {
        if (!(VALID_SOURCES as readonly string[]).includes(p.source)) {
          throw new RpcParamError(
            `Invalid "source": expected ${VALID_SOURCES.map((s) => `"${s}"`).join(" | ")}`,
          );
        }
        source = p.source as UiNavigateSource;
      }
      try {
        return await ctx.deeplinks.open(uri, {
          source,
          allowShorthand: p.allowShorthand !== false,
        });
      } catch (err) {
        if (err instanceof DeepLinkError) {
          throw new RpcParamError(err.message);
        }
        throw err;
      }
    },
  });
}
