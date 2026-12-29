import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  UserInput,
} from "@mira/runtime-api";
import type { Store, StoredEvent } from "@mira/store-api";
import type { AttentionChangedPayload } from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_CHANGED_TOPIC,
  AttentionService,
  MiraConfigStore,
  SessionService,
  type AgentService,
  type AutomationService,
  type UnattendedService,
} from "../src/index.ts";

function createMemoryStore(): Store {
  const kv = new Map<string, unknown>();
  const events: StoredEvent[] = [];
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
    async close() {},
  };
}

interface ControlledTurn {
  push: (event: RuntimeEvent) => void;
  end: () => void;
}

function createControlledRuntime(): {
  runtime: AgentRuntime;
  nextTurn: () => ControlledTurn;
} {
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: false,
    thinkingStream: true,
    approvalCallback: true,
    mcp: false,
    modelSwitching: true,
    modelProviders: false,
    costTracking: false,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["default", "auto", "turbo"],
  };
  let seq = 0;
  let activeQueue: RuntimeEvent[] = [];
  let notify: (() => void) | null = null;
  let done = false;

  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  const resetTurn = (): ControlledTurn => {
    activeQueue = [];
    notify = null;
    done = false;
    return {
      push(ev) {
        activeQueue.push(ev);
        wake();
      },
      end() {
        done = true;
        wake();
      },
    };
  };

  let current = resetTurn();

  const runtime: AgentRuntime = {
    id: "stub",
    capabilities: () => ({ ...caps }),
    async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
      const sessionId = `rt-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId },
        async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
          while (true) {
            while (activeQueue.length > 0) {
              yield activeQueue.shift()!;
            }
            if (done) return;
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
        },
        async abort() {
          done = true;
          wake();
        },
        async setModel() {},
        async setPermissionMode() {},
        async respond() {},
        async dispose() {
          done = true;
          wake();
        },
      };
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
    async listModels() {
      return [];
    },
    supportedApis: () => ["openai-completions"],
  };

  return {
    runtime,
    nextTurn: () => {
      current = resetTurn();
      return current;
    },
  };
}

interface CapturedNotification {
  readonly source: string;
  readonly title: string;
  readonly message: string;
  readonly level?: string;
  readonly externalOnly?: boolean;
  readonly systemEvent?: string;
  readonly attentionKind?: string;
  readonly attentionId?: string;
}

function createHarness(options: {
  readonly language?: "en" | "zh-CN";
  readonly agents?: ReadonlyArray<{
    readonly status: string;
    readonly lastActivityAt?: number;
    readonly stalled?: boolean;
  }>;
  readonly dir: string;
  readonly cwd: string;
}) {
  const kernel = createKernel();
  const store = createMemoryStore();
  const configPath = path.join(options.dir, "config.yml");
  const configStore = new MiraConfigStore(configPath);
  configStore.update((cur) => ({
    ...cur,
    language: options.language ?? "en",
    session: { ...cur.session, stallMinutes: 10 },
  }));

  const controlled = createControlledRuntime();
  const notified: CapturedNotification[] = [];
  const childAgents = {
    items: options.agents ? [...options.agents] : [],
  };

  kernel.services.register("runtime", controlled.runtime);
  kernel.services.register("store", store);
  kernel.services.register("mira.config.store", configStore);
  kernel.services.register(
    "notifications",
    {
      async notify(input: CapturedNotification) {
        notified.push(input);
      },
      async hydrateFromStore() {},
      listAlerts: () => [],
    },
    "core",
  );
  kernel.services.register(
    "agents",
    {
      listAgents: () => childAgents.items,
      countActiveSubagents: () =>
        childAgents.items.filter((a) => a.status === "running").length,
    },
    "core",
  );

  const sessions = new SessionService(kernel);
  const attention = new AttentionService({
    kernel,
    sessions,
    agents: {
      listAgents: () => [],
      dismiss: async () => ({ ok: true }),
    } as unknown as AgentService,
    automations: {
      list: () => [],
      listRuns: async () => [],
    } as unknown as AutomationService,
    unattended: {
      listBlockers: async () => [],
    } as unknown as UnattendedService,
  });

  const changed: AttentionChangedPayload[] = [];
  kernel.events.on<AttentionChangedPayload>(ATTENTION_CHANGED_TOPIC, (ev) => {
    changed.push(ev);
  });

  return {
    kernel,
    sessions,
    attention,
    configStore,
    notified,
    changed,
    childAgents,
    nextTurn: controlled.nextTurn,
    async dispose() {
      attention.dispose();
      await sessions.disposeAll();
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

describe("stalled root session attention", () => {
  const tempDirs: string[] = [];

  const makeDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "mira-stalled-att-"));
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    vi.useRealTimers();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("creates one localized item without duplicates, notifies once externally, clears on recovery, and reappears on the next stall after dismiss", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir, language: "en" });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      await h.sessions.updateSession(created.id, { title: "Build check" });
      const turn = h.nextTurn();
      const running = h.sessions.beginPrompt(created.id, { text: "run suite" });
      turn.push({ type: "tool.start", id: "t1", name: "bash", input: { command: "bun test" } });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "tool",
      );

      // First stall at +12m
      const tStall1 = t0 + 12 * 60_000;
      vi.setSystemTime(tStall1);
      expect(h.sessions.checkStalledSessions(tStall1)).toEqual([created.id]);

      // Repeated checks during the same stall emit no extra item or notification.
      vi.setSystemTime(tStall1 + 30_000);
      expect(h.sessions.checkStalledSessions(tStall1 + 30_000)).toEqual([]);
      expect(h.notified).toHaveLength(1);
      expect(h.notified[0]).toMatchObject({
        source: "session",
        externalOnly: true,
        attentionKind: "stalled",
        title: "Session may be stalled",
      });
      expect(h.notified[0]!.systemEvent).toBeUndefined();
      expect(h.notified[0]!.message).toContain("12 min");
      expect(h.notified[0]!.message).toContain("bash");
      // No mixed Chinese in English notification.
      expect(h.notified[0]!.title + h.notified[0]!.message).not.toMatch(/[\u4e00-\u9fff]/);

      await waitFor(() => h.changed.some((e) => e.added.some((i) => i.kind === "stalled")));
      const firstItems = await h.attention.list({ kind: "stalled" });
      expect(firstItems).toHaveLength(1);
      const firstItem = firstItems[0]!;
      expect(firstItem.id).toBe(h.notified[0]!.attentionId);
      expect(firstItem.sessionId).toBe(created.id);
      expect(firstItem.subject).toBe("bash");
      expect(firstItem.summary).toContain("12 min");
      expect(firstItem.summary).toContain("bash");
      expect(firstItem.actions).toEqual([
        {
          id: "stop",
          label: "Stop turn",
          command: "session.abort",
          params: { sessionId: created.id },
          destructive: true,
        },
        {
          id: "dismiss",
          label: "Dismiss",
          command: "attention.dismiss",
          params: { id: firstItem.id },
        },
      ]);

      // Batch dismiss refuses stalled items.
      const batch = await h.attention.dismissMany({ ids: [firstItem.id] });
      expect(batch.dismissedIds).toEqual([]);

      // Dismiss hides this stall while it stays stalled.
      await h.attention.dismiss(firstItem.id);
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);

      // Recovery clears the stall state; the next stall gets a new id and reappears.
      const tRecover = tStall1 + 60_000;
      vi.setSystemTime(tRecover);
      turn.push({ type: "text.delta", text: "still going" });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "tool",
      );

      // Switch to zh-CN and trigger a second stall.
      h.configStore.update((cur) => ({ ...cur, language: "zh-CN" }));
      const tStall2 = tRecover + 11 * 60_000;
      vi.setSystemTime(tStall2);
      expect(h.sessions.checkStalledSessions(tStall2)).toEqual([created.id]);

      const secondItems = await h.attention.refreshAndEmit();
      expect(secondItems?.added).toHaveLength(1);
      const secondItem = secondItems!.added[0]!;
      expect(secondItem.id).not.toBe(firstItem.id);
      expect(secondItem.title).toContain("会话已停滞");
      expect(secondItem.summary).toContain("11 分钟");
      expect(secondItem.summary).toContain("bash");
      expect(secondItem.actions[0]?.label).toBe("停止当前回合");
      expect(secondItem.actions[1]?.label).toBe("忽略");
      expect(h.notified[1]!.title).toBe("会话可能已停滞");
      expect(h.notified[1]!.message).toContain("11 分钟");

      // Progress event removes the active stall entry automatically.
      const tRecover2 = tStall2 + 10_000;
      vi.setSystemTime(tRecover2);
      turn.push({ type: "text.delta", text: "back!" });
      await waitFor(() =>
        h.changed.some((e) => e.removedIds.includes(secondItem.id)),
      );
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);

      turn.push({ type: "turn.end", reason: "done" });
      turn.end();
      await running;
    } finally {
      await h.dispose();
    }
  });

  it("removes the stalled item when the session is archived", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      await h.sessions.updateSession(created.id, { title: "Archive me" });
      const turn = h.nextTurn();
      const running = h.sessions.beginPrompt(created.id, { text: "work" });
      turn.push({ type: "thinking.delta", text: "hmm" });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
      );

      const tStall = t0 + 11 * 60_000;
      vi.setSystemTime(tStall);
      expect(h.sessions.checkStalledSessions(tStall)).toEqual([created.id]);
      const items = await h.attention.list({ kind: "stalled" });
      expect(items).toHaveLength(1);
      await h.attention.refreshAndEmit();

      await h.sessions.archiveSession(created.id);
      await waitFor(() =>
        h.changed.some((e) => e.removedIds.includes(items[0]!.id)),
      );
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);

      turn.end();
      await running.catch(() => {});
    } finally {
      await h.dispose();
    }
  });

  it("excludes pending approvals, progressing teammates, compaction, and host sleep from stall detection", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      await h.sessions.updateSession(created.id, { title: "Active lead" });
      const turn = h.nextTurn();
      const running = h.sessions.beginPrompt(created.id, { text: "coordinate" });
      turn.push({ type: "thinking.delta", text: "starting" });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
      );

      // 1. Sleep/wake via monitor tick: 20 minutes asleep does not count toward stallMinutes=10.
      expect(h.sessions.handleStallMonitorTick(t0)).toEqual([]);
      expect(h.sessions.handleStallMonitorTick(t0 + 30_000)).toEqual([]);
      const tWake = t0 + 20 * 60_000 + 30_000;
      vi.setSystemTime(tWake);
      expect(h.sessions.handleStallMonitorTick(tWake)).toEqual([]);
      // 9m30s total awake quiet time (30s before sleep + 9m after wake) -> still not stalled.
      const tAwake9m30 = tWake + 9 * 60_000;
      vi.setSystemTime(tAwake9m30);
      expect(h.sessions.handleStallMonitorTick(tAwake9m30)).toEqual([]);

      // 2. Active teammate making progress prevents parent stall.
      h.childAgents.items = [
        { status: "running", lastActivityAt: tAwake9m30, stalled: false },
      ];
      const tWithProgress = tAwake9m30 + 2 * 60_000;
      vi.setSystemTime(tWithProgress);
      expect(h.sessions.checkStalledSessions(tWithProgress)).toEqual([]);

      // 3. Compaction in progress pauses and resets the stall clock.
      let sawCompactionStart = false;
      let sawCompactionEnd = false;
      const unsubEvents = h.kernel.events.on<{ readonly event?: { readonly type?: string } }>(
        "session.event",
        (ev) => {
          if (ev?.event?.type === "compaction.start") sawCompactionStart = true;
          if (ev?.event?.type === "compaction.end") sawCompactionEnd = true;
        },
      );
      try {
        h.childAgents.items = [];
        turn.push({ type: "compaction.start" });
        await waitFor(() => sawCompactionStart);
        await new Promise((r) => setTimeout(r, 0));
        const tDuringCompact = tWithProgress + 12 * 60_000;
        vi.setSystemTime(tDuringCompact);
        expect(h.sessions.checkStalledSessions(tDuringCompact)).toEqual([]);
        turn.push({ type: "compaction.end" });
        await waitFor(() => sawCompactionEnd);
        await new Promise((r) => setTimeout(r, 0));

        // 4. Pending approval excludes stall.
        const tBeforeApproval = tDuringCompact + 1 * 60_000;
        vi.setSystemTime(tBeforeApproval);
        turn.push({
          type: "approval.request",
          id: "ap-1",
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo hi" } },
        });
        await waitFor(
          () => h.sessions.getSessionStatus(created.id).activity.state === "waiting_approval",
        );
        const tDuringApproval = tBeforeApproval + 15 * 60_000;
        vi.setSystemTime(tDuringApproval);
        expect(h.sessions.checkStalledSessions(tDuringApproval)).toEqual([]);

        // Resolve approval via tool.end; once quiet for >= 10m with no progressing teammate, it stalls.
        await h.sessions.respond(created.id, "ap-1", { kind: "allow", scope: "once" });
        turn.push({ type: "tool.end", id: "ap-1", output: "hi" });
        await waitFor(
          () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
        );
        const tStall = tDuringApproval + 11 * 60_000;
        vi.setSystemTime(tStall);
        expect(h.sessions.checkStalledSessions(tStall)).toEqual([created.id]);
      } finally {
        unsubEvents();
      }

      turn.push({ type: "turn.end", reason: "done" });
      turn.end();
      await running;
    } finally {
      await h.dispose();
    }
  });
});
