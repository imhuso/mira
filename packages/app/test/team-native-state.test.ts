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
import type {
  AgentQuery,
  AgentRecord,
  EventAppendInput,
  EventQuery,
  InboxInsertInput,
  InboxRecord,
  Store,
  StoredEvent,
} from "@mira/store-api";
import type { ToolResult } from "@mira/tool-api";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { AgentService } from "../src/agent-service.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import {
  BUILTIN_PROMPT_TEMPLATES,
  LayeredConfigService,
  PromptTemplateRegistry,
} from "../src/config/index.ts";
import { HookService } from "../src/hook-service.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { RoleRegistry } from "../src/role-registry.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import { SessionInboxService } from "../src/session-inbox.ts";
import { SessionService } from "../src/session-service.ts";
import { TeamModeService } from "../src/team-mode-service.ts";
import { TeamWatchService } from "../src/team-watch-service.ts";
import { readInternalUrl, writeInternalUrl } from "../src/tools/internal-url.ts";
import { createCoreTeamModeToolProvider } from "../src/tools/team-mode-tool.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

function createSharedTestStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const inboxRows: InboxRecord[] = [];
  const agentsMap = new Map<string, AgentRecord>();
  let seq = 0;
  let inboxSeq = 0;

  return {
    kv: {
      async get<T>(k: string) {
        return kvMap.get(k) as T | undefined;
      },
      async set<T>(k: string, v: T) {
        kvMap.set(k, v);
      },
      async delete(k: string) {
        return kvMap.delete(k);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      },
    },
    events: {
      async append<T>(input: EventAppendInput<T>): Promise<StoredEvent<T>> {
        const rec: StoredEvent<T> = {
          seq: ++seq,
          id: input.id ?? `ev_${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(rec);
        return rec;
      },
      async read<T>(query?: EventQuery): Promise<readonly StoredEvent<T>[]> {
        return events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as StoredEvent<T>[];
      },
      async deleteFromSeq() {
        return 0;
      },
    },
    inbox: {
      async insert(item: InboxInsertInput): Promise<InboxRecord> {
        const rec: InboxRecord = {
          id: item.id ?? `inb_${++inboxSeq}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: item.payload,
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxRows.push(rec);
        return rec;
      },
      async list(sessionId: string, options?: { readonly includeDelivered?: boolean }) {
        return inboxRows.filter(
          (r) =>
            r.sessionId === sessionId &&
            (options?.includeDelivered || r.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return inboxRows.filter((r) => r.deliveredAt === undefined);
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        const set = new Set(ids);
        let n = 0;
        for (let i = 0; i < inboxRows.length; i++) {
          if (set.has(inboxRows[i]!.id) && inboxRows[i]!.deliveredAt === undefined) {
            inboxRows[i] = { ...inboxRows[i]!, deliveredAt };
            n++;
          }
        }
        return n;
      },
      async incrementAttempt() {},
      async clear() {
        return 0;
      },
    },
    agents: {
      async upsert(r: AgentRecord) {
        agentsMap.set(r.id, { ...r });
      },
      async get(id: string) {
        return agentsMap.get(id);
      },
      async getByChildSessionId(cid: string) {
        for (const r of agentsMap.values()) {
          if (r.childSessionId === cid) return r;
        }
        return undefined;
      },
      async list(query?: AgentQuery) {
        return [...agentsMap.values()].filter((r) => {
          if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
            return false;
          }
          return true;
        });
      },
      async delete(id: string) {
        return agentsMap.delete(id);
      },
    },
    async close() {},
  };
}

function firstText(res: ToolResult | null | undefined): string {
  const block = res?.content?.[0];
  return block && block.type === "text" ? block.text : "";
}

describe("Native Core Team State Injection & Read-Only team:// Endpoints", () => {
  it("injects deterministic sizing (with bound Issue #), role->provider/model mappings, guard, directFix, and delivery/merge-gate policy in both fresh and resumed sessions, and serves read-only team://{roles,sizing,guard}", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "mira-native-"));
    tempDirs.push(base);
    const homeDir = path.join(base, "home");
    const repoDir = path.join(base, "repo");
    fs.mkdirSync(path.join(homeDir, ".mira"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "packages", "app"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "apps", "desktop"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".mira", "agents"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });

    // Custom project roles with explicit provider/model mappings
    fs.writeFileSync(
      path.join(repoDir, ".mira", "agents", "coder.md"),
      [
        "---",
        "description: 编码实现队员",
        "model: anthropic/claude-sonnet-4-6:high",
        "---",
        "你是项目编码队员，专注后端与单测实现。",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".mira", "agents", "reviewer.md"),
      [
        "---",
        "description: 独立代码评审队员",
        "model: openai/gpt-5.4:medium",
        "readOnly: true",
        "reviewsPeers: true",
        "---",
        "你是只读代码评审队员。",
      ].join("\n"),
      "utf8",
    );

    const configPath = path.join(homeDir, ".mira", "config.yml");
    fs.writeFileSync(
      configPath,
      [
        "language: zh-CN",
        "runtime: pi",
        "team:",
        "  directFix:",
        "    enabled: true",
        "  guard:",
        "    forbidRoles:",
        "      - explorer",
        "changeGate:",
        "  sqlScan: true",
        "  blockedLabels:",
        "    - do-not-merge",
        "    - high-risk",
        "  blockedPaths:",
        "    - migrations/**",
        "    - deploy/**",
      ].join("\n"),
      "utf8",
    );

    const sharedStore = createSharedTestStore();

    const buildHarness = async (store: Store) => {
      const kernel = createKernel();
      const configStore = new MiraConfigStore(configPath);
      const configService = new LayeredConfigService({
        globalConfigPath: configPath,
        homeDir,
      });
      const prompts = new PromptTemplateRegistry({ miraHomeDir: homeDir });
      kernel.services.register("store", store, "core");
      kernel.services.register("mira.config.store", configStore, "core");
      kernel.services.register("config.layered", configService, "core");
      kernel.services.register("prompts.registry", prompts, "core");

      const capturedTurnContexts: Array<TurnContext | undefined> = [];
      let rtSeq = 0;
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
          return [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
            { id: "gpt-5.4", name: "GPT-5.4", provider: "openai" },
          ];
        },
        supportedApis() {
          return ["anthropic-messages", "openai-responses"];
        },
        async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
          return {
            ref: { runtimeId: "pi", sessionId: `rt_${++rtSeq}` },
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
          return {
            ref: { runtimeId: "pi", sessionId: "rt_resumed" },
            async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
              capturedTurnContexts.push(input.turnContext);
              yield { type: "text.delta", text: "resumed-ok" };
              yield { type: "turn.end", reason: "done" };
            },
            async abort() {},
            async setModel() {},
            async respond() {},
            async dispose() {},
          };
        },
      };
      kernel.services.register("runtime", runtime, "core");
      kernel.services.register(
        "models",
        {
          resolveModelSpec: async (spec: string | readonly string[]) => {
            const first = Array.isArray(spec) ? spec[0] : spec;
            if (typeof first !== "string") return undefined;
            const [refPart, thinkingPart] = first.split(":");
            const slash = refPart!.indexOf("/");
            if (slash <= 0) return undefined;
            const provider = refPart!.slice(0, slash);
            const id = refPart!.slice(slash + 1);
            return {
              model: { provider, id },
              label: `${provider}/${id}`,
              ...(thinkingPart ? { thinkingLevel: thinkingPart } : {}),
            };
          },
        },
        "core",
      );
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

      // Decoupled issue.provider & github.policy.get contributions (zero plugin imports)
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
          return {
            id: `fake:${key}`,
            ref: { providerId: "fake", key },
            title: "[Issue 571] 代理原生状态入口与命令卡片可读化",
            body: "分别改动 `packages/app/src/` 状态入口与 `apps/desktop/src/components/` 命令卡片组件。",
            status: "ready",
            labels: ["enhancement"],
            blockedBy: [],
            updatedAt: "2026-01-01T00:00:00Z",
            comments: [],
          };
        },
      };
      const fakeGithubPolicyGet: CommandDefinition = {
        id: "github.policy.get",
        domain: "github",
        action: "policy.get",
        kind: "query",
        description: "Fake github.policy.get",
        inputSchema: { type: "object" },
        handler: async () => ({
          repo: "acme/demo",
          policy: {
            deliveryTarget: "auto",
            claimMode: "local+label",
            requireClaimBeforeWork: true,
          },
        }),
      };
      kernel.contributions.add(ISSUE_PROVIDER_POINT, fakeIssueProvider, "fake-issues");
      kernel.contributions.add(COMMAND_CONTRIBUTION_POINT, fakeGithubPolicyGet, "github-issues");

      const hooks = new HookService(kernel);
      const sessions = new SessionService(kernel);
      await sessions.hydrateFromStore();
      const inbox = new SessionInboxService(kernel, sessions);
      const roles = new RoleRegistry(kernel, { configStore, homeDir });
      kernel.services.register("roles", roles, "core");
      const agents = new AgentService(kernel, sessions, roles, inbox, { configStore });
      const teamMode = new TeamModeService(kernel);
      await teamMode.hydrateFromStore();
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

      return {
        kernel,
        hooks,
        sessions,
        teamMode,
        teamWatch,
        inbox,
        agents,
        capturedTurnContexts,
      };
    };

    const h1 = await buildHarness(sharedStore);
    let persistedSessionId = "";

    try {
      // Prompt templates prohibit spawning mira CLI for team/policy state
      expect(BUILTIN_PROMPT_TEMPLATES["team.rules"].defaultContent).toContain('read("team://roles")');
      expect(BUILTIN_PROMPT_TEMPLATES["team.rules"].defaultContent).toContain('read("team://guard")');

      // 1. Fresh session bound to Issue #571 (via `metadata.issueNumber`) with user-locked team mode
      const lead = await h1.sessions.createSession({
        cwd: repoDir,
        model: { provider: "anthropic", id: "claude-sonnet-4-6" },
        metadata: { issueNumber: 571 },
      });
      persistedSessionId = lead.id;
      await h1.teamMode.setMode({
        sessionId: lead.id,
        mode: "on",
        tier: "full",
        cwd: repoDir,
        actor: "user",
        source: "user",
      });

      await h1.sessions.prompt(lead.id, { text: "按 Issue #571 推进实现" });
      expect(h1.capturedTurnContexts.length).toBe(1);
      const turn1 = h1.capturedTurnContexts[0]!;
      expect(String(turn1.team_sizing_hint)).toContain("swarm");
      expect(String(turn1.team_sizing_hint)).not.toContain("\n");

      const state1 = String(turn1.team_state ?? "");
      expect(state1).toContain("coder=anthropic/claude-sonnet-4-6");
      expect(state1).toContain("reviewer=openai/gpt-5.4[ro,fix]");
      expect(state1).toContain("guard=on");
      expect(state1).toContain("userLocked=yes");
      expect(state1).toContain("directFix=on");
      expect(state1).toContain("boundIssues=[#571]");
      expect(state1).toContain("repo=acme/demo");
      expect(state1).toContain("deliveryTarget=auto");
      expect(state1).toContain("claimMode=local+label");
      expect(state1).toContain("blockedLabels:[do-not-merge,high-risk]");
      expect(state1).toContain("migrations/**");
      expect(state1).toContain('read("team://roles")');
      expect(state1).toContain('read("team://guard")');

      // Consecutive turn with unchanged config keeps `team_state` byte-identical (0 extra cache churn)
      await h1.sessions.prompt(lead.id, { text: "继续下一步" });
      expect(h1.capturedTurnContexts[1]?.team_state).toBe(state1);

      // Flipping guard updates `team_state` deterministically on next turn
      await h1.teamMode.setGuard({ sessionId: lead.id, enabled: false, cwd: repoDir });
      await h1.sessions.prompt(lead.id, { text: "护栏已由用户调整后继续" });
      expect(String(h1.capturedTurnContexts[2]?.team_state)).toContain("guard=off");
      await h1.teamMode.setGuard({ sessionId: lead.id, enabled: true, cwd: repoDir });

      // 2. Read-only virtual URLs: `team://roles`, `team://roles/coder`, `team://sizing`, `team://guard` + line ranges
      const toolCtx = { cwd: repoDir, metadata: { sessionId: lead.id } };

      const rolesListRes = await readInternalUrl("team://roles", toolCtx, h1.kernel);
      expect(rolesListRes?.isError).toBeUndefined();
      const rolesListJson = JSON.parse(firstText(rolesListRes));
      expect(rolesListJson.kind).toBe("list");
      const coderItem = rolesListJson.roles.find((r: { name: string }) => r.name === "coder");
      expect(coderItem?.resolvedModelRef).toBe("anthropic/claude-sonnet-4-6");
      const explorerItem = rolesListJson.roles.find((r: { name: string }) => r.name === "explorer");
      if (explorerItem) {
        expect(explorerItem.forbiddenByGuard).toBe(true);
      }

      const roleDetailRes = await readInternalUrl("team://roles/coder", toolCtx, h1.kernel);
      expect(roleDetailRes?.isError).toBeUndefined();
      const roleDetailJson = JSON.parse(firstText(roleDetailRes));
      expect(roleDetailJson.kind).toBe("detail");
      expect(roleDetailJson.role.name).toBe("coder");
      expect(roleDetailJson.role.resolvedModelRef).toBe("anthropic/claude-sonnet-4-6");
      expect(roleDetailJson.role.body).toContain("你是项目编码队员");

      const missingRoleRes = await readInternalUrl("team://roles/no-such-role", toolCtx, h1.kernel);
      expect(missingRoleRes?.isError).toBe(true);
      expect(firstText(missingRoleRes)).toContain("no-such-role");

      const sizingRes = await readInternalUrl("team://sizing?issue=571", toolCtx, h1.kernel);
      expect(sizingRes?.isError).toBeUndefined();
      const sizingJson = JSON.parse(firstText(sizingRes));
      expect(sizingJson.recommendation).toBe("slices");

      const slashSizingRes = await readInternalUrl("team://sizing/571", toolCtx, h1.kernel);
      expect(slashSizingRes?.isError).toBeUndefined();
      expect(JSON.parse(firstText(slashSizingRes)).recommendation).toBe("slices");

      const badSizingRes = await readInternalUrl("team://sizing?issue=abc", toolCtx, h1.kernel);
      expect(badSizingRes?.isError).toBe(true);

      const guardRes = await readInternalUrl("team://guard", toolCtx, h1.kernel);
      expect(guardRes?.isError).toBeUndefined();
      const guardJson = JSON.parse(firstText(guardRes));
      expect(guardJson.guardEnabled).toBe(true);
      expect(guardJson.directFixEnabled).toBe(true);
      expect(guardJson.deliveryPolicy.deliveryTarget).toBe("auto");
      expect(guardJson.deliveryPolicy.changeGate.blockedLabels).toEqual([
        "do-not-merge",
        "high-risk",
      ]);
      expect(guardJson.userOnlyControls.note).toContain("must NOT execute them via bash");

      const slicedGuardRes = await readInternalUrl("team://guard:1-6", toolCtx, h1.kernel);
      expect(slicedGuardRes?.isError).toBeUndefined();
      expect(firstText(slicedGuardRes)).toContain("[team://guard#");
      expect(firstText(slicedGuardRes)).toContain('"guardEnabled": true');

      // 3. `write` to read-only `team://` endpoints returns explicit read-only errors, while `team://plan` stays writable
      for (const roUri of [
        "team://roles",
        "team://roles/coder",
        "team://sizing",
        "team://guard",
        "team://timeline",
      ]) {
        const writeRo = await writeInternalUrl(roUri, "{}", toolCtx, h1.kernel);
        expect(writeRo?.isError).toBe(true);
        expect(firstText(writeRo)).toContain("read-only");
      }

      const writePlan = await writeInternalUrl(
        "team://plan",
        JSON.stringify({
          shape: "boost",
          deviationReason: "单切片",
          goal: { title: "完成 #571" },
          threads: [],
        }),
        toolCtx,
        h1.kernel,
      );
      expect(writePlan?.isError).toBeUndefined();

      // 4. `team_mode` tool (`status`) returns snapshot + user-only switch warning
      const teamModeProvider = createCoreTeamModeToolProvider(h1.kernel);
      const statusToolRes = await teamModeProvider.callTool(
        { id: "call_status", name: "team_mode", arguments: { action: "status" } },
        toolCtx,
      );
      const statusToolText = firstText(statusToolRes);
      expect(statusToolText).toContain("coder=anthropic/claude-sonnet-4-6");
      expect(statusToolText).toContain("do NOT execute via bash yourself");

      // Lead attempting to turn locked team mode off gets explicit user-only warning (not telling lead to run bash)
      await expect(
        h1.teamMode.setMode({
          sessionId: lead.id,
          mode: "off",
          cwd: repoDir,
          actor: "lead",
          source: "lead",
        }),
      ).rejects.toThrow(/User-only switch \(do NOT execute via bash yourself\)/);

      // Lead bash guard block reason also labels `guard off` / `team off` as user-only controls
      const bashBlock = await h1.hooks.evaluate({
        phase: "tool.before",
        sessionId: lead.id,
        cwd: repoDir,
        toolName: "bash",
        args: { command: "rm -rf build/output" },
      });
      expect(bashBlock.allow).toBe(false);
      expect(bashBlock.reason).toContain("do NOT execute via bash yourself");
      expect(bashBlock.reason).toContain(`mira team guard off --session ${lead.id}`);
    } finally {
      h1.teamWatch.dispose();
      h1.inbox.dispose();
      h1.agents.dispose();
    }

    // 5. Resumed session (`hydrateFromStore` on restart) with team mode already enabled still gets full native `team_state` + bound Issue #571
    const h2 = await buildHarness(sharedStore);
    try {
      await h2.sessions.prompt(persistedSessionId, { text: "重启恢复后继续推进" });
      expect(h2.capturedTurnContexts.length).toBe(1);
      const resumedCtx = h2.capturedTurnContexts[0]!;
      expect(String(resumedCtx.team_sizing_hint)).toContain("swarm");
      expect(String(resumedCtx.team_state)).toContain("coder=anthropic/claude-sonnet-4-6");
      expect(String(resumedCtx.team_state)).toContain("boundIssues=[#571]");
      expect(String(resumedCtx.team_state)).toContain("deliveryTarget=auto");

      // Mid-turn `team_mode` activation on a brand-new session immediately returns sizing + `team_state`
      const freshSession = await h2.sessions.createSession({
        cwd: repoDir,
        model: { provider: "anthropic", id: "claude-sonnet-4-6" },
      });
      const teamModeProvider2 = createCoreTeamModeToolProvider(h2.kernel);
      const onRes = await teamModeProvider2.callTool(
        { id: "call_on", name: "team_mode", arguments: { action: "on" } },
        { cwd: repoDir, metadata: { sessionId: freshSession.id } },
      );
      const onText = firstText(onRes);
      expect(onText).toContain("Team runtime snapshot (in-process Core):");
      expect(onText).toContain("coder=anthropic/claude-sonnet-4-6");
      expect(onText).toContain("deliveryTarget=auto");
    } finally {
      h2.teamWatch.dispose();
      h2.inbox.dispose();
      h2.agents.dispose();
    }
  });
});
