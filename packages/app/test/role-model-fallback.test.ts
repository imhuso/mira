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
  ThinkingLevel,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import { unifiedNamespacesSchema } from "../src/config/config-schema.ts";
import {
  CoreRpcRouter,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  serializeMiraConfig,
  SessionService,
} from "../src/index.ts";
import { sortModelRolesByOrder } from "../src/model-service.ts";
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

/** Temp global config wired as the kernel's config store (never touches the real home). */
function createConfig(yaml: string): { configStore: MiraConfigStore; home: string } {
  const home = makeTempDir("mira-home-");
  const configPath = path.join(home, ".mira", "config.yml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, yaml, "utf8");
  const configStore = new MiraConfigStore(configPath);
  new LayeredConfigService({ globalConfigPath: configPath, homeDir: home });
  return { configStore, home };
}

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

const MAGPIE_MODELS: readonly ModelInfo[] = [
  { id: "group/team-coder-medium", name: "Coder", provider: "magpie" },
  { id: "x", name: "X", provider: "magpie", reasoningLevels: ["low", "medium", "high"] },
];

function createModelRuntime(models: readonly ModelInfo[]): AgentRuntime {
  return {
    id: "pi",
    capabilities: () => CAPS,
    supportedApis: () => ["openai-completions"],
    registerModelProvider: () => ({ dispose() {} }),
    async listModels() {
      return models;
    },
    async createSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
  };
}

async function createModelHarness(yaml: string) {
  const { configStore, home } = createConfig(yaml);
  const kernel = createKernel();
  kernel.services.register("runtime", createModelRuntime(MAGPIE_MODELS));
  const provider: ModelProvider = {
    id: "magpie",
    label: "Magpie",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18080/v1",
    source: "plugin",
    apiKey: async () => "test",
    listModels: async () => MAGPIE_MODELS,
  };
  kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test");
  const models = new ModelService(kernel, { configStore });
  models.syncProviders();
  models.setProviderEnabled("magpie", true);
  await models.refreshProvider("magpie");
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, models);
  return { kernel, models, sessions, router, configStore, home };
}

describe("role fallback chain & role order config", () => {
  it("parses retry/modelRoleOrder per entry: drops bad items, keeps modelFallback absent when unset", () => {
    const parsed = unifiedNamespacesSchema.parse({
      retry: {
        fallbackChains: {
          team_coder: ["magpie/a", 42, "  ", " magpie/b:high ", "magpie/a"],
        },
      },
      modelRoleOrder: ["team_coder", null, "fast"],
    });
    expect(parsed.retry).toEqual({
      fallbackChains: { team_coder: ["magpie/a", "magpie/b:high"] },
    });
    expect(parsed.retry && "modelFallback" in parsed.retry).toBe(false);
    expect(parsed.modelRoleOrder).toEqual(["team_coder", "fast"]);

    const unset = unifiedNamespacesSchema.parse({});
    expect(unset.retry).toBeUndefined();
    expect(unset.modelRoleOrder).toBeUndefined();
  });

  it("sortModelRolesByOrder puts listed roles first, keeps the rest in place, ignores unknown names", () => {
    const roles = [
      { name: "default" },
      { name: "smol" },
      { name: "team_coder" },
      { name: "vision" },
    ];
    expect(
      sortModelRolesByOrder(roles, ["vision", "ghost", "team_coder", "vision"]).map((r) => r.name),
    ).toEqual(["vision", "team_coder", "default", "smol"]);
    expect(sortModelRolesByOrder(roles, []).map((r) => r.name)).toEqual([
      "default",
      "smol",
      "team_coder",
      "vision",
    ]);
  });

  it("serializeMiraConfig keeps array namespaces such as modelRoleOrder", () => {
    const text = serializeMiraConfig({ modelRoleOrder: ["team_coder", "fast"] } as never);
    expect(text).toContain("modelRoleOrder");
    expect(text).toContain("team_coder");
  });

  it("model.role.set writes/clears fallbacks, list reports availability, rejects provider-less entries", async () => {
    const { router, models } = await createModelHarness("");

    await router.dispatch("model.role.set", {
      name: "team_coder",
      model: "magpie/x:high",
      fallbacks: JSON.stringify(["magpie/group/team-coder-medium", "magpie/missing:low"]),
    });
    let coder = (await models.listModelRoles()).find((r) => r.name === "team_coder");
    expect(coder?.fallbacks).toEqual([
      { model: "magpie/group/team-coder-medium", available: true },
      { model: "magpie/missing:low", available: false },
    ]);
    expect(await models.resolveRoleFallbackCandidates("team_coder")).toEqual([
      {
        spec: "magpie/group/team-coder-medium",
        model: { provider: "magpie", id: "group/team-coder-medium" },
      },
    ]);

    // Omitting fallbacks leaves the chain untouched.
    await router.dispatch("model.role.set", { name: "team_coder", model: "magpie/x" });
    coder = (await models.listModelRoles()).find((r) => r.name === "team_coder");
    expect(coder?.fallbacks).toHaveLength(2);

    await expect(
      router.dispatch("model.role.set", {
        name: "team_coder",
        model: "magpie/x",
        fallbacks: ["no-provider-model"],
      }),
    ).rejects.toThrow(/provider\/model/);

    await router.dispatch("model.role.set", {
      name: "team_coder",
      model: "magpie/x",
      fallbacks: [],
    });
    coder = (await models.listModelRoles()).find((r) => r.name === "team_coder");
    expect(coder?.fallbacks).toEqual([]);
    models.dispose();
  });

  it("model.role.reorder orders the list, ignoring invalid names", async () => {
    const { router, models } = await createModelHarness("");
    await router.dispatch("model.role.set", { name: "team_coder", model: "magpie/x" });
    const before = (await models.listModelRoles()).map((r) => r.name);
    const target = before[before.length - 1]!;
    expect(before.length).toBeGreaterThan(1);

    const res = (await router.dispatch("model.role.reorder", {
      order: JSON.stringify([target, "nope"]),
    })) as { roles: { name: string }[] };
    const after = res.roles.map((r) => r.name);
    expect(after[0]).toBe(target);
    expect(after.slice(1)).toEqual(before.filter((n) => n !== target));
    expect((await models.listModelRoles()).map((r) => r.name)).toEqual(after);

    await expect(router.dispatch("model.role.reorder", { order: "not json" })).rejects.toThrow();
    models.dispose();
  });
});

// --- Runtime fallback switching ---------------------------------------------------------

interface FallbackHarnessOptions {
  readonly yaml: string;
  /** Result of each prompt call (1-based); default: done. */
  readonly onPrompt: (callIdx: number, model: ModelRef | undefined) => RuntimeEvent;
  readonly candidates?: readonly { spec: string; model: ModelRef; thinkingLevel?: ThinkingLevel }[];
}

function createFallbackHarness(opts: FallbackHarnessOptions) {
  const { configStore } = createConfig(opts.yaml);
  const kernel = createKernel();
  kernel.services.register("mira.config.store", configStore);
  const prompts: { text: string; model: ModelRef | undefined }[] = [];
  const setModels: ModelRef[] = [];
  let callIdx = 0;
  let currentModel: ModelRef | undefined;
  const runtime: AgentRuntime = {
    id: "mock-fb",
    capabilities: () => CAPS,
    supportedApis: () => ["openai-completions"],
    async createSession(o): Promise<RuntimeSession> {
      currentModel = o.model;
      return {
        ref: { runtimeId: "mock-fb", sessionId: `ext-${Date.now()}` },
        prompt: (input: UserInput) => ({
          async *[Symbol.asyncIterator]() {
            prompts.push({ text: input.text, model: currentModel });
            yield opts.onPrompt(++callIdx, currentModel);
          },
        }),
        abort: async () => undefined,
        setModel: async (m: ModelRef) => {
          currentModel = m;
          setModels.push(m);
        },
        respond: async () => undefined,
        dispose: async () => undefined,
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not used");
    },
    async listModels() {
      return [];
    },
  };
  kernel.services.register("runtime-mock", runtime);
  const roleCalls: string[] = [];
  kernel.services.register("models", {
    async resolveRoleFallbackCandidates(role: string) {
      roleCalls.push(role);
      return opts.candidates ?? [];
    },
  });
  const svc = new SessionService(kernel, "runtime-mock");
  const events: SessionRuntimeEventPayload[] = [];
  kernel.events.on(SESSION_EVENT_TOPIC, (e) => events.push(e as SessionRuntimeEventPayload));
  return { svc, events, prompts, setModels, roleCalls };
}

const PRIMARY: ModelRef = { provider: "google-ai-ultra", id: "gemini-4-neon" };
const BACKUP_A: ModelRef = { provider: "magpie", id: "group/team-coder-medium" };
const BACKUP_B: ModelRef = { provider: "magpie", id: "x" };
const REGION_ERROR = "User location is not supported for the API use.";

// Real short waits are intentional: SessionService dispatches the fallback continuation on a real
// timer (setTimeout 0, then 20ms polling until the failed turn releases `activePrompt`), and the
// negative cases assert that *no* follow-up prompt happens, which has no event to await.
// Executor form: the backend tsconfig lib predates `Promise.withResolvers`.
function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settle(svc: SessionService, id: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const s = svc.getSession(id);
    if (s && s.status !== "running") return;
    await realDelay(10);
  }
}

describe("session switches to the role's backup model on provider errors", () => {
  it("switches to the next backup, emits model.fallback, updates the summary model and resumes the task", async () => {
    const h = createFallbackHarness({
      yaml: "",
      candidates: [
        { spec: "magpie/group/team-coder-medium", model: BACKUP_A },
        { spec: "magpie/x:high", model: BACKUP_B, thinkingLevel: "high" },
      ],
      onPrompt: (idx) =>
        idx === 1
          ? { type: "turn.end", reason: "error", error: REGION_ERROR }
          : { type: "turn.end", reason: "done" },
    });
    const s = await h.svc.createSession({ cwd: "/tmp", model: PRIMARY, modelRole: "team_coder" });
    await h.svc.beginPrompt(s.id, { text: "task" }, { runtimeText: "runtime-ctx" });
    await realDelay(50);
    await settle(h.svc, s.id);

    expect(h.roleCalls).toEqual(["team_coder"]);
    const fb = h.events.find((e) => e.event.type === "model.fallback");
    expect(fb?.event).toEqual({
      type: "model.fallback",
      from: "google-ai-ultra/gemini-4-neon",
      to: "magpie/group/team-coder-medium",
      role: "team_coder",
      reason: REGION_ERROR,
    });
    expect(h.setModels).toEqual([BACKUP_A]);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]!.model).toEqual(BACKUP_A);
    expect(h.prompts[1]!.text).toBe("runtime-ctx");
    const summary = h.svc.getSession(s.id);
    expect(summary?.model).toEqual(BACKUP_A);
    expect(summary?.status).toBe("idle");
  });

  it("walks the chain on repeated failures and reports the error once the chain is exhausted", async () => {
    const h = createFallbackHarness({
      yaml: "",
      candidates: [
        { spec: "magpie/group/team-coder-medium", model: BACKUP_A },
        { spec: "magpie/x", model: BACKUP_B },
      ],
      onPrompt: () => ({ type: "turn.end", reason: "error", error: REGION_ERROR }),
    });
    const s = await h.svc.createSession({ cwd: "/tmp", model: PRIMARY, modelRole: "team_coder" });
    await h.svc.beginPrompt(s.id, { text: "task" });
    for (let i = 0; i < 20 && h.prompts.length < 3; i++) {
      await realDelay(25);
    }
    await realDelay(50);
    await settle(h.svc, s.id);

    const switchedTo = h.events.flatMap((e) =>
      e.event.type === "model.fallback" ? [e.event.to] : [],
    );
    expect(switchedTo).toEqual(["magpie/group/team-coder-medium", "magpie/x"]);
    expect(h.prompts).toHaveLength(3);
    const summary = h.svc.getSession(s.id);
    expect(summary?.status).toBe("error");
    expect(summary?.lastError).toBe(REGION_ERROR);
  });

  it("does not switch when retry.modelFallback is false", async () => {
    const h = createFallbackHarness({
      yaml: "retry:\n  modelFallback: false\n",
      candidates: [{ spec: "magpie/x", model: BACKUP_B }],
      onPrompt: () => ({ type: "turn.end", reason: "error", error: REGION_ERROR }),
    });
    const s = await h.svc.createSession({ cwd: "/tmp", model: PRIMARY, modelRole: "team_coder" });
    await h.svc.beginPrompt(s.id, { text: "task" });
    await realDelay(50);
    expect(h.events.some((e) => e.event.type === "model.fallback")).toBe(false);
    expect(h.prompts).toHaveLength(1);
    expect(h.svc.getSession(s.id)?.status).toBe("error");
  });

  it("does not switch on context overflow, user abort, or an explicit model without a role", async () => {
    const overflow = createFallbackHarness({
      yaml: "",
      candidates: [{ spec: "magpie/x", model: BACKUP_B }],
      onPrompt: () => ({
        type: "turn.end",
        reason: "error",
        error: "prompt is too long: 250000 tokens > 200000 maximum",
      }),
    });
    const s1 = await overflow.svc.createSession({
      cwd: "/tmp",
      model: PRIMARY,
      modelRole: "team_coder",
    });
    await overflow.svc.beginPrompt(s1.id, { text: "task" });
    await realDelay(50);
    expect(overflow.events.some((e) => e.event.type === "model.fallback")).toBe(false);
    expect(overflow.prompts).toHaveLength(1);

    const aborted = createFallbackHarness({
      yaml: "",
      candidates: [{ spec: "magpie/x", model: BACKUP_B }],
      onPrompt: () => ({ type: "turn.end", reason: "aborted" }),
    });
    const s2 = await aborted.svc.createSession({
      cwd: "/tmp",
      model: PRIMARY,
      modelRole: "team_coder",
    });
    await aborted.svc.beginPrompt(s2.id, { text: "task" });
    await realDelay(50);
    expect(aborted.events.some((e) => e.event.type === "model.fallback")).toBe(false);
    expect(aborted.prompts).toHaveLength(1);

    const noRole = createFallbackHarness({
      yaml: "",
      candidates: [{ spec: "magpie/x", model: BACKUP_B }],
      onPrompt: () => ({ type: "turn.end", reason: "error", error: REGION_ERROR }),
    });
    const s3 = await noRole.svc.createSession({ cwd: "/tmp", model: PRIMARY });
    await noRole.svc.beginPrompt(s3.id, { text: "task" });
    await realDelay(50);
    expect(noRole.roleCalls).toEqual([]);
    expect(noRole.events.some((e) => e.event.type === "model.fallback")).toBe(false);
    expect(noRole.prompts).toHaveLength(1);
  });
});
