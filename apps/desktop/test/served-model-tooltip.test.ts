import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { ServedModelTooltipContent } from "../src/components/stream/MessageBody.tsx";

describe("ServedModelTooltipContent", () => {
  it("renders long served model and routed-via identifiers in full and lets them wrap", async () => {
    await i18n.changeLanguage("zh-CN");
    const model = "opendesign/deepseek-v4.1-flash-ultra-long-identifier-1234567890";
    const via = "group/deepseek-v4.1-flash-ultra-long-routing-group-identifier-1234567890";
    const html = renderToStaticMarkup(
      createElement(ServedModelTooltipContent, { model, via, brand: "deepseek" }),
    );

    expect(html).toContain("本轮实际应答");
    expect(html).toContain("路由自");
    expect(html).toContain(model);
    expect(html).toContain(via);
    // Sized by max-content, capped by the viewport.
    expect(html).toContain("data-model-identity-card");
    expect(html).toContain("w-max");
    expect(html).toContain("max-w-[calc(100vw-48px)]");
    // Long identifiers wrap once the cap is hit instead of being clipped.
    expect(html).toContain("break-all");
    expect(html).toContain("break-words");
    expect(html).not.toContain("truncate");
    const refClass = html.match(/<span class="([^"]*select-text[^"]*)">/)?.[1];
    expect(refClass).toContain("break-all");
    expect(refClass).not.toContain("whitespace-nowrap");
  });

  it("omits routed-via row when via is absent and localizes in English", async () => {
    await i18n.changeLanguage("en");
    const html = renderToStaticMarkup(
      createElement(ServedModelTooltipContent, {
        model: "opendesign/deepseek-v4.1-flash",
      }),
    );

    expect(html).toContain("Answered by");
    expect(html).toContain("opendesign/deepseek-v4.1-flash");
    expect(html).not.toContain("Routed via");
  });
});

describe("resolveModelIdentityDetail", () => {
  it("separates supplier from the channel provider for gateway models", async () => {
    const { resolveModelIdentityDetail } = await import(
      "../src/components/models/ModelIdentityCard.tsx"
    );
    const detail = resolveModelIdentityDetail(
      { model: "magpie/opendesign/deepseek-v4.1-flash" },
      [],
      [{ id: "magpie", label: "Magpie", api: "openai-completions", baseUrl: "" }],
    );
    expect(detail?.name).toBe("deepseek-v4.1-flash");
    expect(detail?.vendor).toBe("Opendesign");
    expect(detail?.channelLabel).toBe("Magpie");
  });
});

describe("resolveModelIdentityDetail curated vendor", () => {
  it("reuses the catalogue's curated supplier label for uncatalogued served ids", async () => {
    const { resolveModelIdentityDetail } = await import(
      "../src/components/models/ModelIdentityCard.tsx"
    );
    const detail = resolveModelIdentityDetail(
      { model: "magpie/opendesign/deepseek-v4.1-flash" },
      [
        {
          ref: "magpie/kimi-k2",
          id: "kimi-k2",
          provider: "magpie",
          providerLabel: "Magpie",
          name: "Kimi K2",
          source: "plugin",
          available: true,
          group: "Open Design",
        } as never,
      ],
      [{ id: "magpie", label: "Magpie" }],
    );
    expect(detail?.vendor).toBe("Open Design");
    expect(detail?.channelLabel).toBe("Magpie");
  });
});

describe("catalogue display name wins over raw served id", () => {
  it("shows the catalogue display name for a colon-tagged served id", async () => {
    const { resolveModelIdentityDetail } = await import(
      "../src/components/models/ModelIdentityCard.tsx"
    );
    const detail = resolveModelIdentityDetail(
      { model: "magpie/ollama-cloud/deepseek-v4.1-flash:1214" },
      [
        {
          ref: "magpie/ollama-cloud/deepseek-v4.1-flash:1214",
          id: "ollama-cloud/deepseek-v4.1-flash:1214",
          provider: "magpie",
          providerLabel: "Magpie Gateway",
          name: "DeepSeek V4.1 Flash 1214",
          displayName: "DeepSeek V4.1 Flash 1214",
          owner: "ollama-cloud",
          group: "Ollama Cloud",
          source: "plugin",
          available: true,
        } as never,
      ],
      [{ id: "magpie", label: "Magpie Gateway" }],
    );
    expect(detail?.matched).toBe(true);
    expect(detail?.name).toBe("DeepSeek V4.1 Flash 1214");
  });
});
