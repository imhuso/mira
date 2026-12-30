#!/usr/bin/env bun
import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  CoreRpcRouter,
  ModelService,
  RuntimeService,
  SecretService,
  SessionService,
  StorageArea,
  WorkspaceCapabilityService,
} from "@mira/app";
import type { Kernel, PluginsFileConfig } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import type { ServiceSupervisor } from "@mira/supervisor-api";
import type { DaemonMode } from "@mira/ui-api";
import { runCli, type CliIo } from "./cli-runner.ts";
import {
  defaultCoreLockPath,
  tryAcquireCoreLock,
  type CoreInstanceLock,
} from "./core-lock.ts";
import {
  DEFAULT_CORE_HTTP_PORT,
  defaultRunFilePath,
  readOrCreateJumpSecret,
  removeCoreRunFile,
  writeCoreRunFile,
} from "./run-file.ts";
import type { RunningCoreServer } from "./ws-server.ts";

export {
  formatCommandHelp,
  formatDomainHelp,
  formatHumanOutput,
  formatTopLevelHelp,
  parseCommandArgs,
  resolveCliLocalPath,
  runCli,
  type CliIo,
  type CliRunOptions,
  type ParseCommandArgsOptions,
} from "./cli-runner.ts";
export {
  defaultCoreLockPath,
  tryAcquireCoreLock,
  type CoreInstanceLock,
} from "./core-lock.ts";
export {
  DEFAULT_CORE_HTTP_PORT,
  defaultRunFilePath,
  readCoreRunFile,
  readOrCreateJumpSecret,
  removeCoreRunFile,
  writeCoreRunFile,
  type CoreRunInfo,
} from "./run-file.ts";

const SELF_CHECK_DISPOSE_TIMEOUT_MS = 10_000;

export interface ServeOptions {
  readonly configPath?: string;
  readonly miraConfigPath?: string;
  readonly secrets?: SecretService;
  readonly pluginsConfig?: PluginsFileConfig;
  readonly runtime?: AgentRuntime;
  readonly host?: string;
  readonly port?: number;
  readonly preferredPort?: number;
  readonly listen?: boolean;
  readonly token?: string;
  readonly jumpSecret?: string;
  readonly maxPayload?: number;
  readonly allowedOrigins?: readonly string[];
  /** One-shot headless CLI mode: disables auto-resume, automations scheduler, and plugin watcher. */
  readonly headless?: boolean;
  /** Startup check on a copy of the data (implies `headless`): never starts or continues work. */
  readonly probe?: boolean;
  /** Path to write runtime connection info (0600). Pass false to skip. */
  readonly runFilePath?: string | false;
  /** Path to SQLite state DB (defaults to ~/.mira/state.sqlite when listen=true; pass false to skip). */
  readonly storePath?: string | false;
  /** Optional pre-constructed Store instance (e.g. for testing). */
  readonly store?: Store;
  /** Optional OS background service supervisor adapter (defaults to launchd on macOS). */
  readonly supervisor?: ServiceSupervisor;
  /** Hosting mode of this Core process (`launchd` | `sidecar` | `foreground`). */
  readonly daemonMode?: DaemonMode;
  /** Optional single-instance lock path to acquire during `startCore` (released on `dispose`). */
  readonly lockFilePath?: string | false;
  /** Optional self-shutdown callback invoked by `DaemonService` after restart/handoff RPCs. */
  readonly requestSelfShutdown?: () => void;
  /** Optional external plugin directories to scan (defaults to ~/.mira/plugins; pass false to skip). */
  readonly externalPluginDirs?: readonly string[] | false;
}

export interface MiraCoreHandle {
  readonly kernel: Kernel;
  readonly runtimes: RuntimeService;
  readonly models: ModelService;
  readonly capabilities: WorkspaceCapabilityService;
  readonly sessions: SessionService;
  readonly router: CoreRpcRouter;
  readonly store?: Store;
  readonly server?: RunningCoreServer;
  dispose(): Promise<void>;
}

export async function startCore(
  options: ServeOptions = {},
): Promise<MiraCoreHandle> {
  const headless = options.headless === true || options.probe === true;
  let ownedLock: CoreInstanceLock | null = null;
  if (typeof options.lockFilePath === "string") {
    ownedLock = tryAcquireCoreLock(options.lockFilePath);
    if (!ownedLock) {
      throw new Error(
        `Another Mira Core instance already holds lock "${options.lockFilePath}"`,
      );
    }
  }

  try {
    const startedAt = new Date().toISOString();
    const [
      appMod,
      modelApiMod,
      kernelMod,
      pluginsAllMod,
      piMod,
      dimMod,
      agyMod,
      sqliteMod,
      launchdMod,
      sandboxApiMod,
      sandboxMod,
      wsMod,
    ] = await Promise.all([
      import("@mira/app"),
      import("@mira/model-api"),
      import("@mira/kernel"),
      import("@mira/plugins-all"),
      options.runtime ? Promise.resolve(null) : import("@mira/runtime-pi"),
      options.runtime ? Promise.resolve(null) : import("@mira/runtime-dim"),
      options.runtime ? Promise.resolve(null) : import("@mira/runtime-agy"),
      !options.store && typeof options.storePath === "string"
        ? import("@mira/store-sqlite")
        : Promise.resolve(null),
      options.supervisor
        ? Promise.resolve(null)
        : import("@mira/supervisor-launchd"),
      import("@mira/sandbox-api"),
      import("@mira/sandbox-macos"),
      options.listen ? import("./ws-server.ts") : Promise.resolve(null),
    ]);

  // Register resolved product version in-memory for outbound runtime/provider User-Agent headers.
  modelApiMod.setMiraProductVersion(appMod.resolveDefaultCoreVersion());

  const {
    CoreRpcRouter,
    MiraConfigStore,
    ModelService,
    resolveCoreLocale,
    RuntimeService,
    SessionService,
    STORAGE_AREA_EXTENSION_POINT,
    WorkspaceCapabilityService,
  } = appMod;
  const {
    createKernel,
    loadExternalPlugins,
    migratePluginsConfigOnStartup,
    parsePluginsYaml,
    RUNTIME_POINT,
    serializePluginsYaml,
  } = kernelMod;
  const { builtinPlugins } = pluginsAllMod;

  let pluginsConfig = options.pluginsConfig;
  if (!pluginsConfig && options.configPath) {
    const pluginsFileExists = fs.existsSync(options.configPath);
    const parsedPluginsConfig = pluginsFileExists
      ? parsePluginsYaml(await readFile(options.configPath, "utf8"))
      : undefined;
    const configDir = path.dirname(options.configPath);
    const resolvedMiraConfigPath =
      options.miraConfigPath ?? path.join(configDir, "config.yml");
    const resolvedStorePath =
      typeof options.storePath === "string" && options.storePath !== ":memory:"
        ? options.storePath
        : path.join(configDir, "state.sqlite");
    const isExistingInstall =
      pluginsFileExists ||
      fs.existsSync(resolvedMiraConfigPath) ||
      fs.existsSync(resolvedStorePath);
    // Frozen lists below: never add optional plugins introduced later.
    const migrated = migratePluginsConfigOnStartup({
      existing: parsedPluginsConfig,
      isExistingInstall,
      // Bundled and enabled by default before schema v2; keeps them enabled once reinstalled.
      legacyDefaultEnabledIds: [
        "models-magpie",
        "memory-hindsight",
      ],
      // Bundled or built-in and enabled by default before schema v3; keeps them enabled on upgrade.
      legacyV2DefaultEnabledIds: [
        "telegram",
        "weixin",
        "secretary",
      ],
    });
    pluginsConfig = migrated.config;
    if (migrated.changed) {
      try {
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(options.configPath, serializePluginsYaml(migrated.config), {
          mode: 0o600,
        });
      } catch (err) {
        console.warn("[plugins] Failed to persist migrated plugins.yml:", err);
      }
    }
  }

  const kernel = createKernel({
    ...(pluginsConfig ? { pluginsConfig } : {}),
    language: () =>
      resolveCoreLocale(
        kernel.services.tryGet<InstanceType<typeof MiraConfigStore>>("mira.config.store")?.read()
          .language,
      ),
  });

  const contributeRuntimeStorageArea = (rt: unknown, owner: string): void => {
    if (
      rt &&
      typeof rt === "object" &&
      "storageArea" in rt &&
      typeof (rt as { storageArea?: unknown }).storageArea === "function"
    ) {
      const area = (rt as { storageArea: () => StorageArea }).storageArea();
      kernel.contributions.add(STORAGE_AREA_EXTENSION_POINT, area, owner);
    }
  };

  // Adapter info records (e.g. prompt-cache warming results with token usage) go
  // to stderr: stdout carries the machine-readable ready line for the desktop shell.
  const runtime =
    options.runtime ??
    piMod!.createPiRuntime({
      logger: { info: (message) => process.stderr.write(`${message}\n`) },
    });
  kernel.contributions.add(RUNTIME_POINT, runtime, `runtime-${runtime.id}`);
  contributeRuntimeStorageArea(runtime, `runtime-${runtime.id}`);
  kernel.services.register("runtime", runtime);
  if (!options.runtime && dimMod) {
    const dimRuntime = dimMod.createDimRuntime();
    kernel.contributions.add(RUNTIME_POINT, dimRuntime, `runtime-${dimRuntime.id}`);
    contributeRuntimeStorageArea(dimRuntime, `runtime-${dimRuntime.id}`);
  }
  if (!options.runtime && agyMod) {
    const agyDataDir = options.configPath
      ? path.join(path.dirname(options.configPath), "runtimes", "agy")
      : undefined;
    const agyRuntime = agyMod.createAgyRuntime({
      ...(agyDataDir ? { dataDir: agyDataDir } : {}),
      logger: { info: (message) => process.stderr.write(`${message}\n`) },
    });
    kernel.contributions.add(RUNTIME_POINT, agyRuntime, `runtime-${agyRuntime.id}`);
    contributeRuntimeStorageArea(agyRuntime, `runtime-${agyRuntime.id}`);
  }

  let store: Store | undefined = options.store;
  const ownsStore = !store && typeof options.storePath === "string";
  if (ownsStore && sqliteMod) {
    store = sqliteMod.createSqliteStore({
      filename: options.storePath as string,
    });
  }
  if (store) {
    kernel.services.register("store", store);
  }

  const supervisor =
    options.supervisor ?? launchdMod!.createLaunchdSupervisor();
  kernel.services.register("supervisor", supervisor);

  const sandbox = sandboxMod.createMacosSandboxProvider();
  kernel.contributions.add(
    sandboxApiMod.SANDBOX_PROVIDER_POINT,
    sandbox,
    `sandbox-${sandbox.id}`,
  );

  const models = new ModelService(kernel, {
    ...(options.miraConfigPath
      ? { configStore: new MiraConfigStore(options.miraConfigPath) }
      : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
  });

  const runtimes = new RuntimeService(kernel, {
    configStore: models.configStore,
  });

  const capabilities = new WorkspaceCapabilityService(kernel, {
    configStore: models.configStore,
    secrets: models.secrets,
  });

  kernel.registerAll(builtinPlugins);
  if (options.externalPluginDirs !== false) {
    const ext = await loadExternalPlugins(
      Array.isArray(options.externalPluginDirs)
        ? options.externalPluginDirs
        : undefined,
    );
    for (const plugin of ext.plugins) {
      try {
        kernel.register(plugin);
      } catch (err) {
        console.warn(
          `[plugins] Failed to register external plugin "${plugin.id}":`,
          err,
        );
      }
    }
    for (const loadErr of ext.errors) {
      console.warn(
        `[plugins] External plugin load error (${loadErr.dir}): ${loadErr.reason}`,
      );
    }
  }
  await kernel.reconcile();
  models.syncProviders();

  const sessions = new SessionService(kernel);
  await sessions.hydrateFromStore();
  const router = new CoreRpcRouter(
    kernel,
    sessions,
    models,
    undefined,
    {
      ...(options.configPath ? { pluginsConfigPath: options.configPath } : {}),
      ...(headless ? { headless: true } : {}),
      ...(options.probe ? { probe: true } : {}),
      ...(options.daemonMode ? { daemonMode: options.daemonMode } : {}),
      startedAt,
      ...(options.requestSelfShutdown
        ? { requestSelfShutdown: options.requestSelfShutdown }
        : {}),
    },
    capabilities,
    undefined,
    undefined,
    runtimes,
  );
  // Second reconcile pass activates L4 application-layer plugins that declare
  // `requires: ["app"]` / `["sessions"]` / `["channels"]` now that router services exist.
  await kernel.reconcile();
  // Wait for store-backed services (agents, inbox, teams, etc.) to finish hydrating
  // before auto-resuming interrupted lead sessions so they receive accurate subagent
  // recovery status instead of racing or re-dispatching duplicates.
  await router.waitForHydration();
  // Auto-resume main sessions interrupted by an unexpected Core/desktop exit (E2),
  // and start resident upgrade confirmation / rollback notification hooks.
  let pruneStartupTimer: ReturnType<typeof setTimeout> | undefined;
  let prunePeriodicTimer: ReturnType<typeof setInterval> | undefined;
  if (!headless) {
    router.daemon.startLifecycleChecks();
    router.update.start();
    sessions.triggerAutoResume();
    void router.usage.startBackfillInBackground();
    if (store?.pruneStaleData) {
      pruneStartupTimer = setTimeout(() => {
        pruneStartupTimer = undefined;
        router.storage.runScheduledPrune();
        void router.storage.compressEventsInBackground();
      }, 15_000);
      pruneStartupTimer.unref?.();
      prunePeriodicTimer = setInterval(() => {
        router.storage.runScheduledPrune();
        void router.storage.compressEventsInBackground();
      }, 24 * 60 * 60 * 1_000);
      prunePeriodicTimer.unref?.();
    }
  }

  let server: RunningCoreServer | undefined;
  let writtenRunFilePath: string | undefined;
  if (options.listen) {
    const resolvedJumpSecret =
      options.jumpSecret ??
      (typeof options.runFilePath === "string"
        ? await readOrCreateJumpSecret(options.runFilePath)
        : undefined);
    server = await wsMod!.startCoreWsServer(router, {
      ...(options.host ? { host: options.host } : {}),
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.preferredPort !== undefined
        ? { preferredPort: options.preferredPort }
        : {}),
      ...(options.token ? { token: options.token } : {}),
      ...(resolvedJumpSecret ? { jumpSecret: resolvedJumpSecret } : {}),
      ...(options.maxPayload !== undefined
        ? { maxPayload: options.maxPayload }
        : {}),
      ...(options.allowedOrigins
        ? { allowedOrigins: options.allowedOrigins }
        : {}),
    });

    if (typeof options.runFilePath === "string") {
      await writeCoreRunFile(
        {
          pid: process.pid,
          host: server.host,
          port: server.port,
          url: server.url,
          wsUrl: server.wsUrl,
          token: server.token,
          startedAt,
        },
        options.runFilePath,
      );
      writtenRunFilePath = options.runFilePath;
    }
  }

  return {
    kernel,
    runtimes,
    models,
    capabilities,
    sessions,
    router,
    ...(store ? { store } : {}),
    ...(server ? { server } : {}),
    async dispose(): Promise<void> {
      try {
        if (pruneStartupTimer !== undefined) {
          clearTimeout(pruneStartupTimer);
          pruneStartupTimer = undefined;
        }
        if (prunePeriodicTimer !== undefined) {
          clearInterval(prunePeriodicTimer);
          prunePeriodicTimer = undefined;
        }
        if (server && writtenRunFilePath) {
          await removeCoreRunFile(server.token, writtenRunFilePath);
        }
        if (server) {
          await server.close();
        }
        await router.dispose();
        await sessions.disposeAll();
        capabilities.dispose();
        models.dispose();
        await runtimes.disposeAll();
        await kernel.dispose();
        if (ownsStore && store) {
          await store.close();
        }
      } finally {
        ownedLock?.release();
      }
    },
  };
  } catch (err) {
    ownedLock?.release();
    throw err;
  }
}

/**
 * Backward-compatible M0 helper that starts Mira Core without binding a socket.
 */
export async function startServer(options: ServeOptions = {}): Promise<Kernel> {
  const core = await startCore({ ...options, listen: false });
  return core.kernel;
}

export async function executeCli(
  argv: readonly string[],
  options: {
    runFilePath?: string;
    runtime?: AgentRuntime;
    io?: CliIo;
    noHeadlessFallback?: boolean;
  } = {},
): Promise<number> {
  return runCli(argv, {
    ...options,
    startHeadlessCore: async (runtime) => {
      const miraHome =
        process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
      const defaultPluginsPath =
        process.env.MIRA_PLUGINS_PATH?.trim() ||
        path.join(miraHome, "plugins.yml");
      const defaultMiraConfigPath = process.env.MIRA_CONFIG_PATH?.trim() || undefined;
      const defaultStorePath =
        process.env.MIRA_STORE_PATH?.trim() ||
        (await import("@mira/store-sqlite")).defaultMiraSqlitePath();
      const core = await startCore({
        listen: false,
        headless: true,
        runFilePath: false,
        ...(defaultMiraConfigPath ? { miraConfigPath: defaultMiraConfigPath } : {}),
        ...(runtime
          ? { runtime }
          : {
              configPath: defaultPluginsPath,
              storePath: defaultStorePath,
            }),
      });
      return {
        dispatch: (method, params) =>
          core.router.dispatch(method, params, { kind: "local", surface: "cli" }),
        dispose: () => core.dispose(),
      };
    },
  });
}

async function main(argv: readonly string[]): Promise<void> {
  const command = argv[0];

  if (command === "__privacy-model-worker") {
    const { runPrivacyModelWorker } = await import("@mira/plugins-all");
    await runPrivacyModelWorker(argv[1]!);
    return;
  }

  if (command === "__agy-readonly-hook") {
    const { runAgyReadOnlyHook } = await import("@mira/runtime-agy");
    await runAgyReadOnlyHook(argv[1] ?? "");
    return;
  }

  if (command === "__agy-deny-builtin-hook") {
    const { runAgyDenyBuiltinHook } = await import("@mira/runtime-agy");
    runAgyDenyBuiltinHook();
    return;
  }

  if (command && command !== "serve" && command !== "__ts-lsp-worker") {
    const code = await executeCli(argv);
    process.exitCode = code;
    return;
  }

  if (command === "__ts-lsp-worker") {
    const { runTsLspWorker } = await import("@mira/app");
    await runTsLspWorker();
    return;
  }

  const serveArgs = command === "serve" ? argv.slice(1) : argv;
  const readFlag = (flag: string): string | undefined => {
    const idx = serveArgs.indexOf(flag);
    return idx !== -1 ? serveArgs[idx + 1] : undefined;
  };

  const miraHome =
    process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  const configPath =
    readFlag("--config") ??
    (process.env.MIRA_PLUGINS_PATH?.trim() ||
      path.join(miraHome, "plugins.yml"));
  const miraConfigPath =
    readFlag("--mira-config") ??
    (process.env.MIRA_CONFIG_PATH?.trim() || undefined);
  const storePathFlag = readFlag("--store");
  const host = readFlag("--host");
  const portRaw = readFlag("--port");
  const port = portRaw !== undefined ? Number(portRaw) : undefined;
  const preferredPortRaw =
    readFlag("--preferred-port") ?? process.env.MIRA_CORE_PORT?.trim();
  const preferredPortParsed =
    preferredPortRaw !== undefined && preferredPortRaw !== ""
      ? Number(preferredPortRaw)
      : undefined;
  const preferredPort =
    preferredPortParsed !== undefined &&
    Number.isInteger(preferredPortParsed) &&
    preferredPortParsed > 0
      ? preferredPortParsed
      : DEFAULT_CORE_HTTP_PORT;
  const once = serveArgs.includes("--once");
  const selfCheck = serveArgs.includes("--self-check");
  const watchUpgrade = serveArgs.includes("--watch-upgrade");
  const watchStdin = serveArgs.includes("--watch-stdin");

  if (watchUpgrade) {
    const { runUpgradeWatchdog } = await import("./upgrade-watchdog.ts");
    await runUpgradeWatchdog(miraHome);
    return;
  }

  if (selfCheck) {
    const appMod = await import("@mira/app");
    // The caller removes this directory if it has to kill the check.
    const tmpSelfCheckDir = fs.mkdtempSync(
      path.join(os.tmpdir(), appMod.selfCheckDirPrefix(process.pid)),
    );
    try {
      const sqliteMod = await import("@mira/store-sqlite");
      const realStorePath =
        storePathFlag ??
        (process.env.MIRA_STORE_PATH?.trim() ||
          sqliteMod.defaultMiraSqlitePath());
      const dryRunStorePath = path.join(tmpSelfCheckDir, "state.sqlite");
      if (realStorePath !== ":memory:" && fs.existsSync(realStorePath)) {
        fs.copyFileSync(realStorePath, dryRunStorePath);
        for (const suffix of ["-wal", "-shm"]) {
          const side = `${realStorePath}${suffix}`;
          if (fs.existsSync(side)) {
            fs.copyFileSync(side, `${dryRunStorePath}${suffix}`);
          }
        }
      }
      const realMiraConfigPath =
        miraConfigPath ?? appMod.resolveDefaultMiraConfigPath();
      const dryRunMiraConfigPath = path.join(tmpSelfCheckDir, "config.yml");
      if (fs.existsSync(realMiraConfigPath)) {
        fs.copyFileSync(realMiraConfigPath, dryRunMiraConfigPath);
      }
      const dryRunPluginsConfigPath = path.join(tmpSelfCheckDir, "plugins.yml");
      if (configPath && fs.existsSync(configPath)) {
        fs.copyFileSync(configPath, dryRunPluginsConfigPath);
      }
      const probeCore = await startCore({
        configPath: dryRunPluginsConfigPath,
        miraConfigPath: dryRunMiraConfigPath,
        listen: false,
        probe: true,
        runFilePath: false,
        storePath: dryRunStorePath,
      });
      const probeActive = probeCore.kernel
        .listPlugins()
        .filter((p) => p.state === "active").length;
      const probePlugins = probeCore.kernel.listPlugins().length;
      const probeApiVersion = probeCore.kernel.apiVersion;
      // The new version has started, which is what this checks; slow cleanup must not fail it.
      await Promise.race([
        probeCore.dispose(),
        new Promise((resolve) => setTimeout(resolve, SELF_CHECK_DISPOSE_TIMEOUT_MS)),
      ]);
      fs.rmSync(tmpSelfCheckDir, { recursive: true, force: true });
      fs.writeSync(
        1,
        `${JSON.stringify({
          event: "core.self_check",
          ok: true,
          version: appMod.resolveDefaultCoreVersion(),
          commit: appMod.resolveDefaultCoreCommit(),
          apiVersion: probeApiVersion,
          plugins: probePlugins,
          active: probeActive,
        })}\n`,
      );
      // The probe is a one-shot command: plugin runtimes (Telegram long-poll
      // sockets), runtime-spawned MCP servers and third-party exit hooks can
      // outlive dispose() and keep `process.exit` from returning in compiled
      // builds. Bypass exit hooks so `daemon upgrade` self-checks never hang.
      forceExitNow(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          event: "core.self_check",
          ok: false,
          error: msg,
        }),
      );
      fs.rmSync(tmpSelfCheckDir, { recursive: true, force: true });
      forceExitNow(1);
    }
  }

  if (!once) {
    const { evaluateEarlyBootPendingUpgrade } = await import("@mira/app");
    const guard = evaluateEarlyBootPendingUpgrade(miraHome);
    if (guard.action === "rolled_back") {
      console.error(
        `[mira:upgrade] Candidate ${guard.to} failed startup ${Math.max(1, (guard.attempts ?? 1) - 1)} times; automatically rolled back current -> ${guard.from}.`,
      );
      if (process.env.MIRA_DAEMON_MODE?.trim() === "launchd") {
        // The executable changed again. The failing exit below still respawns the service
        // if this helper cannot run.
        const { createLaunchdSupervisor } = await import("@mira/supervisor-launchd");
        const supervisor = createLaunchdSupervisor();
        if (supervisor.supported) {
          await supervisor.restart({ detached: true, reloadManifest: true });
        }
      }
      process.exit(1);
    }
  }

  const daemonMode: DaemonMode =
    process.env.MIRA_DAEMON_MODE?.trim() === "launchd"
      ? "launchd"
      : watchStdin
        ? "sidecar"
        : "foreground";

  const runFilePath = once
    ? false
    : (process.env.MIRA_RUN_FILE?.trim() || defaultRunFilePath());

  let instanceLock: CoreInstanceLock | null = null;
  if (!once && typeof runFilePath === "string") {
    const lockPath = defaultCoreLockPath(runFilePath);
    instanceLock = tryAcquireCoreLock(lockPath);
    if (!instanceLock) {
      console.error(
        `[mira:core] Another Core instance already holds ${lockPath}; exiting cleanly.`,
      );
      process.exitCode = 0;
      return;
    }
  }

  if (!once) {
    const { installProcessGuard } = await import("@mira/app");
    installProcessGuard(miraHome);
  }

  const storePath = once
    ? false
    : (storePathFlag ??
        (process.env.MIRA_STORE_PATH?.trim() ||
          (await import("@mira/store-sqlite")).defaultMiraSqlitePath()));

  let selfShutdownTrigger: (() => void) | undefined;
  let core: MiraCoreHandle;
  try {
    core = await startCore({
      ...(configPath ? { configPath } : {}),
      ...(miraConfigPath ? { miraConfigPath } : {}),
      ...(host ? { host } : {}),
      ...(port !== undefined && Number.isFinite(port)
        ? { port }
        : { preferredPort }),
      listen: !once,
      runFilePath,
      storePath,
      daemonMode,
      requestSelfShutdown: () => {
        selfShutdownTrigger?.();
      },
    });
  } catch (err) {
    instanceLock?.release();
    throw err;
  }

  const activeCount = core.kernel
    .listPlugins()
    .filter((p) => p.state === "active").length;

  const readyInfo = {
    event: "core.ready",
    apiVersion: core.kernel.apiVersion,
    runtimeId: core.sessions.getRuntimeId(),
    plugins: core.kernel.listPlugins().length,
    active: activeCount,
    ...(core.server
      ? {
          url: core.server.url,
          wsUrl: core.server.wsUrl,
          token: core.server.token,
        }
      : {}),
  };
  console.log(JSON.stringify(readyInfo));

  if (once) {
    try {
      await core.dispose();
    } finally {
      instanceLock?.release();
    }
    return;
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await core.dispose();
    } finally {
      instanceLock?.release();
    }
    process.exit(0);
  };
  selfShutdownTrigger = () => void shutdown();
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  if (watchStdin && daemonMode === "sidecar") {
    core.kernel.events.on<{ readonly source?: string }>(
      "ui.navigate",
      (payload) => {
        if (payload?.source !== "ui") {
          console.log(JSON.stringify({ event: "ui.focus" }));
        }
      },
    );
    process.stdin.resume();
    process.stdin.once("end", () => void shutdown());
    process.stdin.once("close", () => void shutdown());
  }
}

// `import.meta.main` is always false in a compiled Windows binary (oven-sh/bun#48689).
declare const Bun: { readonly main: string } | undefined;
if (
  import.meta.main ||
  (typeof Bun !== "undefined" && import.meta.filename === path.resolve(Bun.main))
) {
  await main(process.argv.slice(2));
}

/** Terminates immediately with `code`, skipping `exit` hooks that may block teardown. */
function forceExitNow(code: number): never {
  const really = (process as unknown as { reallyExit?: (c: number) => never })
    .reallyExit;
  if (typeof really === "function") {
    really.call(process, code);
  }
  process.exit(code);
}
