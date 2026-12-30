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
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
  type CommandDefinition,
  type PluginPageContribution,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIssueBoardPlugin,
  ISSUE_BOARD_PAGE_ID,
  IssueProviderSource,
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
      const timestamp = "2026-12-17T08:00:00.000Z";
      const issue: IssueDetail = {
        id: `local:${key}`,
        ref: { providerId: "local", key },
        key,
        providerId: "local",
        title: input.title.trim(),
        status: input.status ?? "ready",
        labels: [...(input.labels ?? [])],
        blockedBy: [...(input.blockedBy ?? [])],
        updatedAt: timestamp,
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

describe("issue-board plugin", () => {
  async function setup(overrides: { readonly startError?: Error; readonly provider?: IssueProvider } = {}) {
    const repo = tempDir("mira-board-repo-");
    fs.mkdirSync(path.join(repo, ".git"));
    const kv = new Map<string, unknown>();
    const started: Array<Record<string, unknown>> = [];
    const notices: Array<{
      readonly title?: string;
      readonly message: string;
      readonly tone?: "success" | "info" | "warning" | "danger";
      readonly alertKey?: string;
      readonly skipInboxAlert?: boolean;
    }> = [];
    const provider = overrides.provider ?? createMemoryProvider();
    let kernelRef: ReturnType<typeof createKernel> | undefined;
    const scoped: ScopedIssueApp = {
      sessions: {
        get: (id) => ({ id }),
        list: () => [],
        async start(options) {
          started.push(options as unknown as Record<string, unknown>);
          if (overrides.startError) {
            throw overrides.startError;
          }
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
      notify(notice) {
        notices.push(notice);
      },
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
    const commands = () => kernel.contributions.getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT);
    const run = async (id: string, input: Record<string, unknown>) => {
      const command = commands().find((item) => item.id === id);
      if (!command) {
        throw new Error(`missing command ${id}`);
      }
      return command.handler(input);
    };
    return { repo, kv, started, notices, kernel, commands, run, scoped };
  }

  it("creates, reads, updates, comments and lists issues through commands", async () => {
    const { repo, commands, run } = await setup();
    expect(commands().map((item) => item.id)).toEqual(
      expect.arrayContaining([
        "issue.providers",
        "issue.list",
        "issue.get",
        "issue.create",
        "issue.update",
        "issue.comment",
        "issue.start",
        "issue.claim",
        "issue.release",
      ]),
    );
    const providers = (await run("issue.providers", { cwd: repo })) as {
      providers: { id: string; capabilities: { create: boolean } }[];
    };
    expect(providers.providers[0]).toMatchObject({ id: "local", capabilities: { create: true } });
    const created = (await run("issue.create", {
      cwd: repo,
      title: "首个需求",
      body: "描述",
      labels: ["功能"],
    })) as { id: string; ref: { key: string } };
    expect(created.id).toBe("local:1");
    const updated = (await run("issue.update", {
      cwd: repo,
      id: created.id,
      patch: { status: "review" },
    })) as { status: string };
    expect(updated.status).toBe("review");
    await run("issue.comment", { cwd: repo, id: created.id, body: "看看这里" });
    const detail = (await run("issue.get", { cwd: repo, id: created.id })) as {
      body: string;
      comments: { body: string }[];
    };
    expect(detail.body).toBe("描述");
    expect(detail.comments[0]?.body).toBe("看看这里");
    const listed = (await run("issue.list", { cwd: repo })) as { issues: { id: string }[] };
    expect(listed.issues.map((item) => item.id)).toEqual(["local:1"]);
  });

  it("records which session handed over the claim on the started session", async () => {
    const { repo, run, started } = await setup();
    const issue = (await run("issue.create", { cwd: repo, title: "复核后开工" })) as { id: string };
    const res = (await run("issue.start", {
      cwd: repo,
      ids: [issue.id],
      mode: "single",
      fromTriage: "sess-reviewer",
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(started[0]?.metadata).toMatchObject({ fromTriage: "sess-reviewer" });
  });

  it("starts a single issue, claims it, skips blocked or already claimed issues", async () => {
    const { repo, run, started } = await setup();
    const first = (await run("issue.create", { cwd: repo, title: "先做这个" })) as { id: string };
    const second = (await run("issue.create", { cwd: repo, title: "依赖第一个" })) as { id: string };
    await run("issue.update", { cwd: repo, id: second.id, blockedBy: [first.id] });
    const blocked = (await run("issue.start", { cwd: repo, ids: [second.id], mode: "single" })) as {
      ok: boolean;
      skipped?: boolean;
      skipReason?: string;
      blockers?: { id: string; title?: string }[];
    };
    expect(blocked.ok).toBe(false);
    expect(blocked.skipped).toBe(true);
    expect(blocked.skipReason).toBe("blocked_by_dependencies");
    expect(blocked.blockers).toEqual([{ id: "1", title: "先做这个" }]);
    expect(started).toHaveLength(0);

    const ok = (await run("issue.start", { cwd: repo, ids: [first.id], mode: "single" })) as {
      ok: boolean;
      sessionId?: string;
    };
    expect(ok.ok).toBe(true);
    expect(ok.sessionId).toBe("sess-1");
    expect(started).toHaveLength(1);
    expect(started[0]?.metadata).toMatchObject({
      issueId: first.id,
      issueProviderId: "local",
      issueKey: "1",
      issueTitle: "先做这个",
      source: {
        pluginId: "issue-board",
        pageId: ISSUE_BOARD_PAGE_ID,
        itemId: first.id,
        kind: "issue",
        label: "#1",
        title: "先做这个",
      },
    });
    const detail = (await run("issue.get", { cwd: repo, id: first.id })) as {
      status: string;
      assignee?: string;
    };
    expect(detail.status).toBe("in_progress");
    expect(detail.assignee).toBeTruthy();

    const again = (await run("issue.start", { cwd: repo, ids: [first.id], mode: "single" })) as {
      ok: boolean;
      skipReason?: string;
    };
    expect(again.ok).toBe(false);
    expect(again.skipReason).toBe("already_claimed");
    expect(started).toHaveLength(1);

    await run("issue.release", { cwd: repo, id: first.id });
    const released = (await run("issue.claim", { cwd: repo, id: first.id })) as {
      ok: boolean;
    };
    expect(released.ok).toBe(true);
  });

  it("does not register legacy ui.page and polls ready unblocked issues for automation", async () => {
    const { repo, kernel, run } = await setup();
    const ready = (await run("issue.create", { cwd: repo, title: "可以开工" })) as { id: string };
    const blockedIssue = (await run("issue.create", {
      cwd: repo,
      title: "还没开工但被阻塞",
    })) as { id: string };
    await run("issue.update", { cwd: repo, id: blockedIssue.id, blockedBy: [ready.id] });
    const done = (await run("issue.create", { cwd: repo, title: "已完成" })) as { id: string };
    await run("issue.update", { cwd: repo, id: done.id, status: "done" });

    // Legacy generic ui.page is retired in favor of the native desktop view.
    const page = kernel.contributions
      .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
      .find((item) => item.id === ISSUE_BOARD_PAGE_ID);
    expect(page).toBeUndefined();

    const source = kernel.contributions
      .getAll<AutomationSourceContribution>(AUTOMATION_SOURCE_CONTRIBUTION_POINT)
      .find((item) => item.id === "issue");
    expect(source).toBeDefined();
    const poll = await source!.poll({
      config: { labels: [] },
      cwd: repo,
      signal: new AbortController().signal,
    });
    expect(poll.items.map((item) => item.key)).toEqual(["local:1"]);

    const claimRes = (await run("issue.claim", { cwd: repo, id: ready.id })) as { ok: boolean };
    expect(claimRes.ok).toBe(true);
    const afterClaim = await source!.poll({
      config: {},
      cwd: repo,
      signal: new AbortController().signal,
    });
    expect(afterClaim.items).toHaveLength(0);
    const extra = (await run("issue.create", { cwd: repo, title: "待分诊" })) as { id: string };
    const triaged = (await run("issue.triage", {
      cwd: repo,
      id: extra.id,
      permission: "default",
    })) as { ok: boolean };
    expect(triaged.ok).toBe(true);
    expect(kernel.contributions.getAll(ISSUE_PROVIDER_POINT)).toHaveLength(1);
  });

  it("polls by priority then issue number, after syncing, and ignores finished blockers", async () => {
    const memory = createMemoryProvider();
    let syncs = 0;
    const { repo, kernel, run } = await setup({
      provider: {
        ...memory,
        async sync() {
          syncs += 1;
          // The remote closed #2 since the last poll.
          if (syncs === 2) await memory.update!({ cwd: repo }, "2", { status: "done" });
          return { ok: true, message: "", syncedAt: "" };
        },
      },
    });
    for (const labels of [["优先级:低"], ["优先级:高"], [], ["priority/medium"], ["P1"]]) {
      await run("issue.create", { cwd: repo, title: "需求", labels });
    }
    await run("issue.update", { cwd: repo, id: "local:4", blockedBy: ["local:2"] });
    const source = kernel.contributions
      .getAll<AutomationSourceContribution>(AUTOMATION_SOURCE_CONTRIBUTION_POINT)
      .find((item) => item.id === "issue")!;
    const keys = async () =>
      (
        await source.poll({ config: {}, cwd: repo, signal: new AbortController().signal })
      ).items.map((item) => item.key);

    expect(await keys()).toEqual(["local:2", "local:5", "local:1", "local:3"]);
    expect(await keys()).toEqual(["local:5", "local:4", "local:1", "local:3"]);
  });

  it("syncs before starting and skips an issue that is no longer ready only when asked to", async () => {
    const memory = createMemoryProvider();
    const { repo, run, started } = await setup({
      provider: {
        ...memory,
        async sync() {
          await memory.update!({ cwd: repo }, "1", { status: "blocked" });
          return { ok: true, message: "", syncedAt: "" };
        },
      },
    });
    await run("issue.create", { cwd: repo, title: "需求" });
    expect(await run("issue.start", { cwd: repo, ids: ["local:1"], requireReady: true })).toMatchObject({
      ok: false,
      skipReason: "not_ready",
    });
    expect(started).toHaveLength(0);
    expect(await run("issue.start", { cwd: repo, ids: ["local:1"] })).toMatchObject({ ok: true });
  });

  it("prepends the configured start skill without feeding it to model routing", async () => {
    const { repo, run, started, kernel } = await setup();
    kernel.services.register("commands.slash", {
      getStartSkillPrompt: async () => ({ prompt: "<skill>FLOW</skill>" }),
    });
    await run("issue.create", { cwd: repo, title: "需求甲" });
    await run("issue.start", { cwd: repo, ids: ["local:1"] });
    expect(started[0]!.prompt).toMatch(/^<skill>FLOW<\/skill>\n\n/);
    expect(started[0]!.prompt).toContain("需求甲");
    expect(started[0]!.routingContext).not.toContain("FLOW");
  });

  it("detects providers through the registry and resolves prefixed ids", async () => {
    const repo = tempDir("mira-board-registry-");
    const provider = createMemoryProvider();
    const source = new IssueProviderSource(() => [provider]);
    expect(await source.providerInfos({ cwd: repo })).toHaveLength(1);
    await provider.create?.({ cwd: repo }, { title: "定位测试" });
    const resolved = await source.getIssue({ cwd: repo }, undefined, "local:1");
    expect(resolved.detail.ref).toEqual({ providerId: "local", key: "1" });
  });

  it("locates a bare id in the source that owns it when several sources apply", async () => {
    const repo = tempDir("mira-board-bare-id-");
    const local = createMemoryProvider();
    const remote: IssueProvider = {
      ...createMemoryProvider(),
      id: "github",
      label: "GitHub",
      async get(_scope, key) {
        if (key !== "1" && key !== "3200") {
          throw new Error(`未找到 Issue #${key}`);
        }
        return {
          id: `github:acme/app#${key}`,
          ref: { providerId: "github", key: `acme/app#${key}` },
          key: `acme/app#${key}`,
          providerId: "github",
          title: "远端需求",
          status: "open",
          labels: [],
          blockedBy: [],
          updatedAt: "2026-12-22T00:00:00.000Z",
          body: "",
          comments: [],
        } as unknown as IssueDetail;
      },
    };
    const source = new IssueProviderSource(() => [local, remote]);
    const scope = { cwd: repo };

    expect((await source.getIssue(scope, undefined, "3200")).provider.id).toBe("github");
    expect((await source.resolveProvider(scope, undefined, "3200")).provider.id).toBe("github");
    await expect(source.getIssue(scope, undefined, "99")).rejects.toThrow(
      /本地需求: .*GitHub: 未找到 Issue #99/,
    );

    await local.create?.(scope, { title: "本地同号" });
    await expect(source.getIssue(scope, undefined, "1")).rejects.toThrow(
      /local:1.*github:acme\/app#1/,
    );
    expect((await source.getIssue(scope, "local", "1")).provider.id).toBe("local");
  });

  it("forwards operatorInitiated when explicitly passed by desktop launch", async () => {
    const { repo, run, started } = await setup();
    const issue = (await run("issue.create", { cwd: repo, title: "页面开工" })) as { id: string };
    // Desktop launch payload marks the action as operator-initiated.
    const desktop = (await run("issue.start", {
      cwd: repo,
      ids: [issue.id],
      mode: "single",
      operatorInitiated: true,
    })) as { ok: boolean };
    expect(desktop.ok).toBe(true);
    expect(started[0]?.operatorInitiated).toBe(true);

    // CLI command calls never carry the marker.
    await run("issue.release", { cwd: repo, id: issue.id });
    const cli = (await run("issue.start", {
      cwd: repo,
      ids: [issue.id],
      mode: "single",
    })) as { ok: boolean };
    expect(cli.ok).toBe(true);
    expect(started[1]).not.toHaveProperty("operatorInitiated");
  });

  it("keeps lead governance rejection code and data intact for start and triage commands", async () => {
    const rejection = Object.assign(new Error("模型不在主控候选列表"), {
      code: "LEAD_MODEL_NOT_ALLOWED",
      data: { candidates: [], overrideEnabled: false, hint: "省略 model 由 Mira 选择" },
    });
    const { repo, run } = await setup({ startError: rejection });
    const issue = (await run("issue.create", { cwd: repo, title: "被拒绝" })) as { id: string };
    await expect(
      run("issue.start", { cwd: repo, ids: [issue.id], mode: "single", operatorInitiated: true }),
    ).rejects.toMatchObject({
      code: "LEAD_MODEL_NOT_ALLOWED",
      data: { candidates: [], overrideEnabled: false, hint: "省略 model 由 Mira 选择" },
    });
    await expect(
      run("issue.triage", { cwd: repo, id: issue.id, operatorInitiated: true }),
    ).rejects.toMatchObject({
      code: "LEAD_MODEL_NOT_ALLOWED",
      data: { candidates: [], overrideEnabled: false, hint: "省略 model 由 Mira 选择" },
    });
  });

  it("exposes sync capability, scopeInfo, settingsTarget, linkedPr and issue.sync command", async () => {
    const syncCalls: Array<{ scope: string; key?: string }> = [];
    const remoteProvider: IssueProvider = {
      id: "remote",
      label: "Remote Tracker",
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        dependencies: true,
        sync: true,
        claim: "local",
        delivery: "pr",
      },
      settingsTarget: { pluginId: "remote-tracker", label: "配置追踪器" },
      async detect() {
        return true;
      },
      async scopeInfo() {
        return {
          displayLabel: "acme/demo",
          externalUrl: "https://example.com/acme/demo/issues",
          lastSyncedAt: "2026-12-18T00:00:00.000Z",
        };
      },
      async sync(scope, key) {
        syncCalls.push({ scope: scope.cwd, ...(key ? { key } : {}) });
        return {
          ok: true,
          message: key ? `已同步 ${key}` : "已同步远端",
          syncedAt: "2026-12-18T01:00:00.000Z",
        };
      },
      async list() {
        return [
          {
            id: "remote:42",
            ref: { providerId: "remote", key: "42" },
            title: "远端需求",
            status: "review",
            labels: ["feat"],
            blockedBy: [],
            createdAt: "2026-12-17T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:00.000Z",
            url: "https://example.com/acme/demo/issues/42",
            linkedPr: {
              url: "https://example.com/acme/demo/pull/99",
              number: 99,
              state: "open",
            },
            commentCount: 3,
          },
        ];
      },
      async get(_scope, key) {
        return {
          id: `remote:${key}`,
          ref: { providerId: "remote", key },
          title: "远端需求",
          status: "review",
          labels: ["feat"],
          blockedBy: [],
          createdAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-18T00:00:00.000Z",
          url: "https://example.com/acme/demo/issues/42",
          linkedPr: {
            url: "https://example.com/acme/demo/pull/99",
            number: 99,
            state: "open",
          },
          commentCount: 3,
          body: "正文内容",
          comments: [],
        };
      },
    };

    const { repo, run } = await setup({ provider: remoteProvider });
    const providersRes = (await run("issue.providers", { cwd: repo })) as {
      providers: Array<{
        id: string;
        capabilities: { sync?: boolean };
        settingsTarget?: { pluginId: string };
        displayLabel?: string;
        externalUrl?: string;
        lastSyncedAt?: string;
      }>;
    };
    expect(providersRes.providers).toHaveLength(1);
    expect(providersRes.providers[0]).toMatchObject({
      id: "remote",
      capabilities: { sync: true },
      settingsTarget: { pluginId: "remote-tracker" },
      displayLabel: "acme/demo",
      externalUrl: "https://example.com/acme/demo/issues",
      lastSyncedAt: "2026-12-18T00:00:00.000Z",
    });

    const syncAll = (await run("issue.sync", { cwd: repo })) as {
      ok: boolean;
      message: string;
      syncedAt?: string;
    };
    expect(syncAll.ok).toBe(true);
    expect(syncAll.message).toContain("已同步远端");
    expect(syncCalls).toEqual([{ scope: repo }]);

    const syncOne = (await run("issue.sync", { cwd: repo, id: "remote:42" })) as {
      ok: boolean;
      id: string;
    };
    expect(syncOne.ok).toBe(true);
    expect(syncOne.id).toBe("remote:42");
    expect(syncCalls).toEqual([{ scope: repo }, { scope: repo, key: "42" }]);

    await run("issue.claim", { cwd: repo, id: "remote:42", session: "sess-42" });
    const listRes = (await run("issue.list", { cwd: repo })) as {
      issues: Array<{
        id: string;
        linkedPr?: { number: number; state: string };
        commentCount?: number;
        sessionId?: string;
        claim?: { sessionId: string };
      }>;
    };
    expect(listRes.issues[0]).toMatchObject({
      id: "remote:42",
      linkedPr: { number: 99, state: "open" },
      commentCount: 3,
      sessionId: "sess-42",
      claim: { sessionId: "sess-42" },
    });

    const detailRes = (await run("issue.get", { cwd: repo, id: "remote:42" })) as {
      claim?: { sessionId: string };
      linkedPr?: { number: number };
    };
    expect(detailRes.linkedPr?.number).toBe(99);
    expect(detailRes.claim?.sessionId).toBe("sess-42");
  });

  it("filters remote claims (including expired leases) and checkStart rejections in automation poll, and preserves granular skipReason on start", async () => {
    const repo = tempDir("mira-board-poll-align-");
    const issues = [
      {
        id: "remote:acme/demo#1",
        ref: { providerId: "remote", key: "acme/demo#1" },
        key: "acme/demo#1",
        providerId: "remote",
        title: "Expired remote lock issue",
        status: "ready" as const,
        labels: [],
        blockedBy: [],
        updatedAt: "2026-12-18T00:00:00.000Z",
        body: "body 1",
        comments: [],
      },
      {
        id: "remote:acme/demo#2",
        ref: { providerId: "remote", key: "acme/demo#2" },
        key: "acme/demo#2",
        providerId: "remote",
        title: "Existing branch issue",
        status: "ready" as const,
        labels: [],
        blockedBy: [],
        updatedAt: "2026-12-18T00:00:00.000Z",
        body: "body 2",
        comments: [],
      },
      {
        id: "remote:acme/demo#3",
        ref: { providerId: "remote", key: "acme/demo#3" },
        key: "acme/demo#3",
        providerId: "remote",
        title: "Clean ready issue",
        status: "ready" as const,
        labels: [],
        blockedBy: [],
        updatedAt: "2026-12-18T00:00:00.000Z",
        body: "body 3",
        comments: [],
      },
    ];

    const provider: IssueProvider = {
      id: "remote",
      label: "Remote Tracker",
      capabilities: {
        create: false,
        edit: false,
        comment: false,
        dependencies: false,
        sync: false,
        claim: "git-ref",
        delivery: "pr",
      },
      async detect() {
        return true;
      },
      async list() {
        return issues;
      },
      async get(_scope, key) {
        const found = issues.find((item) => item.key === key || item.id === key);
        if (!found) throw new Error(`missing ${key}`);
        return found;
      },
      async listClaims() {
        return [
          {
            key: "acme/demo#1",
            claim: {
              ownerToken: "omp@host:old",
              sessionId: "old-session",
              holder: "omp@host",
              mode: "git-ref",
              acquiredAt: "2026-12-12T08:00:00.000Z",
              expiresAt: "2026-12-12T08:30:00.000Z",
              kind: "triage",
            },
          },
        ];
      },
      async checkStart(_scope, key) {
        if (key === "acme/demo#2") {
          return {
            ok: false,
            code: "branch_or_pr_exists",
            message: "已有对应本地分支",
          };
        }
        return { ok: true };
      },
    };

    const { kernel, run } = await setup({ provider });
    const source = kernel.contributions
      .getAll<AutomationSourceContribution>(AUTOMATION_SOURCE_CONTRIBUTION_POINT)
      .find((item) => item.id === "issue");
    expect(source).toBeDefined();

    const polled = await source!.poll({
      config: {},
      cwd: repo,
      signal: new AbortController().signal,
    });
    expect(polled.items.map((item) => item.key)).toEqual(["remote:acme/demo#3"]);

    const startBranchConflict = (await run("issue.start", {
      cwd: repo,
      ids: ["remote:acme/demo#2"],
      mode: "single",
    })) as { ok: boolean; skipped?: boolean; skipReason?: string };
    expect(startBranchConflict.ok).toBe(false);
    expect(startBranchConflict.skipped).toBe(true);
    expect(startBranchConflict.skipReason).toBe("branch_or_pr_exists");
  });

  it("assigns distinct alertKeys per blocked issue and treats already-done issues as informational", async () => {
    const { repo, notices, run } = await setup();
    const blocker = (await run("issue.create", { cwd: repo, title: "Blocker" })) as { id: string };
    const blockedA = (await run("issue.create", {
      cwd: repo,
      title: "Blocked A",
      blockedBy: [blocker.id],
    })) as { id: string };
    const blockedB = (await run("issue.create", {
      cwd: repo,
      title: "Blocked B",
      blockedBy: [blocker.id],
    })) as { id: string };
    const completed = (await run("issue.create", { cwd: repo, title: "Already done" })) as {
      id: string;
    };
    await run("issue.update", { cwd: repo, id: completed.id, status: "done" });

    await run("issue.start", { cwd: repo, ids: [blockedA.id], mode: "single" });
    await run("issue.start", { cwd: repo, ids: [blockedB.id], mode: "single" });
    const doneRes = (await run("issue.start", {
      cwd: repo,
      ids: [completed.id],
      mode: "single",
    })) as { ok: boolean; skipped?: boolean; skipReason?: string; tone?: string };

    expect(notices).toHaveLength(3);
    expect(notices[0]?.tone).toBe("warning");
    expect(notices[1]?.tone).toBe("warning");
    expect(notices[0]?.alertKey).toBe(`start-blocked:${blockedA.id}:blocked_by_dependencies`);
    expect(notices[1]?.alertKey).toBe(`start-blocked:${blockedB.id}:blocked_by_dependencies`);
    expect(notices[0]?.alertKey).not.toBe(notices[1]?.alertKey);

    expect(doneRes.ok).toBe(false);
    expect(doneRes.skipped).toBe(true);
    expect(doneRes.skipReason).toBe("no_items");
    expect(doneRes.tone).toBe("info");
    expect(notices[2]).toMatchObject({
      tone: "info",
      skipInboxAlert: true,
    });
  });
});
