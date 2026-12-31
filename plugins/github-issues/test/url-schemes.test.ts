import { describe, expect, it, vi } from "vitest";
import { createGithubUrlSchemeHandlers } from "../src/url-schemes.ts";

describe("createGithubUrlSchemeHandlers", () => {
  const makeHandlers = (fetchImpl: typeof fetch) =>
    createGithubUrlSchemeHandlers({
      resolveRepoForCwd: () => null,
      getApiBaseUrl: () => "https://api.github.com",
      buildHeaders: () => ({ Accept: "application/vnd.github+json" }),
      fetchImpl,
    });

  it("rejects traversal and leading-hyphen owner/repo segments", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const [issueScheme, prScheme] = makeHandlers(fetchMock);

    for (const bad of [
      "issue://../user/1",
      "issue://./repo/1",
      "issue://owner/../1",
      "issue://owner/./1",
      "issue://-owner/repo/1",
      "issue://owner/-repo/1",
    ]) {
      const res = await issueScheme!.read(bad);
      expect(res.isError, bad).toBe(true);
    }

    const prRes = await prScheme!.read("pr://../user/2");
    expect(prRes.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts valid owner/repo names including .github", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({ number: 1, title: "Org profile", state: "open", body: "ok" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const [issueScheme] = makeHandlers(fetchMock);
    const res = await issueScheme!.read("issue://acme/.github/1");
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
