import type {
  ContentContributionDescriptor,
  ContentEntityPreview,
  ContentFenceRenderResult,
  ContentResolveContext,
  UiClient,
} from "@mira/ui-api";
import { create } from "zustand";

let coreClientGetter: (() => UiClient) | null = null;

export function setContentRenderCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

const MAX_ENTITY_CACHE_ENTRIES = 256;
const MAX_FENCE_CACHE_ENTRIES = 64;

const entityInFlight = new Map<string, Promise<ContentEntityPreview | null>>();
const fenceInFlight = new Map<string, Promise<ContentFenceRenderResult | null>>();

export interface ContentRenderState {
  readonly descriptors: readonly ContentContributionDescriptor[];
  readonly loaded: boolean;
  readonly entityCache: Readonly<Record<string, ContentEntityPreview | null>>;
  readonly fenceCache: Readonly<Record<string, ContentFenceRenderResult | null>>;
  fetchDescriptors: () => Promise<void>;
  setDescriptors: (list: readonly ContentContributionDescriptor[]) => void;
  resolveEntity: (
    pluginId: string,
    entityKey: string,
    ctx?: ContentResolveContext,
  ) => Promise<ContentEntityPreview | null>;
  renderFence: (
    lang: string,
    code: string,
    ctx?: ContentResolveContext,
  ) => Promise<ContentFenceRenderResult | null>;
}

export function buildEntityCacheKey(
  pluginId: string,
  entityKey: string,
  workspaceCwd?: string,
): string {
  return `${pluginId}\0${workspaceCwd ?? ""}\0${entityKey}`;
}

export function buildFenceCacheKey(
  lang: string,
  code: string,
  workspaceCwd?: string,
): string {
  return `${lang.trim().toLowerCase()}\0${workspaceCwd ?? ""}\0${code}`;
}

export const useContentRenderStore = create<ContentRenderState>((set, get) => ({
  descriptors: [],
  loaded: false,
  entityCache: {},
  fenceCache: {},

  setDescriptors(list) {
    set({
      descriptors: [...list].sort((a, b) => a.order - b.order),
      loaded: true,
    });
  },

  async fetchDescriptors() {
    if (!coreClientGetter) return;
    try {
      const list = await coreClientGetter().query<
        Record<string, never>,
        ContentContributionDescriptor[]
      >({
        name: "ui.content.list",
        params: {},
      });
      if (!Array.isArray(list)) return;
      set({
        descriptors: [...list].sort((a, b) => (a.order ?? 100) - (b.order ?? 100)),
        loaded: true,
        // Clear cached previews/fences on descriptor change so plugin reload reflects fresh state
        entityCache: {},
        fenceCache: {},
      });
    } catch {
      // Ignore transient disconnect errors during sidecar startup/reload
    }
  },

  async resolveEntity(pluginId, entityKey, ctx) {
    const trimmedKey = entityKey.trim();
    if (!trimmedKey || !coreClientGetter) return null;
    const cacheKey = buildEntityCacheKey(pluginId, trimmedKey, ctx?.workspaceCwd);
    const existing = get().entityCache;
    if (Object.hasOwn(existing, cacheKey)) {
      return existing[cacheKey] ?? null;
    }
    const inflight = entityInFlight.get(cacheKey);
    if (inflight) return inflight;

    const promise = coreClientGetter()
      .query<
        {
          pluginId: string;
          entityKey: string;
          workspaceCwd?: string;
          activeSessionId?: string;
        },
        ContentEntityPreview | null
      >({
        name: "ui.content.resolveEntity",
        params: {
          pluginId,
          entityKey: trimmedKey,
          ...(ctx?.workspaceCwd ? { workspaceCwd: ctx.workspaceCwd } : {}),
          ...(ctx?.activeSessionId ? { activeSessionId: ctx.activeSessionId } : {}),
        },
      })
      .then((res) => {
        const value =
          res && typeof res.title === "string" && res.title.trim().length > 0
            ? res
            : null;
        set((s) => {
          const keys = Object.keys(s.entityCache);
          const next =
            keys.length >= MAX_ENTITY_CACHE_ENTRIES
              ? Object.fromEntries(
                  Object.entries(s.entityCache).slice(-Math.floor(MAX_ENTITY_CACHE_ENTRIES / 2)),
                )
              : { ...s.entityCache };
          next[cacheKey] = value;
          return { entityCache: next };
        });
        return value;
      })
      .catch(() => null)
      .finally(() => {
        entityInFlight.delete(cacheKey);
      });

    entityInFlight.set(cacheKey, promise);
    return promise;
  },

  async renderFence(lang, code, ctx) {
    const normalizedLang = lang.trim().toLowerCase();
    if (!normalizedLang || !coreClientGetter) return null;
    const cacheKey = buildFenceCacheKey(normalizedLang, code, ctx?.workspaceCwd);
    const existing = get().fenceCache;
    if (Object.hasOwn(existing, cacheKey)) {
      return existing[cacheKey] ?? null;
    }
    const inflight = fenceInFlight.get(cacheKey);
    if (inflight) return inflight;

    const promise = coreClientGetter()
      .query<
        {
          lang: string;
          code: string;
          workspaceCwd?: string;
          activeSessionId?: string;
        },
        ContentFenceRenderResult | null
      >({
        name: "ui.content.renderFence",
        params: {
          lang: normalizedLang,
          code,
          ...(ctx?.workspaceCwd ? { workspaceCwd: ctx.workspaceCwd } : {}),
          ...(ctx?.activeSessionId ? { activeSessionId: ctx.activeSessionId } : {}),
        },
      })
      .then((res) => {
        const value =
          res && Array.isArray(res.blocks) && res.blocks.length > 0 ? res : null;
        set((s) => {
          const keys = Object.keys(s.fenceCache);
          const next =
            keys.length >= MAX_FENCE_CACHE_ENTRIES
              ? Object.fromEntries(
                  Object.entries(s.fenceCache).slice(-Math.floor(MAX_FENCE_CACHE_ENTRIES / 2)),
                )
              : { ...s.fenceCache };
          next[cacheKey] = value;
          return { fenceCache: next };
        });
        return value;
      })
      .catch(() => null)
      .finally(() => {
        fenceInFlight.delete(cacheKey);
      });

    fenceInFlight.set(cacheKey, promise);
    return promise;
  },
}));
