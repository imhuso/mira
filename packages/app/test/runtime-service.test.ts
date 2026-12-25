import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  PermissionMode,
  RuntimeCapabilities,
  RuntimeDescriptor,
  RuntimeEvent,
  RuntimeInstallProgress,
  RuntimeManagedInstallSpec,
  RuntimeSession,
  RuntimeSource,
  RuntimeState,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  RUNTIME_INSTALL_PROGRESS_TOPIC,
  RuntimeService,
  SessionService,
} from "../src/index.ts";

function makeTempConfig(): { dir: string; store: MiraConfigStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-runtime-test-"));
  return {
    dir,
    store: new MiraConfigStore(path.join(dir, "config.yml")),
  };
}

function makeStubRuntime(opts: {
  id: string;
  label?: string;
  source?: RuntimeSource;
  state?: RuntimeState;
  version?: string;
  requiredVersion?: string;
  unavailableReason?: string;
  capabilities?: Partial<RuntimeCapabilities>;
  installSpec?: RuntimeManagedInstallSpec;
  onRestart?: () => Promise<void> | void;
  onDispose?: () => Promise<void> | void;
}): AgentRuntime & {
  readonly promptedSessionIds: string[];
  customPath?: string;
  setState(next: RuntimeState, reason?: string): void;
} {
  let state: RuntimeState = opts.state ?? "ready";
  let source: RuntimeSource = opts.source ?? "bundled";
  let unavailableReason = opts.unavailableReason;
  let customPath: string | undefined;
  let seq = 0;
  const promptedSessionIds: string[] = [];
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: true,
    thinkingStream: false,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: false,
    costTracking: false,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: true,
    permissionModes: ["review", "default", "auto", "turbo"],
    ...opts.capabilities,
  };

  const makeSession = (sessionId: string): RuntimeSession => ({
    ref: { runtimeId: opts.id, sessionId },
    async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
      promptedSessionIds.push(`${opts.id}:${sessionId}:${input.text}`);
      yield { type: "text.delta", text: `[${opts.id}] ${input.text}` };
      yield { type: "turn.end", reason: "done" };
    },
    async abort() {},
    async setModel() {},
    async respond() {},
    async dispose() {},
  });

  const rt: AgentRuntime & {
    readonly promptedSessionIds: string[];
    customPath?: string;
    setState(next: RuntimeState, reason?: string): void;
  } = {
    id: opts.id,
    promptedSessionIds,
    get customPath() {
      return customPath;
    },
    setState(next: RuntimeState, reason?: string) {
      state = next;
      unavailableReason = reason;
    },
    capabilities: () => ({ ...caps }),
    describe: (): RuntimeDescriptor => {
      if (opts.installSpec && !customPath) {
        const execPath = path.join(
          opts.installSpec.homeDir ?? "",
          "bin",
          opts.installSpec.platforms["darwin-arm64"]?.executable ?? "tool",
        );
        const installed = fs.existsSync(execPath);
        return {
          id: opts.id,
          label: opts.label ?? opts.id.toUpperCase(),
          source: "managed",
          state: installed ? "ready" : "not-installed",
          ...(installed ? { version: opts.installSpec.version } : {}),
          requiredVersion: opts.installSpec.version,
          ...(!installed ? { unavailableReason: `${opts.id} is not installed` } : {}),
        };
      }
      return {
        id: opts.id,
        label: opts.label ?? opts.id.toUpperCase(),
        source: customPath ? "external" : source,
        state,
        ...(opts.version ? { version: opts.version } : {}),
        ...(opts.requiredVersion ? { requiredVersion: opts.requiredVersion } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
      };
    },
    ...(opts.installSpec
      ? {
          installSpec: () => opts.installSpec,
          setCustomPath: (p: string | undefined) => {
            customPath = p;
            source = p ? "external" : "managed";
          },
        }
      : {}),
    ...(opts.onRestart
      ? {
          restart: async () => {
            await opts.onRestart?.();
          },
        }
      : {}),
    ...(opts.onDispose
      ? {
          dispose: async () => {
            await opts.onDispose?.();
          },
        }
      : {}),
    async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
      return makeSession(`${opts.id}-s-${++seq}`);
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref.sessionId);
    },
    async listModels(): Promise<readonly ModelInfo[]> {
      return [{ id: "m1", name: "M1", provider: "p1" }];
    },
    supportedApis: () => ["openai-completions"],
  };

  return rt;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("RuntimeService & multi-runtime SessionService", () => {
  it("lists registered runtimes, switches global runtime, and restarts runtime via RPC", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);

    let restarted = 0;
    const kernel = createKernel();
    const pi = makeStubRuntime({ id: "pi", label: "PI", source: "bundled", state: "ready" });
    const alt = makeStubRuntime({
      id: "alt",
      label: "Alt Agent",
      source: "managed",
      state: "ready",
      onRestart: () => {
        restarted++;
      },
    });
    const missing = makeStubRuntime({
      id: "missing",
      label: "Missing Agent",
      source: "managed",
      state: "not-installed",
      unavailableReason: "CLI not found",
    });

    kernel.contributions.add(RUNTIME_POINT, pi, "runtime-pi");
    kernel.contributions.add(RUNTIME_POINT, alt, "runtime-alt");
    kernel.contributions.add(RUNTIME_POINT, missing, "runtime-missing");

    const models = new ModelService(kernel, { configStore: store });
    const runtimes = new RuntimeService(kernel, { configStore: store });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runtimes,
    );

    const listed = (await router.dispatch("runtime.list")) as Array<{
      id: string;
      active: boolean;
      source: RuntimeSource;
      state: RuntimeState;
      supportsRestart: boolean;
    }>;
    expect(listed.map((r) => [r.id, r.active, r.source, r.state])).toEqual([
      ["pi", true, "bundled", "ready"],
      ["alt", false, "managed", "ready"],
      ["missing", false, "managed", "not-installed"],
    ]);
    expect(listed.find((r) => r.id === "alt")?.supportsRestart).toBe(true);

    // Rejects unavailable runtime
    await expect(
      router.dispatch("runtime.set", { id: "missing" }),
    ).rejects.toThrow(/CLI not found/);

    // Switches to available runtime
    const setRes = (await router.dispatch("runtime.set", { id: "alt" })) as {
      ok: boolean;
      runtime: RuntimeDescriptor;
    };
    expect(setRes.ok).toBe(true);
    expect(setRes.runtime.id).toBe("alt");
    expect(setRes.runtime.state).toBe("ready");
    expect(store.read().runtime).toBe("alt");

    // Restart
    const restartRes = (await router.dispatch("runtime.restart", {
      id: "alt",
    })) as { ok: boolean; restarted: boolean };
    expect(restartRes.ok).toBe(true);
    expect(restartRes.restarted).toBe(true);
    expect(restarted).toBe(1);
  });

  it("never lets a model-routed-only runtime become the global default runtime", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);

    const kernel = createKernel();
    const pi = makeStubRuntime({ id: "pi", label: "PI" });
    const routed = makeStubRuntime({
      id: "routed",
      label: "Routed Agent",
      source: "external",
      capabilities: { modelRoutedOnly: true },
    });
    kernel.contributions.add(RUNTIME_POINT, routed, "runtime-routed");
    kernel.contributions.add(RUNTIME_POINT, pi, "runtime-pi");

    const models = new ModelService(kernel, { configStore: store });
    const runtimes = new RuntimeService(kernel, { configStore: store });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runtimes,
    );

    // Even when registered first, it is never picked as the implicit default.
    expect(runtimes.getConfiguredRuntimeId()).toBe("pi");

    // Both `runtime.set` and `config.set runtime` reject it without touching config.
    await expect(
      router.dispatch("runtime.set", { id: "routed" }),
    ).rejects.toMatchObject({ code: "RUNTIME_NOT_SELECTABLE" });
    await expect(
      router.dispatch("config.set", { key: "runtime", value: "routed" }),
    ).rejects.toMatchObject({ code: "RUNTIME_NOT_SELECTABLE" });
    expect(store.read().runtime).toBeUndefined();

    // A stale configured value falls back to a selectable runtime.
    store.update((cur) => ({ ...cur, runtime: "routed" }));
    expect(runtimes.getConfiguredRuntimeId()).toBe("pi");
    const listed = (await router.dispatch("runtime.list")) as Array<{
      id: string;
      active: boolean;
      capabilities: RuntimeCapabilities;
    }>;
    expect(listed.find((r) => r.id === "pi")?.active).toBe(true);
    expect(listed.find((r) => r.id === "routed")?.active).toBe(false);
    expect(
      listed.find((r) => r.id === "routed")?.capabilities.modelRoutedOnly,
    ).toBe(true);
  });

  it("installs managed runtime atomically with integrity check, progress events, uninstall, and custom path", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);
    const homeDir = path.join(dir, "runtimes", "managed-agent");

    const payloadBytes = Buffer.from("#!/bin/sh\necho managed-agent 1.2.3\n", "utf8");
    const sha512 = crypto.createHash("sha512").update(payloadBytes).digest("base64");
    const integrity = `sha512-${sha512}`;

    let disposedCount = 0;
    const kernel = createKernel();
    const managed = makeStubRuntime({
      id: "managed-agent",
      label: "Managed Agent",
      source: "managed",
      state: "not-installed",
      onDispose: () => {
        disposedCount += 1;
      },
      installSpec: {
        version: "1.2.3",
        homeDir,
        platforms: {
          "darwin-arm64": {
            url: "https://example.invalid/managed-agent-1.2.3.bin",
            integrity,
            archive: "raw",
            executable: "bin/managed-agent",
          },
        },
      },
    });
    const pi = makeStubRuntime({
      id: "pi",
      label: "PI",
      source: "bundled",
      state: "ready",
    });
    kernel.contributions.add(RUNTIME_POINT, pi, "runtime-pi");
    kernel.contributions.add(RUNTIME_POINT, managed, "runtime-managed-agent");

    const progressEvents: RuntimeInstallProgress[] = [];
    kernel.events.on(RUNTIME_INSTALL_PROGRESS_TOPIC, (ev) => {
      progressEvents.push(ev as RuntimeInstallProgress);
    });

    const fakeFetch: typeof fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payloadBytes.subarray(0, 10));
          controller.enqueue(payloadBytes.subarray(10));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(payloadBytes.byteLength) },
      });
    }) as typeof fetch;

    const models = new ModelService(kernel, { configStore: store });
    const runtimes = new RuntimeService(kernel, {
      configStore: store,
      platformKey: "darwin-arm64",
      fetchImpl: fakeFetch,
    });
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(
      kernel,
      sessions,
      models,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runtimes,
    );

    // Before install: not-installed
    const before = await runtimes.describe("managed-agent");
    expect(before.source).toBe("managed");
    expect(before.state).toBe("not-installed");

    // Pre-existing session data in homeDir must survive install & uninstall
    fs.mkdirSync(homeDir, { recursive: true });
    const sessionDbPath = path.join(homeDir, "sessions.sqlite");
    fs.writeFileSync(sessionDbPath, "keep-me", "utf8");

    // Install via RPC
    const installRes = (await router.dispatch("runtime.install", {
      id: "managed-agent",
    })) as { ok: boolean; runtime: RuntimeDescriptor };
    expect(installRes.ok).toBe(true);
    expect(installRes.runtime.state).toBe("ready");
    expect(installRes.runtime.version).toBe("1.2.3");
    expect(fs.existsSync(path.join(homeDir, "bin", "bin", "managed-agent"))).toBe(true);
    expect(fs.readFileSync(sessionDbPath, "utf8")).toBe("keep-me");
    expect(disposedCount).toBe(1);

    // No temp directories left behind
    const leftoverTmp = fs
      .readdirSync(homeDir)
      .filter((name) => name.startsWith(".install-") || name.startsWith(".bin-old-"));
    expect(leftoverTmp).toEqual([]);

    // Progress phases emitted in order
    const phases = progressEvents.map((e) => e.phase);
    expect(phases).toContain("downloading");
    expect(phases).toContain("verifying");
    expect(phases).toContain("extracting");
    expect(phases).toContain("installing");
    expect(phases.at(-1)).toBe("done");

    // Set custom path -> switches to external & persists in MiraConfig
    const pathRes = (await router.dispatch("runtime.path.set", {
      id: "managed-agent",
      path: "/opt/custom/managed-agent",
    })) as { ok: boolean; path: string | null; runtime: RuntimeDescriptor };
    expect(pathRes.ok).toBe(true);
    expect(pathRes.path).toBe("/opt/custom/managed-agent");
    expect(pathRes.runtime.source).toBe("external");
    expect(store.read().runtimePaths?.["managed-agent"]).toBe(
      "/opt/custom/managed-agent",
    );

    // Clear custom path -> restores managed
    const resetRes = (await router.dispatch("runtime.path.set", {
      id: "managed-agent",
      path: "",
    })) as { ok: boolean; path: string | null; runtime: RuntimeDescriptor };
    expect(resetRes.ok).toBe(true);
    expect(resetRes.path).toBeNull();
    expect(resetRes.runtime.source).toBe("managed");
    expect(store.read().runtimePaths).toBeUndefined();

    // Create a session belonging to managed-agent -> uninstall requires force
    await runtimes.setGlobalRuntime("managed-agent");
    const sess = await sessions.createSession({
      cwd: dir,
      model: { provider: "p1", id: "m1" },
    });
    await sessions.prompt(sess.id, { text: "hello" });

    await expect(
      router.dispatch("runtime.uninstall", { id: "managed-agent" }),
    ).rejects.toThrow(/session/i);
    expect(fs.existsSync(path.join(homeDir, "bin"))).toBe(true);

    // Uninstall with force=true removes bin/, preserves session data, and falls back default runtime to bundled PI
    const uninstallRes = (await router.dispatch("runtime.uninstall", {
      id: "managed-agent",
      force: true,
    })) as {
      ok: boolean;
      removed: boolean;
      runtime: RuntimeDescriptor;
      fallbackRuntimeId?: string;
    };
    expect(uninstallRes.ok).toBe(true);
    expect(uninstallRes.removed).toBe(true);
    expect(uninstallRes.runtime.state).toBe("not-installed");
    expect(uninstallRes.fallbackRuntimeId).toBe("pi");
    expect(store.read().runtime).toBe("pi");
    expect(runtimes.getConfiguredRuntimeId()).toBe("pi");
    expect(fs.existsSync(path.join(homeDir, "bin"))).toBe(false);
    expect(fs.readFileSync(sessionDbPath, "utf8")).toBe("keep-me");
  });

  it("leaves no partial files when download drops mid-stream or integrity check fails", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);
    const homeDir = path.join(dir, "runtimes", "flaky");

    const goodPayload = Buffer.from("expected-binary-content", "utf8");
    const integrity = `sha512-${crypto.createHash("sha512").update(goodPayload).digest("base64")}`;

    const kernel = createKernel();
    const flaky = makeStubRuntime({
      id: "flaky",
      label: "Flaky",
      source: "managed",
      state: "not-installed",
      installSpec: {
        version: "1.0.0",
        homeDir,
        platforms: {
          "darwin-arm64": {
            url: "https://example.invalid/flaky.bin",
            integrity,
            archive: "raw",
            executable: "flaky",
          },
        },
      },
    });
    kernel.contributions.add(RUNTIME_POINT, flaky, "runtime-flaky");

    // 1. Mid-stream network disconnect
    const interruptedFetch: typeof fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(goodPayload.subarray(0, 6));
          controller.error(new Error("ECONNRESET"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(goodPayload.byteLength) },
      });
    }) as typeof fetch;

    const runtimesInterrupted = new RuntimeService(kernel, {
      configStore: store,
      platformKey: "darwin-arm64",
      fetchImpl: interruptedFetch,
    });

    await expect(runtimesInterrupted.install("flaky")).rejects.toThrow(/ECONNRESET/i);
    expect(fs.existsSync(path.join(homeDir, "bin"))).toBe(false);
    expect(fs.readdirSync(homeDir)).toEqual([]);
    expect((await runtimesInterrupted.describe("flaky")).state).toBe("not-installed");

    // 2. Integrity mismatch
    const tamperedFetch: typeof fetch = (async () =>
      new Response(Buffer.from("tampered-bytes", "utf8"), {
        status: 200,
      })) as typeof fetch;

    const runtimesTampered = new RuntimeService(kernel, {
      configStore: store,
      platformKey: "darwin-arm64",
      fetchImpl: tamperedFetch,
    });

    await expect(runtimesTampered.install("flaky")).rejects.toThrow(
      /integrity verification failed/i,
    );
    expect(fs.existsSync(path.join(homeDir, "bin"))).toBe(false);
    expect(fs.readdirSync(homeDir)).toEqual([]);
  });

  it("keeps started sessions pinned to their runtime while new/empty sessions follow global setting", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);

    const kernel = createKernel();
    const pi = makeStubRuntime({ id: "pi" });
    const alt = makeStubRuntime({ id: "alt" });
    kernel.contributions.add(RUNTIME_POINT, pi, "runtime-pi");
    kernel.contributions.add(RUNTIME_POINT, alt, "runtime-alt");

    new RuntimeService(kernel, { configStore: store });
    const sessions = new SessionService(kernel);

    // 1. Start session A on PI and send first prompt
    const sessA = await sessions.createSession({ cwd: dir });
    expect(sessA.runtimeId).toBe("pi");
    await sessions.prompt(sessA.id, { text: "hello pi" });
    expect(pi.promptedSessionIds).toHaveLength(1);

    // 2. Create empty session B before switching (no messages yet)
    const sessB = await sessions.createSession({ cwd: dir });
    expect(sessB.runtimeId).toBe("pi");

    // 3. Switch global runtime to alt
    const runtimeSvc = kernel.services.get<RuntimeService>("runtimes");
    await runtimeSvc.setGlobalRuntime("alt");

    // 4. Started session A continues on PI
    await sessions.prompt(sessA.id, { text: "still pi" });
    expect(pi.promptedSessionIds).toHaveLength(2);
    expect(sessions.getSession(sessA.id)?.runtimeId).toBe("pi");

    // 5. Empty session B locks to alt on first message
    await sessions.prompt(sessB.id, { text: "first on alt" });
    expect(alt.promptedSessionIds).toHaveLength(1);
    expect(sessions.getSession(sessB.id)?.runtimeId).toBe("alt");

    // 6. Newly created session C starts on alt
    const sessC = await sessions.createSession({ cwd: dir });
    expect(sessC.runtimeId).toBe("alt");
  });

  it("makes sessions read-only without switching runtime when their runtime becomes unavailable", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);

    const kernel = createKernel();
    const pi = makeStubRuntime({ id: "pi" });
    const alt = makeStubRuntime({ id: "alt" });
    kernel.contributions.add(RUNTIME_POINT, pi, "runtime-pi");
    const unsubAlt = kernel.contributions.add(RUNTIME_POINT, alt, "runtime-alt");

    const runtimeSvc = new RuntimeService(kernel, { configStore: store });
    const sessions = new SessionService(kernel);

    await runtimeSvc.setGlobalRuntime("alt");
    const sess = await sessions.createSession({ cwd: dir });
    await sessions.prompt(sess.id, { text: "turn 1" });
    expect(alt.promptedSessionIds).toHaveLength(1);

    // Simulate runtime disabled/unregistered
    unsubAlt();

    // Summary is still readable
    expect(sessions.getSession(sess.id)?.runtimeId).toBe("alt");

    // Continuing fails with RUNTIME_UNAVAILABLE and does NOT fall back to pi
    await expect(
      sessions.prompt(sess.id, { text: "turn 2" }),
    ).rejects.toThrow(/not available|disabled/i);
    expect(pi.promptedSessionIds).toHaveLength(0);
  });

  it("enforces runtime capabilities for permissionModes and rewind", async () => {
    const { dir, store } = makeTempConfig();
    tempDirs.push(dir);

    const kernel = createKernel();
    const restricted = makeStubRuntime({
      id: "restricted",
      capabilities: {
        rewind: "none",
        permissionModes: ["review", "default"] as readonly PermissionMode[],
      },
    });
    kernel.contributions.add(RUNTIME_POINT, restricted, "runtime-restricted");

    new RuntimeService(kernel, { configStore: store });
    const sessions = new SessionService(kernel);
    const sess = await sessions.createSession({ cwd: dir });
    await sessions.prompt(sess.id, { text: "turn 1" });

    // Unsupported permission mode rejected
    await expect(
      sessions.setPermissionMode(sess.id, "turbo"),
    ).rejects.toThrow(/does not support permission mode/);

    // Supported permission mode allowed
    const updated = await sessions.setPermissionMode(sess.id, "review");
    expect(updated.permissionMode).toBe("review");

    // Conversation-only rewind rejected when capabilities.rewind === false
    await expect(
      sessions.rollbackSession(sess.id, { turnIndex: 0, restoreFiles: false }),
    ).rejects.toThrow(/does not support conversation rewind/);
  });
});
