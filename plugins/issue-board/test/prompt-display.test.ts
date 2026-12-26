import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  ISSUE_PROVIDER_POINT,
  type IssueDetail,
  type IssueProvider,
  type IssueSummary,
} from "@mira/issue-api";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
  type UserPromptDisplay,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildIssueBoardDisplayIssue,
  buildIssuePrompt,
  createIssueBoardPlugin,
  type ScopedIssueApp,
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

function createMemoryProvider(): IssueProvider {
  const issues = new Map<string, IssueDetail>();
  let nextNumber = 1;
  const clone = (issue: IssueDetail): IssueDetail => ({
    ...issue,
    labels: [...issue.labels],
    blockedBy: [...issue.blockedBy],
    comments: issue.comments.map((comment) => ({ ...comment })),
  });
  const requireIssue = (key: string): IssueDetail => {
    const issue = issues.get(key.startsWith("local:") ? key.slice(6) : key);
    if (!issue) {
      throw new Error(`需求不存在：${key}`);
    }
    return issue;
  };
  return {
    id: "local",
    label: "本地需求",
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      dependencies: true,
      claim: "local",
      delivery: "git",
    },
    async detect() {
      return true;
    },
    async list(_scope, filter) {
      const summaries: IssueSummary[] = [];
      for (const issue of issues.values()) {
        if (filter?.status && issue.status !== filter.status) {
          continue;
        }
        summaries.push({
          id: issue.id,
          ref: issue.ref,
          key: issue.key,
          providerId: issue.providerId,
          title: issue.title,
          status: issue.status,
          labels: [...issue.labels],
          ...(issue.assignee ? { assignee: issue.assignee } : {}),
          ...(issue.parent ? { parent: issue.parent } : {}),
          blockedBy: [...issue.blockedBy],
          updatedAt: issue.updatedAt,
        });
      }
      return summaries;
    },
    async get(_scope, key) {
      return clone(requireIssue(key));
    },
    async create(_scope, input) {
      const key = String(nextNumber);
      nextNumber += 1;
      const issue: IssueDetail = {
        id: `local:${key}`,
        ref: { providerId: "local", key },
        key,
        providerId: "local",
        title: input.title.trim(),
        status: input.status ?? "ready",
        labels: [...(input.labels ?? [])],
        blockedBy: [...(input.blockedBy ?? [])],
        updatedAt: "2026-12-17T08:00:00.000Z",
        body: (input.body ?? "").trim(),
        comments: [],
      };
      issues.set(key, issue);
      return clone(issue);
    },
    async update(_scope, key, patch) {
      const issue = requireIssue(key);
      const next: IssueDetail = {
        ...issue,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.labels !== undefined ? { labels: [...patch.labels] } : {}),
        ...(patch.assignee !== undefined
          ? patch.assignee
            ? { assignee: patch.assignee }
            : { assignee: undefined }
          : {}),
        ...(patch.blockedBy !== undefined ? { blockedBy: [...patch.blockedBy] } : {}),
      };
      const mapKey = key.startsWith("local:") ? key.slice(6) : key;
      issues.set(mapKey, next);
      return clone(next);
    },
    async comment(_scope, key, body, options) {
      const issue = requireIssue(key);
      const comment = {
        author: options?.author ?? "测试用户",
        createdAt: "2026-12-17T08:01:00.000Z",
        body,
      };
      const next: IssueDetail = {
        ...issue,
        comments: [...issue.comments, comment],
      };
      const mapKey = key.startsWith("local:") ? key.slice(6) : key;
      issues.set(mapKey, next);
    },
  };
}

interface StartedRecord {
  readonly prompt: string;
  readonly display?: UserPromptDisplay;
  readonly routingContext?: string;
}

describe("issue-board prompt display", () => {
  async function setup() {
    const repo = tempDir("mira-board-display-");
    fs.mkdirSync(path.join(repo, ".git"));
    const kv = new Map<string, unknown>();
    const started: StartedRecord[] = [];
    const provider = createMemoryProvider();
    let kernelRef: ReturnType<typeof createKernel> | undefined;
    const scoped: ScopedIssueApp = {
      uiLanguage: () => "zh",
      sessions: {
        get: (id) => ({ id }),
        list: () => [],
        async start(options) {
          started.push({
            prompt: options.prompt,
            ...(options.display ? { display: options.display } : {}),
            ...(options.routingContext ? { routingContext: options.routingContext } : {}),
          });
          return { id: `sess-${started.length}` };
        },
      },
      workspaces: {
        getDefault: async () => ({ path: repo }),
        list: async () => [{ path: repo }],
      },
      commands: {
        async invoke<TResult = unknown>(id: string, input?: Record<string, unknown>) {
          const command = kernelRef!
            .contributions.getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
            .find((item) => item.id === id);
          if (!command) {
            throw new Error(`unknown command ${id}`);
          }
          return (await command.handler(input ?? {})) as TResult;
        },
      },
      views: { invalidate() {} },
      storage: {
        get: async <T,>(key: string) => kv.get(key) as T | undefined,
        set: async <T,>(key: string, value: T) => void kv.set(key, value),
        delete: async (key: string) => void kv.delete(key),
      },
    };
    const kernel = createKernel({
      pluginsConfig: {
        preset: "all",
        plugins: [{ id: "issue-board", config: { leaseMinutes: 30 } }],
      },
    });
    kernelRef = kernel;
    kernel.services.register("app", { forPlugin: () => scoped });
    kernel.register({
      id: "test-issue-provider",
      api: "^1",
      builtin: true,
      apply(ctx) {
        ctx.contribute(ISSUE_PROVIDER_POINT, provider);
      },
    });
    kernel.register(createIssueBoardPlugin({ now: () => new Date("2026-12-17T08:00:00.000Z") }));
    await kernel.reconcile();
    const run = async (id: string, input: Record<string, unknown>) => {
      const command = kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((item) => item.id === id);
      if (!command) {
        throw new Error(`missing command ${id}`);
      }
      return command.handler(input);
    };
    return { repo, started, kernel, run };
  }

  it("attaches structured UserPromptDisplay on single issue.start while keeping model prompt verbatim", async () => {
    const { repo, started, kernel, run } = await setup();
    const skillBlock = '<skill name="flow" location="/tmp/SKILL.md">\nBody\n</skill>';
    kernel.services.register("commands.slash", {
      getStartSkillPrompt: async () => ({
        prompt: skillBlock,
        skill: { name: "flow", description: "Flow desc" },
      }),
    });

    await run("issue.create", {
      cwd: repo,
      title: "支持结构化展示",
      body: "需要把首条用户消息展示为需求卡片",
      labels: ["功能", "UI"],
    });
    await run("issue.comment", {
      cwd: repo,
      id: "local:1",
      body: "保留原始 prompt 文本不变",
      author: "alice",
    });

    const detail = (await run("issue.get", { cwd: repo, id: "local:1" })) as IssueDetail;
    const extraPrompt = "先补齐单元测试";

    const result = (await run("issue.start", {
      cwd: repo,
      ids: ["local:1"],
      promptMode: "full",
      prompt: extraPrompt,
    })) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(started).toHaveLength(1);

    const expectedBase = buildIssuePrompt(
      detail,
      { promptMode: "full", providerLabel: "本地需求", cwd: repo },
      "zh",
    );
    expect(started[0]!.prompt).toBe(
      `${skillBlock}\n\n${expectedBase}\n\n## 补充要求\n\n${extraPrompt}`,
    );

    const display = started[0]!.display;
    expect(display).toEqual({
      kind: "start-work",
      skills: [{ name: "flow", description: "Flow desc" }],
      issues: [
        {
          key: "1",
          number: "#1",
          title: "支持结构化展示",
          labels: ["功能", "UI"],
          providerLabel: "本地需求",
          body: "需要把首条用户消息展示为需求卡片",
          comments: [
            {
              author: "alice",
              body: "保留原始 prompt 文本不变",
              createdAt: "2026-12-17T08:01:00.000Z",
            },
          ],
        },
      ],
      extraPrompt,
    });
    expect(JSON.stringify(display)).not.toContain("/tmp/SKILL.md");
  });

  it("falls back to parseLeadingSkillBlock when slash registry omits skill metadata", async () => {
    const { repo, started, kernel, run } = await setup();
    const skillBlock = '<skill name="fallback-flow" location="/tmp/fallback/SKILL.md">\nBody\n</skill>';
    kernel.services.register("commands.slash", {
      getStartSkillPrompt: async () => ({
        prompt: skillBlock,
      }),
    });

    await run("issue.create", { cwd: repo, title: "回退解析测试", body: "正文" });
    await run("issue.start", { cwd: repo, ids: ["local:1"] });

    expect(started[0]!.display?.skills).toEqual([{ name: "fallback-flow" }]);
    expect(JSON.stringify(started[0]!.display)).not.toContain("/tmp/fallback/SKILL.md");
  });

  it("attaches structured UserPromptDisplay for team-session batch start while preserving verbatim prompt", async () => {
    const { repo, started, kernel, run } = await setup();
    const skillBlock = '<skill name="flow" location="/tmp/SKILL.md">\nBody\n</skill>';
    kernel.services.register("commands.slash", {
      getStartSkillPrompt: async () => ({
        prompt: skillBlock,
        skill: { name: "flow", description: "Flow desc" },
      }),
    });

    await run("issue.create", { cwd: repo, title: "批量项一", body: "正文一", labels: ["p1"] });
    await run("issue.create", { cwd: repo, title: "批量项二", body: "正文二", labels: ["p2"] });
    const detail1 = (await run("issue.get", { cwd: repo, id: "local:1" })) as IssueDetail;
    const detail2 = (await run("issue.get", { cwd: repo, id: "local:2" })) as IssueDetail;
    const extraPrompt = "统一合入一个 PR";

    const result = (await run("issue.start", {
      cwd: repo,
      ids: ["local:1", "local:2"],
      mode: "batch",
      batchMode: "team-session",
      promptMode: "full",
      prompt: extraPrompt,
    })) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(started).toHaveLength(1);

    const expected1 = buildIssuePrompt(
      detail1,
      { promptMode: "full", providerLabel: "本地需求", cwd: repo },
      "zh",
    );
    const expected2 = buildIssuePrompt(
      detail2,
      { promptMode: "full", providerLabel: "本地需求", cwd: repo },
      "zh",
    );
    expect(started[0]!.prompt).toBe(
      `${skillBlock}\n\n${expected1}\n\n---\n\n${expected2}\n\n## 补充要求\n\n${extraPrompt}`,
    );

    expect(started[0]!.display).toEqual({
      kind: "start-work",
      skills: [{ name: "flow", description: "Flow desc" }],
      issues: [
        {
          key: "1",
          number: "#1",
          title: "批量项一",
          labels: ["p1"],
          providerLabel: "本地需求",
          body: "正文一",
        },
        {
          key: "2",
          number: "#2",
          title: "批量项二",
          labels: ["p2"],
          providerLabel: "本地需求",
          body: "正文二",
        },
      ],
      extraPrompt,
    });
    expect(JSON.stringify(started[0]!.display)).not.toContain("/tmp/SKILL.md");
  });

  it("filters empty comments and keeps at most the latest 10 in buildIssueBoardDisplayIssue", () => {
    const comments = [
      { author: "u0", body: "   ", createdAt: "2026-12-17T00:00:00Z" },
      ...Array.from({ length: 12 }, (_, idx) => ({
        author: `u${idx + 1}`,
        body: `  comment ${idx + 1}  `,
        createdAt: `2026-12-17T00:${String(idx + 1).padStart(2, "0")}:00Z`,
      })),
    ];
    const detail: IssueDetail = {
      id: "github:acme/app#42",
      ref: { providerId: "github", key: "acme/app#42" },
      key: "acme/app#42",
      providerId: "github",
      title: "Trim comments",
      status: "ready",
      labels: ["bug"],
      blockedBy: [],
      url: "https://github.com/acme/app/issues/42",
      updatedAt: "2026-12-17T08:00:00Z",
      body: "  Body text  ",
      comments,
    };
    const issue = buildIssueBoardDisplayIssue(detail, "GitHub");
    expect(issue.key).toBe("acme/app#42");
    expect(issue.number).toBe("#42");
    expect(issue.body).toBe("Body text");
    expect(issue.url).toBe("https://github.com/acme/app/issues/42");
    expect(issue.comments).toHaveLength(10);
    expect(issue.comments?.[0]).toEqual({
      author: "u3",
      body: "comment 3",
      createdAt: "2026-12-17T00:03:00Z",
    });
    expect(issue.comments?.[9]).toEqual({
      author: "u12",
      body: "comment 12",
      createdAt: "2026-12-17T00:12:00Z",
    });
  });
});
