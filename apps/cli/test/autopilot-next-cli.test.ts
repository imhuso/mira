import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "@mira/kernel";
import {
  CoreCommandRegistry,
  registerAutopilotRpcCommands,
  type AutopilotService,
} from "@mira/app";
import { describe, expect, it, vi } from "vitest";
import {
  formatHumanOutput,
  invokeAutopilotNextIndefinitely,
  runCli,
} from "../src/cli-runner.ts";

describe("CLI autopilot.next indefinite wait loop", () => {
  it("silently advances cursor across timed-out slices and returns immediately when an event arrives", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let attempt = 0;
    const invoker = {
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params: { ...(params ?? {}) } });
        attempt += 1;
        if (attempt === 1) {
          return {
            cwd: "/tmp/proj",
            cursor: 3,
            events: [],
            timedOut: true,
            status: { enabled: true },
          };
        }
        if (attempt === 2) {
          return {
            cwd: "/tmp/proj",
            cursor: 5,
            events: [{ seq: 5, kind: "ask_pending", actionable: true }],
            timedOut: false,
            status: { enabled: true },
          };
        }
        throw new Error("unexpected call");
      }),
      close: vi.fn(async () => {}),
    };

    const { result } = await invokeAutopilotNextIndefinitely(
      invoker,
      { cwd: "/tmp/proj", after: 0, actionableOnly: true, timeoutMs: 0 },
      { sliceTimeoutMs: 100 },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.params).toMatchObject({ after: 0, timeoutMs: 100 });
    expect(calls[1]?.params).toMatchObject({ after: 3, timeoutMs: 100 });
    expect(result).toMatchObject({
      cursor: 5,
      timedOut: false,
      events: [{ seq: 5, kind: "ask_pending", actionable: true }],
    });
  });

  it("stops waiting when status.enabled becomes false even if timedOut is true", async () => {
    const invoker = {
      call: vi.fn(async () => ({
        cwd: "/tmp/proj",
        cursor: 7,
        events: [],
        timedOut: true,
        status: { enabled: false },
      })),
      close: vi.fn(async () => {}),
    };

    const { result } = await invokeAutopilotNextIndefinitely(
      invoker,
      { cwd: "/tmp/proj", after: 4, timeoutMs: 0 },
      { sliceTimeoutMs: 100 },
    );

    expect(invoker.call).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ cursor: 7, status: { enabled: false } });
  });

  it("reconnects transparently after a transient WebSocket drop and resumes from latest cursor", async () => {
    let initialAttempt = 0;
    const initialInvoker = {
      call: vi.fn(async () => {
        initialAttempt += 1;
        if (initialAttempt === 1) {
          return {
            cwd: "/tmp/proj",
            cursor: 2,
            events: [],
            timedOut: true,
            status: { enabled: true },
          };
        }
        throw new Error("Connection closed before response arrived");
      }),
      close: vi.fn(async () => {}),
    };

    const reconnectedInvoker = {
      call: vi.fn(async () => ({
        cwd: "/tmp/proj",
        cursor: 4,
        events: [{ seq: 4, kind: "batch_completed", actionable: false }],
        timedOut: false,
        status: { enabled: true },
      })),
      close: vi.fn(async () => {}),
    };

    const reconnect = vi
      .fn<() => Promise<typeof reconnectedInvoker | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(reconnectedInvoker);

    const { result, invoker } = await invokeAutopilotNextIndefinitely(
      initialInvoker,
      { cwd: "/tmp/proj", after: 0, timeoutMs: 0 },
      {
        sliceTimeoutMs: 100,
        reconnect,
        maxReconnectAttempts: 4,
        reconnectDelayMs: 1,
      },
    );

    expect(initialInvoker.close).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(reconnectedInvoker.call).toHaveBeenCalledWith(
      "autopilot.next",
      expect.objectContaining({ after: 2, timeoutMs: 100 }),
    );
    expect(invoker).toBe(reconnectedInvoker);
    expect(result).toMatchObject({ cursor: 4, events: [{ seq: 4 }] });
  });
});

describe("CLI autopilot.adopt and autopilot.takeover parsing/dispatch", () => {
  function buildAutopilotCommandsMetadata() {
    const kernel = createKernel();
    const registry = new CoreCommandRegistry(kernel);
    registerAutopilotRpcCommands({
      commands: registry,
      autopilot: {} as unknown as AutopilotService,
    } as unknown as Parameters<typeof registerAutopilotRpcCommands>[0]);
    return registry.list();
  }

  async function dispatchAutopilotCli(argv: readonly string[]) {
    const commands = buildAutopilotCommandsMetadata();
    const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const statusResult = {
      cwd: "/tmp/proj",
      enabled: true,
      mode: "rolling",
      batchSize: 4,
      batch: 1,
      driver: { id: "external", label: "External" },
      cursor: 2,
      items: [{ issueId: "local:1", title: "Issue one", sessionId: "sess-1", state: "running", retries: 0 }],
      progress: { done: 0, failed: 0, running: 1, remaining: 0, outOfScope: 0, total: 1 },
      pausedAutomationIds: [],
    };
    const code = await runCli(argv, {
      runFilePath: join(tmpdir(), `mira-nonexistent-ap-cli-${Date.now()}-${Math.random()}.json`),
      io: {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
      startHeadlessCore: async () => ({
        async dispatch(method: string, params?: unknown) {
          if (method === "commands.list") return commands;
          calls.push({ method, params });
          return statusResult;
        },
        async dispose() {},
      }),
    });
    return { code, calls, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  it("dispatches `mira autopilot adopt <sessionId>` with positional sessionId", async () => {
    const { code, calls, stdout } = await dispatchAutopilotCli([
      "autopilot",
      "adopt",
      "sess-42",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([{ method: "autopilot.adopt", params: { sessionId: "sess-42" } }]);
    expect(JSON.parse(stdout)).toMatchObject({ cwd: "/tmp/proj", enabled: true });
  });

  it("dispatches `mira autopilot takeover <sessionId>` with positional sessionId", async () => {
    const { code, calls } = await dispatchAutopilotCli([
      "autopilot",
      "takeover",
      "sess-99",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([{ method: "autopilot.takeover", params: { sessionId: "sess-99" } }]);
  });

  it("formats AutopilotStatus.takenOver in human output when present", () => {
    const out = formatHumanOutput({
      cwd: "/tmp/proj",
      enabled: true,
      mode: "rolling",
      batchSize: 4,
      batch: 2,
      driver: { id: "external", label: "External" },
      cursor: 5,
      items: [],
      takenOver: [
        {
          issueId: "local:1",
          sessionId: "sess-1",
          title: "Older issue",
          state: "taken_over",
          retries: 0,
        },
      ],
      progress: { done: 1, failed: 0, running: 0, remaining: 0, outOfScope: 0, total: 1 },
      pausedAutomationIds: [],
    });
    expect(out).toContain("taken over (1 can be handed back):");
    expect(out).toContain("local:1 (sess-1) Older issue");
  });
});

describe("CLI autopilot driver switch, multi-project wait and cwd rules", () => {
  it("exits single-project loop immediately when superseded is returned", async () => {
    const invoker = {
      call: vi.fn(async () => ({
        cwd: "/tmp/proj",
        cursor: 3,
        events: [],
        timedOut: false,
        superseded: { driver: { id: "secretary", label: "Secretary" }, driverEpoch: 2 },
        status: { enabled: true },
      })),
      close: vi.fn(async () => {}),
    };

    const { result } = await invokeAutopilotNextIndefinitely(
      invoker,
      { cwd: "/tmp/proj", after: 2, driverEpoch: 1, timeoutMs: 0 },
      { sliceTimeoutMs: 100 },
    );

    expect(invoker.call).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      events: [],
      timedOut: false,
      superseded: { driver: { id: "secretary", label: "Secretary" }, driverEpoch: 2 },
    });
  });

  it("loops multi-project wait carrying cursors across slices and exits on events, superseded or active=0", async () => {
    const calls: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const invoker = {
      call: vi.fn(async (_method: string, params?: Record<string, unknown>) => {
        calls.push({ ...(params ?? {}) });
        attempt += 1;
        if (attempt === 1) {
          return {
            projects: [],
            cursors: { "/repo/a": 4, "/repo/b": 2 },
            timedOut: true,
            active: 2,
          };
        }
        return {
          projects: [
            {
              cwd: "/repo/a",
              cursor: 5,
              events: [{ seq: 5, kind: "ask_pending", actionable: true }],
              timedOut: false,
            },
          ],
          cursors: { "/repo/a": 5, "/repo/b": 2 },
          timedOut: false,
          active: 2,
        };
      }),
      close: vi.fn(async () => {}),
    };

    const { result } = await invokeAutopilotNextIndefinitely(
      invoker,
      { cwds: ["/repo/a", "/repo/b"], cursors: { "/repo/a": 1 }, timeoutMs: 0 },
      { sliceTimeoutMs: 100 },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.cursors).toEqual({ "/repo/a": 1 });
    expect(calls[1]?.cursors).toEqual({ "/repo/a": 4, "/repo/b": 2 });
    expect(result).toMatchObject({ cursors: { "/repo/a": 5, "/repo/b": 2 }, active: 2 });

    const supersededInvoker = {
      call: vi.fn(async () => ({
        projects: [
          {
            cwd: "/repo/b",
            cursor: 2,
            events: [],
            timedOut: false,
            superseded: { driver: { id: "external", label: "Host B" }, driverEpoch: 3 },
          },
        ],
        cursors: { "/repo/a": 5, "/repo/b": 2 },
        timedOut: true,
        active: 1,
      })),
      close: vi.fn(async () => {}),
    };
    const supRes = await invokeAutopilotNextIndefinitely(
      supersededInvoker,
      { cwds: ["/repo/a", "/repo/b"], timeoutMs: 0 },
      { sliceTimeoutMs: 100 },
    );
    expect(supersededInvoker.call).toHaveBeenCalledTimes(1);
    expect(supRes.result).toMatchObject({ active: 1 });

    const zeroActiveInvoker = {
      call: vi.fn(async () => ({
        projects: [],
        cursors: { "/repo/a": 5 },
        timedOut: true,
        active: 0,
      })),
      close: vi.fn(async () => {}),
    };
    const zeroRes = await invokeAutopilotNextIndefinitely(
      zeroActiveInvoker,
      { all: true, timeoutMs: 0 },
      { sliceTimeoutMs: 100 },
    );
    expect(zeroActiveInvoker.call).toHaveBeenCalledTimes(1);
    expect(zeroRes.result).toMatchObject({ active: 0 });
  });

  it("reconnects in multi-project mode while preserving latest cursors", async () => {
    let firstAttempt = 0;
    const first = {
      call: vi.fn(async () => {
        firstAttempt += 1;
        if (firstAttempt === 1) {
          return {
            projects: [],
            cursors: { "/repo/a": 6, "/repo/b": 3 },
            timedOut: true,
            active: 2,
          };
        }
        throw new Error("Connection closed before response arrived");
      }),
      close: vi.fn(async () => {}),
    };
    const second = {
      call: vi.fn(async () => ({
        projects: [],
        cursors: { "/repo/a": 6, "/repo/b": 3 },
        timedOut: false,
        active: 0,
      })),
      close: vi.fn(async () => {}),
    };
    const reconnect = vi.fn(async () => second);

    await invokeAutopilotNextIndefinitely(
      first,
      { all: true, cursors: { "/repo/a": 2 }, timeoutMs: 0 },
      { sliceTimeoutMs: 100, reconnect, maxReconnectAttempts: 3, reconnectDelayMs: 1 },
    );

    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(second.call).toHaveBeenCalledWith(
      "autopilot.next",
      expect.objectContaining({
        all: true,
        cursors: { "/repo/a": 6, "/repo/b": 3 },
        timeoutMs: 100,
      }),
    );
  });

  it("suppresses shell cwd injection for switch-driver and multi-project next, keeps it for set-target --all, and exits 1 on partial failure", async () => {
    const fakeCommands = [
      {
        id: "autopilot.switch-driver",
        domain: "autopilot",
        action: "switch-driver",
        description: "Switch driver",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            cwds: { type: "array", items: { type: "string" } },
            all: { type: "boolean" },
            driver: { type: "string" },
            driverLabel: { type: "string" },
          },
          required: ["driver"],
        },
      },
      {
        id: "autopilot.next",
        domain: "autopilot",
        action: "next",
        description: "Wait for events",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            cwds: { type: "array", items: { type: "string" } },
            all: { type: "boolean" },
            cursors: { type: "object" },
            driverEpochs: { type: "object" },
            timeoutMs: { type: "integer" },
          },
        },
      },
      {
        id: "autopilot.set-target",
        domain: "autopilot",
        action: "set-target",
        description: "Set target",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          properties: {
            cwd: { type: "string" },
            all: { type: "boolean" },
            target: { type: "integer" },
          },
        },
      },
    ];

    const runWithFake = async (argv: readonly string[], response: unknown) => {
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(argv, {
        runFilePath: join(tmpdir(), `mira-nonexistent-${Date.now()}-${Math.random()}.json`),
        io: {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        },
        startHeadlessCore: async () => ({
          async dispatch(method: string, params?: unknown) {
            if (method === "commands.list") return fakeCommands;
            calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
            return response;
          },
          async dispose() {},
        }),
      });
      return { code, calls, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
    };

    const partialResult = {
      ok: false,
      succeeded: 1,
      failed: 1,
      results: [
        {
          cwd: "/repo/a",
          ok: true,
          driver: { id: "external", label: "Host B" },
          previousDriver: { id: "unattended", label: "Unattended" },
          driverEpoch: 2,
          cursor: 10,
          items: [{ issueId: "github:1", title: "One", state: "running", retries: 0 }],
          pending: [],
        },
        {
          cwd: "/repo/b",
          ok: false,
          error: { code: "AUTOPILOT_NOT_RUNNING", message: "Not running" },
        },
      ],
    };

    const switchRes = await runWithFake(
      ["autopilot", "switch-driver", "--cwds", '["/repo/a","/repo/b"]', "--driver", "external"],
      partialResult,
    );
    expect(switchRes.code).toBe(1);
    expect(switchRes.calls[0]?.params.cwd).toBeUndefined();
    expect(switchRes.calls[0]?.params.cwds).toEqual(["/repo/a", "/repo/b"]);
    expect(switchRes.stdout).toContain("/repo/a");
    expect(switchRes.stdout).toContain("/repo/b");
    expect(switchRes.stdout).toContain("AUTOPILOT_NOT_RUNNING");

    const switchJson = await runWithFake(
      ["autopilot", "switch-driver", "--all", "--driver", "external", "--json"],
      partialResult,
    );
    expect(switchJson.code).toBe(1);
    expect(switchJson.calls[0]?.params.cwd).toBeUndefined();
    expect(JSON.parse(switchJson.stdout)).toEqual(partialResult);

    const nextMulti = await runWithFake(
      [
        "autopilot",
        "next",
        "--cwds",
        "/repo/a,/repo/b",
        "--cursors",
        '{"/repo/a":3}',
        "--driverEpochs",
        '{"/repo/a":2}',
        "--timeoutMs",
        "500",
      ],
      { projects: [], cursors: { "/repo/a": 3, "/repo/b": 0 }, timedOut: true, active: 2 },
    );
    expect(nextMulti.code).toBe(0);
    expect(nextMulti.calls[0]?.params.cwd).toBeUndefined();
    expect(nextMulti.calls[0]?.params.cwds).toEqual(["/repo/a", "/repo/b"]);
    expect(nextMulti.calls[0]?.params.cursors).toEqual({ "/repo/a": 3 });
    expect(nextMulti.calls[0]?.params.driverEpochs).toEqual({ "/repo/a": 2 });

    const nextAll = await runWithFake(
      ["autopilot", "next", "--all", "--timeoutMs", "500"],
      { projects: [], cursors: {}, timedOut: true, active: 0 },
    );
    expect(nextAll.code).toBe(0);
    expect(nextAll.calls[0]?.params.cwd).toBeUndefined();

    const setTargetAll = await runWithFake(
      ["autopilot", "set-target", "--all"],
      { ok: true },
    );
    expect(setTargetAll.code).toBe(0);
    expect(setTargetAll.calls[0]?.params.cwd).toBe(process.cwd());
  });

  it("formats driverEpoch, startedAt, alreadyRunning notice and superseded driver in human output", () => {
    const startedAt = Date.UTC(2026, 11, 24, 2, 0, 0);
    const out = formatHumanOutput({
      cwd: "/tmp/proj",
      enabled: true,
      mode: "rolling",
      batchSize: 4,
      batch: 1,
      driver: { id: "unattended", label: "Unattended" },
      driverEpoch: 3,
      alreadyRunning: true,
      driverSwitched: false,
      switchCommand: "mira autopilot switch-driver --cwd /tmp/proj --driver external",
      message: "Already running with another driver.",
      cursor: 5,
      items: [
        {
          issueId: "github:9",
          title: "Tracked start",
          state: "running",
          retries: 0,
          startedAt,
        },
      ],
      progress: { done: 0, failed: 0, running: 1, remaining: 0, outOfScope: 0, total: 1 },
      pausedAutomationIds: [],
    });
    expect(out).toContain("epoch 3");
    expect(out).toContain("Already running with another driver.");
    expect(out).toContain("mira autopilot switch-driver --cwd /tmp/proj --driver external");
    expect(out).toContain(new Date(startedAt).toISOString());

    const limited = formatHumanOutput({
      cwd: "/tmp/proj",
      enabled: true,
      mode: "rolling",
      batchSize: 4,
      batch: 1,
      alreadyRunning: true,
      message: "Not applied: target.",
      issueScope: { outsideReady: 12 },
      items: [],
      progress: { done: 4, failed: 0, running: 1, remaining: 0, outOfScope: 0, total: 5 },
      pausedAutomationIds: [],
    });
    expect(limited).toContain("Not applied: target.");
    expect(limited).toContain("12 more ready outside the limit");

    const sup = formatHumanOutput({
      cwd: "/tmp/proj",
      events: [],
      timedOut: false,
      superseded: { driver: { id: "secretary", label: "Secretary" }, driverEpoch: 4 },
    });
    expect(sup).toContain("superseded");
    expect(sup).toContain("Secretary (secretary)");
    expect(sup).toContain("epoch 4");
  });
});
