/** Restarts of the group intake on a real SQLite file, with mock runtime and channels in-process. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
  RemoteControlService,
  SessionService,
} from "@mira/app";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import { createSqliteStore } from "@mira/store-sqlite";
import {
  CHANNEL_CONTRIBUTION_POINT,
  CHANNEL_INTAKE_CONTRIBUTION_POINT,
  SECRETARY_CONTRIBUTION_POINT,
  type ChannelInboundEvent,
  type ChannelIntakeProvider,
  type ChannelProvider,
  type RemoteControlPendingBindView,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";

type TextEvent = Extract<ChannelInboundEvent, { kind: "text" }>;

const LEDGER_KEY = "remote_control:intake_requests_v1";
const INTERRUPTED = "⚠️ 已中断，请重新发送";
const OWNER = { senderId: "owner1", senderKey: "user:owner1", senderName: "Owner" };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createChannel(id: string, options: { editText: boolean; connected: boolean }) {
  const subs = new Set<(ev: ChannelInboundEvent) => void | Promise<void>>();
  const sent: Array<{ text: string; messageId: string; replyTo?: string }> = [];
  const edits: Array<{ messageId: string; text: string }> = [];
  const connection = { up: options.connected };
  const provider: ChannelProvider = {
    id,
    name: id,
    caps: { buttons: true, proactive: true },
    status: () => ({
      state: connection.up ? "connected" : "connecting",
      pushReachable: connection.up,
      updatedAt: Date.now(),
    }),
    async send(msg) {
      const messageId = `${id}-${sent.length + 1}`;
      sent.push({ text: msg.text, messageId, ...(msg.replyTo ? { replyTo: msg.replyTo } : {}) });
      return { ok: true, messageId, target: msg.target ?? "default" };
    },
    sendCard: async (target) => ({ ok: true, messageId: "card", target }),
    editCard: async () => ({ ok: true }),
    async editText(_target, messageId, text) {
      if (!options.editText) return { ok: false };
      edits.push({ messageId, text });
      return { ok: true };
    },
    onInbound(handler) {
      subs.add(handler);
      return () => subs.delete(handler);
    },
  };
  return {
    provider,
    sent,
    edits,
    connection,
    async emit(ev: Partial<TextEvent>) {
      const full: TextEvent = {
        kind: "text",
        timestamp: Date.now(),
        peerId: "-1001",
        chatType: "group",
        text: "",
        ...ev,
        channelId: id,
      };
      for (const handler of subs) await handler(full);
    },
  };
}

interface StartOptions {
  readonly restart?: boolean;
  readonly editText?: boolean;
  readonly connected?: boolean;
  readonly intake?: boolean;
}

/** Runs the service on `dir`; its turns never finish on their own. */
async function start(dir: string, options: StartOptions = {}) {
  const store = createSqliteStore({ filename: path.join(dir, "state.sqlite") });
  const prompts: string[] = [];
  const runtime: AgentRuntime = {
    id: "mock-pi",
    supportedApis: () => [],
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: true,
      listModels: false,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    listModels: async () => [],
    resumeSession: (_ref, opts) => runtime.createSession({ cwd: dir, ...opts }),
    async createSession() {
      let abort = () => {};
      const aborted = new Promise<void>((resolve) => {
        abort = resolve;
      });
      return {
        ref: { runtimeId: "mock-pi", sessionId: `rt_${prompts.length + 1}` },
        async *prompt(input) {
          prompts.push(input.text ?? "");
          await aborted;
          yield { type: "turn.end", reason: "done" };
        },
        async respond() {},
        abort: async () => abort(),
        async setModel() {},
        dispose: async () => abort(),
      };
    },
  };
  const features = { editText: options.editText ?? true, connected: options.connected ?? true };
  const owner = createChannel("owner-bot", { editText: true, connected: true });
  const group = createChannel("intake-bot", features);
  const intake: ChannelIntakeProvider = {
    id: "fake-intake",
    channelIds: ["intake-bot"],
    systemPrompt: "Handle external group requests.",
    submitTool: { name: "intake_submit", description: "Submit proposal." },
    onInbound: (ev) => (ev.addressed ? { action: "intake" } : { action: "ignore" }),
  };

  const kernel = createKernel();
  kernel.contributions.add(RUNTIME_POINT, runtime, "runtime-mock-pi");
  kernel.contributions.add(CHANNEL_CONTRIBUTION_POINT, owner.provider, "plugin-owner");
  kernel.contributions.add(CHANNEL_CONTRIBUTION_POINT, group.provider, "plugin-intake");
  kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "secretary");
  if (options.intake !== false) {
    kernel.contributions.add(CHANNEL_INTAKE_CONTRIBUTION_POINT, intake, intake.id);
  }
  kernel.services.register("runtime", runtime);
  kernel.services.register("store", store);

  const configStore = new MiraConfigStore(path.join(dir, "config.yml"));
  if (!options.restart) {
    configStore.update((cur) => ({
      ...cur,
      language: "zh-CN",
      modelRoles: { ...cur.modelRoles, default: { model: "mock/swe-mock" } },
    }));
  }
  const models = new ModelService(kernel, {
    configStore,
    secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
  });
  const model = { provider: "mock", id: "swe-mock" };
  Object.assign(models, {
    assertModelAvailable: async () => {},
    recordRecentModel: () => {},
    resolveDefaultModel: async () => model,
    getTiers: async () => [{ tier: "default", available: true, model }],
    listModels: async () => [model],
  });
  const router = new CoreRpcRouter(kernel, new SessionService(kernel), models, undefined, {
    headless: true,
  });
  // The router builds the service itself, so test timeouts can only be set on its private deps.
  const internals = kernel.services.get<RemoteControlService>("remoteControl") as unknown as {
    readonly deps: object;
  };
  Object.assign(internals.deps, {
    intakeTimeouts: { recoveryRetryMs: 10, recoveryGraceMs: 60 },
  });
  await router.waitForHydration();

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await router.dispose();
    await kernel.dispose();
    await store.close();
  };
  cleanups.push(stop);

  const bindGroup = async (peerId: string) => {
    const { command } = (await router.dispatch("remoteControl.bind", {
      channel: "intake-bot",
    })) as RemoteControlPendingBindView;
    await group.emit({ ...OWNER, peerId, text: command!, messageId: `bind${peerId}` });
  };
  if (!options.restart) {
    await router.dispatch("secretary.set", { model: "mock/swe-mock", maxGoalContinues: 0 });
    const { command } = (await router.dispatch("remoteControl.bind", {
      channel: "owner-bot",
    })) as RemoteControlPendingBindView;
    await owner.emit({ ...OWNER, peerId: "owner-dm", chatType: "private", text: command! });
    await bindGroup("-1001");
  }
  return {
    router,
    group,
    prompts,
    stop,
    bindGroup,
    ledger: async () =>
      (await store.kv.get<{ seen: string[]; open: Array<{ placeholderId?: string }> }>(
        LEDGER_KEY,
      )) ?? { seen: [], open: [] },
    says: (sender: string, messageId: string, text: string) =>
      group.emit({
        senderId: sender,
        senderKey: `user:${sender}`,
        senderName: sender,
        addressed: true,
        messageId,
        text,
      }),
  };
}

type App = Awaited<ReturnType<typeof start>>;

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-intake-recovery-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** What a process killed right now leaves on disk. */
function crash(dir: string): string {
  const copy = tempDir();
  for (const name of ["state.sqlite", "state.sqlite-wal", "config.yml"]) {
    const from = path.join(dir, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(copy, name));
  }
  return copy;
}

/** One running and one waiting request, both with a stored placeholder. */
async function withUnfinishedRequests(dir: string): Promise<App> {
  const app = await start(dir);
  void app.says("alice", "r1", "RUNNING_Q");
  await vi.waitFor(() => expect(app.prompts).toHaveLength(1));
  void app.says("bob", "r2", "QUEUED_Q");
  await vi.waitFor(async () => {
    const { open } = await app.ledger();
    expect(open.map((r) => typeof r.placeholderId)).toEqual(["string", "string"]);
  });
  return app;
}

describe("restart with unfinished group requests", () => {
  it.each(["crash", "normal stop"])(
    "after a %s, marks running and waiting requests as interrupted once and reruns nothing",
    async (mode) => {
      let dir = tempDir();
      const first = await withUnfinishedRequests(dir);
      const { open } = await first.ledger();
      expect(JSON.stringify(await first.ledger())).not.toMatch(/RUNNING_Q|QUEUED_Q/);
      if (mode === "crash") dir = crash(dir);
      else await first.stop();

      const second = await start(dir, { restart: true });
      await vi.waitFor(() => expect(second.group.edits).toHaveLength(2));
      expect(second.group.edits).toEqual(
        open.map((r) => ({ messageId: r.placeholderId, text: INTERRUPTED })),
      );
      expect((await second.ledger()).open).toEqual([]);

      // Redelivered originals are ignored; a new message is the first thing the model sees.
      await second.says("alice", "r1", "RUNNING_Q");
      await second.says("bob", "r2", "QUEUED_Q");
      void second.says("alice", "r3", "RESENT_Q");
      await vi.waitFor(() => expect(second.prompts).toHaveLength(1));
      expect(second.prompts[0]).toContain("RESENT_Q");
      expect(second.group.edits.filter((m) => m.text === INTERRUPTED)).toHaveLength(2);
    },
  );

  it("does not repeat the notice after another restart", async () => {
    const dir = tempDir();
    await (await withUnfinishedRequests(dir)).stop();
    const second = await start(dir, { restart: true });
    await vi.waitFor(() => expect(second.group.edits).toHaveLength(2));
    await second.stop();
    const third = await start(dir, { restart: true });
    expect((await third.ledger()).open).toEqual([]);
    expect([...third.group.edits, ...third.group.sent]).toEqual([]);
  });

  it("replies to the original messages when the placeholders cannot be edited", async () => {
    const dir = tempDir();
    await (await withUnfinishedRequests(dir)).stop();
    const second = await start(dir, { restart: true, editText: false });
    await vi.waitFor(() => expect(second.group.sent).toHaveLength(2));
    expect(second.group.sent.map(({ text, replyTo }) => ({ text, replyTo }))).toEqual([
      { text: INTERRUPTED, replyTo: "r1" },
      { text: INTERRUPTED, replyTo: "r2" },
    ]);
  });

  it("waits until the channel is connected", async () => {
    const dir = tempDir();
    await (await withUnfinishedRequests(dir)).stop();
    const second = await start(dir, { restart: true, connected: false });
    // Longer than the grace period: a slow connection must not lose the notice.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(second.group.edits).toEqual([]);
    expect((await second.ledger()).open).toHaveLength(2);
    second.group.connection.up = true;
    await vi.waitFor(() => expect(second.group.edits).toHaveLength(2));
  });

  it.each(["unbound", "bound to another chat"])(
    "stays silent when the channel was %s before the restart",
    async (change) => {
      const dir = tempDir();
      const first = await withUnfinishedRequests(dir);
      await first.router.dispatch("remoteControl.unbind", { channel: "intake-bot" });
      if (change !== "unbound") await first.bindGroup("-2002");
      await first.stop();
      const second = await start(dir, { restart: true });
      await vi.waitFor(async () => expect((await second.ledger()).open).toEqual([]));
      expect([...second.group.edits, ...second.group.sent]).toEqual([]);
    },
  );

  it("only clears the records when the intake plugin is disabled", async () => {
    const dir = tempDir();
    await (await withUnfinishedRequests(dir)).stop();
    const second = await start(dir, { restart: true, intake: false });
    await vi.waitFor(async () => expect((await second.ledger()).open).toEqual([]));
    expect([...second.group.edits, ...second.group.sent]).toEqual([]);
    await second.stop();
    const third = await start(dir, { restart: true });
    expect([...third.group.edits, ...third.group.sent]).toEqual([]);
  });
});
