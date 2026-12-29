import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatHumanOutput, runCli } from "../src/cli-runner.ts";

describe("CLI formatting & attribution signals for unified delegated decision ledger", () => {
  let savedMiraSessionId: string | undefined;
  let savedMiraAgentSessionId: string | undefined;

  beforeEach(() => {
    savedMiraSessionId = process.env.MIRA_SESSION_ID;
    savedMiraAgentSessionId = process.env.MIRA_AGENT_SESSION_ID;
    delete process.env.MIRA_SESSION_ID;
    delete process.env.MIRA_AGENT_SESSION_ID;
  });

  afterEach(() => {
    if (savedMiraSessionId === undefined) {
      delete process.env.MIRA_SESSION_ID;
    } else {
      process.env.MIRA_SESSION_ID = savedMiraSessionId;
    }
    if (savedMiraAgentSessionId === undefined) {
      delete process.env.MIRA_AGENT_SESSION_ID;
    } else {
      process.env.MIRA_AGENT_SESSION_ID = savedMiraAgentSessionId;
    }
  });

  it("injects cliInteractive only on interactive TTY without invokerSessionId or driverEpoch", async () => {
    const dispatched: Array<{ method: string; params: Record<string, unknown> }> = [];
    const makeCore = async () => ({
      async dispatch(method: string, params?: unknown) {
        if (method === "commands.list") {
          return [
            {
              id: "session.answer",
              domain: "session",
              action: "answer",
              description: "Answer ask",
              positionalArgs: ["sessionId", "askId"],
              inputSchema: {
                type: "object",
                required: ["sessionId", "askId"],
                properties: {
                  sessionId: { type: "string" },
                  askId: { type: "string" },
                  basis: { type: "string" },
                  driverEpoch: { type: "integer" },
                  cliInteractive: { type: "boolean" },
                },
              },
            },
            {
              id: "session.abort",
              domain: "session",
              action: "abort",
              description: "Abort turn",
              positionalArgs: ["sessionId"],
              inputSchema: {
                type: "object",
                required: ["sessionId"],
                properties: {
                  sessionId: { type: "string" },
                  reason: { type: "string" },
                  cliInteractive: { type: "boolean" },
                },
              },
            },
            {
              id: "session.respond",
              domain: "session",
              action: "respond",
              description: "Respond to approval",
              positionalArgs: ["sessionId", "requestId"],
              inputSchema: {
                type: "object",
                required: ["sessionId", "requestId"],
                properties: {
                  sessionId: { type: "string" },
                  requestId: { type: "string" },
                  driverEpoch: { type: "integer" },
                  cliInteractive: { type: "boolean" },
                },
              },
            },
          ];
        }
        dispatched.push({
          method,
          params: (params as Record<string, unknown>) ?? {},
        });
        return { ok: true };
      },
      async dispose() {},
    });

    const silentIo = { stdout: () => {}, stderr: () => {} };
    const missingRunFile = "/tmp/mira-nonexistent-run-file-1134.json";

    // Interactive TTY without driverEpoch -> injects cliInteractive: true
    await runCli(["session", "answer", "s1", "a1", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: true,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.cliInteractive).toBe(true);

    await runCli(["session", "abort", "s1", "--reason", "Wrong model", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: true,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params).toMatchObject({
      reason: "Wrong model",
      cliInteractive: true,
    });

    // Non-interactive CLI -> does NOT inject cliInteractive
    await runCli(["session", "answer", "s1", "a1", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: false,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();

    // Interactive TTY WITH driverEpoch -> does NOT inject cliInteractive
    await runCli(["session", "answer", "s1", "a1", "--driverEpoch", "2", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: true,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();

    // Interactive TTY WITH MIRA_SESSION_ID set -> injects invokerSessionId and does NOT inject cliInteractive
    process.env.MIRA_SESSION_ID = "sess_parent_1134";
    await runCli(["session", "answer", "s1", "a1", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: true,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.invokerSessionId).toBe("sess_parent_1134");
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();
    delete process.env.MIRA_SESSION_ID;

    // Interactive TTY WITH MIRA_AGENT_SESSION_ID set -> injects invokerSessionId and does NOT inject cliInteractive
    process.env.MIRA_AGENT_SESSION_ID = "sess_agent_1134";
    await runCli(["session", "answer", "s1", "a1", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: true,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.invokerSessionId).toBe("sess_agent_1134");
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();
    delete process.env.MIRA_AGENT_SESSION_ID;

    // Fix 3 (P2): explicit `--cliInteractive true` MUST be discarded on non-TTY runs
    await runCli(["session", "answer", "s1", "a1", "--cliInteractive", "true", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: false,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();

    await runCli(["session", "respond", "s1", "r1", "--cliInteractive", "true", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: false,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();

    // Explicit `--cliInteractive true` is also discarded when driverEpoch or invokerSessionId is present
    await runCli(
      ["session", "answer", "s1", "a1", "--driverEpoch", "2", "--cliInteractive", "true", "--json"],
      {
        runFilePath: missingRunFile,
        io: silentIo,
        interactive: true,
        allowHeadlessSessionFallback: true,
        startHeadlessCore: makeCore,
      },
    );
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();

    process.env.MIRA_SESSION_ID = "sess_spoof_1134";
    await runCli(["session", "answer", "s1", "a1", "--cliInteractive", "true", "--json"], {
      runFilePath: missingRunFile,
      io: silentIo,
      interactive: true,
      allowHeadlessSessionFallback: true,
      startHeadlessCore: makeCore,
    });
    expect(dispatched.at(-1)?.params.invokerSessionId).toBe("sess_spoof_1134");
    expect(dispatched.at(-1)?.params.cliInteractive).toBeUndefined();
  });

  it("formats decision list entries with decider, status, reversibility, seen, and delivery info", () => {
    const out = formatHumanOutput([
      {
        id: "ul_dec1",
        repoRoot: "/tmp/projects/mira",
        sessionId: "sess_1",
        kind: "decision",
        summary: "Cache policy → LRU",
        topic: "Cache policy",
        choice: "LRU",
        basis: "Bounded memory",
        decider: { kind: "external", id: "external", label: "Claude Code" },
        reversible: true,
        status: "active",
        source: "ask",
        resolved: true,
        createdAt: 1700000000000,
      },
      {
        id: "ul_rev1",
        repoRoot: "/tmp/projects/mira",
        sessionId: "sess_1",
        kind: "decision",
        summary: "改判「Cache policy」→ TTL",
        topic: "Cache policy",
        choice: "TTL",
        decider: { kind: "user", label: "用户" },
        reversible: true,
        status: "active",
        reversesId: "ul_dec1",
        delivery: { state: "undelivered", attempts: 1, error: "inbox offline" },
        seenAt: 1700000001000,
        source: "user",
        resolved: true,
        createdAt: 1700000001000,
      },
    ]);
    expect(out).toContain("ul_dec1");
    expect(out).toContain("[未看]");
    expect(out).toContain("项目:mira");
    expect(out).toContain("决策者:外部驾驶员(Claude Code)");
    expect(out).toContain("状态:有效");
    expect(out).toContain("可撤回");
    expect(out).toContain("依据: Bounded memory");
    expect(out).toContain("ul_rev1");
    expect(out).toContain("[未送达: inbox offline]");
    expect(out).toContain("改判自:ul_dec1");
  });

  it("formats reverse, redeliver, and seen results cleanly", () => {
    const revOut = formatHumanOutput({
      reversed: true,
      status: "reversed",
      original: { id: "ul_1" },
      reversal: { id: "ul_2", choice: "Use Biome" },
      delivered: true,
      deliveredSessionId: "sess_1",
    });
    expect(revOut).toContain("已改判");
    expect(revOut).toContain("ul_1");
    expect(revOut).toContain("ul_2");
    expect(revOut).toContain("已送达会话 sess_1");

    const seenOut = formatHumanOutput({
      updatedCount: 2,
      updatedIds: ["ul_1", "ul_2"],
    });
    expect(seenOut).toContain("2 条代决");
  });
});
