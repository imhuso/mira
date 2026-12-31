import type { z } from "zod";

export type PluginState = "off" | "pending" | "active" | "failed" | "disposed";

export type PluginPreset = "essentials" | "all";

export type DisposeFn = () => void | Promise<void>;

export type Unsubscribe = () => void;

export interface PluginSettingText {
  readonly label?: string;
  readonly description?: string;
  /** Labels of enum values, keyed by value. */
  readonly options?: Readonly<Record<string, string>>;
}

/** What a plugin says in one language. Anything left out falls back to English. */
export interface PluginLocale {
  readonly name?: string;
  readonly description?: string;
  /** Markdown shown on the plugin detail page. */
  readonly readme?: string;
  /** Texts of the settings form, keyed by settings field. */
  readonly settings?: Readonly<Record<string, PluginSettingText>>;
  /** Texts the plugin reads at run time with `ctx.t(key)`. */
  readonly messages?: Readonly<Record<string, string>>;
}

/** Locale packs keyed by language tag, e.g. `en` or `zh-CN`. */
export type PluginLocales = Readonly<Record<string, PluginLocale>>;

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
  /**
   * Text from the plugin's own `locales` in the current interface language, falling back to
   * English and then to the key. `{{name}}` placeholders are filled from `params`.
   * Call it when the text is shown, so that a language change takes effect.
   */
  t(key: string, params?: Readonly<Record<string, string | number>>): string;
  readonly config: TConfig;
  onConfig(handler: (config: TConfig) => void): Unsubscribe;
  onDispose(fn: DisposeFn): void;
}

export interface PluginManifest<
  TSettings extends z.ZodType | undefined = z.ZodType | undefined,
> {
  readonly id: string;
  /** English name. Other languages go into `locales`. */
  readonly name?: string;
  /** English description. Other languages go into `locales`. */
  readonly description?: string;
  readonly version?: string;
  readonly author?: string;
  readonly builtin?: boolean;
  readonly recommended?: boolean;
  readonly extensionPoints?: readonly string[];
  /** English Markdown shown on the plugin detail page. Other languages go into `locales`. */
  readonly readme?: string;
  readonly locales?: PluginLocales;
  /** Directory an external plugin was loaded from. Set by the loader. */
  readonly dir?: string;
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
  readonly readme?: string;
  readonly locales?: PluginLocales;
  readonly dir?: string;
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
  /** Current interface language tag, read on every `ctx.t()` call. Defaults to English. */
  readonly language?: () => string;
}

export interface PluginStateEvent {
  readonly id: string;
  readonly from: PluginState;
  readonly to: PluginState;
  readonly error?: Error;
}
