import type { ModelRef } from "@mira/runtime-api";
import {
  TOOL_WRITE_PROCESSOR_POINT,
  type FileWriteProcessor,
} from "@mira/tool-api";
import type { WritableConfigScope } from "../config/index.ts";
import { listRegisteredUrlSchemes } from "../tools/internal-url.ts";
import type { LspWorkspaceService } from "../tools/lsp-service.ts";
import { listEffectiveReadInspectors } from "../tools/rich-read.ts";
import {
  RTK_SERVICE_NAME,
  RtkService,
} from "../tools/rtk-service.ts";
import type { WebSearchService } from "../tools/web-search-tool.ts";
import { optionalBoolean, optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseCliModelRef(raw: string): ModelRef | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    return {
      provider: trimmed.slice(0, slashIdx),
      id: trimmed.slice(slashIdx + 1),
    };
  }
  return { id: trimmed };
}

export function registerToolsRpcCommands(ctx: RpcContext): void {
  const getOrRegisterRtkService = (): RtkService => {
    const existing = ctx.kernel.services.tryGet<RtkService>(RTK_SERVICE_NAME);
    if (existing) return existing;
    const created = new RtkService({ kernel: ctx.kernel });
    ctx.kernel.services.register(RTK_SERVICE_NAME, created, "core");
    return created;
  };

  ctx.commands.register({
    id: "tools.list",
    domain: "tools",
    action: "list",
    kind: "query",
    description:
      "List effective agent tools, their source (core, runtime, mcp, plugin), and active variant for a session or model",
    inputSchema: {
      type: "object",
      properties: {
        session: {
          type: "string",
          description: "Optional session ID to inspect effective tools for",
        },
        sessionId: {
          type: "string",
          description: "Alias for session",
        },
        model: {
          type: "string",
          description:
            "Optional model ref (e.g. `deepseek/deepseek-chat` or `claude-sonnet-4-5`) to inspect adaptive tool variants",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace path",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: async (p) => {
      const sid =
        optionalString(p, "session") ?? optionalString(p, "sessionId");
      let cwd = optionalString(p, "cwd");
      let runtimeId: string | undefined;
      let model = optionalString(p, "model")
        ? parseCliModelRef(optionalString(p, "model")!)
        : undefined;

      if (sid) {
        const session = ctx.sessions.getSession(sid);
        if (session) {
          cwd = cwd ?? session.cwd;
          runtimeId = session.runtimeId;
          if (!model && session.model) {
            model = session.model;
          }
        }
      }
      const delivered = sid ? await ctx.sessions.listDeliveredTools(sid) : undefined;
      return ctx.capabilities.listEffectiveTools({
        ...(delivered ? { delivered } : {}),
        ...(cwd ? { cwd } : {}),
        ...(runtimeId ? { runtimeId } : {}),
        ...(model ? { model } : {}),
        ...(sid ? { sessionId: sid } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "tools.extensions",
    domain: "tools",
    action: "extensions",
    kind: "query",
    description:
      "List registered virtual URL schemes, rich-format read inspectors, post-write processors, and language servers",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace directory for resolving project-scoped LSP settings",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      const urlSchemes = listRegisteredUrlSchemes(ctx.kernel);
      const readInspectors = listEffectiveReadInspectors(ctx.kernel);
      const writeProcessors = ctx.kernel.contributions
        .getAll<FileWriteProcessor>(TOOL_WRITE_PROCESSOR_POINT)
        .map((proc) => ({
          id: proc.id,
          label: proc.label ?? proc.id,
          timeoutMs: proc.timeoutMs ?? 1_500,
          source: proc.id.startsWith("mira.core.") ? "core" : "plugin",
        }));
      const lspSvc = ctx.kernel.services.tryGet<LspWorkspaceService>("lsp");
      const lspServers = lspSvc ? await lspSvc.listServerStatuses(cwd) : [];
      const webSearchSvc =
        ctx.kernel.services.tryGet<WebSearchService>("webSearch");
      const webSearch = webSearchSvc
        ? await webSearchSvc.listProviderStatuses(cwd)
        : undefined;
      const rtkSvc = getOrRegisterRtkService();
      const rtk = await rtkSvc.getStatus({ cwd });

      return {
        urlSchemes,
        readInspectors,
        writeProcessors,
        lspServers,
        rtk,
        ...(webSearch ? { webSearch } : {}),
      };
    },
  });

  ctx.commands.register({
    id: "tools.search.providers",
    domain: "tools",
    action: "search.providers",
    aliases: ["web-search.providers", "webSearchProviders"],
    kind: "query",
    description:
      "List registered web search providers, their credential status, and active search configuration",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description:
            "Optional workspace path for resolving project-scoped web search settings",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      const svc = ctx.kernel.services.tryGet<WebSearchService>("webSearch");
      if (!svc) {
        return {
          effectiveProvider: "auto",
          keylessEnabled: true,
          timeoutSec: 45,
          providers: [],
        };
      }
      return await svc.listProviderStatuses(cwd);
    },
  });

  ctx.commands.register({
    id: "tools.search.query",
    domain: "tools",
    action: "search.query",
    aliases: ["web-search.query", "search"],
    kind: "query",
    description:
      "Execute a web search query through the configured search provider chain",
    positionalArgs: ["query"],
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Search query string (supports operators like site:, after:)",
        },
        provider: {
          type: "string",
          description: "Optional provider ID override (e.g. parallel, exa, tavily, brave)",
        },
        recency: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Optional recency filter",
        },
        limit: {
          type: "integer",
          description: "Maximum number of sources to return (1..20, default 10)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace path",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const query = requireString(p, "query");
      const provider = optionalString(p, "provider");
      const recency = optionalString(p, "recency");
      const rawLimit = p.limit;
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? rawLimit
          : undefined;
      const cwd = optionalString(p, "cwd");
      const svc = ctx.kernel.services.tryGet<WebSearchService>("webSearch");
      if (!svc) {
        throw new Error("WebSearchService is not registered");
      }
      const res = await svc.search(
        {
          query,
          ...(provider ? { provider } : {}),
          ...(recency ? { recency } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        cwd ? { cwd } : undefined,
      );
      const text =
        res.content[0]?.type === "text" ? res.content[0].text : "";
      const details = res.details?.webSearch;
      return {
        ok: !res.isError,
        ...(res.isError ? { error: text } : {}),
        text,
        ...(details ? { result: details } : {}),
      };
    },
  });

  ctx.commands.register({
    id: "tools.search.setKey",
    domain: "tools",
    action: "search.setKey",
    aliases: ["search.set-key", "web-search.set-key"],
    kind: "command",
    description:
      "Save an API key in the keychain for a web search provider (e.g. parallel, exa, tavily, brave, perplexity)",
    positionalArgs: ["provider", "apiKey"],
    inputSchema: {
      type: "object",
      required: ["provider", "apiKey"],
      properties: {
        provider: {
          type: "string",
          description: "Search provider ID (e.g. parallel, exa, tavily, brave, perplexity, searxng)",
        },
        apiKey: {
          type: "string",
          description: "API key to store in keychain",
        },
      },
    },
    handler: async (p) => {
      const providerId = requireString(p, "provider").trim().toLowerCase();
      const apiKey = requireString(p, "apiKey").trim();
      if (!apiKey) {
        throw new RpcParamError("API key must not be empty");
      }
      const svc = ctx.kernel.services.tryGet<WebSearchService>("webSearch");
      const provider = svc
        ?.listProviders()
        .find((item) => item.id.toLowerCase() === providerId);
      if (!provider) {
        throw new RpcParamError(
          `Unknown web search provider "${providerId}"`,
        );
      }
      if (!provider.secretKey) {
        throw new RpcParamError(
          `Provider "${provider.id}" does not use an API key`,
        );
      }
      await ctx.getSecrets().set(provider.secretKey, apiKey);
      svc?.clearCooldowns();
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "tools.webSearch.secrets",
        scope: "global",
        value: provider.id,
      });
      return {
        ok: true,
        provider: provider.id,
        secretKey: provider.secretKey,
        configured: true,
      };
    },
  });

  ctx.commands.register({
    id: "tools.search.clearKey",
    domain: "tools",
    action: "search.clearKey",
    aliases: ["search.clear-key", "web-search.clear-key"],
    kind: "command",
    description:
      "Remove the stored keychain API key for a web search provider",
    positionalArgs: ["provider"],
    inputSchema: {
      type: "object",
      required: ["provider"],
      properties: {
        provider: {
          type: "string",
          description: "Search provider ID",
        },
      },
    },
    handler: async (p) => {
      const providerId = requireString(p, "provider").trim().toLowerCase();
      const svc = ctx.kernel.services.tryGet<WebSearchService>("webSearch");
      const provider = svc
        ?.listProviders()
        .find((item) => item.id.toLowerCase() === providerId);
      if (!provider) {
        throw new RpcParamError(
          `Unknown web search provider "${providerId}"`,
        );
      }
      if (!provider.secretKey) {
        throw new RpcParamError(
          `Provider "${provider.id}" does not use an API key`,
        );
      }
      await ctx.getSecrets().delete(provider.secretKey);
      svc?.clearCooldowns();
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "tools.webSearch.secrets",
        scope: "global",
        value: null,
      });
      return {
        ok: true,
        provider: provider.id,
        secretKey: provider.secretKey,
        configured: false,
      };
    },
  });

  ctx.commands.register({
    id: "tools.disable",
    domain: "tools",
    action: "disable",
    kind: "command",
    description:
      "Disable a tool by name in global, project, or local scope",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Tool name to disable (e.g. web_search)",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope (default: global)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace path (required for project/local scope)",
        },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name").trim();
      const rawScope = optionalString(p, "scope");
      const scope: WritableConfigScope =
        rawScope === "project" || rawScope === "local" ? rawScope : "global";
      const cwd = optionalString(p, "cwd");

      if (scope === "global") {
        const store = ctx.getConfigStore();
        const updated = store.update((prev) => {
          const current = new Set(
            (prev.tools?.disabled ?? []).map((t) => t.trim()).filter(Boolean),
          );
          current.add(name);
          return {
            ...prev,
            tools: {
              ...prev.tools,
              disabled: Array.from(current),
            },
          };
        });
        const disabled = updated.tools?.disabled ?? [];
        ctx.kernel.events.emit("config.changed", { key: "tools.disabled" });
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "tools.disabled",
          scope: "global",
          value: disabled,
        });
        return {
          ok: true,
          name,
          enabled: false,
          scope,
          disabled,
        };
      }

      const effective = ctx.configService.getEffectiveConfig(cwd).tools.disabled;
      const next = Array.from(new Set([...effective, name]));
      ctx.configService.set("tools.disabled", next, { scope, cwd });
      ctx.kernel.events.emit("config.changed", { key: "tools.disabled" });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "tools.disabled",
        scope,
        value: next,
        ...(cwd ? { cwd } : {}),
      });
      return {
        ok: true,
        name,
        enabled: false,
        scope,
        disabled: next,
      };
    },
  });

  ctx.commands.register({
    id: "tools.enable",
    domain: "tools",
    action: "enable",
    kind: "command",
    description:
      "Re-enable a previously disabled tool in global, project, or local scope",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          description: "Tool name to enable",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description: "Target configuration scope (default: global)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace path (required for project/local scope)",
        },
      },
    },
    handler: (p) => {
      const name = requireString(p, "name").trim();
      const lower = name.toLowerCase();
      const rawScope = optionalString(p, "scope");
      const scope: WritableConfigScope =
        rawScope === "project" || rawScope === "local" ? rawScope : "global";
      const cwd = optionalString(p, "cwd");

      if (scope === "global") {
        const store = ctx.getConfigStore();
        const updated = store.update((prev) => {
          const next = (prev.tools?.disabled ?? []).filter(
            (t) => t.trim().toLowerCase() !== lower,
          );
          const { disabled: _old, ...otherToolFields } = prev.tools ?? {};
          const nextTools =
            next.length > 0
              ? { ...otherToolFields, disabled: next }
              : otherToolFields;
          if (Object.keys(nextTools).length === 0) {
            const { tools: _removed, ...rest } = prev;
            return rest;
          }
          return {
            ...prev,
            tools: nextTools,
          };
        });
        const disabled = updated.tools?.disabled ?? [];
        ctx.kernel.events.emit("config.changed", { key: "tools.disabled" });
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "tools.disabled",
          scope: "global",
          value: disabled,
        });
        return {
          ok: true,
          name,
          enabled: true,
          scope,
          disabled,
        };
      }

      const effective = ctx.configService.getEffectiveConfig(cwd).tools.disabled;
      const next = effective.filter((t) => t.trim().toLowerCase() !== lower);
      ctx.configService.set("tools.disabled", next, { scope, cwd });
      ctx.kernel.events.emit("config.changed", { key: "tools.disabled" });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "tools.disabled",
        scope,
        value: next,
        ...(cwd ? { cwd } : {}),
      });
      return {
        ok: true,
        name,
        enabled: true,
        scope,
        disabled: next,
      };
    },
  });

  ctx.commands.register({
    id: "tools.rtk.status",
    domain: "tools",
    action: "rtk.status",
    aliases: ["rtk"],
    kind: "query",
    description:
      "Inspect RTK shell output compaction status, installed version, and token savings summary",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description:
            "Optional workspace directory for resolving project-scoped settings and project savings",
        },
        refresh: {
          type: "boolean",
          description: "Bypass cached binary probe and gain statistics",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const cwd = optionalString(p, "cwd");
      const refresh = optionalBoolean(p, "refresh");
      const svc = getOrRegisterRtkService();
      return svc.getStatus({ cwd, refresh });
    },
  });

  ctx.commands.register({
    id: "tools.rtk.set",
    domain: "tools",
    action: "rtk.set",
    kind: "command",
    description:
      "Enable or disable RTK shell output compaction for agent bash commands",
    positionalArgs: ["enabled"],
    inputSchema: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: {
          description: "Enable or disable RTK (`on` | `off` | `true` | `false`)",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description:
            "Target config layer (defaults to `global`, or `local` for per-machine project override)",
        },
        cwd: {
          type: "string",
          format: "local-path",
          description:
            "Workspace path when targeting `project` or `local` scope",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const rawEnabled = p.enabled;
      let nextEnabled: boolean | undefined;
      if (typeof rawEnabled === "boolean") {
        nextEnabled = rawEnabled;
      } else if (typeof rawEnabled === "string") {
        const lower = rawEnabled.trim().toLowerCase();
        if (lower === "on" || lower === "true" || lower === "1") {
          nextEnabled = true;
        } else if (lower === "off" || lower === "false" || lower === "0") {
          nextEnabled = false;
        }
      }
      if (nextEnabled === undefined) {
        throw new RpcParamError(
          'Invalid "enabled" value: expected on | off | true | false',
        );
      }

      const rawScope = optionalString(p, "scope");
      const scope: WritableConfigScope =
        rawScope === "project" || rawScope === "local" ? rawScope : "global";
      const cwd = optionalString(p, "cwd");
      if (scope !== "global" && !cwd) {
        throw new RpcParamError(
          `Parameter "cwd" is required when scope is "${scope}"`,
        );
      }

      const result = ctx.configService.set("tools.bash.rtk", nextEnabled, {
        scope,
        cwd,
      });
      ctx.kernel.events.emit("config.changed", { key: "tools.bash.rtk" });
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: result.key,
        value: result.value,
        scope: result.scope,
        ...(cwd ? { cwd } : {}),
      });

      const svc = getOrRegisterRtkService();
      const status = await svc.getStatus({ cwd, refresh: true });
      return {
        ok: true,
        scope: result.scope,
        ...status,
      };
    },
  });
}
