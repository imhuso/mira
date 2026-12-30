import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  RuntimeSession,
} from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import {
  CHANNEL_CONTRIBUTION_POINT,
  CHANNEL_INTAKE_CONTRIBUTION_POINT,
  type ChannelActionCard,
  type ChannelInboundEvent,
  type ChannelIntakeInboundEvent,
  type ChannelProvider,
  type RemoteControlPendingBindView,
  type RemoteControlStatusView,
  SECRETARY_CONTRIBUTION_POINT,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  createSecretService,
  InMemorySecretBackend,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../src/index.ts";
import { InMemorySecretaryStore } from "../src/secretary/memory-store-fallback.ts";

const GROUP = "-1001";
const OWNER = "42";
const BINDINGS_KEY = "remote_control:bindings_v1";

type TextEvent = Omit<Extract<ChannelInboundEvent, { kind: "text" }>, "channelId" | "kind">;

interface StoredBinding {
  readonly peerId: string;
  readonly chatType?: string;
  readonly threadId?: string;
  readonly ownerSenderKeys?: readonly string[];
}

function createTestStore(): Store {
  const kv = new Map<string, unknown>();
  return {
    kv: {
      get: async <T = unknown>(key: string) => kv.get(key) as T | undefined,
      set: async (key, value) => {
        kv.set(key, structuredClone(value));
      },
      delete: async (key) => kv.delete(key),
      list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(),
    },
    events: {
      append: async (ev) => ({
        ...ev,
        seq: 1,
        id: ev.id ?? "ev",
        timestamp: ev.timestamp ?? Date.now(),
      }),
      read: async () => [],
      deleteFromSeq: async () => 0,
    },
    secretary: new InMemorySecretaryStore(),
    async close() {},
  } as Store;
}

interface SentCard {
  readonly target: string;
  readonly card: ChannelActionCard;
  readonly messageId: string;
}

interface Channel {
  readonly provider: ChannelProvider;
  readonly texts: Array<{ target?: string; text: string }>;
  readonly cards: SentCard[];
  readonly topicSyncs: string[];
  readonly pendingCalls: Array<{ readonly expiresAt: number } | undefined>;
  emit(event: ChannelInboundEvent): Promise<void>;
  say(text: string, overrides?: Partial<TextEvent>): Promise<void>;
  press(sent: SentCard, senderKey: string): Promise<void>;
}

function createChannel(
  id: string,
  options: { groupBinding?: boolean; username?: string } = {},
): Channel {
  const handlers = new Set<(ev: ChannelInboundEvent) => void | Promise<void>>();
  const texts: Channel["texts"] = [];
  const cards: SentCard[] = [];
  const topicSyncs: string[] = [];
  const pendingCalls: Channel["pendingCalls"] = [];
  let seq = 100;
  const provider: ChannelProvider = {
    id,
    name: id,
    caps: { buttons: true, proactive: true },
    status: () => ({ state: "connected", pushReachable: true, updatedAt: Date.now() }),
    async send(msg) {
      texts.push({ target: msg.target, text: msg.text });
      return { ok: true, messageId: String(++seq), target: msg.target };
    },
    async sendCard(target, card) {
      const messageId = String(++seq);
      cards.push({ target, card, messageId });
      return { ok: true, messageId, target };
    },
    async editCard() {
      return { ok: true };
    },
    async topics() {
      return { mode: "topics", lanes: [] };
    },
    async syncTopics(target) {
      topicSyncs.push(target);
      return { mode: "topics", lanes: [] };
    },
    onInbound(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    ...(options.groupBinding === false
      ? {}
      : {
          groupBinding: {
            command: (code: string) =>
              options.username ? `/bind@${options.username} ${code}` : undefined,
            pendingChanged: (pending?: { readonly expiresAt: number }) => {
              pendingCalls.push(pending);
            },
          },
        }),
  };
  const emit = async (event: ChannelInboundEvent) => {
    for (const handler of handlers) await handler(event);
  };
  return {
    provider,
    texts,
    cards,
    topicSyncs,
    pendingCalls,
    emit,
    say: (text, overrides = {}) =>
      emit({
        kind: "text",
        channelId: id,
        peerId: GROUP,
        chatType: "group",
        senderId: OWNER,
        senderKey: `user:${overrides.senderId ?? OWNER}`,
        senderName: "@owner",
        messageId: String(++seq),
        text,
        timestamp: Date.now(),
        ...overrides,
      }),
    press: (sent, senderKey) =>
      emit({
        kind: "action",
        channelId: id,
        peerId: GROUP,
        senderId: senderKey.replace(/^.*:/, ""),
        senderKey,
        cardId: sent.card.id,
        actionId: "allow_once",
        messageRef: sent.messageId,
        callbackId: `cb_${++seq}`,
        timestamp: Date.now(),
      }),
  };
}

/** Holds `edit` turns until the approval is answered; anything else completes at once. */
function createApprovalRuntime(): AgentRuntime {
  let seq = 0;
  return {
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
    async resumeSession(_ref, opts) {
      return this.createSession({ cwd: opts?.cwd ?? "/", ...opts });
    },
    async createSession(): Promise<RuntimeSession> {
      const waiting = new Map<ApprovalRequestId, (d: Decision) => void>();
      return {
        ref: { runtimeId: "mock-pi", sessionId: `rt_${++seq}` },
        async *prompt(input) {
          if (input.text === "NEEDS_APPROVAL") {
            const id = `req_${++seq}` as ApprovalRequestId;
            const decision = new Promise<Decision>((resolve) => waiting.set(id, resolve));
            yield { type: "approval.request", id, action: "edit", detail: { command: "edit a.ts" } };
            yield { type: "text.delta", text: (await decision).kind };
          } else {
            yield { type: "text.delta", text: "ok" };
          }
          yield { type: "turn.end", reason: "done" };
        },
        async respond(id, decision) {
          waiting.get(id)?.(decision);
        },
        async abort() {
          for (const resolve of waiting.values()) resolve({ kind: "deny" } as Decision);
        },
        async setModel() {},
        async dispose() {},
      };
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createApp(channels: readonly Channel[], takenOver: readonly string[] = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-group-bind-"));
  const projDir = path.join(home, "demo");
  fs.mkdirSync(projDir);
  const store = createTestStore();
  const kernel = createKernel();
  const runtime = createApprovalRuntime();
  const intakeEvents: ChannelIntakeInboundEvent[] = [];
  kernel.contributions.add(RUNTIME_POINT, runtime, "runtime-mock-pi");
  for (const { provider } of channels) {
    kernel.contributions.add(CHANNEL_CONTRIBUTION_POINT, provider, `plugin-${provider.id}`);
  }
  kernel.contributions.add(SECRETARY_CONTRIBUTION_POINT, { id: "secretary" }, "secretary");
  if (takenOver.length > 0) {
    kernel.contributions.add(
      CHANNEL_INTAKE_CONTRIBUTION_POINT,
      {
        id: "fake-intake",
        channelIds: takenOver,
        systemPrompt: "intake",
        submitTool: { name: "intake_submit", label: "Submit", description: "Submit" },
        onInbound: (ev: ChannelIntakeInboundEvent) => {
          intakeEvents.push(ev);
          return { action: "ignore" };
        },
      },
      "fake-intake",
    );
  }
  kernel.services.register("runtime", runtime);
  kernel.services.register("store", store);
  const configStore = new MiraConfigStore(path.join(home, "config.yml"));
  configStore.update((cur) => ({ ...cur, language: "en" }));
  const models = new ModelService(kernel, {
    configStore,
    secrets: createSecretService({ backend: new InMemorySecretBackend(), env: {} }),
  });
  Object.assign(models, {
    assertModelAvailable: async () => {},
    recordRecentModel: () => {},
    resolveDefaultModel: async () => ({ provider: "mock", id: "swe-mock" }),
  });
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, models, undefined, { headless: true });
  await router.waitForHydration();
  await router.dispatch("workspace.add", { path: projDir, name: "demo" });
  cleanups.push(async () => {
    await router.dispose();
    await kernel.dispose();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const audits = async () =>
    (await router.dispatch("secretary.audit", { limit: 200 })) as Array<{
      action: string;
      status: string;
    }>;
  return {
    router,
    intakeEvents,
    audits,
    bind: async (channel: string) => {
      const view = (await router.dispatch("remoteControl.bind", {
        channel,
      })) as RemoteControlPendingBindView;
      return { view, code: view.code! };
    },
    stored: async (channel: string) =>
      (await store.kv.get<Record<string, StoredBinding>>(BINDINGS_KEY))?.[channel],
    status: async (channel: string) =>
      ((await router.dispatch("remoteControl.status", {})) as RemoteControlStatusView).channels.find(
        (c) => c.channelId === channel,
      ),
    startApproval: async () => {
      const session = (await router.dispatch("session.create", {
        cwd: projDir,
        title: "work",
        model: { provider: "mock", id: "swe-mock" },
        permissionMode: "review",
      })) as { id: string };
      let settled = false;
      const turn = sessions.prompt(session.id, { text: "NEEDS_APPROVAL" }).finally(() => {
        settled = true;
      });
      return { turn, isSettled: () => settled };
    },
  };
}

describe("group binding", () => {
  it("offers groupCommand only when the channel supports group binding and knows its username", async () => {
    const named = createChannel("named", { username: "mira_bot" });
    const unnamed = createChannel("unnamed");
    const privateOnly = createChannel("private-only", { groupBinding: false });
    const app = await createApp([named, unnamed, privateOnly]);

    const { view } = await app.bind("named");
    expect(view.groupCommand).toBe(`/bind@mira_bot ${view.code}`);
    expect(view.command).toBe(`/start ${view.code}`);
    expect(named.pendingCalls.at(-1)).toEqual({ expiresAt: view.expiresAt });
    for (const id of ["unnamed", "private-only"]) {
      const { view: other } = await app.bind(id);
      expect(other).not.toHaveProperty("groupCommand");
      expect(other.command).toBe(`/start ${other.code}`);
    }
  });

  it("binds the group, topic and sender as owner, and a code works only once", async () => {
    const im = createChannel("im", { username: "mira_bot" });
    const app = await createApp([im]);
    const { view } = await app.bind("im");

    await im.say(view.groupCommand!, { threadId: "7" });
    expect(await app.stored("im")).toMatchObject({
      peerId: GROUP,
      chatType: "group",
      threadId: "7",
      ownerSenderKeys: [`user:${OWNER}`],
    });
    expect((await app.status("im"))?.chatType).toBe("group");
    expect(im.pendingCalls.at(-1)).toBeUndefined();
    expect(im.texts.at(-1)?.target).toBe(GROUP);

    await im.say(view.groupCommand!, { peerId: "-2002", senderId: "666" });
    expect((await app.stored("im"))?.peerId).toBe(GROUP);
  });

  it("rejects expired codes and codes issued for another channel", async () => {
    const a = createChannel("chan-a");
    const b = createChannel("chan-b");
    const app = await createApp([a, b]);
    const { view, code } = await app.bind("chan-a");
    await app.bind("chan-b");

    await b.say(`/bind ${code}`);
    expect(await app.stored("chan-b")).toBeUndefined();

    vi.spyOn(Date, "now").mockReturnValue(view.expiresAt);
    await a.say(`/bind ${code}`);
    expect(await app.stored("chan-a")).toBeUndefined();
    expect([...a.texts, ...b.texts]).toHaveLength(0);
  });

  it.each<[string, Partial<TextEvent>]>([
    ["a forwarded message", { forwarded: true }],
    ["a bot", { senderIsBot: true }],
    ["a channel identity", { senderKey: "channel:-900" }],
    ["a sender without an id", { senderId: undefined, senderKey: undefined }],
  ])("refuses %s silently and keeps the code usable", async (_name, overrides) => {
    const im = createChannel("im");
    const app = await createApp([im]);
    const { code } = await app.bind("im");

    await im.say(`/bind ${code}`, overrides);
    expect(await app.stored("im")).toBeUndefined();
    expect(im.texts).toHaveLength(0);

    await im.say(`/bind ${code}`);
    expect((await app.stored("im"))?.ownerSenderKeys).toEqual([`user:${OWNER}`]);
  });

  it("hints an anonymous admin once per minute only for a valid code, without using it up", async () => {
    const im = createChannel("im");
    const app = await createApp([im]);
    const { code } = await app.bind("im");
    const anonymous = { senderId: "1087968824", senderKey: `anon-admin:${GROUP}` };

    await im.say("/bind RC-00000000", anonymous);
    expect(im.texts).toHaveLength(0);

    await im.say(`/bind ${code}`, anonymous);
    await im.say(`/bind ${code}`, anonymous);
    expect(im.texts).toHaveLength(1);
    expect(im.texts[0]).toMatchObject({
      target: GROUP,
      text: expect.stringContaining("anonymous admin"),
    });
    expect(await app.stored("im")).toBeUndefined();

    await im.say(`/bind ${code}`);
    expect((await app.stored("im"))?.peerId).toBe(GROUP);
  });

  it("locks a sender out after five wrong codes without replying, and leaves others unaffected", async () => {
    const im = createChannel("im");
    const app = await createApp([im]);
    const { code } = await app.bind("im");

    for (let i = 0; i < 5; i++) await im.say(`/bind RC-0000000${i}`, { senderId: "666" });
    await im.say(`/bind ${code}`, { senderId: "666" });
    expect(await app.stored("im")).toBeUndefined();
    expect(im.texts).toHaveLength(0);

    await im.say(`/bind ${code}`);
    expect((await app.stored("im"))?.ownerSenderKeys).toEqual([`user:${OWNER}`]);
  });

  it("follows a migration of the bound group and ignores one from any other chat", async () => {
    const im = createChannel("im");
    const app = await createApp([im]);
    const { code } = await app.bind("im");
    await im.say(`/bind ${code}`);
    const migrate = (peerId: string, newPeerId: string) =>
      im.emit({ kind: "peer-migrated", channelId: "im", peerId, newPeerId, timestamp: Date.now() });

    await migrate("-9999", "-100666");
    expect((await app.stored("im"))?.peerId).toBe(GROUP);

    await migrate(GROUP, "-1005555");
    expect(await app.stored("im")).toMatchObject({
      peerId: "-1005555",
      chatType: "group",
      ownerSenderKeys: [`user:${OWNER}`],
    });
    expect((await app.audits()).filter((a) => a.action === "binding.peer_migrated")).toHaveLength(1);
  });

  it("does not turn a private binding into a migrated one", async () => {
    const im = createChannel("im");
    const app = await createApp([im]);
    const { view } = await app.bind("im");
    await im.say(view.command!, { peerId: OWNER, chatType: "private" });
    await im.emit({
      kind: "peer-migrated",
      channelId: "im",
      peerId: OWNER,
      newPeerId: "-100666",
      timestamp: Date.now(),
    });
    expect(await app.stored("im")).toMatchObject({ peerId: OWNER, chatType: "private" });
  });

  it("sends approval cards to an ordinary bound group, where only the owner can press them", async () => {
    const im = createChannel("im");
    const app = await createApp([im]);
    const { code } = await app.bind("im");
    await im.say(`/bind ${code}`);

    const { turn, isSettled } = await app.startApproval();
    await vi.waitFor(() => expect(im.cards).toHaveLength(1), { timeout: 3000 });
    const sent = im.cards[0]!;
    expect(sent.target).toBe(GROUP);

    await im.press(sent, "user:555");
    await im.press(sent, `anon-admin:${GROUP}`);
    expect(
      (await app.audits()).filter(
        (a) => a.action === "inbound.action_denied" && a.status === "untrusted",
      ),
    ).toHaveLength(2);
    expect(isSettled()).toBe(false);

    await im.press(sent, `user:${OWNER}`);
    await turn;
    expect(isSettled()).toBe(true);
  });

  it("keeps the owner's approvals out of a taken-over group and creates no topics there", async () => {
    const ownerIm = createChannel("owner-im");
    const intakeIm = createChannel("intake-im", { username: "intake_bot" });
    const app = await createApp([ownerIm, intakeIm], ["intake-im"]);
    const owner = await app.bind("owner-im");
    await ownerIm.say(`/bind ${owner.code}`, { peerId: "-3003" });
    const intake = await app.bind("intake-im");
    await intakeIm.say(intake.view.groupCommand!);
    expect((await app.stored("intake-im"))?.chatType).toBe("group");
    expect(ownerIm.topicSyncs).toEqual(["-3003"]);
    expect(intakeIm.topicSyncs).toHaveLength(0);

    const textsAfterBind = intakeIm.texts.length;
    const { turn, isSettled } = await app.startApproval();
    await vi.waitFor(() => expect(ownerIm.cards).toHaveLength(1), { timeout: 3000 });
    const sent = ownerIm.cards[0]!;
    expect(intakeIm.cards).toHaveLength(0);
    expect(intakeIm.texts).toHaveLength(textsAfterBind);

    // Even the binder cannot approve from the taken-over group.
    await intakeIm.press(sent, `user:${OWNER}`);
    expect(await app.audits()).toContainEqual(
      expect.objectContaining({ action: "inbound.action_denied", status: "channel_held" }),
    );
    expect(isSettled()).toBe(false);

    await intakeIm.say("hello", { senderId: "555", addressed: true });
    expect(app.intakeEvents.at(-1)).toMatchObject({ bindingChatType: "group", peerId: GROUP });

    await ownerIm.emit({
      kind: "action",
      channelId: "owner-im",
      peerId: "-3003",
      senderId: OWNER,
      senderKey: `user:${OWNER}`,
      cardId: sent.card.id,
      actionId: "allow_once",
      messageRef: sent.messageId,
      callbackId: "cb_owner",
      timestamp: Date.now(),
    });
    await turn;
    expect(intakeIm.cards).toHaveLength(0);
  });
});
