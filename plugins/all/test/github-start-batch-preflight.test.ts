import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, MODEL_PROVIDER_POINT, RUNTIME_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  Disposable,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
} from "../../../packages/ui-api/src/index.ts";
import { afterEach, describe, expect, it } from "vitest";
import {
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  LayeredConfigService,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../../../packages/app/src/index.ts";
import { createGithubIssuesPlugin } from "../../github-issues/src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const CAPS: RuntimeCapabilities = {
  subagents: false,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: true,
  costTracking: false,
  rewind: "in-place",
  steer: true,
  listModels: true,
  modelSwitchInTurn: true,
  permissionModes: ["review", "default", "auto", "turbo"],
  turnContext: true,
};

function createGithubBatchTestEnv(liveModels: readonly ModelInfo[]) {
  const home = makeTempDir("mira-gh-batch-home-");
  const workspace = makeTempDir("mira-gh-batch-ws-");
  const configPath = path.join(home, ".mira", "config.yml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });

  const configStore = new MiraConfigStore(configPath);
  const layered = new LayeredConfigService({
    homeDir: home,
    globalConfigPath: configPath,
  });

  let createdCount = 0;
  const runtime: AgentRuntime = {
    id: "pi",
    capabilities: () => CAPS,
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      createdCount += 1;
      const sessionId = `pi-gh-${createdCount}`;
      return {
        ref: { runtimeId: "pi", sessionId, cwd: opts.cwd },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "text.delta", text: "started" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async setThinkingLevel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not used");
    },
    listModels: async () => [...liveModels],
    supportedApis: () => ["openai-completions", "anthropic-messages"],
    registerModelProvider(): Disposable {
      return { dispose() {} };
    },
  };

  const kernel = createKernel({
    pluginsConfig: {
      plugins: [
        {
          id: "github-issues",
          enabled: true,
          config: {
            repo: "acme/demo",
            token: "ghp_test",
            defaultWorkspace: workspace,
            defaultModel: "",
            useWorktree: false,
            claimMode: "off",
          },
        },
      ],
    },
  });
  kernel.services.register("mira.config.store", configStore);
  kernel.services.register("config.layered", layered);
  kernel.contributions.add(RUNTIME_POINT, runtime, "runtime-pi");
  kernel.contributions.add(
    MODEL_PROVIDER_POINT,
    {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:3425/v1",
      source: "plugin",
      requiresApiKey: false,
      apiKey: async () => undefined,
      listModels: async () => [...liveModels],
    } satisfies ModelProvider,
    "models-magpie",
  );

  const models = new ModelService(kernel, {
    configStore,
    secrets: createSecretService({
      backend: new InMemorySecretBackend(),
      env: {},
    }),
  });
  models.syncProviders();

  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, models);

  const mockIssues = [
    {
      number: 10,
      title: "Fix batch launch model routing",
      body: "Ensure batch launch routes via lead candidates",
      state: "open",
      html_url: "https://github.com/acme/demo/issues/10",
      user: { login: "alice" },
      author_association: "OWNER",
      labels: [],
      updated_at: "2026-12-14T00:00:00Z",
    },
    {
      number: 11,
      title: "Add model preflight validation",
      body: "Validate model availability before session creation",
      state: "open",
      html_url: "https://github.com/acme/demo/issues/11",
      user: { login: "alice" },
      author_association: "OWNER",
      labels: [],
      updated_at: "2026-12-14T00:00:00Z",
    },
  ];

  const fetchImpl = (async () =>
    new Response(JSON.stringify(mockIssues), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const plugin = createGithubIssuesPlugin({ fetchImpl });
  kernel.register(plugin);

  return {
    kernel,
    models,
    sessions,
    router,
    workspace,
    getCreatedCount: () => createdCount,
    getCmd(id: string): CommandDefinition {
      const cmd = kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id);
      if (!cmd) throw new Error(`Command not found: ${id}`);
      return cmd;
    },
  };
}

describe("github.start-batch end-to-end model routing & preflight", () => {
  it("routes start-batch without --model via lead candidates when defaultModel is null, and rejects unavailable --model without creating error sessions", async () => {
    const liveModel: ModelInfo = {
      id: "group/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "magpie",
      reasoningLevels: ["low", "medium", "high"],
    };
    const env = createGithubBatchTestEnv([liveModel]);
    await env.kernel.reconcile();
    await env.models.refreshProvider("magpie");
    await env.getCmd("github.sync").handler({});

    // Configure lead candidates ONLY (defaultModel remains unset / null).
    await env.router.dispatch("model.lead.set", {
      scope: "global",
      candidates: [
        { model: "magpie/group/deepseek-v4.1-flash:high", when: "常规批量开发" },
      ],
    });

    // 1. An out-of-pool explicit model fails immediately and leaves 0 sessions.
    // Since lead-model governance rejects it before creation with a structured error,
    // and the plugin lets that rejection bubble untouched.
    let badError: unknown;
    try {
      await env.getCmd("github.start-batch").handler({
        numbers: "10,11",
        mode: "team-session",
        cwd: env.workspace,
        model: "magpie/group/claude-opus-5-5",
      });
    } catch (err) {
      badError = err;
    }
    expect((badError as { code?: string } | undefined)?.code).toBe(
      "LEAD_MODEL_NOT_ALLOWED",
    );
    expect((badError as Error | undefined)?.message).toMatch(
      /magpie\/group\/claude-opus-5-5/,
    );
    expect(env.sessions.listSessions()).toHaveLength(0);
    expect(env.getCreatedCount()).toBe(0);

    // 2. start-batch --mode team-session without --model uses lead candidate pool
    const okRes = (await env.getCmd("github.start-batch").handler({
      numbers: "10,11",
      mode: "team-session",
      cwd: env.workspace,
    })) as { ok: boolean; data?: { sessionId?: string } };
    expect(okRes.ok).toBe(true);
    const createdId = okRes.data?.sessionId;
    expect(createdId).toBeTruthy();
    const sess = env.sessions.getSession(createdId!);
    expect(sess?.model).toEqual({
      provider: "magpie",
      id: "group/deepseek-v4.1-flash",
    });
    expect(sess?.thinkingLevel).toBe("high");

    // Duplicate-start guard: archive the active team session
    // before starting the same issues again.
    await env.sessions.archiveSession(createdId!, { force: true });

    // 3. start-batch --mode per-issue without --model also uses lead candidates
    const perIssueRes = (await env.getCmd("github.start-batch").handler({
      numbers: "10,11",
      mode: "per-issue",
      cwd: env.workspace,
    })) as {
      ok: boolean;
      data?: { started: Array<{ issueNumber: number; sessionId: string }> };
    };
    expect(perIssueRes.ok).toBe(true);
    expect(perIssueRes.data?.started).toHaveLength(2);
    for (const item of perIssueRes.data?.started ?? []) {
      const s = env.sessions.getSession(item.sessionId);
      expect(s?.model).toEqual({
        provider: "magpie",
        id: "group/deepseek-v4.1-flash",
      });
      expect(s?.thinkingLevel).toBe("high");
    }

    // Archive the per-issue sessions so step 4 reaches model preflight instead
    // of being skipped by the duplicate-start guard.
    for (const item of perIssueRes.data?.started ?? []) {
      await env.sessions.archiveSession(item.sessionId, { force: true });
    }

    // 4. per-issue with an out-of-pool explicit --model creates 0 additional
    // sessions; lead-model governance rejects it with the structured error code.
    const countBeforeBadPerIssue = env.sessions.listSessions().length;
    let badPerIssueError: unknown;
    try {
      await env.getCmd("github.start-batch").handler({
        numbers: "10,11",
        mode: "per-issue",
        cwd: env.workspace,
        model: "magpie/group/claude-opus-5-5",
      });
    } catch (err) {
      badPerIssueError = err;
    }
    expect((badPerIssueError as { code?: string } | undefined)?.code).toBe(
      "LEAD_MODEL_NOT_ALLOWED",
    );
    expect(env.sessions.listSessions()).toHaveLength(countBeforeBadPerIssue);

    await env.sessions.disposeAll();
    env.models.dispose();
  });
});
