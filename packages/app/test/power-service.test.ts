import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { PowerStatusSnapshot } from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  parseMiraConfig,
  POWER_CHANGED_TOPIC,
  POWER_STATUS_ITEM_ID,
  PowerService,
  RUNTIME_BACKGROUND_ACTIVITY_TOPIC,
  serializeMiraConfig,
  type PowerClock,
  type SleepInhibitor,
} from "../src/index.ts";

class FakeClock implements PowerClock {
  private currentTime = 1_000_000;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { readonly fireAt: number; readonly fn: () => void }
  >();

  now = (): number => this.currentTime;

  setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.currentTime + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    this.timers.delete(handle as unknown as number);
  };

  advance(ms: number): void {
    const target = this.currentTime + ms;
    while (true) {
      let nextEntry: [number, { readonly fireAt: number; readonly fn: () => void }] | undefined;
      for (const entry of this.timers.entries()) {
        if (entry[1].fireAt <= target) {
          if (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) {
        break;
      }
      const [id, timer] = nextEntry;
      this.timers.delete(id);
      this.currentTime = timer.fireAt;
      timer.fn();
    }
    this.currentTime = target;
  }
}

class FakeInhibitor implements SleepInhibitor {
  supported = true;
  unsupportedReason?: string;
  acquireCount = 0;
  releaseCount = 0;
  throwOnAcquire = false;
  failUnsupportedOnAcquire = false;

  async acquire(_reason: string): Promise<void> {
    this.acquireCount += 1;
    if (this.throwOnAcquire) {
      throw new Error("simulated inhibitor error");
    }
    if (this.failUnsupportedOnAcquire) {
      this.supported = false;
      this.unsupportedReason = "simulated unsupported";
    }
  }

  async release(): Promise<void> {
    this.releaseCount += 1;
  }
}

const tempDirs: string[] = [];

function createTempConfigStore(): MiraConfigStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-power-test-"));
  tempDirs.push(dir);
  return new MiraConfigStore(path.join(dir, "config.yml"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("mira-config power section validation", () => {
  it("validates fields individually, warns and drops invalid values while keeping valid ones", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const parsed = parseMiraConfig(`
power:
  keepRunning: false
  preventSleep: "yes"
  graceSeconds: 9999
  maxHoldMinutes: 240
`);
      expect(parsed.power).toEqual({
        keepRunning: false,
        maxHoldMinutes: 240,
      });
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("omits default power values on serialization and preserves non-defaults", () => {
    const yamlDefault = serializeMiraConfig({
      power: {
        keepRunning: true,
        preventSleep: false,
        graceSeconds: 300,
        maxHoldMinutes: 480,
      },
    });
    expect(yamlDefault.trim()).toBe("{}");

    const yamlCustom = serializeMiraConfig({
      power: {
        keepRunning: false,
        preventSleep: true,
        graceSeconds: 0,
        maxHoldMinutes: 60,
      },
    });
    const roundTripped = parseMiraConfig(yamlCustom);
    expect(roundTripped.power).toEqual({
      keepRunning: false,
      preventSleep: true,
      graceSeconds: 0,
      maxHoldMinutes: 60,
    });
  });
});

describe("PowerService state machine (fake clock)", () => {
  it("busy -> idle -> busy within grace reuses assertion without releasing or re-acquiring, then releases on grace expiry", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    const configStore = createTempConfigStore();
    const events: PowerStatusSnapshot[] = [];
    kernel.events.on(POWER_CHANGED_TOPIC, (p) => {
      events.push(p as PowerStatusSnapshot);
    });

    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });

    await power.updateConfig({ preventSleep: true, graceSeconds: 120 });
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.acquireCount).toBe(0);

    // Become busy -> holding, acquire once
    power.setBackgroundActivity("task-1", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(1);
    expect(inhibitor.releaseCount).toBe(0);

    // Become idle -> grace (still holding assertion)
    power.setBackgroundActivity("task-1", 0);
    await power.flush();
    expect(power.getStatus().state).toBe("grace");
    expect(power.getStatus().graceRemainingSeconds).toBe(120);
    expect(inhibitor.acquireCount).toBe(1);
    expect(inhibitor.releaseCount).toBe(0);

    // Advance 60s (still in grace), then become busy again -> holding, NO release and NO re-acquire
    clock.advance(60_000);
    expect(power.getStatus().graceRemainingSeconds).toBe(60);

    power.setBackgroundActivity("task-2", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(1);
    expect(inhibitor.releaseCount).toBe(0);

    // Become idle again -> new full 120s grace
    power.setBackgroundActivity("task-2", 0);
    await power.flush();
    expect(power.getStatus().state).toBe("grace");
    expect(power.getStatus().graceRemainingSeconds).toBe(120);

    // Advance 119s -> still in grace
    clock.advance(119_000);
    await power.flush();
    expect(power.getStatus().state).toBe("grace");
    expect(inhibitor.releaseCount).toBe(0);

    // Advance final 1s -> grace expires -> idle & release
    clock.advance(1_000);
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.acquireCount).toBe(1);
    expect(inhibitor.releaseCount).toBe(1);
    expect(events[events.length - 1]?.reason).toBe("grace-expired");

    await power.dispose();
  });

  it("releases immediately on idle when graceSeconds=0", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    const configStore = createTempConfigStore();
    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });

    await power.updateConfig({ preventSleep: true, graceSeconds: 0 });
    power.setBackgroundActivity("job", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(1);

    power.setBackgroundActivity("job", 0);
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.releaseCount).toBe(1);

    await power.dispose();
  });

  it("enforces maxHoldMinutes, emits reason='max-hold', and requires an idle transition before re-acquiring", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    const configStore = createTempConfigStore();
    const events: PowerStatusSnapshot[] = [];
    kernel.events.on(POWER_CHANGED_TOPIC, (p) => {
      events.push(p as PowerStatusSnapshot);
    });

    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });

    await power.updateConfig({
      preventSleep: true,
      graceSeconds: 120,
      maxHoldMinutes: 10,
    });

    power.setBackgroundActivity("stuck-task", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(1);

    // Advance 10 minutes -> max-hold fires
    clock.advance(10 * 60_000);
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(power.getStatus().maxHoldReached).toBe(true);
    expect(inhibitor.releaseCount).toBe(1);
    expect(events[events.length - 1]?.reason).toBe("max-hold");

    // Another busy signal while still busy must NOT re-acquire
    power.setBackgroundActivity("another-task", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.acquireCount).toBe(1);

    // All tasks become idle -> clears maxHoldExhausted
    power.setBackgroundActivity("stuck-task", 0);
    power.setBackgroundActivity("another-task", 0);
    await power.flush();
    expect(power.getStatus().maxHoldReached).toBe(false);

    // Now a new busy task CAN acquire again
    power.setBackgroundActivity("fresh-task", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(2);

    await power.dispose();
  });

  it("applies hot config updates immediately (preventSleep toggle & graceSeconds recalculation)", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    const configStore = createTempConfigStore();
    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });

    // Start busy while preventSleep is false -> stays idle
    power.setBackgroundActivity("bg", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.acquireCount).toBe(0);

    // Hot-enable preventSleep while busy -> immediately acquires
    await power.updateConfig({ preventSleep: true, graceSeconds: 120 });
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(1);

    // Enter grace and advance 40s
    power.setBackgroundActivity("bg", 0);
    await power.flush();
    clock.advance(40_000);
    expect(power.getStatus().state).toBe("grace");
    expect(power.getStatus().graceRemainingSeconds).toBe(80);

    // Hot-shorten graceSeconds to 60s -> remaining becomes 20s
    await power.updateConfig({ graceSeconds: 60 });
    expect(power.getStatus().state).toBe("grace");
    expect(power.getStatus().graceRemainingSeconds).toBe(20);

    // Hot-shorten graceSeconds to 30s (already elapsed 40s) -> releases immediately
    await power.updateConfig({ graceSeconds: 30 });
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.releaseCount).toBe(1);

    // Re-enter holding, then hot-disable preventSleep -> releases immediately
    power.setBackgroundActivity("bg", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.acquireCount).toBe(2);

    await power.updateConfig({ preventSleep: false });
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.releaseCount).toBe(2);

    await power.dispose();
  });

  it("fails open when inhibitor throws or reports unsupported", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    inhibitor.failUnsupportedOnAcquire = true;
    const configStore = createTempConfigStore();
    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });

    await power.updateConfig({ preventSleep: true });
    power.setBackgroundActivity("bg", 1);
    await power.flush();

    expect(power.getStatus().supported).toBe(false);
    expect(power.getStatus().state).toBe("idle");
    await power.dispose();
  });

  it("exposes power.get / power.set RPC commands and contributes ui.status item", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    const configStore = createTempConfigStore();
    kernel.services.register("mira.config.store", configStore, "test");

    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });
    const router = new CoreRpcRouter(kernel);

    const updated = (await router.dispatch("power.set", {
      keepRunning: false,
      preventSleep: true,
      grace: 45,
      maxHold: 90,
    })) as PowerStatusSnapshot;

    expect(updated.config).toEqual({
      keepRunning: false,
      preventSleep: true,
      graceSeconds: 45,
      maxHoldMinutes: 90,
    });

    // Trigger background activity via runtime event topic
    kernel.events.emit(RUNTIME_BACKGROUND_ACTIVITY_TOPIC, {
      sourceId: "subagent-1",
      activeCount: 1,
    });
    await power.flush();

    const status = (await router.dispatch("power.get", {})) as PowerStatusSnapshot;
    expect(status.state).toBe("holding");

    // Verify ui.status contributor returns power.sleep item
    const contributors = kernel.contributions.getEntries<{
      id: string;
      provide: (ctx: { sessionId: string; cwd: string; runtimeId: string }) => unknown;
    }>("ui.status");
    const powerContrib = contributors.find((c) => c.item.id === POWER_STATUS_ITEM_ID);
    expect(powerContrib).toBeDefined();
    const item = powerContrib!.item.provide({
      sessionId: "s1",
      cwd: ".",
      runtimeId: "pi",
    }) as { id: string; text: string } | null;
    expect(item?.id).toBe(POWER_STATUS_ITEM_ID);
    expect(item?.text).toContain("Preventing sleep");

    await power.dispose();
    expect(inhibitor.releaseCount).toBe(1);
  });

  it("stays holding and cancels grace countdown while autopilot is enabled", async () => {
    const kernel = createKernel();
    const clock = new FakeClock();
    const inhibitor = new FakeInhibitor();
    const configStore = createTempConfigStore();

    let autopilotActive = false;
    kernel.services.register(
      "autopilot",
      { hasActiveRuns: () => autopilotActive },
      "test",
    );

    const power = new PowerService(kernel, {
      configStore,
      inhibitor,
      clock,
      warn: () => {},
    });
    await power.updateConfig({ preventSleep: true, graceSeconds: 60 });

    // Start with background work, then stop it to enter grace countdown
    power.setBackgroundActivity("bg", 1);
    await power.flush();
    expect(power.getStatus().state).toBe("holding");

    power.setBackgroundActivity("bg", 0);
    await power.flush();
    expect(power.getStatus().state).toBe("grace");

    // Autopilot turns active -> grace is immediately cancelled and returns to holding
    autopilotActive = true;
    kernel.events.emit("autopilot.updated", { enabled: true });
    await power.flush();
    expect(power.getStatus().state).toBe("holding");
    expect(power.isBusy()).toBe(true);

    // Passing past original grace duration must NOT release sleep assertion
    clock.advance(120_000);
    expect(power.getStatus().state).toBe("holding");
    expect(inhibitor.releaseCount).toBe(0);

    // Autopilot stops -> enters grace countdown normally, then releases on expiry
    autopilotActive = false;
    kernel.events.emit("autopilot.updated", { enabled: false });
    await power.flush();
    expect(power.getStatus().state).toBe("grace");
    expect(power.isBusy()).toBe(false);

    clock.advance(60_000);
    await power.flush();
    expect(power.getStatus().state).toBe("idle");
    expect(inhibitor.releaseCount).toBe(1);

    await power.dispose();
  });
});
