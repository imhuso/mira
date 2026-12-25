import { describe, expect, it } from "vitest";
import { classifyUpgradeOutcome } from "../../../scripts/release-upgrade-outcome.ts";

describe("release:local upgrade outcome after non-zero daemon upgrade", () => {
  it("treats an already-switched background service as success", () => {
    expect(
      classifyUpgradeOutcome({ version: "0.0.4", currentVersionId: "0.0.5-abc" }, "0.0.5"),
    ).toBe("switched");
  });

  it("treats a staged target waiting for idle sessions as pending", () => {
    expect(
      classifyUpgradeOutcome(
        { version: "0.0.3", pendingRestart: true, stagedVersionIds: ["0.0.3-a", "0.0.5-b"] },
        "0.0.5",
      ),
    ).toBe("pending");
  });

  it("fails when pending restart belongs to another version or status is unavailable", () => {
    expect(
      classifyUpgradeOutcome(
        { version: "0.0.3", pendingRestart: true, stagedVersionIds: ["0.0.4-a"] },
        "0.0.5",
      ),
    ).toBe("failed");
    expect(classifyUpgradeOutcome({ version: "0.0.3" }, "0.0.5")).toBe("failed");
    expect(classifyUpgradeOutcome(undefined, "0.0.5")).toBe("failed");
    expect(classifyUpgradeOutcome({ currentVersionId: "0.0.5-beta.1-abc" }, "0.0.5")).toBe("failed");
  });

  it("does not treat the queried binary's own version as a switch", () => {
    // Shape returned by `daemon status --json` against a non-production MIRA_HOME.
    expect(
      classifyUpgradeOutcome({ version: "0.0.5", currentVersionId: undefined }, "0.0.5"),
    ).toBe("failed");
    expect(
      classifyUpgradeOutcome({ version: "0.0.5", currentVersionId: "0.0.4-abc" }, "0.0.5"),
    ).toBe("failed");
  });
});
