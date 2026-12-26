import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContentContributionDescriptor } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  InlineRichText,
  trimUrlTrailingPunctuation,
} from "../src/components/InlineRichText.tsx";
import { parseInlineSessionRef } from "../src/components/MarkdownContent.tsx";
import { useContentRenderStore } from "../src/store/content-render-store.ts";
import {
  compileContentDescriptors,
  createRemarkContentTextTokens,
  decodeEntityTokenUri,
  findContentTextTokenSpans,
  formatCompactExternalUrl,
  inferRepoSlugFromWorkspacePath,
  isBareUrlOrRawLabel,
  matchPluginContentLink,
  matchPluginInlineCode,
  parseMiraInternalLink,
  registerFenceRenderer,
  renderRegisteredFence,
} from "../src/lib/content-render-registry.ts";

const SAMPLE_GITHUB_DESCRIPTOR: ContentContributionDescriptor = {
  id: "github.content",
  pluginId: "github-issues",
  order: 55,
  hasEntityResolver: true,
  fences: [{ lang: "github-issue", title: "GitHub Issue", icon: "github" }],
  patterns: [
    {
      id: "github.pr.url",
      surfaces: ["link"],
      pattern:
        "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/pull\\/(\\d+)(?:[/?#].*)?$",
      flags: "i",
      order: 50,
      icon: "git-pull-request",
      labelTemplate: "$1/$2#$3",
      sameRepoLabelTemplate: "PR #$3",
      repoMatchGroup: "$1/$2",
      entityKeyTemplate: "pr:$1/$2#$3",
    },
    {
      id: "github.issue.url",
      surfaces: ["link"],
      pattern:
        "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/issues\\/(\\d+)(?:[/?#].*)?$",
      flags: "i",
      order: 51,
      icon: "circle-dot",
      labelTemplate: "$1/$2#$3",
      sameRepoLabelTemplate: "#$3",
      repoMatchGroup: "$1/$2",
      entityKeyTemplate: "issue:$1/$2#$3",
    },
    {
      id: "github.commit.url",
      surfaces: ["link"],
      pattern:
        "^https?:\\/\\/(?:www\\.)?github\\.com\\/([A-Za-z0-9_.-]+)\\/([A-Za-z0-9_.-]+)\\/commit\\/([0-9a-fA-F]{7})[0-9a-fA-F]{0,33}(?:[/?#].*)?$",
      flags: "i",
      order: 52,
      icon: "git-commit",
      labelTemplate: "$1/$2@$3",
      sameRepoLabelTemplate: "$3",
      repoMatchGroup: "$1/$2",
    },
    {
      id: "github.cross-repo.ref",
      surfaces: ["text", "inlineCode"],
      pattern:
        "([A-Za-z0-9][A-Za-z0-9_.-]{0,38})\\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})#(\\d{1,7})",
      order: 60,
      icon: "github",
      labelTemplate: "$1/$2#$3",
      sameRepoLabelTemplate: "#$3",
      repoMatchGroup: "$1/$2",
      hrefTemplate: "https://github.com/$1/$2/issues/$3",
      entityKeyTemplate: "ref:$1/$2#$3",
    },
    {
      id: "github.gh-prefix.ref",
      surfaces: ["text", "inlineCode"],
      pattern: "GH-(\\d{1,7})",
      order: 61,
      icon: "github",
      labelTemplate: "GH-$1",
      hrefTemplate: "https://github.com/$(activeRepo)/issues/$1",
      entityKeyTemplate: "ref:$(activeRepo)#$1",
    },
  ],
};

describe("ContentRenderRegistry & ui.content evaluation", () => {
  const compiled = compileContentDescriptors([SAMPLE_GITHUB_DESCRIPTOR]);

  it("matches plugin URL rules with same-repo compaction and prose label preservation", () => {
    const bareSameRepoPr = matchPluginContentLink(
      "https://github.com/acme/demo/pull/42#discussion_r1",
      "https://github.com/acme/demo/pull/42#discussion_r1",
      compiled,
      { activeRepoSlug: "acme/demo" },
    );
    expect(bareSameRepoPr).toMatchObject({
      pluginId: "github-issues",
      icon: "git-pull-request",
      primaryLabel: "PR #42",
      entityKey: "pr:acme/demo#42",
      isSameRepo: true,
    });
    expect(bareSameRepoPr?.customProseLabel).toBeUndefined();

    const crossRepoIssue = matchPluginContentLink(
      "https://github.com/oven-sh/bun/issues/1024",
      "https://github.com/oven-sh/bun/issues/1024",
      compiled,
      { activeRepoSlug: "acme/demo" },
    );
    expect(crossRepoIssue).toMatchObject({
      icon: "circle-dot",
      primaryLabel: "oven-sh/bun#1024",
      entityKey: "issue:oven-sh/bun#1024",
      isSameRepo: false,
    });

    const proseLabelledPr = matchPluginContentLink(
      "https://github.com/acme/demo/pull/42",
      "修复流式链接跳动",
      compiled,
      { activeRepoSlug: "acme/demo" },
    );
    expect(proseLabelledPr).toMatchObject({
      customProseLabel: "修复流式链接跳动",
      secondaryBadge: "PR #42",
    });

    const shortCommit = matchPluginContentLink(
      "https://github.com/acme/demo/commit/9f8e7d6c5b4a32109876543210abcdef12345678",
      "https://github.com/acme/demo/commit/9f8e7d6c5b4a32109876543210abcdef12345678",
      compiled,
      { activeRepoSlug: "acme/demo" },
    );
    expect(shortCommit?.primaryLabel).toBe("9f8e7d6");
  });

  it("matches inline code entities only when full code span matches and activeRepo requirement is met", () => {
    const crossRef = matchPluginInlineCode("oven-sh/bun#99", compiled, {});
    expect(crossRef).toMatchObject({
      primaryLabel: "oven-sh/bun#99",
      href: "https://github.com/oven-sh/bun/issues/99",
    });

    // GH-42 requires $(activeRepo)
    expect(matchPluginInlineCode("GH-42", compiled, {})).toBeNull();
    expect(
      matchPluginInlineCode("GH-42", compiled, { activeRepoSlug: "acme/demo" }),
    ).toMatchObject({
      primaryLabel: "GH-42",
      href: "https://github.com/acme/demo/issues/42",
      entityKey: "ref:acme/demo#42",
    });

    // Multi-word shell command inside inline code must remain untouched
    expect(
      matchPluginInlineCode('git commit -m "fix GH-42"', compiled, {
        activeRepoSlug: "acme/demo",
      }),
    ).toBeNull();
  });

  it("tokenizes plain text AST nodes safely without touching code, links, or mid-URL substrings", () => {
    const spans = findContentTextTokenSpans(
      "请参考 acme/demo#18 与 GH-24，不要误判 https://example.com/a/b#9",
      compiled,
      { activeRepoSlug: "acme/demo" },
    );
    expect(spans.map((s) => s.raw)).toEqual(["acme/demo#18", "GH-24"]);
    const firstDecoded = decodeEntityTokenUri(spans[0]!.entityUri);
    expect(firstDecoded).toMatchObject({
      pluginId: "github-issues",
      primaryLabel: "#18",
      href: "https://github.com/acme/demo/issues/18",
    });

    const remarkPlugin = createRemarkContentTextTokens(() => ({
      rules: compiled,
      ctx: { activeRepoSlug: "acme/demo" },
    }));
    const tree = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "关联 GH-7，代码块 " },
            { type: "inlineCode", value: "GH-8" },
            {
              type: "link",
              url: "https://github.com/acme/demo/issues/7",
              children: [{ type: "text", value: "GH-7" }],
            },
          ],
        },
        {
          type: "code",
          value: "GH-99 should stay plain inside code block",
        },
      ],
    };
    remarkPlugin()(tree);
    const paraChildren = tree.children[0]!.children!;
    expect(paraChildren[0]).toEqual({ type: "text", value: "关联 " });
    expect(paraChildren[1]?.type).toBe("link");
    expect((paraChildren[1] as { url?: string }).url).toContain("mira-entity://");
    // inlineCode and existing link stay untouched
    expect(paraChildren[3]).toEqual({ type: "inlineCode", value: "GH-8" });
    expect((paraChildren[4] as { url?: string }).url).toBe(
      "https://github.com/acme/demo/issues/7",
    );
  });

  it("compacts bare external URLs and parses Mira internal deep links & openUrl jump links", () => {
    expect(isBareUrlOrRawLabel("https://bun.sh/docs", "https://bun.sh/docs")).toBe(
      true,
    );
    expect(isBareUrlOrRawLabel("https://bun.sh/docs", "Bun 官方文档")).toBe(false);
    expect(
      formatCompactExternalUrl(
        "https://developers.cloudflare.com/workers/runtime-apis/durable-objects/?utm_source=chat",
      ).display,
    ).toBe("developers.cloudflare.com/…/durable-objects");

    expect(
      parseMiraInternalLink("mira://page/github.issues?item=42"),
    ).toMatchObject({
      kind: "page",
      segments: ["page", "github.issues"],
      query: { item: "42" },
      canonicalUri: "mira://page/github.issues?item=42",
    });

    expect(
      parseMiraInternalLink(
        "http://127.0.0.1:43191/open/settings/models?exp=9999999999&sig=abc",
      ),
    ).toMatchObject({
      kind: "settings",
      segments: ["settings", "models"],
      canonicalUri: "mira://settings/models",
    });

    expect(
      parseMiraInternalLink(
        "http://127.0.0.1:43191/open-done/settings/models?exp=9999999999&sig=abc&_=1765001234",
      ),
    ).toMatchObject({
      kind: "settings",
      segments: ["settings", "models"],
      canonicalUri: "mira://settings/models",
    });

    expect(
      parseInlineSessionRef(
        "http://127.0.0.1:43191/open/session/sess-123?turn=2&sig=deadbeef",
      ),
    ).toEqual({
      sessionId: "sess-123",
      turnIndex: 2,
      canonicalUri: "mira://session/sess-123?turn=2",
    });

    expect(
      parseInlineSessionRef(
        "http://127.0.0.1:43191/open-done/session/sess-123?turn=2&sig=deadbeef&_=1765001234",
      ),
    ).toEqual({
      sessionId: "sess-123",
      turnIndex: 2,
      canonicalUri: "mira://session/sess-123?turn=2",
    });

    expect(
      inferRepoSlugFromWorkspacePath(
        "/Users/alice/Workspace/github.com/acme/demo/packages/app",
      ),
    ).toBe("acme/demo");

    // Bare internal mira:// URIs in prose are autolinked by built-in text tokenizer
    const internalSpans = findContentTextTokenSpans(
      "直达设置 mira://settings/models 或会话 session://abc-123。",
      [],
      {},
    );
    expect(internalSpans.map((s) => s.entityUri)).toEqual([
      "mira://settings/models",
      "session://abc-123",
    ]);
  });

  it("supports dynamic registration and disposal of custom fence renderers", () => {
    const dispose = registerFenceRenderer({
      id: "test:custom-fence",
      order: 15,
      render(ctx) {
        return ctx.lang === "custom-demo" ? `rendered:${ctx.code}` : null;
      },
    });
    try {
      expect(
        renderRegisteredFence({
          lang: "custom-demo",
          code: "hello",
          streaming: false,
        }),
      ).toBe("rendered:hello");
    } finally {
      dispose();
    }
    expect(
      renderRegisteredFence({
        lang: "custom-demo",
        code: "hello",
        streaming: false,
      }),
    ).toBeNull();
  });

  it("renders User Bubble prose and Terminal output links/entities via InlineRichText", () => {
    expect(
      trimUrlTrailingPunctuation("https://github.com/oven-sh/bun/pull/1000)."),
    ).toEqual({
      url: "https://github.com/oven-sh/bun/pull/1000",
      trailing: ").",
    });
    expect(
      trimUrlTrailingPunctuation(
        "https://en.wikipedia.org/wiki/Rust_(programming_language).",
      ),
    ).toEqual({
      url: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      trailing: ".",
    });

    useContentRenderStore.getState().setDescriptors([SAMPLE_GITHUB_DESCRIPTOR]);
    try {
      const userHtml = renderToStaticMarkup(
        createElement(InlineRichText, {
          mode: "prose",
          text: [
            "请检查 @apps/desktop/src/App.tsx 与 https://github.com/oven-sh/bun/pull/1000，",
            "参考 mira://settings/models 和 oven-sh/bun#500。",
            "```ts",
            "const url = 'https://github.com/oven-sh/bun/pull/999';",
            "```",
          ].join("\n"),
        }),
      );
      expect(userHtml).toContain("mira-file-chip");
      expect(userHtml).toContain("mira-entity-chip");
      expect(userHtml).toContain("mira-internal-chip");
      // Code fence inside user bubble stays raw code without converting inner URL to chip
      expect(userHtml).toContain("https://github.com/oven-sh/bun/pull/999");

      const termHtml = renderToStaticMarkup(
        createElement(InlineRichText, {
          mode: "terminal",
          text: "Created PR https://github.com/oven-sh/bun/pull/1000 at packages/app/src/index.ts:42:5",
        }),
      );
      expect(termHtml).toContain("mira-entity-chip");
      expect(termHtml).toContain("packages/app/src/index.ts:42");
    } finally {
      useContentRenderStore.getState().setDescriptors([]);
    }
  });
});
