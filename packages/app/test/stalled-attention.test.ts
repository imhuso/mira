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
import type {
  AttentionChangedPayload,
  SecretaryConfigView,
  SecretaryDispatchReportedPayload,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENTION_CHANGED_TOPIC,
  AttentionService,
  MiraConfigStore,
  SessionService,
  type AgentService,
  type AutomationService,
  type NotificationService,
  type SessionInboxService,
  type UnattendedService,
} from "../src/index.ts";
import { DispatchService } from "../src/secretary/dispatch-service.ts";
import { ReportBridge } from "../src/secretary/report-bridge.ts";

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
  readonly stallMinutes?: number;
  readonly agents?: ReadonlyArray<{
    readonly status: string;
    readonly parentSessionId?: string;
    readonly childSessionId?: string;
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
    session: { ...cur.session, stallMinutes: options.stallMinutes ?? 10 },
  }));

  const controlled = createControlledRuntime();
  const notified: CapturedNotification[] = [];
  const childAgents: {
    items: Array<{
      readonly status: string;
      readonly parentSessionId?: string;
      readonly childSessionId?: string;
      readonly lastActivityAt?: number;
      readonly stalled?: boolean;
    }>;
  } = {
    items: options.agents ? [...options.agents] : [],
  };
  const heavyWaiting: {
    items: Array<{ readonly sessionId: string }>;
  } = { items: [] };

  kernel.services.register("runtime", controlled.runtime);
  kernel.services.register("store", store);
  kernel.services.register("mira.config.store", configStore);
  kernel.services.register(
    "heavyTasks",
    {
      snapshot: () => ({ waiting: heavyWaiting.items }),
    },
    "core",
  );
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
      listAgents: (query?: { readonly sessionId?: string }) =>
        childAgents.items.filter((a) =>
          query?.sessionId
            ? a.parentSessionId !== undefined
              ? a.parentSessionId === query.sessionId
              : true
            : true,
        ),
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
    heavyWaiting,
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

async function waitForEvent(
  kernel: ReturnType<typeof createKernel>,
  eventType: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timed out waiting for session event "${eventType}"`));
    }, 500);
    const off = kernel.events.on<{ readonly event?: { readonly type?: string } }>(
      "session.event",
      (ev) => {
        if (ev?.event?.type === eventType) {
          clearTimeout(timer);
          off();
          resolve();
        }
      },
    );
  });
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

      // Unarchiving after archive must not resurrect a stale stalled item.
      h.sessions.unarchiveSession(created.id);
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);

      turn.end();
      await running.catch(() => {});
    } finally {
      await h.dispose();
    }
  });

  it("stops the stalled turn via the abort action and removes the item", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      const turn = h.nextTurn();
      const running = h.sessions.beginPrompt(created.id, { text: "stuck" });
      turn.push({ type: "tool.start", id: "t1", name: "bash", input: { command: "hang" } });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "tool",
      );

      const tStall = t0 + 11 * 60_000;
      vi.setSystemTime(tStall);
      expect(h.sessions.checkStalledSessions(tStall)).toEqual([created.id]);
      const items = await h.attention.list({ kind: "stalled" });
      expect(items).toHaveLength(1);
      await h.attention.refreshAndEmit();

      const stop = items[0]!.actions.find((a) => a.id === "stop")!;
      expect(stop).toMatchObject({ command: "session.abort", destructive: true });
      await h.sessions.abort(String(stop.params.sessionId));
      await running.catch(() => {});

      await waitFor(() =>
        h.changed.some((e) => e.removedIds.includes(items[0]!.id)),
      );
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);
    } finally {
      await h.dispose();
    }
  });

  it("excludes pending approvals, progressing descendants, compaction, retry waits, and host sleep from stall detection", async () => {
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
      // 9m30s awake quiet time in real 30s ticks (30s before sleep + 9m after wake) -> still not stalled.
      let tTick = tWake;
      for (let i = 0; i < 18; i++) {
        tTick += 30_000;
        vi.setSystemTime(tTick);
        expect(h.sessions.handleStallMonitorTick(tTick)).toEqual([]);
      }

      // 2. Active descendant (grandchild) making progress prevents parent stall.
      h.childAgents.items = [
        {
          status: "waiting_approval",
          parentSessionId: "grand-parent-not-used",
          lastActivityAt: tTick,
          stalled: false,
        },
        {
          status: "running",
          parentSessionId: created.id,
          childSessionId: "child-1",
          lastActivityAt: t0,
          stalled: true,
        },
        {
          status: "running",
          parentSessionId: "child-1",
          childSessionId: "grandchild-1",
          lastActivityAt: tTick,
          stalled: false,
        },
      ];
      const tWithProgress = tTick + 2 * 60_000;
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

        // Resolve approval via tool.end; a stalled-only teammate must NOT mask parent stall.
        await h.sessions.respond(created.id, "ap-1", { kind: "allow", scope: "once" });
        turn.push({ type: "tool.end", id: "ap-1", output: "hi" });
        await waitFor(
          () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
        );
        h.childAgents.items = [
          {
            status: "running",
            parentSessionId: created.id,
            lastActivityAt: tDuringApproval + 10 * 60_000,
            stalled: true,
          },
        ];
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

  it.each([
    { untrustedOrigin: false, expected: ["allow_once", "allow_session", "deny"] },
    { untrustedOrigin: true, expected: ["allow_once", "deny"] },
  ])(
    "offers a session grant only where it takes effect (untrusted: $untrustedOrigin)",
    async ({ untrustedOrigin, expected }) => {
      const dir = makeDir();
      const h = createHarness({ dir, cwd: dir });
      try {
        const created = await h.sessions.createSession({
          cwd: dir,
          permissionMode: "default",
          ...(untrustedOrigin ? { metadata: { untrustedOrigin: true } } : {}),
        });
        const turn = h.nextTurn();
        const running = h.sessions.beginPrompt(created.id, { text: "run a command" });
        turn.push({
          type: "approval.request",
          id: "ap-grant",
          action: "bash",
          detail: { toolName: "bash", input: { command: "echo hi" } },
        });
        await waitFor(
          () => h.sessions.getSessionStatus(created.id).activity.state === "waiting_approval",
        );
        const items = await h.attention.list();
        const approval = items.find((item) => item.kind === "approval");
        expect(approval?.actions.map((action) => action.id)).toEqual(expected);

        await h.sessions.respond(created.id, "ap-grant", { kind: "deny" });
        turn.push({ type: "turn.end", reason: "done" });
        turn.end();
        await running;
      } finally {
        await h.dispose();
      }
    },
  );

  it("does not falsely stall on wake even with stallMinutes=1 or during rate-limit retry wait", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir, stallMinutes: 1 });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      const turn1 = h.nextTurn();
      const running1 = h.sessions.beginPrompt(created.id, { text: "short threshold" });
      turn1.push({ type: "thinking.delta", text: "working" });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
      );

      expect(h.sessions.handleStallMonitorTick(t0)).toEqual([]);
      expect(h.sessions.handleStallMonitorTick(t0 + 30_000)).toEqual([]);
      // Sleep for 20 minutes right after the 30s tick.
      const tWake = t0 + 20 * 60_000 + 30_000;
      vi.setSystemTime(tWake);
      expect(h.sessions.handleStallMonitorTick(tWake)).toEqual([]);
      // 30s awake before sleep + 15s awake after wake = 45s < 60s -> still not stalled.
      vi.setSystemTime(tWake + 15_000);
      expect(h.sessions.handleStallMonitorTick(tWake + 15_000)).toEqual([]);
      // 30s awake before sleep + 30s awake after wake = 60s -> stalls cleanly.
      vi.setSystemTime(tWake + 30_000);
      expect(h.sessions.handleStallMonitorTick(tWake + 30_000)).toEqual([created.id]);

      // Finish turn with a 429 rate-limit error to enter retry wait; must not stall while waiting.
      turn1.push({
        type: "turn.end",
        reason: "error",
        error: "429 Too Many Requests; retry after 120s",
      });
      turn1.end();
      await running1;
      await waitFor(() => h.sessions.hasPendingAutoContinuation(created.id));
      const tRetryWait = tWake + 4 * 60_000;
      vi.setSystemTime(tRetryWait);
      expect(h.sessions.checkStalledSessions(tRetryWait)).toEqual([]);
    } finally {
      await h.dispose();
    }
  });

  it("deduplicates secretary ReportBridge stalled alerts with SessionService", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir });
    const dispatch = new DispatchService({
      kernel: h.kernel,
      sessions: h.sessions,
      inbox: {} as unknown as SessionInboxService,
      automations: { list: () => [], listRuns: async () => [] } as unknown as AutomationService,
      notifications: {
        notify: async (input: CapturedNotification) => {
          h.notified.push(input);
        },
      } as unknown as NotificationService,
      listWorkspaces: async () => [],
      getConfig: () => ({}) as unknown as SecretaryConfigView,
      resolveTargetSecretarySessionId: async () => "sec-1",
      getProfileFilePath: () => path.join(dir, "PROFILE.md"),
      onStateChanged: () => {},
      clock: () => Date.now(),
    });
    const bridge = new ReportBridge({
      kernel: h.kernel,
      sessions: h.sessions,
      inbox: {} as unknown as SessionInboxService,
      unattended: { hasInFlightBackgroundWork: () => false } as unknown as UnattendedService,
      notifications: {
        notify: async (input: CapturedNotification) => {
          h.notified.push(input);
        },
      } as unknown as NotificationService,
      dispatch,
      resolveTargetSecretarySessionId: async () => "sec-1",
      stallPollIntervalMs: 0,
      clock: () => Date.now(),
    });
    const reported: SecretaryDispatchReportedPayload[] = [];
    const offReported = h.kernel.events.on<SecretaryDispatchReportedPayload>(
      "secretary.dispatch.reported",
      (ev) => reported.push(ev),
    );
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      await dispatch.getStore().upsertDispatch({
        sessionId: created.id,
        secretaryId: "default",
        origin: "dispatch",
        projectName: "demo",
        cwd: dir,
        goal: "Ship feature",
        status: "running",
        autoContinueCount: 0,
        maxContinues: 0,
        createdAt: t0,
        updatedAt: t0,
      });
      const turn = h.nextTurn();
      const running = h.sessions.beginPrompt(created.id, { text: "ship it" });
      turn.push({ type: "thinking.delta", text: "working" });
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
      );

      // Before SessionService marks the session stalled (e.g. during compaction/sleep),
      // ReportBridge must not emit a premature stalled notification.
      vi.setSystemTime(t0 + 12 * 60_000);
      await bridge.checkStalledDispatches();
      expect(reported).toHaveLength(0);
      expect(h.notified).toHaveLength(0);

      // Once SessionService marks it stalled: 1 external notice from SessionService,
      // 0 duplicate notices from ReportBridge, and secretary dispatch still reports stalled.
      expect(h.sessions.checkStalledSessions(t0 + 12 * 60_000)).toEqual([created.id]);
      await bridge.checkStalledDispatches();
      expect(h.notified).toHaveLength(1);
      expect(h.notified[0]?.source).toBe("session");
      expect(reported).toHaveLength(1);
      expect(reported[0]?.reportKind).toBe("stalled");
      expect((await dispatch.getStore().getDispatch(created.id))?.status).toBe("stalled");

      turn.end();
      await running.catch(() => {});
    } finally {
      offReported();
      bridge.dispose();
      await h.dispose();
    }
  });

  it("clears an active stalled item when a descendant resumes progress or enters waiting_approval without flapping", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      const turn = h.nextTurn();
      const sawThinking = waitForEvent(h.kernel, "thinking.delta");
      const running = h.sessions.beginPrompt(created.id, { text: "lead work" });
      turn.push({ type: "thinking.delta", text: "delegating" });
      await sawThinking;
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
      );

      // Initial stall at +11m.
      const tStall1 = t0 + 11 * 60_000;
      vi.setSystemTime(tStall1);
      expect(h.sessions.checkStalledSessions(tStall1)).toEqual([created.id]);
      expect(h.notified).toHaveLength(1);
      const firstItems = await h.attention.list({ kind: "stalled" });
      expect(firstItems).toHaveLength(1);
      const id1 = firstItems[0]!.id;
      await h.attention.refreshAndEmit();

      // Old progress (<= stalledAt) and stalled teammate (> stalledAt) must NOT clear stall or flap.
      h.childAgents.items = [
        {
          status: "running",
          parentSessionId: created.id,
          childSessionId: "child-1",
          lastActivityAt: tStall1,
          stalled: false,
        },
        {
          status: "running",
          parentSessionId: "child-1",
          childSessionId: "grandchild-1",
          lastActivityAt: tStall1 + 2 * 60_000,
          stalled: true,
        },
      ];
      vi.setSystemTime(tStall1 + 2 * 60_000);
      expect(h.sessions.checkStalledSessions(tStall1 + 2 * 60_000)).toEqual([]);
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(1);
      expect(h.notified).toHaveLength(1);

      // New progress from descendant after stalledAt clears the stalled item.
      const tProgress = tStall1 + 2 * 60_000;
      h.childAgents.items = [
        {
          status: "running",
          parentSessionId: created.id,
          childSessionId: "child-1",
          lastActivityAt: tProgress,
          stalled: false,
        },
      ];
      vi.setSystemTime(tProgress + 30_000);
      expect(h.sessions.checkStalledSessions(tProgress + 30_000)).toEqual([]);
      await waitFor(() => h.changed.some((e) => e.removedIds.includes(id1)));
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);
      expect(h.notified).toHaveLength(1);

      // Still un-stalled at +9m after descendant progress; stalls again as a NEW episode at +10m.
      vi.setSystemTime(tProgress + 9 * 60_000);
      expect(h.sessions.checkStalledSessions(tProgress + 9 * 60_000)).toEqual([]);
      const tStall2 = tProgress + 10 * 60_000;
      vi.setSystemTime(tStall2);
      expect(h.sessions.checkStalledSessions(tStall2)).toEqual([created.id]);
      expect(h.notified).toHaveLength(2);
      const secondItems = await h.attention.list({ kind: "stalled" });
      expect(secondItems).toHaveLength(1);
      const id2 = secondItems[0]!.id;
      expect(id2).not.toBe(id1);
      await h.attention.refreshAndEmit();

      // Grandchild entering waiting_approval clears the stalled item and keeps it suppressed.
      h.childAgents.items = [
        {
          status: "running",
          parentSessionId: created.id,
          childSessionId: "child-1",
          lastActivityAt: tProgress,
          stalled: false,
        },
        {
          status: "waiting_approval",
          parentSessionId: "child-1",
          childSessionId: "grandchild-1",
          lastActivityAt: tStall2 + 60_000,
          stalled: false,
        },
      ];
      const tApproval = tStall2 + 60_000;
      vi.setSystemTime(tApproval);
      expect(h.sessions.checkStalledSessions(tApproval)).toEqual([]);
      await waitFor(() => h.changed.some((e) => e.removedIds.includes(id2)));
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);
      expect(h.notified).toHaveLength(2);

      // While still waiting approval 15m later, stays clear.
      vi.setSystemTime(tApproval + 15 * 60_000);
      expect(h.sessions.checkStalledSessions(tApproval + 15 * 60_000)).toEqual([]);
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);

      // Approval ends; after another full quiet threshold it stalls as a third distinct episode.
      const tAfterApproval = tApproval + 15 * 60_000;
      h.childAgents.items = [
        {
          status: "running",
          parentSessionId: created.id,
          childSessionId: "child-1",
          lastActivityAt: tAfterApproval,
          stalled: false,
        },
      ];
      vi.setSystemTime(tAfterApproval + 9 * 60_000);
      expect(h.sessions.checkStalledSessions(tAfterApproval + 9 * 60_000)).toEqual([]);
      const tStall3 = tAfterApproval + 10 * 60_000;
      vi.setSystemTime(tStall3);
      expect(h.sessions.checkStalledSessions(tStall3)).toEqual([created.id]);
      const thirdItems = await h.attention.list({ kind: "stalled" });
      expect(thirdItems).toHaveLength(1);
      expect(thirdItems[0]!.id).not.toBe(id2);
      expect(h.notified).toHaveLength(3);

      turn.end();
      await running.catch(() => {});
    } finally {
      await h.dispose();
    }
  });

  it("excludes and clears stalled state while a descendant teammate waits for a heavy-task slot", async () => {
    const t0 = Date.parse("2026-12-29T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const dir = makeDir();
    const h = createHarness({ dir, cwd: dir });
    try {
      const created = await h.sessions.createSession({ cwd: dir });
      const turn = h.nextTurn();
      const sawThinking = waitForEvent(h.kernel, "thinking.delta");
      const running = h.sessions.beginPrompt(created.id, { text: "run heavy build" });
      turn.push({ type: "thinking.delta", text: "waiting for teammate" });
      await sawThinking;
      await waitFor(
        () => h.sessions.getSessionStatus(created.id).activity.state === "thinking",
      );

      // Descendant teammate's lastActivityAt stays frozen at t0 while waiting on a heavy slot.
      h.childAgents.items = [
        {
          status: "running",
          parentSessionId: created.id,
          childSessionId: "child-1",
          lastActivityAt: t0,
          stalled: false,
        },
        {
          status: "running",
          parentSessionId: "child-1",
          childSessionId: "grandchild-1",
          lastActivityAt: t0,
          stalled: false,
        },
      ];
      h.heavyWaiting.items = [{ sessionId: "grandchild-1" }];

      // 15 minutes pass while grandchild waits for a heavy slot -> NOT stalled.
      const tDuringWait = t0 + 15 * 60_000;
      vi.setSystemTime(tDuringWait);
      expect(h.sessions.checkStalledSessions(tDuringWait)).toEqual([]);
      expect(await h.attention.list({ kind: "stalled" })).toHaveLength(0);

      // Slot frees -> wait ends; 5m later still NOT stalled because clock restarted at tDuringWait.
      h.heavyWaiting.items = [];
      const tAfterWaitShort = tDuringWait + 5 * 60_000;
      vi.setSystemTime(tAfterWaitShort);
      expect(h.sessions.checkStalledSessions(tAfterWaitShort)).toEqual([]);

      // 11m after wait ended -> stalls cleanly.
      const tStall = tDuringWait + 11 * 60_000;
      vi.setSystemTime(tStall);
      expect(h.sessions.checkStalledSessions(tStall)).toEqual([created.id]);
      const items = await h.attention.list({ kind: "stalled" });
      expect(items).toHaveLength(1);
      await h.attention.refreshAndEmit();

      // Entering heavy-task wait again clears the stale stalled item.
      const tRewait = tStall + 60_000;
      h.heavyWaiting.items = [{ sessionId: "grandchild-1" }];
      vi.setSystemTime(tRewait);
      expect(h.sessions.checkStalledSessions(tRewait)).toEqual([]);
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
});
