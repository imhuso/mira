import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel } from "@mira/kernel";
import { afterEach, describe, expect, it } from "vitest";
import type { Decision } from "@mira/runtime-api";
import { LayeredConfigService } from "../src/config/index.ts";
import {
  PRESENCE_CHANGED_TOPIC,
  PRESENCE_SERVICE_NAME,
  PresenceService,
  type PresenceChangedEvent,
} from "../src/presence-service.ts";
import {
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  type SessionService,
  type SessionSummary,
} from "../src/session-service.ts";
import {
  BRIEFING_READY_TOPIC,
  UNATTENDED_CHANGED_TOPIC,
  UnattendedService,
  type Briefing,
} from "../src/unattended-service.ts";

const AWAY_SAMPLE = { displayAsleep: true, idleMs: 10 * 60_000 };
const AWAKE_SAMPLE = { displayAsleep: false, idleMs: 0 };

function nextEvent<T>(kernel: Kernel, topic: string): Promise<T> {
  return new Promise<T>((resolve) => {
    const off = kernel.events.on<T>(topic, (payload) => {
      off();
      resolve(payload);
    });
  });
}

describe("presence-aware autonomy", () => {
  const cleanup: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
  });

  function setup(extra?: Partial<Record<string, unknown>>) {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-presence-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-presence-repo-"));
    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");
    const presence = new PresenceService(kernel, {
      configService: layered,
      enableSystemPoll: false,
    });
    kernel.services.register(PRESENCE_SERVICE_NAME, presence, "core");

    const sess = {
      id: "s_main",
      cwd: repoDir,
      runtimeId: "mock",
      status: "idle",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      permissionMode: "auto",
      model: { id: "m1", provider: "p1" },
    } as SessionSummary;
    const responses: Array<{ id: string; decision: Decision }> = [];
    const respondWaiters: Array<() => void> = [];
    const prompts: string[] = [];
    const promptWaiters: Array<() => void> = [];
    const sessions = {
      getSession: (id: string) => (id === sess.id ? sess : undefined),
      listSessions: () => [sess],
      getAllowedWriteRoots: () => [repoDir],
      listPendingApprovals: () => [],
      respond: async (_sid: string, id: string, decision: Decision) => {
        responses.push({ id, decision });
        respondWaiters.shift()?.();
      },
      isSteering: () => false,
      beginPrompt: (_id: string, input: { text: string }) => {
        prompts.push(input.text);
        promptWaiters.shift()?.();
        return Promise.resolve();
      },
      setSessionOutcome: () => {},
      ...extra,
    } as unknown as SessionService;
    const svc = new UnattendedService(kernel, sessions, { configService: layered });
    kernel.services.register("unattended", svc, "core");

    cleanup.push(() => {
      svc.dispose();
      presence.dispose();
      fs.rmSync(miraHome, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    });
    const nextResponse = () =>
      new Promise<void>((resolve) => {
        respondWaiters.push(resolve);
      });
    return { kernel, presence, svc, sess, responses, prompts, promptWaiters, nextResponse };
  }

  it("goes away only when the display sleeps past the idle threshold, and back on wake", async () => {
    const { kernel, presence, svc } = setup();
    const events: PresenceChangedEvent[] = [];
    kernel.events.on<PresenceChangedEvent>(PRESENCE_CHANGED_TOPIC, (e) => events.push(e));

    presence.reportSystemSignal({ displayAsleep: true, idleMs: 9 * 60_000 });
    expect(presence.isAway()).toBe(false);
    presence.reportSystemSignal({ displayAsleep: false, idleMs: 60 * 60_000 });
    expect(presence.isAway()).toBe(false);

    const enabled = nextEvent(kernel, UNATTENDED_CHANGED_TOPIC);
    presence.reportSystemSignal(AWAY_SAMPLE);
    expect(presence.get()).toMatchObject({ state: "away", source: "system" });
    await enabled;
    expect((await svc.status()).globalOn).toBe(true);

    const briefing = nextEvent<Briefing>(kernel, BRIEFING_READY_TOPIC);
    presence.reportSystemSignal(AWAKE_SAMPLE);
    expect(presence.get()).toMatchObject({ state: "present", source: "default" });
    expect(events.at(-1)).toMatchObject({ previousState: "away", state: "present" });
    expect(events.at(-1)?.awaySince).toBe(events.at(-2)?.since);
    expect((await briefing).since).toBe(events.at(-2)!.since);
    expect((await svc.status()).globalOn).toBe(false);
  });

  it("treats global unattended as manual away, cleared when the display wakes", async () => {
    const { presence, svc } = setup();
    await svc.set({ scope: "all", on: true });
    expect(presence.get()).toMatchObject({ state: "away", source: "manual" });

    presence.reportSystemSignal({ displayAsleep: true, idleMs: 0 });
    expect(presence.isAway()).toBe(true);
    presence.reportSystemSignal(AWAKE_SAMPLE);
    expect(presence.get()).toMatchObject({ state: "present", source: "default" });

    presence.set("away");
    await svc.set({ scope: "all", on: false });
    expect(presence.isAway()).toBe(false);
  });

  it("while away, allows non-gated approvals and denies hard gates with a ledger blocker", async () => {
    const { kernel, svc, sess, responses, nextResponse } = setup();
    await svc.set({ scope: "all", on: true });

    const allowed = nextResponse();
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: sess.id,
      event: {
        type: "approval.request",
        id: "a1",
        action: "bash",
        detail: { toolName: "bash", input: { command: "ls" } },
      },
    });
    await allowed;
    expect(responses[0]).toEqual({ id: "a1", decision: { kind: "allow", scope: "once" } });

    const denied = nextResponse();
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: sess.id,
      event: {
        type: "approval.request",
        id: "a2",
        action: "bash",
        detail: { toolName: "bash", input: { command: "npm publish" } },
      },
    });
    await denied;
    const decision = responses[1]!.decision;
    expect(decision.kind).toBe("deny");
    expect(decision.kind === "deny" ? decision.reason : "").toContain("已登记为待决 B1");
    const blockers = await svc.listBlockers({ includeResolved: false });
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.topic?.startsWith("hard-gate:")).toBe(true);
  });

  it("does not count or nudge a turn while the session has running background agents", async () => {
    let activeAgents = 1;
    const { kernel, svc, sess, prompts, promptWaiters } = setup();
    kernel.services.register(
      "agents",
      { countActiveSubagents: () => activeAgents, getByChildSessionId: () => undefined },
      "core",
    );
    await svc.set({ scope: "all", on: true });

    for (let i = 0; i < 5; i++) {
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
    }
    // The background-work check returns before any await, so the handler already settled.
    expect(prompts).toHaveLength(0);
    expect(svc.getSessionCounters(sess.id).noToolTurns).toBe(0);
    expect(await svc.listBlockers({ includeResolved: false })).toHaveLength(0);

    activeAgents = 0;
    const nudged = new Promise<void>((resolve) => {
      promptWaiters.push(resolve);
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
    await nudged;
    expect(prompts).toHaveLength(1);
    expect(svc.getSessionCounters(sess.id).noToolTurns).toBe(1);
  });

  it("treats a pending session reminder as waiting, not stalled", async () => {
    const pendingReminder = true;
    const { kernel, svc, sess, prompts } = setup();
    kernel.services.register(
      "automations",
      {
        hasPendingReminder: (id: string) => pendingReminder && id === sess.id,
        listDueReminders: () => [{ id: "auto_1", name: "检查 CI" }],
      },
      "core",
    );
    await svc.set({ scope: "all", on: true });

    for (let i = 0; i < 4; i++) {
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
    }
    expect(prompts).toHaveLength(0);
    expect(await svc.listBlockers({ includeResolved: false })).toHaveLength(0);
    expect((await svc.getBriefing()).reminders).toEqual([{ id: "auto_1", name: "检查 CI" }]);
  });

  it("never nudges the secretary session toward an outcome it cannot report", async () => {
    const { kernel, svc, sess, prompts } = setup();
    await svc.set({ scope: "all", on: true });
    const secretary = { ...sess, metadata: { role: "secretary" } };
    for (let i = 0; i < 4; i++) {
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...secretary, status: "running" });
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...secretary, status: "idle" });
    }
    expect(prompts).toHaveLength(0);
    expect(svc.getSessionCounters(sess.id).noToolTurns).toBe(0);
    expect(await svc.listBlockers({ includeResolved: false })).toHaveLength(0);
  });
});
