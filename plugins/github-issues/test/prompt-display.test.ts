import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
  type UserPromptDisplay,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAutoStartPrompt,
  buildBatchIssuesPrompt,
  buildDeliveryTargetPromptInstruction,
  buildGithubIssueDisplay,
  buildIssuePrompt,
  createGithubIssuesPlugin,
  resolveStartSkill,
  type SyncedGithubIssue,
} from "../src/index.ts";

const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface StartedSessionRecord {
  readonly cwd: string;
  readonly prompt: string;
  readonly display?: UserPromptDisplay;
}

describe("github-issues prompt display", () => {
  async function setup(options: {
    readonly slashResult?: {
      readonly prompt?: string;
      readonly missing?: string;
      readonly skill?: { readonly name: string; readonly description?: string };
    };
  } = {}) {
    const repoDir = tempDir("mira-gh-display-");
    fs.mkdirSync(path.join(repoDir, ".git"));
    const kv = new Map<string, unknown>();
    const startedSessions: StartedSessionRecord[] = [];

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/repos/acme/demo/issues/101/comments")) {
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              body: "   ",
              html_url: "https://github.com/acme/demo/issues/101#issuecomment-5001",
              created_at: "2026-12-03T10:20:00Z",
              author_association: "OWNER",
              user: { login: "alice" },
            },
            {
              id: 5002,
              body: "Please keep the raw prompt verbatim.",
              html_url: "https://github.com/acme/demo/issues/101#issuecomment-5002",
              created_at: "2026-12-03T10:30:00Z",
              author_association: "OWNER",
              user: { login: "alice" },
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/acme/demo/issues/102/comments")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/repos/acme/demo/issues/101")) {
        return new Response(
          JSON.stringify({
            number: 101,
            title: "Structured prompt display",
            body: "Render start-work prompt as structured cards.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/101",
            updated_at: "2026-12-03T10:00:00Z",
            comments: 2,
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "feature" }, { name: "ui" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/acme/demo/issues/102")) {
        return new Response(
          JSON.stringify({
            number: 102,
            title: "Second batch issue",
            body: "Batch body details.",
            state: "open",
            html_url: "https://github.com/acme/demo/issues/102",
            updated_at: "2026-12-03T11:00:00Z",
            comments: 0,
            user: { login: "alice" },
            author_association: "OWNER",
            labels: [{ name: "bug" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/acme/demo/issues")) {
        return new Response(
          JSON.stringify([
            {
              number: 101,
              title: "Structured prompt display",
              body: "Render start-work prompt as structured cards.",
              state: "open",
              html_url: "https://github.com/acme/demo/issues/101",
              updated_at: "2026-12-03T10:00:00Z",
              comments: 2,
              user: { login: "alice" },
              author_association: "OWNER",
              labels: [{ name: "feature" }, { name: "ui" }],
            },
            {
              number: 102,
              title: "Second batch issue",
              body: "Batch body details.",
              state: "open",
              html_url: "https://github.com/acme/demo/issues/102",
              updated_at: "2026-12-03T11:00:00Z",
              comments: 0,
              user: { login: "alice" },
              author_association: "OWNER",
              labels: [{ name: "bug" }],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const kernel = createKernel({
      pluginsConfig: {
        plugins: [
          {
            id: "github-issues",
            enabled: true,
            config: {
              repo: "acme/demo",
              token: "ghp_test_token",
              useWorktree: false,
              claimMode: "off",
            },
          },
        ],
      },
    });

    kernel.services.register("app", {
      forPlugin() {
        return {
          uiLanguage: () => "zh" as const,
          sessions: {
            get: () => undefined,
            list: () => [],
            async start(opts: StartedSessionRecord) {
              startedSessions.push({
                cwd: opts.cwd,
                prompt: opts.prompt,
                ...(opts.display ? { display: opts.display } : {}),
              });
              return {
                id: `sess_${startedSessions.length}`,
                cwd: opts.cwd,
                projectCwd: opts.cwd,
              };
            },
          },
          views: { invalidate() {} },
          notify() {},
          every() {
            return () => {};
          },
          workspaces: {
            list: async () => [{ path: repoDir, name: "mira" }],
            getDefault: async () => ({ path: repoDir, name: "mira" }),
          },
          storage: {
            get: async <T,>(k: string) => kv.get(k) as T | undefined,
            set: async (k: string, v: unknown) => {
              kv.set(k, v);
            },
            delete: async (k: string) => {
              kv.delete(k);
            },
          },
        };
      },
    });

    if (options.slashResult) {
      kernel.services.register("commands.slash", {
        getStartSkillPrompt: async () => options.slashResult!,
      });
    }

    kernel.register(createGithubIssuesPlugin({ fetchImpl: mockFetch }));
    await kernel.reconcile();

    const run = async (id: string, input: Record<string, unknown>) => {
      const cmd = kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id);
      if (!cmd) throw new Error(`missing command ${id}`);
      return cmd.handler(input);
    };

    await run("github.sync", {});

    return { repoDir, startedSessions, run };
  }

  it("buildGithubIssueDisplay maps fields, trims comments to latest 5, and respects trustedSpec", () => {
    const issue: SyncedGithubIssue = {
      number: 7,
      title: "Demo",
      body: "  Original body  ",
      state: "open",
      url: "https://github.com/acme/demo/issues/7",
      author: "alice",
      labels: ["bug", "p1"],
      updatedAt: "2026-12-03T10:00:00Z",
      workStatus: "open",
      commentsList: [
        { id: "0", author: "u0", body: "  ", createdAt: "2026-12-03T00:00:00Z" },
        ...Array.from({ length: 6 }, (_, idx) => ({
          id: String(idx + 1),
          author: `u${idx + 1}`,
          body: `  c${idx + 1}  `,
          createdAt: `2026-12-03T0${idx + 1}:00:00Z`,
        })),
      ],
    };

    const normal = buildGithubIssueDisplay(issue, "acme/demo");
    expect(normal).toEqual({
      key: "acme/demo#7",
      number: "#7",
      title: "Demo",
      labels: ["bug", "p1"],
      url: "https://github.com/acme/demo/issues/7",
      providerLabel: "GitHub",
      body: "Original body",
      comments: [
        { author: "u2", body: "c2", createdAt: "2026-12-03T02:00:00Z" },
        { author: "u3", body: "c3", createdAt: "2026-12-03T03:00:00Z" },
        { author: "u4", body: "c4", createdAt: "2026-12-03T04:00:00Z" },
        { author: "u5", body: "c5", createdAt: "2026-12-03T05:00:00Z" },
        { author: "u6", body: "c6", createdAt: "2026-12-03T06:00:00Z" },
      ],
    });

    const trusted = buildGithubIssueDisplay(issue, "acme/demo", {
      trustedSpec: {
        content: "Sanitized spec only",
        hash: "hash",
        source: "body",
      },
    });
    expect(trusted).toEqual({
      key: "acme/demo#7",
      number: "#7",
      title: "Demo",
      labels: ["bug", "p1"],
      url: "https://github.com/acme/demo/issues/7",
      providerLabel: "GitHub",
      body: "Sanitized spec only",
    });
    expect(trusted.comments).toBeUndefined();
  });

  it("resolveStartSkill parses leading skill block when explicit skill metadata is absent", async () => {
    const block = '<skill name="gh-flow" location="/tmp/gh/SKILL.md">\nBody\n</skill>';
    const resolved = await resolveStartSkill(
      { getStartSkillPrompt: async () => ({ prompt: block }) },
      "/tmp/repo",
    );
    expect(resolved).toEqual({
      block,
      skill: { name: "gh-flow" },
    });
  });

  it("github.start attaches structured display and keeps prompt verbatim", async () => {
    const skillBlock = '<skill name="gh-flow" location="/tmp/gh/SKILL.md">\nBody\n</skill>';
    const { repoDir, startedSessions, run } = await setup({
      slashResult: {
        prompt: skillBlock,
        skill: { name: "gh-flow", description: "GitHub workflow" },
      },
    });

    await run("github.show", { number: 101, sync: true });
    const extraPrompt = "先跑相关测试再提交";
    const res = (await run("github.start", {
      number: 101,
      cwd: repoDir,
      promptMode: "full",
      prompt: extraPrompt,
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(startedSessions).toHaveLength(1);

    const expectedIssue: SyncedGithubIssue = {
      number: 101,
      title: "Structured prompt display",
      body: "Render start-work prompt as structured cards.",
      state: "open",
      url: "https://github.com/acme/demo/issues/101",
      author: "alice",
      authorAssociation: "OWNER",
      labels: ["feature", "ui"],
      updatedAt: "2026-12-03T10:00:00Z",
      workStatus: "open",
      commentsList: [
        {
          id: "5001",
          author: "alice",
          authorAssociation: "OWNER",
          body: "   ",
          createdAt: "2026-12-03T10:20:00Z",
          url: "https://github.com/acme/demo/issues/101#issuecomment-5001",
        },
        {
          id: "5002",
          author: "alice",
          authorAssociation: "OWNER",
          body: "Please keep the raw prompt verbatim.",
          createdAt: "2026-12-03T10:30:00Z",
          url: "https://github.com/acme/demo/issues/101#issuecomment-5002",
        },
      ],
    };
    const expectedBase = buildIssuePrompt(expectedIssue, "acme/demo", "full", true, {
      language: "zh",
    });
    const expectedDelivery = buildDeliveryTargetPromptInstruction("auto", "zh");
    expect(startedSessions[0]!.prompt).toBe(
      [skillBlock, expectedBase, ...(expectedDelivery ? [expectedDelivery] : []), extraPrompt].join(
        "\n\n",
      ),
    );

    const display = startedSessions[0]!.display;
    expect(display).toEqual({
      kind: "start-work",
      skills: [{ name: "gh-flow", description: "GitHub workflow" }],
      issues: [
        {
          key: "acme/demo#101",
          number: "#101",
          title: "Structured prompt display",
          labels: ["feature", "ui"],
          url: "https://github.com/acme/demo/issues/101",
          providerLabel: "GitHub",
          body: "Render start-work prompt as structured cards.",
          comments: [
            {
              author: "alice",
              body: "Please keep the raw prompt verbatim.",
              createdAt: "2026-12-03T10:30:00Z",
            },
          ],
        },
      ],
      extraPrompt,
    });
    expect(JSON.stringify(display)).not.toContain("/tmp/gh/SKILL.md");
  });

  it("github.start-auto attaches structured display and keeps skill block prefix verbatim", async () => {
    const skillBlock = '<skill name="gh-flow" location="/tmp/gh/SKILL.md">\nBody\n</skill>';
    const { repoDir, startedSessions, run } = await setup({
      slashResult: {
        prompt: skillBlock,
        skill: { name: "gh-flow", description: "GitHub workflow" },
      },
    });

    const extraPrompt = "优先处理 UI 相关 Issue";
    const res = (await run("github.start-auto", {
      cwd: repoDir,
      promptMode: "full",
      prompt: extraPrompt,
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(startedSessions).toHaveLength(1);

    expect(startedSessions[0]!.prompt.startsWith(`${skillBlock}\n\n`)).toBe(true);
    expect(startedSessions[0]!.prompt).toContain(extraPrompt);
    expect(startedSessions[0]!.prompt).toContain(
      buildAutoStartPrompt(
        "",
        [
          {
            number: 101,
            title: "Structured prompt display",
            body: "Render start-work prompt as structured cards.",
            state: "open",
            url: "https://github.com/acme/demo/issues/101",
            author: "alice",
            labels: ["feature", "ui"],
            updatedAt: "2026-12-03T10:00:00Z",
            workStatus: "open",
          },
          {
            number: 102,
            title: "Second batch issue",
            body: "Batch body details.",
            state: "open",
            url: "https://github.com/acme/demo/issues/102",
            author: "alice",
            labels: ["bug"],
            updatedAt: "2026-12-03T11:00:00Z",
            workStatus: "open",
          },
        ],
        "acme/demo",
        "full",
        "zh",
      ),
    );

    const display = startedSessions[0]!.display;
    expect(display).toEqual({
      kind: "start-work",
      skills: [{ name: "gh-flow", description: "GitHub workflow" }],
      issues: [
        {
          key: "acme/demo#101",
          number: "#101",
          title: "Structured prompt display",
          labels: ["feature", "ui"],
          url: "https://github.com/acme/demo/issues/101",
          providerLabel: "GitHub",
          body: "Render start-work prompt as structured cards.",
        },
        {
          key: "acme/demo#102",
          number: "#102",
          title: "Second batch issue",
          labels: ["bug"],
          url: "https://github.com/acme/demo/issues/102",
          providerLabel: "GitHub",
          body: "Batch body details.",
        },
      ],
      extraPrompt,
    });
    expect(JSON.stringify(display)).not.toContain("/tmp/gh/SKILL.md");
  });

  it("github.start-batch attaches structured display and keeps prompt verbatim", async () => {
    const skillBlock = '<skill name="gh-flow" location="/tmp/gh/SKILL.md">\nBody\n</skill>';
    const { repoDir, startedSessions, run } = await setup({
      slashResult: {
        prompt: skillBlock,
        skill: { name: "gh-flow", description: "GitHub workflow" },
      },
    });

    const extraPrompt = "两项一起完成并验证";
    const res = (await run("github.start-batch", {
      issues: [101, 102],
      mode: "team-session",
      cwd: repoDir,
      promptMode: "full",
      prompt: extraPrompt,
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(startedSessions).toHaveLength(1);

    const expectedIssues: SyncedGithubIssue[] = [
      {
        number: 101,
        title: "Structured prompt display",
        body: "Render start-work prompt as structured cards.",
        state: "open",
        url: "https://github.com/acme/demo/issues/101",
        author: "alice",
        labels: ["feature", "ui"],
        updatedAt: "2026-12-03T10:00:00Z",
        workStatus: "open",
      },
      {
        number: 102,
        title: "Second batch issue",
        body: "Batch body details.",
        state: "open",
        url: "https://github.com/acme/demo/issues/102",
        author: "alice",
        labels: ["bug"],
        updatedAt: "2026-12-03T11:00:00Z",
        workStatus: "open",
      },
    ];
    const expectedBase = buildBatchIssuesPrompt(
      expectedIssues,
      "acme/demo",
      "full",
      true,
      "zh",
    );
    const expectedDelivery = buildDeliveryTargetPromptInstruction("auto", "zh");
    expect(startedSessions[0]!.prompt).toBe(
      [skillBlock, expectedBase, ...(expectedDelivery ? [expectedDelivery] : []), extraPrompt].join(
        "\n\n",
      ),
    );

    const display = startedSessions[0]!.display;
    expect(display).toEqual({
      kind: "start-work",
      skills: [{ name: "gh-flow", description: "GitHub workflow" }],
      issues: [
        {
          key: "acme/demo#101",
          number: "#101",
          title: "Structured prompt display",
          labels: ["feature", "ui"],
          url: "https://github.com/acme/demo/issues/101",
          providerLabel: "GitHub",
          body: "Render start-work prompt as structured cards.",
        },
        {
          key: "acme/demo#102",
          number: "#102",
          title: "Second batch issue",
          labels: ["bug"],
          url: "https://github.com/acme/demo/issues/102",
          providerLabel: "GitHub",
          body: "Batch body details.",
        },
      ],
      extraPrompt,
    });
    expect(JSON.stringify(display)).not.toContain("/tmp/gh/SKILL.md");
  });
});
