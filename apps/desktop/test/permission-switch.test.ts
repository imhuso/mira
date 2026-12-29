import { describe, expect, it, vi } from "vitest";
import {
  nextPermissionCycleKey,
  switchSessionPermission,
  type PermissionState,
} from "../src/lib/permission-switch.ts";

describe("nextPermissionCycleKey", () => {
  it("cycles through every mode except turbo", () => {
    expect(nextPermissionCycleKey("plan")).toBe("review");
    expect(nextPermissionCycleKey("review")).toBe("default");
    expect(nextPermissionCycleKey("default")).toBe("auto");
    expect(nextPermissionCycleKey("auto")).toBe("plan");
  });

  it("skips modes the runtime does not support and an unavailable plan", () => {
    const supportedModes = ["default", "turbo"] as const;
    expect(nextPermissionCycleKey("plan", { supportedModes })).toBe("default");
    expect(nextPermissionCycleKey("default", { supportedModes })).toBe("plan");
    expect(nextPermissionCycleKey("auto", { planAvailable: false })).toBe("review");
    expect(nextPermissionCycleKey("default", { supportedModes, planAvailable: false })).toBeNull();
  });

  it("leaves turbo for a safe supported mode and never enters it", () => {
    expect(nextPermissionCycleKey("turbo")).toBe("default");
    expect(nextPermissionCycleKey("turbo", { supportedModes: ["review", "turbo"] })).toBe("review");
    expect(nextPermissionCycleKey("turbo", { supportedModes: ["turbo"] })).toBeNull();
    for (const key of ["plan", "review", "default", "auto", "turbo"] as const) {
      expect(nextPermissionCycleKey(key)).not.toBe("turbo");
    }
  });
});

describe("switchSessionPermission", () => {
  const planning: PermissionState = { plan: true, mode: "default", source: "settings" };
  const idle: PermissionState = { plan: false, mode: "default", source: "settings" };

  it("sets the mode before leaving the plan", async () => {
    const dispatch = vi.fn(async (_name: string, _payload: Record<string, unknown>) => ({}));
    const res = await switchSessionPermission(dispatch, "order", planning, {
      plan: false,
      mode: "auto",
    });
    expect(dispatch.mock.calls.map(([name]) => name)).toEqual([
      "session.setPermissionMode",
      "session.plan.off",
    ]);
    expect(res).toEqual({
      before: planning,
      state: { plan: false, mode: "auto", source: "session" },
    });
  });

  it("puts the mode back when leaving the plan fails", async () => {
    const dispatch = vi.fn(async (name: string, _payload: Record<string, unknown>) => {
      if (name === "session.plan.off") throw new Error("nope");
    });
    const res = await switchSessionPermission(dispatch, "partial", planning, {
      plan: false,
      mode: "auto",
    });
    expect(dispatch.mock.calls.at(-1)).toEqual([
      "session.setPermissionMode",
      { sessionId: "partial", mode: "default" },
    ]);
    expect(res.error).toBeInstanceOf(Error);
    expect(res.state).toMatchObject({ plan: true, mode: "default" });
  });

  it("reports what Core really holds when the revert fails too", async () => {
    let modeCalls = 0;
    const res = await switchSessionPermission(
      async (name) => {
        if (name === "session.plan.off" || ++modeCalls > 1) throw new Error("offline");
      },
      "stuck",
      planning,
      { plan: false, mode: "auto" },
    );
    expect(res.state).toEqual({ plan: true, mode: "auto", source: "session" });
  });

  it("starts a queued change from what the failed one before it left behind", async () => {
    const calls: unknown[] = [];
    const dispatch = async (_name: string, payload: Record<string, unknown>) => {
      calls.push(payload.mode);
      if (payload.mode === "auto") throw new Error("nope");
      if (payload.mode === "review") throw new Error("nope");
    };
    const first = switchSessionPermission(dispatch, "queue", idle, { plan: false, mode: "auto" });
    const second = switchSessionPermission(
      dispatch,
      "queue",
      { plan: false, mode: "auto", source: "session" },
      { plan: false, mode: "review" },
    );
    expect((await first).state).toEqual(idle);
    expect(await second).toMatchObject({ before: idle, state: idle });
    expect(calls).toEqual(["auto", "review"]);
  });
});
