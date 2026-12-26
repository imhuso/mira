// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  inlineArtifactAssets,
  isRunnableHtml,
  resolveArtifactAsset,
} from "../src/lib/html-artifact.ts";

const files = new Map<string, string>();

vi.mock("../src/lib/diff-parser.ts", () => ({
  resolveAndFetchWorkspaceFile: async (path: string) => ({
    resolvedPath: path,
    result: {
      exists: files.has(path),
      binary: false,
      content: files.get(path) ?? "",
    },
  }),
}));
vi.mock("../src/lib/attachment-client.ts", () => ({
  loadImageSrc: async (path: string) =>
    files.has(path)
      ? { status: "ready", path, src: files.get(path) }
      : { status: "missing", path },
}));

beforeEach(() => files.clear());

describe("HTML artifacts", () => {
  it("offers preview for pages, not for markup excerpts", () => {
    expect(isRunnableHtml("<!DOCTYPE html><p>x</p>")).toBe(true);
    expect(isRunnableHtml("<p>x</p><script>go()</script>")).toBe(true);
    expect(isRunnableHtml('<div class="card">x</div>')).toBe(false);
  });

  it("resolves relative references and leaves everything else alone", () => {
    expect(resolveArtifactAsset("docs/a/index.html", "../b.css?v=1")).toBe("docs/b.css");
    expect(resolveArtifactAsset("/tmp/r/index.html", "my%20app.js")).toBe("/tmp/r/my app.js");
    expect(resolveArtifactAsset("index.html", "../secret.css")).toBeNull();
    for (const ref of ["https://x.dev/a.js", "//x.dev/a.js", "/a.js", "data:text/css,", "#top"]) {
      expect(resolveArtifactAsset("docs/index.html", ref)).toBeNull();
    }
  });

  it("inlines relative assets, keeps deferred scripts last and escapes closing tags", async () => {
    files.set("site/a.css", "p{color:red}");
    files.set("site/a.js", 'document.title="</script>"');
    files.set("site/a.png", "data:image/png;base64,AA==");
    const out = await inlineArtifactAssets(
      '<!doctype html><html><head><link rel="stylesheet" href="a.css"><script defer src="a.js"></script></head><body><p>x</p><img src="a.png"><script src="missing.js"></script></body></html>',
      "site/index.html",
    );
    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.querySelector("style")?.textContent).toBe("p{color:red}");
    expect(doc.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
    expect(doc.head.querySelector("script")).toBeNull();
    expect(doc.body.lastElementChild?.textContent).toBe('document.title="<\\/script>"');
    expect(doc.querySelector('script[src="missing.js"]')).not.toBeNull();
  });
});
