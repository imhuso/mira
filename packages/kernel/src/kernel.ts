import semver from "semver";
import type { z } from "zod";
import {
  exportSettingsJsonSchema,
  synthesizePluginConfig,
  validatePluginSettingField,
} from "./config.ts";
import { ContributionRegistry } from "./contribution-registry.ts";
import { EventBus } from "./event-bus.ts";
import { translatePluginMessage } from "./plugin-locale.ts";
import { ServiceRegistry } from "./service-registry.ts";
import type {
  DisposeFn,
  KernelLogger,
  KernelOptions,
  PluginContext,
  PluginEntryConfig,
  PluginManifest,
  PluginPreset,
  PluginRecord,
  PluginSettingValidationResult,
  PluginState,
  PluginStateEvent,
  PluginsFileConfig,
  Unsubscribe,
} from "./types.ts";

const defaultLogger: KernelLogger = {
  warn(message, error) {
    if (error !== undefined) {
      console.warn(`[mira:kernel] ${message}`, error);
    } else {
      console.warn(`[mira:kernel] ${message}`);
    }
  },
  error(message, error) {
    if (error !== undefined) {
      console.error(`[mira:kernel] ${message}`, error);
    } else {
      console.error(`[mira:kernel] ${message}`);
    }
  },
};

interface ManagedPlugin {
  readonly manifest: PluginManifest;
  state: PluginState;
  error?: Error;
  activatedAt?: number;
  currentConfig: unknown;
  disposers: DisposeFn[];
  eventUnsubs: Unsubscribe[];
  configListeners: Set<(config: unknown) => void>;
  invalidateContext?: () => void;
}

export function definePlugin<
  TSettings extends z.ZodType | undefined = undefined,
>(manifest: PluginManifest<TSettings>): PluginManifest<TSettings> {
  return manifest;
}

export class Kernel {
  readonly apiVersion: string;
  readonly events = new EventBus();
  readonly services = new ServiceRegistry();
  readonly contributions = new ContributionRegistry();

  private readonly logger: KernelLogger;
  private readonly language: () => string;
  private readonly plugins = new Map<string, ManagedPlugin>();
  private schemaVersion?: number;
  private preset: PluginPreset = "all";
  private readonly pluginOverrides = new Map<string, PluginEntryConfig>();
  private activationCounter = 0;
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(options: KernelOptions = {}) {
    this.apiVersion = options.apiVersion ?? "1.1.0";
    this.logger = options.logger ?? defaultLogger;
    this.language = options.language ?? (() => "en");
    this.events.setLogger(this.logger);
    this.services.onUnregister(() => {
      void this.reconcile();
    });
    if (options.pluginsConfig) {
      this.applyPluginsConfig(options.pluginsConfig, false);
    }
  }

  register(manifest: PluginManifest): void {
    if (this.plugins.has(manifest.id)) {
      throw new Error(`Plugin "${manifest.id}" is already registered`);
    }
    this.plugins.set(manifest.id, {
      manifest,
      state: "off",
      currentConfig: undefined,
      disposers: [],
      eventUnsubs: [],
      configListeners: new Set(),
    });
  }

  registerAll(manifests: readonly PluginManifest[]): void {
    for (const manifest of manifests) {
      this.register(manifest);
    }
  }

  /**
   * Replaces an existing plugin manifest (used for external plugin hot-reload).
   * Deactivates the previous instance cleanly before registering the updated manifest.
   */
  replace(manifest: PluginManifest): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const existing = this.plugins.get(manifest.id);
      if (existing) {
        if (existing.state === "active") {
          await this.disposePlugin(existing);
        }
        this.plugins.delete(manifest.id);
      }
      this.register(manifest);
    });
  }

  /** Deactivates and forgets a plugin. Its saved enabled state and settings are kept. */
  unregister(id: string): Promise<void> {
    return this.enqueueLifecycle(async () => {
      const existing = this.plugins.get(id);
      if (!existing) return;
      if (existing.state === "active") {
        await this.disposePlugin(existing);
      }
      this.transition(existing, "off");
      this.plugins.delete(id);
    });
  }

  setPluginsConfig(config: PluginsFileConfig): void {
    this.applyPluginsConfig(config, true);
  }

  setPluginEnabled(id: string, enabled: boolean): void {
    const existing = this.pluginOverrides.get(id);
    this.pluginOverrides.set(id, {
      id,
      enabled,
      ...(existing?.config !== undefined ? { config: existing.config } : {}),
    });
  }

  setPluginConfig(id: string, config: Record<string, unknown>): void {
    const existing = this.pluginOverrides.get(id);
    this.pluginOverrides.set(id, {
      id,
      ...(existing?.enabled !== undefined ? { enabled: existing.enabled } : {}),
      config,
    });
    const managed = this.plugins.get(id);
    if (managed && managed.state === "active") {
      this.refreshPluginConfig(managed);
    }
  }

  retry(id: string): void {
    const managed = this.plugins.get(id);
    if (!managed) {
      throw new Error(`Plugin "${id}" is not registered`);
    }
    if (managed.state !== "failed") {
      return;
    }
    managed.error = undefined;
    this.transition(managed, "pending");
  }

  getState(id: string): PluginState | undefined {
    return this.plugins.get(id)?.state;
  }

  getError(id: string): Error | undefined {
    return this.plugins.get(id)?.error;
  }

  getPluginRecord(id: string): PluginRecord | undefined {
    const managed = this.plugins.get(id);
    if (!managed) {
      return undefined;
    }
    return this.toPluginRecord(managed);
  }

  listPlugins(): readonly PluginRecord[] {
    const records: PluginRecord[] = [];
    for (const managed of this.plugins.values()) {
      records.push(this.toPluginRecord(managed));
    }
    return records;
  }

  private toPluginRecord(managed: ManagedPlugin): PluginRecord {
    const m = managed.manifest;
    return {
      id: m.id,
      name: m.name ?? m.id,
      ...(m.description !== undefined ? { description: m.description } : {}),
      ...(m.version !== undefined ? { version: m.version } : {}),
      ...(m.author !== undefined ? { author: m.author } : {}),
      builtin: Boolean(m.builtin),
      recommended: Boolean(m.recommended),
      api: m.api,
      ...(m.requires !== undefined ? { requires: m.requires } : {}),
      ...(m.provides !== undefined ? { provides: m.provides } : {}),
      ...(m.extensionPoints !== undefined
        ? { extensionPoints: m.extensionPoints }
        : {}),
      ...(m.readme !== undefined ? { readme: m.readme } : {}),
      ...(m.locales !== undefined ? { locales: m.locales } : {}),
      ...(m.dir !== undefined ? { dir: m.dir } : {}),
      enabled: this.isDesiredEnabled(m),
      essential: Boolean(m.essential),
      state: managed.state,
      ...(managed.error !== undefined ? { error: managed.error } : {}),
      ...(managed.activatedAt !== undefined
        ? { activatedAt: managed.activatedAt }
        : {}),
    };
  }

  getPluginsConfig(): PluginsFileConfig {
    return {
      ...(this.schemaVersion !== undefined
        ? { schemaVersion: this.schemaVersion }
        : {}),
      preset: this.preset,
      plugins: [...this.pluginOverrides.values()],
    };
  }

  getPluginConfig(id: string): Record<string, unknown> {
    const managed = this.plugins.get(id);
    if (!managed) {
      throw new Error(`Plugin "${id}" is not registered`);
    }
    if (managed.state === "active" && managed.currentConfig !== undefined) {
      return { ...(managed.currentConfig as Record<string, unknown>) };
    }
    return { ...(this.computeConfig(managed) as Record<string, unknown>) };
  }

  getPluginConfigOverride(id: string): Record<string, unknown> {
    const override = this.pluginOverrides.get(id);
    return override?.config ? { ...override.config } : {};
  }

  validatePluginSetting(
    id: string,
    key: string,
    rawValue: unknown,
  ): PluginSettingValidationResult {
    const managed = this.plugins.get(id);
    if (!managed) {
      return {
        ok: false,
        field: key,
        reason: `Plugin "${id}" is not registered`,
      };
    }
    return validatePluginSettingField(managed.manifest.settings, key, rawValue);
  }

  getSettingsJsonSchema(id: string): Record<string, unknown> | undefined {
    const managed = this.plugins.get(id);
    if (!managed?.manifest.settings) {
      return undefined;
    }
    return exportSettingsJsonSchema(managed.manifest.settings);
  }

  reconcile(): Promise<void> {
    return this.enqueueLifecycle(() => this.runReconcile());
  }

  dispose(): Promise<void> {
    return this.enqueueLifecycle(() => this.runDispose());
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const next = this.lifecycleChain.then(task, task);
    this.lifecycleChain = next.catch(() => {});
    return next;
  }

  private async runReconcile(): Promise<void> {
    // 1. Prepare desired state transitions before shutdown/startup phases.
    for (const managed of this.plugins.values()) {
      const enabled = this.isDesiredEnabled(managed.manifest);
      if (enabled) {
        if (managed.state === "off" || managed.state === "disposed") {
          managed.error = undefined;
          this.transition(managed, "pending");
        }
      } else {
        if (managed.state === "pending" || managed.state === "failed") {
          managed.error = undefined;
          this.transition(managed, "off");
        }
      }
    }

    // 2. Shutdown phase: compute full closure of plugins that are no longer desired
    //    or whose required services are missing / owned by a plugin being shut down,
    //    then shut them down in reverse activation order (most recently activated first).
    while (true) {
      const toShutdown = new Set<ManagedPlugin>();
      const dyingServices = new Set<string>();

      for (const managed of this.plugins.values()) {
        if (managed.state !== "active") {
          continue;
        }
        if (
          !this.isDesiredEnabled(managed.manifest) ||
          !this.areDependenciesSatisfied(managed.manifest)
        ) {
          toShutdown.add(managed);
          for (const svc of this.services.namesByOwner(managed.manifest.id)) {
            dyingServices.add(svc);
          }
        }
      }

      // Transitively include active plugins depending on any service that will disappear.
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const managed of this.plugins.values()) {
          if (managed.state !== "active" || toShutdown.has(managed)) {
            continue;
          }
          const requires = managed.manifest.requires ?? [];
          if (requires.some((svc) => dyingServices.has(svc))) {
            toShutdown.add(managed);
            for (const svc of this.services.namesByOwner(managed.manifest.id)) {
              dyingServices.add(svc);
            }
            expanded = true;
          }
        }
      }

      if (toShutdown.size === 0) {
        break;
      }

      const ordered = [...toShutdown].sort(
        (a, b) => (b.activatedAt ?? 0) - (a.activatedAt ?? 0),
      );

      for (const target of ordered) {
        await this.disposePlugin(target);
        this.transition(target, "disposed");
      }
    }

    // 3. Startup phase: repeatedly activate pending plugins whose deps are satisfied.
    //    Also re-queue desired plugins that were disposed during shutdown once a
    //    replacement service provider satisfies their dependencies in this reconcile.
    let progress = true;
    while (progress) {
      progress = false;
      const readyWave: ManagedPlugin[] = [];
      for (const managed of this.plugins.values()) {
        if (
          managed.state === "disposed" &&
          this.isDesiredEnabled(managed.manifest) &&
          this.areDependenciesSatisfied(managed.manifest)
        ) {
          managed.error = undefined;
          this.transition(managed, "pending");
        }
        if (managed.state !== "pending") {
          continue;
        }
        if (!semver.satisfies(this.apiVersion, managed.manifest.api)) {
          const err = new Error(
            `Plugin "${managed.manifest.id}" requires host API "${managed.manifest.api}", current is "${this.apiVersion}"`,
          );
          managed.error = err;
          this.logger.error(err.message);
          this.transition(managed, "failed", err);
          progress = true;
          continue;
        }

        if (!this.areDependenciesSatisfied(managed.manifest)) {
          continue;
        }

        readyWave.push(managed);
      }

      if (readyWave.length > 0) {
        const results = await Promise.all(
          readyWave.map((managed) => this.activatePlugin(managed)),
        );
        if (results.some(Boolean)) {
          progress = true;
        }
      }
    }
  }

  private async runDispose(): Promise<void> {
    const active = [...this.plugins.values()]
      .filter((p) => p.state === "active")
      .sort((a, b) => (b.activatedAt ?? 0) - (a.activatedAt ?? 0));

    for (const managed of active) {
      await this.disposePlugin(managed);
      this.transition(managed, "disposed");
    }
  }

  private applyPluginsConfig(
    config: PluginsFileConfig,
    notifyActive: boolean,
  ): void {
    this.schemaVersion = config.schemaVersion;
    this.preset = config.preset ?? "all";
    this.pluginOverrides.clear();
    for (const entry of config.plugins ?? []) {
      this.pluginOverrides.set(entry.id, entry);
    }
    if (notifyActive) {
      for (const managed of this.plugins.values()) {
        if (managed.state === "active") {
          this.refreshPluginConfig(managed);
        }
      }
    }
  }

  private isDesiredEnabled(manifest: PluginManifest): boolean {
    const override = this.pluginOverrides.get(manifest.id);
    if (override?.enabled !== undefined) {
      return override.enabled;
    }
    if (manifest.builtin !== true || manifest.defaultEnabled === false) {
      return false;
    }
    if (this.preset === "essentials") {
      return Boolean(manifest.essential);
    }
    return true;
  }

  private areDependenciesSatisfied(manifest: PluginManifest): boolean {
    const requires = manifest.requires ?? [];
    for (const serviceName of requires) {
      if (!this.services.has(serviceName)) {
        return false;
      }
    }
    return true;
  }

  private computeConfig(managed: ManagedPlugin): unknown {
    const override = this.pluginOverrides.get(managed.manifest.id);
    return synthesizePluginConfig(
      managed.manifest.settings,
      override?.config,
      this.logger,
      managed.manifest.id,
    );
  }

  private refreshPluginConfig(managed: ManagedPlugin): void {
    const nextConfig = this.computeConfig(managed);
    managed.currentConfig = nextConfig;
    for (const listener of managed.configListeners) {
      try {
        listener(nextConfig);
      } catch (err) {
        this.logger.error(
          `onConfig listener threw in plugin "${managed.manifest.id}"`,
          err,
        );
      }
    }
  }

  private async activatePlugin(managed: ManagedPlugin): Promise<boolean> {
    const pluginId = managed.manifest.id;
    managed.currentConfig = this.computeConfig(managed);
    managed.disposers = [];
    managed.eventUnsubs = [];
    managed.configListeners.clear();

    let contextActive = true;
    const assertContextActive = (method: string) => {
      if (!contextActive) {
        throw new Error(
          `Cannot call ctx.${method}() on disposed plugin "${pluginId}"`,
        );
      }
    };
    managed.invalidateContext = () => {
      contextActive = false;
    };

    const ctx: PluginContext<unknown> = {
      provide: <T>(name: string, impl: T) => {
        assertContextActive("provide");
        this.services.register(name, impl, pluginId);
      },
      service: <T = unknown>(name: string): T => {
        assertContextActive("service");
        return this.services.get<T>(name);
      },
      tryService: <T = unknown>(name: string): T | undefined => {
        assertContextActive("tryService");
        return this.services.tryGet<T>(name);
      },
      contribute: <T = unknown>(point: string, item: T) => {
        assertContextActive("contribute");
        return this.contributions.add(point, item, pluginId);
      },
      contributions: <T = unknown>(point: string): readonly T[] => {
        assertContextActive("contributions");
        return this.contributions.getAll<T>(point);
      },
      onContributionsChange: (handler: (point: string) => void) => {
        assertContextActive("onContributionsChange");
        const unsub = this.contributions.onChange(handler);
        managed.eventUnsubs.push(unsub);
        return unsub;
      },
      on: <T = unknown>(event: string, handler: (payload: T) => void) => {
        assertContextActive("on");
        const unsub = this.events.on(event, handler);
        managed.eventUnsubs.push(unsub);
        return unsub;
      },
      emit: <T = unknown>(event: string, payload: T) => {
        assertContextActive("emit");
        this.events.emit(event, payload);
      },
      t: (key, params) =>
        translatePluginMessage(managed.manifest.locales, this.language(), key, params),
      get config() {
        return managed.currentConfig;
      },
      onConfig: (handler: (config: unknown) => void) => {
        assertContextActive("onConfig");
        managed.configListeners.add(handler);
        return () => {
          managed.configListeners.delete(handler);
        };
      },
      onDispose: (fn: DisposeFn) => {
        assertContextActive("onDispose");
        managed.disposers.push(fn);
      },
    };

    try {
      await managed.manifest.apply(ctx as PluginContext<never>);
      managed.activatedAt = ++this.activationCounter;
      managed.error = undefined;
      this.transition(managed, "active");
      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.logger.error(`Plugin "${pluginId}" failed during apply`, error);
      await this.disposePlugin(managed);
      managed.error = error;
      this.transition(managed, "failed", error);
      return false;
    }
  }

  private async disposePlugin(managed: ManagedPlugin): Promise<void> {
    const pluginId = managed.manifest.id;
    managed.invalidateContext?.();
    managed.invalidateContext = undefined;

    // Run onDispose hooks in reverse order; errors are logged and never abort cleanup.
    for (let i = managed.disposers.length - 1; i >= 0; i--) {
      const fn = managed.disposers[i];
      if (!fn) {
        continue;
      }
      try {
        await fn();
      } catch (err) {
        this.logger.error(
          `onDispose hook threw in plugin "${pluginId}"`,
          err,
        );
      }
    }
    managed.disposers = [];

    for (const unsub of managed.eventUnsubs) {
      try {
        unsub();
      } catch (err) {
        this.logger.error(
          `Event unsubscribe failed in plugin "${pluginId}"`,
          err,
        );
      }
    }
    managed.eventUnsubs = [];
    managed.configListeners.clear();

    this.services.unregisterByOwner(pluginId);
    this.contributions.removeByOwner(pluginId);
    managed.activatedAt = undefined;
  }

  private transition(
    managed: ManagedPlugin,
    to: PluginState,
    error?: Error,
  ): void {
    const from = managed.state;
    if (from === to) {
      return;
    }
    managed.state = to;
    const event: PluginStateEvent = {
      id: managed.manifest.id,
      from,
      to,
      ...(error !== undefined ? { error } : {}),
    };
    this.events.emit("kernel:plugin.state", event);
  }
}

export function createKernel(options?: KernelOptions): Kernel {
  return new Kernel(options);
}
