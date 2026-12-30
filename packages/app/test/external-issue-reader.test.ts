import type * as ChildProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultExternalIssueReader,
  EXTERNAL_PROPOSAL_ISSUE_MAX_CHARS,
  findLinkedIssues,
  findSubmittedIssueText,
  readLinkedIssues,
} from "../src/secretary/external-issue-reader.ts";

const gh = vi.hoisted(() => ({ respond: (): string => "" }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFile: (
    _file: string,
    _args: readonly string[],
    _options: object,
    done: (err: Error | null, result?: { stdout: string }) => void,
  ) => {
    try {
      done(null, { stdout: gh.respond() });
    } catch (err) {
      done(err as Error);
    }
  },
}));

afterEach(() => vi.unstubAllGlobals());

const issueJson = (url: string) => ({ title: "Broken", body: "Details", html_url: url });
const OWN = "https://github.com/acme/demo/issues/7";

describe("findLinkedIssues", () => {
  it("returns each issue of the project's own repository once", () => {
    const text = [
      "https://github.com/acme/demo/issues/7 @bot",
      "http://www.github.com/ACME/Demo/issues/8#issuecomment-1",
      "https://github.com/acme/demo/issues/7",
      "https://github.com/acme/other/issues/9",
      "https://github.com/acme/demo/pull/10",
      "https://github.com.evil.test/acme/demo/issues/11",
      "https://evilgithub.com/acme/demo/issues/12",
    ].join("\n");
    expect(findLinkedIssues(text, "acme/demo")).toEqual([7, 8]);
  });
});

describe("findSubmittedIssueText", () => {
  const ask = "Paste the text of #7.";
  it("takes only a reply that says more than a link", () => {
    expect(findSubmittedIssueText(OWN, ask)).toBeUndefined();
    expect(findSubmittedIssueText(`${OWN}\n\nQ: ${ask}\nA: ${OWN} @bot`, ask)).toBeUndefined();
    expect(findSubmittedIssueText(`${OWN}\n\nQ: ${ask}\nA: Title\nA: body`, ask)).toBe(
      "Title\nA: body",
    );
    expect(findSubmittedIssueText(`${OWN}\n\nQ: Which one?\nA: the first`, ask)).toBeUndefined();
  });
});

describe("readLinkedIssues", () => {
  it("cleans the text, marks truncation and counts a mix as not public", async () => {
    const content = await readLinkedIssues(
      async (_slug, n) => ({
        title: `T\u202e${n}`,
        body: n === 1 ? "key ghp_abcdefghijklmnopqrstuvwxyz\r\nend" : "x".repeat(7_000),
        isPublic: n === 1,
      }),
      "acme/demo",
      [1, 2],
    );
    expect(content.text).toContain("#1 T1");
    expect(content.text).not.toMatch(/ghp_|\u202e|\r/);
    expect(content.text.length).toBeLessThanOrEqual(EXTERNAL_PROPOSAL_ISSUE_MAX_CHARS);
    expect(content).toMatchObject({ truncated: true, isPublic: false });
  });
});

describe("defaultExternalIssueReader", () => {
  it("treats an anonymously readable issue as public", async () => {
    vi.stubGlobal("fetch", async () => Response.json(issueJson(OWN)));
    expect(await defaultExternalIssueReader("acme/demo", 7)).toEqual({
      title: "Broken",
      body: "Details",
      isPublic: true,
    });
  });

  it("falls back to gh and treats the issue as not public", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    gh.respond = () => JSON.stringify(issueJson(OWN));
    expect(await defaultExternalIssueReader("acme/demo", 7)).toMatchObject({ isPublic: false });
  });

  it("refuses an issue transferred to another repository, a pull request, and a failed read", async () => {
    for (const url of [
      "https://github.com/acme/secret/issues/7",
      "https://github.com/acme/demo/pull/7",
    ]) {
      vi.stubGlobal("fetch", async () => Response.json(issueJson(url)));
      await expect(defaultExternalIssueReader("acme/demo", 7)).rejects.toThrow("does not belong");
    }
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    gh.respond = () => {
      throw new Error("gh missing");
    };
    await expect(defaultExternalIssueReader("acme/demo", 7)).rejects.toThrow("gh missing");
  });
});
