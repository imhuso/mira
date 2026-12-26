import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import {
  MODEL_PROVIDER_EXTENSION_POINT,
  type ModelCandidateExpansion,
  type ModelProvider,
} from "@mira/model-api";
import type {
  AgentRuntime,
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreCommandRegistry,
  detectModelRedirectCycles,
  findBestModelRedirectMatch,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  parseMiraConfig,
  resolveRedirectChain,
  RuntimeService,
  serializeMiraConfig,
  SessionService,
  validateModelRedirectRule,
  type StoredModelRedirectRule,
} from "../src/index.ts";
import { registerModelRpcCommands } from "../src/rpc/model-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";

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

function makeStubRuntime(opts: {
  readonly id: string;
  readonly capabilities: RuntimeCapabilities;
  readonly models: readonly ModelInfo[];
  readonly onCreate?: (sessionOpts: SessionOptions) => void;
  readonly onSetModel?: (model: ModelRef) => void;
}): AgentRuntime {
  let seq = 0;
  return {
    id: opts.id,
    capabilities: () => opts.capabilities,
    describe: () => ({
      id: opts.id,
      label: opts.id,
      source: opts.id === "pi" ? "bundled" : "external",
      state: "ready",
    }),
    supportedApis: () => [
      opts.id === "pi" ? "openai-completions" : "antigravity-acp",
    ],
    ...(opts.capabilities.modelProviders
      ? { registerModelProvider: () => ({ dispose: () => {} }) }
      : {}),
    listModels: async () => opts.models,
    createSession: async (sessionOpts: SessionOptions): Promise<RuntimeSession> => {
      opts.onCreate?.(sessionOpts);
      const ref: SessionRef = {
        runtimeId: opts.id,
        sessionId: `${opts.id}-sess-${++seq}`,
        cwd: sessionOpts.cwd,
      };
      return {
        ref,
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: `ok from ${opts.id}` };
          yield { type: "turn.end", reason: "done" };
        },
        abort: async () => {},
        setModel: async (m: ModelRef) => {
          opts.onSetModel?.(m);
        },
        respond: async () => {},
        dispose: async () => {},
      };
    },
    resumeSession: async (ref: SessionRef): Promise<RuntimeSession> => ({
      ref,
      async *prompt(): AsyncIterable<RuntimeEvent> {
        yield { type: "turn.end", reason: "done" };
      },
      abort: async () => {},
      setModel: async (m: ModelRef) => {
        opts.onSetModel?.(m);
      },
      respond: async () => {},
      dispose: async () => {},
    }),
  };
}

const PI_CAPS: RuntimeCapabilities = {
  subagents: true,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: true,
  costTracking: true,
  rewind: "in-place",
  steer: true,
  listModels: true,
  modelSwitchInTurn: true,
  permissionModes: ["review", "default", "auto", "turbo"],
  inProcessTools: true,
  builtinToolsOverridable: true,
};

const AGY_CAPS: RuntimeCapabilities = {
  subagents: false,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: false,
  costTracking: false,
  rewind: "fork",
  steer: false,
  listModels: true,
  modelSwitchInTurn: false,
  permissionModes: ["review", "default", "auto", "turbo"],
  inProcessTools: false,
  builtinToolsOverridable: false,
  nativeWorkspaceTools: true,
};

function setupRedirectHarness(options?: {
  readonly initialRedirects?: readonly StoredModelRedirectRule[];
  readonly disabledModels?: readonly string[];
  readonly disabledProviders?: readonly string[];
  readonly agyAvailable?: boolean;
  /** Registers a second target provider (`ultra`) that only serves these model ids. */
  readonly ultraModels?: readonly string[];
}) {
  const dir = makeTempDir("mira-redirects-");
  const configPath = path.join(dir, "config.yml");
  const configStore = new MiraConfigStore(configPath);
  const agyAvailable = options?.agyAvailable !== false;

  configStore.write({
    runtime: "pi",
    models: {
      addedProviders: [
        "magpie",
        ...(agyAvailable ? ["runtime:agy/antigravity"] : []),
        ...(options?.ultraModels ? ["ultra"] : []),
      ],
      ...(options?.disabledModels ? { disabledModels: options.disabledModels } : {}),
      ...(options?.disabledProviders
        ? { disabledProviders: options.disabledProviders }
        : {}),
      ...(options?.initialRedirects ? { redirects: options.initialRedirects } : {}),
    },
  });

  const kernel = createKernel();
  const createdOnPi: SessionOptions[] = [];
  const createdOnAgy: SessionOptions[] = [];

  const piModels: ModelInfo[] = [
    { id: "group/team-coder-pro", provider: "magpie", name: "Team Coder Pro" },
    { id: "group/team-coder", provider: "magpie", name: "Team Coder" },
    { id: "group/deepseek-v4.1-flash", provider: "magpie", name: "DeepSeek Flash" },
    { id: "group/team-reviewer-claude", provider: "magpie", name: "Reviewer Claude" },
    { id: "native-agy/gemini-4-neon", provider: "magpie", name: "Native AGY Neon" },
    { id: "native-agy/gemini-4-hydrogen", provider: "magpie", name: "Native AGY Hydrogen" },
    { id: "devin/gemini-4-neon", provider: "magpie", name: "Devin Neon" },
    { id: "devin/gemini-4-hydrogen", provider: "magpie", name: "Devin Hydrogen" },
    { id: "sub2api/claude-sonnet-5-5", provider: "magpie", name: "Sub2API Sonnet" },
  ];
  const agyModels: ModelInfo[] = agyAvailable
    ? [
        { id: "gemini-4-neon", provider: "antigravity", name: "Gemini 4 Neon" },
        { id: "gemini-4-hydrogen", provider: "antigravity", name: "Gemini 4 Hydrogen" },
        { id: "gemini-4-carbon", provider: "antigravity", name: "Gemini 4 Carbon" },
      ]
    : [];

  const ultraModels: ModelInfo[] = (options?.ultraModels ?? []).map((id) => ({
    id,
    provider: "ultra",
    name: id,
  }));

  const piRuntime = makeStubRuntime({
    id: "pi",
    capabilities: PI_CAPS,
    models: [...piModels, ...ultraModels],
    onCreate: (s) => createdOnPi.push(s),
  });
  const agyRuntime = makeStubRuntime({
    id: "agy",
    capabilities: AGY_CAPS,
    models: agyModels,
    onCreate: (s) => createdOnAgy.push(s),
  });

  kernel.contributions.add(RUNTIME_POINT, piRuntime, "runtime-pi");
  kernel.contributions.add(RUNTIME_POINT, agyRuntime, "runtime-agy");
  kernel.services.register("runtime", piRuntime, "core");

  const groupExpansions: Record<string, ModelCandidateExpansion> = {
    "group/team-coder-pro": {
      strategy: "order",
      candidates: [
        "native-agy/gemini-4-neon",
        "devin/gemini-4-neon",
        "native-agy/gemini-4-hydrogen",
        "devin/gemini-4-hydrogen",
        "group/deepseek-v4.1-flash",
      ],
    },
    "group/team-coder": {
      strategy: "order",
      candidates: [
        "group/deepseek-v4.1-flash",
        "native-agy/gemini-4-hydrogen",
        "devin/gemini-4-hydrogen",
      ],
    },
    "group/deepseek-v4.1-flash": {
      strategy: "pace",
      candidates: ["group/deepseek-v4.1-flash"],
    },
    "group/team-reviewer-claude": {
      strategy: "order",
      candidates: ["sub2api/claude-sonnet-5-5"],
    },
  };

  const magpieProvider: ModelProvider = {
    id: "magpie",
    label: "Magpie Gateway",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:3425/v1",
    source: "plugin",
    apiKey: async () => "test",
    models: piModels,
    resolveModelCandidates: (modelId) => groupExpansions[modelId],
  };

  const agyProvider: ModelProvider = {
    id: "antigravity",
    key: "runtime:agy/antigravity",
    rawProviderId: "antigravity",
    runtimeId: "agy",
    runtimeLabel: "Antigravity",
    label: "Antigravity",
    api: "antigravity-acp",
    baseUrl: "",
    source: "runtime",
    hasCredentials: agyAvailable,
    apiKey: async () => undefined,
    models: agyModels,
  };

  kernel.contributions.add(MODEL_PROVIDER_EXTENSION_POINT, magpieProvider, "models-magpie");
  if (agyAvailable) {
    kernel.contributions.add(MODEL_PROVIDER_EXTENSION_POINT, agyProvider, "runtime-agy");
  }

  if (options?.ultraModels) {
    kernel.contributions.add(
      MODEL_PROVIDER_EXTENSION_POINT,
      {
        id: "ultra",
        label: "Ultra",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:3426/v1",
        source: "plugin",
        apiKey: async () => "test",
        models: ultraModels,
      } satisfies ModelProvider,
      "models-ultra",
    );
  }

  const runtimeService = new RuntimeService(kernel, { configStore });
  const modelService = new ModelService(kernel, { configStore });
  const sessionService = new SessionService(kernel);

  return {
    dir,
    configPath,
    configStore,
    kernel,
    runtimeService,
    modelService,
    sessionService,
    createdOnPi,
    createdOnAgy,
  };
}

describe("generic model route redirects & candidate expansion", () => {
  it("validates redirect syntax and enforces exact > longest prefix wildcard > declaration order", () => {
    expect(
      validateModelRedirectRule({ from: "magpie/native-agy/*", to: "antigravity/*" }),
    ).toEqual({ ok: true });
    expect(
      validateModelRedirectRule({ from: "magpie/native-agy/neon", to: "antigravity/*" }).ok,
    ).toBe(false);
    expect(
      validateModelRedirectRule({ from: "magpie/*/neon", to: "antigravity/*" }).ok,
    ).toBe(false);
    expect(validateModelRedirectRule({ from: "bare", to: "antigravity/neon" }).ok).toBe(
      false,
    );
    expect(
      validateModelRedirectRule({ from: "magpie/a", to: "magpie/a" }).ok,
    ).toBe(false);

    const rules: StoredModelRedirectRule[] = [
      { from: "magpie/*", to: "fallback/*" },
      { from: "magpie/native-agy/*", to: "antigravity/*" },
      { from: "magpie/native-agy/gemini-4-neon", to: "custom/exact-neon" },
      { from: "magpie/disabled/*", to: "never/*", enabled: false },
    ];

    expect(
      findBestModelRedirectMatch("magpie/native-agy/gemini-4-neon", rules)?.target,
    ).toBe("custom/exact-neon");
    expect(
      findBestModelRedirectMatch("magpie/native-agy/gemini-4-hydrogen", rules)?.target,
    ).toBe("antigravity/gemini-4-hydrogen");
    expect(findBestModelRedirectMatch("magpie/other/foo", rules)?.target).toBe(
      "fallback/other/foo",
    );
    expect(
      findBestModelRedirectMatch("magpie/disabled/x", [
        { from: "magpie/disabled/*", to: "never/*", enabled: false },
      ]),
    ).toBeUndefined();
  });

  it("supports multi-hop redirects and detects cycles cleanly", () => {
    const chained = resolveRedirectChain("a/foo", [
      { from: "a/*", to: "b/*" },
      { from: "b/*", to: "c/*" },
    ]);
    expect(chained.matched).toBe(true);
    expect(chained.cycleDetected).toBe(false);
    expect(chained.target).toBe("c/foo");
    expect(chained.matchedRules).toHaveLength(2);

    const cyclicRules: StoredModelRedirectRule[] = [
      { from: "a/*", to: "b/*" },
      { from: "b/*", to: "a/*" },
    ];
    const cyclic = resolveRedirectChain("a/foo", cyclicRules);
    expect(cyclic.cycleDetected).toBe(true);
    expect(cyclic.matched).toBe(false);
    expect(cyclic.target).toBe("a/foo");
    expect(detectModelRedirectCycles(cyclicRules).length).toBeGreaterThan(0);
  });

  it("persists models.redirects in config.json and reports invalid/cyclic rules in config doctor", () => {
    const parsed = parseMiraConfig(
      JSON.stringify({
        models: {
          redirects: [
            { from: "  magpie/native-agy/* ", to: " antigravity/* " },
            {
              from: "magpie/exact",
              to: "antigravity/exact",
              enabled: false,
              fallbackOnUnavailable: false,
            },
          ],
        },
      }),
    );
    expect(parsed.models?.redirects).toEqual([
      { from: "magpie/native-agy/*", to: "antigravity/*" },
      {
        from: "magpie/exact",
        to: "antigravity/exact",
        enabled: false,
        fallbackOnUnavailable: false,
      },
    ]);
    const roundTripped = parseMiraConfig(serializeMiraConfig(parsed));
    expect(roundTripped.models?.redirects).toEqual(parsed.models?.redirects);

    const dir = makeTempDir("mira-doctor-redirects-");
    const globalPath = path.join(dir, "config.json");
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        models: {
          defaultModel: "antigravity/gemini-4-neon",
          redirects: [
            { from: "a/*", to: "b/*" },
            { from: "b/*", to: "a/*" },
            { from: "bad-no-slash", to: "c/d" },
          ],
        },
      }),
      "utf8",
    );
    const layered = new LayeredConfigService({ globalConfigPath: globalPath });
    const report = layered.doctor();
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.key.startsWith("models.redirects"))).toBe(true);
    expect(report.issues.some((i) => i.reason.includes("cycle"))).toBe(true);
  });

  it("resolves direct redirects, order-group candidate unfolding, pace preservation, and health failover", async () => {
    const h = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
    });

    // 1. Direct redirect maps an enabled source model to its configured target
    const directPlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(directPlan.redirected).toBe(true);
    expect(directPlan.target).toEqual({
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    expect(directPlan.runtimeId).toBe("agy");

    // 2. Order group whose candidate #1 matches redirect routes to runtime-agy and builds expandedFallbacks
    const groupPlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "group/team-coder-pro",
    });
    expect(groupPlan.redirected).toBe(true);
    expect(groupPlan.strategy).toBe("order");
    expect(groupPlan.target).toEqual({
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    expect(groupPlan.runtimeId).toBe("agy");
    expect(groupPlan.expandedFallbacks).toEqual([
      { provider: "magpie", id: "devin/gemini-4-neon" },
      { provider: "antigravity", id: "gemini-4-hydrogen" },
      { provider: "magpie", id: "devin/gemini-4-hydrogen" },
      { provider: "magpie", id: "group/deepseek-v4.1-flash" },
      { provider: "magpie", id: "native-agy/gemini-4-neon" },
    ]);

    // 3. Order group whose candidate #1 is healthy & NOT redirected stays untouched
    const coderPlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "group/team-coder",
    });
    expect(coderPlan.redirected).toBe(false);
    expect(coderPlan.target).toEqual({ provider: "magpie", id: "group/team-coder" });
    expect(coderPlan.runtimeId).toBe("pi");
    expect(coderPlan.expandedFallbacks).toEqual([]);

    // 4. Pace group stays atomic
    const pacePlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });
    expect(pacePlan.redirected).toBe(false);
    expect(pacePlan.strategy).toBe("pace");
    expect(pacePlan.target).toEqual({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });

    // 5. Order group with zero matching redirects stays untouched
    const claudePlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "group/team-reviewer-claude",
    });
    expect(claudePlan.redirected).toBe(false);
    expect(claudePlan.target).toEqual({
      provider: "magpie",
      id: "group/team-reviewer-claude",
    });

    // 6. When redirected target enters health cooldown, order group skips straight to next healthy candidate!
    h.modelService.markProviderQuotaExhausted(
      "antigravity",
      "quota exhausted",
      Date.now() + 60_000,
      { modelId: "gemini-4-neon", scope: "model" },
    );
    const failoverPlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "group/team-coder-pro",
    });
    expect(failoverPlan.redirected).toBe(true);
    expect(failoverPlan.target).toEqual({
      provider: "magpie",
      id: "devin/gemini-4-neon",
    });
    expect(failoverPlan.runtimeId).toBe("pi");
    expect(failoverPlan.expandedFallbacks).toEqual([
      { provider: "antigravity", id: "gemini-4-hydrogen" },
      { provider: "magpie", id: "devin/gemini-4-hydrogen" },
      { provider: "magpie", id: "group/deepseek-v4.1-flash" },
    ]);
  });

  it("rejects disabled source models and providers without applying redirects", async () => {
    const h = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
      disabledModels: ["magpie/native-agy/gemini-4-neon"],
    });

    // Directly selecting a disabled source must not fall through its redirect rule.
    const directPlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(directPlan.redirected).toBe(false);
    expect(directPlan.target).toEqual({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(directPlan.matchedRules).toEqual([]);
    expect(directPlan.expandedFallbacks).toEqual([]);
    expect(directPlan.runtimeId).toBe("pi");

    await expect(
      h.modelService.assertModelAvailable({
        provider: "magpie",
        id: "native-agy/gemini-4-neon",
      }),
    ).rejects.toThrow(/disabled/i);
    await expect(
      h.sessionService.createSession({
        cwd: h.dir,
        model: { provider: "magpie", id: "native-agy/gemini-4-neon" },
      }),
    ).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    expect(h.createdOnAgy).toHaveLength(0);

    // matchAvailableModelWithRedirects (tier availability) stays unavailable too.
    await h.modelService.setTier("strong", "magpie/native-agy/gemini-4-neon");
    const tiers = await h.modelService.getTiers();
    expect(tiers.find((t) => t.tier === "strong")).toMatchObject({
      available: false,
      status: "unconfigured",
    });

    // Disabled source provider: same rejection without redirect mapping.
    const providerDisabled = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
      disabledProviders: ["magpie"],
    });
    const providerPlan = await providerDisabled.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(providerPlan.redirected).toBe(false);
    expect(providerPlan.target).toEqual({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(providerPlan.matchedRules).toEqual([]);

    await expect(
      providerDisabled.modelService.assertModelAvailable({
        provider: "magpie",
        id: "native-agy/gemini-4-neon",
      }),
    ).rejects.toThrow(/not available/i);
    await expect(
      providerDisabled.sessionService.createSession({
        cwd: providerDisabled.dir,
        model: { provider: "magpie", id: "native-agy/gemini-4-neon" },
      }),
    ).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    expect(providerDisabled.createdOnAgy).toHaveLength(0);

    await providerDisabled.modelService.setTier(
      "strong",
      "magpie/native-agy/gemini-4-neon",
    );
    const providerTiers = await providerDisabled.modelService.getTiers();
    expect(providerTiers.find((t) => t.tier === "strong")).toMatchObject({
      available: false,
      status: "unconfigured",
    });
  });

  it("skips disabled candidates during order-group expansion instead of redirecting them", async () => {
    const h = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
      disabledModels: [
        "magpie/native-agy/gemini-4-neon",
        "magpie/native-agy/gemini-4-hydrogen",
      ],
    });

    const plan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "group/team-coder-pro",
    });
    // Candidate #1 is disabled, so its redirect to antigravity/gemini-4-neon is skipped;
    // the next enabled unredirected candidate (#2) is selected instead.
    expect(plan.strategy).toBe("order");
    expect(plan.redirected).toBe(true);
    expect(plan.target).toEqual({
      provider: "magpie",
      id: "devin/gemini-4-neon",
    });
    expect(plan.runtimeId).toBe("pi");
    expect(plan.matchedRules).toEqual([]);
    // Candidate #3 is disabled too, so it is absent from expanded fallbacks.
    expect(plan.expandedFallbacks).toEqual([
      { provider: "magpie", id: "devin/gemini-4-hydrogen" },
      { provider: "magpie", id: "group/deepseek-v4.1-flash" },
    ]);
    expect(plan.trace).toContain(
      "candidate #1: magpie/native-agy/gemini-4-neon (disabled in Mira, skipped)",
    );
  });

  it("falls back to original model when direct redirect target is unavailable and fallbackOnUnavailable is true", async () => {
    const h = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
      agyAvailable: false,
    });

    const plan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(plan.redirected).toBe(false);
    expect(plan.target).toEqual({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(plan.runtimeId).toBe("pi");

    // When fallbackOnUnavailable is explicitly false, keeps the unavailable target
    h.modelService.setRedirect({
      from: "magpie/native-agy/*",
      to: "antigravity/*",
      fallbackOnUnavailable: false,
    });
    const strictPlan = await h.modelService.resolveExecutionPlan({
      provider: "magpie",
      id: "native-agy/gemini-4-neon",
    });
    expect(strictPlan.redirected).toBe(true);
    expect(strictPlan.target).toEqual({
      provider: "antigravity",
      id: "gemini-4-neon",
    });
  });

  it("wires SessionService createSession and setModel across runtimes via resolveExecutionPlan", async () => {
    const h = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
    });

    // createSession with magpie/group/team-coder-pro transparently launches on runtime-agy
    const created = await h.sessionService.createSession({
      cwd: h.dir,
      model: { provider: "magpie", id: "group/team-coder-pro" },
    });
    expect(created.runtimeId).toBe("agy");
    expect(created.model).toEqual({ provider: "antigravity", id: "gemini-4-neon" });
    expect(created.routedFromModel).toEqual({
      provider: "magpie",
      id: "group/team-coder-pro",
    });
    expect(h.createdOnAgy).toHaveLength(1);
    expect(h.createdOnPi).toHaveLength(0);

    // setModel to an unredirected Magpie group rebinds cleanly back to pi
    await h.sessionService.setModel(created.id, {
      provider: "magpie",
      id: "group/team-coder",
    });
    const afterSwitch = h.sessionService.getSession(created.id);
    expect(afterSwitch?.runtimeId).toBe("pi");
    expect(afterSwitch?.model).toEqual({ provider: "magpie", id: "group/team-coder" });
    expect(afterSwitch?.routedFromModel).toBeUndefined();

    // setModel back to redirected group rebinds cleanly to agy
    await h.sessionService.setModel(created.id, {
      provider: "magpie",
      id: "group/team-coder-pro",
    });
    const afterReRedirect = h.sessionService.getSession(created.id);
    expect(afterReRedirect?.runtimeId).toBe("agy");
    expect(afterReRedirect?.model).toEqual({
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    expect(afterReRedirect?.routedFromModel).toEqual({
      provider: "magpie",
      id: "group/team-coder-pro",
    });
  });

  it("exposes model.redirect.{list,set,remove,test} Core RPC commands", async () => {
    const h = setupRedirectHarness();
    const commands = new CoreCommandRegistry(h.kernel);
    registerModelRpcCommands({
      commands,
      models: h.modelService,
      sessions: h.sessionService,
    } as unknown as RpcContext);
    const call = async (id: string, params: Record<string, unknown>) =>
      commands.get(id)!.handler(params);

    const initial = (await call("model.redirect.list", {})) as {
      redirects: StoredModelRedirectRule[];
    };
    expect(initial.redirects).toEqual([]);

    const afterSet = (await call("model.redirect.set", {
      from: "magpie/native-agy/*",
      to: "antigravity/*",
    })) as { redirects: StoredModelRedirectRule[] };
    expect(afterSet.redirects).toEqual([
      { from: "magpie/native-agy/*", to: "antigravity/*" },
    ]);

    const tested = (await call("model.redirect.test", {
      model: "magpie/group/team-coder-pro",
    })) as {
      redirected: boolean;
      target: ModelRef;
      runtimeId?: string;
      expandedFallbacks: ModelRef[];
    };
    expect(tested.redirected).toBe(true);
    expect(tested.target).toEqual({ provider: "antigravity", id: "gemini-4-neon" });
    expect(tested.runtimeId).toBe("agy");
    expect(tested.expandedFallbacks.length).toBeGreaterThan(0);

    // Rejects cyclic rule via RPC
    await expect(
      call("model.redirect.set", {
        from: "antigravity/*",
        to: "magpie/native-agy/*",
      }),
    ).rejects.toThrow(/cycle/i);

    const afterRemove = (await call("model.redirect.remove", {
      from: "magpie/native-agy/*",
    })) as { redirects: StoredModelRedirectRule[] };
    expect(afterRemove.redirects).toEqual([]);
  });

  it("restores routedFromModel when hydrating a redirected session after restart", async () => {
    const h = setupRedirectHarness({
      initialRedirects: [{ from: "magpie/native-agy/*", to: "antigravity/*" }],
    });
    const kvData = new Map<string, unknown>();
    const fakeStore = {
      kv: {
        get: async <T>(key: string) => kvData.get(key) as T | undefined,
        set: async (key: string, value: unknown) => {
          kvData.set(key, structuredClone(value));
        },
        delete: async (key: string) => {
          kvData.delete(key);
        },
        list: async (prefix?: string) =>
          [...kvData.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      },
      events: {
        append: async () => {},
        read: async () => [],
      },
    };
    h.kernel.services.register("store", fakeStore, "test-store");

    const created = await h.sessionService.createSession({
      cwd: h.dir,
      model: { provider: "magpie", id: "group/team-coder-pro" },
    });
    expect(created.routedFromModel).toEqual({
      provider: "magpie",
      id: "group/team-coder-pro",
    });

    // Setting a note triggers persistence even without runtime turn activity
    h.sessionService.setSessionNote(created.id, "redirect-hydrate-test");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const restarted = new SessionService(h.kernel);
    await restarted.hydrateFromStore();
    const hydrated = restarted.getSession(created.id);
    expect(hydrated?.model).toEqual({
      provider: "antigravity",
      id: "gemini-4-neon",
    });
    expect(hydrated?.routedFromModel).toEqual({
      provider: "magpie",
      id: "group/team-coder-pro",
    });
  });

  describe("several targets per rule", () => {
    const from = "magpie/native-agy/*";
    const multi: StoredModelRedirectRule = { from, to: ["ultra/*", "antigravity/*"] };
    const neon = { provider: "magpie", id: "native-agy/gemini-4-neon" };
    const ultraNeon = { provider: "ultra", id: "gemini-4-neon" };
    const agyNeon = { provider: "antigravity", id: "gemini-4-neon" };
    const coolDown = (h: ReturnType<typeof setupRedirectHarness>, provider: string) =>
      h.modelService.markProviderQuotaExhausted(provider, "quota", Date.now() + 60_000, {
        modelId: "gemini-4-neon",
        scope: "model",
      });

    it("validates every target", () => {
      expect(validateModelRedirectRule(multi)).toEqual({ ok: true });
      for (const to of [[], ["b/*", "b/*"], ["b/*", from], ["b/*", "bare"], ["b/*", " "]]) {
        expect(validateModelRedirectRule({ from, to }).ok).toBe(false);
      }
      expect(validateModelRedirectRule({ from: "a/x", to: ["b/x", "c/*"] }).ok).toBe(false);
    });

    it("follows every branch in order, deduplicates, and reports a cycle in any branch", () => {
      const rules: StoredModelRedirectRule[] = [
        { from: "a/*", to: ["b/*", "c/*", "d/*"] },
        { from: "b/*", to: ["d/*", "e/*"] },
      ];
      expect(resolveRedirectChain("a/x", rules).targets.map((t) => t.target)).toEqual([
        "d/x",
        "e/x",
        "c/x",
      ]);
      const cyclic: StoredModelRedirectRule[] = [...rules, { from: "c/*", to: ["f/*", "a/*"] }];
      expect(resolveRedirectChain("a/x", cyclic).cycleDetected).toBe(true);
      expect(detectModelRedirectCycles(cyclic).length).toBeGreaterThan(0);
    });

    it("keeps the list through config round trips and config doctor", () => {
      const parsed = parseMiraConfig(JSON.stringify({ models: { redirects: [multi] } }));
      expect(parsed.models?.redirects).toEqual([multi]);
      expect(parseMiraConfig(serializeMiraConfig(parsed)).models?.redirects).toEqual([multi]);

      const file = path.join(makeTempDir("mira-doctor-multi-"), "config.json");
      const redirectIssues = (to: unknown) => {
        fs.writeFileSync(file, JSON.stringify({ models: { redirects: [{ from, to }] } }));
        return new LayeredConfigService({ globalConfigPath: file })
          .doctor()
          .issues.filter((i) => i.key.startsWith("models.redirects"));
      };
      expect(redirectIssues(multi.to)).toEqual([]);
      expect(redirectIssues([])).toHaveLength(1);
      expect(redirectIssues(["ultra/*", 1])).toHaveLength(1);
    });

    it("selects the first usable target and falls back through the rest, then the original", async () => {
      const h = setupRedirectHarness({
        initialRedirects: [multi],
        ultraModels: ["gemini-4-neon"],
      });
      const plan = await h.modelService.resolveExecutionPlan(neon);
      expect(plan.target).toEqual(ultraNeon);
      expect(plan.expandedFallbacks).toEqual([agyNeon, neon]);

      // `ultra` does not serve this model.
      const missing = await h.modelService.resolveExecutionPlan({
        provider: "magpie",
        id: "native-agy/gemini-4-hydrogen",
      });
      expect(missing.target).toEqual({ provider: "antigravity", id: "gemini-4-hydrogen" });
      expect(missing.trace.some((l) => l.includes("ultra/gemini-4-hydrogen") && l.includes("skipped"))).toBe(true);

      coolDown(h, "ultra");
      expect((await h.modelService.resolveExecutionPlan(neon)).target).toEqual(agyNeon);
      coolDown(h, "antigravity");
      expect((await h.modelService.resolveExecutionPlan(neon)).target).toEqual(neon);
    });

    it("skips a disabled target", async () => {
      const h = setupRedirectHarness({
        initialRedirects: [multi],
        ultraModels: ["gemini-4-neon"],
        disabledModels: ["ultra/gemini-4-neon"],
      });
      expect((await h.modelService.resolveExecutionPlan(neon)).target).toEqual(agyNeon);
    });

    it("still tries every target when falling back to the original is off", async () => {
      const h = setupRedirectHarness({
        initialRedirects: [{ ...multi, fallbackOnUnavailable: false }],
        ultraModels: ["gemini-4-neon"],
      });
      expect((await h.modelService.resolveExecutionPlan(neon)).expandedFallbacks).toEqual([
        agyNeon,
      ]);
      coolDown(h, "ultra");
      const plan = await h.modelService.resolveExecutionPlan(neon);
      expect(plan.target).toEqual(agyNeon);
      expect(plan.expandedFallbacks).toEqual([]);
    });

    it("puts remaining targets before the next group candidate", async () => {
      const h = setupRedirectHarness({
        initialRedirects: [multi],
        ultraModels: ["gemini-4-neon"],
      });
      const group = { provider: "magpie", id: "group/team-coder-pro" };
      const plan = await h.modelService.resolveExecutionPlan(group);
      expect(plan.target).toEqual(ultraNeon);
      expect(plan.expandedFallbacks.slice(0, 2)).toEqual([
        agyNeon,
        { provider: "magpie", id: "devin/gemini-4-neon" },
      ]);

      // What a session asks for after the first target failed.
      const retry = await h.modelService.resolveExecutionPlan(group, {
        excludeTargets: new Set(["ultra/gemini-4-neon"]),
      });
      expect(retry.target).toEqual(agyNeon);
    });

    it("accepts a list or a single string through model.redirect.set", async () => {
      const h = setupRedirectHarness();
      const commands = new CoreCommandRegistry(h.kernel);
      registerModelRpcCommands({
        commands,
        models: h.modelService,
        sessions: h.sessionService,
      } as unknown as RpcContext);
      const set = (to: unknown) =>
        commands.get("model.redirect.set")!.handler({ from, to });
      expect(await set(multi.to)).toEqual({ redirects: [multi] });
      // The CLI always sends a list; one target is stored as a plain string.
      expect(await set(["antigravity/*"])).toEqual({
        redirects: [{ from, to: "antigravity/*" }],
      });
      await expect((async () => set([]))()).rejects.toThrow(/at least one target/);
    });
  });
});
