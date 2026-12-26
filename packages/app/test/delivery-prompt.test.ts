import { createKernel } from "@mira/kernel";
import type { SessionDeliveryState, SessionDeliveryStatus } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { AppPluginHost, type AppPluginHostOptions } from "../src/app-plugin-host.ts";
import { buildDeliveryContinuePrompt } from "../src/session/delivery-prompt.ts";

const CJK_RE = /\p{Script=Han}/u;

function status(state: SessionDeliveryState): SessionDeliveryStatus {
  return {
    sessionId: "s1",
    target: "worktree",
    state,
    archivable: false,
    shared: false,
    branch: "fix/x",
    path: "/repo/x",
    reason: "English-only reason",
    checkedAt: 0,
    ...(state === "uncommitted" ? { uncommittedFiles: ["src/a.ts"] } : {}),
    ...(state === "unpushed" ? { unpushedCommits: 2 } : {}),
    ...(state === "pr_open" ? { pr: { number: 42, state: "open" as const } } : {}),
  };
}

describe("delivery continue prompt language", () => {
  it.each([
    ["uncommitted", "src/a.ts"],
    ["unpushed", "2"],
    ["no_pr", "PR"],
    ["pr_open", "#42"],
  ] as const)("renders %s in either language with the same facts", (state, fact) => {
    const zh = buildDeliveryContinuePrompt(status(state), "zh");
    const en = buildDeliveryContinuePrompt(status(state), "en");
    expect(zh).toContain("交付检查");
    expect(zh).not.toContain("English-only reason");
    expect(CJK_RE.test(en)).toBe(false);
    for (const text of [zh, en]) {
      expect(text).toContain("fix/x");
      expect(text).toContain("/repo/x");
      if (state !== "no_pr") expect(text).toContain(fact);
    }
  });

  it("keeps the raw check error when the status is unknown", () => {
    const delivery = { ...status("unknown"), error: "gh: not logged in" };
    expect(buildDeliveryContinuePrompt(delivery, "zh")).toContain("gh: not logged in");
    expect(buildDeliveryContinuePrompt(delivery, "en")).toContain("gh: not logged in");
  });

  it("exposes the live interface language to plugins", () => {
    const kernel = createKernel();
    let language = "zh-CN";
    kernel.services.register("mira.config.store", { read: () => ({ language }) }, "test");
    const app = new AppPluginHost({ kernel } as AppPluginHostOptions).forPlugin("p");
    expect(app.uiLanguage()).toBe("zh");
    language = "en";
    expect(app.uiLanguage()).toBe("en");
  });
});
