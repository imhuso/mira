import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, definePlugin } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
} from "@mira/runtime-api";
import {
  CHANNEL_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChannelInboundMessage,
  type ChannelOutboundMessage,
  type ChannelProvider,
  type PluginActionResult,
  type PluginPageContribution,
  type PluginPageSummary,
  type PluginViewDocument,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_SERVICE_NAME,
  CoreRpcRouter,
  InMemorySecretBackend,
  MiraConfigStore,
  createSecretService,
  type AppPluginHost,
} from "../src/index.ts";

function createStubRuntime(): {
  runtime: AgentRuntime;
  prompts: Array<{ sessionId: string; text: string }>;
} {
  const prompts: Array<{ sessionId: string; text: string }> = [];
  let seq = 0;

  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["default"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };

  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [];
    },
    async createSession(_options: SessionOptions): Promise<RuntimeSession> {
      const id = `rt_${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(input): AsyncIterable<RuntimeEvent> {
          prompts.push({ sessionId: id, text: input.text });
          yield { type: "text.delta", text: `Ack: ${input.text}` };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };

  return { runtime, prompts };
}

describe("Application-Layer Plugin System (GitHub Issues + Telegram Channel)", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports GitHub Issues sync -> declarative UI -> 开工 -> Telegram notification", async () => {
    const kernel = createKernel();
    const { runtime, prompts } = createStubRuntime();
    kernel.services.register("runtime", runtime, "test");
    kernel.services.register(
      "secrets",
      createSecretService({ backend: new InMemorySecretBackend() }),
      "test",
    );

    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-app-plugin-ws-"));
    tmpDirs.push(workdir);
    await router.dispatch("workspace.add", { path: workdir, name: "demo-repo" });

    const sentToTelegram: ChannelOutboundMessage[] = [];
    const receivedInbound: ChannelInboundMessage[] = [];

    // 1. Register a Telegram channel plugin
    const telegramPlugin = definePlugin({
      id: "telegram",
      name: "Telegram",
      builtin: true,
      api: "^1",
      requires: [APP_SERVICE_NAME],
      extensionPoints: [CHANNEL_CONTRIBUTION_POINT],
      apply(ctx) {
        const app = ctx.service<AppPluginHost>(APP_SERVICE_NAME).forPlugin("telegram");
        const provider: ChannelProvider = {
          id: "telegram",
          name: "Telegram Bot",
          icon: "send",
          status: () => ({
            state: "connected",
            account: "@mira_bot",
            updatedAt: Date.now(),
          }),
          async send(msg) {
            sentToTelegram.push(msg);
            return {
              ok: true,
              messageId: `tg_${sentToTelegram.length}`,
              target: msg.target ?? "chat_default",
            };
          },
        };
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, provider);
        const unsub = app.channels.onInbound((msg) => {
          receivedInbound.push(msg);
        });
        ctx.onDispose(unsub);
      },
    });

    // 2. Register a GitHub Issues plugin that collaborates with Telegram via L4 app.channels
    const githubPlugin = definePlugin({
      id: "github-issues",
      name: "GitHub Issues",
      builtin: true,
      api: "^1",
      requires: [APP_SERVICE_NAME],
      extensionPoints: [UI_PAGE_CONTRIBUTION_POINT],
      apply(ctx) {
        const app = ctx.service<AppPluginHost>(APP_SERVICE_NAME).forPlugin("github-issues");

        interface Issue {
          id: number;
          title: string;
          status: "open" | "in_progress";
          sessionId?: string;
        }

        const page: PluginPageContribution = {
          id: "github.issues",
          pluginId: "github-issues",
          slot: "ui.page",
          title: "GitHub Issues",
          icon: "github",
          order: 10,
          async render(viewCtx) {
            const issues = (await app.storage.get<Issue[]>("issues")) ?? [];
            const q = (viewCtx.query ?? "").toLowerCase();
            const filtered = issues.filter((issue) => {
              if (viewCtx.filter && viewCtx.filter !== "all" && issue.status !== viewCtx.filter) {
                return false;
              }
              return !q || issue.title.toLowerCase().includes(q);
            });
            return {
              title: "GitHub Issues",
              subtitle: "Synced repository issues",
              headerActions: [{ id: "sync", label: "同步 Issues", variant: "primary" }],
              filters: {
                searchPlaceholder: "搜索 Issue...",
                tabs: [
                  { value: "all", label: "全部", count: issues.length },
                  {
                    value: "open",
                    label: "待开工",
                    count: issues.filter((i) => i.status === "open").length,
                  },
                ],
              },
              blocks: [
                {
                  type: "list",
                  title: "需求列表",
                  items: filtered.map((i) => ({
                    id: String(i.id),
                    title: `#${i.id} ${i.title}`,
                    badges: [{ label: i.status }],
                    actions: [
                      {
                        id: "start-work",
                        label: "开工",
                        variant: "primary",
                        payload: { issueId: i.id },
                      },
                    ],
                  })),
                },
              ],
            };
          },
          async onAction(actionId, payload, viewCtx) {
            if (actionId === "sync") {
              const synced: Issue[] = [
                { id: 42, title: "Support plugin app pages", status: "open" },
                { id: 43, title: "Connect Telegram bot", status: "open" },
              ];
              await app.storage.set("issues", synced);
              return { ok: true, message: "Synced 2 issues", tone: "success" };
            }
            if (actionId === "start-work") {
              const issueId = Number(payload.issueId);
              const issues = (await app.storage.get<Issue[]>("issues")) ?? [];
              const target = issues.find((i) => i.id === issueId);
              if (!target) {
                return { ok: false, message: "Issue not found", tone: "danger" };
              }
              const ws = viewCtx.workspaceCwd ?? (await app.workspaces.getDefault())?.path;
              const session = await app.sessions.start({
                cwd: ws!,
                title: `#${target.id} ${target.title}`,
                model: { provider: "stub", id: "stub-1" },
                leadGoverned: false,
                prompt: `Implement GitHub Issue #${target.id}: ${target.title}`,
              });
              const updated = issues.map((i) =>
                i.id === issueId
                  ? { ...i, status: "in_progress" as const, sessionId: session.id }
                  : i,
              );
              await app.storage.set("issues", updated);
              // Notify Telegram channel without importing the telegram plugin!
              if (app.channels.getProvider("telegram")) {
                await app.channels.send("telegram", {
                  text: `🚀 已开工 #${target.id}: ${target.title}`,
                  target: "chat_dev",
                });
              }
              return {
                ok: true,
                message: `已开工 #${target.id}`,
                tone: "success",
                navigate: { kind: "session", sessionId: session.id, cwd: ws },
              };
            }
            return { ok: false, message: "Unknown action" };
          },
        };

        ctx.contribute(UI_PAGE_CONTRIBUTION_POINT, page);
      },
    });

    kernel.registerAll([telegramPlugin, githubPlugin]);
    await kernel.reconcile();

    expect(kernel.getState("telegram")).toBe("active");
    expect(kernel.getState("github-issues")).toBe("active");

    // Verify ui.pages lists the GitHub page
    const pages = (await router.dispatch("ui.pages")) as PluginPageSummary[];
    expect(pages.map((p) => p.id)).toContain("github.issues");

    // Sync issues via ui.page.action
    const syncRes = (await router.dispatch("ui.page.action", {
      pageId: "github.issues",
      actionId: "sync",
    })) as PluginActionResult;
    expect(syncRes.ok).toBe(true);

    // Render and filter via ui.page.render
    const rendered = (await router.dispatch("ui.page.render", {
      pageId: "github.issues",
      query: "Telegram",
    })) as PluginViewDocument;
    const listBlock = rendered.blocks[0];
    expect(listBlock?.type).toBe("list");
    if (listBlock?.type === "list") {
      expect(listBlock.items).toHaveLength(1);
      expect(listBlock.items[0]?.title).toContain("#43");
    }

    // Click "Start work" on Issue #42
    const startRes = (await router.dispatch("ui.page.action", {
      pageId: "github.issues",
      actionId: "start-work",
      payload: { issueId: 42 },
    })) as PluginActionResult;
    expect(startRes.ok).toBe(true);
    expect(startRes.navigate?.kind).toBe("session");

    // Verify session was created & prompted (prompt runs asynchronously after start)
    for (let i = 0; i < 20 && prompts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]?.text).toContain("GitHub Issue #42");

    // Verify Telegram received the notification via channel service
    expect(sentToTelegram).toHaveLength(1);
    expect(sentToTelegram[0]?.text).toContain("已开工 #42");

    // Verify channel.list, channel.send, and channel.messages RPC parity
    const channels = (await router.dispatch("channel.list")) as Array<{
      id: string;
      status: { state: string };
    }>;
    expect(channels).toHaveLength(1);
    expect(channels[0]?.id).toBe("telegram");
    expect(channels[0]?.status.state).toBe("connected");

    await router.dispatch("channel.send", {
      channelId: "telegram",
      text: "Manual ping from CLI",
      target: "chat_ops",
    });
    expect(sentToTelegram).toHaveLength(2);

    // Verify inbound Telegram message recording & dispatch
    router.channels.emitInbound({
      id: "in_1",
      channelId: "telegram",
      target: "chat_ops",
      senderName: "Alice",
      text: "/status",
      timestamp: Date.now(),
    });
    expect(receivedInbound).toHaveLength(1);

    const history = (await router.dispatch("channel.messages", {
      channelId: "telegram",
    })) as Array<{ direction: string; text: string }>;
    expect(history).toHaveLength(3);
    expect(history[2]?.direction).toBe("inbound");
    expect(history[2]?.text).toBe("/status");

    // Verify scoped secrets isolation between plugins
    const ghSecrets = router.appHost.secrets("github-issues");
    const tgSecrets = router.appHost.secrets("telegram");
    await ghSecrets.set("token", "ghp_secret");
    await tgSecrets.set("token", "tg_bot_token");
    expect(await ghSecrets.get("token")).toBe("ghp_secret");
    expect(await tgSecrets.get("token")).toBe("tg_bot_token");

    router.appHost.disposeAll();
    await kernel.dispose();
  });

  it("refuses issue starts from outside Mira before any session exists while intake is off", async () => {
    const kernel = createKernel();
    kernel.services.register("runtime", createStubRuntime().runtime, "test");
    const router = new CoreRpcRouter(kernel);
    const start = vi.fn(async () => ({ ok: true }));
    router.commands.register({
      id: "issue.start",
      domain: "issue",
      action: "start",
      description: "Start an issue",
      inputSchema: { type: "object", properties: {} },
      handler: start,
    });
    vi.spyOn(router.autopilot, "assertExternalStartAllowed").mockImplementation(() => {
      throw new Error("intake paused");
    });

    const params = { ids: ["local:1"], cwd: os.tmpdir() };
    await expect(
      router.dispatch("issue.start", { ...params, externalCaller: true }),
    ).rejects.toThrow("intake paused");
    expect(start).not.toHaveBeenCalled();
    // Starts from the app are the user's own choice.
    await router.dispatch("issue.start", params);
    expect(start).toHaveBeenCalledTimes(1);

    router.appHost.disposeAll();
    await kernel.dispose();
  });

  it("scaffolds and hot-reloads external app and channel plugins via plugin.scaffold + plugin.reload", async () => {
    const kernel = createKernel();
    const { runtime } = createStubRuntime();
    kernel.services.register("runtime", runtime, "test");
    const router = new CoreRpcRouter(kernel);

    const pluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ext-scaffold-"));
    tmpDirs.push(pluginsDir);

    const appScaffold = (await router.dispatch("plugin.scaffold", {
      id: "my-github",
      name: "My GitHub",
      template: "app",
      dir: pluginsDir,
    })) as { ok: boolean; dir: string };
    expect(appScaffold.ok).toBe(true);
    expect(fs.existsSync(path.join(appScaffold.dir, "mira-plugin.json"))).toBe(true);

    const tgScaffold = (await router.dispatch("plugin.scaffold", {
      id: "my-tg",
      name: "My Telegram",
      template: "channel",
      dir: pluginsDir,
    })) as { ok: boolean; dir: string };
    expect(tgScaffold.ok).toBe(true);

    const reloadRes = (await router.dispatch("plugin.reload", {
      dir: pluginsDir,
    })) as { ok: boolean; registered: string[]; errors: unknown[] };
    expect(reloadRes.ok).toBe(true);
    expect(reloadRes.errors).toEqual([]);
    expect(reloadRes.registered.sort()).toEqual(["my-github", "my-tg"]);

    // Newly loaded external plugins start disabled by default until enabled.
    expect(kernel.getPluginRecord("my-github")).toMatchObject({
      builtin: false,
      enabled: false,
      state: "off",
    });
    expect(kernel.getPluginRecord("my-tg")).toMatchObject({
      builtin: false,
      enabled: false,
      state: "off",
    });

    await router.dispatch("plugin.enable", { id: "my-github" });
    await router.dispatch("plugin.enable", { id: "my-tg" });

    const pages = (await router.dispatch("ui.pages")) as PluginPageSummary[];
    expect(pages.map((p) => p.id).sort()).toEqual([
      "core.unattended.ledger",
      "my-github.main",
      "my-tg.channel",
    ]);

    const sendRes = (await router.dispatch("channel.send", {
      channelId: "my-tg",
      text: "Hello TG",
    })) as { ok: boolean };
    expect(sendRes.ok).toBe(true);

    router.appHost.disposeAll();
    await kernel.dispose();
  });

  it("eagerly binds worktree on sessions.start with worktreeBranch while keeping lazy instruction when worktreeBranch is omitted", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-app-plugin-wt-"));
    const cfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-app-plugin-cfg-"));
    tmpDirs.push(repoDir, cfgRoot);
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const kernel = createKernel();
    const configStore = new MiraConfigStore(path.join(cfgRoot, "config.yml"));
    configStore.update((cur) => ({ ...cur, worktreeDir: path.join(cfgRoot, "wts") }));
    kernel.services.register("mira.config.store", configStore, "test");
    const { runtime, prompts } = createStubRuntime();
    kernel.services.register("runtime", runtime, "test");
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });

    const userPrompts: string[] = [];
    kernel.events.on<{ text?: string }>("session.user_prompt", (payload) => {
      if (typeof payload?.text === "string") {
        userPrompts.push(payload.text);
      }
    });

    let resolveTurn1 = () => {};
    let resolveTurn2 = () => {};
    const turnDone1 = new Promise<void>((resolve) => {
      resolveTurn1 = resolve;
    });
    const turnDone2 = new Promise<void>((resolve) => {
      resolveTurn2 = resolve;
    });
    let turnEnds = 0;
    kernel.events.on<{ event?: { type?: string } }>("session.event", (payload) => {
      if (payload?.event?.type === "turn.end") {
        turnEnds += 1;
        if (turnEnds === 1) resolveTurn1();
        if (turnEnds === 2) resolveTurn2();
      }
    });

    const scoped = router.appHost.forPlugin("github-issues");
    const startedEager = await scoped.sessions.start({
      cwd: repoDir,
      title: "#42 Fix duplicate prompt boilerplate",
      model: { provider: "stub", id: "stub-1" },
      leadGoverned: false,
      prompt: "#42",
      worktree: true,
      worktreeBranch: "issue-42",
    });
    await turnDone1;

    expect(startedEager.cwd).not.toBe(repoDir);
    expect(fs.existsSync(startedEager.cwd)).toBe(true);
    expect(startedEager.worktree?.branch).toBe("issue-42");
    expect(userPrompts).toEqual(["#42"]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).not.toContain("<mira_worktree_instruction>");
    expect(prompts[0]?.text).not.toContain("[建议分支名：");
    expect(prompts[0]?.text.trim()).toBe("#42");

    await scoped.sessions.start({
      cwd: repoDir,
      title: "Lazy worktree session",
      model: { provider: "stub", id: "stub-1" },
      leadGoverned: false,
      prompt: "start lazy",
      worktree: true,
    });
    await turnDone2;
    expect(userPrompts).toEqual(["#42", "start lazy"]);
    expect(prompts[1]?.text).toContain("<mira_worktree_instruction>");
    expect(prompts[1]?.text.trim().endsWith("start lazy")).toBe(true);

    router.appHost.disposeAll();
    await kernel.dispose();
  });
});

describe("AppPluginHost.sessions.abort and SessionService.abort wait", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not cascade, kill jobs, or wait when plugin abort() is called without options, and forwards explicit options with the plugin as the source", async () => {
    const kernel = createKernel();
    const { runtime } = createStubRuntime();
    kernel.services.register("runtime", runtime, "test");
    kernel.services.register(
      "secrets",
      createSecretService({ backend: new InMemorySecretBackend() }),
      "test",
    );
    const router = new CoreRpcRouter(kernel);
    const receivedCalls: Array<{
      readonly sessionId: string;
      readonly options: unknown;
    }> = [];
    const origAbort = router.sessions.abort.bind(router.sessions);
    (router.sessions as unknown as { abort: typeof router.sessions.abort }).abort = async (
      sessionId,
      options,
    ) => {
      receivedCalls.push({
        sessionId,
        options,
      });
      return { stoppedAgentsCount: 0, stoppedJobsCount: 0 };
    };

    const scoped = router.appHost.forPlugin("github-issues");
    await scoped.sessions.abort("sess-default");
    await scoped.sessions.abort("sess-explicit", {
      cascade: true,
      jobs: true,
      wait: true,
    });

    expect(receivedCalls).toEqual([
      {
        sessionId: "sess-default",
        options: { interruptedBy: { kind: "plugin", id: "github-issues" } },
      },
      {
        sessionId: "sess-explicit",
        options: {
          cascade: true,
          jobs: true,
          wait: true,
          interruptedBy: { kind: "plugin", id: "github-issues" },
        },
      },
    ]);

    (router.sessions as unknown as { abort: typeof router.sessions.abort }).abort = origAbort;
    router.appHost.disposeAll();
    await kernel.dispose();
  });

  it("SessionService.abort({ wait: true }) waits for the active turn to finish and throws on timeout", async () => {
    const kernel = createKernel();
    let releaseTurn: (() => void) | undefined;
    let shouldHang = false;
    let abortCalled = false;

    const caps: RuntimeCapabilities = {
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: false,
      mcp: false,
      modelSwitching: false,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: false,
      modelSwitchInTurn: false,
      permissionModes: ["default"],
      inProcessTools: true,
      builtinToolsOverridable: true,
    };

    const runtime: AgentRuntime = {
      id: "stub-wait",
      capabilities: () => caps,
      supportedApis: () => [],
      async listModels(): Promise<readonly ModelInfo[]> {
        return [];
      },
      async createSession(): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "stub-wait", sessionId: "rt_wait_1" },
          async *prompt(): AsyncIterable<RuntimeEvent> {
            await new Promise<void>((resolve) => {
              releaseTurn = resolve;
            });
            yield { type: "turn.end", reason: "aborted" };
          },
          async abort() {
            abortCalled = true;
            if (!shouldHang) {
              setTimeout(() => releaseTurn?.(), 20);
            }
          },
          async respond() {},
          async setModel() {},
          async dispose() {},
        };
      },
      async resumeSession(): Promise<RuntimeSession> {
        throw new Error("not implemented");
      },
    };

    kernel.services.register("runtime", runtime, "test");
    kernel.services.register(
      "secrets",
      createSecretService({ backend: new InMemorySecretBackend() }),
      "test",
    );
    const router = new CoreRpcRouter(kernel);
    Object.assign(kernel.services.tryGet("models") ?? {}, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-abort-wait-"));
    tmpDirs.push(workdir);
    await router.dispatch("workspace.add", { path: workdir, name: "wait-repo" });

    // Case 1: wait resolves after active turn finishes
    const s1 = await router.sessions.createSession({
      cwd: workdir,
      model: { provider: "stub-wait", id: "stub-1" },
      leadGoverned: false,
    });
    const turn1 = router.sessions.prompt(s1.id, { text: "hello" });
    await vi.waitFor(() => expect(releaseTurn).toBeDefined());
    await router.sessions.abort(s1.id, { wait: true, waitTimeoutMs: 1_000 });
    expect(abortCalled).toBe(true);
    expect(router.sessions.getSession(s1.id)?.status).not.toBe("running");
    await turn1.catch(() => undefined);

    // Case 2: wait throws when active turn does not stop before timeout
    shouldHang = true;
    const s2 = await router.sessions.createSession({
      cwd: workdir,
      model: { provider: "stub-wait", id: "stub-1" },
      leadGoverned: false,
    });
    const firstRelease = releaseTurn;
    const turn2 = router.sessions.prompt(s2.id, { text: "hang" });
    await vi.waitFor(() => expect(releaseTurn).not.toBe(firstRelease));
    await expect(
      router.sessions.abort(s2.id, { wait: true, waitTimeoutMs: 60 }),
    ).rejects.toThrow(/did not stop within 60ms/);
    releaseTurn?.();
    await turn2.catch(() => undefined);

    router.appHost.disposeAll();
    await kernel.dispose();
  });
});
