import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRecord } from "@mira/store-api";
import { afterEach, describe, expect, it } from "vitest";
import { LayeredConfigService, PromptTemplateRegistry } from "./config/index.ts";
import { CoreCommandRegistry } from "./command-registry.ts";
import { HookService } from "./hook-service.ts";
import { registerTeamRpcCommands } from "./rpc/team-rpc.ts";
import { SESSION_EVENT_TOPIC } from "./session-service.ts";
import type { RpcContext } from "./rpc/types.ts";
import { TEAM_ALERT_TOPIC, TeamWatchService, type TeamAlertRecord } from "./team-watch-service.ts";

describe("T11 TeamWatchService", () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function setupWatchEnv(projectYaml: string, agentOverrides?: Partial<AgentRecord>) {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t11-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t11-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".mira", "config.yml"), projectYaml, "utf8");

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const agent: AgentRecord = {
      id: "agent_w1",
      name: "coder-1",
      parentSessionId: "s_lead",
      childSessionId: "s_child",
      role: "coder",
      status: "running",
      assignment: "implement feature",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
      ...agentOverrides,
    };

    const inboxItems: unknown[] = [];
    const alerts: TeamAlertRecord[] = [];
    const stallMarks: string[] = [];
    const notices: Array<{ readonly code?: string; readonly systemEvent?: string }> = [];
    const abortedSessions: string[] = [];
    const enqueuedPostTurnPrompts: Array<{ text: string; kind: string }> = [];
    kernel.services.register(
      "notifications",
      {
        notify: async (input: { readonly code?: string; readonly systemEvent?: string }) => {
          notices.push(input);
          return { desktop: true, channels: [] };
        },
      },
      "core",
    );
    kernel.events.on(TEAM_ALERT_TOPIC, (p) => alerts.push(p as TeamAlertRecord));

    kernel.services.register(
      "agents",
      {
        getByChildSessionId: (sid: string) => (sid === "s_child" ? agent : undefined),
        listAgents: () => [agent],
        findAgent: (id: string) => (id === agent.id ? agent : undefined),
        markStalled: async (_id: string, stall: { readonly reasonText: string }) => {
          stallMarks.push(stall.reasonText);
          return agent;
        },
        enqueueSystemPostTurnPrompt: (_id: string, text: string, kind: string) => {
          enqueuedPostTurnPrompts.push({ text, kind });
        },
      },
      "core",
    );
    kernel.services.register(
      "sessions",
      {
        getSession: (sid: string) => ({ id: sid, cwd: repoDir }),
        abort: async (sid: string) => {
          abortedSessions.push(sid);
        },
        enqueuePrompt: () => {},
      },
      "core",
    );
    kernel.services.register(
      "inbox",
      {
        enqueue: async (item: unknown) => {
          inboxItems.push(item);
        },
      },
      "core",
    );

    const hooks = new HookService(kernel);
    const watch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });
    return {
      kernel,
      hooks,
      watch,
      agent,
      alerts,
      inboxItems,
      stallMarks,
      notices,
      abortedSessions,
      enqueuedPostTurnPrompts,
      miraHome,
      repoDir,
    };
  }

  it("enforces hardCap by locking non-yield tools and allowing yield + handoff write", async () => {
    const { hooks, alerts, inboxItems } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 2 },
    );

    // Normal read/bash tool is blocked at hardCap
    const blocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "read",
      args: { path: "src/index.ts" },
    });
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("Hard request cap (2) reached");
    expect(alerts.some((a) => a.rule === "hardCap")).toBe(true);
    expect(inboxItems.length).toBeGreaterThan(0);

    // Handoff file write is allowed
    const handoffOk = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "write",
      args: { path: "temp/handoff.md", content: "progress" },
    });
    expect(handoffOk.allow).toBe(true);

    // yield is allowed
    const yieldOk = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "yield",
      args: { data: { summary: "done" } },
    });
    expect(yieldOk.allow).toBe(true);
  });

  it("aborts a turn that keeps calling denied tools after hardCap, once per turn", async () => {
    const { kernel, hooks, abortedSessions, enqueuedPostTurnPrompts } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 2 },
    );
    const call = (toolName: string, args: Record<string, unknown>) =>
      hooks.evaluate({ phase: "tool.before", sessionId: "s_child", toolName, args });
    const denied = () => call("read", { path: "src/index.ts" });
    const endTurn = () =>
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "turn.end", reason: "aborted" },
      });

    // A parallel batch that crosses the cap stops the turn once and queues one delivery turn.
    await Promise.all([denied(), denied(), denied(), denied()]);
    expect(abortedSessions).toHaveLength(1);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    endTurn();

    // The delivery turn may still save the handoff and yield.
    expect((await denied()).allow).toBe(false);
    expect((await call("write", { path: "temp/handoff.md", content: "x" })).allow).toBe(true);
    expect((await call("yield", { data: {} })).allow).toBe(true);
    await denied();
    expect(abortedSessions).toHaveLength(1);

    // Further denials abort it, once, without queueing another turn.
    await Promise.all([denied(), denied(), denied(), denied()]);
    expect(abortedSessions).toHaveLength(2);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
  });

  it("does not reset hardCapDenials across turns, aborting lead follow-ups immediately once exhausted", async () => {
    const { kernel, hooks, abortedSessions, enqueuedPostTurnPrompts } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 2 },
    );
    const call = (toolName: string, args: Record<string, unknown>) =>
      hooks.evaluate({ phase: "tool.before", sessionId: "s_child", toolName, args });
    const denied = () => call("read", { path: "src/index.ts" });
    const endTurn = () =>
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "turn.end", reason: "done" },
      });

    // Turn 1 crosses cap -> 1 abort + 1 forced-yield prompt.
    expect((await denied()).allow).toBe(false);
    expect(abortedSessions).toHaveLength(1);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    endTurn();

    // Turn 2 (forced-yield) spends 2 denials then yields cleanly (no abort yet).
    expect((await denied()).allow).toBe(false);
    expect((await denied()).allow).toBe(false);
    expect(abortedSessions).toHaveLength(1);
    expect((await call("yield", { data: { summary: "partial" } })).allow).toBe(true);
    endTurn();

    // Turn 3 (lead follow-up) hits the 3rd cumulative denial on its VERY FIRST denied call -> immediate abort.
    expect((await denied()).allow).toBe(false);
    expect(abortedSessions).toHaveLength(2);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    endTurn();

    // Turn 4 (another lead follow-up) still allows handoff write + yield, but aborts on the first denied call.
    expect((await call("write", { path: "temp/handoff.md", content: "x" })).allow).toBe(true);
    expect((await call("yield", { data: { summary: "final" } })).allow).toBe(true);
    expect(abortedSessions).toHaveLength(2);
    expect((await denied()).allow).toBe(false);
    expect(abortedSessions).toHaveLength(3);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
  });

  it("enforces hardCap on runtimes whose native tools bypass tool.before", async () => {
    const { kernel, abortedSessions, enqueuedPostTurnPrompts, alerts } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 2 },
    );
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const emitTool = async (id: string, name: string, input: Record<string, unknown>, error?: string) => {
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "tool.start", id, name, input },
      });
      await flush();
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "tool.end", id, output: error ?? "ok", ...(error ? { error } : {}) },
      });
      await flush();
    };
    const endTurn = () =>
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "turn.end", reason: "aborted" },
      });

    // Turn 1: native read_file at hardCap (never hits tool.before) aborts once and queues 1 forced-yield turn.
    await emitTool("t1", "read_file", { Path: "src/index.ts" });
    expect(abortedSessions).toHaveLength(1);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    expect(alerts.some((a) => a.rule === "hardCap")).toBe(true);
    endTurn();

    // Turn 2: native handoff write_file (Path under temp/) and yield remain allowed without aborting.
    await emitTool("t2", "write_file", { Path: "temp/handoff.md", Content: "progress" });
    await emitTool("t3", "yield", { data: { summary: "done" } });
    expect(abortedSessions).toHaveLength(1);

    // Turn 2: a native disallowed edit_file bypassing tool.before immediately aborts the turn.
    await emitTool("t4", "edit_file", { Path: "src/index.ts" });
    expect(abortedSessions).toHaveLength(2);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    endTurn();

    // Turn 3 (lead follow-up): a native run_command bypassing tool.before immediately aborts again.
    await emitTool("t5", "run_command", { CommandLine: "bun test" });
    expect(abortedSessions).toHaveLength(3);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
  });

  it("does not double-count hardCap denials when both tool.start and tool.before fire", async () => {
    const { kernel, hooks, abortedSessions, enqueuedPostTurnPrompts } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 2 },
    );
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const runHookedTool = async (id: string, name: string, args: Record<string, unknown>) => {
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "tool.start", id, name, input: args },
      });
      const verdict = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: name,
        args,
      });
      await flush();
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: {
          type: "tool.end",
          id,
          output: verdict.allow ? "ok" : (verdict.reason ?? "blocked"),
          ...(!verdict.allow ? { error: verdict.reason ?? "blocked" } : {}),
        },
      });
      await flush();
      return verdict;
    };
    const endTurn = () =>
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: "s_child",
        event: { type: "turn.end", reason: "aborted" },
      });

    // Turn 1: crossing cap aborts once and queues one forced-yield turn.
    expect((await runHookedTool("h1", "read", { path: "src/a.ts" })).allow).toBe(false);
    expect(abortedSessions).toHaveLength(1);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    endTurn();

    // Turn 2: first 2 hooked denials do NOT abort early (no double-counting with tool.start/tool.end).
    expect((await runHookedTool("h2", "read", { path: "src/b.ts" })).allow).toBe(false);
    expect(abortedSessions).toHaveLength(1);
    expect((await runHookedTool("h3", "read", { path: "src/c.ts" })).allow).toBe(false);
    expect(abortedSessions).toHaveLength(1);

    // 3rd hooked denial aborts Turn 2.
    expect((await runHookedTool("h4", "read", { path: "src/d.ts" })).allow).toBe(false);
    expect(abortedSessions).toHaveLength(2);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
  });

  it("extends hardCap by half while tool calls keep differing, and not while they repeat", async () => {
    const yaml = ["team:", "  watch:", "    enforce: true", "    hardCap: 40"].join("\n");
    const run = async (requestCount: number, input: (i: number) => unknown) => {
      const { kernel, hooks } = setupWatchEnv(yaml, { requestCount: 0 });
      const env = kernel.services.get<{ findAgent(id: string): { requestCount: number } }>("agents");
      for (let i = 0; i < 20; i++) {
        kernel.events.emit(SESSION_EVENT_TOPIC, {
          sessionId: "s_child",
          event: { type: "tool.start", id: `t${i}`, name: "read", input: input(i) },
        });
      }
      await new Promise((r) => setImmediate(r));
      env.findAgent("agent_w1").requestCount = requestCount;
      return hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "read",
        args: { path: "src/next.ts" },
      });
    };
    const distinct = (i: number) => ({ path: `src/${i}.ts` });
    expect((await run(59, distinct)).allow).toBe(true);
    expect((await run(60, distinct)).allow).toBe(false);
    expect((await run(40, () => ({ path: "src/same.ts" }))).allow).toBe(false);
  });

  it("blocks foreground log following even under timeout, and allows it in the background", async () => {
    const { hooks, alerts } = setupWatchEnv(["team:", "  watch:", "    enforce: true"].join("\n"));
    const bash = (args: Record<string, unknown>) =>
      hooks.evaluate({ phase: "tool.before", sessionId: "s_child", toolName: "bash", args });
    const command = 'timeout 560 tail -f run.log | grep -m1 "BUILD"';
    const blocked = await bash({ command });
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("log following");
    expect(blocked.reason).toContain("async: true");
    expect(alerts.some((a) => a.rule === "sleepPoll")).toBe(true);
    expect((await bash({ command, async: true })).allow).toBe(true);
    expect((await bash({ command: "tail -n 50 run.log" })).allow).toBe(true);
  });

  it("does not deny or abort a member below hardCap", async () => {
    const { hooks, abortedSessions } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 3"].join("\n"),
      { requestCount: 2 },
    );
    for (const path of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
      const verdict = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "read",
        args: { path },
      });
      expect(verdict.allow).toBe(true);
    }
    expect(abortedSessions).toEqual([]);
  });

  it("enforces sleepPoll, repeatLimit, replyMaxChars, scriptGuard, memberCommands, and memberWritePaths", async () => {
    const { hooks, alerts } = setupWatchEnv(
      [
        "team:",
        "  watch:",
        "    enforce: true",
        "    repeatLimit: 2",
        "    sleepPollMinSeconds: 3",
        "    replyMaxChars: 250",
        "    scriptGuard: true",
        "    memberCommands:",
        "      'npm publish': Do not publish packages from subagents",
        "    memberWritePaths:",
        "      'infra/prod/': Production infra changes require ops role",
      ].join("\n"),
    );

    // 1. sleepPoll
    const sleepBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "sleep 5" },
    });
    expect(sleepBlocked.allow).toBe(false);
    expect(alerts.some((a) => a.rule === "sleepPoll")).toBe(true);

    // 2. repeatLimit (2 allowed, 3rd blocked)
    for (let i = 0; i < 2; i++) {
      const ok = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "bun test" },
      });
      expect(ok.allow).toBe(true);
    }
    const repBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "bun test" },
    });
    expect(repBlocked.allow).toBe(false);
    expect(alerts.some((a) => a.rule === "repeatLimit")).toBe(true);

    // 3. scriptGuard
    const scriptBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "sed -i 's/a/b/g' src/app.ts" },
    });
    expect(scriptBlocked.allow).toBe(false);
    expect(alerts.some((a) => a.rule === "scriptGuard")).toBe(true);

    // 4. memberCommands
    const cmdBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "npm publish --access public" },
    });
    expect(cmdBlocked.allow).toBe(false);
    expect(alerts.some((a) => a.rule === "memberCommands")).toBe(true);

    // 5. memberWritePaths
    const pathBlocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "write",
      args: { path: "infra/prod/main.tf", content: "resource {}" },
    });
    expect(pathBlocked.allow).toBe(false);
    expect(alerts.some((a) => a.rule === "memberWritePaths")).toBe(true);

    // 6. replyMaxChars (observe-only alert; never blocks yield)
    const replyObserved = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "yield",
      args: { data: "x".repeat(300) },
    });
    expect(replyObserved.allow).toBe(true);
    const replyAlert = alerts.find((a) => a.rule === "replyMaxChars");
    expect(replyAlert).toBeDefined();
    expect(replyAlert?.enforced).toBe(false);
    expect(replyAlert?.message).toContain("exceeds replyMaxChars");
  });

  it("escalates a repeated blocked command and force-stops the loop after four attempts", async () => {
    const { hooks, watch, kernel, miraHome, abortedSessions, enqueuedPostTurnPrompts } =
      setupWatchEnv(["team:", "  watch:", "    enforce: true", "    repeatLimit: 1"].join("\n"));
    // Real registry (English, isolated home) so the forced delivery prompt is the shipped template.
    kernel.services.register(
      "prompts.registry",
      new PromptTemplateRegistry({ miraHomeDir: miraHome, getLanguage: () => "en" }),
      "core",
    );
    const cmd = 'python3 -c "print(1)"';
    const call = (command = cmd) =>
      hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command },
      });
    const tick = () => new Promise((r) => setTimeout(r, 20));

    // One run is allowed, the next one trips the repeat limit.
    expect((await call()).allow).toBe(true);

    // Blocked attempt #1: first corrective hint, no STOP yet, turn untouched.
    const first = await call();
    expect(first.allow).toBe(false);
    const firstReason = first.reason ?? "";
    expect(firstReason.startsWith("[correction] ")).toBe(true);
    expect(firstReason).toContain('"timeout": 600');
    expect(firstReason).toContain("read");
    expect(firstReason).not.toContain("STOP");
    expect(abortedSessions.length).toBe(0);
    expect(enqueuedPostTurnPrompts.length).toBe(0);

    // Blocked attempts #2 and #3 escalate with a literal STOP but still do not interrupt.
    const second = await call();
    expect(second.reason).toContain("STOP");
    expect(second.reason).toContain("attempt #2");
    const third = await call();
    expect(third.reason).toContain("STOP");
    expect(third.reason).toContain("attempt #3");
    await tick();
    expect(abortedSessions.length).toBe(0);
    expect(enqueuedPostTurnPrompts.length).toBe(0);

    // Blocked attempt #4: the turn is force-stopped and exactly one delivery turn is injected.
    const fourth = await call();
    await tick();
    const fourthReason = fourth.reason ?? "";
    expect(fourthReason).toContain("force-stopped");
    expect(fourthReason).toContain("yield");
    expect(abortedSessions).toEqual(["s_child"]);
    expect(enqueuedPostTurnPrompts.length).toBe(1);
    // `kind: "budget"` is the only post-turn kind that survives its own abort.
    expect(enqueuedPostTurnPrompts[0]!.kind).toBe("budget");
    expect(enqueuedPostTurnPrompts[0]!.text).toContain("blocked 4 times");
    expect(enqueuedPostTurnPrompts[0]!.text).toContain(cmd);
    expect(enqueuedPostTurnPrompts[0]!.text).toContain("yield");

    // Alerts merge into one record: the throttled warning plus the one-shot forced-stop error.
    const repeatAlerts = watch
      .listAlerts({ parentSessionId: "s_lead" })
      .filter((a) => a.rule === "repeatLimit");
    expect(repeatAlerts.length).toBe(1);
    expect(repeatAlerts[0]!.count).toBe(2);
    expect(repeatAlerts[0]!.severity).toBe("error");

    // A different command escalates independently and does not interrupt again.
    expect((await call("bun run typecheck")).allow).toBe(true);
    const other = await call("bun run typecheck");
    await tick();
    expect(other.allow).toBe(false);
    const otherReason = other.reason ?? "";
    expect(otherReason.startsWith("[correction] ")).toBe(true);
    expect(otherReason).not.toContain("STOP");
    expect(abortedSessions.length).toBe(1);
    expect(enqueuedPostTurnPrompts.length).toBe(1);
  });

  it("escalates the throttled repeatLimit alert from warning to error on the second blocked attempt", async () => {
    const { hooks, watch } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    repeatLimit: 1"].join("\n"),
    );
    const cmd = 'python3 -c "print(2)"';
    const call = () =>
      hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: cmd },
      });
    const severities = () =>
      watch
        .listAlerts({ parentSessionId: "s_lead" })
        .filter((a) => a.rule === "repeatLimit")
        .map((a) => a.severity);

    const realNow = Date.now;
    try {
      // One run is allowed; the first blocked attempt is only a warning.
      expect((await call()).allow).toBe(true);
      expect((await call()).allow).toBe(false);
      expect(severities()).toEqual(["warning"]);

      // A second block inside the throttle window re-blocks the command but emits no alert.
      expect((await call()).allow).toBe(false);
      expect(severities()).toEqual(["warning"]);

      // Past the throttle window the same command is a real loop, so the alert escalates.
      const base = realNow();
      Date.now = () => base + 60_001;
      expect((await call()).allow).toBe(false);
      expect(severities()).toEqual(["error"]);
    } finally {
      Date.now = realNow;
    }
  });

  it("blocks chained sleep polling once using the longest sleep interval", async () => {
    const { hooks, watch } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    sleepPollMinSeconds: 3"].join("\n"),
    );
    const blocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "sleep 2 && sleep 10" },
    });
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("`sleep 10`");
    const alerts = watch
      .listAlerts({ parentSessionId: "s_lead" })
      .filter((a) => a.rule === "sleepPoll");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.count).toBe(1);
  });

  it("does not treat quoted `; sleep N` text as sleep polling", async () => {
    const { hooks } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    sleepPollMinSeconds: 3"].join("\n"),
    );
    for (const command of [
      'git commit -m "fix; sleep 10 removed"',
      "echo 'a | sleep 30'",
      'grep -n "(sleep 5" file',
    ]) {
      const res = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command },
      });
      expect(res.allow, command).toBe(true);
    }
    const chained = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: 'echo "done;" || sleep 10' },
    });
    expect(chained.allow).toBe(false);
  });

  it("shortens sleepPoll guidance, separates repeats, and escalates at attempt #3", async () => {
    const { hooks, watch, abortedSessions, enqueuedPostTurnPrompts } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    sleepPollMinSeconds: 3"].join("\n"),
    );
    const call = () =>
      hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "sleep 5" },
      });

    const first = await call();
    expect(first.allow).toBe(false);
    const firstReason = first.reason ?? "";
    expect(firstReason.split("\n")[0]!.startsWith("[correction] Use bash with a larger `timeout`")).toBe(true);
    expect(firstReason).toContain('bash({ command: "<cmd>", timeout: 600 })');
    expect(firstReason).toContain("agent://<id>");
    expect(firstReason).not.toContain("Correct alternatives");
    expect(firstReason).not.toContain("Correct usage examples:");
    expect(firstReason.length).toBeLessThan(450);

    const second = await call();
    expect(second.allow).toBe(false);
    const secondReason = second.reason ?? "";
    expect(secondReason.split("\n")[0]!.startsWith("[correction] Repeated sleep polling (attempt #2,")).toBe(true);
    expect(secondReason.split("\n")[0]).not.toBe(firstReason.split("\n")[0]);
    expect(secondReason).toContain("agent://<id>");

    const third = await call();
    expect(third.allow).toBe(false);
    const thirdReason = third.reason ?? "";
    expect(thirdReason).toContain("attempt #3");
    expect(thirdReason).toContain("STOP:");
    expect(abortedSessions).toHaveLength(0);

    // Attempt #4 force-stops the turn once and queues a delivery turn.
    const fourth = await call();
    expect(fourth.allow).toBe(false);
    expect(fourth.reason ?? "").toContain("force-stopped");
    expect(abortedSessions).toEqual(["s_child"]);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);
    expect(enqueuedPostTurnPrompts[0]!.kind).toBe("budget");
    expect(enqueuedPostTurnPrompts[0]!.text).toContain("yield");

    // Attempt #5 stays blocked without repeating the forced stop.
    const fifth = await call();
    expect(fifth.allow).toBe(false);
    expect(abortedSessions).toHaveLength(1);
    expect(enqueuedPostTurnPrompts).toHaveLength(1);

    const alerts = watch
      .listAlerts({ parentSessionId: "s_lead" })
      .filter((a) => a.rule === "sleepPoll");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.count).toBe(5);
    expect(alerts[0]!.severity).toBe("error");
    expect(alerts[0]!.message).toContain("Repeated sleep polling (attempt #5,");
    expect(alerts[0]!.suggestion).toContain("yield");
  });

  it("detects stalled agents and reports without blocking when enforce is false", async () => {
    const oldTime = Date.now() - 20 * 60_000;
    const { hooks, watch, alerts } = setupWatchEnv(
      [
        "team:",
        "  watch:",
        "    enforce: false",
        "    stallMinutes: 10",
        "    sleepPollMinSeconds: 3",
      ].join("\n"),
      { lastActivityAt: oldTime },
    );

    // With enforce: false, sleepPoll alerts but does NOT block
    const res = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "sleep 10" },
    });
    expect(res.allow).toBe(true);
    expect(alerts.some((a) => a.rule === "sleepPoll" && !a.enforced)).toBe(true);

    // Stalled sweep emits stall alert
    const stalled = await watch.checkStalledAgents(Date.now());
    expect(stalled.some((a) => a.rule === "stall")).toBe(true);
  });

  it("alerts and notifies exactly once per stall episode, re-arming only after new activity (R5/R13)", async () => {
    const oldTime = Date.now() - 20 * 60_000;
    const { watch, agent, stallMarks, notices } = setupWatchEnv(
      ["team:", "  watch:", "    stallMinutes: 10"].join("\n"),
      { lastActivityAt: oldTime },
    );
    const t0 = Date.now();
    const firstSweep = await watch.checkStalledAgents(t0);
    expect(firstSweep.length).toBe(1);
    expect(firstSweep[0]!.message).toContain("has made no progress for");
    expect(firstSweep[0]!.suggestion).toContain("Team Monitor");
    // Same episode, many sweep periods later: no repeat alert / notification.
    expect((await watch.checkStalledAgents(t0 + 30 * 60_000)).length).toBe(0);
    expect(stallMarks.length).toBe(1);
    expect(notices).toEqual([
      expect.objectContaining({
        code: "team.agentStalled",
        systemEvent: "stalled",
        title: expect.stringContaining("Teammate stalled:"),
      }),
    ]);

    // Activity resumes, then stalls again -> a new episode alerts once more.
    Object.assign(agent, { lastActivityAt: t0 + 31 * 60_000 });
    expect((await watch.checkStalledAgents(t0 + 32 * 60_000)).length).toBe(0);
    expect((await watch.checkStalledAgents(t0 + 45 * 60_000)).length).toBe(1);
    expect(notices.length).toBe(2);
  });

  it("aborts turn, triggers one forced yield turn on hardCap, deduplicates alerts, and persists to KV", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t11-kv-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t11-kv-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      "utf8",
    );

    const kvMap = new Map<string, unknown>();
    const storeStub = {
      kv: {
        get: async <T,>(k: string) => kvMap.get(k) as T | undefined,
        set: async (k: string, v: unknown) => {
          kvMap.set(k, v);
        },
        delete: async (k: string) => kvMap.delete(k),
        list: async (prefix?: string) =>
          [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)),
      },
    };

    const kernel = createKernel();
    kernel.services.register("store", storeStub, "core");
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const agent: AgentRecord = {
      id: "agent_hc",
      name: "coder-hc",
      parentSessionId: "s_lead_hc",
      childSessionId: "s_child_hc",
      role: "coder",
      status: "running",
      assignment: "work",
      requestCount: 2,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      depth: 1,
    };

    const abortedSessions: string[] = [];
    const enqueuedPrompts: Array<{ sid: string; text: string }> = [];
    const inboxItems: unknown[] = [];

    kernel.services.register(
      "agents",
      {
        getByChildSessionId: (sid: string) => (sid === "s_child_hc" ? agent : undefined),
        listAgents: () => [agent],
      },
      "core",
    );
    kernel.services.register(
      "sessions",
      {
        getSession: (sid: string) => ({ id: sid, cwd: repoDir }),
        abort: async (sid: string) => {
          abortedSessions.push(sid);
        },
        enqueuePrompt: (sid: string, input: { text: string }) => {
          enqueuedPrompts.push({ sid, text: input.text });
        },
      },
      "core",
    );
    kernel.services.register(
      "inbox",
      {
        enqueue: async (item: unknown) => {
          inboxItems.push(item);
        },
      },
      "core",
    );

    const hooks = new HookService(kernel);
    const watch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });

    // Trigger hardCap twice
    const r1 = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child_hc",
      toolName: "read",
      args: { path: "a.ts" },
    });
    const r2 = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child_hc",
      toolName: "bash",
      args: { command: "ls" },
    });
    expect(r1.allow).toBe(false);
    expect(r2.allow).toBe(false);

    await new Promise((r) => setTimeout(r, 20));

    // Aborted and forced yield prompt sent ONCE
    expect(abortedSessions).toEqual(["s_child_hc"]);
    expect(enqueuedPrompts.length).toBe(1);
    expect(enqueuedPrompts[0]!.text).toContain("yield");

    // Alert deduplicated: only 1 record with count=2, only 1 inbox notice
    const listed = watch.listAlerts({ parentSessionId: "s_lead_hc" });
    expect(listed.length).toBe(1);
    expect(listed[0]!.count).toBe(2);
    expect(inboxItems.length).toBe(1);

    // Persisted in KV under team-alert:<sessionId> and hydrated by a fresh service
    expect(kvMap.has("team-alert:s_lead_hc")).toBe(true);
    const kernel2 = createKernel();
    kernel2.services.register("store", storeStub, "core");
    const watch2 = new TeamWatchService(kernel2, { sweepIntervalMs: 0 });
    await watch2.hydrateFromStore();
    expect(watch2.listAlerts({ parentSessionId: "s_lead_hc" }).length).toBe(1);
    expect(watch2.listAlerts({ parentSessionId: "s_lead_hc" })[0]!.rule).toBe("hardCap");
  });

  it("uses real model contextWindow for handoffNoticeAt and wires judgeModel", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t11-ctx-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-t11-ctx-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      [
        "team:",
        "  watch:",
        "    handoffNoticeAt: 50",
        "    judgeModel: smol",
        "    stallMinutes: 1",
      ].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const agent: AgentRecord = {
      id: "agent_ctx",
      name: "coder-ctx",
      parentSessionId: "s_lead_ctx",
      childSessionId: "s_child_ctx",
      role: "coder",
      status: "running",
      assignment: "work",
      requestCount: 0,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now() - 5 * 60_000,
      depth: 1,
    };

    const enqueued: string[] = [];
    kernel.services.register(
      "agents",
      {
        getByChildSessionId: (sid: string) => (sid === "s_child_ctx" ? agent : undefined),
        listAgents: () => [agent],
      },
      "core",
    );
    kernel.services.register(
      "sessions",
      {
        getSession: (sid: string) => ({
          id: sid,
          cwd: repoDir,
          model: { id: "big-ctx", provider: "mock" },
        }),
        enqueuePrompt: (_sid: string, input: { text: string }) => {
          enqueued.push(input.text);
        },
      },
      "core",
    );
    kernel.services.register(
      "models",
      {
        listModels: async () => [
          { id: "big-ctx", provider: "mock", contextWindow: 200_000 },
        ],
        resolveModelSpec: async (spec: string) =>
          spec === "smol"
            ? { model: { id: "mini-judge", provider: "mock" } }
            : undefined,
      },
      "core",
    );

    const watch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });

    // 80,000 / 200,000 = 40% (< 50% threshold) -> should NOT trigger even though > 50% of hardcoded 128k
    kernel.events.emit("session.event", {
      sessionId: "s_child_ctx",
      event: { type: "usage", tokens: { inputTokens: 75_000, outputTokens: 5_000 } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(enqueued.length).toBe(0);

    // 110,000 / 200,000 = 55% (>= 50% threshold) -> triggers handoffNoticeAt
    kernel.events.emit("session.event", {
      sessionId: "s_child_ctx",
      event: { type: "usage", tokens: { inputTokens: 110_000, outputTokens: 10_000 } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(enqueued.length).toBe(1);

    // judgeModel resolves via ModelService
    const judge = await watch.resolveJudgeModel(repoDir);
    expect(judge).toEqual({ id: "mini-judge", provider: "mock" });
  });

  it("does not enqueue parent inbox notice for observe-only replyMaxChars alerts and tailors read-only guidance", async () => {
    const { kernel, hooks, alerts, inboxItems } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    replyMaxChars: 250"].join("\n"),
      { role: "scout" },
    );
    kernel.services.register(
      "roles",
      {
        getRole: async (name: string) =>
          name === "scout" ? { readOnly: true } : { readOnly: false },
      },
      "core",
    );

    const res = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "yield",
      args: { data: "x".repeat(300) },
    });

    expect(res.allow).toBe(true);
    expect(alerts.length).toBe(1);
    expect(alerts[0]?.rule).toBe("replyMaxChars");
    expect(alerts[0]?.enforced).toBe(false);
    expect(alerts[0]?.suggestion).not.toContain("temp/report.md");
    expect(inboxItems.length).toBe(0);
  });

  it("relaxes repeatLimit for read-only inspection commands with actionable guidance and escalates consecutive blocks", async () => {
    const { hooks } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    repeatLimit: 2"].join("\n"),
    );

    // ls -la src is read-only: limit doubles from 2 to 4
    for (let i = 0; i < 4; i++) {
      const ok = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "ls -la src" },
      });
      expect(ok.allow).toBe(true);
    }

    const fifth = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "ls -la src" },
    });
    expect(fifth.allow).toBe(false);
    expect(fifth.reason).toContain("glob");
    expect(fifth.reason).toContain("limit 4");

    // Immediate retry escalates with STOP and attempt #2 warning
    const sixth = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "ls -la src" },
    });
    expect(sixth.allow).toBe(false);
    expect(sixth.reason).toContain("STOP");
    expect(sixth.reason).toContain("attempt #2");
  });

  it("does not count blocked repeatLimit attempts into the recent command window", async () => {
    const { hooks } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    repeatLimit: 2"].join("\n"),
    );

    for (let i = 0; i < 2; i++) {
      const ok = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "bun test" },
      });
      expect(ok.allow).toBe(true);
    }

    for (let i = 0; i < 4; i++) {
      const blocked = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "bun test" },
      });
      expect(blocked.allow).toBe(false);
      expect(blocked.reason).toContain("repeated 3 times (limit 2)");
    }
  });

  it("provides command-specific tool alternatives for cat, git diff, and find on repeatLimit", async () => {
    const config = ["team:", "  watch:", "    enforce: true", "    repeatLimit: 2"].join("\n");

    const cases = [
      { command: "cat src/a.ts", expected: "`read` tool" },
      { command: "git diff", expected: "git://diff" },
      { command: 'find . -name "*.ts"', expected: "glob" },
    ];

    for (const { command, expected } of cases) {
      const { hooks } = setupWatchEnv(config);
      for (let i = 0; i < 4; i++) {
        const ok = await hooks.evaluate({
          phase: "tool.before",
          sessionId: "s_child",
          toolName: "bash",
          args: { command },
        });
        expect(ok.allow).toBe(true);
      }
      const blocked = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command },
      });
      expect(blocked.allow).toBe(false);
      expect(blocked.reason).toContain(expected);
    }
  });

  it("suggests yield when a non-read-only command hits repeatLimit", async () => {
    const { hooks } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    repeatLimit: 2"].join("\n"),
    );

    for (let i = 0; i < 2; i++) {
      const ok = await hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "bun run build" },
      });
      expect(ok.allow).toBe(true);
    }
    const blocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "bun run build" },
    });
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("yield");
  });

  it("filters alerts across parent session and all descendant member sessions via listAlerts and team.alerts.list --parentSessionId", async () => {
    const miraHome = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
    cleanupDirs.push(miraHome, repoDir);

    fs.mkdirSync(path.join(repoDir, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".mira", "config.yml"),
      ["team:", "  watch:", "    enforce: true", "    hardCap: 1"].join("\n"),
      "utf8",
    );

    const kernel = createKernel();
    const layered = new LayeredConfigService({
      globalConfigPath: path.join(miraHome, "config.yml"),
      homeDir: miraHome,
    });
    kernel.services.register("config.layered", layered, "core");

    const now = Date.now();
    const childAgent: AgentRecord = {
      id: "agent_child",
      name: "coder-1",
      parentSessionId: "s_lead_a",
      childSessionId: "s_child_a",
      role: "coder",
      status: "running",
      assignment: "task a",
      requestCount: 1,
      tokens: 0,
      cost: 0,
      linesAdded: 0,
      linesRemoved: 0,
      continuationCount: 0,
      startedAt: now,
      lastActivityAt: now,
      depth: 1,
    };
    const grandchildAgent: AgentRecord = {
      ...childAgent,
      id: "agent_grandchild",
      name: "sub-coder-1",
      parentSessionId: "s_child_a",
      childSessionId: "s_grandchild_a",
      depth: 2,
    };
    const otherChildAgent: AgentRecord = {
      ...childAgent,
      id: "agent_other",
      name: "coder-other",
      parentSessionId: "s_lead_b",
      childSessionId: "s_child_b",
    };
    const allAgents = [childAgent, grandchildAgent, otherChildAgent];

    const sessionMap = new Map<
      string,
      { id: string; cwd: string; parentSessionId?: string }
    >([
      ["s_lead_a", { id: "s_lead_a", cwd: repoDir }],
      [
        "s_child_a",
        { id: "s_child_a", cwd: repoDir, parentSessionId: "s_lead_a" },
      ],
      [
        "s_grandchild_a",
        { id: "s_grandchild_a", cwd: repoDir, parentSessionId: "s_child_a" },
      ],
      ["s_lead_b", { id: "s_lead_b", cwd: repoDir }],
      [
        "s_child_b",
        { id: "s_child_b", cwd: repoDir, parentSessionId: "s_lead_b" },
      ],
    ]);

    kernel.services.register(
      "agents",
      {
        getByChildSessionId: (sid: string) =>
          allAgents.find((a) => a.childSessionId === sid),
        listAgents: () => allAgents,
        findAgent: (id: string) => allAgents.find((a) => a.id === id),
        markStalled: async (id: string) => allAgents.find((a) => a.id === id),
        enqueueSystemPostTurnPrompt: () => {},
      },
      "core",
    );
    kernel.services.register(
      "sessions",
      {
        getSession: (sid: string) => sessionMap.get(sid),
        listSessions: () => Array.from(sessionMap.values()),
        abort: async () => {},
        enqueuePrompt: () => {},
      },
      "core",
    );
    kernel.services.register("inbox", { enqueue: async () => {} }, "core");

    const hooks = new HookService(kernel);
    const watch = new TeamWatchService(kernel, { sweepIntervalMs: 0 });
    kernel.services.register("teamWatch", watch, "core");

    // Trigger hardCap alerts on s_child_a, s_grandchild_a, and unrelated s_child_b
    for (const sid of ["s_child_a", "s_grandchild_a", "s_child_b"]) {
      const decision = await hooks.evaluate({
        phase: "tool.before",
        sessionId: sid,
        toolName: "read",
        args: { path: "src/index.ts" },
      });
      expect(decision.allow).toBe(false);
    }

    expect(watch.listAlerts()).toHaveLength(3);

    const commands = new CoreCommandRegistry(kernel);
    registerTeamRpcCommands({
      kernel,
      commands,
      teamWatch: watch,
      sessions: kernel.services.get("sessions"),
    } as unknown as RpcContext);
    const listCmd = commands.get("team.alerts.list")!;
    expect(
      Boolean(
        (listCmd.inputSchema?.properties as Record<string, unknown> | undefined)
          ?.parentSessionId,
      ),
    ).toBe(true);

    const treeForLeadA = (await listCmd.handler({
      parentSessionId: "s_lead_a",
    })) as TeamAlertRecord[];
    expect(treeForLeadA).toHaveLength(2);
    expect(treeForLeadA.map((a) => a.agentId).sort()).toEqual([
      "agent_child",
      "agent_grandchild",
    ]);

    // Passing --sessionId with the parent session ID behaves identically
    const viaSessionId = (await listCmd.handler({
      sessionId: "s_lead_a",
    })) as TeamAlertRecord[];
    expect(viaSessionId).toHaveLength(2);

    // Sibling parent session s_lead_b only sees its own descendant alert
    const treeForLeadB = (await listCmd.handler({
      parentSessionId: "s_lead_b",
    })) as TeamAlertRecord[];
    expect(treeForLeadB).toHaveLength(1);
    expect(treeForLeadB[0]?.agentId).toBe("agent_other");
  });

  it("applies role-keyed memberCommands imported from an OMP guard.yml with anchors, and the legacy regex shape", async () => {
    const { hooks, alerts, miraHome, repoDir } = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    repeatLimit: 50"].join("\n"),
      { role: "qa", name: "qa-1" },
    );
    fs.writeFileSync(
      path.join(miraHome, "config.yml"),
      ["compat:", "  omp:", "    enabled: true"].join("\n"),
      "utf8",
    );
    fs.mkdirSync(path.join(repoDir, ".omp", "team"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".omp", "team", "guard.yml"),
      [
        "memberCommands:",
        "  coder:",
        "    - &redirect-write",
        "      pattern: '(?<![<>&\\d])>{1,2}\\s*(?!temp/)\\S*web/'",
        "      reason: no redirect into web/",
        "    - pattern: '\\bcoder-only\\b'",
        "      reason: coder only",
        "  qa:",
        "    - *redirect-write",
      ].join("\n"),
      "utf8",
    );
    const run = (command: string) =>
      hooks.evaluate({ phase: "tool.before", sessionId: "s_child", toolName: "bash", args: { command } });

    const blocked = await run("git show HEAD~1:web/a/b.ts > web/a/b.ts");
    expect(blocked.allow).toBe(false);
    expect(blocked.reason).toContain("no redirect into web/");
    expect(alerts.some((a) => a.rule === "memberCommands")).toBe(true);
    expect((await run("git show HEAD~1:web/a/b.ts > temp/x/old.ts")).allow).toBe(true);
    expect((await run("git diff HEAD~1 -- web/a/b.ts")).allow).toBe(true);
    // Rules keyed by another role do not apply, and role names are never matched as regexes.
    expect((await run("echo coder-only")).allow).toBe(true);
    expect((await run("echo qa")).allow).toBe(true);
  });

  it("matches legacy regex-keyed memberCommands for every role and role-keyed rules for <role>-* variants", async () => {
    const { hooks } = setupWatchEnv(
      [
        "team:",
        "  watch:",
        "    enforce: true",
        "    repeatLimit: 50",
        "    memberCommands:",
        "      'npm publish': Do not publish",
        "      coder:",
        "        - pattern: '\\bclaim\\.sh\\s+acquire\\b'",
        "          reason: lead holds claims",
      ].join("\n"),
      { role: "coder-pro" },
    );
    const run = (command: string) =>
      hooks.evaluate({ phase: "tool.before", sessionId: "s_child", toolName: "bash", args: { command } });
    expect((await run("NPM PUBLISH")).reason).toContain("Do not publish");
    expect((await run("scripts/claim.sh acquire 12")).reason).toContain("lead holds claims");
    expect((await run("scripts/claim.sh status 12")).allow).toBe(true);
  });

  it("scriptGuard blocks qa/reviewer redirecting over source files but allows temp/ dumps", async () => {
    for (const role of ["qa", "reviewer-claude"]) {
      const { hooks, alerts } = setupWatchEnv(
        ["team:", "  watch:", "    enforce: true", "    repeatLimit: 50"].join("\n"),
        { role },
      );
      const run = (command: string) =>
        hooks.evaluate({ phase: "tool.before", sessionId: "s_child", toolName: "bash", args: { command } });
      expect((await run("git show abc:web/a/b.ts > web/a/b.ts")).allow).toBe(false);
      expect((await run("git show abc:src/x.ts | tee src/x.ts")).allow).toBe(false);
      expect(alerts.some((a) => a.rule === "scriptGuard")).toBe(true);
      expect((await run("git show abc:web/a/b.ts > temp/x/old.ts")).allow).toBe(true);
      expect((await run("bun test src/x.test.ts 2>&1 | tail -5")).allow).toBe(true);
      expect((await run("git diff abc -- web/a/b.ts > /tmp/d.txt")).allow).toBe(true);
    }
  });

  it("supports brace expansion in memberWritePaths", async () => {
    const { hooks } = setupWatchEnv(
      [
        "team:",
        "  watch:",
        "    enforce: true",
        "    memberWritePaths:",
        "      coder:",
        '        - "**/*{Order,Payment}*.java"',
      ].join("\n"),
    );

    const blocked = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "write",
      args: { path: "services/order/src/OrderService.java", content: "x" },
    });
    expect(blocked.allow).toBe(false);

    const allowed = await hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "write",
      args: { path: "services/catalog/src/CatalogService.java", content: "x" },
    });
    expect(allowed.allow).toBe(true);
  });

  it("emits exact structured notice for contextHandoff (absolute and percentage thresholds)", async () => {
    const absEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    handoffNoticeAt: 1000"].join("\n"),
    );
    absEnv.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s_child",
      event: { type: "usage", tokens: { input: 1200, output: 0, contextTokens: 1200 } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((absEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "contextHandoff",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { usageTokens: 1200, thresholdTokens: 1000 },
    });

    const pctEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    handoffNoticeAt: 80"].join("\n"),
    );
    pctEnv.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s_child",
      event: { type: "usage", tokens: { input: 102400, output: 0, contextTokens: 102400 } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((pctEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "contextHandoff",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: {
        usageTokens: 102400,
        usagePercent: 80,
        thresholdPercent: 80,
        contextWindow: 128000,
      },
    });
  });

  it("emits exact structured notice for agentStalled and agentWaitingExternal", async () => {
    const now = Date.now();
    const stalledEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: false", "    stallMinutes: 10"].join("\n"),
      { status: "running", lastActivityAt: now - 15 * 60_000 },
    );
    await stalledEnv.watch.checkStalledAgents(now);
    expect((stalledEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "agentStalled",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { minutes: 15, limitMinutes: 10 },
    });

    const waitEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: false", "    externalWaitMinutes: 5"].join("\n"),
      { status: "waiting_approval", lastActivityAt: now - 12 * 60_000 },
    );
    await waitEnv.watch.checkStalledAgents(now);
    expect((waitEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "agentWaitingExternal",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { minutes: 12, limitMinutes: 5 },
    });
  });

  it("emits exact watchAlert notice for hardCap (turn.end and tool-call paths)", async () => {
    const recEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 3 },
    );
    recEnv.kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s_child",
      event: { type: "turn.end" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((recEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "watchAlert",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { rule: "hardCap", enforced: true, count: 3, limit: 2 },
    });

    const toolEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    hardCap: 2"].join("\n"),
      { requestCount: 2 },
    );
    await toolEnv.hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "read",
      args: { path: "README.md" },
    });
    expect((toolEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "watchAlert",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { rule: "hardCap", enforced: true, count: 2, limit: 2 },
    });
  });

  it("emits exact watchAlert notice for non-enforced repeatLimit, memberCommands, and memberDelivery", async () => {
    const repeatEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: false", "    repeatLimit: 2"].join("\n"),
    );
    for (let i = 0; i < 3; i++) {
      await repeatEnv.hooks.evaluate({
        phase: "tool.before",
        sessionId: "s_child",
        toolName: "bash",
        args: { command: "bun test" },
      });
    }
    expect((repeatEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "watchAlert",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { rule: "repeatLimit", enforced: false, count: 3, limit: 2 },
    });

    const cmdEnv = setupWatchEnv(
      [
        "team:",
        "  watch:",
        "    enforce: false",
        "    memberCommands:",
        "      'npm publish': Do not publish",
      ].join("\n"),
    );
    await cmdEnv.hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "npm publish" },
    });
    expect((cmdEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "watchAlert",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { rule: "memberCommands", enforced: false },
    });

    const deliveryEnv = setupWatchEnv(
      [
        "team:",
        "  watch:",
        "    enforce: true",
        "    memberDelivery:",
        "      requiredFields:",
        "        - summary",
      ].join("\n"),
    );
    await deliveryEnv.hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "yield",
      args: { data: {} },
    });
    expect((deliveryEnv.inboxItems[0] as { payload: { notice: unknown } }).payload.notice).toEqual({
      code: "watchAlert",
      agents: [{ id: "agent_w1", name: "coder-1", role: "coder" }],
      params: { rule: "memberDelivery", enforced: true },
    });
  });

  it("does not enqueue inbox notice for enforced sleepPoll", async () => {
    const sleepEnv = setupWatchEnv(
      ["team:", "  watch:", "    enforce: true", "    repeatLimit: 50"].join("\n"),
    );
    await sleepEnv.hooks.evaluate({
      phase: "tool.before",
      sessionId: "s_child",
      toolName: "bash",
      args: { command: "sleep 10" },
    });
    expect(sleepEnv.alerts.some((a) => a.rule === "sleepPoll")).toBe(true);
    expect(sleepEnv.inboxItems).toHaveLength(0);
  });
});
