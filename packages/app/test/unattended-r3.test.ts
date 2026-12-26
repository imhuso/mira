import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayeredConfigService } from "../src/config/index.ts";
import {
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  type SessionService,
  type SessionSummary,
} from "../src/session-service.ts";
import { UnattendedService } from "../src/unattended-service.ts";
import { ensureAutoContinueGuard } from "../src/auto-continue-guard.ts";

describe("R3 UnattendedService: per-session counters & model resolution", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeSession(
    id: string,
    cwd: string,
    overrides?: Partial<SessionSummary>,
  ): SessionSummary {
    return {
      id,
      cwd,
      runtimeId: "mock",
      status: "idle",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      permissionMode: "auto",
      ...overrides,
    } as SessionSummary;
  }

  it("maintains independent autoContinue and noToolTurns counters per session under scope='all' and resets noToolTurns on stall", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      [
        "unattended:",
        "  autoContinueMax: 2",
        "  stallNoToolTurns: 2",
      ].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const sA = makeSession("s_a", repoDir, { model: { id: "m1", provider: "p1" } });
    const sB = makeSession("s_b", repoDir, { model: { id: "m1", provider: "p1" } });
    const sessionsMap = new Map<string, SessionSummary>([
      [sA.id, sA],
      [sB.id, sB],
    ]);
    const resumedFor: string[] = [];
    const outcomes = new Map<string, unknown>();

    const sessionStub = {
      getSession: (id: string) => sessionsMap.get(id),
      listSessions: () => [...sessionsMap.values()],
      isSteering: () => false,
      beginPrompt: (id: string) => {
        resumedFor.push(id);
        return Promise.resolve();
      },
      setSessionOutcome: (id: string, outcome: unknown) => {
        outcomes.set(id, outcome);
      },
    } as unknown as SessionService;

    // Zero backoff keeps the turns synchronous; each turn reads a distinct file so the
    // The idle fingerprint does not trip.
    ensureAutoContinueGuard(kernel, { backoffMs: [0] });
    const svc = new UnattendedService(kernel, sessionStub, {
      configService: layered,
    });
    let toolSeq = 0;

    await svc.set({ scope: "all", on: true, cwd: repoDir });

    const runTurn = async (sess: SessionSummary, withTool: boolean) => {
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: sess.id,
        event: { type: "text.delta", text: "推进中" },
      });
      if (withTool) {
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: sess.id,
          event: { type: "tool.start", id: "t1", name: "read", input: { path: `f${++toolSeq}` } },
        });
      }
      kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
      await new Promise((r) => setTimeout(r, 15));
    };

    // Session A runs 2 turns with tools -> reaches autoContinueMax=2
    await runTurn(sA, true);
    await runTurn(sA, true);
    expect(svc.getSessionCounters(sA.id).autoContinueCount).toBe(2);
    expect(svc.getSessionCounters(sB.id).autoContinueCount).toBe(0);

    // Session A 3rd turn hits autoContinueMax and stops, while Session B STILL auto-continues independently!
    await runTurn(sA, true);
    expect(resumedFor.filter((id) => id === sA.id).length).toBe(2);

    await runTurn(sB, true);
    expect(svc.getSessionCounters(sB.id).autoContinueCount).toBe(1);
    expect(resumedFor.filter((id) => id === sB.id).length).toBe(1);

    // Session B runs 2 consecutive no-tool turns -> triggers stall AND resets noToolTurns to 0
    await runTurn(sB, false);
    expect(svc.getSessionCounters(sB.id).noToolTurns).toBe(1);
    await runTurn(sB, false);
    expect((outcomes.get(sB.id) as { state?: string })?.state).toBe("blocked");
    expect(svc.getSessionCounters(sB.id).noToolTurns).toBe(0);

    svc.dispose();
  });

  it("resolves and binds a model for sessions without one when unattended activates or resumes", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-m-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-m-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");
    kernel.services.register(
      "models",
      {
        listModels: async () => [
          { id: "devin/swe-2-1", provider: "magpie", available: true },
        ],
        getTiers: async () => [],
      },
      "core",
    );

    const sess: { model?: { id: string; provider?: string } } & SessionSummary =
      makeSession("s_nomodel", repoDir, { model: undefined });

    const setModelCalls: Array<{ id: string; model: { id: string; provider?: string } }> = [];
    const sessionStub = {
      getSession: (id: string) => (id === sess.id ? sess : undefined),
      listSessions: () => [sess],
      ensureSessionModel: async () => {
        // Simulate default tier missing
      },
      setModel: async (id: string, model: { id: string; provider?: string }) => {
        setModelCalls.push({ id, model });
        sess.model = model;
      },
      isSteering: () => false,
      beginPrompt: () => Promise.resolve(),
      setSessionOutcome: () => {},
    } as unknown as SessionService;

    const svc = new UnattendedService(kernel, sessionStub, {
      configService: layered,
    });

    await svc.set({ scope: sess.id, on: true, cwd: repoDir });
    expect(setModelCalls.length).toBe(1);
    expect(setModelCalls[0]!.model).toEqual({
      id: "devin/swe-2-1",
      provider: "magpie",
    });
    expect(sess.model).toEqual({ id: "devin/swe-2-1", provider: "magpie" });

    svc.dispose();
  });

  it("stops cleanly on a done outcome or logged blocker + blocked outcome, and unblocks in-flight ask on enable", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-done-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-done-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const { registerCoreAskTool } = await import("../src/tools/ask-tool.ts");
    const askMgr = registerCoreAskTool(kernel);

    const sMain = makeSession("s_main", repoDir, { model: { id: "m1", provider: "p1" } });
    const resumedPrompts: string[] = [];
    const sessionStub = {
      getSession: (id: string) => (id === sMain.id ? sMain : undefined),
      listSessions: () => [sMain],
      isSteering: () => false,
      beginPrompt: (_id: string, input: { text: string }) => {
        resumedPrompts.push(input.text);
        return Promise.resolve();
      },
      setSessionOutcome: () => {},
      listPendingApprovals: () => [],
    } as unknown as SessionService;

    const svc = new UnattendedService(kernel, sessionStub, {
      configService: layered,
    });
    kernel.services.register("unattended", svc, "core");

    // Start an in-flight human `ask` BEFORE unattended is enabled
    const pendingAskPromise = askMgr.execute(
      {
        title: "Confirm rollout",
        fields: [{ name: "env", label: "Env", type: "text" }],
      },
      { metadata: { sessionId: sMain.id } },
    );
    await new Promise((r) => setTimeout(r, 10));

    // Enabling global unattended immediately unblocks the waiting `ask` without hanging!
    const enableRes = await svc.set({ scope: "all", on: true, cwd: repoDir });
    expect(enableRes.unblockedCount).toBe(1);
    const askOut = await pendingAskPromise;
    const askData = JSON.parse(
      askOut.content[0]?.type === "text" ? askOut.content[0].text : "{}",
    ) as { intercepted?: boolean };
    expect(askData.intercepted).toBe(true);

    // Turn ending with a `done` outcome stops cleanly without auto-continue (no text marker contract)
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sMain, status: "running" });
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: sMain.id,
      event: { type: "text.delta", text: "已完成可推进工作。" },
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...sMain,
      status: "idle",
      outcome: { state: "done", summary: "完成", source: "model", updatedAt: Date.now() },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(resumedPrompts.length).toBe(0);

    // Turn ending with `outcome.state === "blocked"` AND a logged blocker also stops cleanly
    await svc.logEntry({
      sessionId: sMain.id,
      kind: "blocker",
      point: "发版审批",
      question: "是否发布生产版本？",
      options: [
        { label: "暂不发版", consequence: "仅保留构建产物" },
        { label: "正式发布", consequence: "变更生产线上流量" },
      ],
      recommend: "暂不发版",
      resume: "执行发版流水线",
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sMain, status: "running" });
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...sMain,
      status: "idle",
      outcome: { state: "blocked", summary: "等待生产发版确认", source: "tool", updatedAt: Date.now() },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(resumedPrompts.length).toBe(0);

    svc.dispose();
  });

  it("automatically holds OS sleep inhibition while unattended mode is active and tasks are running", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-power-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-power-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    let busy = true;
    let acquired = 0;
    let released = 0;
    const sMain = makeSession("s_busy", repoDir, { status: "running" });
    const sessionStub = {
      getSession: (id: string) => (id === sMain.id ? sMain : undefined),
      listSessions: () => [sMain],
      hasBusySessions: () => busy,
      isSteering: () => false,
      beginPrompt: () => Promise.resolve(),
      setSessionOutcome: () => {},
      listPendingApprovals: () => [],
    } as unknown as SessionService;
    kernel.services.register("sessions", sessionStub, "core");

    const svc = new UnattendedService(kernel, sessionStub, {
      configService: layered,
    });
    kernel.services.register("unattended", svc, "core");

    const { MiraConfigStore } = await import("../src/mira-config.ts");
    const cfgStore = new MiraConfigStore(path.join(miraHome, "config.yml"));
    cfgStore.update((cur) => ({
      ...cur,
      power: {
        keepRunning: true,
        preventSleep: false,
        graceSeconds: 0,
        maxHoldMinutes: 60,
      },
    }));
    const { PowerService } = await import("../src/power/power-service.ts");
    const power = new PowerService(kernel, {
      configStore: cfgStore,
      inhibitor: {
        supported: true,
        acquire: async () => {
          acquired += 1;
        },
        release: async () => {
          released += 1;
        },
      },
    });

    await power.updateConfig({ preventSleep: false, graceSeconds: 120 });
    // Even with `power.preventSleep = false`, turning on unattended mode holds sleep assertion while busy
    expect(power.getStatus().state).toBe("idle");
    await svc.set({ scope: "all", on: true, cwd: repoDir });
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(acquired).toBe(1);

    // Once all tasks finish, PowerService enters grace countdown, and turning unattended off releases immediately
    busy = false;
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sMain, status: "idle" });
    await power.flush();
    expect(power.getStatus().state).toBe("grace");

    await svc.set({ scope: "all", on: false, cwd: repoDir });
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(released).toBe(1);

    await power.dispose();
    svc.dispose();
  });

  it("delivers user choice and resume step to originating session when resolving blocker with resumeSession=true", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-res-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-res-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const deliveredPrompts: Array<{ id: string; text: string }> = [];
    const sTarget = makeSession("s_resume", repoDir, {
      status: "idle",
      title: "重构发布脚本",
      model: { id: "m1", provider: "p1" },
    });
    const sessionStub = {
      getSession: (id: string) => (id === sTarget.id ? sTarget : undefined),
      listSessions: () => [sTarget],
      isSteering: () => false,
      beginPrompt: (id: string, input: { text: string }) => {
        deliveredPrompts.push({ id, text: input.text });
        return Promise.resolve();
      },
      setSessionOutcome: () => {},
      listPendingApprovals: () => [],
    } as unknown as SessionService;

    const svc = new UnattendedService(kernel, sessionStub, {
      configService: layered,
    });
    await svc.set({ scope: "all", on: true, cwd: repoDir });
    const entry = await svc.logEntry({
      sessionId: sTarget.id,
      kind: "blocker",
      point: "缓存淘汰策略",
      question: "选择 LRU 还是 TTL 过期策略？",
      options: [
        { label: "LRU 淘汰", consequence: "固定内存上限，热点命中稳定" },
        { label: "固定 TTL", consequence: "实现更轻，但突发流量内存波动较大" },
      ],
      recommend: "LRU 淘汰（内存可控）",
      resume: "完成 cache.ts 实现并运行单测",
    });
    await svc.set({ scope: "all", on: false, cwd: repoDir });

    const res = await svc.resolveBlocker(entry.code ?? entry.id, {
      choice: "LRU 淘汰",
      note: "上限设为 512 条",
      resumeSession: true,
      repoRoot: repoDir,
    });
    expect(res.resolved).toBe(true);
    expect(res.resumedSession).toBe(true);
    expect(res.clearedRepo).toBe(true);
    expect(deliveredPrompts.length).toBe(1);
    expect(deliveredPrompts[0]!.id).toBe(sTarget.id);
    expect(deliveredPrompts[0]!.text).toContain("LRU 淘汰");
    expect(deliveredPrompts[0]!.text).toContain("上限设为 512 条");
    expect(deliveredPrompts[0]!.text).toContain("完成 cache.ts 实现并运行单测");

    svc.dispose();
  });

  it("protects sessions with unresolved blockers from session.clean, unarchives on resume, and spawns handoff session if original thread was deleted", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-guard-"));
    cleanupDirs.push(tmp);
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const { MiraConfigStore } = await import("../src/mira-config.ts");
    const { CoreRpcRouter } = await import("../src/rpc-router.ts");
    const kernel = createKernel();
    kernel.services.register(
      "mira.config.store",
      new MiraConfigStore(path.join(tmp, "config.yml")),
      "test",
    );
    let rtSeq = 0;
    kernel.services.register(
      "runtime",
      {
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
        createSession: async () => {
          const id = `mock-rt-${++rtSeq}`;
          return {
            id,
            ref: { runtimeId: "mock", sessionId: id },
            async *prompt() {
              yield { type: "text.delta" as const, text: "ack" };
              yield { type: "turn.end" as const, reason: "done" as const };
            },
            setModel: async () => {},
            abort: async () => {},
            respond: async () => {},
            dispose: async () => {},
          };
        },
        resumeSession: async () => {
          throw new Error("unsupported");
        },
        supportedApis: () => [],
        listModels: async () => [
          {
            provider: "mock",
            id: "m1",
            name: "M1",
            contextWindow: 128_000,
            maxTokens: 8192,
            reasoning: false,
          },
        ],
      },
      "test",
    );

    const router = new CoreRpcRouter(kernel);
    const sCleanable = (await router.dispatch("session.create", {
      cwd: repoDir,
      model: { id: "m1", provider: "mock" },
    })) as { id: string };
    const sProtected = (await router.dispatch("session.create", {
      cwd: repoDir,
      model: { id: "m1", provider: "mock" },
    })) as { id: string };

    // Even when sProtected has outcome="done", logging an unresolved blocker MUST protect it from session.clean
    router.sessions.setSessionOutcome(sProtected.id, {
      state: "done",
      summary: "Other tasks done, 1 blocker logged",
      source: "reported",
      updatedAt: Date.now(),
    });
    const b1 = (await router.dispatch("unattended.log", {
      kind: "blocked",
      point: "Schema migration",
      question: "Drop legacy column now or keep alias?",
      options: [
        { label: "Keep alias", consequence: "Zero downtime" },
        { label: "Drop column", consequence: "Requires coordinated deploy" },
      ],
      recommend: "Keep alias",
      resume: "Run migration verification",
      sessionId: sProtected.id,
      repoRoot: repoDir,
    })) as { id: string; code?: string };

    const cleanRes1 = (await router.dispatch("session.clean", {
      projectCwd: repoDir,
      mode: "dispose",
      keepRecent: 0,
    })) as { cleanedCount: number; sessionIds: string[]; skippedActiveCount: number };
    expect(cleanRes1.sessionIds).toContain(sCleanable.id);
    expect(cleanRes1.sessionIds).not.toContain(sProtected.id);
    expect(cleanRes1.skippedActiveCount).toBeGreaterThanOrEqual(1);
    expect(router.sessions.getSession(sProtected.id)).toBeDefined();

    // Archiving resolves the session's open blockers; unarchive does not restore them.
    await router.dispatch("session.archive", { sessionId: sProtected.id });
    expect(router.sessions.getSession(sProtected.id)?.archived).toBe(true);
    await vi.waitFor(async () => {
      const s = (await router.dispatch("unattended.status", {})) as { unresolvedBlockerCount: number };
      expect(s.unresolvedBlockerCount).toBe(0);
    });
    const resAfterArchive = (await router.dispatch("unattended.resolve", {
      id: b1.id,
      choice: "Keep alias",
      resumeSession: true,
    })) as { resolved: boolean; resumedSession?: boolean };
    expect(resAfterArchive.resumedSession).toBeFalsy();

    await router.dispatch("session.unarchive", { sessionId: sProtected.id });
    const afterUnarchive = (await router.dispatch("unattended.status", {})) as {
      unresolvedBlockerCount: number;
    };
    expect(afterUnarchive.unresolvedBlockerCount).toBe(0);

    // Disposing a session likewise resolves its blockers.
    await router.dispatch("unattended.log", {
      kind: "blocked",
      point: "Release tag",
      question: "Publish v1.2 or v2.0?",
      options: [
        { label: "v1.2", consequence: "Minor bump" },
        { label: "v2.0", consequence: "Major bump" },
      ],
      recommend: "v1.2",
      resume: "Tag release v1.2",
      sessionId: sProtected.id,
      repoRoot: repoDir,
    });
    await router.dispatch("session.dispose", { sessionId: sProtected.id });
    expect(router.sessions.getSession(sProtected.id)).toBeUndefined();
    await vi.waitFor(async () => {
      const s = (await router.dispatch("unattended.status", {})) as { unresolvedBlockerCount: number };
      expect(s.unresolvedBlockerCount).toBe(0);
    });

    router.pluginWatcher.stop();
  });

  it("sends auto-continue as a quiet system notice with progress header, and real user prompts still reset the stall counter", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-notice-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-notice-repo-"));
    cleanupDirs.push(miraHome, repoDir);
    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      ["unattended:", "  autoContinueMax: 10", "  stallNoToolTurns: 3"].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const sess = makeSession("s_notice", repoDir, { model: { id: "m1", provider: "p1" } });
    const calls: Array<{ text: string; options?: { source?: string; noticeKind?: string } }> = [];
    const sessionStub = {
      getSession: (id: string) => (id === sess.id ? sess : undefined),
      listSessions: () => [sess],
      isSteering: () => false,
      beginPrompt: (
        _id: string,
        input: { text: string },
        options?: { source?: string; noticeKind?: string },
      ) => {
        calls.push({ text: input.text, options });
        return Promise.resolve();
      },
      setSessionOutcome: () => {},
    } as unknown as SessionService;

    const svc = new UnattendedService(kernel, sessionStub, { configService: layered });
    await svc.set({ scope: "all", on: true, cwd: repoDir });

    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
    await new Promise((r) => setTimeout(r, 15));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.options).toEqual({ source: "system", noticeKind: "unattended-resume" });
    const header = calls[0]!.text.split("\n")[0]!;
    expect(header).toContain("1/10");
    expect(header).toContain("1/3");

    // The system nudge's own user_prompt echo must not reset the no-tool counter.
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, {
      sessionId: sess.id,
      text: calls[0]!.text,
      source: "system",
      noticeKind: "unattended-resume",
    });
    expect(svc.getSessionCounters(sess.id).noToolTurns).toBe(1);

    // A real human prompt still resets it.
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, { sessionId: sess.id, text: "hi" });
    expect(svc.getSessionCounters(sess.id).noToolTurns).toBe(0);

    svc.dispose();
  });

  it("does not auto-continue on the idle edge of a turn that a user steer is replacing", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-steer-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-r3-unatt-steer-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const sess = makeSession("s_steer", repoDir, { model: { id: "m1", provider: "p1" } });
    let steering = true;
    const calls: string[] = [];
    let resolveContinued!: () => void;
    const continued = { promise: new Promise<void>((r) => (resolveContinued = r)), resolve: () => resolveContinued() };
    const sessionStub = {
      getSession: (id: string) => (id === sess.id ? sess : undefined),
      listSessions: () => [sess],
      isSteering: () => steering,
      beginPrompt: (_id: string, input: { text: string }) => {
        calls.push(input.text);
        continued.resolve();
        return Promise.resolve();
      },
      setSessionOutcome: () => {},
    } as unknown as SessionService;

    const svc = new UnattendedService(kernel, sessionStub, { configService: layered });
    await svc.set({ scope: "all", on: true, cwd: repoDir });

    // The steering check runs before any await in the turn-end handler, so the skipped
    // edge is decided synchronously; the later resumed edge proves the handler is live.
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
    steering = false;
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "running" });
    kernel.events.emit(SESSION_UPDATED_TOPIC, { ...sess, status: "idle" });
    await continued.promise;
    expect(calls).toHaveLength(1);

    svc.dispose();
  });
});
