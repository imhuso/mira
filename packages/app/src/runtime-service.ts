import { RUNTIME_POINT, type Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeDescriptor,
  RuntimeInstallProgress,
  RuntimePlatformKey,
  RuntimeState,
} from "@mira/runtime-api";
import { AppError } from "./errors.ts";
import type { MiraConfigStore } from "./mira-config.ts";
import {
  installManagedRuntime,
  uninstallManagedRuntime,
  type InstallManagedRuntimeOptions,
} from "./runtime-installer.ts";

export const RUNTIME_UPDATED_TOPIC = "runtime.updated";
export const RUNTIME_INSTALL_PROGRESS_TOPIC = "runtime.install.progress";

export function isRuntimeUsableState(state: RuntimeState): boolean {
  return state === "ready" || state === "outdated";
}

export interface RuntimeSessionTracker {
  countSessionsForRuntime(runtimeId: string): number;
  hasActiveTurnsForRuntime(runtimeId: string): boolean;
  waitForIdleRuntime(runtimeId: string): Promise<void>;
}

export interface RuntimeListEntry extends RuntimeDescriptor {
  readonly capabilities: RuntimeCapabilities;
  readonly active: boolean;
  readonly supportsRestart: boolean;
  readonly supportsInstall: boolean;
  readonly supportsCustomPath: boolean;
  readonly customPath?: string;
  readonly sessionCount?: number;
  readonly installProgress?: RuntimeInstallProgress;
}

export interface RuntimeServiceOptions {
  readonly runtimeServiceName?: string;
  readonly configStore?: MiraConfigStore;
  readonly platformKey?: RuntimePlatformKey;
  readonly fetchImpl?: typeof fetch;
  readonly extractArchive?: InstallManagedRuntimeOptions["extractArchive"];
  readonly sessionTracker?: RuntimeSessionTracker;
}

export class RuntimeService {
  private readonly kernel: Kernel;
  private readonly runtimeServiceName: string;
  private readonly explicitConfigStore?: MiraConfigStore;
  private readonly platformKey?: RuntimePlatformKey;
  private readonly fetchImpl?: typeof fetch;
  private readonly extractArchive?: InstallManagedRuntimeOptions["extractArchive"];
  private readonly explicitSessionTracker?: RuntimeSessionTracker;
  private readonly syncedCustomPaths = new Map<string, string | undefined>();
  private readonly installingProgress = new Map<string, RuntimeInstallProgress>();
  private readonly inFlightInstalls = new Map<
    string,
    Promise<{ readonly ok: true; readonly runtime: RuntimeDescriptor }>
  >();

  constructor(kernel: Kernel, options: RuntimeServiceOptions = {}) {
    this.kernel = kernel;
    this.runtimeServiceName = options.runtimeServiceName ?? "runtime";
    this.explicitConfigStore = options.configStore;
    this.platformKey = options.platformKey;
    this.fetchImpl = options.fetchImpl;
    this.extractArchive = options.extractArchive;
    this.explicitSessionTracker = options.sessionTracker;
    if (!kernel.services.has("runtimes")) {
      kernel.services.register("runtimes", this, "core");
    }
    this.syncConfiguredPaths();
  }

  private getConfigStore(): MiraConfigStore | undefined {
    return (
      this.explicitConfigStore ??
      this.kernel.services.tryGet<MiraConfigStore>("mira.config.store")
    );
  }

  private getSessionTracker(): RuntimeSessionTracker | undefined {
    return (
      this.explicitSessionTracker ??
      this.kernel.services.tryGet<RuntimeSessionTracker>("sessions")
    );
  }

  private getConfiguredCustomPath(id: string): string | undefined {
    const raw = this.getConfigStore()?.read().runtimePaths?.[id];
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private syncConfiguredPathFor(rt: AgentRuntime): void {
    if (typeof rt.setCustomPath !== "function") {
      return;
    }
    const configured = this.getConfiguredCustomPath(rt.id);
    if (
      this.syncedCustomPaths.has(rt.id) &&
      this.syncedCustomPaths.get(rt.id) === configured
    ) {
      return;
    }
    this.syncedCustomPaths.set(rt.id, configured);
    void Promise.resolve(rt.setCustomPath(configured)).catch(() => {});
  }

  syncConfiguredPaths(): void {
    for (const rt of this.list()) {
      this.syncConfiguredPathFor(rt);
    }
  }

  list(): readonly AgentRuntime[] {
    const byId = new Map<string, AgentRuntime>();
    for (const rt of this.kernel.contributions.getAll<AgentRuntime>(RUNTIME_POINT)) {
      if (rt && typeof rt.id === "string" && rt.id.trim().length > 0) {
        byId.set(rt.id, rt);
      }
    }
    const fallback = this.kernel.services.tryGet<AgentRuntime>(
      this.runtimeServiceName,
    );
    if (fallback && !byId.has(fallback.id)) {
      byId.set(fallback.id, fallback);
    }
    return [...byId.values()];
  }

  get(id: string): AgentRuntime | undefined {
    const trimmed = id.trim();
    if (!trimmed) {
      return undefined;
    }
    for (const rt of this.list()) {
      if (rt.id === trimmed) {
        this.syncConfiguredPathFor(rt);
        return rt;
      }
    }
    return undefined;
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  /**
   * Whether a runtime is reachable only via model-owned routing and therefore can never be the
   * global default runtime.
   */
  isModelRoutedOnly(rtOrId: AgentRuntime | string): boolean {
    const rt = typeof rtOrId === "string" ? this.get(rtOrId) : rtOrId;
    if (!rt) {
      return false;
    }
    try {
      return rt.capabilities().modelRoutedOnly === true;
    } catch {
      return false;
    }
  }

  getConfiguredRuntimeId(): string {
    const all = this.list();
    const selectable = all.filter((rt) => !this.isModelRoutedOnly(rt));
    const fallbackId = (): string => {
      if (selectable.some((rt) => rt.id === "pi")) {
        return "pi";
      }
      return selectable[0]?.id ?? "pi";
    };
    const configured = this.getConfigStore()?.read().runtime?.trim();
    if (configured && configured.length > 0) {
      const configuredRt = all.find((rt) => rt.id === configured);
      if (configuredRt && this.isModelRoutedOnly(configuredRt)) {
        // A stale/legacy value pointing at a model-routed-only runtime never becomes the default.
        return fallbackId();
      }
      if (
        configuredRt ||
        this.kernel.contributions.getAll<AgentRuntime>(RUNTIME_POINT).length > 0
      ) {
        return configured;
      }
      if (selectable.length > 0) {
        return selectable[0]!.id;
      }
      return configured;
    }
    return fallbackId();
  }

  getActiveRuntime(): AgentRuntime | undefined {
    return this.get(this.getConfiguredRuntimeId());
  }

  async describe(id: string): Promise<RuntimeDescriptor> {
    const trimmed = id.trim();
    const rt = this.get(trimmed);
    if (!rt) {
      return {
        id: trimmed,
        label: trimmed,
        source: "external",
        state: "error",
        unavailableReason: `Runtime "${trimmed}" is not registered or is disabled`,
      };
    }

    const activeProgress = this.installingProgress.get(rt.id);
    if (typeof rt.describe === "function") {
      try {
        const desc = await rt.describe();
        if (activeProgress) {
          return {
            ...desc,
            id: rt.id,
            state: "installing",
          };
        }
        return {
          ...desc,
          id: rt.id,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          id: rt.id,
          label: rt.id,
          source: this.getConfiguredCustomPath(rt.id)
            ? "external"
            : typeof rt.installSpec === "function" && rt.installSpec()
              ? "managed"
              : "bundled",
          state: activeProgress ? "installing" : "error",
          unavailableReason: message,
        };
      }
    }
    return {
      id: rt.id,
      label: rt.id,
      source: "bundled",
      state: activeProgress ? "installing" : "ready",
    };
  }

  async listDescriptors(): Promise<readonly RuntimeListEntry[]> {
    this.syncConfiguredPaths();
    const configuredId = this.getConfiguredRuntimeId();
    const tracker = this.getSessionTracker();
    const runtimes = this.list();
    const entries: RuntimeListEntry[] = [];
    for (const rt of runtimes) {
      const desc = await this.describe(rt.id);
      const customPath = this.getConfiguredCustomPath(rt.id);
      const installProgress = this.installingProgress.get(rt.id);
      const sessionCount = tracker?.countSessionsForRuntime(rt.id);
      entries.push({
        ...desc,
        capabilities: rt.capabilities(),
        active: rt.id === configuredId,
        supportsRestart: typeof rt.restart === "function",
        supportsInstall:
          typeof rt.installSpec === "function" && rt.installSpec() !== undefined,
        supportsCustomPath: typeof rt.setCustomPath === "function",
        ...(customPath ? { customPath } : {}),
        ...(sessionCount !== undefined ? { sessionCount } : {}),
        ...(installProgress ? { installProgress } : {}),
      });
    }
    return entries;
  }

  async ensureAvailable(id: string): Promise<AgentRuntime> {
    const trimmed = id.trim();
    const rt = this.get(trimmed);
    if (!rt) {
      throw new AppError(
        "RUNTIME_NOT_FOUND",
        -32001,
        `Runtime "${trimmed}" is not available or has been disabled`,
        { runtimeId: trimmed },
      );
    }
    const desc = await this.describe(trimmed);
    if (!isRuntimeUsableState(desc.state)) {
      throw new AppError(
        "RUNTIME_UNAVAILABLE",
        -32004,
        desc.unavailableReason ?? `Runtime "${trimmed}" is currently unavailable`,
        {
          runtimeId: trimmed,
          state: desc.state,
          source: desc.source,
          ...(desc.unavailableReason
            ? { unavailableReason: desc.unavailableReason }
            : {}),
        },
      );
    }
    return rt;
  }

  async setGlobalRuntime(id: string): Promise<RuntimeDescriptor> {
    const trimmed = id.trim();
    if (!trimmed) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Runtime id must be a non-empty string",
        { key: "runtime", value: id },
      );
    }
    if (this.isModelRoutedOnly(trimmed)) {
      throw new AppError(
        "RUNTIME_NOT_SELECTABLE",
        -32602,
        `Runtime "${trimmed}" is used automatically when you pick one of its models and cannot be set as the default runtime`,
        { key: "runtime", runtimeId: trimmed },
      );
    }
    await this.ensureAvailable(trimmed);
    const desc = await this.describe(trimmed);
    const store = this.getConfigStore();
    if (store) {
      store.update((cur) => ({ ...cur, runtime: trimmed }));
    }
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: "runtime",
      value: trimmed,
    });
    this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
      reason: "runtime.selected",
      runtimeId: trimmed,
    });
    return desc;
  }

  async install(
    id: string,
  ): Promise<{ readonly ok: true; readonly runtime: RuntimeDescriptor }> {
    const trimmed = id.trim();
    const existing = this.inFlightInstalls.get(trimmed);
    if (existing) {
      return existing;
    }

    const rt = this.get(trimmed);
    if (!rt) {
      throw new AppError(
        "RUNTIME_NOT_FOUND",
        -32001,
        `Runtime "${trimmed}" is not registered`,
        { runtimeId: trimmed },
      );
    }
    const spec = typeof rt.installSpec === "function" ? rt.installSpec() : undefined;
    if (!spec) {
      throw new AppError(
        "RUNTIME_NOT_INSTALLABLE",
        -32004,
        `Runtime "${trimmed}" does not support managed installation`,
        { runtimeId: trimmed },
      );
    }

    const task = (async () => {
      const initialProgress: RuntimeInstallProgress = {
        runtimeId: rt.id,
        phase: "downloading",
        bytesDownloaded: 0,
        percent: 0,
        version: spec.version,
      };
      this.installingProgress.set(rt.id, initialProgress);
      this.kernel.events.emit(RUNTIME_INSTALL_PROGRESS_TOPIC, initialProgress);
      this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
        reason: "runtime.installing",
        runtimeId: rt.id,
      });

      try {
        await installManagedRuntime({
          runtimeId: rt.id,
          spec,
          ...(this.platformKey ? { platformKey: this.platformKey } : {}),
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          ...(this.extractArchive ? { extractArchive: this.extractArchive } : {}),
          onProgress: (progress) => {
            this.installingProgress.set(rt.id, progress);
            this.kernel.events.emit(RUNTIME_INSTALL_PROGRESS_TOPIC, progress);
          },
          beforeReplace: async () => {
            const tracker = this.getSessionTracker();
            if (tracker) {
              await tracker.waitForIdleRuntime(rt.id);
            }
            if (typeof rt.dispose === "function") {
              await Promise.resolve(rt.dispose()).catch(() => {});
            }
          },
        });
        this.installingProgress.delete(rt.id);
        const desc = await this.describe(rt.id);
        this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
          reason: "runtime.installed",
          runtimeId: rt.id,
        });
        // Callers read the provider catalog right after installing, so its
        // providers must be registered before this resolves.
        await this.kernel.services
          .tryGet<{ refresh(): Promise<void> }>("models.runtimeBridge")
          ?.refresh();
        return { ok: true as const, runtime: desc };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.installingProgress.delete(rt.id);
        const errProgress: RuntimeInstallProgress = {
          runtimeId: rt.id,
          phase: "error",
          version: spec.version,
          error: message,
        };
        this.kernel.events.emit(RUNTIME_INSTALL_PROGRESS_TOPIC, errProgress);
        this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
          reason: "runtime.install.failed",
          runtimeId: rt.id,
          error: message,
        });
        throw err;
      } finally {
        this.inFlightInstalls.delete(trimmed);
      }
    })();

    this.inFlightInstalls.set(trimmed, task);
    return task;
  }

  async uninstall(
    id: string,
    opts?: { readonly force?: boolean },
  ): Promise<{
    readonly ok: true;
    readonly id: string;
    readonly removed: boolean;
    readonly runtime: RuntimeDescriptor;
    readonly fallbackRuntimeId?: string;
  }> {
    const trimmed = id.trim();
    if (this.inFlightInstalls.has(trimmed)) {
      throw new AppError(
        "RUNTIME_BUSY",
        -32009,
        `Runtime "${trimmed}" is currently being installed`,
        { runtimeId: trimmed },
      );
    }
    const rt = this.get(trimmed);
    if (!rt) {
      throw new AppError(
        "RUNTIME_NOT_FOUND",
        -32001,
        `Runtime "${trimmed}" is not registered`,
        { runtimeId: trimmed },
      );
    }
    const spec = typeof rt.installSpec === "function" ? rt.installSpec() : undefined;
    if (!spec) {
      throw new AppError(
        "RUNTIME_NOT_INSTALLABLE",
        -32004,
        `Runtime "${trimmed}" does not support managed uninstallation`,
        { runtimeId: trimmed },
      );
    }

    const tracker = this.getSessionTracker();
    if (tracker?.hasActiveTurnsForRuntime(rt.id)) {
      throw new AppError(
        "RUNTIME_BUSY",
        -32009,
        `Cannot uninstall runtime "${rt.id}" while an active turn is running`,
        { runtimeId: rt.id },
      );
    }
    const sessionCount = tracker?.countSessionsForRuntime(rt.id) ?? 0;
    if (sessionCount > 0 && !opts?.force) {
      throw new AppError(
        "RUNTIME_HAS_SESSIONS",
        -32009,
        `Runtime "${rt.id}" still has ${sessionCount} session(s). Pass force=true to uninstall binaries (session data will be preserved).`,
        { runtimeId: rt.id, sessionCount },
      );
    }

    if (typeof rt.dispose === "function") {
      await Promise.resolve(rt.dispose()).catch(() => {});
    }
    const { removed } = uninstallManagedRuntime(rt.id, spec);
    const runtime = await this.describe(rt.id);

    let fallbackRuntimeId: string | undefined;
    if (
      this.getConfiguredRuntimeId() === rt.id &&
      !isRuntimeUsableState(runtime.state)
    ) {
      fallbackRuntimeId = await this.findFallbackRuntimeId(rt.id);
      if (fallbackRuntimeId) {
        const store = this.getConfigStore();
        if (store) {
          store.update((cur) => ({ ...cur, runtime: fallbackRuntimeId }));
        }
        this.kernel.events.emit("config.updated", {
          ok: true,
          key: "runtime",
          value: fallbackRuntimeId,
        });
      }
    }

    this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
      reason: "runtime.uninstalled",
      runtimeId: rt.id,
      ...(fallbackRuntimeId ? { fallbackRuntimeId } : {}),
    });
    return {
      ok: true,
      id: rt.id,
      removed,
      runtime,
      ...(fallbackRuntimeId ? { fallbackRuntimeId } : {}),
    };
  }

  private async findFallbackRuntimeId(
    excludeId: string,
  ): Promise<string | undefined> {
    let firstUsable: string | undefined;
    for (const candidate of this.list()) {
      if (candidate.id === excludeId) {
        continue;
      }
      const desc = await this.describe(candidate.id);
      if (!isRuntimeUsableState(desc.state)) {
        continue;
      }
      if (desc.source === "bundled") {
        return candidate.id;
      }
      if (!firstUsable) {
        firstUsable = candidate.id;
      }
    }
    return firstUsable;
  }

  async setCustomPath(
    id: string,
    customPath?: string,
  ): Promise<{
    readonly ok: true;
    readonly id: string;
    readonly path: string | null;
    readonly runtime: RuntimeDescriptor;
  }> {
    const trimmed = id.trim();
    const rt = this.get(trimmed);
    if (!rt) {
      throw new AppError(
        "RUNTIME_NOT_FOUND",
        -32001,
        `Runtime "${trimmed}" is not registered`,
        { runtimeId: trimmed },
      );
    }
    if (typeof rt.setCustomPath !== "function") {
      throw new AppError(
        "RUNTIME_CUSTOM_PATH_UNSUPPORTED",
        -32004,
        `Runtime "${trimmed}" does not support custom executable paths`,
        { runtimeId: trimmed },
      );
    }

    const normalized =
      typeof customPath === "string" && customPath.trim().length > 0
        ? customPath.trim()
        : undefined;

    const store = this.getConfigStore();
    if (store) {
      store.update((cur) => {
        const nextPaths: Record<string, string> = { ...(cur.runtimePaths ?? {}) };
        if (normalized) {
          nextPaths[rt.id] = normalized;
        } else {
          delete nextPaths[rt.id];
        }
        return {
          ...cur,
          runtimePaths:
            Object.keys(nextPaths).length > 0 ? nextPaths : undefined,
        };
      });
    }

    this.syncedCustomPaths.set(rt.id, normalized);
    await Promise.resolve(rt.setCustomPath(normalized));

    const runtime = await this.describe(rt.id);
    this.kernel.events.emit("config.updated", {
      ok: true,
      key: `runtimePaths.${rt.id}`,
      value: normalized ?? null,
    });
    this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
      reason: "runtime.path.updated",
      runtimeId: rt.id,
    });
    return { ok: true, id: rt.id, path: normalized ?? null, runtime };
  }

  async restart(
    id?: string,
  ): Promise<{ readonly ok: true; readonly id: string; readonly restarted: boolean }> {
    const targetId = id?.trim() || this.getConfiguredRuntimeId();
    const rt = this.get(targetId);
    if (!rt) {
      throw new AppError(
        "RUNTIME_NOT_FOUND",
        -32001,
        `Runtime "${targetId}" is not registered`,
        { runtimeId: targetId },
      );
    }
    if (typeof rt.restart !== "function") {
      return { ok: true, id: targetId, restarted: false };
    }
    await rt.restart();
    this.kernel.events.emit(RUNTIME_UPDATED_TOPIC, {
      reason: "runtime.restarted",
      runtimeId: targetId,
    });
    return { ok: true, id: targetId, restarted: true };
  }

  async disposeAll(): Promise<void> {
    const runtimes = this.list();
    await Promise.allSettled(
      runtimes.map((rt) =>
        typeof rt.dispose === "function"
          ? Promise.resolve(rt.dispose())
          : Promise.resolve(),
      ),
    );
  }
}
