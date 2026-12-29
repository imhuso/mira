import type { z } from "zod";

export type PluginState = "off" | "pending" | "active" | "failed" | "disposed";

export type PluginPreset = "essentials" | "all";

export type DisposeFn = () => void | Promise<void>;

export type Unsubscribe = () => void;

/** Markdown shown on the plugin detail page: one text for every UI language, or one per language. */
export type PluginReadme = string | { readonly zh?: string; readonly en?: string };

export interface PluginContext<TConfig = Record<string, unknown>> {
  provide<T>(name: string, impl: T): void;
  service<T = unknown>(name: string): T;
  tryService<T = unknown>(name: string): T | undefined;
  contribute<T = unknown>(point: string, item: T): Unsubscribe;
  /** Read the currently active contributions of an extension point (e.g. a host reading `issue.provider`). */
  contributions<T = unknown>(point: string): readonly T[];
  /** Subscribe to contribution changes; automatically removed when the plugin is disposed. */
  onContributionsChange(handler: (point: string) => void): Unsubscribe;
  on<T = unknown>(event: string, handler: (payload: T) => void): Unsubscribe;
  emit<T = unknown>(event: string, payload: T): void;
  readonly config: TConfig;
  onConfig(handler: (config: TConfig) => void): Unsubscribe;
  onDispose(fn: DisposeFn): void;
}

export interface PluginManifest<
  TSettings extends z.ZodType | undefined = z.ZodType | undefined,
> {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly version?: string;
  readonly author?: string;
  readonly builtin?: boolean;
  readonly recommended?: boolean;
  readonly extensionPoints?: readonly string[];
  readonly readme?: PluginReadme;
  readonly api: string;
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
  readonly essential?: boolean;
  /** `false` keeps a built-in plugin off until the user enables it. */
  readonly defaultEnabled?: boolean;
  readonly settings?: TSettings;
  apply(
    ctx: PluginContext<
      TSettings extends z.ZodType ? z.output<TSettings> : Record<string, unknown>
    >,
  ): void | Promise<void>;
}

export interface PluginRecord {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly author?: string;
  readonly builtin: boolean;
  readonly recommended: boolean;
  readonly api: string;
  readonly requires?: readonly string[];
  readonly provides?: readonly string[];
  readonly extensionPoints?: readonly string[];
  readonly readme?: PluginReadme;
  readonly enabled: boolean;
  readonly essential: boolean;
  readonly state: PluginState;
  readonly error?: Error;
  readonly activatedAt?: number;
}

export type PluginSettingValidationResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly field: string; readonly reason: string };

export interface PluginEntryConfig {
  readonly id: string;
  readonly enabled?: boolean;
  readonly config?: Record<string, unknown>;
}

export interface PluginsFileConfig {
  readonly schemaVersion?: number;
  readonly preset?: PluginPreset;
  readonly plugins?: readonly PluginEntryConfig[];
}

export interface KernelLogger {
  info?(message: string): void;
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export interface KernelOptions {
  readonly apiVersion?: string;
  readonly pluginsConfig?: PluginsFileConfig;
  readonly logger?: KernelLogger;
}

export interface PluginStateEvent {
  readonly id: string;
  readonly from: PluginState;
  readonly to: PluginState;
  readonly error?: Error;
}
