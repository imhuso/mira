import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, MODEL_PROVIDER_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../src/index.ts";
import { SESSION_EVENT_TOPIC, type SessionRuntimeEventPayload } from "../src/session-service.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const CAPS: RuntimeCapabilities = {
  subagents: true,
  sessionResume: false,
  thinkingStream: true,
  approvalCallback: false,
  mcp: false,
  modelSwitching: true,
  modelProviders: true,
  costTracking: false,
  rewind: "none",
  steer: false,
  listModels: true,
  modelSwitchInTurn: false,
  permissionModes: ["review", "default", "auto", "turbo"],
};

const ULTRA: readonly ModelInfo[] = [{ id: "hydrogen", name: "Hydrogen", provider: "ultra" }];
const MAGPIE: readonly ModelInfo[] = [
  { id: "flash", name: "Flash", provider: "magpie" },
  { id: "opus", name: "Opus", provider: "magpie", reasoningLevels: ["medium", "high"] },
];
const REGION_ERROR = "User location is not supported for the API use.";

/**
 * Real ModelService + SessionService over two providers; the runtime fails every turn
 * on `failOn` models and succeeds otherwise.
 */
async function createHarness(failOn: readonly string[] = []) {
  const home = makeTempDir("mira-home-");
  const configPath = path.join(home, ".mira", "config.yml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, "", "utf8");
  const configStore = new MiraConfigStore(configPath);
  new LayeredConfigService({ globalConfigPath: configPath, homeDir: home });

  const kernel = createKernel();
  kernel.services.register("mira.config.store", configStore);
  const prompts: (string | undefined)[] = [];
  // Resolves once `n` prompts have run (the fallback continuation is the 2nd).
  const promptWaiters: { n: number; resolve: () => void }[] = [];
  const promptsReached = (n: number): Promise<void> => {
    if (prompts.length >= n) return Promise.resolve();
    // Executor form: the backend tsconfig lib predates `Promise.withResolvers`.
    return new Promise<void>((resolve) => promptWaiters.push({ n, resolve }));
  };
  const runtime: AgentRuntime = {
    id: "pi",
    capabilities: () => CAPS,
    supportedApis: () => ["openai-completions"],
    registerModelProvider: () => ({ dispose() {} }),
    async listModels() {
      return [...ULTRA, ...MAGPIE];
    },
    async createSession(o): Promise<RuntimeSession> {
      let current: ModelRef | undefined = o.model;
      return {
        ref: { runtimeId: "pi", sessionId: `ext-${Math.random()}` },
        prompt: (_input: UserInput) => ({
          async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
            const key = current ? `${current.provider}/${current.id}` : undefined;
            prompts.push(key);
            for (const w of promptWaiters) if (prompts.length >= w.n) w.resolve();
            yield key && failOn.includes(key)
              ? { type: "turn.end", reason: "error", error: REGION_ERROR }
              : { type: "turn.end", reason: "done" };
          },
        }),
        abort: async () => undefined,
        setModel: async (m: ModelRef) => {
          current = m;
        },
        setThinkingLevel: async () => undefined,
        respond: async () => undefined,
        dispose: async () => undefined,
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
  };
  kernel.services.register("runtime", runtime);
  for (const [id, list] of [
    ["ultra", ULTRA],
    ["magpie", MAGPIE],
  ] as const) {
    const provider: ModelProvider = {
      id,
      label: id,
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18080/v1",
      source: "plugin",
      apiKey: async () => "test",
      listModels: async () => list,
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");
  }
  const models = new ModelService(kernel, { configStore });
  models.syncProviders();
  for (const id of ["ultra", "magpie"]) {
    models.setProviderEnabled(id, true);
    await models.refreshProvider(id);
  }
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, models);
  const events: SessionRuntimeEventPayload[] = [];
  kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));
  return {
    models,
    sessions,
    router,
    prompts,
    promptsReached,
    events,
    project: makeTempDir("mira-proj-"),
  };
}

describe("lead candidates skip quota-exhausted providers and use their own fallbacks", () => {
  it("skips a quota-exhausted candidate instead of routing to it, and records the skip", async () => {
    const h = await createHarness();
    await h.router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "ultra/hydrogen", when: "常规" },
        { model: "magpie/flash", when: "简单" },
      ],
    });
    h.models.markProviderQuotaExhausted("ultra", "monthly quota", Date.now() + 60_000);

    const view = await h.models.getLeadCandidates();
    expect(view.candidates[0]).toMatchObject({ available: false, quotaExhausted: true });
    h.models.recordModelFailure({ provider: "ultra", kind: "auth-or-region", reason: "401" });
    const authView = await h.models.getLeadCandidates();
    expect(authView.candidates[0]).toMatchObject({
      available: false,
      health: { kind: "auth-or-region" },
    });
    expect(authView.candidates[0]?.quotaExhausted).toBeUndefined();
    h.models.markProviderQuotaExhausted("ultra", "monthly quota", Date.now() + 60_000);

    const s = await h.sessions.createSession({
      cwd: h.project,
      preflightRouting: { enabled: true, context: "常规修复", teamMode: true },
    });
    expect(s.model).toEqual({ provider: "magpie", id: "flash" });
    expect(s.leadRouting).toMatchObject({
      candidate: "magpie/flash",
      quotaSkipped: ["ultra/hydrogen"],
    });

    await h.sessions.disposeAll();
    h.models.dispose();
  });

  it("falls back along the chosen candidate's own list instead of the default role chain", async () => {
    const h = await createHarness(["ultra/hydrogen"]);
    await h.router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [{ model: "ultra/hydrogen", fallbacks: ["magpie/flash", "magpie/opus:high"] }],
    });
    // The default role chain would jump straight to the strongest model.
    await h.router.dispatch("model.role.set", {
      name: "default",
      model: "magpie/flash",
      fallbacks: ["magpie/opus:high"],
    });

    const s = await h.sessions.createSession({
      cwd: h.project,
      preflightRouting: { enabled: true, context: "常规修复", teamMode: true },
    });
    expect(s.model).toEqual({ provider: "ultra", id: "hydrogen" });
    await h.sessions.beginPrompt(s.id, { text: "task" });
    await h.promptsReached(2);

    const fb = h.events.find((e) => e.event.type === "model.fallback");
    expect(fb?.event).toMatchObject({ from: "ultra/hydrogen", to: "magpie/flash" });
    expect(h.prompts).toEqual(["ultra/hydrogen", "magpie/flash"]);

    await h.sessions.disposeAll();
    h.models.dispose();
  });

  it("keeps a candidate's fallbacks when other commands rewrite the list", async () => {
    const h = await createHarness();
    await h.router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "ultra/hydrogen", fallbacks: ["magpie/flash"] },
        { model: "magpie/opus" },
      ],
    });
    await h.router.dispatch("model.lead.enable", { target: "1", enabled: false, scope: "global" });
    await h.router.dispatch("model.lead.add", { model: "ultra/hydrogen", when: "常规" });
    await h.router.dispatch("model.lead.remove", { target: "magpie/opus" });

    const view = await h.models.getLeadCandidates();
    expect(view.candidates).toHaveLength(1);
    expect(view.candidates[0]).toMatchObject({
      model: "ultra/hydrogen",
      when: "常规",
      fallbacks: [{ model: "magpie/flash", available: true }],
    });
    await expect(
      h.router.dispatch("model.lead.set", {
        scope: "global",
        candidates: [{ model: "ultra/hydrogen", fallbacks: ["flash"] }],
      }),
    ).rejects.toThrow(/provider\/model/);

    h.models.dispose();
  });
});
