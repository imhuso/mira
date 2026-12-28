import { describe, expect, it } from "vitest";
import { CoreRpcRouter } from "@mira/app";
import { createKernel, definePlugin } from "@mira/kernel";
import { builtinPlugins } from "@mira/plugins-all";
import { COMPOSER_COMPLETION_CONTRIBUTION_POINT, type ComposerCompletionProvider } from "@mira/ui-api";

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
    await router.promptHistory.recordPrompt("check the zqorbit value");
    await router.promptHistory.recordPrompt("check the zqorbit value");
    expect(await complete("the zq")).toEqual({ suffix: "orbit" });

    expect(await complete("the xw")).not.toEqual({ suffix: "idget" });
    await router.promptHistory.recordPrompt("open the xwidget page");
    await router.promptHistory.recordPrompt("open the xwidget page");
    expect(await complete("the xw")).toEqual({ suffix: "idget" });

    await router.promptHistory.recordPrompt("password=x and the qzorblat value");
    await router.promptHistory.recordPrompt("password=x and the qzorblat value");
    expect(await complete("the qzor")).toEqual({ suffix: null });
  });

  it("learns the oldest prompts first, so recent ones count as recent", async () => {
    const learned: string[] = [];
    const kernel = createKernel({ pluginsConfig: { plugins: [{ id: "test", enabled: true }] } });
    kernel.registerAll([
      definePlugin({
        id: "test",
        name: "test",
        version: "1.0.0",
        api: "^1",
        extensionPoints: [COMPOSER_COMPLETION_CONTRIBUTION_POINT],
        apply(ctx) {
          ctx.contribute<ComposerCompletionProvider>(COMPOSER_COMPLETION_CONTRIBUTION_POINT, {
            id: "test",
            learn: (prompts) => learned.push(...prompts.map((p) => p.text)),
            complete: () => null,
          });
        },
      }),
    ]);
    const router = new CoreRpcRouter(kernel);
    await kernel.reconcile();
    for (let i = 0; i < 3; i++) {
      await router.promptHistory.recordPrompt(`prompt ${i}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await router.dispatch("prompt.complete", { before: "p" });
    expect(learned).toEqual(["prompt 0", "prompt 1", "prompt 2"]);
  });
});
