import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeCompletionRequest,
  RuntimeCompletionResult,
} from "@mira/runtime-api";
import type { ModelProvider } from "@mira/model-api";
import type { Store } from "@mira/store-api";
import { MODEL_PROVIDER_POINT } from "@mira/kernel";
import { ModelService } from "../src/model-service.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerModelRpcCommands } from "../src/rpc/model-rpc.ts";
import { RpcParamError } from "../src/rpc/types.ts";
import {
  AUTH_OR_REGION_COOLDOWN_MS,
  MODEL_HEALTH_KV_KEY,
  ModelHealthRegistry,
  type ModelHealthEntry,
} from "../src/model-health.ts";
import type { ProviderHealthRecheck } from "../src/model-health-recheck.ts";

const RATE_LIMIT_ERROR = "429 Too Many Requests: rate limit exceeded, try again in 2s";

function createProbeHarness(
  complete: (req: RuntimeCompletionRequest) => Promise<RuntimeCompletionResult>,
  modelIds: readonly string[] = ["gemini-2.5-pro"],
) {
  const kernel = createKernel();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-health-probe-"));
  const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
  const runtime: AgentRuntime = {
    id: "mock-probe",
    capabilities: () =>
      ({ modelSwitching: true, modelProviders: true }) as unknown as RuntimeCapabilities,
    registerModelProvider: () => ({ dispose() {} }),
    async createSession() {
      throw new Error("not used");
    },
    async resumeSession() {
      throw new Error("not used");
    },
    async listModels() {
      return modelIds.map((id) => ({ id, provider: "ultra", name: id }));
    },
    supportedApis: () => ["openai-completions"],
    complete,
  } as unknown as AgentRuntime;
  kernel.services.register("runtime", runtime);
  kernel.contributions.add(
    MODEL_PROVIDER_POINT,
    {
      id: "ultra",
      label: "Ultra",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: async () => "test-key",
      models: modelIds.map((id) => ({ id, name: id, provider: "ultra" })),
    } satisfies ModelProvider,
    "test-probe",
  );
  const models = new ModelService(kernel, { configStore });
  const commands = new CoreCommandRegistry(kernel);
  registerModelRpcCommands({
    kernel,
    commands,
    models,
    sessions: {} as never,
  } as never);
  return {
    kernel,
    models,
    commands,
    cleanup: () => {
      models.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("model.provider.refresh re-checks availability", () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  const setup = (
    complete: (req: RuntimeCompletionRequest) => Promise<RuntimeCompletionResult>,
    modelIds?: readonly string[],
  ) => {
    const spy = vi.fn(complete);
    const h = createProbeHarness(spy, modelIds);
    cleanup = h.cleanup;
    const refresh = async () =>
      (await h.commands.get("model.provider.refresh")!.handler({ id: "ultra" })) as {
        ok: boolean;
        health?: ProviderHealthRecheck;
      };
    const block = (modelId?: string) =>
      h.models.recordModelFailure({
        provider: "ultra",
        ...(modelId ? { modelId } : {}),
        scope: modelId ? "model" : "provider",
        kind: "quota-exhausted",
        reason: "monthly quota",
        until: Date.now() + 9 * 86_400_000,
        resetSource: "heuristic",
      });
    return { ...h, spy, refresh, block };
  };

  it("sends no completion when healthy, paused, or refreshed in the background", async () => {
    const h = setup(async () => ({ text: "OK" }));
    expect((await h.refresh()).health).toBeUndefined();
    h.block();
    await h.models.refreshProvider("ultra");
    h.models.pauseModelHealth({ target: "ultra" });
    expect((await h.refresh()).health).toBeUndefined();
    expect(h.spy).not.toHaveBeenCalled();
    expect(h.models.isModelBlocked("ultra")).toBe(true);
  });

  it("lifts a channel cooldown when one request succeeds", async () => {
    const h = setup(async () => ({ text: "OK" }));
    h.block();
    expect((await h.refresh()).health).toEqual({ recovered: ["ultra"], blocked: [] });
    expect(h.spy).toHaveBeenCalledTimes(1);
    expect(h.models.isModelBlocked("ultra", "gemini-2.5-pro")).toBe(false);
  });

  it("replaces an old quota cooldown with the sign-in failure and its own expiry", async () => {
    const h = setup(async () => {
      throw new Error("OAuth refresh failed for ultra: sign-in is no longer valid.");
    });
    h.block();
    const { health } = await h.refresh();
    expect(health?.recovered).toEqual([]);
    expect(health?.blocked).toHaveLength(1);
    expect(health?.blocked[0]?.kind).toBe("auth-or-region");
    expect(health!.blocked[0]!.until!).toBeLessThanOrEqual(
      Date.now() + AUTH_OR_REGION_COOLDOWN_MS,
    );
    expect(h.spy).toHaveBeenCalledTimes(1);
  });

  it("tries another model when a failure says nothing about the channel", async () => {
    const h = setup(
      async (req) => {
        if (req.model?.id === "image") throw new Error("text output unsupported");
        return { text: "OK" };
      },
      ["image", "text"],
    );
    h.block();
    expect((await h.refresh()).health?.recovered).toEqual(["ultra"]);
    expect(h.spy).toHaveBeenCalledTimes(2);
  });

  it("probes at most 3 blocked models and skips manually paused ones", async () => {
    const h = setup(async () => ({ text: "OK" }), ["a", "b", "c", "d", "e"]);
    for (const id of ["a", "b", "c", "d"]) h.block(id);
    h.models.pauseModelHealth({ target: "ultra/e" });
    const { health } = await h.refresh();
    expect(h.spy).toHaveBeenCalledTimes(3);
    expect(health?.recovered).toHaveLength(3);
    expect(health?.blocked).toHaveLength(1);
    expect(h.models.isModelBlocked("ultra", "e")).toBe(true);
  });

  it("probes a cooled-down channel through model.health.probe", async () => {
    const h = setup(async () => ({ text: "OK" }));
    h.block();
    expect(
      await h.commands.get("model.health.probe")!.handler({ target: "ultra" }),
    ).toMatchObject({ ok: true, entries: [] });
  });
});

describe("guessed cooldown expiry", () => {
  const base = { provider: "ultra", kind: "quota-exhausted", reason: "monthly quota" } as const;

  it("alerts once while re-probes keep failing, and lets a stated reset replace a guess", () => {
    const reg = new ModelHealthRegistry();
    const now = 1_000_000;
    const guess = { ...base, resetSource: "heuristic" } as const;
    expect(reg.recordFailure({ ...guess, until: now + 1_000, now }).enteredCooldown).toBe(true);
    const retry = reg.recordFailure({ ...guess, until: now + 90_000, now: now + 2_000 });
    expect(retry.enteredCooldown).toBe(false);
    expect(retry.entry?.state).toBe("cooling");
    const stated = reg.recordFailure({
      ...base,
      until: now + 30_000,
      resetSource: "error",
      now: now + 3_000,
    });
    expect(stated.entry?.until).toBe(now + 30_000);
  });

  it("caps saved guesses on load but keeps stated resets", async () => {
    const now = 1_000_000;
    const until = now + 9 * 86_400_000;
    const saved = (["heuristic", "error"] as const).map((resetSource) => ({
      ...base,
      key: resetSource,
      provider: resetSource,
      scope: "provider",
      since: now,
      until,
      consecutiveFailures: 1,
      resetSource,
    }));
    const store = {
      kv: {
        get: async (key: string) => (key === MODEL_HEALTH_KV_KEY ? saved : undefined),
        set: async () => {},
      },
    } as unknown as Store;
    const reg = new ModelHealthRegistry({ store });
    await reg.loadFromStore(now);
    expect(reg.inspect("heuristic", undefined, now)?.until).toBe(now + 6 * 3_600_000);
    expect(reg.inspect("error", undefined, now)?.until).toBe(until);
  });
});

describe("model.health.probe", () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it("registers as a CLI-addressable command with a positional target", () => {
    const h = createProbeHarness(async () => ({ text: "OK" }));
    cleanup = h.cleanup;
    const command = h.commands.get("model.health.probe");
    expect(command).toBeDefined();
    expect(command?.domain).toBe("model");
    expect(command?.action).toBe("health.probe");
    expect(command?.kind).toBe("command");
    expect(command?.positionalArgs).toEqual(["target"]);
  });

  it("probes a cooled-down model via explicit ref, clears model and provider auto cooldowns, and preserves manual pauses", async () => {
    const complete = vi.fn(
      async (_req: RuntimeCompletionRequest): Promise<RuntimeCompletionResult> => ({ text: "OK" }),
    );
    const h = createProbeHarness(complete);
    cleanup = h.cleanup;
    const now = Date.now();
    h.models.recordModelFailure({
      provider: "ultra",
      modelId: "gemini-2.5-pro",
      scope: "model",
      kind: "quota-exhausted",
      reason: "quota",
      until: now + 3_600_000,
      now,
    });
    h.models.recordModelFailure({
      provider: "ultra",
      scope: "provider",
      kind: "auth-or-region",
      reason: "auth",
      until: now + 3_600_000,
      now,
    });
    h.models.pauseModelHealth({ target: "backup/slow", reason: "manual" });
    expect(h.models.isModelBlocked("ultra", "gemini-2.5-pro")).toBe(true);

    const result = (await h.commands.get("model.health.probe")!.handler({
      target: "ultra/gemini-2.5-pro",
    })) as {
      ok: boolean;
      latencyMs?: number;
      entries: Array<{ key: string; kind: string }>;
      error?: string;
    };

    expect(result.ok).toBe(true);
    expect(typeof result.latencyMs).toBe("number");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]?.model).toEqual({
      provider: "ultra",
      id: "gemini-2.5-pro",
    });
    expect(complete.mock.calls[0]?.[0]?.affinityKey).toBe("model-health-probe");
    expect(result.entries.map((e) => e.key)).toEqual(["backup/slow"]);
    expect(h.models.isModelBlocked("ultra", "gemini-2.5-pro")).toBe(false);
    expect(h.models.inspectModelHealth("ultra")).toBeUndefined();
  });

  it("classifies probe failure, updates cooldown, and returns ok:false instead of throwing", async () => {
    const complete = vi.fn(async () => {
      throw new Error(RATE_LIMIT_ERROR);
    });
    const h = createProbeHarness(complete);
    cleanup = h.cleanup;
    const now = Date.now();
    h.models.recordModelFailure({
      provider: "ultra",
      modelId: "gemini-2.5-pro",
      scope: "model",
      kind: "quota-exhausted",
      reason: "quota",
      until: now + 60_000,
      now,
    });

    const result = (await h.commands.get("model.health.probe")!.handler({
      target: "ultra/gemini-2.5-pro",
    })) as {
      ok: boolean;
      error?: string;
      entries: ModelHealthEntry[];
    };

    expect(result.ok).toBe(false);
    expect(result.error).toContain("rate limit exceeded");
    expect(complete).toHaveBeenCalledTimes(1);
    const entry = result.entries.find((e) => e.key === "ultra/gemini-2.5-pro");
    expect(entry?.kind).toBe("rate-limit");
    expect(entry?.state).toBe("cooling");
    expect(entry?.until).toBeGreaterThan(Date.now());
  });

  it("rejects missing or non model-scoped targets with RpcParamError", async () => {
    const h = createProbeHarness(async () => ({ text: "OK" }));
    cleanup = h.cleanup;
    const handler = h.commands.get("model.health.probe")!.handler;

    await expect(handler({})).rejects.toBeInstanceOf(RpcParamError);
    await expect(handler({ target: "ultra" })).rejects.toBeInstanceOf(RpcParamError);
    await expect(handler({ target: "ultra/" })).rejects.toBeInstanceOf(RpcParamError);
  });
});
