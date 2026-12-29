import type { ModelInfo, ModelTier } from "@mira/model-api";
import type { ThinkingLevel } from "@mira/runtime-api";
import {
  isValidThinkingLevel,
  VALID_THINKING_LEVELS,
} from "../mira-config.ts";
import { parseModelRedirectTo } from "../model-redirects.ts";
import { AppError } from "../session-service.ts";
import {
  parseModelHealthTarget,
  type ParsedModelHealthTarget,
} from "../model-health.ts";
import { probeModel, recheckProviderHealth } from "../model-health-recheck.ts";
import { parseDurationStringMs } from "../rate-limit-retry.ts";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerModelRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "runtime.models",
    domain: "runtime",
    action: "models",
    kind: "query",
    description: "List available models from the active agent runtime",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.sessions.listModels(),
  });

  ctx.commands.register({
    id: "model.list",
    domain: "model",
    action: "list",
    kind: "query",
    description: "List models across all providers (truth source: runtime)",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description: "Filter models by provider ID",
        },
        runtimeId: {
          type: "string",
          description: "Filter models compatible with a specific runtime ID",
        },
        includeUnavailable: {
          type: "boolean",
          description: "Include unavailable/offline/unsupported models",
          default: true,
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) =>
      ctx.models.listModels({
        ...(typeof p.provider === "string" && p.provider.length > 0
          ? { provider: p.provider }
          : {}),
        ...(typeof p.runtimeId === "string" && p.runtimeId.length > 0
          ? { runtimeId: p.runtimeId }
          : {}),
        ...(typeof p.includeUnavailable === "boolean"
          ? { includeUnavailable: p.includeUnavailable }
          : {}),
      }),
  });

  ctx.commands.register({
    id: "model.apis",
    domain: "model",
    action: "apis",
    kind: "query",
    description: "List model protocol APIs supported by the active runtime",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.models.supportedApis(),
  });

  ctx.commands.register({
    id: "model.provider.list",
    domain: "model",
    action: "provider.list",
    kind: "query",
    description: "List all configured and discovered model providers",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.models.listProviders(),
  });

  ctx.commands.register({
    id: "model.provider.add",
    domain: "model",
    action: "provider.add",
    kind: "command",
    description: "Add a manual model provider (stores key in keychain as secret://<id>)",
    inputSchema: {
      type: "object",
      required: ["api", "baseUrl"],
      properties: {
        id: {
          type: "string",
          description: "Unique provider ID (defaults to host from baseUrl)",
        },
        label: { type: "string", description: "Display label" },
        api: {
          type: "string",
          description: "Protocol name from runtime supportedApis()",
        },
        baseUrl: { type: "string", description: "Provider API base URL" },
        apiKey: {
          type: "string",
          description: "API key (stored in keychain; prefer --key-stdin in CLI)",
        },
        models: {
          type: "array",
          description: "Optional static model entries",
        },
      },
    },
    handler: async (p) => {
      const api = requireString(p, "api");
      const baseUrl = requireString(p, "baseUrl");
      let id = typeof p.id === "string" ? p.id.trim() : "";
      if (!id) {
        try {
          id = new URL(baseUrl).hostname.replace(/[^a-zA-Z0-9_-]+/g, "-");
        } catch {
          throw new RpcParamError('Missing "id" and could not derive one from "baseUrl"');
        }
      }
      return ctx.models.addManualProvider({
        id,
        ...(typeof p.label === "string" && p.label.trim().length > 0
          ? { label: p.label.trim() }
          : {}),
        api,
        baseUrl,
        ...(typeof p.apiKey === "string" ? { apiKey: p.apiKey } : {}),
        ...(Array.isArray(p.models) ? { models: p.models as ModelInfo[] } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.provider.update",
    domain: "model",
    action: "provider.update",
    kind: "command",
    description: "Update a manual model provider or toggle provider enabled state",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider ID" },
        label: { type: "string", description: "Display label" },
        api: { type: "string", description: "Protocol name" },
        baseUrl: { type: "string", description: "Provider API base URL" },
        apiKey: { type: "string", description: "Replacement API key" },
        enabled: { type: "boolean", description: "Enable or disable provider" },
        models: { type: "array", description: "Static model list" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      return ctx.models.updateManualProvider({
        id,
        ...(typeof p.label === "string" ? { label: p.label } : {}),
        ...(typeof p.api === "string" ? { api: p.api } : {}),
        ...(typeof p.baseUrl === "string" ? { baseUrl: p.baseUrl } : {}),
        ...(typeof p.apiKey === "string" ? { apiKey: p.apiKey } : {}),
        ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
        ...(Array.isArray(p.models) ? { models: p.models as ModelInfo[] } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.update",
    domain: "model",
    action: "update",
    kind: "command",
    description:
      "Set the context window or thinking levels of a model from a manually added provider",
    positionalArgs: ["ref"],
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: { type: "string", description: "provider/model" },
        contextWindow: {
          type: "integer",
          description: "Context window in tokens (0 restores automatic)",
        },
        reasoningLevels: {
          type: "array",
          items: { type: "string" },
          description:
            "Thinking levels, comma separated: off,minimal,low,medium,high,xhigh,max (empty restores automatic)",
        },
      },
    },
    handler: (p) =>
      ctx.models.updateModel({
        ref: requireString(p, "ref"),
        ...(typeof p.contextWindow === "number"
          ? { contextWindow: p.contextWindow }
          : {}),
        ...(Array.isArray(p.reasoningLevels)
          ? { reasoningLevels: p.reasoningLevels.map(String) }
          : {}),
      }),
  });

  ctx.commands.register({
    id: "model.provider.remove",
    domain: "model",
    action: "provider.remove",
    kind: "command",
    description: "Remove a manual model provider and delete its stored key",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider ID to remove" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      return ctx.models.removeManualProvider(id);
    },
  });

  ctx.commands.register({
    id: "model.provider.catalog",
    domain: "model",
    action: "provider.catalog",
    kind: "query",
    description:
      "List all addable runtime-builtin and plugin model providers with their attachment state",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.models.catalogProviders(),
  });

  ctx.commands.register({
    id: "model.provider.attach",
    domain: "model",
    action: "provider.attach",
    kind: "command",
    description:
      "Add a runtime-builtin or plugin model provider to models.addedProviders",
    positionalArgs: ["key"],
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: {
          type: "string",
          description:
            "Provider key (e.g. runtime:pi/anthropic or plugin provider id like magpie)",
        },
        apiKey: {
          type: "string",
          description:
            "Optional API key to store in the runtime's builtin credential store (prefer --key-stdin in CLI)",
        },
      },
    },
    handler: (p) => {
      const key = requireString(p, "key");
      return ctx.models.attachProvider({
        key,
        ...(typeof p.apiKey === "string" ? { apiKey: p.apiKey } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.provider.detach",
    domain: "model",
    action: "provider.detach",
    kind: "command",
    description:
      "Remove a runtime-builtin or plugin model provider from models.addedProviders",
    positionalArgs: ["key"],
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: {
          type: "string",
          description: "Provider key to detach (e.g. runtime:pi/anthropic or magpie)",
        },
      },
    },
    handler: (p) => {
      const key = requireString(p, "key");
      return ctx.models.detachProvider({ key });
    },
  });

  ctx.commands.register({
    id: "model.provider.setEnabled",
    domain: "model",
    action: "provider.setEnabled",
    kind: "command",
    description: "Enable or disable a model provider",
    inputSchema: {
      type: "object",
      required: ["id", "enabled"],
      properties: {
        id: { type: "string", description: "Provider ID" },
        enabled: { type: "boolean", description: "Whether the provider is enabled" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      if (typeof p.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      ctx.models.setProviderEnabled(id, p.enabled);
      return { ok: true };
    },
  });

  ctx.commands.register({
    id: "model.provider.enable",
    domain: "model",
    action: "provider.enable",
    kind: "command",
    description: "Enable a model provider",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider ID to enable" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      ctx.models.setProviderEnabled(id, true);
      return { ok: true };
    },
  });

  ctx.commands.register({
    id: "model.provider.disable",
    domain: "model",
    action: "provider.disable",
    kind: "command",
    description: "Disable a model provider",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider ID to disable" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      ctx.models.setProviderEnabled(id, false);
      return { ok: true };
    },
  });

  ctx.commands.register({
    id: "model.setEnabled",
    domain: "model",
    action: "setEnabled",
    kind: "command",
    description: "Enable or disable a single model while keeping its provider enabled",
    inputSchema: {
      type: "object",
      required: ["ref", "enabled"],
      properties: {
        ref: {
          type: "string",
          description: "Model reference (provider/model)",
        },
        enabled: {
          type: "boolean",
          description: "Whether the model is enabled",
        },
      },
    },
    handler: (p) => {
      const ref = requireString(p, "ref");
      if (typeof p.enabled !== "boolean") {
        throw new Error("enabled must be a boolean");
      }
      ctx.models.setModelEnabled(ref, p.enabled);
      return { ok: true, ref, enabled: p.enabled };
    },
  });

  ctx.commands.register({
    id: "model.enable",
    domain: "model",
    action: "enable",
    kind: "command",
    description: "Enable a single model",
    positionalArgs: ["ref"],
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: {
          type: "string",
          description: "Model reference to enable (provider/model)",
        },
      },
    },
    handler: (p) => {
      const ref = requireString(p, "ref");
      ctx.models.setModelEnabled(ref, true);
      return { ok: true, ref, enabled: true };
    },
  });

  ctx.commands.register({
    id: "model.disable",
    domain: "model",
    action: "disable",
    kind: "command",
    description: "Disable a single model",
    positionalArgs: ["ref"],
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: {
        ref: {
          type: "string",
          description: "Model reference to disable (provider/model)",
        },
      },
    },
    handler: (p) => {
      const ref = requireString(p, "ref");
      ctx.models.setModelEnabled(ref, false);
      return { ok: true, ref, enabled: false };
    },
  });

  ctx.commands.register({
    id: "model.provider.login",
    domain: "model",
    action: "provider.login",
    kind: "command",
    description:
      "Sign in to a runtime model provider through its account (subscription) flow",
    positionalArgs: ["providerId"],
    inputSchema: {
      type: "object",
      required: ["providerId"],
      properties: {
        providerId: { type: "string", description: "Runtime provider ID" },
        openBrowser: {
          type: "boolean",
          description: "Open the authorization URL in the system browser",
          default: true,
        },
        timeoutMs: {
          type: "number",
          description: "Sign-in timeout in milliseconds (default 10 minutes)",
        },
      },
    },
    handler: (p) => {
      const providerId = requireString(p, "providerId");
      return ctx.models.loginProvider({
        providerId,
        ...(typeof p.openBrowser === "boolean"
          ? { openBrowser: p.openBrowser }
          : {}),
        ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.provider.loginCancel",
    domain: "model",
    action: "provider.loginCancel",
    aliases: ["provider.login-cancel", "provider.cancel-login"],
    kind: "command",
    description:
      "Cancel an in-flight account sign-in for a runtime model provider",
    positionalArgs: ["providerId"],
    inputSchema: {
      type: "object",
      required: ["providerId"],
      properties: {
        providerId: { type: "string", description: "Runtime provider ID" },
      },
    },
    handler: (p) => {
      const providerId = requireString(p, "providerId");
      return ctx.models.cancelLoginProvider(providerId);
    },
  });

  ctx.commands.register({
    id: "model.provider.logout",
    domain: "model",
    action: "provider.logout",
    kind: "command",
    description: "Sign out of a runtime model provider and remove its stored credential",
    positionalArgs: ["providerId"],
    inputSchema: {
      type: "object",
      required: ["providerId"],
      properties: {
        providerId: { type: "string", description: "Runtime provider ID" },
      },
    },
    handler: (p) => {
      const providerId = requireString(p, "providerId");
      return ctx.models.logoutProvider(providerId);
    },
  });

  ctx.commands.register({
    id: "model.provider.test",
    domain: "model",
    action: "provider.test",
    kind: "command",
    description: "Test connectivity and authentication for a model provider",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider ID to test" },
      },
    },
    handler: (p) => {
      const id = requireString(p, "id");
      return ctx.models.testProvider(id);
    },
  });

  ctx.commands.register({
    id: "model.provider.refresh",
    domain: "model",
    action: "provider.refresh",
    kind: "command",
    description:
      "Refresh a provider's dynamic model list and runtime registration, and re-check quota and availability when it is cooling down",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider ID to refresh" },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const result = await ctx.models.refreshProvider(id);
      if (!result.ok) {
        const reason = result.error ?? result.status;
        throw new AppError(
          "MODEL_PROVIDER_REFRESH_FAILED",
          -32007,
          `Failed to refresh model provider "${id}": ${reason}`,
          {
            providerId: id,
            status: result.status,
            ...(result.error ? { error: result.error } : {}),
          },
        );
      }
      const health = await recheckProviderHealth(ctx.kernel, ctx.models, id);
      return health ? { ...result, health } : result;
    },
  });

  ctx.commands.register({
    id: "model.provider.validate",
    domain: "model",
    action: "provider.validate",
    kind: "command",
    description: "Validate provider endpoint and credentials without saving",
    inputSchema: {
      type: "object",
      required: ["api", "baseUrl"],
      properties: {
        api: { type: "string", description: "Protocol API (e.g. openai-completions)" },
        baseUrl: { type: "string", description: "Provider base URL" },
        apiKey: { type: "string", description: "Optional API key" },
      },
    },
    handler: (p) => {
      const api = requireString(p, "api");
      const baseUrl = requireString(p, "baseUrl");
      return ctx.models.validateProvider({
        api,
        baseUrl,
        ...(typeof p.apiKey === "string" ? { apiKey: p.apiKey } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.tier.list",
    domain: "model",
    action: "tier.list",
    kind: "query",
    description: "List model tier mappings (fast/default/strong) and recent models",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace path for layered tier overrides",
        },
      },
    },
    handler: async (p) => {
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const [tiers, leadCandidates] = await Promise.all([
        ctx.models.getTiers(cwd),
        ctx.models.getLeadCandidates(cwd),
      ]);
      return {
        tiers,
        leadCandidates,
        recentModels: ctx.models.getRecentModels(),
      };
    },
  });

  ctx.commands.register({
    id: "model.tier.set",
    domain: "model",
    action: "tier.set",
    kind: "command",
    description: "Map a model tier (fast/default/strong) to a provider/model[:level] reference",
    positionalArgs: ["tier", "model"],
    inputSchema: {
      type: "object",
      required: ["tier", "model"],
      properties: {
        tier: {
          type: "string",
          enum: ["fast", "default", "strong"],
          description: "Target model tier",
        },
        model: {
          type: "string",
          description: 'Model reference "provider/model[:level]" (or "" to clear)',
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
      const tier = requireString(p, "tier") as ModelTier;
      const model = typeof p.model === "string" ? p.model : "";
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return ctx.models.setTier(tier, model.length > 0 ? model : null, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.reasoning.set",
    domain: "model",
    action: "reasoning.set",
    aliases: ["effort.set"],
    kind: "command",
    description: "Set preferred thinking effort level for a specific model (or pass empty string to clear)",
    positionalArgs: ["model", "level"],
    inputSchema: {
      type: "object",
      required: ["model", "level"],
      properties: {
        model: {
          type: "string",
          description: 'Model reference "provider/model"',
        },
        level: {
          type: "string",
          description:
            'Thinking effort level (none | off | minimal | low | medium | high | xhigh | max, or "" to clear)',
        },
      },
    },
    handler: async (p) => {
      const modelKey = requireString(p, "model").trim();
      const rawLevel =
        typeof p.level === "string" ? p.level.trim().toLowerCase() : "";
      if (rawLevel !== "" && !isValidThinkingLevel(rawLevel)) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid thinking level "${String(p.level)}": expected ${VALID_THINKING_LEVELS.join(" | ")}`,
          { model: modelKey, level: p.level },
        );
      }
      const store = ctx.getConfigStore();
      const updated = store.update((cur) => {
        const nextMap: Record<string, ThinkingLevel> = {
          ...(cur.models?.reasoningLevels ?? {}),
        };
        if (rawLevel === "") {
          delete nextMap[modelKey];
        } else {
          nextMap[modelKey] = rawLevel;
        }
        return {
          ...cur,
          models: {
            ...cur.models,
            reasoningLevels:
              Object.keys(nextMap).length > 0 ? nextMap : undefined,
          },
        };
      });
      await ctx.sessions.syncThinkingPreferences();
      const mapSnapshot = updated.models?.reasoningLevels ?? {};
      ctx.kernel.events.emit("config.updated", {
        ok: true,
        key: "reasoningLevels",
        value: mapSnapshot,
      });
      return {
        ok: true,
        model: modelKey,
        level: rawLevel || null,
        reasoningLevels: mapSnapshot,
      };
    },
  });

  ctx.commands.register({
    id: "model.role.list",
    domain: "model",
    action: "role.list",
    kind: "query",
    description: "List configured and built-in model roles (e.g. fast, default, strong, smol, custom)",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Optional workspace path for layered config" },
      },
    },
    handler: async (p) => {
      const cwd = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return {
        roles: await ctx.models.listModelRoles(cwd),
      };
    },
  });

  ctx.commands.register({
    id: "model.role.set",
    domain: "model",
    action: "role.set",
    kind: "command",
    description: "Create or update a named model role (provider/model[:thinkingLevel])",
    positionalArgs: ["name", "model"],
    inputSchema: {
      type: "object",
      required: ["name", "model"],
      properties: {
        name: { type: "string", description: "Model role name (e.g. frontend, smol, vision)" },
        model: {
          type: "string",
          description: 'Model reference "provider/model" or "provider/model:level"',
        },
        label: { type: "string", description: "Optional human-readable display label" },
        fallbacks: {
          type: "array",
          items: { type: "string" },
          description:
            'Backup models tried in order when this role\'s model fails, e.g. \'["provider/model","provider/model:high"]\'. [] clears the list; omit to keep it',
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
      const name = requireString(p, "name");
      const model = requireString(p, "model");
      const label = typeof p.label === "string" ? p.label : undefined;
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const fallbacks = parseStringListParam(p.fallbacks, "fallbacks");
      const roles = await ctx.models.setModelRole(name, model, label, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
        ...(fallbacks ? { fallbacks } : {}),
      });
      return {
        ok: true,
        name,
        model,
        ...(label ? { label } : {}),
        ...(scope ? { scope } : {}),
        roles,
      };
    },
  });

  ctx.commands.register({
    id: "model.role.remove",
    domain: "model",
    action: "role.remove",
    kind: "command",
    description: "Remove a configured model role from the target configuration layer",
    positionalArgs: ["name"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Model role name to remove" },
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
      const name = requireString(p, "name");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const roles = await ctx.models.removeModelRole(name, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
      return { ok: true, name, ...(scope ? { scope } : {}), roles };
    },
  });

  ctx.commands.register({
    id: "model.role.reorder",
    domain: "model",
    action: "role.reorder",
    kind: "command",
    description:
      "Set the display order of model roles; listed roles come first, the rest keep their order",
    inputSchema: {
      type: "object",
      required: ["order"],
      properties: {
        order: {
          type: "array",
          items: { type: "string" },
          description: 'Role names in display order, e.g. \'["team_coder","fast"]\'',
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
      const order = parseStringListParam(p.order, "order");
      if (!order) {
        throw new RpcParamError('Missing parameter "order"');
      }
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      const roles = await ctx.models.reorderModelRoles(order, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
      return { ok: true, ...(scope ? { scope } : {}), roles };
    },
  });

  ctx.commands.register({
    id: "model.lead.list",
    domain: "model",
    action: "lead.list",
    kind: "query",
    description:
      "List dynamic team/start-work lead model candidates and pre-flight matcher status",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional workspace path for layered overrides",
        },
      },
    },
    handler: async (p) => {
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return ctx.models.getLeadCandidates(cwd);
    },
  });

  ctx.commands.register({
    id: "model.lead.set",
    domain: "model",
    action: "lead.set",
    kind: "command",
    description:
      "Set or clear the dynamic team/start-work lead candidate pool and/or pre-flight matcher model",
    inputSchema: {
      type: "object",
      properties: {
        candidates: {
          type: "array",
          description:
            'Ordered candidate array of { model: "provider/model[:effort]", when?: "routing condition", enabled?: boolean, fallbacks?: ["provider/model[:effort]", ...] } (or [] to clear layer)',
        },
        routerModel: {
          type: "string",
          description:
            'Optional pre-flight matcher model "provider/model[:effort]" ("" or null to follow fast slot)',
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
      const hasCandidates = p.candidates !== undefined;
      const hasRouterModel = p.routerModel !== undefined;
      if (!hasCandidates && !hasRouterModel) {
        throw new RpcParamError(
          'At least one of "candidates" or "routerModel" must be provided',
        );
      }

      let parsed:
        | Array<{ model: string; when?: string; enabled?: boolean; fallbacks?: string[] }>
        | undefined;
      if (hasCandidates) {
        let rawCandidates = p.candidates;
        if (typeof rawCandidates === "string") {
          try {
            rawCandidates = JSON.parse(rawCandidates);
          } catch {
            throw new RpcParamError(
              'Parameter "candidates" must be an array or valid JSON array string',
            );
          }
        }
        if (!Array.isArray(rawCandidates)) {
          throw new RpcParamError('Parameter "candidates" must be an array');
        }
        parsed = rawCandidates.map((item, idx) => {
          if (typeof item === "string" && item.trim()) {
            return { model: item.trim() };
          }
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { model?: unknown }).model === "string" &&
            (item as { model: string }).model.trim()
          ) {
            const rec = item as {
              model: string;
              when?: unknown;
              enabled?: unknown;
              fallbacks?: unknown;
            };
            const fallbacks =
              rec.fallbacks === undefined
                ? undefined
                : parseStringListParam(rec.fallbacks, `candidates[${idx}].fallbacks`);
            return {
              model: rec.model.trim(),
              ...(typeof rec.when === "string" && rec.when.trim()
                ? { when: rec.when.trim() }
                : {}),
              ...(typeof rec.enabled === "boolean"
                ? { enabled: rec.enabled }
                : {}),
              ...(fallbacks?.length ? { fallbacks: [...fallbacks] } : {}),
            };
          }
          throw new RpcParamError(
            `Invalid candidate at index ${idx}: expected { model, when?, enabled?, fallbacks? }`,
          );
        });
      }

      let routerModel: string | null | undefined;
      if (hasRouterModel) {
        if (p.routerModel === null) {
          routerModel = null;
        } else if (typeof p.routerModel === "string") {
          const trimmed = p.routerModel.trim();
          routerModel = trimmed.length > 0 ? trimmed : null;
        } else {
          throw new RpcParamError(
            'Parameter "routerModel" must be a string or null',
          );
        }
      }

      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return ctx.models.setLeadCandidates(parsed, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
        ...(routerModel !== undefined ? { routerModel } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.lead.add",
    domain: "model",
    action: "lead.add",
    kind: "command",
    description:
      "Add or update a lead/default session model candidate with an optional routing condition",
    positionalArgs: ["model"],
    inputSchema: {
      type: "object",
      required: ["model"],
      properties: {
        model: {
          type: "string",
          description: 'Model reference "provider/model[:effort]"',
        },
        when: {
          type: "string",
          description: "Optional condition describing when the pre-flight router should pick this model",
        },
        fallbacks: {
          type: "array",
          items: { type: "string" },
          description:
            'Backup models tried in order when this candidate fails or its provider runs out of quota, e.g. \'["provider/model","provider/model:high"]\'. [] clears the list; omit to keep it',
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
      const model = requireString(p, "model");
      const when = typeof p.when === "string" ? p.when : undefined;
      const fallbacks = parseStringListParam(p.fallbacks, "fallbacks");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return ctx.models.addLeadCandidate(
        { model, ...(when ? { when } : {}), ...(fallbacks ? { fallbacks: [...fallbacks] } : {}) },
        {
          ...(scope ? { scope } : {}),
          ...(cwd ? { cwd } : {}),
        },
      );
    },
  });

  ctx.commands.register({
    id: "model.lead.remove",
    domain: "model",
    action: "lead.remove",
    kind: "command",
    description:
      "Remove a lead/default session model candidate by model reference or 0-based index",
    positionalArgs: ["target"],
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          description: "Model reference or 0-based index to remove",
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
      const target =
        typeof p.target === "number"
          ? String(p.target)
          : typeof p.index === "number"
            ? String(p.index)
            : requireString(p, "target");
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return ctx.models.removeLeadCandidate(target, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.lead.enable",
    domain: "model",
    action: "lead.enable",
    kind: "command",
    description:
      "Enable or disable a dynamic lead candidate by model reference or 0-based index (disabled candidates are excluded from pre-flight routing and fallback)",
    positionalArgs: ["target"],
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          description: "Model reference or 0-based index of the candidate to toggle",
        },
        enabled: {
          type: "string",
          description: '"true" to enable, "false" to disable (default: true)',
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
      const target =
        typeof p.target === "number"
          ? String(p.target)
          : typeof p.index === "number"
            ? String(p.index)
            : requireString(p, "target");
      let enabled = true;
      if (typeof p.enabled === "boolean") {
        enabled = p.enabled;
      } else if (typeof p.enabled === "string" && p.enabled.trim()) {
        const v = p.enabled.trim().toLowerCase();
        if (v === "false" || v === "off" || v === "0") enabled = false;
        else if (v !== "true" && v !== "on" && v !== "1") {
          throw new RpcParamError(
            'Parameter "enabled" must be a boolean or "true"/"false"',
          );
        }
      } else if (p.enabled !== undefined) {
        throw new RpcParamError(
          'Parameter "enabled" must be a boolean or "true"/"false"',
        );
      }
      const scope =
        p.scope === "global" || p.scope === "project" || p.scope === "local"
          ? p.scope
          : undefined;
      const cwd =
        typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : undefined;
      return ctx.models.setLeadCandidateEnabled(target, enabled, {
        ...(scope ? { scope } : {}),
        ...(cwd ? { cwd } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "model.usage",
    domain: "model",
    action: "usage",
    kind: "query",
    description:
      "Query remaining quota windows, reset countdowns, and reset credits for a session or model provider",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Session ID whose active provider/model usage to query (defaults to the most recent active session when provider is omitted)",
        },
        provider: {
          type: "string",
          description: "Explicit model provider ID to query",
        },
        modelId: {
          type: "string",
          description: "Optional model ID within the provider",
        },
        refresh: {
          type: "boolean",
          description: "Bypass cached usage report and fetch fresh data",
          default: false,
        },
      },
    },
    handler: async (p) => {
      let providerId =
        typeof p.provider === "string" && p.provider.trim()
          ? p.provider.trim()
          : undefined;
      let modelId =
        typeof p.modelId === "string" && p.modelId.trim()
          ? p.modelId.trim()
          : undefined;
      let servedModelId: string | undefined;
      let sessionId =
        typeof p.sessionId === "string" && p.sessionId.trim()
          ? p.sessionId.trim()
          : undefined;
      let cwd: string | undefined;

      const session = sessionId
        ? ctx.sessions.getSession(sessionId)
        : !providerId
          ? ctx.sessions
              .listSessions()
              .filter((s) => s.status !== "disposed" && !s.archived)
              .sort((a, b) => b.createdAt - a.createdAt)[0]
          : undefined;

      if (session) {
        sessionId = session.id;
        cwd = session.cwd;
        providerId ??= session.model?.provider;
        modelId ??= session.model?.id;
        servedModelId =
          session.servedModel?.id &&
          (!modelId ||
            !session.servedModel.via ||
            session.servedModel.via === modelId)
            ? session.servedModel.id
            : undefined;
      }

      if (!providerId) {
        return {
          ...(sessionId ? { sessionId } : {}),
          provider: null,
          report: null,
        };
      }

      const report = await ctx.models.getProviderUsage(
        providerId,
        {
          ...(sessionId ? { sessionId } : {}),
          ...(modelId ? { modelId } : {}),
          ...(servedModelId ? { servedModelId } : {}),
          ...(cwd ? { cwd } : {}),
        },
        { forceRefresh: p.refresh === true },
      );

      return {
        ...(sessionId ? { sessionId } : {}),
        provider: providerId,
        ...(modelId ? { modelId } : {}),
        ...(servedModelId ? { servedModelId } : {}),
        report,
      };
    },
  });

  ctx.commands.register({
    id: "model.health.list",
    domain: "model",
    action: "health.list",
    kind: "query",
    description:
      "List active model/provider cooldowns, circuit-breakers, half-open probes, and manual pauses",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: async () => {
      await ctx.models.ensureHealthLoaded();
      return {
        entries: ctx.models.listModelHealth(),
      };
    },
  });

  ctx.commands.register({
    id: "model.health.clear",
    domain: "model",
    action: "health.clear",
    kind: "command",
    description:
      "Clear cooldown or manual pause for a provider (`<provider>`), model (`<provider>/<model>`), or all entries (`--all`)",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Target provider or provider/model key to resume",
        },
        all: {
          type: "boolean",
          description: "Clear all active cooldown and pause entries",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      await ctx.models.ensureHealthLoaded();
      const all = p.all === true;
      const target = typeof p.target === "string" ? p.target.trim() : "";
      if (!all && !target) {
        throw new RpcParamError('Specify "target" (<provider> or <provider>/<model>) or "all": true');
      }
      let cleared: number;
      try {
        cleared = ctx.models.clearModelHealth(all ? undefined : target);
      } catch (err: unknown) {
        throw new RpcParamError(err instanceof Error ? err.message : String(err));
      }
      return {
        cleared,
        entries: ctx.models.listModelHealth(),
      };
    },
  });

  ctx.commands.register({
    id: "model.health.pause",
    domain: "model",
    action: "health.pause",
    kind: "command",
    description:
      "Manually pause a provider (`<provider>`) or model (`<provider>/<model>`) for a duration or until resumed",
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          description: "Target provider or provider/model key to pause",
        },
        duration: {
          type: "string",
          description: 'Optional pause duration (e.g. "30m", "2h", "1d"); omit to pause until manually cleared',
        },
        durationMs: {
          type: "number",
          description: "Optional pause duration in milliseconds",
        },
        reason: {
          type: "string",
          description: "Optional human-readable reason",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      await ctx.models.ensureHealthLoaded();
      const target = requireString(p, "target");
      let durationMs: number | undefined;
      if (typeof p.durationMs === "number") {
        if (!Number.isFinite(p.durationMs) || p.durationMs <= 0) {
          throw new RpcParamError('"durationMs" must be a positive number');
        }
        durationMs = p.durationMs;
      } else if (typeof p.duration === "string" && p.duration.trim().length > 0) {
        const parsed = parseDurationStringMs(p.duration);
        if (parsed === undefined) {
          throw new RpcParamError(
            `Invalid "duration" "${p.duration}": expected values like "30m", "2h", "1h30m", or "1d"`,
          );
        }
        durationMs = parsed;
      }
      const reason = typeof p.reason === "string" ? p.reason.trim() : undefined;
      let entry;
      try {
        entry = ctx.models.pauseModelHealth({
          target,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(reason ? { reason } : {}),
        });
      } catch (err: unknown) {
        throw new RpcParamError(err instanceof Error ? err.message : String(err));
      }
      return {
        entry,
        entries: ctx.models.listModelHealth(),
      };
    },
  });

  ctx.commands.register({
    id: "model.health.probe",
    domain: "model",
    action: "health.probe",
    kind: "command",
    positionalArgs: ["target"],
    description:
      "Probe a cooled-down model (`<provider>/<model>`) or channel (`<provider>`) with minimal completions; clears automatic cooldown on success and updates it on failure",
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          description: "Model (provider/model) or cooled-down provider to probe",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      await ctx.models.ensureHealthLoaded();
      const rawTarget = requireString(p, "target").trim();
      let parsed: ParsedModelHealthTarget;
      try {
        parsed = parseModelHealthTarget(rawTarget);
      } catch (err: unknown) {
        throw new RpcParamError(err instanceof Error ? err.message : String(err));
      }
      const startedAt = Date.now();
      if (!parsed.modelId) {
        const health = await recheckProviderHealth(
          ctx.kernel,
          ctx.models,
          parsed.provider,
        );
        if (!health) {
          throw new RpcParamError(
            `Provider "${parsed.provider}" has no automatic cooldown to probe; use "<provider>/<model>" to probe a specific model`,
          );
        }
        const stillBlocked = health.blocked.find((e) => e.scope === "provider");
        return {
          ok: !stillBlocked,
          ...(stillBlocked
            ? { error: stillBlocked.reason }
            : { latencyMs: Math.max(0, Date.now() - startedAt) }),
          entries: ctx.models.listModelHealth(),
        };
      }
      try {
        await probeModel(
          ctx.kernel,
          { provider: parsed.provider, id: parsed.modelId },
          30_000,
        );
        return {
          ok: true,
          latencyMs: Math.max(0, Date.now() - startedAt),
          entries: ctx.models.listModelHealth(),
        };
      } catch (err: unknown) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          entries: ctx.models.listModelHealth(),
        };
      }
    },
  });

  ctx.commands.register({
    id: "model.redirect.list",
    domain: "model",
    action: "redirect.list",
    kind: "query",
    description: "List configured model route redirect rules (models.redirects)",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ({
      redirects: ctx.models.listRedirects(),
    }),
  });

  ctx.commands.register({
    id: "model.redirect.set",
    domain: "model",
    action: "redirect.set",
    kind: "command",
    description:
      'Add or update a model route redirect rule (exact "provider/model" or trailing wildcard "provider/prefix/*")',
    positionalArgs: ["from", "to"],
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      properties: {
        from: {
          type: "string",
          description: 'Source model pattern (e.g. "magpie/native-agy/*")',
        },
        to: {
          type: "array",
          items: { type: "string" },
          description:
            'Target model pattern (e.g. "antigravity/*"), or several tried in order (separate with spaces or commas)',
        },
        enabled: {
          type: "boolean",
          description: "Whether the rule is enabled (default true)",
        },
        fallbackOnUnavailable: {
          type: "boolean",
          description:
            "Fall back to the original model when no target is available (default true); listed targets are always tried in order",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const from = requireString(p, "from");
      const to = parseModelRedirectTo(p.to) ?? requireString(p, "to");
      const redirects = ctx.models.setRedirect({
        from,
        to,
        ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
        ...(typeof p.fallbackOnUnavailable === "boolean"
          ? { fallbackOnUnavailable: p.fallbackOnUnavailable }
          : {}),
      });
      return { redirects };
    },
  });

  ctx.commands.register({
    id: "model.redirect.remove",
    domain: "model",
    action: "redirect.remove",
    kind: "command",
    description: "Remove a model route redirect rule by its source pattern",
    positionalArgs: ["from"],
    inputSchema: {
      type: "object",
      required: ["from"],
      properties: {
        from: {
          type: "string",
          description: 'Source pattern to remove (e.g. "magpie/native-agy/*")',
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const from = requireString(p, "from");
      const redirects = ctx.models.removeRedirect(from);
      return { redirects };
    },
  });

  ctx.commands.register({
    id: "model.redirect.test",
    domain: "model",
    action: "redirect.test",
    kind: "query",
    description:
      "Preview how a logical model reference resolves through models.redirects and provider candidate expansion",
    positionalArgs: ["model"],
    inputSchema: {
      type: "object",
      required: ["model"],
      properties: {
        model: {
          type: "string",
          description: 'Model reference to test (e.g. "magpie/group/team-coder-pro")',
        },
        ignoreHealth: {
          type: "boolean",
          description: "Ignore current health cooldowns during preview (default false)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const model = requireString(p, "model");
      await ctx.models.ensureHealthLoaded();
      return ctx.models.testRedirect(model, {
        ...(typeof p.ignoreHealth === "boolean"
          ? { ignoreHealth: p.ignoreHealth }
          : {}),
      });
    },
  });
}

/** Accepts a string array or its JSON text (CLI flag); `undefined` when absent. */
function parseStringListParam(raw: unknown, key: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new RpcParamError(`Invalid "${key}": expected a JSON array of strings`);
    }
  }
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new RpcParamError(`Invalid "${key}": expected an array of strings`);
  }
  return value;
}
