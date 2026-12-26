import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import {
  SESSION_EVENT_TOPIC,
  SESSION_UPDATED_TOPIC,
  SESSION_USER_PROMPT_TOPIC,
} from "../src/session-service.ts";
import {
  AutoContinueGuard,
  TOOL_LOOP_THRESHOLD,
  attachAutoContinueGuard,
  type AutoContinueTrip,
} from "../src/auto-continue-guard.ts";

const SID = "s1";

function setup() {
  let clock = 1_000;
  const kernel = createKernel();
  const timers = { seq: 0, pending: new Map<number, () => void>() };
  const guard = new AutoContinueGuard({
    now: () => clock,
    backoffMs: [0, 30_000, 120_000],
    setTimer: (fn) => {
      timers.seq += 1;
      timers.pending.set(timers.seq, fn);
      return timers.seq;
    },
    clearTimer: (t) => timers.pending.delete(t as number),
  });
  attachAutoContinueGuard(kernel, guard);
  const trips: AutoContinueTrip[] = [];
  guard.onTrip((t) => trips.push(t));
  let toolSeq = 0;
  const turn = (tools: { name: string; input?: unknown; output?: unknown }[]) => {
    clock += 1_000;
    kernel.events.emit(SESSION_UPDATED_TOPIC, { id: SID, status: "running" });
    for (const t of tools) {
      const id = `t${++toolSeq}`;
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: SID,
        event: { type: "tool.start", id, name: t.name, input: t.input ?? {} },
      });
      kernel.events.emit(SESSION_EVENT_TOPIC, {
        sessionId: SID,
        event: { type: "tool.end", id, output: t.output ?? "ok" },
      });
    }
    clock += 1_000;
    kernel.events.emit(SESSION_UPDATED_TOPIC, { id: SID, status: "idle" });
  };
  return { kernel, guard, trips, turn, timers, now: () => clock };
}

describe("AutoContinueGuard", () => {
  it("does not continue after a blocked outcome reported this turn, with no ledger blocker", () => {
    const { guard, turn, now } = setup();
    for (let i = 0; i < 3; i += 1) {
      turn([{ name: "report_outcome", input: { state: "blocked", i } }]);
      const d = guard.check(SID, "unattended-resume", {
        state: "blocked",
        summary: "x",
        source: "reported",
        updatedAt: now() - 500,
      });
      expect(d.allow).toBe(false);
      if (!d.allow) expect(d.rule).toBe("terminal-outcome");
    }
  });

  it("ignores a stale terminal outcome from an earlier turn", () => {
    const { guard, turn } = setup();
    const stale = { state: "blocked" as const, summary: "x", source: "reported" as const, updatedAt: 0 };
    turn([{ name: "read", input: { p: 1 } }]);
    expect(guard.check(SID, "unattended-resume", stale).allow).toBe(true);
  });

  it("trips on the second system turn with an identical fingerprint", () => {
    const { guard, turn, trips } = setup();
    turn([{ name: "read", input: { p: 1 } }]);
    expect(guard.check(SID, "unattended-resume").allow).toBe(true);
    turn([{ name: "bash", input: { c: "ls" }, output: "a" }]);
    expect(guard.check(SID, "unattended-resume").allow).toBe(true);
    turn([{ name: "bash", input: { c: "ls" }, output: "a" }]);
    const d = guard.check(SID, "unattended-resume");
    expect(d).toMatchObject({ allow: false, rule: "fingerprint-repeat", tripped: true });
    expect(trips.map((t) => t.rule)).toEqual(["fingerprint-repeat"]);
    expect(guard.check(SID, "reminder")).toMatchObject({ allow: false, rule: "tripped", tripped: false });
  });

  it("treats a system turn that only calls registration tools as idle", () => {
    const { guard, turn } = setup();
    turn([{ name: "read" }]);
    expect(guard.check(SID, "unattended-resume").allow).toBe(true);
    turn([
      { name: "unattended_log", input: { kind: "decision" } },
      { name: "report_outcome", input: { state: "background" } },
    ]);
    expect(guard.check(SID, "unattended-resume")).toMatchObject({ allow: false, rule: "registration-only" });
  });

  it("injects a correction after repeated tool loops, then trips", () => {
    const { guard, turn } = setup();
    for (let i = 0; i < TOOL_LOOP_THRESHOLD; i += 1) turn([{ name: "grep", input: { q: "x" }, output: i }]);
    const first = guard.check(SID, "goal-continue");
    expect(first.allow && first.correction).toContain("tool_call_loop_detected");
    turn([{ name: "grep", input: { q: "x" }, output: "again" }]);
    expect(guard.check(SID, "goal-continue")).toMatchObject({ allow: false, rule: "tool-loop" });
  });

  it("backs off between system continues", () => {
    const { guard, turn } = setup();
    const delays: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      turn([{ name: "read", input: { i } }]);
      const d = guard.check(SID, "unattended-resume");
      if (d.allow) delays.push(d.delayMs);
    }
    expect(delays).toEqual([0, 30_000, 120_000, 120_000]);
  });

  it("human input resets a tripped breaker and cancels a queued continue", () => {
    const { kernel, guard, turn, timers } = setup();
    turn([{ name: "read" }]);
    guard.check(SID, "unattended-resume");
    turn([{ name: "read", input: { a: 1 } }]);
    const d = guard.check(SID, "unattended-resume");
    expect(d).toMatchObject({ allow: true, delayMs: 30_000 });
    let fired = false;
    if (d.allow) guard.schedule(SID, d.delayMs, () => (fired = true));
    expect(timers.pending.size).toBe(1);
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, { sessionId: SID, source: "user" });
    expect(timers.pending.size).toBe(0);
    expect(fired).toBe(false);

    turn([{ name: "read", input: { a: 2 } }]);
    guard.check(SID, "unattended-resume");
    turn([{ name: "read", input: { a: 3 } }]);
    guard.check(SID, "unattended-resume");
    turn([{ name: "read", input: { a: 3 } }]);
    expect(guard.check(SID, "unattended-resume").allow).toBe(false);
    expect(guard.isTripped(SID)).toBe(true);
    kernel.events.emit(SESSION_USER_PROMPT_TOPIC, { sessionId: SID, source: "user" });
    expect(guard.isTripped(SID)).toBe(false);
    // Fresh chain: the first turn after a human prompt is not a system turn, so it cannot trip.
    turn([{ name: "unattended_log" }]);
    expect(guard.check(SID, "unattended-resume")).toMatchObject({ allow: true, delayMs: 0 });
  });
});
