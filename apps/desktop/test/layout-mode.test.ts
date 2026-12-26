import { describe, expect, it } from "vitest";
import {
  LAYOUT_MEDIUM_MIN,
  LAYOUT_WIDE_MIN,
  layoutModeForWidth,
} from "../src/lib/layout-mode.ts";

describe("layoutModeForWidth", () => {
  it("splits tiers exactly at 700 and 1024", () => {
    expect(LAYOUT_MEDIUM_MIN).toBe(700);
    expect(LAYOUT_WIDE_MIN).toBe(1024);
    expect(layoutModeForWidth(699)).toBe("compact");
    expect(layoutModeForWidth(700)).toBe("medium");
    expect(layoutModeForWidth(1023)).toBe("medium");
    expect(layoutModeForWidth(1024)).toBe("wide");
  });

  it("maps fractional widths between integer boundaries to the lower tier", () => {
    expect(layoutModeForWidth(699.5)).toBe("compact");
    expect(layoutModeForWidth(1023.9)).toBe("medium");
  });

  it("covers the reference viewports", () => {
    expect(layoutModeForWidth(390)).toBe("compact");
    expect(layoutModeForWidth(820)).toBe("medium");
    expect(layoutModeForWidth(1440)).toBe("wide");
    expect(layoutModeForWidth(0)).toBe("compact");
  });

  it("falls back to wide when no width is measurable", () => {
    expect(layoutModeForWidth(Number.NaN)).toBe("wide");
    expect(layoutModeForWidth(Number.POSITIVE_INFINITY)).toBe("wide");
  });
});
