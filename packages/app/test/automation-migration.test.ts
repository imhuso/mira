import type { AutomationRecord } from "@mira/store-api";
import { describe, expect, it } from "vitest";
import { migrateAutomationRecord } from "../src/automation-service.ts";

function rec(action: Record<string, unknown>): AutomationRecord {
  return {
    id: "auto_1",
    name: "issues",
    scope: { kind: "global" },
    enabled: true,
    trigger: { kind: "manual" },
    action: action as unknown as AutomationRecord["action"],
    policy: {
      overlap: "skip",
      catchUp: "skip",
      jitterSeconds: 0,
    } as AutomationRecord["policy"],
    createdAt: 1,
    updatedAt: 1,
    state: {} as AutomationRecord["state"],
  };
}

describe("migrateAutomationRecord", () => {
  it.each([
    ["merge", "auto"],
    ["merge_if_safe", "auto"],
    ["merge-if-safe", "auto"],
    ["follow", "pr"],
    ["implement", "pr"],
    ["draft_pr", "pr"],
  ])("maps stored deliveryTarget %s -> %s and drops unattended", (legacy, expected) => {
    const out = migrateAutomationRecord(
      rec({
        kind: "command",
        command: "github.start",
        args: { number: 1, deliveryTarget: legacy },
        unattended: true,
      }),
    );
    expect(out?.action).toEqual({
      kind: "command",
      command: "github.start",
      args: { number: 1, deliveryTarget: expected },
    });
  });

  it("renames the legacy `delivery` arg", () => {
    const out = migrateAutomationRecord(
      rec({ kind: "command", command: "github.start-auto", args: { delivery: "merge" } }),
    );
    expect(out?.action).toEqual({
      kind: "command",
      command: "github.start-auto",
      args: { deliveryTarget: "auto" },
    });
  });

  it("drops unattended from prompt actions", () => {
    const out = migrateAutomationRecord(
      rec({ kind: "prompt", prompt: "hi", session: "new", unattended: false }),
    );
    expect(out?.action).toEqual({ kind: "prompt", prompt: "hi", session: "new" });
  });

  it("leaves already-migrated records untouched", () => {
    expect(
      migrateAutomationRecord(
        rec({ kind: "command", command: "github.start", args: { deliveryTarget: "pr" } }),
      ),
    ).toBeUndefined();
    expect(migrateAutomationRecord(rec({ kind: "notify", message: "x" }))).toBeUndefined();
  });
});
