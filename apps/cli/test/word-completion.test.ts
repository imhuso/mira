import { describe, expect, it } from "vitest";
import { CoreRpcRouter } from "@mira/app";
import { createKernel } from "@mira/kernel";
import { builtinPlugins } from "@mira/plugins-all";

const plugin = builtinPlugins.find((p) => p.id === "word-completion")!;

async function start(enabled?: boolean) {
  const kernel = createKernel(
    enabled === undefined ? {} : { pluginsConfig: { plugins: [{ id: plugin.id, enabled }] } },
  );
  kernel.registerAll([plugin]);
  const router = new CoreRpcRouter(kernel);
  await kernel.reconcile();
  const complete = (before: string) => router.dispatch("prompt.complete", { before });
  return { router, complete };
}

describe("prompt.complete with the word completion plugin", () => {
  it("is off until enabled", async () => {
    const { router, complete } = await start();
    await router.promptHistory.recordPrompt("please continue");
    await router.promptHistory.recordPrompt("please continue");
    expect(await complete("con")).toEqual({ suffix: null });
  });

  it("learns the stored history first and then each new prompt, but no excluded one", async () => {
    const { router, complete } = await start(true);
    await router.promptHistory.recordPrompt("please continue");
    await router.promptHistory.recordPrompt("please continue");
    expect(await complete("con")).toEqual({ suffix: "tinue" });

    expect(await complete("dep")).toEqual({ suffix: null });
    await router.promptHistory.recordPrompt("deploy");
    await router.promptHistory.recordPrompt("deploy");
    expect(await complete("dep")).toEqual({ suffix: "loy" });

    await router.promptHistory.recordPrompt("password=hunter zebra");
    await router.promptHistory.recordPrompt("password=hunter zebra");
    expect(await complete("zeb")).toEqual({ suffix: null });
  });
});
