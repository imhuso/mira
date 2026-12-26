import type { McpTransport } from "@mira/tool-api";
import { expandHomePath } from "../mira-config.ts";
import {
  isRecord,
  parseOptionalCwd,
  parseScopeParam,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerCapabilityRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "capability.summary",
    domain: "capability",
    action: "summary",
    kind: "query",
    description:
      "Summarize effective MCP servers, skills, context files, plugin tools, and trust status for a workspace",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => ctx.capabilities.getSummary(parseOptionalCwd(p.cwd)),
  });

  ctx.commands.register({
    id: "mcp.list",
    domain: "mcp",
    action: "list",
    kind: "query",
    description:
      "List configured MCP servers synthesized across global, project, and local scopes",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => ctx.capabilities.listMcpServers(parseOptionalCwd(p.cwd)),
  });

  ctx.commands.register({
    id: "mcp.add",
    domain: "mcp",
    action: "add",
    kind: "command",
    description:
      "Add an MCP server to global, project (.mira/config.yml), or local (.mira/config.local.yml) config",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name", "transport"],
      properties: {
        name: { type: "string", description: "Unique MCP server name" },
        transport: {
          type: "string",
          enum: ["stdio", "http"],
          description: 'MCP transport ("stdio" | "http")',
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Configuration scope (defaults to global)",
          default: "global",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path (required for project/local scope)",
        },
        command: {
          type: "string",
          description: "Executable command (required for stdio transport)",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Command arguments array for stdio transport",
        },
        url: {
          type: "string",
          description: "Endpoint URL (required for http transport)",
        },
        env: {
          type: "object",
          description: "Environment variable mapping for stdio transport",
        },
        headers: {
          type: "object",
          description: "HTTP headers mapping for http transport",
        },
        serverCwd: {
          type: "string",
          format: "local-path",
          description: "Optional working directory override for stdio server",
        },
        bearerToken: {
          type: "string",
          description: "Optional bearer token stored securely in keychain",
        },
      },
    },
    handler: async (p) => {
      const name = requireString(p, "name");
      const transportRaw = requireString(p, "transport");
      if (transportRaw !== "stdio" && transportRaw !== "http") {
        throw new RpcParamError(
          'Invalid "transport": expected "stdio" | "http"',
        );
      }
      const transport: McpTransport = transportRaw;
      const scope = parseScopeParam(p.scope, "global")!;
      const cwd = parseOptionalCwd(p.cwd);

      let args: string[] | undefined;
      if (Array.isArray(p.args)) {
        args = p.args.map((x) => String(x));
      } else if (typeof p.args === "string" && p.args.trim().length > 0) {
        args = p.args.trim().split(/\s+/);
      }

      const toStringMap = (raw: unknown, field: string) => {
        if (raw === undefined) return undefined;
        if (!isRecord(raw)) {
          throw new RpcParamError(`Parameter "${field}" must be an object`);
        }
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw)) {
          out[k] = String(v);
        }
        return out;
      };

      return ctx.capabilities.addMcpServer({
        name,
        transport,
        scope,
        ...(cwd ? { cwd } : {}),
        ...(typeof p.command === "string" ? { command: p.command } : {}),
        ...(args ? { args } : {}),
        ...(typeof p.url === "string" ? { url: p.url } : {}),
        ...(p.env !== undefined ? { env: toStringMap(p.env, "env") } : {}),
        ...(p.headers !== undefined
          ? { headers: toStringMap(p.headers, "headers") }
          : {}),
        ...(typeof p.serverCwd === "string"
          ? { serverCwd: p.serverCwd }
          : {}),
        ...(typeof p.bearerToken === "string"
          ? { bearerToken: p.bearerToken }
          : typeof p.apiKey === "string"
            ? { bearerToken: p.apiKey }
            : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.remove",
    domain: "mcp",
    action: "remove",
    kind: "command",
    description: "Remove an MCP server definition from the specified scope",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "MCP server name to remove" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope (defaults to global)",
          default: "global",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path (required for project/local scope)",
        },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const scope = parseScopeParam(p.scope, "global")!;
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.removeMcpServer({
        name,
        scope,
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.setEnabled",
    domain: "mcp",
    action: "setEnabled",
    kind: "command",
    description: "Enable or disable an MCP server in global, project, or local scope",
    inputSchema: {
      type: "object",
      required: ["name", "enabled"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        enabled: { type: "boolean", description: "Whether the server is enabled" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path",
        },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      if (typeof p.enabled !== "boolean") {
        throw new RpcParamError('Parameter "enabled" must be a boolean');
      }
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setMcpServerEnabled({
        name,
        enabled: p.enabled,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.enable",
    domain: "mcp",
    action: "enable",
    kind: "command",
    description: "Enable an MCP server",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setMcpServerEnabled({
        name,
        enabled: true,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.disable",
    domain: "mcp",
    action: "disable",
    kind: "command",
    description: "Disable an MCP server",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setMcpServerEnabled({
        name,
        enabled: false,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.setToolsEnabled",
    domain: "mcp",
    action: "setToolsEnabled",
    kind: "command",
    description:
      "Enable or disable one or more individual tools of an MCP server in global, project, or local scope",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name", "tools", "enabled"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        tools: {
          description: "Tool name(s) as an array or comma-separated string",
        },
        enabled: {
          type: "boolean",
          description: "Whether the specified tool(s) are enabled",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      if (typeof p.enabled !== "boolean") {
        throw new RpcParamError('Parameter "enabled" must be a boolean');
      }
      const rawTools = p.tools;
      const tools: string[] = Array.isArray(rawTools)
        ? rawTools
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter(Boolean)
        : typeof rawTools === "string"
          ? rawTools
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
          : [];
      if (tools.length === 0) {
        throw new RpcParamError(
          'Parameter "tools" must be a non-empty array or comma-separated string',
        );
      }
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setMcpToolsEnabled({
        name,
        tools,
        enabled: p.enabled,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.enableTool",
    domain: "mcp",
    action: "enableTool",
    kind: "command",
    description: "Enable an individual tool on an MCP server",
    positionalArgs: ["name", "tool"],
    inputSchema: {
      type: "object",
      required: ["name", "tool"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        tool: { type: "string", description: "Raw MCP tool name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const tool = requireString(p, "tool");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setMcpToolsEnabled({
        name,
        tools: [tool],
        enabled: true,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.disableTool",
    domain: "mcp",
    action: "disableTool",
    kind: "command",
    description: "Disable an individual tool on an MCP server",
    positionalArgs: ["name", "tool"],
    inputSchema: {
      type: "object",
      required: ["name", "tool"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        tool: { type: "string", description: "Raw MCP tool name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const tool = requireString(p, "tool");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setMcpToolsEnabled({
        name,
        tools: [tool],
        enabled: false,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.trust",
    domain: "mcp",
    action: "trust",
    kind: "command",
    description: "Approve and trust the current MCP configuration fingerprint for a workspace",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Workspace directory path to trust" },
      },
    },
    handler: (p) => {
      const cwd = expandHomePath(requireString(p, "cwd"));
      return ctx.capabilities.trustWorkspaceMcp(cwd);
    },
  });

  ctx.commands.register({
    id: "mcp.untrust",
    domain: "mcp",
    action: "untrust",
    kind: "command",
    description: "Revoke MCP trust for a workspace",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const cwd = expandHomePath(requireString(p, "cwd"));
      return ctx.capabilities.untrustWorkspaceMcp(cwd);
    },
  });

  ctx.commands.register({
    id: "mcp.probe",
    domain: "mcp",
    action: "probe",
    kind: "query",
    description:
      "Connect to an MCP server to inspect connection state, OAuth requirement, and available tools",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const name = requireString(p, "name");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.probeMcpServer({
        name,
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.login",
    domain: "mcp",
    action: "login",
    kind: "command",
    description:
      "Sign in to an OAuth-protected remote HTTP MCP server via browser authorization",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
        timeout: {
          type: "number",
          description: "Timeout in seconds (defaults to 300)",
        },
        openBrowser: {
          type: "boolean",
          description: "Open authorization URL in system browser (defaults to true)",
        },
        force: {
          type: "boolean",
          description: "Force a fresh browser OAuth authorization even if already signed in",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const name = requireString(p, "name");
      const cwd = parseOptionalCwd(p.cwd);
      const timeoutSec =
        typeof p.timeout === "number" && Number.isFinite(p.timeout) && p.timeout > 0
          ? p.timeout
          : undefined;
      const openBrowser =
        typeof p.openBrowser === "boolean" ? p.openBrowser : undefined;
      const force = typeof p.force === "boolean" ? p.force : undefined;
      return ctx.capabilities.loginMcpServer({
        name,
        ...(cwd ? { cwd } : {}),
        ...(timeoutSec ? { timeoutMs: Math.round(timeoutSec * 1000) } : {}),
        ...(openBrowser !== undefined ? { openBrowser } : {}),
        ...(force !== undefined ? { force } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "mcp.logout",
    domain: "mcp",
    action: "logout",
    kind: "command",
    description: "Remove stored OAuth credentials for an MCP server",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "MCP server name" },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const name = requireString(p, "name");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.logoutMcpServer({
        name,
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "skill.list",
    domain: "skill",
    action: "list",
    kind: "query",
    description: "List discovered and synthesized skills across all active sources",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => ctx.capabilities.listSkills(parseOptionalCwd(p.cwd)),
  });

  ctx.commands.register({
    id: "skill.get",
    domain: "skill",
    action: "get",
    kind: "query",
    description: "Read full SKILL.md Markdown documentation and metadata for a skill",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Skill name" },
        cwd: { type: "string", format: "local-path", description: "Optional workspace directory path" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const name = requireString(p, "name");
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.getSkillDetail({
        name,
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "skill.import",
    domain: "skill",
    action: "import",
    kind: "command",
    description: "Import a local folder containing SKILL.md into global or project skills",
    positionalArgs: ["sourcePath"],
    inputSchema: {
      type: "object",
      required: ["sourcePath"],
      properties: {
        sourcePath: {
          type: "string",
          format: "local-path",
          description: "Path to the skill folder or its SKILL.md file",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target skill directory scope (defaults to global)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path when scope is project or local",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const sourcePath = expandHomePath(requireString(p, "sourcePath"));
      const rawScope = p.scope;
      if (
        rawScope !== undefined &&
        rawScope !== "global" &&
        rawScope !== "project" &&
        rawScope !== "local"
      ) {
        throw new RpcParamError(
          'Invalid "scope": expected "global" | "project" | "local"',
        );
      }
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.importSkill({
        sourcePath,
        ...(rawScope ? { scope: rawScope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "context.list",
    domain: "context",
    action: "list",
    kind: "query",
    description:
      "List active global and project context files (AGENTS.md, CLAUDE.md), deduplicated/skipped entries, and discovered skill sources",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
        includeSubagentPreview: {
          type: "boolean",
          description: "Include a preview of context files injected into subagents",
          default: false,
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const cwd = parseOptionalCwd(p.cwd);
      const includeSubagentPreview =
        p.includeSubagentPreview === true || p["include-subagent-preview"] === true;
      return ctx.capabilities.getContextReport({
        ...(cwd ? { cwd } : {}),
        ...(includeSubagentPreview ? { includeSubagentPreview } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "context.globalPrompt.get",
    domain: "context",
    action: "globalPrompt.get",
    kind: "query",
    description: "Read the global instructions file (~/.mira/AGENTS.md) and its enabled state",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.capabilities.getGlobalPrompt(),
  });

  ctx.commands.register({
    id: "context.globalPrompt.set",
    domain: "context",
    action: "globalPrompt.set",
    kind: "command",
    description: "Update the global instructions file (~/.mira/AGENTS.md)",
    positionalArgs: ["content"],
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: {
          type: "string",
          description: "Markdown content for ~/.mira/AGENTS.md",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      if (typeof p.content !== "string") {
        throw new RpcParamError('Parameter "content" must be a string');
      }
      return ctx.capabilities.setGlobalPrompt(p.content);
    },
  });

  ctx.commands.register({
    id: "skill.setEnabled",
    domain: "skill",
    action: "setEnabled",
    kind: "command",
    description: "Enable or disable a skill in global, project, or local scope",
    inputSchema: {
      type: "object",
      required: ["name", "enabled"],
      properties: {
        name: { type: "string", description: "Skill name" },
        enabled: { type: "boolean", description: "Whether the skill is enabled" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      if (typeof p.enabled !== "boolean") {
        throw new RpcParamError('Parameter "enabled" must be a boolean');
      }
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setSkillEnabled({
        name,
        enabled: p.enabled,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "skill.enable",
    domain: "skill",
    action: "enable",
    kind: "command",
    description: "Enable a skill",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Skill name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setSkillEnabled({
        name,
        enabled: true,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "skill.disable",
    domain: "skill",
    action: "disable",
    kind: "command",
    description: "Disable a skill",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Skill name" },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope",
        },
        cwd: { type: "string", format: "local-path", description: "Workspace directory path" },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setSkillEnabled({
        name,
        enabled: false,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "rules.list",
    domain: "rules",
    action: "list",
    kind: "query",
    description:
      "List configured manual rule directories and discovered rule documents (not auto-injected into context)",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => ctx.capabilities.listRules(parseOptionalCwd(p.cwd)),
  });

  ctx.commands.register({
    id: "rules.setDirs",
    domain: "rules",
    action: "setDirs",
    kind: "command",
    description:
      "Set configured directories containing manual project rule documents",
    inputSchema: {
      type: "object",
      required: ["dirs"],
      properties: {
        dirs: {
          type: "array",
          items: { type: "string" },
          description:
            "Directory paths (relative to workspace or absolute) containing rule documents",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope (defaults to project)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path",
        },
      },
    },
    handler: (p) => {
      if (!Array.isArray(p.dirs)) {
        throw new RpcParamError('Parameter "dirs" must be an array of strings');
      }
      const dirs = p.dirs.map((d) => String(d));
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.setRuleDirs({
        dirs,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "rules.addDir",
    domain: "rules",
    action: "addDir",
    kind: "command",
    description: "Add a directory containing manual project rule documents",
    positionalArgs: ["dir"],
    inputSchema: {
      type: "object",
      required: ["dir"],
      properties: {
        dir: {
          type: "string",
          description: "Rule directory path (relative to workspace or absolute)",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope (defaults to project)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path",
        },
      },
    },
    handler: (p) => {
      const dir = requireString(p, "dir");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.addRuleDir({
        dir,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "rules.removeDir",
    domain: "rules",
    action: "removeDir",
    kind: "command",
    description: "Remove a configured manual project rule directory",
    positionalArgs: ["dir"],
    inputSchema: {
      type: "object",
      required: ["dir"],
      properties: {
        dir: {
          type: "string",
          description: "Rule directory path to remove",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope (defaults to project)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path",
        },
      },
    },
    handler: (p) => {
      const dir = requireString(p, "dir");
      const scope = parseScopeParam(p.scope);
      const cwd = parseOptionalCwd(p.cwd);
      return ctx.capabilities.removeRuleDir({
        dir,
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });
}
