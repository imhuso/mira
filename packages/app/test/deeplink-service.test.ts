import { createKernel, definePlugin } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import {
  CHANNEL_CONTRIBUTION_POINT,
  DEEPLINK_HANDLER_CONTRIBUTION_POINT,
  UI_NAVIGATE_TOPIC,
  UI_PAGE_CONTRIBUTION_POINT,
  type ChannelProvider,
  type DeepLinkHandlerContribution,
  type PluginPageContribution,
  type UiNavigatePayload,
} from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  buildDeepLinkUri,
  ChannelService,
  CoreRpcRouter,
  DeepLinkService,
  extractCanonicalOpenDoneRoute,
  extractCanonicalOpenRoute,
  NotificationService,
  SessionService,
  verifyDeepLinkRouteSignature,
} from "../src/index.ts";

function makeStubRuntime(): AgentRuntime {
  let seq = 0;
  return {
    id: "stub",
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: false,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
      inProcessTools: true,
      builtinToolsOverridable: true,
    }),
    supportedApis: () => ["openai-completions"],
    async listModels() {
      return [{ id: "stub-model", name: "Stub Model", provider: "stub" }];
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async createSession(opts) {
      const id = `rt-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: id, cwd: opts.cwd },
        async *prompt() {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async dispose() {},
  };
}

describe("DeepLinkService & deeplink RPC", () => {
  it("builds, resolves, signs, and emits ui.navigate across core and plugin targets", async () => {
    const kernel = createKernel();
    kernel.services.register("runtime", makeStubRuntime(), "test");
    const issuesPlugin = definePlugin({
      id: "github-issues",
      builtin: true,
      api: "^1",
      apply(ctx) {
        const page: PluginPageContribution = {
          id: "github.issues",
          pluginId: "github-issues",
          slot: "ui.page",
          scope: "project",
          title: "GitHub Issues",
          render: () => ({ title: "Issues", blocks: [] }),
        };
        ctx.contribute(UI_PAGE_CONTRIBUTION_POINT, page);

        const customHandler: DeepLinkHandlerContribution = {
          pluginId: "github-issues",
          resolve({ subpath }) {
            if (subpath[0] === "pr" && subpath[1]) {
              return {
                kind: "page",
                pageId: "github.issues",
                itemId: `pr-${subpath[1]}`,
              };
            }
            return null;
          },
        };
        ctx.contribute(DEEPLINK_HANDLER_CONTRIBUTION_POINT, customHandler);
      },
    });

    kernel.register(issuesPlugin);
    await kernel.reconcile();

    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions);
    router.deeplinks.setHttpBridge({
      baseUrl: "http://127.0.0.1:43199",
      secret: "unit-test-jump-secret",
    });

    const navEvents: UiNavigatePayload[] = [];
    kernel.events.on<UiNavigatePayload>(UI_NAVIGATE_TOPIC, (ev) => {
      navEvents.push(ev);
    });

    // 1. session.create enriches summary with deepLink + signed openUrl
    const created = (await router.dispatch("session.create", {
      cwd: "/tmp/demo-proj",
      model: { provider: "stub", id: "stub-model" },
    })) as { id: string; deepLink: string; openUrl?: string };
    await sessions.updateSession(created.id, { title: "[测试] 深链直达" });

    expect(created.deepLink).toContain(`mira://session/${created.id}`);
    expect(created.openUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:43199\/open\/session\//,
    );

    const extracted = extractCanonicalOpenRoute(
      new URL(created.openUrl!).pathname + new URL(created.openUrl!).search,
    );
    expect(extracted).not.toBeNull();
    expect(
      verifyDeepLinkRouteSignature(
        extracted!.routeAndQuery,
        extracted!.sig,
        "unit-test-jump-secret",
      ),
    ).toBe(true);
    expect(
      verifyDeepLinkRouteSignature(
        extracted!.routeAndQuery,
        "000000000000000000000000",
        "unit-test-jump-secret",
      ),
    ).toBe(false);

    // 2. deeplink.build with turn + file + line
    const built = (await router.dispatch("deeplink.build", {
      kind: "session",
      sessionId: created.id,
      turn: 2,
      file: "src/index.ts",
      line: 42,
      endLine: 50,
    })) as { uri: string; openUrl: string };
    expect(built.uri).toBe(
      `mira://session/${created.id}?turn=2&file=src%2Findex.ts&line=42&endLine=50`,
    );

    // 3. deeplink.open emits ui.navigate with resolved label and parameters
    const opened = (await router.dispatch("deeplink.open", {
      uri: built.uri,
      source: "cli",
    })) as { ok: boolean; label?: string; target: { kind: string; turn?: number } };
    expect(opened.ok).toBe(true);
    expect(opened.label).toBe("[测试] 深链直达");
    expect(navEvents).toHaveLength(1);
    expect(navEvents[0]?.target).toMatchObject({
      kind: "session",
      sessionId: created.id,
      turn: 2,
      file: "src/index.ts",
      line: 42,
      endLine: 50,
    });

    // 4. Shorthand session ID open (`#<sessionId>`)
    await router.dispatch("deeplink.open", {
      uri: `#${created.id}`,
      source: "cli",
    });
    expect(navEvents).toHaveLength(2);
    expect(navEvents[1]?.target).toMatchObject({
      kind: "session",
      sessionId: created.id,
    });

    // 5. Plugin declarative page auto-resolution + custom deeplink.handler + settings shortcut
    const parsedPage = (await router.dispatch("deeplink.parse", {
      uri: "mira://plugin/github-issues?item=108&filter=open",
    })) as { target: unknown };
    expect(parsedPage.target).toEqual({
      kind: "page",
      pageId: "github.issues",
      itemId: "108",
      filter: "open",
    });

    const parsedCustom = (await router.dispatch("deeplink.parse", {
      uri: "mira://plugin/github-issues/pr/77",
    })) as { target: unknown };
    expect(parsedCustom.target).toEqual({
      kind: "page",
      pageId: "github.issues",
      itemId: "pr-77",
    });

    const parsedPluginSettings = (await router.dispatch("deeplink.parse", {
      uri: "mira://plugin/github-issues/settings",
    })) as { target: unknown };
    expect(parsedPluginSettings.target).toEqual({
      kind: "plugin-settings",
      pluginId: "github-issues",
    });

    // 6. `/open-done/...` landing route + `mira-dev://` scheme parse cleanly
    const donePath = `${new URL(created.openUrl!).pathname.replace(/^\/open\//, "/open-done/")}${new URL(created.openUrl!).search}&_=1765001234567`;
    const extractedDone = extractCanonicalOpenDoneRoute(donePath);
    expect(extractedDone).not.toBeNull();
    expect(extractedDone!.routeAndQuery).toBe(extracted!.routeAndQuery);
    expect(extractedDone!.reopenPath).toBe(
      `${new URL(created.openUrl!).pathname}${new URL(created.openUrl!).search}`,
    );
    expect(
      verifyDeepLinkRouteSignature(
        extractedDone!.routeAndQuery,
        extractedDone!.sig,
        "unit-test-jump-secret",
      ),
    ).toBe(true);

    const parsedDoneUrl = (await router.dispatch("deeplink.parse", {
      uri: `http://127.0.0.1:43199${donePath}`,
    })) as { target: { kind: string; sessionId: string } };
    expect(parsedDoneUrl.target).toMatchObject({
      kind: "session",
      sessionId: created.id,
    });

    const parsedMiraDev = (await router.dispatch("deeplink.parse", {
      uri: `mira-dev://session/${created.id}?turn=1`,
    })) as { target: { kind: string; sessionId: string; turn?: number } };
    expect(parsedMiraDev.target).toMatchObject({
      kind: "session",
      sessionId: created.id,
      turn: 1,
    });

    // 7. Unsafe external schemes (e.g. javascript:) are strictly rejected
    await expect(
      router.dispatch("deeplink.parse", {
        uri: "mira://external?url=javascript%3Aalert(1)",
      }),
    ).rejects.toThrow(/http:\/\/, https:\/\/, or mailto:/);

    await router.dispose();
    await sessions.disposeAll();
    await kernel.dispose();
  });

  it("appends canonical mira:// link to external channel notifications when navigate is set", async () => {
    const kernel = createKernel();
    const channels = new ChannelService(kernel);
    const sentTexts: string[] = [];

    const chPlugin = definePlugin({
      id: "mock-tg",
      builtin: true,
      api: "^1",
      apply(ctx) {
        ctx.contribute(CHANNEL_CONTRIBUTION_POINT, {
          id: "mock-tg",
          name: "Mock Telegram",
          status: () => ({ state: "connected" }),
          async send(msg) {
            sentTexts.push(msg.text);
            return { ok: true };
          },
        } satisfies ChannelProvider);
      },
    });
    kernel.register(chPlugin);
    await kernel.reconcile();

    const notifications = new NotificationService({
      kernel,
      channels,
      getNotificationsConfig: () => ({
        enabled: true,
        events: {
          needsInput: true,
          done: true,
          error: true,
          stalled: true,
          teamAlert: true,
        },
        suppressWhenFocused: true,
        mergeWindowSec: 30,
        sound: false,
        channels: ["mock-tg"],
      }),
    });

    const navTarget = {
      kind: "session" as const,
      sessionId: "ses-notify-1",
    };
    await notifications.notify({
      source: "core",
      title: "任务完成",
      message: "测试已通过",
      navigate: navTarget,
      level: "needs-user",
    });

    expect(sentTexts).toEqual([
      `**任务完成**\n测试已通过\n[Open in Mira](${buildDeepLinkUri(navTarget)})`,
    ]);

    const directSvc = new DeepLinkService({
      kernel,
      sessions: new SessionService(kernel),
    });
    expect(directSvc.build({ kind: "settings", section: "models" }).uri).toBe(
      "mira://settings/models",
    );

    const prevMiraHome = process.env.MIRA_HOME;
    try {
      process.env.MIRA_HOME = "/tmp/.mira-dev";
      expect(directSvc.build({ kind: "settings", section: "models" }).uri).toBe(
        "mira-dev://settings/models",
      );
    } finally {
      if (prevMiraHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevMiraHome;
      }
    }

    await kernel.dispose();
  });
});
