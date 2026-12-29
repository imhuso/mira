import { describe, expect, it } from "vitest";
import {
  RENDERER_RECOVERY_MAX_RELOADS,
  RENDERER_RECOVERY_WINDOW_MS,
  RendererRecoveryPolicy,
} from "../renderer-recovery.ts";

describe("renderer recovery", () => {
  it("reloads a killed renderer, then prompts once it keeps dying", () => {
    const policy = new RendererRecoveryPolicy();
    for (let i = 0; i < RENDERER_RECOVERY_MAX_RELOADS; i++) {
      expect(policy.next("killed", i)).toBe("reload");
    }
    expect(policy.next("crashed", 10)).toBe("prompt");
    policy.reset();
    expect(policy.next("crashed", 11)).toBe("reload");
  });

  it("forgets old crashes and ignores a clean exit", () => {
    const policy = new RendererRecoveryPolicy();
    for (let i = 0; i < RENDERER_RECOVERY_MAX_RELOADS; i++) policy.next("oom", 0);
    expect(policy.next("clean-exit", 1)).toBe("ignore");
    expect(policy.next("oom", RENDERER_RECOVERY_WINDOW_MS)).toBe("reload");
  });
});
