import { createKernel } from "@mira/kernel";
import { describe, expect, it, vi, type Mock } from "vitest";
import { CoreCommandRegistry } from "../src/command-registry.ts";
import { registerAutopilotRpcCommands } from "../src/autopilot/autopilot-rpc.ts";
import type { AutopilotService } from "../src/autopilot/autopilot-service.ts";
import { RpcParamError, type RpcContext } from "../src/rpc/types.ts";

function createRegistry(): {
  readonly commands: CoreCommandRegistry;
  readonly start: Mock;
  readonly stop: Mock;
  readonly status: Mock;
  readonly batches: Mock;
  readonly listDrivers: Mock;
  readonly events: Mock;
  readonly nextEvent: Mock;
  readonly plan: Mock;
  readonly promptSession: Mock;
  readonly completeSession: Mock;
  readonly takeoverSession: Mock;
  readonly adoptSession: Mock;
  readonly advanceBatch: Mock;
  readonly setTarget: Mock;
  readonly setBatchSize: Mock;
  readonly resume: Mock;
} {
  const kernel = createKernel();
  const commands = new CoreCommandRegistry(kernel);
  const start = vi.fn(async () => ({ enabled: true }));
  const stop = vi.fn(async () => ({ enabled: false }));
  const status = vi.fn(async () => ({ enabled: true }));
  const batches = vi.fn(async () => []);
  const listDrivers = vi.fn(() => [
    { id: "external", label: "外部 AI / 客户端", description: "ext", builtin: true },
  ]);
  const events = vi.fn(async () => ({ cursor: 3, events: [] }));
  const nextEvent = vi.fn(async () => ({ cursor: 4, timedOut: false }));
  const plan = vi.fn(async () => ({ cwd: "/tmp/project", batchSize: 4, activeRun: false, candidates: [] }));
  const promptSession = vi.fn(async () => ({ ok: true, accepted: true }));
  const completeSession = vi.fn(async () => ({
    ok: true,
    cwd: "/tmp/project",
    sessionId: "sess-1",
    issueId: "local:1",
    state: "completed",
    archived: false,
  }));
  const takeoverSession = vi.fn(async () => ({ enabled: true, items: [] }));
  const adoptSession = vi.fn(async () => ({ enabled: true, items: [] }));
  const advanceBatch = vi.fn(async () => ({ enabled: true, batch: 2 }));
  const setTarget = vi.fn(async () => ({ enabled: true }));
  const setBatchSize = vi.fn(async () => ({ enabled: true }));
  const resume = vi.fn(async () => ({ enabled: true }));
  const ctx = {
    commands,
    autopilot: {
      start,
      stop,
      status,
      batches,
      listDrivers,
      events,
      nextEvent,
      plan,
      promptSession,
      completeSession,
      takeoverSession,
      adoptSession,
      advanceBatch,
      setTarget,
      setBatchSize,
      resume,
    } as unknown as AutopilotService,
  } as unknown as RpcContext;
  registerAutopilotRpcCommands(ctx);
  return {
    commands,
    start,
    stop,
    status,
    batches,
    listDrivers,
    events,
    nextEvent,
    plan,
    promptSession,
    completeSession,
    takeoverSession,
    adoptSession,
    advanceBatch,
    setTarget,
    setBatchSize,
    resume,
  };
}

describe("autopilot RPC commands", () => {
  it("registers start, stop, status, batches, drivers, events and next commands", () => {
    const { commands } = createRegistry();
    for (const id of [
      "autopilot.start",
      "autopilot.stop",
      "autopilot.status",
      "autopilot.batches",
      "autopilot.drivers",
      "autopilot.events",
      "autopilot.next",
    ]) {
      expect(commands.has(id)).toBe(true);
    }
    expect(commands.get("autopilot.start")?.kind).toBe("command");
    expect(commands.get("autopilot.stop")?.kind).toBe("command");
    expect(commands.get("autopilot.status")?.kind).toBe("query");
    expect(commands.get("autopilot.batches")?.kind).toBe("query");
    expect(commands.get("autopilot.drivers")?.kind).toBe("query");
    expect(commands.get("autopilot.events")?.kind).toBe("query");
    expect(commands.get("autopilot.next")?.kind).toBe("query");
  });

  it("autopilot.start forwards cwd, optional ids, batchSize and mode", async () => {
    const { commands, start } = createRegistry();
    const command = commands.get("autopilot.start");
    expect(command).toBeDefined();

    await command?.handler({ cwd: "/tmp/project" });
    expect(start).toHaveBeenLastCalledWith({ cwd: "/tmp/project" });

    await command?.handler({
      cwd: "/tmp/project",
      batchSize: 3,
      mode: "rolling",
    });
    expect(start).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      batchSize: 3,
      mode: "rolling",
    });

    await command?.handler({
      cwd: "/tmp/project",
      ids: ["local:12", "local:15", "local:12"],
    });
    expect(start).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      ids: ["local:12", "local:15"],
    });
  });

  it("forwards targets and requires exactly one of target or all", async () => {
    const { commands, start, setTarget } = createRegistry();
    const cwd = "/tmp/project";
    await commands.get("autopilot.start")?.handler({ cwd, target: 5 });
    expect(start).toHaveBeenLastCalledWith({ cwd, target: 5 });
    await expect(
      commands.get("autopilot.start")?.handler({ cwd, target: 0 }),
    ).rejects.toBeInstanceOf(RpcParamError);

    const command = commands.get("autopilot.set-target");
    await command?.handler({ cwd, target: 8 });
    expect(setTarget).toHaveBeenLastCalledWith({ cwd, target: 8 });
    await command?.handler({ cwd, all: true });
    expect(setTarget).toHaveBeenLastCalledWith({ cwd, target: null });
    await expect(command?.handler({ cwd })).rejects.toBeInstanceOf(RpcParamError);
    await expect(command?.handler({ cwd, target: 2, all: true })).rejects.toBeInstanceOf(
      RpcParamError,
    );
  });

  it("accepts any positive concurrency on start and set-batch-size", async () => {
    const { commands, start, setBatchSize } = createRegistry();
    const cwd = "/tmp/project";
    await commands.get("autopilot.start")?.handler({ cwd, batchSize: 50 });
    expect(start).toHaveBeenLastCalledWith({ cwd, batchSize: 50 });

    const command = commands.get("autopilot.set-batch-size");
    await command?.handler({ cwd, batchSize: 50 });
    expect(setBatchSize).toHaveBeenLastCalledWith({ cwd, batchSize: 50 });
    for (const batchSize of [undefined, 0, -1, 1.5, "2"]) {
      await expect(command?.handler({ cwd, batchSize })).rejects.toBeInstanceOf(RpcParamError);
    }
    expect(setBatchSize).toHaveBeenCalledTimes(1);
  });

  it("autopilot.start rejects invalid parameters with RpcParamError", async () => {
    const { commands, start } = createRegistry();
    const command = commands.get("autopilot.start");
    expect(command).toBeDefined();

    await expect(command?.handler({})).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", batchSize: 0 }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", batchSize: -1 }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", batchSize: 1.5 }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", batchSize: "2" }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", mode: "fast" }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", ids: [] }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", ids: [""] }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", ids: [12] }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", ids: "local:12,local:15" }),
    ).rejects.toBeInstanceOf(RpcParamError);
    expect(start).not.toHaveBeenCalled();
  });

  it("autopilot.stop delegates to the service", async () => {
    const { commands, stop, resume } = createRegistry();
    await commands.get("autopilot.stop")?.handler({ cwd: "/tmp/project" });
    expect(stop).toHaveBeenCalledWith({ cwd: "/tmp/project" });
    await commands.get("autopilot.stop")?.handler({ cwd: "/tmp/project", afterCurrent: true });
    expect(stop).toHaveBeenLastCalledWith({ cwd: "/tmp/project", afterCurrent: true });
    await commands.get("autopilot.resume")?.handler({ cwd: "/tmp/project" });
    expect(resume).toHaveBeenCalledWith({ cwd: "/tmp/project" });
    await expect(
      commands.get("autopilot.stop")?.handler({}),
    ).rejects.toBeInstanceOf(RpcParamError);
  });

  it("autopilot.status supports a single project or all projects", async () => {
    const { commands, status } = createRegistry();
    const command = commands.get("autopilot.status");
    await command?.handler({ cwd: "/tmp/project" });
    expect(status).toHaveBeenLastCalledWith({ cwd: "/tmp/project" });
    await command?.handler({});
    expect(status).toHaveBeenLastCalledWith({});
  });

  it("autopilot.batches forwards cwd and optional limit and validates limit", async () => {
    const { commands, batches } = createRegistry();
    const command = commands.get("autopilot.batches");
    await command?.handler({ cwd: "/tmp/project" });
    expect(batches).toHaveBeenLastCalledWith({ cwd: "/tmp/project" });
    await command?.handler({ cwd: "/tmp/project", limit: 2 });
    expect(batches).toHaveBeenLastCalledWith({ cwd: "/tmp/project", limit: 2 });
    await expect(command?.handler({})).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", limit: 0 }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      command?.handler({ cwd: "/tmp/project", limit: 1.5 }),
    ).rejects.toBeInstanceOf(RpcParamError);
  });

  it("autopilot.start forwards optional driver and driverLabel", async () => {
    const { commands, start } = createRegistry();
    await commands.get("autopilot.start")?.handler({
      cwd: "/tmp/project",
      driver: "external",
      driverLabel: "Antigravity",
    });
    expect(start).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      driver: "external",
      driverLabel: "Antigravity",
    });
    await expect(
      commands.get("autopilot.start")?.handler({ cwd: "/tmp/project", driver: "" }),
    ).rejects.toBeInstanceOf(RpcParamError);
  });

  it("autopilot.drivers, autopilot.events and autopilot.next forward and validate args", async () => {
    const { commands, listDrivers, events, nextEvent } = createRegistry();

    const driversRes = await commands.get("autopilot.drivers")?.handler({});
    expect(listDrivers).toHaveBeenCalledTimes(1);
    expect(driversRes).toHaveLength(1);

    await commands.get("autopilot.events")?.handler({
      cwd: "/tmp/project",
      after: 5,
      actionableOnly: true,
      limit: 20,
    });
    expect(events).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      after: 5,
      actionableOnly: true,
      limit: 20,
    });

    await commands.get("autopilot.next")?.handler({
      cwd: "/tmp/project",
      after: 5,
      actionableOnly: true,
      timeoutMs: 30_000,
    });
    expect(nextEvent).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      after: 5,
      actionableOnly: true,
      timeoutMs: 30_000,
    });

    await expect(
      commands.get("autopilot.events")?.handler({ after: -1 }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      commands.get("autopilot.next")?.handler({ timeoutMs: -5 }),
    ).rejects.toBeInstanceOf(RpcParamError);
  });

  it("supports async/confirmBatches start, event kinds/milestones/timeoutMs=0, plan, prompt and advance", async () => {
    const { commands, start, events, nextEvent, plan, promptSession, advanceBatch } =
      createRegistry();

    for (const id of ["autopilot.plan", "autopilot.prompt", "autopilot.advance"]) {
      expect(commands.has(id)).toBe(true);
    }

    await commands.get("autopilot.start")?.handler({
      cwd: "/tmp/project",
      driver: "external",
      async: true,
      confirmBatches: true,
    });
    expect(start).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      driver: "external",
      async: true,
      confirmBatches: true,
    });

    await commands.get("autopilot.events")?.handler({
      cwd: "/tmp/project",
      after: 2,
      actionableOnly: true,
      includeMilestones: true,
      kinds: ["ask_pending", "batch_completed", "ask_pending"],
    });
    expect(events).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      after: 2,
      actionableOnly: true,
      includeMilestones: true,
      kinds: ["ask_pending", "batch_completed"],
    });

    await commands.get("autopilot.next")?.handler({
      cwd: "/tmp/project",
      after: 3,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 0,
    });
    expect(nextEvent).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      after: 3,
      actionableOnly: true,
      includeMilestones: true,
      timeoutMs: 0,
    });

    await expect(
      commands.get("autopilot.next")?.handler({ cwd: "/tmp/project", timeoutMs: 25 }),
    ).rejects.toBeInstanceOf(RpcParamError);
    await expect(
      commands.get("autopilot.events")?.handler({ cwd: "/tmp/project", kinds: ["bogus"] }),
    ).rejects.toBeInstanceOf(RpcParamError);

    await commands.get("autopilot.plan")?.handler({ cwd: "/tmp/project", batchSize: 3 });
    expect(plan).toHaveBeenLastCalledWith({ cwd: "/tmp/project", batchSize: 3 });
    await expect(
      commands.get("autopilot.plan")?.handler({ cwd: "/tmp/project", batchSize: 0 }),
    ).rejects.toBeInstanceOf(RpcParamError);

    await commands.get("autopilot.prompt")?.handler({
      sessionId: "sess-1",
      text: "Proceed with option A",
      wait: true,
    });
    expect(promptSession).toHaveBeenLastCalledWith({
      sessionId: "sess-1",
      text: "Proceed with option A",
      wait: true,
    });

    await commands.get("autopilot.advance")?.handler({
      cwd: "/tmp/project",
      ids: ["github:10", "github:11"],
      async: true,
    });
    expect(advanceBatch).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      ids: ["github:10", "github:11"],
      async: true,
    });
  });

  it("registers autopilot.complete and accepts new lifecycle event kinds", async () => {
    const { commands, completeSession, events } = createRegistry();
    expect(commands.get("autopilot.complete")?.kind).toBe("command");

    await commands.get("autopilot.complete")?.handler({
      sessionId: "sess-1",
      archive: true,
      reason: "closed without PR",
    });
    expect(completeSession).toHaveBeenLastCalledWith({
      sessionId: "sess-1",
      archive: true,
      reason: "closed without PR",
    });

    await expect(commands.get("autopilot.complete")?.handler({})).rejects.toBeInstanceOf(
      RpcParamError,
    );

    await commands.get("autopilot.events")?.handler({
      cwd: "/tmp/project",
      kinds: ["item_completed", "item_pr_merged", "session_interrupted"],
    });
    expect(events).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      kinds: ["item_completed", "item_pr_merged", "session_interrupted"],
    });
  });

  it("registers autopilot.adopt and autopilot.takeover and accepts interjection/reattach event kinds", async () => {
    const { commands, adoptSession, takeoverSession, events, nextEvent } = createRegistry();

    const adoptCmd = commands.get("autopilot.adopt");
    const takeoverCmd = commands.get("autopilot.takeover");
    expect(adoptCmd?.kind).toBe("command");
    expect(adoptCmd?.positionalArgs).toEqual(["sessionId"]);
    expect(takeoverCmd?.kind).toBe("command");
    expect(takeoverCmd?.positionalArgs).toEqual(["sessionId"]);

    await adoptCmd?.handler({ sessionId: "sess-42" });
    expect(adoptSession).toHaveBeenLastCalledWith({ sessionId: "sess-42" });

    await takeoverCmd?.handler({ sessionId: "sess-42" });
    expect(takeoverSession).toHaveBeenLastCalledWith({ sessionId: "sess-42" });

    for (const cmd of [adoptCmd, takeoverCmd]) {
      await expect(cmd?.handler({})).rejects.toBeInstanceOf(RpcParamError);
      await expect(cmd?.handler({ sessionId: "" })).rejects.toBeInstanceOf(RpcParamError);
      await expect(cmd?.handler({ sessionId: "   " })).rejects.toBeInstanceOf(RpcParamError);
      await expect(cmd?.handler({ sessionId: 123 })).rejects.toBeInstanceOf(RpcParamError);
    }

    await commands.get("autopilot.events")?.handler({
      cwd: "/tmp/project",
      kinds: ["user_interjected", "item_reattached"],
    });
    expect(events).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      kinds: ["user_interjected", "item_reattached"],
    });

    await commands.get("autopilot.next")?.handler({
      cwd: "/tmp/project",
      kinds: ["user_interjected", "item_reattached"],
    });
    expect(nextEvent).toHaveBeenLastCalledWith({
      cwd: "/tmp/project",
      kinds: ["user_interjected", "item_reattached"],
    });
  });
});
