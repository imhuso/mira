/**
 * @mira/memory-api — L2 zero-dependency contracts for memory providers.
 */

export const MEMORY_PROVIDER_EXTENSION_POINT = "memory.provider" as const;

export type MemoryScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly key: string; readonly rootPath?: string };

export interface Memory {
  readonly id: string;
  readonly content: string;
  readonly context?: string;
  readonly createdAt: string;
}

export interface MemoryRetainItem {
  readonly content: string;
  readonly context?: string;
}

export interface MemoryCapabilities {
  readonly recall: boolean;
  readonly reflect: boolean;
  readonly mentalModels: boolean;
  readonly dedupe: boolean;
}

export interface MemoryMentalModel {
  readonly name: string;
  readonly body: string;
}

/** A setting the provider declares; its value is stored at `memory.<providerId>.<key>`. */
export interface MemoryProviderOption {
  readonly key: string;
  /** `url` values must be http or https. */
  readonly type: "url" | "text";
  readonly label: { readonly zh: string; readonly en: string };
  readonly description?: { readonly zh: string; readonly en: string };
  readonly default?: string;
}

/** Values used while the provider is active and the user has not set their own. */
export interface MemoryProviderDefaults {
  readonly scoping?: "per-project" | "global";
  readonly retainEveryNTurns?: number;
  readonly recallTimeoutMs?: number;
}

export interface MemoryProvider {
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly capabilities: MemoryCapabilities;
  readonly options?: readonly MemoryProviderOption[];
  readonly defaults?: MemoryProviderDefaults;
  retain(
    scope: MemoryScope,
    items: readonly MemoryRetainItem[],
    opts?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  recall(
    scope: MemoryScope,
    query: string,
    opts: { readonly limit: number; readonly signal: AbortSignal },
  ): Promise<readonly Memory[]>;
  reflect?(
    scope: MemoryScope,
    question: string,
    opts: { readonly signal: AbortSignal },
  ): Promise<string>;
  mentalModels?(
    scope: MemoryScope,
    opts: { readonly signal: AbortSignal },
  ): Promise<readonly MemoryMentalModel[]>;
  list(
    scope: MemoryScope,
    opts: {
      readonly offset: number;
      readonly limit: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<readonly Memory[]>;
  forget(
    scope: MemoryScope,
    id: string,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  /** Optional display identifier for the active bank / storage file in status output. */
  bankName?(scope: MemoryScope): string;
}
