import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, MODEL_PROVIDER_POINT, RUNTIME_POINT } from "@mira/kernel";
import type { ModelProvider } from "@mira/model-api";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeDescriptor,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
} from "@mira/runtime-api";
import {
  STATUS_CONTRIBUTION_POINT,
  type StatusItemContributor,
  type StatusSnapshot,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  formatUsageReportToStatusItem,
  GitService,
  MiraConfigStore,
  ModelService,
  SESSION_COMPACTED_TOPIC,
  SESSION_ROLLBACK_UNDONE_TOPIC,
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
  STATUS_CHANGED_TOPIC,
  StatusService,
} from "../src/index.ts";
import type { Store } from "@mira/store-api";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@mira.local"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Mira Test"], {
    cwd: dir,
    stdio: "ignore",
  });
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function createFakeRuntime(opts: {
  id: string;
  label: string;
  costTracking: boolean;
  state?: RuntimeDescriptor["state"];
  models?: readonly ModelInfo[];
  compactTokensAfter?: number;
}): AgentRuntime {
  const caps: RuntimeCapabilities = {
    subagents: false,
    sessionResume: true,
    thinkingStream: false,
    approvalCallback: false,
    mcp: false,
    modelSwitching: true,
    modelProviders: false,
    costTracking: opts.costTracking,
    rewind: "none",
    steer: false,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["default"],
  };

  let seq = 0;

  return {
    id: opts.id,
    capabilities: () => caps,
    describe: () => ({
      id: opts.id,
      label: opts.label,
      source: "bundled",
      state: opts.state ?? "ready",
      version: "1.0.0",
    }),
    async createSession(sopts: SessionOptions): Promise<RuntimeSession> {
      const ref: SessionRef = {
        runtimeId: opts.id,
        sessionId: `${opts.id}-s-${++seq}`,
        cwd: sopts.cwd,
      };
      return {
        ref,
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async compact() {
          return {
            summary: "compacted",
            tokensBefore: 160_000,
            tokensAfter: opts.compactTokensAfter ?? 12_000,
          };
        },
        async dispose() {},
      };
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return this.createSession({ cwd: ref.cwd ?? "." });
    },
    async listModels() {
      return (
        opts.models ?? [
          {
            id: "test-model",
            name: "Test Model",
            provider: "test",
            contextWindow: 100_000,
          },
        ]
      );
    },
    supportedApis: () => ["openai-completions"],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("StatusService & status RPC", () => {
  it("aggregates whole-task usage across descendant subagent sessions", async () => {
    const repoDir = makeTempDir("mira-task-usage-repo-");
    initGitRepo(repoDir);
    const cfgDir = makeTempDir("mira-task-usage-cfg-");
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));

    const kernel = createKernel();
    kernel.contributions.add(
      RUNTIME_POINT,
      createFakeRuntime({
        id: "rt-cost",
        label: "Engine A",
        costTracking: true,
      }),
      "core",
    );
    const models = new ModelService(kernel, { configStore });
    const git = new GitService(() => configStore);
    const router = new CoreRpcRouter(kernel, undefined, models, git);
    configStore.update((c) => ({ ...c, runtime: "rt-cost" }));

    const model = { id: "test-model", provider: "test" };
    const lead = await router.sessions.createSession({ cwd: repoDir, model });
    const child = await router.sessions.createSession({
      cwd: repoDir,
      model,
      metadata: { parentSessionId: lead.id, isSubagent: true },
    });
    const grandchild = await router.sessions.createSession({
      cwd: repoDir,
      model,
      metadata: { parentSessionId: child.id, isSubagent: true },
    });
    const unrelated = await router.sessions.createSession({
      cwd: repoDir,
      model,
    });

    const emitUsage = (
      sessionId: string,
      input: number,
      output: number,
      cost: number,
    ) => {
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId,
        event: {
          type: "usage",
          tokens: { inputTokens: input, outputTokens: output },
          cost,
        },
      });
    };

    emitUsage(lead.id, 1_000, 100, 0.01);
    emitUsage(child.id, 2_000, 200, 0.02);
    emitUsage(grandchild.id, 3_000, 300, 0.03);
    emitUsage(unrelated.id, 9_000, 900, 0.09);

    interface Totals {
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
    }
    const res = (await router.dispatch("session.taskUsage", {
      sessionId: lead.id,
    })) as {
      sessionId: string;
      root: Totals;
      descendants: Totals;
      total: Totals;
      descendantSessionCount: number;
      sessions: { sessionId: string; parentSessionId?: string; totals: Totals }[];
    };

    // Root only counts the lead session; descendants cover nested dispatches
    // too, and unrelated sessions never leak in.
    expect(res.sessionId).toBe(lead.id);
    expect(res.descendantSessionCount).toBe(2);
    expect(res.root.inputTokens).toBe(1_000);
    expect(res.root.costUsd).toBeCloseTo(0.01, 6);
    // Per-session split: lead first, then descendants in dispatch order.
    const split = res.sessions;
    expect(split.map((s) => s.sessionId)).toEqual([lead.id, child.id, grandchild.id]);
    expect(split[2]!.parentSessionId).toBe(child.id);
    expect(split[1]!.totals.costUsd).toBeCloseTo(0.02, 6);
    expect(res.descendants.inputTokens).toBe(5_000);
    expect(res.descendants.outputTokens).toBe(500);
    expect(res.descendants.costUsd).toBeCloseTo(0.05, 6);
    expect(res.total.inputTokens).toBe(6_000);
    expect(res.total.outputTokens).toBe(600);
    expect(res.total.totalTokens).toBe(6_600);
    expect(res.total.costUsd).toBeCloseTo(0.06, 6);

    await expect(
      router.dispatch("session.taskUsage", { sessionId: "missing-session" }),
    ).rejects.toThrow();
  });

  it("aggregates all 5 built-in status items and gates cost on costTracking", async () => {
    const repoDir = makeTempDir("mira-status-repo-");
    initGitRepo(repoDir);
    // Create 2 uncommitted files
    fs.writeFileSync(path.join(repoDir, "a.txt"), "1");
    fs.writeFileSync(path.join(repoDir, "b.txt"), "2");

    const cfgDir = makeTempDir("mira-status-cfg-");
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));

    const kernel = createKernel();
    const rtWithCost = createFakeRuntime({
      id: "rt-cost",
      label: "Engine A",
      costTracking: true,
    });
    const rtNoCost = createFakeRuntime({
      id: "rt-nocost",
      label: "Engine B",
      costTracking: false,
    });
    kernel.contributions.add(RUNTIME_POINT, rtWithCost, "core");
    kernel.contributions.add(RUNTIME_POINT, rtNoCost, "core");

    const models = new ModelService(kernel, { configStore });
    const git = new GitService(() => configStore);
    const router = new CoreRpcRouter(kernel, undefined, models, git);

    configStore.update((c) => ({ ...c, runtime: "rt-cost" }));
    const s1 = await router.sessions.createSession({
      cwd: repoDir,
      model: { id: "test-model", provider: "test" },
    });

    // Emit usage event (85% of 100k -> warning) + cost $0.125
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: s1.id,
      event: {
        type: "usage",
        tokens: { inputTokens: 80_000, outputTokens: 5_000 },
        cost: 0.125,
      },
    });

    const snap1 = (await router.dispatch("status.get", {
      sessionId: s1.id,
    })) as StatusSnapshot;

    expect(snap1.enabled).toBe(true);
    expect(snap1.sessionId).toBe(s1.id);

    const byId = new Map(snap1.items.map((it) => [it.id, it]));
    expect(byId.get("git.branch")?.text).toContain("main");
    expect(byId.get("git.branch")?.text).toContain("?2");
    expect(byId.get("git.branch")?.command?.id).toBe("git.branches");

    expect(byId.get("runtime.current")?.text).toBe("Engine A");
    expect(byId.get("runtime.current")?.command).toBeUndefined();

    expect(byId.get("memory.status")).toBeUndefined();
    expect(byId.get("workspace.path")).toBeUndefined();

    const ctxItem = byId.get("session.context");
    expect(ctxItem?.group).toBe("center");
    expect(ctxItem?.text).toBe("85%");
    expect(ctxItem?.tone).toBe("warning");
    expect(ctxItem?.progress).toBeCloseTo(0.85, 2);
    expect(ctxItem?.segments?.map((s) => s.tone)).toEqual(["system", "tools"]);
    expect(ctxItem?.command?.id).toBe("session.compact");

    expect(byId.get("session.tokens")?.text).toBe("↑8万 ↓5000");

    const costItem = byId.get("session.cost");
    expect(costItem?.text).toBe("$0.125");
    expect(costItem?.command).toBeUndefined();

    // Push context >= 95% -> danger
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: s1.id,
      event: {
        type: "usage",
        tokens: { inputTokens: 96_000, outputTokens: 1_000 },
        cost: 0.025,
      },
    });
    const snapDanger = (await router.dispatch("status.get", {
      sessionId: s1.id,
    })) as StatusSnapshot;
    const ctxDanger = snapDanger.items.find((i) => i.id === "session.context");
    expect(ctxDanger?.tone).toBe("danger");
    expect(snapDanger.items.find((i) => i.id === "session.cost")?.text).toBe(
      "$0.150",
    );

    // Compact resets contextTokens to tokensAfter (12k -> 12%) while keeping cost
    kernel.events.emit(SESSION_COMPACTED_TOPIC, {
      sessionId: s1.id,
      tokensBefore: 97_000,
      tokensAfter: 12_000,
    });
    const snapCompacted = (await router.dispatch("status.get", {
      sessionId: s1.id,
    })) as StatusSnapshot;
    const ctxAfter = snapCompacted.items.find((i) => i.id === "session.context");
    expect(ctxAfter?.text).toBe("12%");
    expect(ctxAfter?.tone).toBeUndefined();
    expect(snapCompacted.items.find((i) => i.id === "session.cost")?.text).toBe(
      "$0.150",
    );

    // Non-git dir + costTracking: false -> omits git.branch and session.cost
    const nonGitDir = makeTempDir("mira-status-nongit-");
    configStore.update((c) => ({ ...c, runtime: "rt-nocost" }));
    const s2 = await router.sessions.createSession({
      cwd: nonGitDir,
    });
    const snap2 = (await router.dispatch("status.get", {
      sessionId: s2.id,
    })) as StatusSnapshot;
    expect(snap2.items.find((i) => i.id === "git.branch")).toBeUndefined();
    expect(snap2.items.find((i) => i.id === "session.cost")).toBeUndefined();
    expect(snap2.items.find((i) => i.id === "runtime.current")?.text).toBe(
      "Engine B",
    );

    router.status.dispose();
  });

  it("throttles status.changed to at most once per 250ms per session", async () => {
    const dir = makeTempDir("mira-status-throttle-");
    const cfgDir = makeTempDir("mira-status-tcfg-");
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));

    const kernel = createKernel();
    const rt = createFakeRuntime({
      id: "rt-a",
      label: "Engine A",
      costTracking: true,
    });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");

    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const session = await router.sessions.createSession({
      cwd: dir,
    });
    router.status.dispose();

    // Throttling is driven by an injected clock plus fake timers so load on the
    // test machine cannot move the burst across the 250ms window.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clock = 1_700_000_000_000;
    const status = new StatusService(kernel, {
      sessions: router.sessions,
      git: router.git,
      memory: router.memory,
      runtimes: router.runtimes,
      models,
      configStore,
      commands: router.commands,
      now: () => clock,
    });
    const advance = (ms: number) => {
      clock += ms;
      vi.advanceTimersByTime(ms);
    };

    const emitted: StatusSnapshot[] = [];
    const unsub = kernel.events.on(STATUS_CHANGED_TOPIC, (payload) => {
      const snap = payload as StatusSnapshot;
      if (snap.sessionId === session.id) {
        emitted.push(snap);
      }
    });
    // Every emit starts with a snapshot build, so this counts emits synchronously.
    const snapshotBuilds = vi.spyOn(status, "getSnapshot");

    try {
      // Burst of 5 usage events at the same instant
      for (let i = 1; i <= 5; i++) {
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: session.id,
          event: {
            type: "usage",
            tokens: { inputTokens: i * 1000, outputTokens: 0 },
            cost: 0.01,
          },
        });
      }

      // Leading emit fires immediately; the rest coalesce until the window closes
      expect(snapshotBuilds).toHaveBeenCalledTimes(1);
      advance(249);
      expect(snapshotBuilds).toHaveBeenCalledTimes(1);

      // Window passes -> exactly one trailing emit with the coalesced final state
      advance(1);
      expect(snapshotBuilds).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(emitted).toHaveLength(2));
      const lastCost = emitted[1]!.items.find((i) => i.id === "session.cost");
      expect(lastCost?.text).toBe("$0.050");

      advance(1_000);
      expect(snapshotBuilds).toHaveBeenCalledTimes(2);
    } finally {
      unsub();
      status.dispose();
      vi.useRealTimers();
    }
  });

  it("isolates throwing/timed-out plugin contributors and strips unregistered commands", async () => {
    const dir = makeTempDir("mira-status-plugin-");
    const cfgDir = makeTempDir("mira-status-pcfg-");
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));

    const kernel = createKernel();
    const rt = createFakeRuntime({
      id: "rt-p",
      label: "Engine P",
      costTracking: false,
    });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");

    const goodContributor: StatusItemContributor = {
      id: "plugin.good",
      provide: () => [
        {
          id: "plugin.good.ok",
          group: "left",
          priority: 50,
          text: "Good",
          command: { id: "core.info" },
        },
        {
          id: "plugin.good.badcmd",
          group: "left",
          priority: 40,
          text: "UnregisteredCmd",
          command: { id: "nonexistent.command" },
        },
      ],
    };
    const throwingContributor: StatusItemContributor = {
      id: "plugin.throw",
      provide: () => {
        throw new Error("boom");
      },
    };
    const slowContributor: StatusItemContributor = {
      id: "plugin.slow",
      provide: () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                id: "plugin.slow.item",
                group: "left",
                priority: 30,
                text: "TooLate",
              }),
            400,
          ),
        ),
    };

    kernel.contributions.add(STATUS_CONTRIBUTION_POINT, goodContributor, "p1");
    kernel.contributions.add(STATUS_CONTRIBUTION_POINT, throwingContributor, "p2");
    kernel.contributions.add(STATUS_CONTRIBUTION_POINT, slowContributor, "p3");

    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const session = await router.sessions.createSession({
      cwd: dir,
    });

    const snap = (await router.dispatch("status.get", {
      sessionId: session.id,
    })) as StatusSnapshot;

    const okItem = snap.items.find((i) => i.id === "plugin.good.ok");
    expect(okItem?.text).toBe("Good");
    expect(okItem?.command?.id).toBe("core.info");

    const badCmdItem = snap.items.find((i) => i.id === "plugin.good.badcmd");
    expect(badCmdItem?.text).toBe("UnregisteredCmd");
    expect(badCmdItem?.command).toBeUndefined();

    expect(snap.items.find((i) => i.id === "plugin.slow.item")).toBeUndefined();
    expect(
      router.status.getContributorFailureCount("plugin.throw"),
    ).toBeGreaterThanOrEqual(1);
    expect(
      router.status.getContributorFailureCount("plugin.slow"),
    ).toBeGreaterThanOrEqual(1);

    router.status.dispose();
  });

  it("supports status.configure to hide items or disable status line and persists to config", async () => {
    const dir = makeTempDir("mira-status-cfgtest-");
    const cfgPath = path.join(makeTempDir("mira-status-cfile-"), "config.yml");
    const configStore = new MiraConfigStore(cfgPath);

    const kernel = createKernel();
    const rt = createFakeRuntime({
      id: "rt-c",
      label: "Engine C",
      costTracking: true,
    });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");

    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const session = await router.sessions.createSession({
      cwd: dir,
    });

    // Test preset switching (full shows session.time; minimal hides runtime.current)
    await router.dispatch("status.configure", { preset: "full" });
    const snapFull = (await router.dispatch("status.get", {
      sessionId: session.id,
    })) as StatusSnapshot;
    expect(snapFull.preset).toBe("full");
    expect(snapFull.items.some((i) => i.id === "session.time")).toBe(true);

    await router.dispatch("status.configure", { preset: "minimal" });
    const snapMinimal = (await router.dispatch("status.get", {
      sessionId: session.id,
    })) as StatusSnapshot;
    expect(snapMinimal.preset).toBe("minimal");
    expect(snapMinimal.items.some((i) => i.id === "runtime.current")).toBe(false);
    expect(snapMinimal.items.some((i) => i.id === "session.context")).toBe(true);

    // Custom layout: move session.cost to left and reorder
    await router.dispatch("status.configure", {
      hidden: ["runtime.current"],
      leftOrder: ["session.cost", "git.branch"],
      centerOrder: ["session.context"],
      rightOrder: ["session.tokens"],
    });
    const snapCustom = (await router.dispatch("status.get", {
      sessionId: session.id,
    })) as StatusSnapshot;
    expect(snapCustom.preset).toBe("custom");
    expect(snapCustom.hidden).toEqual(["runtime.current"]);
    expect(snapCustom.items.find((i) => i.id === "session.cost")?.group).toBe(
      "left",
    );
    expect(snapCustom.items.find((i) => i.id === "runtime.current")).toBeUndefined();

    // Disable entirely
    await router.dispatch("status.configure", { enabled: false });
    const snapDisabled = (await router.dispatch("status.get", {
      sessionId: session.id,
    })) as StatusSnapshot;
    expect(snapDisabled.enabled).toBe(false);
    expect(snapDisabled.items).toEqual([]);

    // Verify persisted in YAML config
    const reread = new MiraConfigStore(cfgPath).read();
    expect(reread.statusLine?.enabled).toBe(false);
    expect(reread.statusLine?.preset).toBe("custom");
    expect(reread.statusLine?.hidden).toEqual(["runtime.current"]);
    expect(reread.statusLine?.leftOrder).toEqual(["session.cost", "git.branch"]);

    router.status.dispose();
  });

  it("reflects worktree branch/icon and refreshes on team.mode.updated", async () => {
    const repoDir = makeTempDir("mira-status-wt-");
    initGitRepo(repoDir);

    const kernel = createKernel();
    const rt = createFakeRuntime({
      id: "pi",
      label: "PI",
      costTracking: false,
    });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");
    const router = new CoreRpcRouter(kernel);

    const created = await router.sessions.createSession({
      cwd: repoDir,
      worktree: true,
    });
    const snap = await router.status.getSnapshot(created.id);
    const gitItem = snap.items.find((i) => i.id === "git.branch");
    expect(gitItem).toBeDefined();
    expect(gitItem?.icon).toBe("git-fork");
    expect(gitItem?.tooltip).toContain("Worktree");

    const refreshed = new Promise<void>((resolve) => {
      const off = kernel.events.on(STATUS_CHANGED_TOPIC, (payload) => {
        if ((payload as StatusSnapshot).sessionId === created.id) {
          off();
          resolve();
        }
      });
    });

    kernel.events.emit("team.mode.updated", { sessionId: created.id });
    await refreshed;

    router.status.dispose();
  });

  it("renders provider-agnostic session.usage defaulting to used % and supporting remaining % toggle", async () => {
    const now = Date.parse("2026-12-05T10:00:00Z");

    const sampleReport = {
      provider: "acme",
      fetchedAt: now,
      plan: "Pro",
      accountLabel: "acme-main",
      windows: [
        {
          id: "5h",
          label: "5 hours",
          usedPercent: 32,
          remainingPercent: 68,
          resetsAt: now + 71 * 60_000, // 1h11m
        },
        {
          id: "7d",
          label: "7 days",
          usedPercent: 14,
          remainingPercent: 86,
          resetsAt: now + (6 * 24 + 4) * 3_600_000, // 6d4h
        },
      ],
      resetCredits: {
        availableCount: 3,
        redeemableCount: 3,
        credits: [
          { remainingCount: 1, expiresAt: now + (5 * 24 + 3) * 3_600_000 },
        ],
      },
      balance: { display: "$12.50" },
    };

    // Default mode: used %
    const formatted = formatUsageReportToStatusItem(sampleReport, now);

    expect(formatted).not.toBeNull();
    expect(formatted?.id).toBe("session.usage");
    expect(formatted?.group).toBe("right");
    expect(formatted?.tone).toBe("default");
    expect(formatted?.text).toBe("5h 32% 7d 14% ✦3");
    expect(formatted?.tooltip).toContain("Pro · acme-main");
    expect(formatted?.tooltip).toContain("5 hours：已用 32%（剩余 68%");
    expect(formatted?.tooltip).toContain("重置次数：3 次");
    expect(formatted?.tooltip).toContain("余额：$12.50");

    // Remaining mode
    const formattedRemaining = formatUsageReportToStatusItem(sampleReport, now, {
      usageDisplay: "remaining",
    });
    expect(formattedRemaining?.text).toBe("5h 68% 7d 86% ✦3");
    expect(formattedRemaining?.tooltip).toContain("5 hours：剩余 68%（已用 32%");

    // Single window without reset credits includes compact reset countdown
    const singleWin = formatUsageReportToStatusItem(
      {
        provider: "acme",
        fetchedAt: now,
        windows: [
          { id: "7d", usedPercent: 100, remainingPercent: 0, resetsAt: now + 12 * 3_600_000 },
        ],
      },
      now,
    );
    expect(singleWin?.text).toBe("7d 100% (12h)");
    expect(singleWin?.tone).toBe("danger");

    // Danger tone when remaining <= 5% or reset credit imminent expiry
    const dangerItem = formatUsageReportToStatusItem(
      {
        provider: "acme",
        fetchedAt: now,
        windows: [{ id: "5h", usedPercent: 98, remainingPercent: 2 }],
        resetCredits: {
          availableCount: 1,
          credits: [{ remainingCount: 1, expiresAt: now + 6 * 3_600_000 }],
        },
      },
      now,
    );
    expect(dangerItem?.tone).toBe("danger");
    expect(dangerItem?.text).toBe("5h 98% ✦1▲1");

    // End-to-end StatusService + model.usage RPC via generic ModelProvider.getUsage
    const repoDir = makeTempDir("mira-status-usage-");
    initGitRepo(repoDir);
    const kernel = createKernel();
    const rt = createFakeRuntime({
      id: "pi",
      label: "PI",
      costTracking: false,
      models: [{ id: "acme-1", name: "Acme 1", provider: "acme", contextWindow: 128_000 }],
    });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");

    const provider: ModelProvider = {
      id: "acme",
      label: "Acme",
      api: "openai-completions",
      baseUrl: "https://api.acme.example/v1",
      apiKey: async () => "test-key",
      models: [{ id: "acme-1", name: "Acme 1", provider: "acme" }],
      getUsage: async () => ({
        provider: "acme",
        fetchedAt: Date.now(),
        plan: "Plus",
        windows: [
          {
            id: "5h",
            usedPercent: 20,
            remainingPercent: 80,
            resetsAt: Date.now() + 90 * 60_000,
          },
        ],
        resetCredits: { availableCount: 2, redeemableCount: 2 },
      }),
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test-plugin");

    const cfgDir = makeTempDir("mira-status-usage-cfg-");
    const cfgPath = path.join(cfgDir, "config.yml");
    const configStore = new MiraConfigStore(cfgPath);
    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const session = await router.sessions.createSession({
      cwd: repoDir,
      model: { provider: "acme", id: "acme-1" },
    });

    const snap = await router.status.getSnapshot(session.id);
    const usageItem = snap.items.find((i) => i.id === "session.usage");
    expect(snap.usageDisplay).toBe("used");
    expect(usageItem).toBeDefined();
    expect(usageItem?.text).toBe("5h 20% ✦2");
    expect(usageItem?.tooltip).toContain("Plus");

    // Switch to remaining via status.configure without altering preset
    await router.dispatch("status.configure", { usageDisplay: "remaining" });
    const snapRem = await router.status.getSnapshot(session.id);
    expect(snapRem.preset).toBe("default");
    expect(snapRem.usageDisplay).toBe("remaining");
    expect(snapRem.items.find((i) => i.id === "session.usage")?.text).toBe(
      "5h 80% ✦2",
    );
    expect(new MiraConfigStore(cfgPath).read().statusLine?.usageDisplay).toBe(
      "remaining",
    );

    // Switch back to used (default)
    await router.dispatch("status.configure", { usageDisplay: "used" });
    const snapUsed = await router.status.getSnapshot(session.id);
    expect(snapUsed.usageDisplay).toBe("used");
    expect(snapUsed.items.find((i) => i.id === "session.usage")?.text).toBe(
      "5h 20% ✦2",
    );
    expect(new MiraConfigStore(cfgPath).read().statusLine).toBeUndefined();

    const rpcUsage = (await router.dispatch("model.usage", {
      sessionId: session.id,
    })) as { provider: string; report: { plan?: string; resetCredits?: { availableCount: number } } | null };
    expect(rpcUsage.provider).toBe("acme");
    expect(rpcUsage.report?.plan).toBe("Plus");
    expect(rpcUsage.report?.resetCredits?.availableCount).toBe(2);

    // Emit cache read/write usage and verify default preset exposes session.cache with progress ratio
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: session.id,
      event: {
        type: "usage",
        tokens: {
          inputTokens: 6_000,
          cacheReadTokens: 30_000,
          cacheWriteTokens: 4_000,
          outputTokens: 2_000,
        },
      },
    });
    const snapWithCache = await router.status.getSnapshot(session.id);
    const cacheItem = snapWithCache.items.find((i) => i.id === "session.cache");
    expect(cacheItem).toBeDefined();
    expect(cacheItem?.text).toBe("75%");
    expect(cacheItem?.progress).toBeCloseTo(0.75, 2);
    expect(cacheItem?.tooltip).toContain("input 6000");

    // In full preset with a right-side plugin item, session.time anchors at the far right
    kernel.contributions.add(
      STATUS_CONTRIBUTION_POINT,
      {
        id: "plugin.telemetry",
        provide: () => ({
          id: "plugin.telemetry",
          group: "right" as const,
          priority: 48,
          text: "420ms",
        }),
      },
      "test-telemetry",
    );
    await router.dispatch("status.configure", { preset: "full" });
    const snapFullRight = await router.status.getSnapshot(session.id);
    const rightIds = snapFullRight.items
      .filter((i) => i.group === "right")
      .map((i) => i.id);
    expect(rightIds[rightIds.length - 1]).toBe("session.time");
    expect(rightIds.indexOf("plugin.telemetry")).toBeLessThan(
      rightIds.indexOf("session.time"),
    );

    router.status.dispose();
  });

  it("exposes live session.time timing anchors while running, freezes on turn.end, and hydrates activeMs from store", async () => {
    const dir = makeTempDir("mira-status-time-");
    const cfgPath = path.join(makeTempDir("mira-status-timecfg-"), "config.yml");
    const configStore = new MiraConfigStore(cfgPath);
    configStore.update((cur) => ({
      ...cur,
      statusLine: { enabled: true, preset: "full" },
    }));

    let clock = 1_700_000_000_000;
    const kernel = createKernel();
    const rt = createFakeRuntime({ id: "pi", label: "PI", costTracking: false });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");

    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    router.status.dispose();

    const status = new StatusService(kernel, {
      sessions: router.sessions,
      git: router.git,
      memory: router.memory,
      runtimes: router.runtimes,
      models,
      configStore,
      commands: router.commands,
      now: () => clock,
    });

    const session = await router.sessions.createSession({ cwd: dir });
    // Session sits idle for 2 minutes before first prompt
    clock += 120_000;

    // Turn 1 starts: activeMs starts at 0s (does NOT jump to 2m wall-clock age)
    const turn1Start = clock;
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...session,
      status: "running",
      lastActiveAt: turn1Start,
    });

    const snapTurnStart = await status.getSnapshot(session.id);
    const timeAtStart = snapTurnStart.items.find((i) => i.id === "session.time");
    expect(timeAtStart?.text).toBe("0s");
    expect(timeAtStart?.timing).toEqual({
      baseActiveMs: 0,
      turnStartedAt: turn1Start,
      sessionCreatedAt: session.createdAt,
    });

    // 7.4s into Turn 1
    clock += 7_400;
    const snapMidTurn = await status.getSnapshot(session.id);
    const timeMidTurn = snapMidTurn.items.find((i) => i.id === "session.time");
    expect(timeMidTurn?.text).toBe("7s");
    expect(timeMidTurn?.timing?.baseActiveMs).toBe(0);
    expect(timeMidTurn?.timing?.turnStartedAt).toBe(turn1Start);

    // Turn 1 ends at +12.6s -> activeMs = 12_600, turnStartedAt cleared
    clock += 5_200;
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: session.id,
      event: { type: "turn.end", reason: "done" },
    });
    // Intermediate session.updated while status is still "running" before flush completes must NOT reopen turnStartedAt
    clock += 3_000;
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...session,
      status: "running",
      lastActiveAt: clock,
    });
    kernel.events.emit(SESSION_UPDATED_TOPIC, {
      ...session,
      status: "idle",
      lastActiveAt: clock,
    });

    const snapIdle = await status.getSnapshot(session.id);
    const timeIdle = snapIdle.items.find((i) => i.id === "session.time");
    expect(timeIdle?.text).toBe("12s");
    expect(timeIdle?.timing?.baseActiveMs).toBe(12_600);
    expect(timeIdle?.timing?.turnStartedAt).toBeUndefined();

    status.dispose();

    // Hydrate from persisted Store events in a fresh StatusService instance
    const kernel2 = createKernel();
    kernel2.contributions.add(RUNTIME_POINT, rt, "core");
    const hydratedEvents = [
      {
        seq: 1,
        id: "ev-1",
        streamId: session.id,
        type: SESSION_USER_PROMPT_TOPIC,
        timestamp: 1_000,
        payload: { sessionId: session.id, text: "hello" },
      },
      {
        seq: 2,
        id: "ev-2",
        streamId: session.id,
        type: SESSION_EVENT_TOPIC,
        timestamp: 16_500,
        payload: { sessionId: session.id, event: { type: "turn.end", reason: "done" } },
      },
      {
        seq: 3,
        id: "ev-3",
        streamId: session.id,
        type: SESSION_USER_PROMPT_TOPIC,
        timestamp: 30_000,
        payload: { sessionId: session.id, text: "second" },
      },
      {
        seq: 4,
        id: "ev-4",
        streamId: session.id,
        type: SESSION_EVENT_TOPIC,
        timestamp: 40_000,
        payload: { sessionId: session.id, event: { type: "turn.end", reason: "done" } },
      },
    ];
    const fakeStore: Store = {
      kv: {
        get: async () => undefined,
        set: async () => {},
        delete: async () => false,
        list: async () => [],
      },
      events: {
        append: async <TPayload = unknown>(ev: {
          id?: string;
          type: string;
          timestamp?: number;
          streamId?: string;
          payload: TPayload;
        }) => ({
          seq: 99,
          id: ev.id ?? "ev-99",
          type: ev.type,
          timestamp: ev.timestamp ?? Date.now(),
          streamId: ev.streamId,
          payload: ev.payload,
        }),
        read: async <TPayload = unknown>() =>
          hydratedEvents as unknown as readonly import("@mira/store-api").StoredEvent<TPayload>[],
        deleteFromSeq: async () => 0,
      },
      close: async () => {},
    };
    kernel2.services.register("store", fakeStore, "core");
    const models2 = new ModelService(kernel2, { configStore });
    const router2 = new CoreRpcRouter(kernel2, undefined, models2);
    const s2 = await router2.sessions.createSession({ cwd: dir });
    const snapHydrated = await router2.status.getSnapshot(s2.id);
    const hydratedTime = snapHydrated.items.find((i) => i.id === "session.time");
    // (16_500 - 1_000) + (40_000 - 30_000) = 25_500ms -> 25s
    expect(hydratedTime?.text).toBe("25s");
    expect(hydratedTime?.timing?.baseActiveMs).toBe(25_500);

    router2.status.dispose();
  });

  it("rebuilds usage from the restored event log after a rollback is undone", async () => {
    const dir = makeTempDir("mira-status-undo-");
    const cfgDir = makeTempDir("mira-status-undo-cfg-");
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));
    const kernel = createKernel();
    kernel.contributions.add(
      RUNTIME_POINT,
      createFakeRuntime({ id: "rt", label: "Engine", costTracking: true }),
      "core",
    );
    configStore.update((c) => ({ ...c, runtime: "rt" }));
    // Restored log: two turns' usage, the last at 60k context.
    let logEvents: unknown[] = [];
    const kv = new Map<string, unknown>();
    const fakeStore: Store = {
      kv: {
        get: async <T>(k: string) => kv.get(k) as T | undefined,
        set: async (k, v) => {
          kv.set(k, v);
        },
        delete: async (k) => kv.delete(k),
        list: async () => [...kv.keys()],
      },
      events: {
        append: async <T>(ev: { id?: string; type: string; streamId?: string; payload: T }) => ({
          seq: 1,
          id: ev.id ?? "ev",
          type: ev.type,
          timestamp: 0,
          streamId: ev.streamId,
          payload: ev.payload,
        }),
        read: async <T>() =>
          logEvents as readonly import("@mira/store-api").StoredEvent<T>[],
        deleteFromSeq: async () => 0,
      },
      close: async () => {},
    };
    kernel.services.register("store", fakeStore, "core");
    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const s = await router.sessions.createSession({
      cwd: dir,
      model: { id: "test-model", provider: "test" },
    });

    // State right after the rollback: only the first turn's usage is counted.
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: s.id,
      event: { type: "usage", tokens: { inputTokens: 10_000, outputTokens: 0 }, cost: 0.01 },
    });
    const tokens = async () =>
      (await router.status.getSnapshot(s.id)).items.find((i) => i.id === "session.context")
        ?.text;
    expect(await tokens()).toBe("10%");
    // A stale persisted snapshot from before the undo must not win over the restored log.
    kv.set(`status.usage:${s.id}`, { contextTokens: 10_000, totalInputTokens: 10_000 });

    const usageRow = (seq: number, inputTokens: number) => ({
      seq,
      id: `ev-${seq}`,
      streamId: s.id,
      type: SESSION_EVENT_TOPIC,
      timestamp: seq,
      payload: {
        sessionId: s.id,
        event: { type: "usage", tokens: { inputTokens, outputTokens: 0 }, cost: 0.01 },
      },
    });
    logEvents = [usageRow(1, 10_000), usageRow(2, 60_000)];
    const changed = new Promise<void>((resolve) => {
      const off = kernel.events.on(STATUS_CHANGED_TOPIC, () => {
        off();
        resolve();
      });
    });
    kernel.events.emit(SESSION_ROLLBACK_UNDONE_TOPIC, { sessionId: s.id });
    await changed;
    expect(await tokens()).toBe("60%");
    const cost = (await router.status.getSnapshot(s.id)).items.find(
      (i) => i.id === "session.cost",
    )?.text;
    expect(cost).toBe("$0.020");

    router.status.dispose();
  });

  it("invalidates usage cache and re-emits status when session.servedModel changes", async () => {
    const repoDir = makeTempDir("mira-status-served-");
    const kernel = createKernel();
    const rt = createFakeRuntime({
      id: "pi",
      label: "PI",
      costTracking: false,
      models: [
        {
          id: "group/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          provider: "magpie",
          contextWindow: 128_000,
        },
      ],
    });
    kernel.contributions.add(RUNTIME_POINT, rt, "core");
    const seenServedIds: Array<string | undefined> = [];
    const provider: ModelProvider = {
      id: "magpie",
      label: "Magpie",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: async () => undefined,
      models: [
        {
          id: "group/deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          provider: "magpie",
        },
      ],
      getUsage: async (ctx) => {
        seenServedIds.push(ctx.servedModelId);
        if (!ctx.servedModelId) return null;
        if (ctx.servedModelId.startsWith("opencode/")) {
          return {
            provider: "opencode",
            fetchedAt: Date.now(),
            plan: "Design Plan Go",
            windows: [{ id: "7d", usedPercent: 100, remainingPercent: 0 }],
          };
        }
        return {
          provider: "devin",
          fetchedAt: Date.now(),
          plan: "Devin Pro",
          windows: [{ id: "7d", usedPercent: 12, remainingPercent: 88 }],
        };
      },
    };
    kernel.contributions.add(MODEL_PROVIDER_POINT, provider, "test-plugin");

    const cfgDir = makeTempDir("mira-status-served-cfg-");
    const configStore = new MiraConfigStore(path.join(cfgDir, "config.yml"));
    const models = new ModelService(kernel, { configStore });
    const router = new CoreRpcRouter(kernel, undefined, models);
    const session = await router.sessions.createSession({
      cwd: repoDir,
      model: { provider: "magpie", id: "group/deepseek-v4.1-flash" },
    });

    router.sessions.reportServedModel(
      session.id,
      "opencode/deepseek-v4.1-flash",
      "group/deepseek-v4.1-flash",
    );
    const snap1 = await router.status.getSnapshot(session.id);
    expect(snap1.items.find((i) => i.id === "session.usage")?.text).toBe("7d 100%");
    expect(snap1.items.find((i) => i.id === "session.usage")?.tooltip).toContain(
      "Design Plan Go",
    );

    const reEmitted = new Promise<void>((resolve) => {
      const off = kernel.events.on(STATUS_CHANGED_TOPIC, (raw) => {
        const ev = raw as { sessionId?: string } | undefined;
        if (ev?.sessionId === session.id) {
          off();
          resolve();
        }
      });
    });

    router.sessions.reportServedModel(
      session.id,
      "devin/deepseek-v4-1-flash-1017",
      "group/deepseek-v4.1-flash",
    );
    await reEmitted;

    const snap2 = await router.status.getSnapshot(session.id);
    expect(snap2.items.find((i) => i.id === "session.usage")?.text).toBe("7d 12%");
    expect(snap2.items.find((i) => i.id === "session.usage")?.tooltip).toContain(
      "Devin Pro",
    );
    expect(seenServedIds).toContain("opencode/deepseek-v4.1-flash");
    expect(seenServedIds).toContain("devin/deepseek-v4-1-flash-1017");

    router.status.dispose();
  });
});
