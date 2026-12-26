import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createKernel,
  definePlugin,
  type KernelLogger,
  type PluginStateEvent,
} from "../src/index.ts";

function createSilentLogger(): KernelLogger & {
  warns: string[];
  errors: string[];
} {
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    warns,
    errors,
    warn(msg) {
      warns.push(msg);
    },
    error(msg) {
      errors.push(msg);
    },
  };
}

describe("Kernel", () => {
  it("starts cleanly with zero plugins", async () => {
    const kernel = createKernel();
    await kernel.reconcile();
    expect(kernel.listPlugins()).toEqual([]);
    expect(kernel.services.names()).toEqual([]);
    await kernel.dispose();
  });

  it("activates plugins in dependency order and shuts down in reverse activation order (LIFO)", async () => {
    const order: string[] = [];

    const pluginC = definePlugin({
      id: "c",
      builtin: true,
      api: "^1",
      requires: ["svc.b"],
      apply(ctx) {
        expect(ctx.service<string>("svc.b")).toBe("from-b");
        order.push("start:c");
        ctx.onDispose(() => {
          order.push("stop:c");
        });
      },
    });

    const pluginB = definePlugin({
      id: "b",
      builtin: true,
      api: "^1",
      requires: ["svc.a"],
      provides: ["svc.b"],
      apply(ctx) {
        expect(ctx.service<string>("svc.a")).toBe("from-a");
        order.push("start:b");
        ctx.provide("svc.b", "from-b");
        ctx.onDispose(() => {
          order.push("stop:b");
        });
      },
    });

    const pluginA = definePlugin({
      id: "a",
      builtin: true,
      api: "^1",
      provides: ["svc.a"],
      apply(ctx) {
        order.push("start:a");
        ctx.provide("svc.a", "from-a");
        ctx.onDispose(() => {
          order.push("stop:a");
        });
      },
    });

    const kernel = createKernel();
    // Register intentionally out of dependency order: C, B, A.
    kernel.registerAll([pluginC, pluginB, pluginA]);
    await kernel.reconcile();

    expect(order).toEqual(["start:a", "start:b", "start:c"]);
    expect(kernel.getState("a")).toBe("active");
    expect(kernel.getState("b")).toBe("active");
    expect(kernel.getState("c")).toBe("active");

    // Disable all via config and reconcile: most recently activated shuts down first.
    kernel.setPluginsConfig({
      preset: "all",
      plugins: [
        { id: "a", enabled: false },
        { id: "b", enabled: false },
        { id: "c", enabled: false },
      ],
    });
    await kernel.reconcile();

    expect(order).toEqual([
      "start:a",
      "start:b",
      "start:c",
      "stop:c",
      "stop:b",
      "stop:a",
    ]);
    expect(kernel.getState("a")).toBe("disposed");
    expect(kernel.getState("b")).toBe("disposed");
    expect(kernel.getState("c")).toBe("disposed");
  });

  it("keeps plugins with missing dependencies in pending until service appears", async () => {
    const consumer = definePlugin({
      id: "consumer",
      builtin: true,
      api: "^1",
      requires: ["runtime"],
      apply(ctx) {
        ctx.provide("consumer.ready", ctx.service<string>("runtime"));
      },
    });

    const kernel = createKernel();
    kernel.register(consumer);
    await kernel.reconcile();

    expect(kernel.getState("consumer")).toBe("pending");
    expect(kernel.services.has("consumer.ready")).toBe(false);

    // Provide the missing service and reconcile again.
    kernel.services.register("runtime", "mock-runtime");
    await kernel.reconcile();

    expect(kernel.getState("consumer")).toBe("active");
    expect(kernel.services.get("consumer.ready")).toBe("mock-runtime");
  });

  it("marks plugin as failed on api version mismatch", async () => {
    const logger = createSilentLogger();
    const incompatible = definePlugin({
      id: "future-plugin",
      builtin: true,
      api: "^2.0.0",
      apply() {
        // never runs
      },
    });

    const kernel = createKernel({ apiVersion: "1.2.0", logger });
    kernel.register(incompatible);
    await kernel.reconcile();

    expect(kernel.getState("future-plugin")).toBe("failed");
    expect(kernel.getError("future-plugin")?.message).toContain("^2.0.0");
  });

  it("isolates apply errors, sets state to failed, and rolls back services, contributions, events, and disposers", async () => {
    const logger = createSilentLogger();
    const received: unknown[] = [];
    const disposed: string[] = [];

    const broken = definePlugin({
      id: "broken",
      builtin: true,
      api: "^1",
      provides: ["broken.svc"],
      apply(ctx) {
        ctx.provide("broken.svc", { ok: true });
        ctx.contribute("command", { id: "broken.cmd" });
        ctx.on("ping", (payload) => received.push(payload));
        ctx.onDispose(() => {
          disposed.push("first");
        });
        ctx.onDispose(() => {
          disposed.push("second");
        });
        throw new Error("boom during apply");
      },
    });

    const healthy = definePlugin({
      id: "healthy",
      builtin: true,
      api: "^1",
      provides: ["healthy.svc"],
      apply(ctx) {
        ctx.provide("healthy.svc", 42);
      },
    });

    const kernel = createKernel({ logger });
    kernel.registerAll([broken, healthy]);
    await kernel.reconcile();

    expect(kernel.getState("broken")).toBe("failed");
    expect(kernel.getError("broken")?.message).toBe("boom during apply");
    expect(kernel.getState("healthy")).toBe("active");

    // Everything registered by `broken` before throwing must be rolled back.
    expect(kernel.services.has("broken.svc")).toBe(false);
    expect(kernel.contributions.getAll("command")).toEqual([]);
    expect(disposed).toEqual(["second", "first"]);

    kernel.events.emit("ping", "hello");
    expect(received).toEqual([]);

    // Healthy plugin was completely unaffected.
    expect(kernel.services.get("healthy.svc")).toBe(42);
  });

  it("cascades shutdown to dependent plugins when a required service disappears", async () => {
    const events: string[] = [];

    const provider = definePlugin({
      id: "provider",
      builtin: true,
      api: "^1",
      provides: ["db"],
      apply(ctx) {
        ctx.provide("db", { connected: true });
        ctx.onDispose(() => {
          events.push("dispose:provider");
        });
      },
    });

    const middle = definePlugin({
      id: "middle",
      builtin: true,
      api: "^1",
      requires: ["db"],
      provides: ["repo"],
      apply(ctx) {
        ctx.provide("repo", { db: ctx.service("db") });
        ctx.onDispose(() => {
          events.push("dispose:middle");
        });
      },
    });

    const leaf = definePlugin({
      id: "leaf",
      builtin: true,
      api: "^1",
      requires: ["repo"],
      apply(ctx) {
        ctx.contribute("ui.panel", { id: "leaf-panel" });
        ctx.onDispose(() => {
          events.push("dispose:leaf");
        });
      },
    });

    const kernel = createKernel();
    kernel.registerAll([provider, middle, leaf]);
    await kernel.reconcile();

    expect(kernel.getState("provider")).toBe("active");
    expect(kernel.getState("middle")).toBe("active");
    expect(kernel.getState("leaf")).toBe("active");

    // Disable only the root provider; middle and leaf must cascade-dispose.
    kernel.setPluginEnabled("provider", false);
    await kernel.reconcile();

    expect(kernel.getState("provider")).toBe("disposed");
    expect(kernel.getState("middle")).toBe("disposed");
    expect(kernel.getState("leaf")).toBe("disposed");
    expect(kernel.services.has("db")).toBe(false);
    expect(kernel.services.has("repo")).toBe(false);
    expect(kernel.contributions.getAll("ui.panel")).toEqual([]);
    expect(events).toEqual([
      "dispose:leaf",
      "dispose:middle",
      "dispose:provider",
    ]);

    // Re-enabling provider brings all three back (disposed -> pending -> active).
    kernel.setPluginEnabled("provider", true);
    await kernel.reconcile();

    expect(kernel.getState("provider")).toBe("active");
    expect(kernel.getState("middle")).toBe("active");
    expect(kernel.getState("leaf")).toBe("active");
  });

  it("supports failed -> pending retry transition", async () => {
    const logger = createSilentLogger();
    let shouldFail = true;

    const flaky = definePlugin({
      id: "flaky",
      builtin: true,
      api: "^1",
      apply(ctx) {
        if (shouldFail) {
          throw new Error("transient failure");
        }
        ctx.provide("flaky.ok", true);
      },
    });

    const transitions: PluginStateEvent[] = [];
    const kernel = createKernel({ logger });
    kernel.events.on<PluginStateEvent>("kernel:plugin.state", (ev) => {
      transitions.push(ev);
    });

    kernel.register(flaky);
    await kernel.reconcile();
    expect(kernel.getState("flaky")).toBe("failed");

    shouldFail = false;
    kernel.retry("flaky");
    expect(kernel.getState("flaky")).toBe("pending");

    await kernel.reconcile();
    expect(kernel.getState("flaky")).toBe("active");
    expect(kernel.services.get("flaky.ok")).toBe(true);
    expect(transitions.map((t) => `${t.from}->${t.to}`)).toEqual([
      "off->pending",
      "pending->failed",
      "failed->pending",
      "pending->active",
    ]);
  });

  it("runs onDispose callbacks in reverse order and continues if one throws", async () => {
    const logger = createSilentLogger();
    const calls: string[] = [];

    const plugin = definePlugin({
      id: "cleanup",
      builtin: true,
      api: "^1",
      apply(ctx) {
        ctx.onDispose(() => {
          calls.push("first");
        });
        ctx.onDispose(() => {
          calls.push("second-throws");
          throw new Error("dispose error");
        });
        ctx.onDispose(() => {
          calls.push("third");
        });
      },
    });

    const kernel = createKernel({ logger });
    kernel.register(plugin);
    await kernel.reconcile();
    await kernel.dispose();

    expect(calls).toEqual(["third", "second-throws", "first"]);
    expect(logger.errors.length).toBe(1);
    expect(kernel.getState("cleanup")).toBe("disposed");
  });

  it("respects essentials preset and notifies onConfig listeners on update", async () => {
    const onConfigSpy = vi.fn();

    const essentialPlugin = definePlugin({
      id: "core-chat",
      builtin: true,
      api: "^1",
      essential: true,
      settings: z.object({
        temperature: z.number().min(0).max(2).default(0.7),
      }),
      apply(ctx) {
        ctx.onConfig(onConfigSpy);
      },
    });

    const optionalPlugin = definePlugin({
      id: "extras",
      builtin: true,
      api: "^1",
      essential: false,
      apply() {},
    });

    const kernel = createKernel({
      pluginsConfig: { preset: "essentials" },
    });
    kernel.registerAll([essentialPlugin, optionalPlugin]);
    await kernel.reconcile();

    expect(kernel.getState("core-chat")).toBe("active");
    expect(kernel.getState("extras")).toBe("off");

    kernel.setPluginConfig("core-chat", { temperature: 1.2 });
    expect(onConfigSpy).toHaveBeenCalledWith({ temperature: 1.2 });
  });

  it("serializes concurrent reconcile() and dispose() calls without double-activation or active leaks", async () => {
    let applyCount = 0;
    const slowPlugin = definePlugin({
      id: "slow",
      builtin: true,
      api: "^1",
      async apply(ctx) {
        applyCount++;
        await new Promise((r) => setTimeout(r, 20));
        ctx.provide("slow.svc", true);
      },
    });

    const kernel = createKernel();
    kernel.register(slowPlugin);

    // Concurrent reconcile calls must not activate the plugin twice.
    await Promise.all([kernel.reconcile(), kernel.reconcile()]);
    expect(applyCount).toBe(1);
    expect(kernel.getState("slow")).toBe("active");

    // Concurrent reconcile + dispose: dispose runs after reconcile and leaves nothing active.
    const r = kernel.reconcile();
    const d = kernel.dispose();
    await Promise.all([r, d]);
    expect(kernel.getState("slow")).toBe("disposed");
    expect(kernel.services.has("slow.svc")).toBe(false);
  });

  it("re-activates downstream consumer in the same reconcile when service provider is replaced", async () => {
    let observedProvider = "";

    const providerA = definePlugin({
      id: "provider-a",
      builtin: true,
      api: "^1",
      provides: ["db"],
      apply(ctx) {
        ctx.provide("db", "A");
      },
    });

    const providerB = definePlugin({
      id: "provider-b",
      builtin: true,
      api: "^1",
      provides: ["db"],
      apply(ctx) {
        ctx.provide("db", "B");
      },
    });

    const consumer = definePlugin({
      id: "consumer",
      builtin: true,
      api: "^1",
      requires: ["db"],
      apply(ctx) {
        observedProvider = ctx.service<string>("db");
      },
    });

    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [
          { id: "provider-a", enabled: true },
          { id: "provider-b", enabled: false },
          { id: "consumer", enabled: true },
        ],
      },
    });
    kernel.registerAll([providerA, providerB, consumer]);
    await kernel.reconcile();

    expect(kernel.getState("provider-a")).toBe("active");
    expect(kernel.getState("consumer")).toBe("active");
    expect(observedProvider).toBe("A");

    // Swap provider-a -> provider-b in a single reconcile.
    kernel.setPluginEnabled("provider-a", false);
    kernel.setPluginEnabled("provider-b", true);
    await kernel.reconcile();

    expect(kernel.getState("provider-a")).toBe("disposed");
    expect(kernel.getState("provider-b")).toBe("active");
    expect(kernel.getState("consumer")).toBe("active");
    expect(observedProvider).toBe("B");
  });

  it("invalidates PluginContext after dispose so async callbacks cannot leak registrations", async () => {
    let leakedCtx: Parameters<Parameters<typeof definePlugin>[0]["apply"]>[0] | undefined;

    const leaky = definePlugin({
      id: "leaky",
      builtin: true,
      api: "^1",
      apply(ctx) {
        leakedCtx = ctx;
      },
    });

    const kernel = createKernel();
    kernel.register(leaky);
    await kernel.reconcile();
    await kernel.dispose();

    expect(() => leakedCtx!.provide("ghost.svc", 1)).toThrow(/disposed/i);
    expect(() => leakedCtx!.contribute("command", { id: "ghost" })).toThrow(/disposed/i);
    expect(() => leakedCtx!.on("evt", () => {})).toThrow(/disposed/i);
    expect(kernel.services.has("ghost.svc")).toBe(false);
    expect(kernel.contributions.getAll("command")).toEqual([]);
  });

  it("isolates throwing event listeners so reconcile is never interrupted", async () => {
    const logger = createSilentLogger();
    const kernel = createKernel({ logger });
    kernel.events.on("kernel:plugin.state", () => {
      throw new Error("listener boom");
    });

    kernel.register(
      definePlugin({
        id: "ok-plugin",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.provide("ok", true);
        },
      }),
    );

    await kernel.reconcile();
    expect(kernel.getState("ok-plugin")).toBe("active");
    expect(logger.errors.length).toBeGreaterThan(0);
  });

  it("rejects undefined service impl and enforces owner on unregister", async () => {
    const kernel = createKernel();
    expect(() => kernel.services.register("bad", undefined)).toThrow(/undefined/i);

    kernel.services.register("owned.svc", "v1", "owner-a");
    expect(kernel.services.unregister("owned.svc")).toBe(false);
    expect(kernel.services.unregister("owned.svc", "wrong-owner")).toBe(false);
    expect(kernel.services.has("owned.svc")).toBe(true);
    expect(kernel.services.unregister("owned.svc", "owner-a")).toBe(true);
    expect(kernel.services.has("owned.svc")).toBe(false);
  });

  it("enforces unique id on model.provider contributions and fails the conflicting plugin with reason", async () => {
    const logger = createSilentLogger();
    const kernel = createKernel({ logger });

    const pluginA = definePlugin({
      id: "models-a",
      builtin: true,
      api: "^1",
      apply(ctx) {
        ctx.contribute("model.provider", {
          id: "magpie",
          label: "Magpie A",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8080/v1",
          apiKey: async () => undefined,
        });
      },
    });

    const pluginB = definePlugin({
      id: "models-b",
      builtin: true,
      api: "^1",
      apply(ctx) {
        ctx.provide("should.rollback", true);
        ctx.contribute("model.provider", {
          id: "magpie",
          label: "Magpie B",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9090/v1",
          apiKey: async () => undefined,
        });
      },
    });

    kernel.registerAll([pluginA, pluginB]);
    await kernel.reconcile();

    expect(kernel.getState("models-a")).toBe("active");
    expect(kernel.getState("models-b")).toBe("failed");
    expect(kernel.getError("models-b")?.message).toMatch(/magpie/i);
    expect(kernel.getError("models-b")?.message).toMatch(/models-a/);
    // Partial registrations by the failed plugin must be rolled back.
    expect(kernel.services.has("should.rollback")).toBe(false);
    expect(kernel.contributions.getEntries("model.provider")).toHaveLength(1);
    expect(kernel.contributions.getEntries("model.provider")[0]?.owner).toBe("models-a");

    // Once pluginA is disabled, pluginB can retry and succeed.
    kernel.setPluginEnabled("models-a", false);
    await kernel.reconcile();
    kernel.retry("models-b");
    await kernel.reconcile();

    expect(kernel.getState("models-b")).toBe("active");
    expect(kernel.contributions.getEntries("model.provider")).toHaveLength(1);
    expect(kernel.contributions.getEntries("model.provider")[0]?.owner).toBe("models-b");
  });

  it("activates independent ready plugins concurrently in dependency waves", async () => {
    const events: string[] = [];
    const makeAsyncPlugin = (id: string, provides: string, requires?: string[]) =>
      definePlugin({
        id,
        builtin: true,
        api: "^1",
        provides: [provides],
        ...(requires ? { requires } : {}),
        async apply(ctx) {
          events.push(`start:${id}`);
          await new Promise((r) => setTimeout(r, 25));
          ctx.provide(provides, id);
          events.push(`end:${id}`);
        },
      });

    const kernel = createKernel();
    kernel.registerAll([
      makeAsyncPlugin("p1", "svc.1"),
      makeAsyncPlugin("p2", "svc.2"),
      makeAsyncPlugin("p3", "svc.3", ["svc.1", "svc.2"]),
    ]);

    await kernel.reconcile();

    // p1 and p2 both start before either finishes (wave 1), and p3 starts only after both finish (wave 2).
    expect(events.slice(0, 2).sort()).toEqual(["start:p1", "start:p2"]);
    expect(events.indexOf("start:p3")).toBeGreaterThan(events.indexOf("end:p1"));
    expect(events.indexOf("start:p3")).toBeGreaterThan(events.indexOf("end:p2"));
    expect(kernel.getState("p3")).toBe("active");
  });

  it("keeps non-builtin plugins disabled by default until explicitly enabled", async () => {
    const applied: string[] = [];
    const builtinPlugin = definePlugin({
      id: "builtin-one",
      builtin: true,
      api: "^1",
      apply() {
        applied.push("builtin-one");
      },
    });
    const explicitNonBuiltin = definePlugin({
      id: "optional-personal",
      builtin: false,
      recommended: true,
      api: "^1",
      apply() {
        applied.push("optional-personal");
      },
    });
    const omittedBuiltin = definePlugin({
      id: "omitted-builtin",
      api: "^1",
      apply() {
        applied.push("omitted-builtin");
      },
    });

    const kernel = createKernel();
    kernel.registerAll([builtinPlugin, explicitNonBuiltin, omittedBuiltin]);
    await kernel.reconcile();

    expect(applied).toEqual(["builtin-one"]);
    expect(kernel.getPluginRecord("builtin-one")).toMatchObject({
      builtin: true,
      recommended: false,
      enabled: true,
      state: "active",
    });
    expect(kernel.getPluginRecord("optional-personal")).toMatchObject({
      builtin: false,
      recommended: true,
      enabled: false,
      state: "off",
    });
    expect(kernel.getPluginRecord("omitted-builtin")).toMatchObject({
      builtin: false,
      enabled: false,
      state: "off",
    });

    // Explicit enable activates a non-builtin plugin and survives preset="essentials".
    kernel.setPluginEnabled("optional-personal", true);
    await kernel.reconcile();
    expect(kernel.getPluginRecord("optional-personal")).toMatchObject({
      enabled: true,
      state: "active",
    });

    // Initial pluginsConfig with explicit enabled=true activates non-builtin on first reconcile.
    const configuredKernel = createKernel({
      pluginsConfig: {
        preset: "essentials",
        plugins: [{ id: "optional-personal", enabled: true }],
      },
    });
    configuredKernel.registerAll([builtinPlugin, explicitNonBuiltin]);
    await configuredKernel.reconcile();
    expect(configuredKernel.getState("builtin-one")).toBe("off");
    expect(configuredKernel.getState("optional-personal")).toBe("active");
    await configuredKernel.dispose();
    await kernel.dispose();
  });
});
