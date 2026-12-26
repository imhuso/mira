import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernel, type Kernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type { AgentRecord, AgentStore, Store } from "@mira/store-api";
import { AgentService } from "../src/agent-service.ts";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { LayeredConfigService } from "../src/config/index.ts";
import { MiraConfigStore } from "../src/mira-config.ts";
import { DEFAULT_TEAM_PARITY_CONFIG } from "../src/parity-config.ts";
import { RoleRegistry } from "../src/role-registry.ts";
import { registerAgentsRpcCommands } from "../src/rpc/agents-rpc.ts";
import { registerTeamRpcCommands } from "../src/rpc/team-rpc.ts";
import type { RpcContext } from "../src/rpc/types.ts";
import { SessionInboxService } from "../src/session-inbox.ts";
import { SessionService } from "../src/session-service.ts";
import { TeamModeService } from "../src/team-mode-service.ts";
import { TeamService } from "../src/team-service.ts";
import { TeamWatchService } from "../src/team-watch-service.ts";

function makeInMemoryAgentStore(): {
  readonly store: Partial<Store> & { readonly agents: AgentStore };
  readonly map: Map<string, AgentRecord>;
} {
  const map = new Map<string, AgentRecord>();
  const agents: AgentStore = {
    async upsert(record) {
      map.set(record.id, record);
    },
    async get(id) {
      return map.get(id);
    },
    async getByChildSessionId(childSessionId) {
      for (const rec of map.values()) {
        if (rec.childSessionId === childSessionId) return rec;
      }
      return undefined;
    },
    async list(query) {
      const statuses = query?.status
        ? Array.isArray(query.status)
          ? new Set(query.status)
          : new Set([query.status])
        : undefined;
      return [...map.values()]
        .filter((r) => {
          if (query?.parentSessionId && r.parentSessionId !== query.parentSessionId) {
            return false;
          }
          if (statuses && !statuses.has(r.status)) return false;
          return true;
        })
        .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    },
    async delete(id) {
      return map.delete(id);
    },
  };
  const kvMap = new Map<string, unknown>();
  const kv = {
    async get<T = unknown>(key: string) {
      return kvMap.get(key) as T | undefined;
    },
    async set<T = unknown>(key: string, value: T) {
      kvMap.set(key, value);
    },
    async delete(key: string) {
      return kvMap.delete(key);
    },
    async keys(prefix?: string) {
      const all = [...kvMap.keys()];
      return prefix ? all.filter((k) => k.startsWith(prefix)) : all;
    },
  };
  const events = {
    async append() {
      return { seq: 1 };
    },
    async read() {
      return [];
    },
    async latestSeq() {
      return 0;
    },
    async clear() {
      return 0;
    },
  };
  return {
    store: {
      agents,
      kv: kv as unknown as Store["kv"],
      events: events as unknown as Store["events"],
    },
    map,
  };
}

function makeProgrammableRuntime() {
  let seq = 0;
  const failChildSessions = new Set<string>();
  const holdChildSessions = new Map<string, () => void>();
  const holdListeners = new Set<() => void>();

  const capabilities: RuntimeCapabilities = {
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
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };

  let failNextChildTurn = false;
  let holdAllChildTurns = false;
  let holdNextChildTurn = false;

  const makeSession = (ref: SessionRef): RuntimeSession => {
    const abortState = { aborted: false };
    const shouldFailInitially = failNextChildTurn;
    if (shouldFailInitially) {
      failNextChildTurn = false;
      failChildSessions.add(ref.sessionId);
    }
    const shouldHoldThisSession = holdNextChildTurn;
    if (shouldHoldThisSession) {
      holdNextChildTurn = false;
    }
    return {
      ref,
      async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
        try {
          if (!abortState.aborted && (holdAllChildTurns || shouldHoldThisSession)) {
            await new Promise<void>((resolve) => {
              holdChildSessions.set(ref.sessionId, resolve);
              for (const fn of [...holdListeners]) fn();
            });
          }
          if (abortState.aborted) {
            yield { type: "turn.end", reason: "aborted" };
            return;
          }
          if (failChildSessions.has(ref.sessionId)) {
            failChildSessions.delete(ref.sessionId);
            yield {
              type: "turn.end",
              reason: "error",
              error: "Invalid request: unsupported parameter",
            };
            return;
          }
          yield {
            type: "usage",
            tokens: { inputTokens: 40, outputTokens: 20 },
            cost: 0.001,
          };
          yield { type: "text.delta", text: "Completed cleanly." };
          yield { type: "turn.end", reason: "done" };
        } finally {
          abortState.aborted = false;
        }
      },
      async abort(): Promise<void> {
        abortState.aborted = true;
        holdChildSessions.get(ref.sessionId)?.();
        holdChildSessions.delete(ref.sessionId);
      },
      async setModel(): Promise<void> {},
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  };

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${++seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return {
    runtime,
    failNextChild() {
      failNextChildTurn = true;
    },
    holdNextChild() {
      holdNextChildTurn = true;
    },
    waitForHeldCount(minCount: number): Promise<void> {
      if (holdChildSessions.size >= minCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = () => {
          if (holdChildSessions.size >= minCount) {
            holdListeners.delete(check);
            resolve();
          }
        };
        holdListeners.add(check);
      });
    },
    releaseHeldChildren() {
      for (const fn of holdChildSessions.values()) fn();
      holdChildSessions.clear();
    },
    setHoldChildren(hold: boolean) {
      holdAllChildTurns = hold;
      if (!hold) {
        for (const fn of holdChildSessions.values()) fn();
        holdChildSessions.clear();
      }
    },
  };
}

function waitForAgentDismissed(
  kernel: Kernel,
  agents: AgentService,
  agentId: string,
): Promise<void> {
  if (typeof agents.findAgent(agentId)?.dismissedAt === "number") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const off = kernel.events.on("agent.updated", () => {
      if (typeof agents.findAgent(agentId)?.dismissedAt === "number") {
        off();
        resolve();
      }
    });
    if (typeof agents.findAgent(agentId)?.dismissedAt === "number") {
      off();
      resolve();
    }
  });
}

describe("Agent attention scoping & dismissal", () => {
  it("excludes archived sessions by default, stops active/queued agents on archive, restores on unarchive, and purges on dispose", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-att-arch-"));
    try {
      const kernel = createKernel();
      const rt = makeProgrammableRuntime();
      const memStore = makeInMemoryAgentStore();
      kernel.services.register("store", memStore.store);
      kernel.services.register("runtime", rt.runtime);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel, { homeDir: tmpDir, miraHomeDir: tmpDir });
      const inbox = new SessionInboxService(kernel, sessions, {
        getConfig: () => ({
          userPromptFirst: true,
          steerWhileRunning: false,
          mergeWindowMs: 60_000,
          maxItemChars: 6000,
          pauseAfterUserAbort: true,
        }),
      });
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          maxConcurrent: 1,
          yieldReminderMax: 0,
        }),
      });
      if (!kernel.services.has("agents")) kernel.services.register("agents", agents);
      const teamWatch = new TeamWatchService(kernel);
      if (!kernel.services.has("teamWatch")) kernel.services.register("teamWatch", teamWatch);
      const teams = new TeamService(kernel);
      if (!kernel.services.has("teams")) kernel.services.register("teams", teams);
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) kernel.services.register("teamMode", teamMode);

      const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
      const configService = new LayeredConfigService({
        globalConfigPath: path.join(tmpDir, "config.yml"),
        homeDir: tmpDir,
      });
      const commands = new CoreCommandRegistry(kernel);
      const rpcCtx = {
        kernel,
        commands,
        sessions,
        agents,
        roles,
        teams,
        teamMode,
        teamWatch,
        configService,
        getConfigStore: () => configStore,
        slashCommands: {
          expandSlashPrompt: (text: string) => ({ matched: false, expandedText: text }),
          recordUsage: async () => {},
        },
      } as unknown as RpcContext;
      registerAgentsRpcCommands(rpcCtx);
      registerTeamRpcCommands(rpcCtx);

      const execList = (params: Record<string, unknown>) =>
        commands.get("agents.list")!.handler(params);

      // 1. Create session A with a failed subagent
      const sessA = await sessions.createSession({ cwd: tmpDir });
      rt.failNextChild();
      const spawnedFail = await agents.spawn({
        parentSessionId: sessA.id,
        tasks: [{ agent: "scout", name: "失败调研", task: "Check failing endpoint" }],
      });
      const failedId = spawnedFail.agents[0]!.id;
      await agents.waitForFirst(sessA.id, { agentIds: [failedId], timeoutSec: 5 });
      expect(agents.findAgent(failedId)!.status).toBe("failed");
      expect(agents.findAgent(failedId)!.dismissedAt).toBeUndefined();

      // Also spawn 2 held subagents (1 running, 1 queued under maxConcurrent=1) in sessA
      rt.setHoldChildren(true);
      const spawnedActive = await agents.spawn({
        parentSessionId: sessA.id,
        tasks: [
          { agent: "scout", name: "运行队员", task: "Hold A" },
          { agent: "scout", name: "排队队员", task: "Hold B" },
        ],
      });
      expect(agents.countActiveSubagents(sessA.id)).toBe(2);

      const beforeArchive = (await execList({ all: true })) as Array<{ id: string }>;
      expect(beforeArchive.some((a) => a.id === failedId)).toBe(true);

      // 2. Archive sessA -> stops both running & queued subagents and hides sessA from default `agents.list`
      await sessions.archiveSession(sessA.id);
      expect(agents.countActiveSubagents(sessA.id)).toBe(0);
      for (const rec of spawnedActive.agents) {
        expect(agents.findAgent(rec.id)!.status).toBe("aborted");
      }

      const afterArchiveDefault = (await execList({ all: true })) as Array<{
        id: string;
      }>;
      expect(afterArchiveDefault.length).toBe(0);

      const afterArchiveIncluded = (await execList({
        all: true,
        includeArchived: true,
      })) as Array<{ id: string; status: string; dismissedAt?: number }>;
      expect(afterArchiveIncluded.some((a) => a.id === failedId)).toBe(true);
      expect(
        afterArchiveIncluded.find((a) => a.id === failedId)?.dismissedAt,
      ).toBeUndefined();

      // 3. Unarchive sessA -> un-dismissed failed subagent reappears
      sessions.unarchiveSession(sessA.id);
      rt.setHoldChildren(false);
      const afterUnarchive = (await execList({ all: true })) as Array<{ id: string }>;
      expect(afterUnarchive.some((a) => a.id === failedId)).toBe(true);

      // 4. Dispose sessA -> purges agent records from memory and store
      await sessions.disposeSession(sessA.id);
      expect(agents.findAgent(failedId)).toBeUndefined();
      expect(memStore.map.has(failedId)).toBe(false);

      inbox.dispose();
      agents.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-dismisses failed agents on redispatch and after lead finishes a subsequent clean turn, and supports manual agents.dismiss", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-att-dismiss-"));
    try {
      const kernel = createKernel();
      const rt = makeProgrammableRuntime();
      const memStore = makeInMemoryAgentStore();
      kernel.services.register("store", memStore.store);
      kernel.services.register("runtime", rt.runtime);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel, { homeDir: tmpDir, miraHomeDir: tmpDir });
      const inbox = new SessionInboxService(kernel, sessions, {
        getConfig: () => ({
          userPromptFirst: true,
          steerWhileRunning: false,
          mergeWindowMs: 60_000,
          maxItemChars: 6000,
          pauseAfterUserAbort: true,
        }),
      });
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          maxConcurrent: 4,
          yieldReminderMax: 0,
        }),
      });
      if (!kernel.services.has("agents")) kernel.services.register("agents", agents);
      const commands = new CoreCommandRegistry(kernel);
      registerAgentsRpcCommands({
        kernel,
        commands,
        sessions,
        agents,
        roles,
        slashCommands: {
          expandSlashPrompt: (text: string) => ({ matched: false, expandedText: text }),
          recordUsage: async () => {},
        },
      } as unknown as RpcContext);

      const execDismiss = (params: Record<string, unknown>) =>
        commands.get("agents.dismiss")!.handler(params);

      const lead = await sessions.createSession({ cwd: tmpDir });

      // 1. Redispatch supersedes & auto-dismisses the failed record while keeping status="failed"
      rt.failNextChild();
      const sp1 = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "重试目标", task: "Analyze module X" }],
      });
      const fail1Id = sp1.agents[0]!.id;
      await agents.waitForFirst(lead.id, { agentIds: [fail1Id], timeoutSec: 5 });
      expect(agents.findAgent(fail1Id)!.status).toBe("failed");
      expect(agents.findAgent(fail1Id)!.dismissedAt).toBeUndefined();

      const replacement = await agents.redispatch(fail1Id, {
        prompt: "Retry with valid parameters",
      });
      await agents.waitForFirst(lead.id, { agentIds: [replacement.id], timeoutSec: 5 });
      const oldAfterRedispatch = agents.findAgent(fail1Id)!;
      expect(oldAfterRedispatch.status).toBe("failed");
      expect(typeof oldAfterRedispatch.dismissedAt).toBe("number");

      // 2. Lead subsequent clean turn auto-dismisses earlier failed agent once inbox is consumed
      rt.failNextChild();
      const sp2 = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "主控收尾", task: "Analyze module Y" }],
      });
      const fail2Id = sp2.agents[0]!.id;
      await agents.waitForFirst(lead.id, { agentIds: [fail2Id], timeoutSec: 5 });
      expect(agents.findAgent(fail2Id)!.status).toBe("failed");
      // While inbox item is still pending (undelivered), lead has not processed it yet
      expect(agents.findAgent(fail2Id)!.dismissedAt).toBeUndefined();

      // Deliver pending inbox to lead -> runs lead recovery turn cleanly (`turn.end` reason="done")
      const delivery = await inbox.deliver(lead.id, { force: true });
      expect(delivery.delivered).toBe(true);
      await waitForAgentDismissed(kernel, agents, fail2Id);
      expect(agents.findAgent(fail2Id)!.status).toBe("failed");
      expect(typeof agents.findAgent(fail2Id)!.dismissedAt).toBe("number");

      // 2b. Even while an unrelated sibling subagent is still running, once lead
      // consumes the failed teammate's inbox item and finishes a clean turn, the
      // settled failure auto-dismisses without waiting for the sibling to finish.
      rt.holdNextChild();
      const spRunningSibling = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "编码-排除商品后端", task: "Long running backend task" }],
      });
      const runningSiblingId = spRunningSibling.agents[0]!.id;
      await rt.waitForHeldCount(1);
      expect(agents.findAgent(runningSiblingId)!.status).toBe("running");

      rt.failNextChild();
      const spFailWhileSiblingRuns = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "独立失败子代理", task: "Independent failure" }],
      });
      const failWhileSiblingRunsId = spFailWhileSiblingRuns.agents[0]!.id;
      await agents.waitForFirst(lead.id, { agentIds: [failWhileSiblingRunsId], timeoutSec: 5 });
      expect(agents.findAgent(failWhileSiblingRunsId)!.status).toBe("failed");
      expect(agents.findAgent(failWhileSiblingRunsId)!.dismissedAt).toBeUndefined();

      const deliveryWithSibling = await inbox.deliver(lead.id, { force: true });
      expect(deliveryWithSibling.delivered).toBe(true);
      await waitForAgentDismissed(kernel, agents, failWhileSiblingRunsId);
      expect(agents.findAgent(runningSiblingId)!.status).toBe("running");
      expect(typeof agents.findAgent(failWhileSiblingRunsId)!.dismissedAt).toBe("number");

      rt.releaseHeldChildren();
      await agents.waitForFirst(lead.id, { agentIds: [runningSiblingId], timeoutSec: 5 });

      // 2c. Implicit replacement spawn (same role + matching retry name without supersedesAgentId)
      // auto-dismisses the earlier failed teammate immediately.
      rt.failNextChild();
      const spUi1 = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "编码-排除商品表单", task: "UI attempt 1" }],
      });
      const ui1Id = spUi1.agents[0]!.id;
      await agents.waitForFirst(lead.id, { agentIds: [ui1Id], timeoutSec: 5 });
      expect(agents.findAgent(ui1Id)!.status).toBe("failed");
      expect(agents.findAgent(ui1Id)!.dismissedAt).toBeUndefined();

      const spUi2 = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "编码-排除商品表单-2", task: "UI attempt 2" }],
      });
      const ui2Id = spUi2.agents[0]!.id;
      expect(typeof agents.findAgent(ui1Id)!.dismissedAt).toBe("number");
      await agents.waitForFirst(lead.id, { agentIds: [ui2Id], timeoutSec: 5 });

      // 3. Manual single & batch `agents.dismiss`
      rt.failNextChild();
      const sp3 = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "手动忽略一", task: "Task 3" }],
      });
      const fail3Id = sp3.agents[0]!.id;
      await agents.waitForFirst(lead.id, { agentIds: [fail3Id], timeoutSec: 5 });

      rt.failNextChild();
      const sp4 = await agents.spawn({
        parentSessionId: lead.id,
        tasks: [{ agent: "scout", name: "手动忽略二", task: "Task 4" }],
      });
      const fail4Id = sp4.agents[0]!.id;
      await agents.waitForFirst(lead.id, { agentIds: [fail4Id], timeoutSec: 5 });

      const singleRes = (await execDismiss({ id: fail3Id })) as {
        ok: boolean;
        dismissedCount: number;
      };
      expect(singleRes.ok).toBe(true);
      expect(singleRes.dismissedCount).toBe(1);
      expect(typeof agents.findAgent(fail3Id)!.dismissedAt).toBe("number");
      expect(agents.findAgent(fail4Id)!.dismissedAt).toBeUndefined();

      const batchRes = (await execDismiss({ all: true })) as {
        ok: boolean;
        dismissedCount: number;
      };
      expect(batchRes.ok).toBe(true);
      expect(batchRes.dismissedCount).toBe(1);
      expect(typeof agents.findAgent(fail4Id)!.dismissedAt).toBe("number");
      expect(memStore.map.get(fail4Id)?.status).toBe("failed");
      expect(typeof memStore.map.get(fail4Id)?.dismissedAt).toBe("number");

      inbox.dispose();
      agents.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
