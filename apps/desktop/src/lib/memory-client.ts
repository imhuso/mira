import { getCoreClient } from "../store/session-store.ts";

export const MEMORY_CHANGED_EVENT = "mira:memory-changed";

export function emitMemoryChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(MEMORY_CHANGED_EVENT));
  }
}

export interface MemoryCapabilitiesView {
  readonly recall: boolean;
  readonly reflect: boolean;
  readonly mentalModels: boolean;
  readonly dedupe: boolean;
}

export interface MemoryProviderView {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly ownerPluginId: string;
  readonly capabilities: MemoryCapabilitiesView;
  readonly active: boolean;
}

export interface MemoryMentalModelView {
  readonly name: string;
  readonly body: string;
}

export type MemoryScopeView =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly key: string; readonly rootPath?: string };

export interface EffectiveMemoryConfigView {
  readonly provider: string;
  readonly inject: boolean;
  readonly scoping: "per-project" | "global";
  readonly retainEveryNTurns: number;
  readonly recallTimeoutMs: number;
  readonly injectMaxChars: number;
}

export interface MemoryOverrideLayerView {
  readonly provider?: string;
  readonly inject?: boolean;
  readonly scoping?: "per-project" | "global";
  readonly retainEveryNTurns?: number;
  readonly recallTimeoutMs?: number;
  readonly injectMaxChars?: number;
  /** `memory.<providerId>` values set in this layer. */
  readonly [providerId: string]: unknown;
}

export type MemoryConfigSourceView = "default" | "global" | "project" | "local";

export interface MemoryConfigSourcesView {
  readonly provider: MemoryConfigSourceView;
  readonly inject: MemoryConfigSourceView;
  readonly scoping: MemoryConfigSourceView;
  readonly retainEveryNTurns: MemoryConfigSourceView;
  readonly recallTimeoutMs: MemoryConfigSourceView;
  readonly injectMaxChars: MemoryConfigSourceView;
}

export interface MemoryLocalizedText {
  readonly zh: string;
  readonly en: string;
}

/** A setting declared by the active provider, with its effective value. */
export interface MemoryProviderOptionView {
  readonly key: string;
  readonly type: "url" | "text";
  readonly label: MemoryLocalizedText;
  readonly description?: MemoryLocalizedText;
  readonly default?: string;
  readonly value: string;
  readonly source: MemoryConfigSourceView;
}

export interface MemoryStatusView {
  readonly cwd: string | null;
  readonly scope: MemoryScopeView;
  readonly bankName: string | null;
  readonly available: boolean;
  readonly lastError: string | null;
  readonly activeProviderId: string | null;
  readonly activeProvider: MemoryProviderView | null;
  readonly config: EffectiveMemoryConfigView;
  readonly globalConfig?: EffectiveMemoryConfigView;
  readonly sources?: MemoryConfigSourcesView;
  readonly overrides?: {
    readonly project: MemoryOverrideLayerView;
    readonly local: MemoryOverrideLayerView;
  };
  readonly providers: readonly MemoryProviderView[];
  readonly providerOptions: readonly MemoryProviderOptionView[];
  readonly mentalModels: readonly MemoryMentalModelView[];
}

export interface MemoryItemView {
  readonly id: string;
  readonly content: string;
  readonly context?: string;
  readonly createdAt: string;
}

export async function fetchMemoryStatus(opts?: {
  readonly cwd?: string;
  readonly global?: boolean;
}): Promise<MemoryStatusView> {
  return getCoreClient().query<
    { cwd?: string; global?: boolean },
    MemoryStatusView
  >({
    name: "memory.status",
    params: {
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.global !== undefined ? { global: opts.global } : {}),
    },
  });
}

export async function listMemoriesRpc(opts?: {
  readonly cwd?: string;
  readonly global?: boolean;
  readonly offset?: number;
  readonly limit?: number;
}): Promise<readonly MemoryItemView[]> {
  return getCoreClient().query<
    { cwd?: string; global?: boolean; offset?: number; limit?: number },
    readonly MemoryItemView[]
  >({
    name: "memory.list",
    params: {
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.global !== undefined ? { global: opts.global } : {}),
      ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    },
  });
}

export async function addMemoryRpc(input: {
  readonly content: string;
  readonly context?: string;
  readonly global?: boolean;
  readonly cwd?: string;
}): Promise<{ readonly ok: true }> {
  const res = await getCoreClient().dispatch<typeof input, { readonly ok: true }>({
    name: "memory.add",
    payload: input,
  });
  emitMemoryChanged();
  return res;
}

export async function forgetMemoryRpc(input: {
  readonly id: string;
  readonly global?: boolean;
  readonly cwd?: string;
}): Promise<{ readonly ok: true; readonly id: string }> {
  const res = await getCoreClient().dispatch<
    typeof input,
    { readonly ok: true; readonly id: string }
  >({
    name: "memory.forget",
    payload: input,
  });
  emitMemoryChanged();
  return res;
}

export async function searchMemoriesRpc(input: {
  readonly query: string;
  readonly limit?: number;
  readonly global?: boolean;
  readonly cwd?: string;
}): Promise<readonly MemoryItemView[]> {
  return getCoreClient().query<typeof input, readonly MemoryItemView[]>({
    name: "memory.search",
    params: input,
  });
}

export async function reflectMemoryRpc(input: {
  readonly question: string;
  readonly global?: boolean;
  readonly cwd?: string;
}): Promise<{ readonly answer: string }> {
  return getCoreClient().query<typeof input, { readonly answer: string }>({
    name: "memory.reflect",
    params: input,
  });
}

export async function setMemoryConfigRpc(
  key: string,
  value: unknown,
  scope: "global" | "project" | "local" = "global",
  cwd?: string,
): Promise<MemoryStatusView> {
  const res = await getCoreClient().dispatch<
    {
      key: string;
      value: unknown;
      scope: "global" | "project" | "local";
      cwd?: string;
    },
    MemoryStatusView
  >({
    name: "memory.config.set",
    payload: cwd ? { key, value, scope, cwd } : { key, value, scope },
  });
  emitMemoryChanged();
  return res;
}
