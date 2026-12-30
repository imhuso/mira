import { expect, it } from "vitest";
import { createKernel, type PluginContext } from "../src/index.ts";

it("ctx.t follows the interface language and falls back to English, then to the key", async () => {
  let language = "zh-CN";
  let ctx: PluginContext | undefined;
  const kernel = createKernel({ language: () => language });
  kernel.register({
    id: "sample",
    api: "^1.1",
    builtin: true,
    locales: {
      en: { messages: { done: "Done: {{count}}", only: "English only" } },
      "zh-CN": { messages: { done: "完成：{{count}}" } },
    },
    apply(context) {
      ctx = context as PluginContext;
    },
  });
  await kernel.reconcile();

  expect(ctx!.t("done", { count: 2 })).toBe("完成：2");
  expect(ctx!.t("only")).toBe("English only");
  expect(ctx!.t("missing")).toBe("missing");
  language = "en";
  expect(ctx!.t("done", { count: 2 })).toBe("Done: 2");
  language = "fr";
  expect(ctx!.t("done", { count: 2 })).toBe("Done: 2");
});
