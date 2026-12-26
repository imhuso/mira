import type { UiBanner } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { bannerPercent, mergeBannerSlots } from "../src/components/PluginBanners.tsx";

const banner: UiBanner = { title: "Build", status: "running" };

describe("plugin banners", () => {
  it("clamps progress and treats a finished banner without steps as full", () => {
    expect(bannerPercent({ status: "running", completed: 26, total: 52 })).toBe(50);
    expect(bannerPercent({ status: "running", completed: 60, total: 52 })).toBe(100);
    expect(bannerPercent({ status: "running" })).toBe(0);
    expect(bannerPercent({ status: "done" })).toBe(100);
  });

  it("keeps a removed banner as an empty slot and refills the slot when it returns", () => {
    const shown = mergeBannerSlots([], [{ id: "a", pluginId: "p", banner }]);
    const hidden = mergeBannerSlots(shown, []);
    expect(hidden).toEqual([{ id: "a", banner: null }]);
    expect(mergeBannerSlots(hidden, [{ id: "a", pluginId: "p", banner }])).toEqual([
      { id: "a", banner },
    ]);
  });
});
