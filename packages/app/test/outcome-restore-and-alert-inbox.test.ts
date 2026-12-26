import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeSession } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import { describe, expect, it } from "vitest";
import {
  type AskManager,
  CoreRpcRouter,
  createCoreOutcomeToolProvider,
  MiraConfigStore,
  SessionService,
} from "../src/index.ts";
import { OUTCOME_DECISION_FIELD } from "../src/tools/report-outcome-tool.ts";

function createFakeRuntime(): AgentRuntime {
  let seq = 0;
  return {
    id: "fake",
    supportedApis: () => [],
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
      steer: true,
      listModels: true,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(): Promise<RuntimeSession> {
      const sid = `rt_${++seq}`;
      return {
        ref: { runtimeId: "fake", sessionId: sid },
        async *prompt() {
          yield { type: "text.delta", text: "ok" };
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
  };
}

function createSharedMemoryStore(kvMap: Map<string, unknown>): Store {
  return {
    kv: {
      async get<T>(key: string): Promise<T | undefined> {
        return kvMap.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T): Promise<void> {
        kvMap.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<void> {
        kvMap.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        const keys = [...kvMap.keys()];
        return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
      },
      async listEntries<T>(prefix?: string) {
        const out: Array<{ readonly key: string; readonly value: T }> = [];
        for (const [key, value] of kvMap.entries()) {
          if (!prefix || key.startsWith(prefix)) {
            out.push({ key, value: structuredClone(value) as T });
          }
        }
        return out;
      },
    },
    events: {
      async append() {
        return { seq: 1, id: "e1", type: "noop", timestamp: Date.now(), payload: {} };
      },
      async read() {
        return [];
      },
      async listNonEmptyStreams() {
        const ids = new Set<string>();
        for (const key of kvMap.keys()) {
          if (key.startsWith("session:")) {
            ids.add(key.slice("session:".length));
          }
        }
        return ids;
      },
    },
    close() {},
  } as unknown as Store;
}

function bootCore(dir: string, kvMap: Map<string, unknown>) {
  const kernel = createKernel();
  const store = createSharedMemoryStore(kvMap);
  kernel.services.register("store", store, "core");
  kernel.services.register(
    "config.mira",
    new MiraConfigStore(path.join(dir, "config.yml")),
    "core",
  );
  kernel.services.register("runtime", createFakeRuntime(), "core");
  const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
    headless: true,
  });
  return { kernel, store, router };
}

describe("outcome decision restore & persisted alert inbox", () => {
  it("restores pending openDecision ask after Core restart and does not re-open cancelled ones", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-outcome-"));
    const kvMap = new Map<string, unknown>();
    try {
      // Boot 1: report_outcome with options creates a pending ask + persists outcome.askId
      const boot1 = bootCore(dir, kvMap);
      const s1 = await boot1.router.sessions.createSession({ cwd: dir });
      const s2 = await boot1.router.sessions.createSession({ cwd: dir });
      boot1.router.sessions.setSessionNote(s1.id, "Issue #2743");
      boot1.router.sessions.setSessionNote(s2.id, "Cancelled decision");

      const outcomeProvider = createCoreOutcomeToolProvider(boot1.kernel);

      await outcomeProvider.callTool(
        {
          id: "call_1",
          name: "report_outcome",
          arguments: {
            state: "needs_user",
            summary: "请选择运费处理方式",
            detail: "代码评审发现全选商品退款时不含运费，导致合计小于订单可退金额，需要你确认运费口径后再继续修改。",
            recommend: "运费单独一行",
            options: [
              { label: "运费单独一行", description: "全选时默认勾选" },
              { label: "按比例分摊", description: "每件商品带运费" },
            ],
          },
        },
        { metadata: { sessionId: s1.id } },
      );

      await outcomeProvider.callTool(
        {
          id: "call_2",
          name: "report_outcome",
          arguments: {
            state: "needs_user",
            summary: "用户已取消的选择",
            options: [{ label: "A" }, { label: "B" }],
          },
        },
        { metadata: { sessionId: s2.id } },
      );

      const asks1 = boot1.kernel.services.get<AskManager>("asks");
      const s1Ask = asks1.listPending(s1.id)[0];
      const s2Ask = asks1.listPending(s2.id)[0];
      expect(s1Ask).toBeDefined();
      expect(s2Ask).toBeDefined();

      // User explicitly cancels s2's ask before restart
      asks1.answer(s2.id, s2Ask!.askId, { cancelled: true });
      expect(boot1.router.sessions.getSessionOutcome(s2.id)?.askId).toBeUndefined();

      await new Promise((r) => setTimeout(r, 30));
      boot1.router.dispose();

      // Boot 2: mirror real `mira serve` startup order: hydrate SessionService BEFORE CoreRpcRouter registers `asks`
      const kernel2 = createKernel();
      const store2 = createSharedMemoryStore(kvMap);
      kernel2.services.register("store", store2, "core");
      kernel2.services.register(
        "config.mira",
        new MiraConfigStore(path.join(dir, "config.yml")),
        "core",
      );
      kernel2.services.register("runtime", createFakeRuntime(), "core");
      const sessions2 = new SessionService(kernel2);
      await sessions2.hydrateFromStore();
      const router2 = new CoreRpcRouter(kernel2, sessions2, undefined, undefined, {
        headless: true,
      });

      const asks2 = kernel2.services.get<AskManager>("asks");
      const restoredS1Asks = asks2.listPending(s1.id);
      expect(restoredS1Asks).toHaveLength(1);
      expect(restoredS1Asks[0]!.askId).toBe(s1Ask!.askId);
      expect(restoredS1Asks[0]!.title).toBe("请选择运费处理方式");
      expect(restoredS1Asks[0]!.description).toContain("代码评审发现全选商品退款时不含运费");
      expect(restoredS1Asks[0]!.fields[0]?.options).toHaveLength(2);

      // Cancelled ask on s2 must NOT be re-opened after restart
      expect(asks2.listPending(s2.id)).toHaveLength(0);

      // Answering restored ask clears outcome and resumes session
      const answered = asks2.answer(s1.id, s1Ask!.askId, {
        answers: { [OUTCOME_DECISION_FIELD]: "运费单独一行" },
      });
      expect(answered).toBe(true);
      expect(router2.sessions.getSessionOutcome(s1.id)).toBeNull();

      router2.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists warning/error notifications as dismissible inbox alerts across restarts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-alert-"));
    const kvMap = new Map<string, unknown>();
    try {
      const boot1 = bootCore(dir, kvMap);
      const session = await boot1.router.sessions.createSession({ cwd: dir });
      boot1.router.sessions.setSessionNote(session.id, "Quota session");

      // Warning notification (like model.quota-exhausted) enters inbox
      await boot1.router.notifications.notify({
        source: "core",
        title: "模型额度已用尽：magpie",
        message: "在明天之前改用备用模型。",
        tone: "warning",
        code: "model.quota-exhausted",
        navigate: { kind: "session", sessionId: session.id },
      });

      // Plain default notification should NOT pollute inbox
      await boot1.router.notifications.notify({
        source: "core",
        title: "普通提示",
        message: "已保存",
        tone: "default",
      });

      const items1 = await boot1.router.attention.list({ kind: "alert" });
      expect(items1).toHaveLength(1);
      expect(items1[0]!.title).toBe("模型额度已用尽：magpie");
      expect(items1[0]!.sessionId).toBe(session.id);
      expect(items1[0]!.riskLevel).toBe("medium");

      await new Promise((r) => setTimeout(r, 30));
      boot1.router.dispose();

      // Boot 2: alert survives Core restart
      const boot2 = bootCore(dir, kvMap);
      await boot2.router.sessions.hydrateFromStore();
      await boot2.router.notifications.hydrateFromStore();

      const items2 = await boot2.router.attention.list({ kind: "alert" });
      expect(items2).toHaveLength(1);
      expect(items2[0]!.id).toBe(items1[0]!.id);

      // Dismissing removes it from inbox
      await boot2.router.attention.dismiss(items2[0]!.id);
      expect(await boot2.router.attention.list({ kind: "alert" })).toHaveLength(0);

      // Re-firing the same alert later surfaces it again
      await new Promise((r) => setTimeout(r, 10));
      await boot2.router.notifications.notify({
        source: "core",
        title: "模型额度已用尽：magpie",
        message: "再次触达额度上限。",
        tone: "warning",
        code: "model.quota-exhausted",
      });
      const items3 = await boot2.router.attention.list({ kind: "alert" });
      expect(items3).toHaveLength(1);
      expect(items3[0]!.summary).toBe("再次触达额度上限。");

      // Bulk dismiss supports alert kind
      const batch = await boot2.router.attention.dismissMany({ kind: "alert" });
      expect(batch.dismissedIds).toHaveLength(1);
      expect(await boot2.router.attention.list({ kind: "alert" })).toHaveLength(0);

      boot2.router.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves alert navigate targets across restarts and honors skipInboxAlert", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-alert-nav-"));
    const kvMap = new Map<string, unknown>();
    try {
      const boot1 = bootCore(dir, kvMap);
      await boot1.router.notifications.notify({
        source: "github-issues",
        title: "仓库 Webhook 失效",
        message: "请检查仓库配置页面。",
        tone: "warning",
        navigate: { kind: "url", url: "https://github.com/org/repo/pull/3138" },
      });
      await boot1.router.notifications.notify({
        source: "github-issues",
        title: "任务看板同步警告",
        message: "点击打开看板详情。",
        tone: "warning",
        navigate: { kind: "page", pageId: "github-issues", itemId: "3138" },
      });
      // Read-only merge-gate check with skipInboxAlert should NOT pollute Inbox
      await boot1.router.notifications.notify({
        source: "github-issues",
        title: "PR #3138 命中高风险规则，需你在 Mira 中批准合并",
        message: "会话发起合并请求后会出现批准卡片。",
        tone: "warning",
        navigate: { kind: "url", url: "https://github.com/org/repo/pull/3138" },
        skipInboxAlert: true,
      });

      const items1 = await boot1.router.attention.list({ kind: "alert" });
      expect(items1).toHaveLength(2);
      const urlItem = items1.find((i) => i.title === "仓库 Webhook 失效");
      const pageItem = items1.find((i) => i.title === "任务看板同步警告");
      expect(urlItem?.navigate).toEqual({
        kind: "url",
        url: "https://github.com/org/repo/pull/3138",
      });
      expect(pageItem?.navigate).toEqual({
        kind: "page",
        pageId: "github-issues",
        itemId: "3138",
      });
      // Still recorded in activity log even when skipInboxAlert is set
      const logs = boot1.router.notifications.listLog();
      expect(logs.items.some((e) => e.title?.includes("PR #3138"))).toBe(true);

      await new Promise((r) => setTimeout(r, 30));
      boot1.router.dispose();

      // Boot 2: navigate targets survive Core restart
      const boot2 = bootCore(dir, kvMap);
      await boot2.router.notifications.hydrateFromStore();
      const items2 = await boot2.router.attention.list({ kind: "alert" });
      expect(items2).toHaveLength(2);
      expect(items2.find((i) => i.title === "仓库 Webhook 失效")?.navigate).toEqual({
        kind: "url",
        url: "https://github.com/org/repo/pull/3138",
      });
      expect(items2.find((i) => i.title === "任务看板同步警告")?.navigate).toEqual({
        kind: "page",
        pageId: "github-issues",
        itemId: "3138",
      });
      boot2.router.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
