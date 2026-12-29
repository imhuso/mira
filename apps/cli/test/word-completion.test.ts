import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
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
  return { kernel, router, complete };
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

  it("does not learn background deliveries that an older version recorded as prompts", async () => {
    const { router, complete } = await start(true);
    const delivery =
      "## Background Delivery\n\nCheck the zqorbit value\n\n## Report: Done\n\n- Kind: agent.result\n- Source: coder-1\n\nok";
    const old = (id: string, text: string) => ({ id, text, count: 2, createdAt: 1, updatedAt: 1 });
    vi.spyOn(router.promptHistory, "search").mockResolvedValue([
      old("1", delivery),
      old("2", "open the xwidget page"),
    ]);
    expect(await complete("the zq")).toEqual({ suffix: null });
    expect(await complete("the xw")).toEqual({ suffix: "idget" });
    expect(await router.promptHistory.recordPrompt(delivery)).toMatchObject({ recorded: false });
  });

  it("learns from Claude Code only while the setting is on", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-word-completion-"));
    const line = JSON.stringify({ display: "please check the zqorbit value" });
    fs.writeFileSync(path.join(dir, "history.jsonl"), `${line}\n${line}\n`);
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    vi.stubEnv("CODEX_HOME", path.join(dir, "none"));
    try {
      const { kernel, complete } = await start(true);
      expect(await complete("the zq")).toEqual({ suffix: null });
      const use = (learnFromOtherTools: boolean) =>
        kernel.setPluginsConfig({
          plugins: [{ id: plugin.id, enabled: true, config: { learnFromOtherTools } }],
        });
      use(true);
      expect(await complete("the zq")).toEqual({ suffix: "orbit" });
      use(false);
      expect(await complete("the zq")).toEqual({ suffix: null });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
