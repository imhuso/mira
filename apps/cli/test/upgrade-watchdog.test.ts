import { describe, expect, it } from "vitest";
import { runsSinceCutover } from "../src/upgrade-watchdog.ts";

describe("runsSinceCutover", () => {
  it("counts candidate runs whether or not launchd restarted its count", () => {
    expect(runsSinceCutover(31, 29)).toBe(2);
    expect(runsSinceCutover(29, 29)).toBe(0);
    expect(runsSinceCutover(2, 29)).toBe(2);
  });
});
