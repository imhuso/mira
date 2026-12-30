import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  MODEL_PROVIDER_EXTENSION_POINT,
  type ModelProvider,
} from "@mira/model-api";
import type { AgentRuntime } from "@mira/runtime-api";

interface RuntimeRegistryLike {
  list(): readonly AgentRuntime[];
}

interface ModelServiceRuntimesLike {
  listRuntimes(): readonly AgentRuntime[];
}

export interface RuntimeModelsBridgeService {
  refresh(): Promise<void>;
}

/**
 * Built-in plugin `models-pi`:
 * Enumerates every installed AgentRuntime's `listBuiltinProviders()` per runtime
 * without merging across runtimes or hard-coding runtime IDs. Bundled runtimes
 * (via `describe().source === "bundled"`) claim unprefixed provider IDs first so
 * existing `provider/model` references remain backward-compatible; subsequent
 * runtimes exposing colliding provider IDs are disambiguated as `<runtimeId>:<providerId>`.
 */
export function createModelsPiPlugin(): PluginManifest {
  return definePlugin({
    id: "models-pi",
    name: en.name,
    description: en.description,
    version: "0.1.0",
    author: "Mira",
    builtin: true,
    extensionPoints: [MODEL_PROVIDER_EXTENSION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    api: "^1",
    requires: ["runtime"],
    provides: ["models.runtimeBridge"],
    essential: true,
    async apply(ctx) {
      const collectRuntimes = (): readonly AgentRuntime[] => {
        const byId = new Map<string, AgentRuntime>();
        const runtimeRegistry = ctx.tryService<RuntimeRegistryLike>("runtimes");
        for (const rt of runtimeRegistry?.list() ?? []) {
          if (rt && typeof rt.id === "string" && rt.id.trim().length > 0) {
            byId.set(rt.id, rt);
          }
        }
        const modelService = ctx.tryService<ModelServiceRuntimesLike>("models");
        if (typeof modelService?.listRuntimes === "function") {
          for (const rt of modelService.listRuntimes()) {
            if (rt && typeof rt.id === "string" && rt.id.trim().length > 0 && !byId.has(rt.id)) {
              byId.set(rt.id, rt);
            }
          }
        }
        const fallback = ctx.tryService<AgentRuntime>("runtime");
        if (fallback && typeof fallback.id === "string" && fallback.id.trim().length > 0 && !byId.has(fallback.id)) {
          byId.set(fallback.id, fallback);
        }
        return [...byId.values()];
      };

      let contributions: Array<() => void> = [];
      let disposed = false;
      let refreshChain: Promise<void> = Promise.resolve();

      const refresh = async (): Promise<void> => {
        const candidates = collectRuntimes().filter(
          (rt) => typeof rt.listBuiltinProviders === "function",
        );
        const described = await Promise.all(
          candidates.map(async (rt, index) => {
            const desc = await Promise.resolve(rt.describe?.()).catch(() => undefined);
            return { rt, desc, index };
          }),
        );
        if (disposed) {
          return;
        }

        const installed = described
          .filter(({ desc }) => desc?.state !== "not-installed")
          .sort((a, b) => {
            const aBundled = a.desc?.source === "bundled" ? 0 : 1;
            const bBundled = b.desc?.source === "bundled" ? 0 : 1;
            if (aBundled !== bBundled) {
              return aBundled - bBundled;
            }
            return a.index - b.index;
          });

        const next: ModelProvider[] = [];
        const claimedIds = new Set<string>();

        for (const { rt, desc } of installed) {
          const builtinProviders = await Promise.resolve(rt.listBuiltinProviders!()).catch(
            () => [],
          );
          if (disposed) {
            return;
          }
          const runtimeLabel = desc?.label?.trim() || rt.id;
          const supportsModelRefresh =
            typeof rt.capabilities === "function" &&
            rt.capabilities().modelRefresh === true;
          for (const bp of builtinProviders) {
            const disambiguatedId = claimedIds.has(bp.id)
              ? `${rt.id}:${bp.id}`
              : bp.id;
            claimedIds.add(disambiguatedId);
            const mappedModels = bp.models.map((m) =>
              m.provider === disambiguatedId
                ? m
                : { ...m, provider: disambiguatedId },
            );
            next.push({
              id: disambiguatedId,
              key: `runtime:${rt.id}/${bp.id}`,
              rawProviderId: bp.id,
              runtimeId: rt.id,
              runtimeLabel,
              label: bp.label,
              api: bp.api,
              baseUrl: bp.baseUrl,
              source: "runtime",
              sourceLabel: runtimeLabel,
              readOnly: true,
              hasCredentials: Boolean(bp.hasCredentials),
              models: mappedModels,
              ...(bp.accountSignIn ? { accountSignIn: true } : {}),
              ...(bp.requiresApiKey !== undefined
                ? { requiresApiKey: bp.requiresApiKey }
                : {}),
              ...(bp.id === "magpie" ? { sessionAffinity: true } : {}),
              apiKey: async () => undefined,
              ...(supportsModelRefresh
                ? {
                    listModels: async () => {
                      const refreshed = await rt.listBuiltinProviders!({
                        refresh: true,
                      });
                      const fresh = refreshed.find((entry) => entry.id === bp.id);
                      if (!fresh) {
                        throw new Error(
                          `Runtime "${rt.id}" no longer exposes model provider "${bp.id}"`,
                        );
                      }
                      return fresh.models.map((m) =>
                        m.provider === disambiguatedId
                          ? m
                          : { ...m, provider: disambiguatedId },
                      );
                    },
                  }
                : {}),
              ...(typeof rt.getProviderUsage === "function"
                ? {
                    getUsage: (usageCtx) => rt.getProviderUsage!(bp.id, usageCtx),
                  }
                : {}),
            });
          }
        }

        if (disposed) {
          return;
        }
        const previous = contributions;
        contributions = [];
        for (const unsubscribe of previous) {
          unsubscribe();
        }
        const nextContributions: Array<() => void> = [];
        for (const provider of next) {
          try {
            nextContributions.push(
              ctx.contribute(MODEL_PROVIDER_EXTENSION_POINT, provider),
            );
          } catch {
            // Another plugin (e.g. `models-magpie`) already owns this provider id;
            // skip the duplicate without aborting subsequent providers or runtimes.
          }
        }
        contributions = nextContributions;
      };

      const scheduleRefresh = (): Promise<void> => {
        refreshChain = refreshChain.then(refresh, refresh).catch(() => undefined);
        return refreshChain;
      };

      ctx.provide<RuntimeModelsBridgeService>("models.runtimeBridge", {
        refresh: () => scheduleRefresh(),
      });

      await scheduleRefresh();
      ctx.on<{ reason?: string }>("model.updated", (payload) => {
        if (payload?.reason === "provider.auth") {
          void scheduleRefresh();
        }
      });
      ctx.on("runtime.updated", () => {
        void scheduleRefresh();
      });
      ctx.onDispose(() => {
        disposed = true;
        for (const unsubscribe of contributions) {
          unsubscribe();
        }
        contributions = [];
      });
    },
  });
}

export const modelsPiPlugin: PluginManifest = createModelsPiPlugin();
