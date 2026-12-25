import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelIcon } from "../src/components/models/ModelIcon.tsx";
import {
  ModelVendorBadge,
  resolveVendorBadgeKind,
} from "../src/components/models/ModelVendorBadge.tsx";
import { resolveModelAvatarKind } from "../src/components/models/picker/MonoAvatar.tsx";
import { resolveModelBrandIcon } from "../src/components/models/ProviderIcon.tsx";

describe("resolveModelBrandIcon", () => {
  it("prioritizes model vendor over gateway prefix for slash-delimited IDs", () => {
    expect(resolveModelBrandIcon("sub2api/claude-opus-5-5")).toBe("claude");
    expect(resolveModelBrandIcon("openrouter/anthropic/claude-3.5-sonnet")).toBe(
      "claude",
    );
    expect(resolveModelBrandIcon("sub2api/openrouter/claude-3.5-sonnet")).toBe(
      "claude",
    );
    expect(resolveModelBrandIcon("magpie/devin/swe-2-1")).toBe("devin");
    expect(resolveModelBrandIcon("sub2api/devin/swe-2-1")).toBe("devin");
    expect(resolveModelBrandIcon("openrouter/devin/swe-2-1")).toBe("devin");
    expect(resolveModelBrandIcon("bedrock/anthropic.claude-3-5-sonnet")).toBe(
      "claude",
    );
    expect(resolveModelBrandIcon("vertexai/gemini-2.5-pro")).toBe("gemini");
    expect(resolveModelBrandIcon("siliconcloud/deepseek-ai/DeepSeek-V3")).toBe(
      "deepseek",
    );
    expect(resolveModelBrandIcon("volcengine/doubao-1-5-pro-32k")).toBe(
      "doubao",
    );
    expect(resolveModelBrandIcon("groq/llama-3.3-70b-versatile")).toBe("meta");
    expect(resolveModelBrandIcon("ollama/qwen2.5-coder")).toBe("qwen");
  });

  it("prioritizes model vendor even when gateway prefix is hyphen-joined", () => {
    expect(resolveModelBrandIcon("sub2api-claude-opus-5-5")).toBe("claude");
    expect(resolveModelBrandIcon("magpie-gpt-5.2")).toBe("openai");
  });

  it("handles split providerId + nested modelId without losing vendor segment", () => {
    expect(
      resolveModelBrandIcon({
        providerId: "magpie",
        modelId: "devin/swe-2-1",
      }),
    ).toBe("devin");
    expect(
      resolveModelAvatarKind({
        providerId: "magpie",
        modelId: "devin/swe-2-1",
      }),
    ).toEqual({ kind: "brand", brand: "devin" });
  });

  it("falls back to gateway or provider brand when no model vendor matches", () => {
    expect(resolveModelBrandIcon("sub2api/auto")).toBe("sub2api");
    expect(resolveModelBrandIcon("ollama/my-custom-finetune")).toBe("ollama");
    expect(
      resolveModelBrandIcon({
        providerId: "magpie",
        modelId: "auto/coding",
      }),
    ).toBe("magpie");
    expect(
      resolveModelBrandIcon({
        providerId: "custom-proxy",
        providerApi: "anthropic-messages",
        modelId: "internal-v1",
      }),
    ).toBe("anthropic");
  });

  it("returns null when neither model nor provider matches any known brand", () => {
    expect(resolveModelBrandIcon("local-proxy/my-custom-model")).toBeNull();
    expect(resolveModelBrandIcon(undefined)).toBeNull();
  });
});

describe("ModelIcon", () => {
  it("renders brand SVG markup for known models including gateway-prefixed refs", () => {
    const html = renderToStaticMarkup(
      <ModelIcon model="sub2api/claude-opus-5-5" size={12} />,
    );
    expect(html).toContain("<svg");
    expect(html).toContain("width:12px");
  });

  it("renders Cpu fallback by default for unknown models and supports fallback='none'", () => {
    const fallbackHtml = renderToStaticMarkup(
      <ModelIcon model="local-proxy/my-custom-model" size={12} />,
    );
    expect(fallbackHtml).toContain("<svg");

    const noneHtml = renderToStaticMarkup(
      <ModelIcon model="local-proxy/my-custom-model" fallback="none" />,
    );
    expect(noneHtml).toBe("");
  });
});

describe("ModelVendorBadge & upstream icon resolution", () => {
  it("prefers custom ownerIcon image over text, and matches built-in vendor brands", () => {
    const customSvg = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    expect(
      resolveVendorBadgeKind({
        vendor: "Open Design",
        owner: "opendesign",
        ownerIcon: customSvg,
        providerId: "magpie",
        modelBrand: "deepseek",
      }),
    ).toEqual({ kind: "image", src: customSvg, label: "Open Design" });

    expect(
      resolveVendorBadgeKind({
        vendor: "Sub2API",
        owner: "sub2api",
        providerId: "magpie",
        modelBrand: "claude",
      }),
    ).toEqual({ kind: "brand", brand: "sub2api", label: "Sub2API" });
  });

  it("falls back to text for unknown gateway upstreams without misattributing Magpie's logo", () => {
    expect(
      resolveVendorBadgeKind({
        vendor: "Open Design",
        owner: "opendesign",
        providerId: "magpie",
        providerLabel: "Magpie Gateway",
        modelBrand: "deepseek",
      }),
    ).toEqual({ kind: "text", label: "Open Design" });
  });

  it("suppresses redundant duplicate brand icons when vendor matches the model brand", () => {
    expect(
      resolveVendorBadgeKind({
        vendor: "DeepSeek",
        owner: "deepseek",
        providerId: "deepseek",
        providerLabel: "DeepSeek",
        modelBrand: "deepseek",
      }),
    ).toEqual({ kind: "none" });
  });

  it("renders custom img, brand svg, or muted text fallback via ModelVendorBadge", () => {
    const imgHtml = renderToStaticMarkup(
      <ModelVendorBadge
        vendor="Open Design"
        owner="opendesign"
        ownerIcon="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="
        showTooltip={false}
      />,
    );
    expect(imgHtml).toContain("<img");
    expect(imgHtml).toContain('data-vendor-icon="custom"');
    expect(imgHtml).not.toContain("· Open Design");

    const textHtml = renderToStaticMarkup(
      <ModelVendorBadge
        vendor="Unknown Relay"
        owner="unknown-relay"
        providerId="magpie"
        providerLabel="Magpie Gateway"
        showTooltip={false}
      />,
    );
    expect(textHtml).toContain("Unknown Relay");
    expect(textHtml).not.toContain("<img");
  });

  it("resolves routing bucket to routing icon and custom ownerIcon to image in ModelAvatar", () => {
    expect(
      resolveModelAvatarKind({
        upstream: "路由组",
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "routing" });

    expect(
      resolveModelAvatarKind({
        upstream: "Open Design",
        owner: "opendesign",
        ownerIcon: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        preferUpstreamIcon: true,
      }),
    ).toEqual({ kind: "image", src: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" });
  });
});
