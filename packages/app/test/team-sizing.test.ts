import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ISSUE_PROVIDER_POINT, type IssueProvider } from "@mira/issue-api";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  TurnContext,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import { AgentService } from "../src/agent-service.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import {
  BUILTIN_PROMPT_TEMPLATES,
  LayeredConfigService,
  PromptTemplateRegistry,
} from "../src/config/index.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { RoleRegistry } from "../src/role-registry.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import { SessionInboxService } from "../src/session-inbox.ts";
import { SessionService } from "../src/session-service.ts";
import { TeamModeService } from "../src/team-mode-service.ts";
import { computeTeamSizingSuggestion } from "../src/team-sizing.ts";
import { TeamWatchService } from "../src/team-watch-service.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Team Mode v2.1 Zero-LLM Sizing Suggestion & Dynamic Tail Injection", () => {
  it("classifies solo, solo+verify,slices, and uncertain fallback deterministically without LLM", () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sizing-repo-"));
    tempDirs.push(repoDir);
    fs.mkdirSync(path.join(repoDir, "server", "order"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "web", "checkout"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "node_modules", "ignored"), { recursive: true });

    // 1. Pure copy / config / single file -> `solo`
    const copyRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "docs: 修正 README.md 安装文案错别字",
      labels: ["documentation"],
    });
    expect(copyRes.recommendation).toBe("solo");
    expect(copyRes.signals.repoTopLevelDirs).toEqual(
      expect.arrayContaining(["server", "web", "docs"]),
    );
    expect(copyRes.signals.repoTopLevelDirs).not.toContain("node_modules");

    // 2. Single top-level directory (`server/**`), no migration, no FE+BE dual edit -> `solo+verify`
    const singleModuleRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "fix(order): 修复 server/order/refund.ts 与 server/order/discount.ts 金额精度计算",
      body: "需要同步补齐 server/order/refund.test.ts 单元测试。",
      labels: ["bug"],
    });
    expect(singleModuleRes.recommendation).toBe("solo+verify");
    expect(singleModuleRes.signals.topLevelDirs).toEqual(["server"]);
    expect(singleModuleRes.signals.hasMigration).toBe(false);
    expect(singleModuleRes.hintLine).not.toContain("\n");
    expect(singleModuleRes.hintLine).toContain("boost");

    // 3a. Small 2-file cross-layer change (no migration, no multi-module refactor) -> `solo+verify` (`boost`)
    const smallCrossDirRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "feat: 订单详情新增开票状态展示",
      body: "修改 `server/order/invoice.ts` 接口与 `web/checkout/InvoiceBadge.tsx` 组件。",
    });
    expect(smallCrossDirRes.recommendation).toBe("solo+verify");
    expect(smallCrossDirRes.shape).toBe("boost");
    expect(smallCrossDirRes.authors).toBe(1);
    expect(smallCrossDirRes.signals.topLevelDirs).toEqual(
      expect.arrayContaining(["server", "web"]),
    );

    // 3b. Text-only "前后端" small validation change without migration -> `solo+verify` (`boost`)
    const smallFeBeTextRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "#3674 客户自助修改订单收货地址时，前后端按订单国家校验邮编格式",
      body: "前后端各只加一处调用，复用已有校验器与文案，无新接口契约。",
    });
    expect(smallFeBeTextRes.recommendation).toBe("solo+verify");
    expect(smallFeBeTextRes.shape).toBe("boost");
    expect(smallFeBeTextRes.signals.hasFrontendBackendPair).toBe(true);

    // 3c. Frontend code + backend i18n/config only -> `solo+verify` (`boost`)
    const fePlusBackendConfigRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "chore: 商城付款页面与后端 i18n 文案补充",
      body: "修改 `web/checkout/Pay.tsx`、`web/checkout/Retry.tsx` 与 `server/i18n/messages.properties`。",
    });
    expect(fePlusBackendConfigRes.recommendation).toBe("solo+verify");
    expect(fePlusBackendConfigRes.shape).toBe("boost");

    // 3d. Substantial >= 2 non-overlapping top-level directories (directory-level scope or >= 4 code files) -> `slices` (`swarm`)
    const crossDirScopeRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "feat: 反馈列表多条件筛选改造",
      body: "同时改动 `server/order/` 接口与 `web/checkout/` 列表筛选组件。",
    });
    expect(crossDirScopeRes.recommendation).toBe("slices");
    expect(crossDirScopeRes.shape).toBe("swarm");
    expect(crossDirScopeRes.signals.topLevelDirs).toEqual(
      expect.arrayContaining(["server", "web"]),
    );

    const crossDirMultiFileRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "feat: 订单开票全流程改造",
      body: "修改 `server/order/invoice.ts`、`server/order/tax.ts` 与 `web/checkout/InvoiceBadge.tsx`、`web/checkout/InvoiceModal.tsx`。",
    });
    expect(crossDirMultiFileRes.recommendation).toBe("slices");
    expect(crossDirMultiFileRes.shape).toBe("swarm");

    // 4. Single directory WITH migration -> `slices`
    const migrationRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      title: "feat(order): 新增支付水单表结构迁移与 server/order/receipt.ts 落库",
      body: "包含 flyway SQL 脚本 `server/migrations/V42__add_receipt.sql`。",
    });
    expect(migrationRes.recommendation).toBe("slices");
    expect(migrationRes.signals.hasMigration).toBe(true);

    // 5. Uncertain / minimal signal -> defaults safely to `solo+verify`
    const uncertainRes = computeTeamSizingSuggestion({
      cwd: repoDir,
      prompt: "排查并修复优惠券偶尔无法核销的问题",
    });
    expect(uncertainRes.recommendation).toBe("solo+verify");
  });

  it("never suggests solo when team.rigor.strict matches, even for a single-file edit", () => {
    const repoTopLevelDirs = ["src", "docs"];
    const prompt = "src/auth/login.ts 登录按钮文案修改";

    const plain = computeTeamSizingSuggestion({ repoTopLevelDirs, prompt });
    expect(plain.recommendation).toBe("solo");
    expect(plain.signals.escalationReason).toBeUndefined();

    const escalated = computeTeamSizingSuggestion({
      repoTopLevelDirs,
      prompt,
      rigor: { strict: { paths: ["src/auth/**"] } },
    });
    expect(escalated.recommendation).toBe("solo+verify");
    expect(escalated.signals.escalationReason).toContain("src/auth/**");
    expect(escalated.reason).toContain("team.rigor.strict");
    expect(escalated.hintLine).toContain("rigor preview: strict");
    expect(escalated.hintLine).not.toContain("\n");

    const unrelated = computeTeamSizingSuggestion({
      repoTopLevelDirs,
      prompt,
      rigor: { strict: { paths: ["src/billing/**"] } },
    });
    expect(unrelated.recommendation).toBe("solo");

    const destructive = computeTeamSizingSuggestion({
      repoTopLevelDirs,
      title: "chore: 修改 config.yml 配置",
      body: "附带执行 ALTER TABLE users ADD COLUMN nickname",
      rigor: { strict: { migrations: true } },
    });
    expect(destructive.recommendation).not.toBe("solo");
    expect(destructive.signals.escalationReason).toBeDefined();
  });

  it("updates team.rules #1 to solo+verify, preserves team.subagent bytes, resolves --issue via github.show contribution, and injects one-line hint into turnContext dynamic tail without touching static systemPrompt", async () => {
    expect(BUILTIN_PROMPT_TEMPLATES["team.rules"].defaultContent).toContain("solo+verify");
    expect(BUILTIN_PROMPT_TEMPLATES["team.subagent"].defaultContent).not.toContain("solo+verify");

    const base = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sizing-int-"));
    tempDirs.push(base);
    const homeDir = path.join(base, "home");
    const repoDir = path.join(base, "repo");
    fs.mkdirSync(path.join(homeDir, ".mira"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "server"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "web"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    const configPath = path.join(homeDir, ".mira", "config.yml");
    fs.writeFileSync(configPath, "language: zh-CN\nruntime: pi\n", "utf8");

    const kernel = createKernel();
    const configStore = new MiraConfigStore(configPath);
    const configService = new LayeredConfigService({
      globalConfigPath: configPath,
      homeDir,
    });
    const prompts = new PromptTemplateRegistry({ miraHomeDir: homeDir });
    kernel.services.register("mira.config.store", configStore, "core");
    kernel.services.register("config.layered", configService, "core");
    kernel.services.register("prompts.registry", prompts, "core");

    const capturedSystemPrompts: Array<string | undefined> = [];
    const capturedTurnContexts: Array<TurnContext | undefined> = [];

    const runtime: AgentRuntime = {
      id: "pi",
      capabilities(): RuntimeCapabilities {
        return {
          subagents: false,
          sessionResume: true,
          thinkingStream: false,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          modelProviders: false,
          costTracking: false,
          rewind: "none",
          steer: false,
          listModels: true,
          modelSwitchInTurn: false,
          permissionModes: ["default", "turbo"],
          contextShake: false,
          inProcessTools: true,
          turnContext: true,
        };
      },
      async listModels() {
        return [{ id: "stub", name: "Stub", provider: "stub" }];
      },
      supportedApis() {
        return ["stub"];
      },
      async createSession(opts: SessionOptions): Promise<RuntimeSession> {
        capturedSystemPrompts.push(opts.systemPrompt);
        return {
          ref: { runtimeId: "pi", sessionId: "rt_lead_1" },
          async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
            capturedTurnContexts.push(input.turnContext);
            yield { type: "text.delta", text: "ok" };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession(): Promise<RuntimeSession> {
        throw new Error("not needed");
      },
    };
    kernel.services.register("runtime", runtime, "core");
    kernel.services.register(
      "capabilities",
      {
        resolveForSession: async () => ({
          mcpServers: [],
          skills: [],
          contextFiles: [],
          tools: [],
        }),
        buildSessionTools: async () => [],
      },
      "core",
    );

    // Register decoupled `issue.provider` contribution (no plugin import!)
    const fakeIssueProvider: IssueProvider = {
      id: "fake",
      label: "Fake Issues",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        claim: "none",
        delivery: "pr",
      },
      async detect() {
        return true;
      },
      async list() {
        return [];
      },
      async get(_scope, key) {
        const num = Number(key.replace(/^.*#/, ""));
        if (num === 2541) {
          return {
            id: `fake:${key}`,
            ref: { providerId: "fake", key },
            title: "[Feature] 跨前后端收款链接",
            body: "同时改动 `server/payment/link.ts` 与 `web/admin/PaymentLink.tsx` 并增加数据库迁移。",
            status: "ready",
            labels: ["enhancement", "migration"],
            blockedBy: [],
            updatedAt: "2026-01-01T00:00:00Z",
            comments: [],
          };
        }
        return {
          id: `fake:${key}`,
          ref: { providerId: "fake", key },
          title: "[Bug] 修复 server/auth/token.ts 刷新逻辑",
          body: "仅改动 `server/auth/token.ts`。",
          status: "ready",
          labels: ["bug"],
          blockedBy: [],
          updatedAt: "2026-01-01T00:00:00Z",
          comments: [],
        };
      },
    };
    kernel.contributions.add(ISSUE_PROVIDER_POINT, fakeIssueProvider, "fake-issues");

    const sessions = new SessionService(kernel);
    const inbox = new SessionInboxService(kernel, sessions);
    const roles = new RoleRegistry(kernel, { configStore, homeDir });
    const agents = new AgentService(kernel, sessions, roles, inbox, { configStore });
    const teamMode = new TeamModeService(kernel);
    const teamWatch = new TeamWatchService(kernel);
    if (!kernel.services.has("teamMode")) kernel.services.register("teamMode", teamMode, "core");
    if (!kernel.services.has("teamWatch")) kernel.services.register("teamWatch", teamWatch, "core");
    if (!kernel.services.has("agents")) kernel.services.register("agents", agents, "core");

    const commands = new CoreCommandRegistry(kernel);
    registerTeamRpcCommands({
      kernel,
      commands,
      sessions,
      agents,
      inbox,
      roles,
      teamMode,
      teamWatch,
      configService,
      getConfigStore: () => configStore,
    } as unknown as RpcContext);

    try {
      // RPC `team.sizing.suggest --issue 2541` -> `slices`
      const s2541 = (await commands.get("team.sizing.suggest")!.handler({
        issue: 2541,
        cwd: repoDir,
      })) as { recommendation: string; signals: { hasMigration: boolean } };
      expect(s2541.recommendation).toBe("slices");
      expect(s2541.signals.hasMigration).toBe(true);

      // RPC `team.sizing.suggest --issue 2740` -> `solo+verify`
      const s2740 = (await commands.get("team.sizing.suggest")!.handler({
        issue: 2740,
        cwd: repoDir,
      })) as { recommendation: string };
      expect(s2740.recommendation).toBe("solo+verify");

      // Opening turn in Team Mode injects one-line `team_sizing_hint` into `<turn_context>` (dynamic tail), NOT `systemPrompt`!
      const lead = await sessions.createSession({ cwd: repoDir });
      await sessions.prompt(
        lead.id,
        { text: "开团队模式推进：修复 server/order/tax.ts 税率舍入缺陷并补单测" },
      );

      expect(capturedSystemPrompts[0] ?? "").not.toContain("编制建议");
      expect(capturedSystemPrompts[0] ?? "").not.toContain("Sizing suggestion");
      const firstTurnCtx = capturedTurnContexts[0];
      expect(typeof firstTurnCtx?.team_sizing_hint).toBe("string");
      expect(String(firstTurnCtx?.team_sizing_hint)).toContain("boost");
      expect(String(firstTurnCtx?.team_sizing_hint)).not.toContain("\n");

      // Second turn keeps identical `team_sizing_hint` value so `<turn_context>` doesn't churn
      await sessions.prompt(lead.id, { text: "继续推进" });
      expect(capturedTurnContexts[1]?.team_sizing_hint).toBe(
        firstTurnCtx?.team_sizing_hint,
      );

      // `team.rigor.strict` feeds RPC sizing: a matching single-file copy edit is no longer `solo`.
      const copyPrompt = { prompt: "server/auth/token.ts 报错文案修改", cwd: repoDir };
      const beforeEscalate = (await commands.get("team.sizing.suggest")!.handler(copyPrompt)) as {
        recommendation: string;
      };
      expect(beforeEscalate.recommendation).toBe("solo");
      configService.set("team.rigor.strict", { paths: ["server/auth/**"] }, {
        scope: "project",
        cwd: repoDir,
      });
      const afterEscalate = (await commands.get("team.sizing.suggest")!.handler(copyPrompt)) as {
        recommendation: string;
        signals: { escalationReason?: string };
      };
      expect(afterEscalate.recommendation).toBe("solo+verify");
      expect(afterEscalate.signals.escalationReason).toContain("server/auth/**");
      // Background inbox turn with cross-directory report text must NOT overwrite locked sizing hint
      await sessions.prompt(
        lead.id,
        {
          text: "子代理汇报：涉及 server/order/a.ts 与 web/checkout/b.tsx 以及 flyway SQL migration",
        },
        { source: "inbox", programmatic: true },
      );
      expect(capturedTurnContexts[2]?.team_sizing_hint).toBe(
        firstTurnCtx?.team_sizing_hint,
      );

      const legacyIssueSession = await sessions.createSession({
        cwd: repoDir,
        metadata: {
          issueNumbers: [42],
          source: {
            pluginId: "github-issues",
            pageId: "github.issues",
            itemId: "42",
            kind: "github-issue",
            label: "#42",
            repo: "acme/demo",
            number: 42,
          },
        },
      });
      const legacyContext = await teamMode.ensureSessionLeadContext(
        legacyIssueSession.id,
      );
      expect(legacyContext.teamState).toContain("boundIssues=[#42]");

      const unifiedIssueSession = await sessions.createSession({
        cwd: repoDir,
        metadata: {
          issueId: "github:acme/demo#77",
          issueProviderId: "github",
          issueKey: "acme/demo#77",
          issueTitle: "Unified issue",
          source: {
            pluginId: "issue-board",
            pageId: "issue.board",
            itemId: "github:acme/demo#77",
            kind: "issue",
            label: "#acme/demo#77",
          },
        },
      });
      const unifiedContext = await teamMode.ensureSessionLeadContext(
        unifiedIssueSession.id,
      );
      expect(unifiedContext.teamState).toContain("boundIssues=[#77]");
    } finally {
      teamWatch.dispose();
      inbox.dispose();
      agents.dispose();
    }
  });
  it("filters non-repo slash tokens (model IDs, metric ratios) from topLevelDirs and preserves locked hint on empty-prompt ensure", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sizing-noise-"));
    tempDirs.push(repoDir);
    fs.mkdirSync(path.join(repoDir, "packages", "app"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });

    const resWithRepo = computeTeamSizingSuggestion({
      cwd: repoDir,
      prompt:
        "分析 magpie/group/team-ops、Gemini/DS、in/cr、kept-calls/claude 指标，仅修改 packages/app/src/model-service.ts",
    });
    expect(resWithRepo.signals.topLevelDirs).toEqual(["packages"]);
    expect(resWithRepo.recommendation).toBe("solo+verify");

    // Offline mode (no repoTopLevelDirs): still ignores unknown slash noise like Gemini/DS or in/cr
    const resOffline = computeTeamSizingSuggestion({
      prompt: "排查 Gemini/DS 与 in/cr 差异，修复 packages/app/src/a.ts",
    });
    expect(resOffline.signals.topLevelDirs).toEqual(["packages"]);
  });

  it("backfills static metadata.promptCwd for subagent sessions while keeping isolated worktree cwd", async () => {
    const capturedCreateOpts: SessionOptions[] = [];
    const kernel = createKernel();
    const runtime: AgentRuntime = {
      id: "pi",
      capabilities(): RuntimeCapabilities {
        return {
          subagents: false,
          sessionResume: true,
          thinkingStream: false,
          approvalCallback: false,
          mcp: false,
          modelSwitching: true,
          modelProviders: false,
          costTracking: false,
          rewind: "none",
          steer: false,
          listModels: true,
          modelSwitchInTurn: false,
          permissionModes: ["default", "turbo"],
          contextShake: false,
          inProcessTools: true,
          turnContext: true,
        };
      },
      async listModels() {
        return [{ id: "stub", name: "Stub", provider: "stub" }];
      },
      supportedApis() {
        return ["stub"];
      },
      async createSession(opts: SessionOptions): Promise<RuntimeSession> {
        capturedCreateOpts.push(opts);
        return {
          ref: { runtimeId: "pi", sessionId: `rt_${capturedCreateOpts.length}` },
          async *prompt(): AsyncIterable<RuntimeEvent> {
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession(): Promise<RuntimeSession> {
        throw new Error("not needed");
      },
    };
    kernel.services.register("runtime", runtime, "core");
    const sessions = new SessionService(kernel);

    const subWithExplicit = await sessions.createSession({
      cwd: "/tmp/worktree-a",
      metadata: {
        parentSessionId: "parent_1",
        isSubagent: true,
        promptCwd: "/tmp/repo-root",
      },
    });
    expect(subWithExplicit.cwd).toBe("/tmp/worktree-a");
    expect(capturedCreateOpts[0]?.cwd).toBe("/tmp/worktree-a");
    expect(capturedCreateOpts[0]?.metadata?.promptCwd).toBe("/tmp/repo-root");

    const subWithoutExplicit = await sessions.createSession({
      cwd: "/tmp/worktree-b",
      metadata: {
        parentSessionId: "parent_1",
        isSubagent: true,
      },
    });
    expect(subWithoutExplicit.cwd).toBe("/tmp/worktree-b");
    expect(capturedCreateOpts[1]?.cwd).toBe("/tmp/worktree-b");
    expect(capturedCreateOpts[1]?.metadata?.promptCwd).toBe("/tmp/worktree-b");
  });
});
