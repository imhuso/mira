import { createKernel, definePlugin } from "@mira/kernel";
import {
  UI_BANNER_UPDATED_TOPIC,
  UI_COMPOSER_TOP_CONTRIBUTION_POINT,
  type UiBannerContribution,
} from "@mira/ui-api";
import { expect, it } from "vitest";
import { CoreRpcRouter } from "../src/index.ts";

it("ui.banners orders visible banners, skips hidden and throwing ones, and signals plugin changes", async () => {
  const kernel = createKernel();
  const router = new CoreRpcRouter(kernel);
  const contributions: Omit<UiBannerContribution, "slot" | "title">[] = [
    { id: "late", order: 20, provide: ({ sessionId }) => ({ title: `late ${sessionId}`, status: "done" }) },
    { id: "hidden", order: 5, provide: () => null },
    {
      id: "broken",
      order: 1,
      provide: () => {
        throw new Error("boom");
      },
    },
    { id: "early", order: 10, provide: async () => ({ title: "early", status: "running" }) },
  ];
  let updates = 0;
  kernel.events.on(UI_BANNER_UPDATED_TOPIC, () => {
    updates += 1;
  });
  kernel.register(
    definePlugin({
      id: "demo",
      builtin: true,
      api: "^1",
      extensionPoints: [UI_COMPOSER_TOP_CONTRIBUTION_POINT],
      apply(ctx) {
        for (const item of contributions) {
          ctx.contribute(UI_COMPOSER_TOP_CONTRIBUTION_POINT, {
            ...item,
            slot: UI_COMPOSER_TOP_CONTRIBUTION_POINT,
            title: item.id,
          });
        }
      },
    }),
  );
  await kernel.reconcile();
  expect(updates).toBeGreaterThan(0);
  expect(await router.dispatch("ui.banners", { sessionId: "s1" })).toEqual([
    { id: "early", pluginId: "demo", banner: { title: "early", status: "running" } },
    { id: "late", pluginId: "demo", banner: { title: "late s1", status: "done" } },
  ]);

  kernel.setPluginEnabled("demo", false);
  await kernel.reconcile();
  expect(await router.dispatch("ui.banners", {})).toEqual([]);
});
