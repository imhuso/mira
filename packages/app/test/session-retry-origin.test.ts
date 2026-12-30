import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeRewindPosition,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserAttachment,
  UserInput,
} from "@mira/runtime-api";
import type {
  AutopilotEventRecord,
  AutopilotItemRecord,
  AutopilotRunRecord,
  AutopilotStore,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutopilotService,
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  registerBuiltinAutopilotDrivers,
  resolveCanonicalProjectRoot,
  SESSION_USER_PROMPT_TOPIC,
  SessionService,
  UnattendedService,
  type AutopilotStatus,
  type SessionInboxDeliveryMeta,
  type SessionUserPromptPayload,
} from "../src/index.ts";
import { RpcParamError } from "../src/rpc/types.ts";

function createMemoryAutopilotStore(): AutopilotStore {
  const runs = new Map<string, AutopilotRunRecord>();
  const items = new Map<string, AutopilotItemRecord>();
  const events: AutopilotEventRecord[] = [];
  let nextSeq = 1;
  const itemKey = (r: AutopilotItemRecord) => `${r.cwd}\u0000${r.batch}\u0000${r.issueId}`;
  return {
    async saveRun(record) {
      runs.set(record.cwd, { ...record, pausedAutomationIds: [...record.pausedAutomationIds] });
    },
    async getRun(cwd) {
      const found = runs.get(cwd);
      return found ? { ...found, pausedAutomationIds: [...found.pausedAutomationIds] } : undefined;
    },
    async listRuns() {
      return [...runs.values()].map((r) => ({ ...r, pausedAutomationIds: [...r.pausedAutomationIds] }));
    },
    async saveItem(record) {
      items.set(itemKey(record), { ...record });
    },
    async deleteItem(cwd, batch, issueId) {
      return items.delete(`${cwd}\u0000${batch}\u0000${issueId}`) ? 1 : 0;
    },
    async listItems(cwd, batch) {
      return [...items.values()]
        .filter((r) => r.cwd === cwd && (batch === undefined || r.batch === batch))
        .map((r) => ({ ...r }));
    },
    async deleteItems(cwd) {
      let deleted = 0;
      for (const [key, r] of items) {
        if (r.cwd === cwd) {
          items.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    },
    async appendEvent(input) {
      const rec: AutopilotEventRecord = {
        seq: nextSeq++,
        cwd: input.cwd,
        batch: input.batch,
        kind: input.kind,
        actionable: input.actionable,
        createdAt: input.createdAt,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.issueId ? { issueId: input.issueId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.payload ? { payload: { ...input.payload } } : {}),
      };
      events.push(rec);
      return rec;
    },
    async listEvents(cwd, query) {
      const after = query?.after ?? 0;
      const limit = query?.limit ?? 100;
      const kindSet = query?.kinds?.length ? new Set(query.kinds) : undefined;
      return events
        .filter(
          (ev) =>
            ev.cwd === cwd &&
            ev.seq > after &&
            (!query?.actionableOnly || ev.actionable) &&
            (!kindSet || kindSet.has(ev.kind)),
        )
        .slice(0, limit);
    },
    async latestEventSeq(cwd) {
      let max = 0;
      for (const ev of events) {
        if (ev.cwd === cwd && ev.seq > max) max = ev.seq;
      }
      return max;
    },
  };
}

function createMemoryStore(): Store {
  const kv = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const autopilot = createMemoryAutopilotStore();
  let seq = 0;
  return {
    kv: {
      async get<T>(key: string) {
        return kv.get(key) as T | undefined;
      },
      async set(key: string, value: unknown) {
        kv.set(key, value);
      },
      async delete(key: string) {
        return kv.delete(key);
      },
      async list(prefix = "") {
        return [...kv.keys()].filter((k) => k.startsWith(prefix));
      },
    },
    events: {
      async append<TPayload = unknown>(input: {
        readonly id?: string;
        readonly type: string;
        readonly timestamp?: number;
        readonly streamId?: string;
        readonly payload: TPayload;
      }): Promise<StoredEvent<TPayload>> {
        const stored: StoredEvent<TPayload> = {
          seq: ++seq,
          id: input.id ?? `ev-${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(stored);
        return stored;
      },
      async read<TPayload = unknown>(
        query: {
          readonly streamId?: string;
          readonly type?: string;
          readonly afterSeq?: number;
          readonly limit?: number;
        } = {},
      ): Promise<readonly StoredEvent<TPayload>[]> {
        return events.filter((e) => {
          if (query.streamId && e.streamId !== query.streamId) return false;
          if (query.type && e.type !== query.type) return false;
          if (query.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as readonly StoredEvent<TPayload>[];
      },
      async deleteFromSeq(streamId, fromSeq) {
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
    autopilot,
    async close() {},
  };
}

interface GateHandle {
  readonly finish: (reason?: "done" | "aborted") => void;
  readonly aborted: () => boolean;
}

function createFakeRuntime(opts: {
  readonly rewind?: "none" | "in-place" | "fork";
  readonly gated?: boolean;
} = {}) {
  const rewindMode = opts.rewind ?? "in-place";
  const prompts: UserInput[] = [];
  const gates: GateHandle[] = [];
  let sessionSeq = 0;
  let rewindTurnCount = 0;

  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: true,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: false,
    modelProviders: false,
    costTracking: false,
    rewind: rewindMode,
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["default", "auto"],
  };

  const makeSession = (sessionId: string, cwd?: string): RuntimeSession => {
    let currentFinish: ((reason?: "done" | "aborted") => void) | null = null;
    return {
      ref: { runtimeId: "fake", sessionId, ...(cwd ? { cwd } : {}) },
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        prompts.push(input);
        rewindTurnCount += 1;
        yield { type: "text.delta", text: `ack:${input.text}` };
        if (opts.gated) {
          let isAborted = false;
          const done = new Promise<"done" | "aborted">((resolve) => {
            currentFinish = (reason = "done") => {
              if (reason === "aborted") isAborted = true;
              resolve(reason);
            };
          });
          gates.push({
            finish: (reason) => currentFinish?.(reason),
            aborted: () => isAborted,
          });
          const reason = await done;
          yield { type: "turn.end", reason };
        } else {
          yield { type: "turn.end", reason: "done" };
        }
      },
      async abort() {
        currentFinish?.("aborted");
      },
      async setModel() {},
      async respond() {},
      async dispose() {},
      ...(rewindMode !== "none"
        ? {
            async rewindToTurn(turnIndex: number) {
              rewindTurnCount = turnIndex;
              if (rewindMode === "fork") {
                return {
                  forkedRef: {
                    runtimeId: "fake",
                    sessionId: `${sessionId}-fork-${turnIndex}`,
                  },
                };
              }
              return undefined;
            },
            ...(rewindMode === "in-place"
              ? {
                  rewindPosition(): RuntimeRewindPosition {
                    return { turnCount: rewindTurnCount } as unknown as RuntimeRewindPosition;
                  },
                  async restoreRewindPosition() {},
                }
              : {}),
          }
        : {}),
    };
  };

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => ({ ...caps }),
    supportedApis: () => ["openai-completions"],
    async listModels() {
      return [
        { id: "test-model", name: "Test Model", provider: "fake", contextWindow: 64_000 },
      ];
    },
    async createSession(sessionOpts: SessionOptions) {
      return makeSession(`rt-${++sessionSeq}`, sessionOpts.cwd);
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref.sessionId, ref.cwd);
    },
  };

  return { runtime, prompts, gates };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

const SAMPLE_INBOX_META: SessionInboxDeliveryMeta = {
  mergedCount: 1,
  items: [
    {
      id: "inb_1",
      kind: "subagent_yield",
      sourceId: "agent_worker_1",
      title: "Coder finished task",
      name: "编码-测试",
      role: "coder",
      agentId: "agent_worker_1",
      body: "Implemented retry prompt origin contract",
    },
  ],
};

describe("session.prompt retryTurnIndex origin restoration", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupHarness(opts: {
    readonly rewind?: "none" | "in-place" | "fork";
    readonly gated?: boolean;
    readonly store?: Store;
  } = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-retry-origin-"));
    cleanupDirs.push(tmpDir);
    const cwd = resolveCanonicalProjectRoot(tmpDir);
    const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
    const store = opts.store ?? createMemoryStore();
    const kernel = createKernel();
    const rt = createFakeRuntime({ rewind: opts.rewind, gated: opts.gated });
    kernel.contributions.add(RUNTIME_POINT, rt.runtime, "fake");
    kernel.services.register("runtime", rt.runtime);
    kernel.services.register("store", store);
    const models = new ModelService(kernel, { configStore });
    await models.setTier("default", "fake/test-model");
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, models);
    const emittedPrompts: SessionUserPromptPayload[] = [];
    kernel.events.on(SESSION_USER_PROMPT_TOPIC, (payload) => {
      emittedPrompts.push(payload as SessionUserPromptPayload);
    });
    return { tmpDir, cwd, store, kernel, rt, models, sessions, router, emittedPrompts };
  }

  it("undoing a rollback of a running turn restores it without starting anything", async () => {
    const { sessions, rt, cwd, kernel } = await setupHarness({ gated: true });
    try {
      const session = await sessions.createSession({ cwd });
      const turn = sessions.beginPrompt(session.id, { text: "work" });
      await waitFor(() => rt.gates.length === 1);
      sessions.enqueuePrompt(session.id, { text: "queued" });

      const res = await sessions.rollbackSession(session.id, { turnIndex: 0 });
      await turn.catch(() => {});
      expect(rt.gates[0]!.aborted()).toBe(true);
      expect(res.takenQueue?.map((q) => q.text)).toEqual(["queued"]);

      await sessions.undoRollback(session.id, res.undoToken!);
      expect(sessions.getSession(session.id)?.status).not.toBe("running");
      expect(sessions.getQueue(session.id)).toEqual([]);
      expect(rt.prompts.map((p) => p.text)).toEqual(["work"]);
    } finally {
      await kernel.dispose();
    }
  });

  it("restores source:'inbox' and inboxMeta on retry after in-place rollback (bus + persisted events)", async () => {
    const { cwd, store, kernel, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "in-place",
    });
    try {
      const session = await sessions.createSession({ cwd });
      await sessions.beginPrompt(session.id, { text: "start task" });
      const inboxText = "[Subagent report] Coder finished task";
      await sessions.beginPrompt(
        session.id,
        { text: inboxText },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );

      await router.dispatch("session.rollback", {
        sessionId: session.id,
        turnIndex: 1,
        restoreFiles: false,
      });

      emittedPrompts.length = 0;
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: inboxText,
        retryTurnIndex: 1,
        wait: true,
      });

      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        sessionId: session.id,
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });

      const persisted = await store.events.read<SessionUserPromptPayload>({
        streamId: session.id,
        type: SESSION_USER_PROMPT_TOPIC,
      });
      expect(persisted).toHaveLength(2);
      expect(persisted[1]!.payload).toMatchObject({
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });
    } finally {
      await kernel.dispose();
    }
  });

  it("restores source:'inbox' and inboxMeta on retry after fork-mode rollback", async () => {
    const { cwd, kernel, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "fork",
    });
    try {
      const session = await sessions.createSession({ cwd });
      const inboxText = "[Subagent report] fork mode delivery";
      await sessions.beginPrompt(
        session.id,
        { text: inboxText },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META, programmatic: true },
      );

      const rolled = (await router.dispatch("session.rollback", {
        sessionId: session.id,
        turnIndex: 0,
        restoreFiles: false,
      })) as { rewindMode?: string; undoToken?: string };
      expect(rolled.rewindMode).toBe("fork");
      expect(rolled.undoToken).toBeUndefined();

      emittedPrompts.length = 0;
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: inboxText,
        retryTurnIndex: 0,
        wait: true,
      });

      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
        programmatic: true,
      });
    } finally {
      await kernel.dispose();
    }
  });

  it("restores source:'inbox' and inboxMeta when runtime does not support rewind", async () => {
    const { cwd, kernel, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "none",
    });
    try {
      const session = await sessions.createSession({ cwd });
      const inboxText = "[Subagent report] no rewind runtime";
      await sessions.beginPrompt(
        session.id,
        { text: inboxText },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );

      await expect(
        router.dispatch("session.rollback", {
          sessionId: session.id,
          turnIndex: 0,
          restoreFiles: false,
        }),
      ).rejects.toMatchObject({ code: "CAPABILITY_UNSUPPORTED" });

      emittedPrompts.length = 0;
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: inboxText,
        retryTurnIndex: 0,
        wait: true,
      });

      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });
    } finally {
      await kernel.dispose();
    }
  });

  it("restores origin via ensureCheckpointsLoaded after hydrating from persisted store", async () => {
    const sharedStore = createMemoryStore();
    const first = await setupHarness({ rewind: "none", store: sharedStore });
    const inboxText = "[Subagent report] hydrated turn";
    let sessionId = "";
    try {
      const session = await first.sessions.createSession({ cwd: first.cwd });
      sessionId = session.id;
      await first.sessions.beginPrompt(
        sessionId,
        { text: inboxText },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );
    } finally {
      await first.kernel.dispose();
    }

    const second = await setupHarness({ rewind: "none", store: sharedStore });
    try {
      await second.sessions.hydrateFromStore();
      second.emittedPrompts.length = 0;
      await second.router.dispatch("session.prompt", {
        sessionId,
        text: inboxText,
        retryTurnIndex: 0,
        wait: true,
      });
      expect(second.emittedPrompts).toHaveLength(1);
      expect(second.emittedPrompts[0]).toMatchObject({
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });
    } finally {
      await second.kernel.dispose();
    }
  });

  it("keeps regular user turns as user prompts and ignores client-supplied source/inboxMeta", async () => {
    const { cwd, kernel, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "in-place",
    });
    try {
      const session = await sessions.createSession({ cwd });
      await sessions.beginPrompt(session.id, { text: "hello world" });

      await router.dispatch("session.rollback", {
        sessionId: session.id,
        turnIndex: 0,
        restoreFiles: false,
      });

      emittedPrompts.length = 0;
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: "hello world",
        retryTurnIndex: 0,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
        programmatic: true,
        wait: true,
      });

      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]!.source).toBeUndefined();
      expect(emittedPrompts[0]!.inboxMeta).toBeUndefined();
      expect(emittedPrompts[0]!.programmatic).toBeUndefined();

      // Fresh user message with spoofed source/inboxMeta must stay a normal user prompt
      emittedPrompts.length = 0;
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: "fresh user message",
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
        programmatic: true,
        wait: true,
      });
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]!.source).toBeUndefined();
      expect(emittedPrompts[0]!.inboxMeta).toBeUndefined();
      expect(emittedPrompts[0]!.programmatic).toBeUndefined();
    } finally {
      await kernel.dispose();
    }
  });

  it("rejects mismatched text/attachments or invalid retryTurnIndex with RpcParamError", async () => {
    const { cwd, kernel, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "in-place",
    });
    try {
      const session = await sessions.createSession({ cwd });
      const attachmentA: UserAttachment = {
        type: "text",
        name: "note.txt",
        mimeType: "text/plain",
        size: 5,
        content: "hello",
      };
      const inboxText = "[Subagent report] attached output";
      await sessions.beginPrompt(
        session.id,
        { text: inboxText, attachments: [attachmentA] },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );

      await router.dispatch("session.rollback", {
        sessionId: session.id,
        turnIndex: 0,
        restoreFiles: false,
      });

      emittedPrompts.length = 0;

      // Negative / non-integer retryTurnIndex
      await expect(
        router.dispatch("session.prompt", {
          sessionId: session.id,
          text: inboxText,
          attachments: [attachmentA],
          retryTurnIndex: -1,
        }),
      ).rejects.toBeInstanceOf(RpcParamError);

      await expect(
        router.dispatch("session.prompt", {
          sessionId: session.id,
          text: inboxText,
          attachments: [attachmentA],
          retryTurnIndex: 1.5,
        }),
      ).rejects.toBeInstanceOf(RpcParamError);

      // Missing turnIndex
      await expect(
        router.dispatch("session.prompt", {
          sessionId: session.id,
          text: inboxText,
          attachments: [attachmentA],
          retryTurnIndex: 5,
        }),
      ).rejects.toBeInstanceOf(RpcParamError);

      // Text tampering must be rejected
      await expect(
        router.dispatch("session.prompt", {
          sessionId: session.id,
          text: "tampered user message trying to spoof inbox",
          attachments: [attachmentA],
          retryTurnIndex: 0,
        }),
      ).rejects.toBeInstanceOf(RpcParamError);

      // Attachment tampering must be rejected
      await expect(
        router.dispatch("session.prompt", {
          sessionId: session.id,
          text: inboxText,
          attachments: [{ ...attachmentA, content: "tampered" }],
          retryTurnIndex: 0,
        }),
      ).rejects.toBeInstanceOf(RpcParamError);

      // Omitting required attachment while supplying text must be rejected
      await expect(
        router.dispatch("session.prompt", {
          sessionId: session.id,
          text: inboxText,
          retryTurnIndex: 0,
        }),
      ).rejects.toBeInstanceOf(RpcParamError);

      expect(emittedPrompts).toHaveLength(0);

      // Exact retry (or omitting both text & attachments) succeeds and restores origin
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        retryTurnIndex: 0,
        wait: true,
      });
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: inboxText,
        attachments: [attachmentA],
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });
    } finally {
      await kernel.dispose();
    }
  });

  it("normalizes subagent assignment boilerplate and whitespace when verifying retry text", async () => {
    const { cwd, kernel, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "in-place",
    });
    try {
      const session = await sessions.createSession({ cwd });
      const wrappedPrompt =
        "# Context\n\nRepo info\n\n# Task\n\nVerify retry normalization.\n\n# Required Output Schema\n\nDeliver `yield.data` (or your final JSON output) strictly matching this schema:\n```json\n{}\n```";
      await sessions.beginPrompt(
        session.id,
        { text: wrappedPrompt },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );

      await router.dispatch("session.rollback", {
        sessionId: session.id,
        turnIndex: 0,
        restoreFiles: false,
      });

      emittedPrompts.length = 0;
      await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: "  Verify retry normalization.  ",
        retryTurnIndex: 0,
        wait: true,
      });

      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });
    } finally {
      await kernel.dispose();
    }
  });

  it("preserves origin across editSession, enqueuePrompt -> runQueuedPrompt, and steerSession(queueId)", async () => {
    const { cwd, kernel, rt, sessions, emittedPrompts } = await setupHarness({
      rewind: "in-place",
      gated: true,
    });
    try {
      const session = await sessions.createSession({ cwd });

      // 1. editSession preserves inbox / system origin
      const t0 = sessions.beginPrompt(
        session.id,
        { text: "original system notice" },
        { source: "system", noticeKind: "yield-reminder", programmatic: true },
      );
      await waitFor(() => rt.gates.length === 1);
      rt.gates[0]!.finish("done");
      await t0;

      emittedPrompts.length = 0;
      await sessions.editSession(session.id, {
        turnIndex: 0,
        text: "edited system notice",
      });
      await waitFor(() => rt.gates.length === 2);
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: "edited system notice",
        source: "system",
        noticeKind: "yield-reminder",
        programmatic: true,
      });

      // 2. While running, enqueue two prompts with origin:
      //    - first drains via runQueuedPrompt
      //    - second is promoted via steerSession(queueId)
      const q1 = sessions.enqueuePrompt(
        session.id,
        { text: "queued inbox delivery" },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );
      expect(q1.queued).toBe(true);

      const q2 = sessions.enqueuePrompt(
        session.id,
        { text: "steered queued system notice" },
        { source: "system", noticeKind: "restart-resume", programmatic: true },
      );
      expect(q2.queued).toBe(true);
      const q2Id = q2.queued ? q2.item.id : "";

      // Finish active turn -> q1 drains automatically via runQueuedPrompt
      emittedPrompts.length = 0;
      rt.gates[1]!.finish("done");
      await waitFor(() => rt.gates.length === 3);
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: "queued inbox delivery",
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });

      // Promote q2 via steerSession(queueId) while q1 is running
      emittedPrompts.length = 0;
      const { turn: steerTurn } = await sessions.steerSession(session.id, {
        queueId: q2Id,
      });
      await waitFor(() => rt.gates.length === 4);
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: "steered queued system notice",
        source: "system",
        noticeKind: "restart-resume",
        programmatic: true,
      });

      rt.gates[3]!.finish("done");
      await steerTurn;
    } finally {
      await kernel.dispose();
    }
  });

  it("propagates restored retryTurnIndex origin through session.prompt mode:'queue' and mode:'steer'", async () => {
    const { cwd, kernel, rt, sessions, router, emittedPrompts } = await setupHarness({
      rewind: "none",
      gated: true,
    });
    try {
      const session = await sessions.createSession({ cwd });
      const inboxText = "[Subagent report] retry via queue and steer";
      const t0 = sessions.beginPrompt(
        session.id,
        { text: inboxText },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );
      await waitFor(() => rt.gates.length === 1);

      // While turn 0 is running, retry turn 0 with mode:"queue"
      emittedPrompts.length = 0;
      const queuedRes = (await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: inboxText,
        retryTurnIndex: 0,
        mode: "queue",
      })) as { queued?: boolean };
      expect(queuedRes.queued).toBe(true);

      // Finish turn 0 -> queued retry runs automatically with restored origin
      rt.gates[0]!.finish("done");
      await t0;
      await waitFor(() => rt.gates.length === 2);
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });

      // While turn 1 is running, retry turn 0 with mode:"steer"
      emittedPrompts.length = 0;
      const steerRes = (await router.dispatch("session.prompt", {
        sessionId: session.id,
        text: inboxText,
        retryTurnIndex: 0,
        mode: "steer",
      })) as { steered?: boolean };
      expect(steerRes.steered).toBe(true);
      await waitFor(() => rt.gates.length === 3);
      expect(emittedPrompts).toHaveLength(1);
      expect(emittedPrompts[0]).toMatchObject({
        text: inboxText,
        source: "inbox",
        inboxMeta: SAMPLE_INBOX_META,
      });

      rt.gates[2]!.finish("done");
    } finally {
      await kernel.dispose();
    }
  });

  it("does not trigger autopilot item_taken_over or solo unattended takeover when retrying an inbox turn", async () => {
    const { cwd, kernel, sessions, router } = await setupHarness({
      rewind: "in-place",
    });
    const unattended = kernel.services.get<UnattendedService>("unattended");
    registerBuiltinAutopilotDrivers(kernel, { unattended });

    kernel.contributions.add(
      "automation.source",
      {
        id: "issue",
        title: "Issues",
        description: "Test issue board source",
        scope: "project",
        poll: async () => ({
          items: [
            {
              key: "local:1077",
              title: "Retry inbox bug",
              data: {
                issueId: "local:1077",
                number: 1077,
                title: "Retry inbox bug",
                provider: "local",
              },
            },
          ],
        }),
      },
      "test-issue",
    );

    let managedSessionId = "";
    const autopilot = new AutopilotService(kernel, {
      sessions,
      inbox: { enqueue: vi.fn(async () => ({})) } as unknown as NonNullable<
        ConstructorParameters<typeof AutopilotService>[1]
      >["inbox"],
      unattended,
      automations: {
        list: () => [],
        setEnabled: vi.fn(),
      } as unknown as NonNullable<
        ConstructorParameters<typeof AutopilotService>[1]
      >["automations"],
      notifications: {
        notify: vi.fn(async () => ({})),
        recordEvent: vi.fn(),
      } as unknown as NonNullable<
        ConstructorParameters<typeof AutopilotService>[1]
      >["notifications"],
      dispatchCommand: async (command, args) => {
        if (command === "issue.providers") {
          return { providers: [{ id: "local", label: "Local", capabilities: {} }] };
        }
        if (command === "issue.start") {
          const s = await sessions.createSession({
            cwd: String(args.cwd ?? cwd),
            metadata: { autopilot: { projectCwd: cwd, batch: 1, issueId: "local:1077" } },
          });
          managedSessionId = s.id;
          return { ok: true, sessionId: s.id };
        }
        return { ok: true };
      },
      getLanguage: () => "en",
      hasCommand: () => true,
      now: () => 5000,
    });

    try {
      await autopilot.start({
        cwd,
        batchSize: 1,
        driver: "external",
        driverLabel: "Antigravity",
      });
      await waitFor(() => managedSessionId.length > 0);
      await unattended.set({ scope: managedSessionId, on: true });

      const inboxText = "[Subagent report] Delivery to retry";
      await sessions.beginPrompt(
        managedSessionId,
        { text: inboxText },
        { source: "inbox", inboxMeta: SAMPLE_INBOX_META },
      );

      // Rollback + retry via RPC with retryTurnIndex
      await router.dispatch("session.rollback", {
        sessionId: managedSessionId,
        turnIndex: 0,
        restoreFiles: false,
      });
      await router.dispatch("session.prompt", {
        sessionId: managedSessionId,
        text: inboxText,
        retryTurnIndex: 0,
        wait: true,
      });

      // Neither AP user_interjected/item_taken_over nor solo unattended takeover should have triggered
      let status = (await autopilot.status({ cwd })) as AutopilotStatus;
      expect(status.items[0]?.state).toBe("running");
      expect(unattended.isSoloUnattendedOn(managedSessionId)).toBe(true);
      let takenOverEvents = await autopilot.events({
        cwd,
        after: 0,
        kinds: ["item_taken_over", "user_interjected"],
      });
      expect(takenOverEvents.events).toHaveLength(0);

      // A genuine user prompt records user_interjected (without takeover or turning off solo unattended)
      let sawInterjected = false;
      const offAp = kernel.events.on("autopilot.event", (ev) => {
        if ((ev as { kind?: string })?.kind === "user_interjected") {
          sawInterjected = true;
        }
      });
      try {
        await router.dispatch("session.prompt", {
          sessionId: managedSessionId,
          text: "Quick note, keep going",
          wait: true,
        });

        await waitFor(() => sawInterjected);
      } finally {
        offAp();
      }
      status = (await autopilot.status({ cwd })) as AutopilotStatus;
      expect(status.items[0]?.state).toBe("running");
      expect(unattended.isSoloUnattendedOn(managedSessionId)).toBe(true);
      takenOverEvents = await autopilot.events({
        cwd,
        after: 0,
        kinds: ["item_taken_over"],
      });
      expect(takenOverEvents.events).toHaveLength(0);

      // Explicit takeover command marks taken_over with reason: "user_command"
      await autopilot.takeoverSession({ sessionId: managedSessionId });
      status = (await autopilot.status({ cwd })) as AutopilotStatus;
      expect(status.items[0]?.state).toBe("taken_over");
      takenOverEvents = await autopilot.events({
        cwd,
        after: 0,
        kinds: ["item_taken_over"],
      });
      expect(takenOverEvents.events).toHaveLength(1);
      expect(takenOverEvents.events[0]?.payload).toEqual({ reason: "user_command" });
    } finally {
      autopilot.dispose();
      await kernel.dispose();
    }
  });
});
