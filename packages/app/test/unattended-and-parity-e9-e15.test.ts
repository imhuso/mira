import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  EventAppendInput,
  EventQuery,
  InboxInsertInput,
  InboxRecord,
  Store,
  StoredEvent,
  UnattendedLedgerEntry,
  UnattendedLedgerQuery,
  UnattendedStateRecord,
} from "@mira/store-api";
import {
  CoreRpcRouter,
  MiraConfigStore,
  PLUGIN_FILES_CHANGED_TOPIC,
  PLUGIN_RELOADED_TOPIC,
  PluginUpdateWatcher,
  registerCoreAskTool,
} from "../src/index.ts";
import type {
  AgentRuntime,
  RuntimeEvent,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockRuntime(
  onPrompt?: (text: string, opts: SessionOptions) => readonly RuntimeEvent[],
): AgentRuntime {
  let seq = 0;
  return {
    id: "mock",
    capabilities: () => ({
      streaming: true,
      toolCalls: true,
      thinkingStream: true,
      subagents: false,
      mcp: false,
      modelSwitching: true,
      modelSwitchInTurn: false,
      modelProviders: false,
      listModels: true,
      rewind: "none",
      thinkingLevel: true,
      imageAttachments: false,
      sessionResume: false,
      approvalCallback: true,
      contextCompaction: false,
      contextShake: false,
      steer: false,
      costTracking: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions) {
      const id = `mock-rt-${++seq}`;
      return {
        id,
        ref: { runtimeId: "mock", sessionId: id },
        async *prompt(input: UserInput) {
          const events = onPrompt?.(input.text, opts) ?? [
            { type: "text.delta", text: `echo: ${input.text}` },
            { type: "turn.end", reason: "done" },
          ];
          for (const ev of events) {
            yield ev;
          }
        },
        async setModel() {},
        async abort() {},
        async respond() {},
        async dispose() {},
      };
    },
    async resumeSession(_ref) {
      throw new Error("resume not supported in mock");
    },
    supportedApis() {
      return [];
    },
    async listModels() {
      return [
        {
          provider: "mock",
          id: "mock-1",
          name: "Mock 1",
          contextWindow: 128_000,
        },
      ];
    },
    async dispose() {},
  };
}

function createMemoryStore(): Store {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;
  const inboxItems = new Map<string, InboxRecord>();
  const states = new Map<string, UnattendedStateRecord>();
  const ledger = new Map<string, UnattendedLedgerEntry>();

  return {
    kv: {
      async get<T = unknown>(key: string) {
        return kvMap.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
    },
    events: {
      async append<T = unknown>(ev: EventAppendInput<T>) {
        const stored: StoredEvent<T> = {
          seq: ++seq,
          id: ev.id ?? `ev_${seq}`,
          type: ev.type,
          timestamp: ev.timestamp ?? Date.now(),
          ...(ev.streamId ? { streamId: ev.streamId } : {}),
          payload: ev.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<T = unknown>(query?: EventQuery) {
        return events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as StoredEvent<T>[];
      },
      async deleteFromSeq(streamId: string, fromSeq: number) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeq) {
            events.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    inbox: {
      async insert(item: InboxInsertInput) {
        const rec: InboxRecord = {
          id: item.id ?? `in_${inboxItems.size + 1}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: item.payload,
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxItems.set(rec.id, rec);
        return rec;
      },
      async list(sessionId: string, opts?: { readonly includeDelivered?: boolean }) {
        return [...inboxItems.values()].filter(
          (i) => i.sessionId === sessionId && (opts?.includeDelivered || i.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return [...inboxItems.values()].filter((i) => i.deliveredAt === undefined);
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        let n = 0;
        for (const id of ids) {
          const cur = inboxItems.get(id);
          if (cur && cur.deliveredAt === undefined) {
            inboxItems.set(id, { ...cur, deliveredAt });
            n++;
          }
        }
        return n;
      },
      async incrementAttempt(ids: readonly string[]) {
        for (const id of ids) {
          const cur = inboxItems.get(id);
          if (cur) inboxItems.set(id, { ...cur, attempt: cur.attempt + 1 });
        }
      },
      async clear(sessionId: string, opts?: { readonly includeDelivered?: boolean }) {
        let n = 0;
        for (const [id, cur] of inboxItems) {
          if (cur.sessionId === sessionId && (opts?.includeDelivered || cur.deliveredAt === undefined)) {
            inboxItems.delete(id);
            n++;
          }
        }
        return n;
      },
    },
    unattended: {
      async upsertState(rec: UnattendedStateRecord) {
        states.set(rec.scope, rec);
      },
      async getState(scope: string) {
        return states.get(scope);
      },
      async listStates() {
        return [...states.values()];
      },
      async deleteState(scope: string) {
        return states.delete(scope);
      },
      async insertLedger(entry: UnattendedLedgerEntry) {
        ledger.set(entry.id, entry);
        return entry;
      },
      async getLedger(id: string) {
        return ledger.get(id);
      },
      async listLedger(query?: UnattendedLedgerQuery) {
        return [...ledger.values()].filter((e) => {
          if (query?.repoRoot && e.repoRoot !== query.repoRoot) return false;
          if (query?.sessionId && e.sessionId !== query.sessionId) return false;
          if (query?.batchId && e.batchId !== query.batchId) return false;
          if (query?.kind && e.kind !== query.kind) return false;
          if (!query?.includeResolved && e.resolved) return false;
          return true;
        });
      },
      async resolveLedger(
        id: string,
        note?: string,
        resolvedAt = Date.now(),
        choice?: string,
      ) {
        const cur = ledger.get(id);
        if (!cur || cur.resolved) return false;
        ledger.set(id, {
          ...cur,
          resolved: true,
          ...(choice ? { resolvedChoice: choice } : {}),
          ...(note ? { resolvedNote: note } : {}),
          resolvedAt,
        });
        return true;
      },
      async clearLedgerForRepo(repoRoot: string) {
        let n = 0;
        for (const [id, e] of ledger) {
          if (e.repoRoot === repoRoot) {
            ledger.delete(id);
            n++;
          }
        }
        return n;
      },
    },
    async close() {},
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("E9-E15 automation and polish parity", () => {
  it("E9: persists unattended state & structured ledger in SQLite, never wakes idle history sessions, intercepts human ask, and builds recovery instruction on off", async () => {
    const tmp = makeTempDir("mira-e9-");
    tempDirs.push(tmp);
    const cfgPath = path.join(tmp, "config.yml");
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const store = createMemoryStore();
    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("mira.config.store", new MiraConfigStore(cfgPath), "test");
    kernel.services.register("runtime", createMockRuntime(), "test");

    const router = new CoreRpcRouter(kernel);
    const s1 = (await router.dispatch("session.create", { cwd: repoDir })) as { id: string };
    const s2 = (await router.dispatch("session.create", { cwd: repoDir })) as { id: string };

    // Turn on global unattended mode -> NEVER wakes idle historical sessions
    const onRes = (await router.dispatch("unattended.set", {
      scope: "all",
      on: true,
      note: "overnight batch",
      cwd: repoDir,
    })) as {
      state: { on: boolean; scope: string; batchId?: string };
    };
    expect(onRes.state.on).toBe(true);
    expect(onRes.state.batchId).toBeTruthy();
    // Global unattended == manual presence away
    expect(await router.dispatch("presence.get", {})).toMatchObject({
      state: "away",
      source: "manual",
    });

    // Idle historical session inbox MUST NOT receive wake-up notices
    const s2Inbox = await router.inbox.list(s2.id);
    expect(s2Inbox.length).toBe(0);

    // Main session `ask` is intercepted without blocking, instructing agent to log decision or structured blocker
    const askMgr = registerCoreAskTool(kernel);
    const askRes = await askMgr.execute(
      {
        title: "Need DB password",
        description: "Cannot connect without staging secret",
        fields: [{ name: "secret", label: "Secret", type: "text" }],
      },
      { metadata: { sessionId: s1.id } },
    );
    const parsedAsk = JSON.parse(
      askRes.content[0]?.type === "text" ? askRes.content[0].text : "{}",
    ) as { intercepted?: boolean; unattended?: boolean; message?: string };
    expect(parsedAsk.intercepted).toBe(true);
    expect(parsedAsk.unattended).toBe(true);
    expect(parsedAsk.message).toContain("unattended_log");

    // Agent logs structured blocker -> receives B1 code
    await router.dispatch("unattended.log", {
      kind: "blocked",
      point: "预发库连接验证",
      question: "缺少预发环境数据库凭据，采用哪种验证方式？",
      options: [
        { label: "本地 SQLite 内存库回归", consequence: "不依赖预发凭据，立即可跑通" },
        { label: "等待注入预发凭据", consequence: "需人工补齐密钥后再跑预发冒烟" },
      ],
      recommend: "本地 SQLite 内存库回归（可回退且不碰共享环境）",
      resume: "注入凭据后执行 packages/db 预发连接冒烟",
      sessionId: s1.id,
      repoRoot: repoDir,
    });

    const blockers = (await router.dispatch("unattended.blockers", {
      repoRoot: repoDir,
    })) as { id: string; code?: string; summary: string; question?: string }[];
    expect(blockers.length).toBe(1);
    expect(blockers[0]!.code).toBe("B1");
    expect(blockers[0]!.question).toContain("预发环境数据库凭据");

    // Agent logs structured decision via RPC
    await router.dispatch("unattended.log", {
      kind: "decision",
      topic: "接口向后兼容策略",
      choice: "保留旧字段并新增可选结构化字段",
      basis: "仓库既有契约演进先例且完全可回退",
      sessionId: s1.id,
      repoRoot: repoDir,
    });

    // Turn off generates report + structured recoveryInstruction for user return
    const offRes = (await router.dispatch("unattended.off", {})) as {
      report?: {
        decisions: unknown[];
        unresolvedBlockers: unknown[];
        markdown: string;
      };
      recoveryInstruction?: string;
    };
    expect(offRes.report?.decisions.length).toBe(1);
    expect(offRes.report?.unresolvedBlockers.length).toBe(1);
    expect(offRes.report?.markdown).toContain("无人值守运行报告");
    expect(offRes.recoveryInstruction).toContain("B1");
    expect(offRes.recoveryInstruction).toContain("ask");

    // Resolve the blocker by short code `B1` -> auto-clears repo ledger once unattended is off
    const resolveRes = (await router.dispatch("unattended.resolve", {
      id: "B1",
      choice: "本地 SQLite 内存库回归",
      note: "已确认按推荐方案收尾",
      repoRoot: repoDir,
    })) as { resolved: boolean; clearedRepo: boolean };
    expect(resolveRes.resolved).toBe(true);
    expect(resolveRes.clearedRepo).toBe(true);

    const remaining = (await router.dispatch("unattended.blockers", {
      repoRoot: repoDir,
      all: true,
    })) as unknown[];
    expect(remaining.length).toBe(0);

    router.pluginWatcher.stop();
    await store.close();
  });

  it("E10: merges builtin + configured danger-floor rules and supports repo-scoped skip commands", async () => {
    const tmp = makeTempDir("mira-e10-");
    tempDirs.push(tmp);
    const cfgPath = path.join(tmp, "config.yml");
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    // Project config appends a custom rule
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      [
        "hooks:",
        "  dangerFloor:",
        "    rules:",
        "      - id: proj.no-truncate-table",
        "        pattern: 'TRUNCATE\\s+TABLE'",
        "        reason: 'Do not truncate table'",
        "        severity: critical",
      ].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    kernel.services.register("mira.config.store", new MiraConfigStore(cfgPath), "test");
    kernel.services.register("runtime", createMockRuntime(), "test");
    const router = new CoreRpcRouter(kernel);

    // Built-in rule still active even when project sets rules
    const builtinBlock = (await router.dispatch("hook.test", {
      command: "rm -rf /",
      cwd: repoDir,
    })) as { allow: boolean; ruleId?: string };
    expect(builtinBlock.allow).toBe(false);
    expect(builtinBlock.ruleId).toBe("builtin.rm-root");

    // Project appended rule is active
    const projBlock = (await router.dispatch("hook.test", {
      command: "psql -c 'TRUNCATE TABLE users'",
      cwd: repoDir,
    })) as { allow: boolean; ruleId?: string };
    expect(projBlock.allow).toBe(false);
    expect(projBlock.ruleId).toBe("proj.no-truncate-table");

    // Add repo-level skip -> stored in user global config and allows command in this repo
    await router.dispatch("hook.skip.add", {
      ruleId: "proj.no-truncate-table",
      repo: repoDir,
    });
    const skipList = (await router.dispatch("hook.skip.list", {
      repo: repoDir,
    })) as { repo: string; ruleIds: string[] }[];
    expect(skipList.length).toBe(1);
    expect(skipList[0]!.ruleIds).toContain("proj.no-truncate-table");

    const afterSkip = (await router.dispatch("hook.test", {
      command: "psql -c 'TRUNCATE TABLE users'",
      cwd: repoDir,
    })) as { allow: boolean };
    expect(afterSkip.allow).toBe(true);

    // Remove skip -> rule blocks again
    await router.dispatch("hook.skip.remove", {
      ruleId: "proj.no-truncate-table",
      repo: repoDir,
    });
    const afterRemove = (await router.dispatch("hook.test", {
      command: "psql -c 'TRUNCATE TABLE users'",
      cwd: repoDir,
    })) as { allow: boolean };
    expect(afterRemove.allow).toBe(false);

    router.pluginWatcher.stop();
  });

  it("E11 & E15: session.btw answers without mutating main session and session.runShell obeys context toggle", async () => {
    const tmp = makeTempDir("mira-e11-");
    tempDirs.push(tmp);
    const cfgPath = path.join(tmp, "config.yml");
    const store = createMemoryStore();

    const kernel = createKernel();
    kernel.services.register("store", store, "test");
    kernel.services.register("mira.config.store", new MiraConfigStore(cfgPath), "test");
    kernel.services.register(
      "runtime",
      createMockRuntime((text, opts) => {
        if (opts.systemPrompt?.includes("side question (btw)")) {
          return [
            { type: "text.delta", text: `BTW answer for: ${text}` },
            { type: "turn.end", reason: "done" },
          ];
        }
        return [
          { type: "text.delta", text: `Main reply: ${text}` },
          { type: "turn.end", reason: "done" },
        ];
      }),
      "test",
    );

    const router = new CoreRpcRouter(kernel);
    const s = (await router.dispatch("session.create", {
      cwd: tmp,
      model: { provider: "mock", id: "mock-1" },
    })) as { id: string };
    await router.sessions.prompt(s.id, { text: "hello main" });
    const eventsBefore = await store.events.read({ streamId: s.id });

    const btwRes = (await router.dispatch("session.btw", {
      sessionId: s.id,
      question: "what port?",
    })) as { answer: string; sessionId: string };
    expect(btwRes.sessionId).toBe(s.id);
    expect(btwRes.answer).toContain("what port?");

    // Main session event stream must be untouched
    const eventsAfter = await store.events.read({ streamId: s.id });
    expect(eventsAfter.length).toBe(eventsBefore.length);

    // E15: !! local shell is omitted from next prompt; ! shell is passively queued for next prompt (never auto-fires inbox)
    const localShell = (await router.dispatch("session.runShell", {
      sessionId: s.id,
      command: "echo local_only",
      includeInContext: false,
    })) as { ok: boolean; stdout: string; runId: string };
    expect(localShell.ok).toBe(true);
    expect(localShell.stdout.trim()).toBe("local_only");
    expect((await router.inbox.list(s.id)).length).toBe(0);

    const ctxShell = (await router.dispatch("session.runShell", {
      sessionId: s.id,
      command: "echo in_ctx",
      includeInContext: true,
    })) as { ok: boolean; stdout: string; runId: string };
    expect(ctxShell.ok).toBe(true);
    expect((await router.inbox.list(s.id, { includeDelivered: true })).length).toBe(0);
    expect((await router.userShell.peekPendingContextRuns(s.id)).map((r) => r.runId)).toEqual([
      ctxShell.runId,
    ]);

    router.pluginWatcher.stop();
    await store.close();
  });

  it("E13 & E14: status line includes permission/unattended items and PluginUpdateWatcher emits change/reload events", async () => {
    const tmp = makeTempDir("mira-e14-");
    tempDirs.push(tmp);
    const pluginsDir = path.join(tmp, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const pluginFile = path.join(pluginsDir, "demo.ts");
    fs.writeFileSync(pluginFile, "export default {};\n", "utf8");

    const kernel = createKernel();
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    kernel.services.register("runtime", createMockRuntime(), "test");
    const router = new CoreRpcRouter(kernel);

    // E13: status line contains session.permission and unattended.mode
    const s = (await router.dispatch("session.create", { cwd: tmp })) as { id: string };
    const snap = await router.status.getSnapshot(s.id);
    const ids = snap.items.map((i) => i.id);
    expect(ids).toContain("session.permission");
    expect(ids).toContain("unattended.mode");

    // E14: PluginUpdateWatcher detects mtime change and resets on reload
    const watcher = new PluginUpdateWatcher(kernel, {
      watchDirs: [pluginsDir],
      pollIntervalMs: 60_000,
    });
    const events: string[] = [];
    kernel.events.on(PLUGIN_FILES_CHANGED_TOPIC, () => events.push("changed"));
    kernel.events.on(PLUGIN_RELOADED_TOPIC, () => events.push("reloaded"));

    expect(watcher.checkNow().dirty).toBe(false);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(pluginFile, future, future);
    const afterChange = watcher.checkNow();
    expect(afterChange.dirty).toBe(true);
    expect(afterChange.changedPaths).toContain(pluginFile);
    expect(events).toContain("changed");

    const afterReload = watcher.markReloaded();
    expect(afterReload.dirty).toBe(false);
    expect(events).toContain("reloaded");

    watcher.stop();
    router.pluginWatcher.stop();
  });
});
