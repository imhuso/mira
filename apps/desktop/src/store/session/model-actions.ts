import type { CoreWsClient } from "../../lib/core-client.ts";
import { errorRawText, formatUserError } from "../../lib/humanize-error.ts";
import { readProviderAuthRecovery } from "../../lib/provider-auth-recovery.ts";
import type {
  AddProviderPayload,
  AttachProviderPayload,
  DesktopLeadCandidatesState,
  DesktopModelEntry,
  DesktopModelHealthEntry,
  DesktopModelHealthProbeResult,
  DesktopProviderRefreshResult,
  DesktopProviderView,
  DesktopTierView,
  ProviderCatalogItem,
  SessionStoreGet,
  SessionStoreSet,
  SessionStoreState,
  UpdateModelPayload,
  UpdateProviderPayload,
  ValidateProviderPayload,
  ValidateProviderResult,
} from "./types.ts";

export type ModelActions = Pick<
  SessionStoreState,
  | "refreshModels"
  | "addProvider"
  | "updateProvider"
  | "updateModel"
  | "setProviderEnabled"
  | "setModelEnabled"
  | "removeProvider"
  | "fetchProviderCatalog"
  | "attachProvider"
  | "detachProvider"
  | "testProvider"
  | "refreshProvider"
  | "loginProvider"
  | "logoutProvider"
  | "cancelProviderLogin"
  | "clearProviderLoginError"
  | "validateProvider"
  | "setModelTier"
  | "refreshModelHealth"
  | "clearModelHealth"
  | "pauseModelHealth"
  | "probeModelHealth"
>;

export function createModelActions(
  client: CoreWsClient,
  set: SessionStoreSet,
  get: SessionStoreGet,
): ModelActions {
  return {
    async refreshModels() {
      const currentCwd = get().cwd;
      const projectCwd =
        currentCwd && currentCwd !== "." ? currentCwd : undefined;
      const [modelEntriesRes, providersRes, tierRes, apisRes, healthRes, redirectsRes] =
        await Promise.allSettled([
          client.query<{ includeUnavailable?: boolean }, DesktopModelEntry[]>({
            name: "model.list",
            params: { includeUnavailable: true },
          }),
          client.query<undefined, DesktopProviderView[]>({
            name: "model.provider.list",
          }),
          client.query<
            { cwd?: string },
            {
              tiers: DesktopTierView[];
              leadCandidates?: DesktopLeadCandidatesState;
              recentModels: string[];
            }
          >({
            name: "model.tier.list",
            params: projectCwd ? { cwd: projectCwd } : {},
          }),
          client.query<undefined, string[]>({
            name: "model.apis",
          }),
          client.query<undefined, { entries: DesktopModelHealthEntry[] }>({
            name: "model.health.list",
          }),
          client.query<
            undefined,
            { redirects: readonly import("./types.ts").DesktopModelRedirectRule[] }
          >({
            name: "model.redirect.list",
          }),
        ]);

      const patch: Partial<SessionStoreState> = {};
      if (modelEntriesRes.status === "fulfilled") {
        patch.modelEntries = modelEntriesRes.value;
        patch.models = modelEntriesRes.value;
      }
      if (providersRes.status === "fulfilled") {
        patch.providers = providersRes.value;
      }
      if (tierRes.status === "fulfilled") {
        patch.tiers = tierRes.value.tiers;
        patch.leadCandidates = tierRes.value.leadCandidates ?? null;
        patch.recentModels = tierRes.value.recentModels;
      }
      if (apisRes.status === "fulfilled") {
        patch.supportedApis = apisRes.value;
      }
      if (healthRes.status === "fulfilled" && Array.isArray(healthRes.value?.entries)) {
        patch.modelHealthEntries = healthRes.value.entries;
      }
      if (
        redirectsRes.status === "fulfilled" &&
        Array.isArray(redirectsRes.value?.redirects)
      ) {
        patch.modelRedirects = redirectsRes.value.redirects;
      }
      const failed = [modelEntriesRes, providersRes, tierRes, apisRes].find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      patch.modelsError = failed ? formatUserError(failed.reason) : null;
      set(patch);
    },

    async addProvider(input) {
      const created = await client.dispatch<
        AddProviderPayload,
        DesktopProviderView
      >({
        name: "model.provider.add",
        payload: input,
      });
      await get().refreshModels();
      return created;
    },

    async updateModel(input) {
      await client.dispatch<UpdateModelPayload, unknown>({
        name: "model.update",
        payload: input,
      });
      await get().refreshModels();
    },

    async updateProvider(input) {
      const updated = await client.dispatch<
        UpdateProviderPayload,
        DesktopProviderView
      >({
        name: "model.provider.update",
        payload: input,
      });
      await get().refreshModels();
      return updated;
    },

    async setProviderEnabled(id, enabled) {
      await client.dispatch<{ id: string; enabled: boolean }, { ok: boolean }>({
        name: "model.provider.setEnabled",
        payload: { id, enabled },
      });
      await get().refreshModels();
    },

    async setModelEnabled(ref, enabled) {
      await client.dispatch<
        { ref: string; enabled: boolean },
        { ok: boolean; ref: string; enabled: boolean }
      >({
        name: "model.setEnabled",
        payload: { ref, enabled },
      });
      await get().refreshModels();
    },

    async loginProvider(id) {
      set((s) => ({
        providerLoginById: {
          ...s.providerLoginById,
          [id]: {
            busy: true,
          },
        },
      }));
      try {
        await client.dispatch<
          { providerId: string },
          { providerId: string; alreadySignedIn: boolean; modelCount: number }
        >({
          name: "model.provider.login",
          payload: { providerId: id },
        });
        set((s) => {
          if (!(id in s.providerLoginById)) return {};
          const next = { ...s.providerLoginById };
          delete next[id];
          return { providerLoginById: next };
        });
        await get().refreshModels();
      } catch (err) {
        const raw = errorRawText(err);
        const recovery = readProviderAuthRecovery(err);
        const wasCleared = !get().providerLoginById[id]?.busy;
        const isCancelled =
          wasCleared ||
          /\b(cancelled|canceled|aborted|login cancelled)\b/i.test(raw);
        set((s) => {
          if (isCancelled) {
            if (!(id in s.providerLoginById)) return {};
            const next = { ...s.providerLoginById };
            delete next[id];
            return { providerLoginById: next };
          }
          return {
            providerLoginById: {
              ...s.providerLoginById,
              [id]: {
                busy: false,
                error: formatUserError(err),
                rawError: recovery?.detail ?? raw,
                ...(recovery ? { recovery } : {}),
              },
            },
          };
        });
        if (!isCancelled) {
          throw err;
        }
      }
    },

    async cancelProviderLogin(id) {
      set((s) => {
        if (!(id in s.providerLoginById)) return {};
        const next = { ...s.providerLoginById };
        delete next[id];
        return { providerLoginById: next };
      });
      await client.dispatch<
        { providerId: string },
        { providerId: string; cancelled: boolean }
      >({
        name: "model.provider.loginCancel",
        payload: { providerId: id },
      });
    },

    clearProviderLoginError(id) {
      set((s) => {
        const current = s.providerLoginById[id];
        if (!current || current.busy) return {};
        const next = { ...s.providerLoginById };
        delete next[id];
        return { providerLoginById: next };
      });
    },

    async logoutProvider(id) {
      set((s) => {
        if (!(id in s.providerLoginById)) return {};
        const next = { ...s.providerLoginById };
        delete next[id];
        return { providerLoginById: next };
      });
      await client.dispatch<
        { providerId: string },
        { removed: boolean }
      >({
        name: "model.provider.logout",
        payload: { providerId: id },
      });
      await get().refreshModels();
    },

    async removeProvider(id) {
      await client.dispatch({
        name: "model.provider.remove",
        payload: { id },
      });
      await get().refreshModels();
    },

    async fetchProviderCatalog(): Promise<readonly ProviderCatalogItem[]> {
      const res = await client.modelProviderCatalog();
      return res.items;
    },

    async attachProvider(input: AttachProviderPayload) {
      const trimmedKey = input.key.trim();
      const trimmedApiKey = input.apiKey?.trim();
      await client.modelProviderAttach({
        key: trimmedKey,
        ...(trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
      });
      await get().refreshModels();
    },

    async detachProvider(key: string) {
      await client.modelProviderDetach({ key: key.trim() });
      await get().refreshModels();
    },

    async testProvider(id) {
      const res = await client.dispatch<
        { id: string },
        { ok: boolean; error?: string }
      >({
        name: "model.provider.test",
        payload: { id },
      });
      await get().refreshModels();
      return res;
    },

    async refreshProvider(id) {
      try {
        return await client.dispatch<
          { id: string },
          DesktopProviderRefreshResult
        >({
          name: "model.provider.refresh",
          payload: { id },
        });
      } finally {
        await get().refreshModels().catch(() => {});
      }
    },

    async validateProvider(input) {
      return client.dispatch<ValidateProviderPayload, ValidateProviderResult>({
        name: "model.provider.validate",
        payload: input,
      });
    },

    async setModelTier(tier, modelRef) {
      await client.dispatch({
        name: "model.tier.set",
        payload: { tier, model: modelRef },
      });
      await get().refreshModels();
    },

    async refreshModelHealth() {
      const res = await client.query<
        undefined,
        { entries: DesktopModelHealthEntry[] }
      >({
        name: "model.health.list",
      });
      if (Array.isArray(res?.entries)) {
        set({ modelHealthEntries: res.entries });
      }
    },

    async clearModelHealth(params) {
      const res = await client.dispatch<
        { target?: string; all?: boolean },
        { cleared: number; entries: DesktopModelHealthEntry[] }
      >({
        name: "model.health.clear",
        payload: params,
      });
      if (Array.isArray(res?.entries)) {
        set({ modelHealthEntries: res.entries });
      }
    },

    async pauseModelHealth(params) {
      const res = await client.dispatch<
        { target: string; duration?: string; reason?: string },
        { entry: DesktopModelHealthEntry; entries: DesktopModelHealthEntry[] }
      >({
        name: "model.health.pause",
        payload: params,
      });
      if (Array.isArray(res?.entries)) {
        set({ modelHealthEntries: res.entries });
      }
    },

    async probeModelHealth(target): Promise<DesktopModelHealthProbeResult> {
      const res = await client.dispatch<
        { target: string },
        {
          ok: boolean;
          latencyMs?: number;
          error?: string;
          entries: DesktopModelHealthEntry[];
        }
      >({
        name: "model.health.probe",
        payload: { target },
      });
      if (Array.isArray(res?.entries)) {
        set({ modelHealthEntries: res.entries });
      }
      return {
        ok: res?.ok === true,
        ...(typeof res?.latencyMs === "number" ? { latencyMs: res.latencyMs } : {}),
        ...(typeof res?.error === "string" ? { error: res.error } : {}),
      };
    },

  };
}
