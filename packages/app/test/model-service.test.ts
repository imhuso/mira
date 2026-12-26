import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, definePlugin } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  Disposable,
  ModelInfo,
  RuntimeModelProvider,
  RuntimeSession,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  AppError,
  assertNoPlaintextKeys,
  CoreCommandRegistry,
  createSecretService,
  InMemorySecretBackend,
  MODEL_PROVIDER_LOGIN_URL_TOPIC,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../src/index.ts";
import { registerModelRpcCommands } from "../src/rpc/model-rpc.ts";
import {
  MODEL_UPDATED_TOPIC,
  sanitizeDeclaredMaxOutputTokens,
} from "../src/model-service.ts";

function makeTempConfigPath(): { dir: string; configPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-model-svc-"));
  return { dir, configPath: path.join(dir, "config.yml") };
}

function createFakeRuntime(options?: {
  supportsModelProviders?: boolean;
  builtinModels?: ModelInfo[];
}): {
  runtime: AgentRuntime;
  registered: Map<string, { provider: RuntimeModelProvider; sourceId?: string }>;
  setBuiltinModels: (models: ModelInfo[]) => void;
  setDynamicModels: (providerId: string, models: ModelInfo[]) => void;
} {
  const supportsModelProviders = options?.supportsModelProviders ?? true;
  let builtinModels: ModelInfo[] = options?.builtinModels ?? [];
  const registered = new Map<
    string,
    { provider: RuntimeModelProvider; sourceId?: string }
  >();
  const dynamicModels = new Map<string, ModelInfo[]>();

  const runtime: AgentRuntime = {
    id: "pi",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: false,
      mcp: false,
      modelSwitching: true,
      modelProviders: supportsModelProviders,
      costTracking: false,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    supportedApis: () => [
      "openai-completions",
      "openai-responses",
      "anthropic-messages",
    ],
    ...(supportsModelProviders
      ? {
          registerModelProvider(
            provider: RuntimeModelProvider,
            sourceId?: string,
          ): Disposable {
            registered.set(provider.id, { provider, sourceId });
            return {
              dispose: () => {
                registered.delete(provider.id);
                dynamicModels.delete(provider.id);
              },
            };
          },
        }
      : {}),
    async listBuiltinProviders() {
      const grouped = new Map<string, ModelInfo[]>();
      for (const m of builtinModels) {
        const p = m.provider ?? "pi";
        const list = grouped.get(p) ?? [];
        list.push(m);
        grouped.set(p, list);
      }
      return [...grouped.entries()].map(([id, models]) => ({
        id,
        label: id,
        api: models[0]?.api ?? "anthropic-messages",
        baseUrl: "",
        models,
      }));
    },
    async listModels(): Promise<readonly ModelInfo[]> {
      const all: ModelInfo[] = [...builtinModels];
      for (const { provider } of registered.values()) {
        const dyn = dynamicModels.get(provider.id);
        if (dyn) {
          all.push(...dyn);
        } else if (provider.models) {
          all.push(
            ...provider.models.map((m) => ({
              ...m,
              provider: m.provider ?? provider.id,
            })),
          );
        }
      }
      return all;
    },
    async createSession(_opts): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "pi", sessionId: "s-1" },
        async *prompt(input) {
          yield { type: "text.delta", text: `reply:${input.text}` };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
  };

  return {
    runtime,
    registered,
    setBuiltinModels(next) {
      builtinModels = next;
    },
    setDynamicModels(providerId, models) {
      dynamicModels.set(providerId, models);
    },
  };
}

describe("@mira/app ModelService, secrets, and built-in model plugins", () => {
  it("resolves secrets via MIRA_SECRET_<ID> env override and rejects plaintext keys in config.yml", async () => {
    const backend = new InMemorySecretBackend();
    const secrets = createSecretService({
      backend,
      env: { MIRA_SECRET_MY_OPENROUTER: "env-override-key" },
    });

    const ref = await secrets.set("my-openrouter", "keychain-key");
    expect(ref).toBe("secret://my-openrouter");
    expect(await secrets.get("secret://my-openrouter")).toBe("env-override-key");

    const ref2 = await secrets.set("magpie", "magpie-keychain-key");
    expect(ref2).toBe("secret://magpie");
    expect(await secrets.get("secret://magpie")).toBe("magpie-keychain-key");

    expect(() =>
      assertNoPlaintextKeys({
        models: {
          providers: [
            {
              id: "bad",
              api: "openai-completions",
              baseUrl: "https://example.com/v1",
              key: "sk-plaintext-leak",
            },
          ],
        },
      }),
    ).toThrow(/plaintext/i);
  });

  it("manages manual providers via models-custom (secret ref in config.yml) and read-only PI providers via models-pi", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime, registered } = createFakeRuntime({
        builtinModels: [
          {
            id: "claude-sonnet-4",
            name: "Claude Sonnet 4",
            provider: "anthropic",
            api: "anthropic-messages",
          },
        ],
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);

      const backend = new InMemorySecretBackend();
      const secrets = createSecretService({ backend, env: {} });
      const configStore = new MiraConfigStore(configPath);
      const modelService = new ModelService(kernel, { configStore, secrets });

      const runtimeBuiltinPlugin = definePlugin({
        id: "test-models-pi",
        builtin: true,
        api: "^1",
        requires: ["runtime"],
        async apply(ctx) {
          const rt = ctx.service<AgentRuntime>("runtime");
          const list = (await rt.listBuiltinProviders?.()) ?? [];
          for (const bp of list) {
            ctx.contribute("model.provider", {
              id: bp.id,
              label: bp.label,
              api: bp.api,
              baseUrl: bp.baseUrl,
              source: "runtime",
              sourceLabel: "PI",
              readOnly: true,
              models: bp.models,
              apiKey: async () => undefined,
            } satisfies ModelProvider);
          }
        },
      });

      const customPlugin = definePlugin({
        id: "models-custom",
        builtin: true,
        api: "^1",
        requires: ["secrets"],
        provides: ["models.custom"],
        apply(ctx) {
          const sec = ctx.service<typeof secrets>("secrets");
          let unsubs: Array<() => void> = [];
          const reload = () => {
            for (const u of unsubs) u();
            unsubs = [];
            for (const entry of configStore.read().models?.providers ?? []) {
              unsubs.push(
                ctx.contribute("model.provider", {
                  id: entry.id,
                  label: entry.label ?? entry.id,
                  api: entry.api,
                  baseUrl: entry.baseUrl,
                  source: "manual",
                  sourceLabel: "manual",
                  readOnly: false,
                  models: entry.models,
                  apiKey: () => sec.get(entry.key ?? entry.id),
                } satisfies ModelProvider),
              );
            }
          };
          reload();
          ctx.provide("models.custom", { reload });
        },
      });

      kernel.registerAll([runtimeBuiltinPlugin, customPlugin]);
      await kernel.reconcile();

      // PI provider is read-only and NOT re-registered into runtime.
      const providersBefore = await modelService.listProviders();
      const piProv = providersBefore.find((p) => p.id === "anthropic");
      expect(piProv?.readOnly).toBe(true);
      expect(piProv?.source).toBe("runtime");
      expect(piProv?.sourceLabel).toBe("PI");
      expect(registered.has("anthropic")).toBe(false);
      await expect(
        modelService.removeManualProvider("anthropic"),
      ).rejects.toThrow(/read-only/i);

      // Add a manual provider.
      const added = await modelService.addManualProvider({
        id: "my-openrouter",
        label: "My OpenRouter",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-secret-123",
        models: [{ id: "qwen-3", name: "Qwen 3" }],
      });

      expect(added.id).toBe("my-openrouter");
      expect(added.source).toBe("manual");
      expect(added.hasApiKey).toBe(true);
      expect(registered.has("my-openrouter")).toBe(true);
      expect(registered.get("my-openrouter")?.sourceId).toBe("mira:models-custom");

      // Config file must contain secret://my-openrouter and NEVER the raw key.
      const rawYaml = fs.readFileSync(configPath, "utf8");
      expect(rawYaml).toContain("secret://my-openrouter");
      expect(rawYaml).not.toContain("sk-or-secret-123");

      const models = await modelService.listModels();
      expect(models.some((m) => m.ref === "my-openrouter/qwen-3" && m.available)).toBe(true);

      // Remove manual provider -> secret deleted and unregistered from runtime.
      await modelService.removeManualProvider("my-openrouter");
      expect(registered.has("my-openrouter")).toBe(false);
      expect(await secrets.get("secret://my-openrouter")).toBeUndefined();

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("failure #1: when provider listModels fails, keeps cached models as stale/offline without affecting other providers", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime } = createFakeRuntime({
        builtinModels: [
          { id: "healthy-1", name: "Healthy 1", provider: "healthy" },
        ],
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      });

      let shouldFail = false;
      const flakyPlugin = definePlugin({
        id: "flaky-plugin",
        builtin: true,
        api: "^1",
        apply(ctx) {
          const provider: ModelProvider = {
            id: "flaky",
            label: "Flaky Gateway",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9999/v1",
            apiKey: async () => "k",
            listModels: async () => {
              if (shouldFail) {
                throw new Error("ECONNREFUSED 127.0.0.1:9999");
              }
              return [{ id: "flaky-m1", name: "Flaky M1" }];
            },
          };
          ctx.contribute("model.provider", provider);
        },
      });

      const healthyPlugin = definePlugin({
        id: "healthy-plugin",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute("model.provider", {
            id: "healthy",
            label: "Healthy",
            api: "anthropic-messages",
            baseUrl: "",
            source: "runtime",
            sourceLabel: "PI",
            readOnly: true,
            models: [{ id: "healthy-1", name: "Healthy 1", provider: "healthy" }],
            apiKey: async () => undefined,
          } satisfies ModelProvider);
        },
      });

      kernel.registerAll([healthyPlugin, flakyPlugin]);
      await kernel.reconcile();

      // First refresh succeeds and populates cache.
      await modelService.refreshProvider("flaky");
      let providers = await modelService.listProviders();
      expect(providers.find((p) => p.id === "flaky")?.status).toBe("ok");
      expect(providers.find((p) => p.id === "flaky")?.stale).toBe(false);

      // Second refresh fails -> keeps cache, marks stale + offline; healthy provider unaffected.
      shouldFail = true;
      await modelService.refreshAllProviders();

      providers = await modelService.listProviders();
      const flakyView = providers.find((p) => p.id === "flaky");
      const healthyView = providers.find((p) => p.id === "healthy");
      expect(flakyView?.status).toBe("offline");
      expect(flakyView?.stale).toBe(true);
      expect(flakyView?.statusReason).toMatch(/ECONNREFUSED/);
      expect(flakyView?.modelCount).toBe(1);
      expect(healthyView?.status).toBe("ok");

      const models = await modelService.listModels();
      const flakyModel = models.find((m) => m.ref === "flaky/flaky-m1");
      const healthyModel = models.find((m) => m.ref === "healthy/healthy-1");
      expect(flakyModel?.stale).toBe(true);
      expect(flakyModel?.available).toBe(false);
      expect(healthyModel?.available).toBe(true);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("failure #2: session turn errors immediately when its model becomes unavailable (never auto-switches)", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime, setBuiltinModels } = createFakeRuntime({
        builtinModels: [
          { id: "model-a", name: "Model A", provider: "prov" },
          { id: "model-b", name: "Model B", provider: "prov" },
        ],
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      });
      const sessions = new SessionService(kernel);

      const session = await sessions.createSession({
        cwd: "/tmp",
        model: { provider: "prov", id: "model-a" },
      });

      // Model A disappears from runtime.listModels(), while Model B is still available.
      setBuiltinModels([{ id: "model-b", name: "Model B", provider: "prov" }]);

      // Turn must fail with MODEL_UNAVAILABLE and NOT auto-switch to model-b.
      await expect(
        sessions.prompt(session.id, { text: "hello" }),
      ).rejects.toMatchObject({
        code: "MODEL_UNAVAILABLE",
      } satisfies Partial<AppError>);

      const updated = sessions.getSession(session.id);
      expect(updated?.status).toBe("error");
      expect(updated?.model).toEqual({ provider: "prov", id: "model-a" });

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("failure #3: tier shows unconfigured when mapped model disappears and role dispatch errors before dispatch", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime, setBuiltinModels } = createFakeRuntime({
        builtinModels: [
          { id: "opus", name: "Opus", provider: "magpie" },
        ],
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      });

      await modelService.setTier("strong", "magpie/opus");
      let tiers = await modelService.getTiers();
      expect(tiers.find((t) => t.tier === "strong")?.status).toBe("ok");
      expect(await modelService.resolveTierForRole("strong", "reviewer")).toEqual({
        provider: "magpie",
        id: "opus",
      });

      // Mapped model disappears.
      setBuiltinModels([]);
      tiers = await modelService.getTiers();
      const strongTier = tiers.find((t) => t.tier === "strong");
      expect(strongTier?.status).toBe("unconfigured");
      expect(strongTier?.available).toBe(false);
      expect(strongTier?.missingModel).toBe("magpie/opus");

      await expect(
        modelService.resolveTierForRole("strong", "reviewer"),
      ).rejects.toMatchObject({
        code: "TIER_MODEL_UNAVAILABLE",
      } satisfies Partial<AppError>);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("failure #4: when runtime does not support registerModelProvider, non-runtime sources are marked unsupported with reason", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime } = createFakeRuntime({
        supportsModelProviders: false,
        builtinModels: [
          { id: "native-1", name: "Native 1", provider: "native" },
        ],
      });

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      });

      const extPlugin = definePlugin({
        id: "ext-provider",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute("model.provider", {
            id: "external",
            label: "External GW",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:8000/v1",
            apiKey: async () => "k",
            models: [{ id: "ext-m1", name: "Ext M1" }],
          } satisfies ModelProvider);
        },
      });

      const nativePlugin = definePlugin({
        id: "native-provider",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute("model.provider", {
            id: "native",
            label: "Native",
            api: "anthropic-messages",
            baseUrl: "",
            source: "runtime",
            sourceLabel: "PI",
            readOnly: true,
            models: [{ id: "native-1", name: "Native 1", provider: "native" }],
            apiKey: async () => undefined,
          } satisfies ModelProvider);
        },
      });

      kernel.registerAll([nativePlugin, extPlugin]);
      await kernel.reconcile();

      const providers = await modelService.listProviders();
      const extView = providers.find((p) => p.id === "external");
      const nativeView = providers.find((p) => p.id === "native");
      expect(extView?.status).toBe("unsupported");
      expect(extView?.statusReason).toMatch(/does not support external model providers/i);
      expect(nativeView?.status).toBe("ok");

      const models = await modelService.listModels();
      const extModel = models.find((m) => m.ref === "external/ext-m1");
      const nativeModel = models.find((m) => m.ref === "native/native-1");
      expect(extModel?.available).toBe(false);
      expect(extModel?.unavailableReason).toMatch(/does not support external model providers/i);
      expect(nativeModel?.available).toBe(true);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not cache a null usage report, so a provider that was cold on first read recovers on the next read", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime } = createFakeRuntime();
      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      });

      let calls = 0;
      const providerPlugin = definePlugin({
        id: "cold-usage-provider",
        builtin: true,
        api: "^1",
        apply(ctx) {
          ctx.contribute("model.provider", {
            id: "cold",
            label: "Cold",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: async () => "k",
            models: [{ id: "cold-1", name: "Cold 1", provider: "cold" }],
            getUsage: async () => {
              calls += 1;
              if (calls === 1) return null;
              return {
                provider: "cold",
                fetchedAt: Date.now(),
                windows: [{ id: "5h", usedPercent: 10, remainingPercent: 90 }],
              };
            },
          } satisfies ModelProvider);
        },
      });
      kernel.registerAll([providerPlugin]);
      await kernel.reconcile();

      expect(await modelService.getProviderUsage("cold")).toBeNull();
      const recovered = await modelService.getProviderUsage("cold");
      expect(recovered?.windows?.[0]?.usedPercent).toBe(10);
      expect(calls).toBe(2);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validateProvider probes ok, 401->auth_error, and network failure->offline without mutating config or secrets", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const kernel = createKernel();
      const configStore = new MiraConfigStore(configPath);
      const secrets = createSecretService({
        backend: new InMemorySecretBackend(),
        env: {},
      });
      let mode: "ok" | "401" | "offline" = "ok";
      const fetchImpl = (async () => {
        if (mode === "offline") {
          throw new Error("ECONNREFUSED");
        }
        if (mode === "401") {
          return new Response("Unauthorized", {
            status: 401,
            statusText: "Unauthorized",
          });
        }
        return new Response(
          JSON.stringify({
            data: [{ id: "gpt-4o", name: "GPT-4o", context_window: 128000 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const modelService = new ModelService(kernel, {
        configStore,
        secrets,
        fetchImpl,
      });

      const okRes = await modelService.validateProvider({
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-valid",
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe("ok");
      expect(okRes.models).toHaveLength(1);
      expect(okRes.models?.[0]?.id).toBe("gpt-4o");

      mode = "401";
      const authRes = await modelService.validateProvider({
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-bad",
      });
      expect(authRes.ok).toBe(false);
      expect(authRes.status).toBe("auth_error");
      expect(authRes.error).toContain("401");

      mode = "offline";
      const offlineRes = await modelService.validateProvider({
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.status).toBe("offline");
      expect(offlineRes.error).toContain("ECONNREFUSED");

      expect(configStore.read().models?.providers ?? []).toHaveLength(0);
      expect(await secrets.get("secret://api.example.com")).toBeUndefined();

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validateProvider probes Anthropic endpoints at /v1/models with native auth and falls back on 404", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const requests: Array<{ url: string; headers: Headers }> = [];
      let v1Missing = false;
      const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, headers: new Headers(init?.headers) });
        if (v1Missing && url.endsWith("/v1/models")) {
          return new Response("Not Found", { status: 404, statusText: "Not Found" });
        }
        return new Response(JSON.stringify({ data: [{ id: "claude-test" }] }), { status: 200 });
      }) as typeof fetch;
      const modelService = new ModelService(createKernel(), {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
        fetchImpl,
      });
      const input = {
        api: "anthropic-messages",
        baseUrl: "https://anthropic.example.com",
        apiKey: "test-key",
      };

      expect((await modelService.validateProvider(input)).ok).toBe(true);
      expect(requests.map((r) => r.url)).toEqual(["https://anthropic.example.com/v1/models"]);
      expect(requests[0]?.headers.get("x-api-key")).toBe("test-key");
      expect(requests[0]?.headers.get("anthropic-version")).toBe("2023-06-01");

      requests.length = 0;
      v1Missing = true;
      const fallback = await modelService.validateProvider(input);
      expect(fallback.models?.map((m) => m.id)).toEqual(["claude-test"]);
      expect(requests.map((r) => r.url)).toEqual([
        "https://anthropic.example.com/v1/models",
        "https://anthropic.example.com/models",
      ]);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("setProviderEnabled toggles enabled state, hides/restores models, and skips bad disabledProviders entries", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-model-enable-"));
    try {
      const configPath = path.join(dir, "config.yml");
      fs.writeFileSync(
        configPath,
        "models:\n  disabledProviders:\n    - 123\n    - \"\"\n    - other-bad\n",
        "utf8",
      );
      const configStore = new MiraConfigStore(configPath);
      expect(configStore.read().models?.disabledProviders).toEqual(["other-bad"]);

      const { runtime } = createFakeRuntime();
      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernel.reconcile();

      kernel.contributions.add(
        "model.provider",
        {
          id: "my-openai",
          label: "My OpenAI",
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          source: "manual",
          models: [{ id: "gpt-4o", name: "GPT-4o" }],
          apiKey: async () => "sk-test",
        },
        "test",
      );
      modelService.syncProviders();
      await modelService.setTier("strong", "my-openai/gpt-4o");

      // Disable provider
      modelService.setProviderEnabled("my-openai", false);
      const disabledView = (await modelService.listProviders()).find(
        (p) => p.id === "my-openai",
      );
      expect(disabledView?.enabled).toBe(false);
      expect(
        (await modelService.listModels()).some((m) => m.provider === "my-openai"),
      ).toBe(false);
      const tiersAfterDisable = await modelService.getTiers();
      expect(tiersAfterDisable.find((t) => t.tier === "strong")?.status).toBe(
        "unconfigured",
      );

      // Re-enable provider
      modelService.setProviderEnabled("my-openai", true);
      const enabledView = (await modelService.listProviders()).find(
        (p) => p.id === "my-openai",
      );
      expect(enabledView?.enabled).toBe(true);
      expect(
        (await modelService.listModels()).some((m) => m.provider === "my-openai"),
      ).toBe(true);

      // Unknown provider throws
      expect(() => modelService.setProviderEnabled("nonexistent", false)).toThrow(
        /not found/i,
      );

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("setModelEnabled disables one model, hides it from availability, and restores it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-model-disable-"));
    try {
      const configPath = path.join(dir, "config.yml");
      fs.writeFileSync(
        configPath,
        "models:\n  disabledModels:\n    - 123\n    - \"\"\n    - other-bad\n",
        "utf8",
      );
      const configStore = new MiraConfigStore(configPath);
      expect(configStore.read().models?.disabledModels).toEqual(["other-bad"]);

      const { runtime } = createFakeRuntime();
      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernel.reconcile();
      kernel.contributions.add(
        "model.provider",
        {
          id: "my-openai",
          label: "My OpenAI",
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          source: "manual",
          models: [
            { id: "gpt-4o", name: "GPT-4o" },
            { id: "gpt-4o-mini", name: "GPT-4o Mini" },
          ],
          apiKey: async () => "sk-test",
        },
        "test",
      );
      modelService.syncProviders();
      await modelService.setTier("strong", "my-openai/gpt-4o");

      modelService.setModelEnabled("my-openai/gpt-4o", false);
      expect(configStore.read().models?.disabledModels).toEqual([
        "other-bad",
        "my-openai/gpt-4o",
      ]);

      const all = await modelService.listModels();
      const disabledEntry = all.find((m) => m.ref === "my-openai/gpt-4o");
      expect(disabledEntry?.disabled).toBe(true);
      expect(disabledEntry?.available).toBe(false);

      const available = await modelService.listModels({ includeUnavailable: false });
      expect(available.some((m) => m.ref === "my-openai/gpt-4o")).toBe(false);
      expect(available.some((m) => m.ref === "my-openai/gpt-4o-mini")).toBe(true);

      await expect(
        modelService.assertModelAvailable({ provider: "my-openai", id: "gpt-4o" }),
      ).rejects.toThrow(/disabled/i);

      const tiers = await modelService.getTiers();
      expect(tiers.find((t) => t.tier === "strong")?.status).toBe("unconfigured");

      modelService.setModelEnabled("my-openai/gpt-4o", true);
      expect(configStore.read().models?.disabledModels).toEqual(["other-bad"]);
      const restored = await modelService.listModels({ includeUnavailable: false });
      expect(restored.some((m) => m.ref === "my-openai/gpt-4o")).toBe(true);
      await expect(
        modelService.assertModelAvailable({ provider: "my-openai", id: "gpt-4o" }),
      ).resolves.toBeUndefined();

      expect(() => modelService.setModelEnabled("no-slash", false)).toThrow(
        /Invalid model reference/,
      );
      expect(() => modelService.setModelEnabled("nonexistent/gpt-4o", false)).toThrow(
        /provider .* not found/i,
      );

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keyless provider is forwarded with requiresApiKey:false, available:true, and refreshes cachedModels on sync and test", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-model-keyless-"));
    try {
      const configStore = new MiraConfigStore(path.join(dir, "config.yml"));
      const { runtime, registered, setDynamicModels } = createFakeRuntime();

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernel.reconcile();

      let dynamicModels: ModelInfo[] = [
        { id: "auto/claude-sonnet", name: "Auto Claude Sonnet", provider: "magpie" },
      ];

      kernel.contributions.add(
        "model.provider",
        {
          id: "magpie",
          label: "Magpie Gateway",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          source: "plugin",
          requiresApiKey: false,
          apiKey: async () => undefined,
          listModels: async () => dynamicModels,
          test: async () => ({ ok: true }),
        },
        "models-magpie",
      );
      setDynamicModels("magpie", dynamicModels);

      // Wait a tick for proactive background refresh triggered by syncProviders()
      await new Promise((r) => setTimeout(r, 20));

      expect(registered.get("magpie")?.provider.requiresApiKey).toBe(false);

      const models = await modelService.listModels({ provider: "magpie" });
      expect(models.length).toBe(1);
      expect(models[0]?.id).toBe("auto/claude-sonnet");
      expect(models[0]?.available).toBe(true);

      const providersBeforeTest = await modelService.listProviders();
      expect(providersBeforeTest.find((p) => p.id === "magpie")?.modelCount).toBe(1);

      // Update dynamic models and run testProvider() -> should refresh cachedModels
      dynamicModels = [
        { id: "auto/claude-sonnet", name: "Auto Claude Sonnet", provider: "magpie" },
        { id: "auto/gpt-5", name: "Auto GPT-5", provider: "magpie" },
      ];
      setDynamicModels("magpie", []);
      const testRes = await modelService.testProvider("magpie");
      expect(testRes.ok).toBe(true);

      // Even when runtime reports 0 models for magpie, cachedModels reflects the refreshed 2 models
      const providersAfterTest = await modelService.listProviders();
      expect(providersAfterTest.find((p) => p.id === "magpie")?.modelCount).toBe(2);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-registers a plugin provider with the runtime once it recovers after starting later than Core", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-model-late-"));
    try {
      const configStore = new MiraConfigStore(path.join(dir, "config.yml"));
      const { runtime, registered, setDynamicModels } = createFakeRuntime();
      let registrations = 0;
      const countingRuntime: AgentRuntime = {
        ...runtime,
        registerModelProvider(provider, sourceId) {
          registrations += 1;
          // Simulate runtime discovery at registration time: works only when the gateway is up.
          if (gatewayUp) {
            setDynamicModels(provider.id, models);
          }
          return runtime.registerModelProvider!(provider, sourceId);
        },
      };
      const kernel = createKernel();
      kernel.services.register("runtime", countingRuntime);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
      });
      await kernel.reconcile();

      let gatewayUp = false;
      const models: ModelInfo[] = [{ id: "m1", name: "M1", provider: "late" }];
      kernel.contributions.add(
        "model.provider",
        {
          id: "late",
          label: "Late Gateway",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:1/v1",
          source: "plugin",
          requiresApiKey: false,
          apiKey: async () => undefined,
          listModels: async () => {
            if (!gatewayUp) throw new Error("connect ECONNREFUSED");
            return models;
          },
          test: async () => (gatewayUp ? { ok: true } : { ok: false, error: "connect ECONNREFUSED" }),
        },
        "models-late",
      );
      // Startup discovery fails while the gateway is still down.
      await modelService.refreshProvider("late");
      expect(registered.has("late")).toBe(true);
      expect((await modelService.listModels({ provider: "late" }))[0]?.available).toBeFalsy();

      gatewayUp = true;
      expect((await modelService.testProvider("late")).ok).toBe(true);
      const after = await modelService.listModels({ provider: "late" });
      expect(after.map((m) => [m.id, m.available])).toEqual([["m1", true]]);
      expect(registrations).toBe(2);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refresh command re-registers a dynamic provider when model IDs change so sessions see the new model", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const configStore = new MiraConfigStore(configPath);
      const { runtime, setDynamicModels } = createFakeRuntime();
      let registrations = 0;
      const countingRuntime: AgentRuntime = {
        ...runtime,
        registerModelProvider(provider, sourceId) {
          registrations += 1;
          setDynamicModels(provider.id, dynamicModels);
          return runtime.registerModelProvider!(provider, sourceId);
        },
      };
      const kernel = createKernel();
      kernel.services.register("runtime", countingRuntime);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernel.reconcile();

      let dynamicModels: ModelInfo[] = [
        { id: "m1", name: "M1", provider: "magpie" },
      ];
      let failRefresh = false;
      let initialRefreshResolve!: () => void;
      const initialRefreshed = new Promise<void>((resolve) => {
        initialRefreshResolve = resolve;
      });
      const offInitialRefresh = kernel.events.on(MODEL_UPDATED_TOPIC, (raw) => {
        const payload = raw as { reason?: string; providerId?: string };
        if (
          payload.reason === "provider.refreshed" &&
          payload.providerId === "magpie"
        ) {
          offInitialRefresh();
          initialRefreshResolve();
        }
      });
      kernel.contributions.add(
        "model.provider",
        {
          id: "magpie",
          label: "Magpie Gateway",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          source: "plugin",
          requiresApiKey: false,
          apiKey: async () => undefined,
          listModels: async () => {
            if (failRefresh) throw new Error("gateway down");
            return dynamicModels;
          },
        },
        "models-magpie",
      );

      // Initial sync + background refresh reconcile the dynamic list with the runtime.
      await initialRefreshed;
      expect(registrations).toBe(1);
      expect(
        (await modelService.listModels({ provider: "magpie" })).map((m) => m.id),
      ).toEqual(["m1"]);
      const initialView = (await modelService.listProviders()).find(
        (p) => p.id === "magpie",
      );
      expect(initialView?.supportsModelRefresh).toBe(true);

      // The gateway adds a model; the runtime still only knows the old registration.
      dynamicModels = [
        { id: "m1", name: "M1", provider: "magpie" },
        { id: "m2", name: "M2", provider: "magpie" },
      ];
      expect(
        (await runtime.listModels()).some((m) => m.id === "m2"),
      ).toBe(false);

      const commands = new CoreCommandRegistry(kernel);
      registerModelRpcCommands({
        commands,
        models: modelService,
        sessions: {} as SessionService,
      } as Parameters<typeof registerModelRpcCommands>[0]);
      const refreshCmd = commands.get("model.provider.refresh");

      const result = await refreshCmd!.handler(
        { id: "magpie" },
        { kind: "local" },
      );
      expect(result).toMatchObject({
        ok: true,
        providerId: "magpie",
        modelCount: 2,
        modelIdsChanged: true,
        stale: false,
      });
      expect(registrations).toBe(2);
      const runtimeModels = await modelService.listModels({ provider: "magpie" });
      expect(runtimeModels.map((m) => [m.id, m.available])).toEqual([
        ["m1", true],
        ["m2", true],
      ]);

      failRefresh = true;
      await expect(
        refreshCmd!.handler({ id: "magpie" }, { kind: "local" }),
      ).rejects.toMatchObject({
        code: "MODEL_PROVIDER_REFRESH_FAILED",
        rpcCode: -32007,
      });
      await expect(
        refreshCmd!.handler({ id: "missing" }, { kind: "local" }),
      ).rejects.toMatchObject({
        code: "MODEL_PROVIDER_NOT_FOUND",
        rpcCode: -32004,
      });

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent loginProvider calls, re-emits cached authorizationUrl, and supports cancelLoginProvider + loginCancel RPC", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const configStore = new MiraConfigStore(configPath);
      let loginInvocations = 0;
      let activeSignal: AbortSignal | undefined;
      let resolveLogin: (() => void) | undefined;
      // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
      const makeDeferred = () => {
        let resolve!: () => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };
      let loginEntered = makeDeferred();

      const { runtime } = createFakeRuntime();
      const runtimeWithLogin: AgentRuntime = {
        ...runtime,
        async loginModelProvider(providerId, options) {
          loginInvocations += 1;
          activeSignal = options?.signal;
          options?.onAuthorizationUrl?.("https://auth.example.com/authorize?flow=1");
          options?.onProgress?.("Open https://auth.example.com/device and enter the code WXYZ-9876");
          loginEntered.resolve();
          const gate = makeDeferred();
          resolveLogin = gate.resolve;
          options?.signal?.addEventListener(
            "abort",
            () => gate.reject(new Error("Sign-in timed out or was cancelled")),
            { once: true },
          );
          await gate.promise;
          return { providerId, alreadySignedIn: false, modelCount: 3 };
        },
      };

      const kernel = createKernel();
      kernel.services.register("runtime", runtimeWithLogin);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernel.reconcile();

      const seenUrls: string[] = [];
      kernel.events.on(MODEL_PROVIDER_LOGIN_URL_TOPIC, (payload) => {
        const data = payload as { url?: string };
        if (data?.url) seenUrls.push(data.url);
      });

      // First call starts underlying login and emits loginUrl once
      const first = modelService.loginProvider({
        providerId: "google-ai-ultra",
        openBrowser: false,
      });
      await loginEntered.promise;
      expect(loginInvocations).toBe(1);
      expect(seenUrls).toEqual(["https://auth.example.com/authorize?flow=1"]);

      // Concurrent second call shares the same underlying login and re-emits cached loginUrl
      const second = modelService.loginProvider({
        providerId: "google-ai-ultra",
        openBrowser: false,
      });
      expect(loginInvocations).toBe(1);
      expect(seenUrls).toEqual([
        "https://auth.example.com/authorize?flow=1",
        "https://auth.example.com/authorize?flow=1",
      ]);

      resolveLogin?.();
      const [res1, res2] = await Promise.all([first, second]);
      expect(res1).toEqual({
        providerId: "google-ai-ultra",
        alreadySignedIn: false,
        modelCount: 3,
        authorizationUrl: "https://auth.example.com/authorize?flow=1",
      });
      expect(res2).toEqual(res1);

      // Cancel when idle returns cancelled: false
      expect(modelService.cancelLoginProvider("google-ai-ultra")).toEqual({
        cancelled: false,
      });

      // Start another login and cancel via RPC command model.provider.loginCancel
      loginEntered = makeDeferred();
      const third = modelService.loginProvider({
        providerId: "google-ai-ultra",
        openBrowser: false,
      });
      await loginEntered.promise;
      expect(activeSignal?.aborted).toBe(false);

      const commands = new CoreCommandRegistry(kernel);
      registerModelRpcCommands({
        commands,
        models: modelService,
        sessions: {} as SessionService,
      } as Parameters<typeof registerModelRpcCommands>[0]);

      const cancelCmd = commands.get("model.provider.loginCancel");
      expect(cancelCmd?.aliases).toContain("provider.login-cancel");
      const cancelResult = await cancelCmd!.handler(
        { providerId: "google-ai-ultra" },
        { kind: "local" },
      );
      expect(cancelResult).toEqual({
        cancelled: true,
      });
      expect(activeSignal?.aborted).toBe(true);
      await expect(third).rejects.toThrow(/cancelled/i);

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("populates structured statusCode and statusRuntimeId on listProviders()", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const configStore = new MiraConfigStore(configPath);
      const { runtime } = createFakeRuntime({ supportsModelProviders: false });
      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });

      await kernel.reconcile();

      kernel.contributions.add(
        "model.provider",
        {
          id: "custom-one",
          label: "Custom One",
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          source: "manual",
          apiKey: async () => "sk-1",
        },
        "models-custom",
      );

      const providers = await modelService.listProviders();
      const custom = providers.find((p) => p.id === "custom-one");
      expect(custom?.status).toBe("unsupported");
      expect(custom?.statusCode).toBe("runtime_unsupported");
      expect(custom?.statusRuntimeId).toBe("pi");
      modelService.dispose();

      // Re-create without any registered runtime to verify no_active_runtime
      const kernelNoRt = createKernel();
      const modelServiceNoRt = new ModelService(kernelNoRt, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernelNoRt.reconcile();
      kernelNoRt.contributions.add(
        "model.provider",
        {
          id: "custom-no-rt",
          label: "Custom No Runtime",
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          source: "manual",
          apiKey: async () => "sk-1",
        },
        "models-custom",
      );
      const providersNoRt = await modelServiceNoRt.listProviders();
      const customNoRt = providersNoRt.find((p) => p.id === "custom-no-rt");
      expect(customNoRt?.status).toBe("unsupported");
      expect(customNoRt?.statusCode).toBe("no_active_runtime");
      expect(customNoRt?.statusRuntimeId).toBeUndefined();
      modelServiceNoRt.dispose();

      // Verify plugin-supplied structured statusCode (and that free-form prose never infers statusCode)
      const { runtime: providerCapableRt } = createFakeRuntime({
        supportsModelProviders: true,
      });
      const kernelPlugin = createKernel();
      kernelPlugin.services.register("runtime", providerCapableRt);
      const modelServicePlugin = new ModelService(kernelPlugin, {
        configStore,
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      await kernelPlugin.reconcile();
      kernelPlugin.contributions.add(
        "model.provider",
        {
          id: "plugin-yielded",
          label: "Plugin Yielded",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:3425/v1",
          source: "plugin",
          statusCode: "yielded_to_runtime",
          statusReason: "deferred to runtime provider",
          apiKey: async () => undefined,
        },
        "models-magpie",
      );
      kernelPlugin.contributions.add(
        "model.provider",
        {
          id: "plugin-prose-only",
          label: "Plugin Prose Only",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9999/v1",
          source: "plugin",
          statusReason: "已经通过内置运行时配置接入",
          apiKey: async () => undefined,
          test: async () => ({
            ok: false,
            error: "已经通过内置运行时配置接入",
          }),
        },
        "models-other",
      );
      await modelServicePlugin.testProvider("plugin-prose-only");
      const pluginViews = await modelServicePlugin.listProviders();
      expect(
        pluginViews.find((p) => p.id === "plugin-yielded")?.statusCode,
      ).toBe("yielded_to_runtime");
      expect(
        pluginViews.find((p) => p.id === "plugin-prose-only")?.statusCode,
      ).toBeUndefined();
      modelServicePlugin.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completes missing model metadata from known specs without overriding upstream or user values", async () => {
    const { dir, configPath } = makeTempConfigPath();
    try {
      const { runtime } = createFakeRuntime();
      runtime.modelSpec = (_api, id) =>
        id.startsWith("known")
          ? {
              contextWindow: 1_000_000,
              maxOutputTokens: 128_000,
              reasoningLevels: ["low", "high"],
            }
          : undefined;
      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const configStore = new MiraConfigStore(configPath);
      const secrets = createSecretService({ backend: new InMemorySecretBackend(), env: {} });
      const modelService = new ModelService(kernel, { configStore, secrets });
      kernel.registerAll([
        definePlugin({
          id: "models-custom",
          builtin: true,
          api: "^1",
          provides: ["models.custom"],
          apply(ctx) {
            let unsub: (() => void) | undefined;
            const reload = () => {
              unsub?.();
              unsub = undefined;
              for (const entry of configStore.read().models?.providers ?? []) {
                const own = entry.models ?? [];
                unsub = ctx.contribute("model.provider", {
                  id: entry.id,
                  label: entry.id,
                  api: entry.api,
                  baseUrl: entry.baseUrl,
                  source: "manual",
                  sourceLabel: "manual",
                  readOnly: false,
                  models: own,
                  listModels: async () =>
                    [
                      { id: "known-bare", name: "Bare" },
                      { id: "known-upstream", name: "Upstream", contextWindow: 200_000, reasoningLevels: ["medium"] },
                      { id: "mystery", name: "Mystery" },
                    ].map((m) => ({ ...m, ...own.find((o) => o.id === m.id) })),
                  apiKey: async () => undefined,
                } satisfies ModelProvider);
              }
            };
            reload();
            ctx.provide("models.custom", { reload });
          },
        }),
      ]);
      await kernel.reconcile();
      await modelService.addManualProvider({
        id: "gw",
        api: "anthropic-messages",
        baseUrl: "http://gateway.invalid",
      });
      await modelService.refreshProvider("gw");

      const get = async (id: string) =>
        (await modelService.listModels()).find((m) => m.ref === `gw/${id}`);
      expect(await get("known-bare")).toMatchObject({
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        reasoningLevels: ["low", "high"],
      });
      expect(await get("known-upstream")).toMatchObject({
        contextWindow: 200_000,
        reasoningLevels: ["medium"],
      });
      const mystery = await get("mystery");
      expect(mystery?.contextWindow).toBeUndefined();
      expect(mystery?.reasoningLevels ?? []).toEqual([]);

      expect(
        await modelService.updateModel({
          ref: "gw/known-bare",
          contextWindow: 300_000,
          reasoningLevels: ["Low", "max"],
        }),
      ).toMatchObject({ contextWindow: 300_000, reasoningLevels: ["low", "max"] });

      expect(
        await modelService.updateModel({
          ref: "gw/known-bare",
          contextWindow: 0,
          reasoningLevels: [],
        }),
      ).toMatchObject({ contextWindow: 1_000_000, reasoningLevels: ["low", "high"] });

      await expect(
        modelService.updateModel({ ref: "gw/known-bare", reasoningLevels: ["huge"] }),
      ).rejects.toThrow(/huge/);
      await expect(
        modelService.updateModel({ ref: "gw/absent", contextWindow: 1 }),
      ).rejects.toThrow(/not found/);
      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes inflated max_output_tokens declared as context_window", () => {
    expect(sanitizeDeclaredMaxOutputTokens(undefined, 200_000)).toBeUndefined();
    expect(sanitizeDeclaredMaxOutputTokens(0, 200_000)).toBeUndefined();
    expect(sanitizeDeclaredMaxOutputTokens(-100, 200_000)).toBeUndefined();
    expect(sanitizeDeclaredMaxOutputTokens(Number.NaN, 200_000)).toBeUndefined();
    // Inflated to context window (> 32,768) -> clamp to 65,536
    expect(sanitizeDeclaredMaxOutputTokens(262_000, 262_000)).toBe(65_536);
    expect(sanitizeDeclaredMaxOutputTokens(4_194_304, 4_194_304)).toBe(65_536);
    expect(sanitizeDeclaredMaxOutputTokens(1_000_000, 1_048_576)).toBe(65_536);
    expect(sanitizeDeclaredMaxOutputTokens(384_000, 1_000_000)).toBe(65_536);
    // Small context window (<= 32,768) keeps original value
    expect(sanitizeDeclaredMaxOutputTokens(32_768, 32_768)).toBe(32_768);
    expect(sanitizeDeclaredMaxOutputTokens(8_192, 8_192)).toBe(8_192);
    // Legitimate single-turn caps (<= 128,000 and < contextWindow) preserved
    expect(sanitizeDeclaredMaxOutputTokens(128_000, 200_000)).toBe(128_000);
    expect(sanitizeDeclaredMaxOutputTokens(65_536, 1_000_000)).toBe(65_536);
    expect(sanitizeDeclaredMaxOutputTokens(16_000, 200_000)).toBe(16_000);
  });
});
