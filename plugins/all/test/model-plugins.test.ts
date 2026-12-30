import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  Disposable,
  ModelInfo,
  RuntimeModelProvider,
  RuntimeSession,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
} from "../../../packages/app/src/index.ts";
import { builtinPlugins } from "../src/index.ts";

describe("@mira/plugins-all bundled plugins", () => {
  it("bundles only built-in plugins with display metadata and README", () => {
    expect(builtinPlugins.length).toBeGreaterThanOrEqual(4);
    const ids = builtinPlugins.map((m) => m.id);
    expect(ids).not.toContain("telegram");
    expect(ids).not.toContain("weixin");
    expect(ids).not.toContain("secretary");
    for (const manifest of builtinPlugins) {
      expect(manifest.builtin).toBe(true);
      expect(manifest.name?.trim().length).toBeGreaterThan(0);
      expect(manifest.description?.trim().length).toBeGreaterThan(10);
      expect(manifest.readme?.startsWith("#")).toBe(true);
      expect(manifest.locales?.["zh-CN"]?.name?.trim().length).toBeGreaterThan(0);
      expect(manifest.locales?.["zh-CN"]?.readme?.startsWith("#")).toBe(true);
    }
  });

  it("loads models-pi and models-custom together and persists only secret:// refs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-plugins-all-"));
    const configPath = path.join(dir, "config.yml");
    try {
      const registered = new Map<string, RuntimeModelProvider>();
      const runtime: AgentRuntime = {
        id: "pi",
        capabilities: () => ({
          subagents: false,
          sessionResume: false,
          thinkingStream: true,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          modelProviders: true,
          costTracking: false,
          rewind: true,
          steer: true,
          listModels: true,
          modelSwitchInTurn: true,
          permissionModes: ["review", "default", "auto", "turbo"],
        }),
        supportedApis: () => ["openai-completions", "anthropic-messages"],
        registerModelProvider(provider: RuntimeModelProvider): Disposable {
          registered.set(provider.id, provider);
          return {
            dispose: () => {
              registered.delete(provider.id);
            },
          };
        },
        async listBuiltinProviders() {
          return [
            {
              id: "anthropic",
              label: "Anthropic",
              api: "anthropic-messages",
              baseUrl: "",
              hasCredentials: true,
              models: [
                {
                  id: "claude-sonnet-4",
                  name: "Claude Sonnet 4",
                  provider: "anthropic",
                },
              ],
            },
            {
              id: "amazon-bedrock",
              label: "Amazon Bedrock",
              api: "bedrock-converse-stream",
              baseUrl: "",
              hasCredentials: false,
              models: [
                {
                  id: "claude-3-5-sonnet",
                  name: "Claude 3.5 Sonnet",
                  provider: "amazon-bedrock",
                },
              ],
            },
          ];
        },
        async listModels(): Promise<readonly ModelInfo[]> {
          const all: ModelInfo[] = [
            { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" },
          ];
          for (const p of registered.values()) {
            for (const m of p.models ?? []) {
              all.push({ ...m, provider: p.id });
            }
          }
          return all;
        },
        async createSession(): Promise<RuntimeSession> {
          throw new Error("not used");
        },
        async resumeSession() {
          throw new Error("not used");
        },
      };

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });

      kernel.registerAll(builtinPlugins);
      await kernel.reconcile();

      expect(kernel.getState("models-pi")).toBe("active");
      expect(kernel.getState("models-custom")).toBe("active");

      await modelService.addManualProvider({
        id: "custom-gw",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKey: "sk-super-secret",
        models: [{ id: "gpt-5", name: "GPT-5" }],
      });

      const providers = await modelService.listProviders();
      expect(providers.find((p) => p.id === "anthropic")?.readOnly).toBe(true);
      expect(providers.find((p) => p.id === "amazon-bedrock")).toBeUndefined();
      expect(providers.find((p) => p.id === "custom-gw")?.source).toBe("manual");

      const yamlText = fs.readFileSync(configPath, "utf8");
      expect(yamlText).toContain("secret://custom-gw");
      expect(yamlText).not.toContain("sk-super-secret");

      modelService.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("force-refreshes runtime builtin provider models through models-pi", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-plugins-refresh-"));
    const configPath = path.join(dir, "config.yml");
    try {
      let models: ModelInfo[] = [
        { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" },
      ];
      const refreshRequests: boolean[] = [];
      const runtime: AgentRuntime = {
        id: "pi",
        capabilities: () => ({
          subagents: false,
          sessionResume: false,
          thinkingStream: true,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          modelProviders: true,
          modelRefresh: true,
          costTracking: false,
          rewind: true,
          steer: true,
          listModels: true,
          modelSwitchInTurn: true,
          permissionModes: ["review", "default", "auto", "turbo"],
        }),
        supportedApis: () => ["anthropic-messages"],
        async listBuiltinProviders(options) {
          refreshRequests.push(Boolean(options?.refresh));
          if (options?.refresh) {
            models = [
              { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" },
              { id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "anthropic" },
            ];
          }
          return [
            {
              id: "anthropic",
              label: "Anthropic",
              api: "anthropic-messages",
              baseUrl: "",
              hasCredentials: true,
              models,
            },
          ];
        },
        async listModels(): Promise<readonly ModelInfo[]> {
          return models;
        },
        async createSession(): Promise<RuntimeSession> {
          throw new Error("not used");
        },
        async resumeSession() {
          throw new Error("not used");
        },
      };

      const kernel = createKernel();
      kernel.services.register("runtime", runtime);
      const modelService = new ModelService(kernel, {
        configStore: new MiraConfigStore(configPath),
        secrets: createSecretService({
          backend: new InMemorySecretBackend(),
          env: {},
        }),
      });
      kernel.registerAll(builtinPlugins);
      await kernel.reconcile();

      try {
        const before = await modelService.listProviders();
        expect(before.find((p) => p.id === "anthropic")?.supportsModelRefresh).toBe(
          true,
        );
        expect(
          (await modelService.listModels({ provider: "anthropic" })).map((m) => m.id),
        ).toEqual(["claude-sonnet-4"]);

        const refreshed = await modelService.refreshProvider("anthropic");
        expect(refreshed.ok).toBe(true);
        expect(refreshed.modelIdsChanged).toBe(true);
        expect(refreshed.modelCount).toBe(2);
        expect(refreshRequests).toContain(true);
        expect(
          (await modelService.listModels({ provider: "anthropic" })).map((m) => m.id),
        ).toEqual(["claude-sonnet-4", "claude-opus-4-5"]);
      } finally {
        modelService.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
