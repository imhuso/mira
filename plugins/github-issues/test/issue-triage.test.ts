import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  COMMAND_CONTRIBUTION_POINT,
  UI_PAGE_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
  type CommandDefinition,
  type PluginPageContribution,
} from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDefaultTriagePrompt,
  createGithubIssuesPlugin,
  DEFAULT_TRIAGE_MARKER,
  GITHUB_ISSUES_PAGE_ID,
} from "../src/index.ts";

interface MockSessionRecord {
  id: string;
  cwd: string;
  projectCwd?: string;
  status: "idle" | "running" | "error" | "disposed";
  archived?: boolean;
  metadata?: Record<string, unknown>;
  outcome?: { state?: string };
  activity?: { state?: string };
  waitingAgentNames?: readonly string[];
}

function createTriageTestHarness(options: {
  issues: Array<Record<string, unknown>>;
  commentsByIssue?: Record<number, Array<Record<string, unknown>>>;
  cwd?: string;
  repo?: string;
}) {
  const kv = new Map<string, unknown>();
  const liveSessions = new Map<string, MockSessionRecord>();
  const startedSessions: Array<Record<string, unknown>> = [];
  const fetchedUrls: string[] = [];
  const fetchedSignals: Array<{ url: string; signal?: AbortSignal | null }> = [];
  const labelMutationUrls: string[] = [];
  const delivered: Array<{ sessionId: string; text: string }> = [];
  const control: {
    deliverError?: Error;
    unarchiveError?: Error;
    contextUsage?: { usedTokens: number; windowTokens: number };
  } = {};
  const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  let sessionSeq = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    fetchedUrls.push(`${method} ${url}`);
    fetchedSignals.push({ url, signal: init?.signal });

    if (url.includes("/labels") && method !== "GET") {
      labelMutationUrls.push(`${method} ${url}`);
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const commentMatch = /\/issues\/(\d+)\/comments/.exec(url);
    if (commentMatch) {
      const issueNum = Number(commentMatch[1]);
      const comments = options.commentsByIssue?.[issueNum] ?? [];
      const page = Number(new URL(url, "http://localhost").searchParams.get("page") ?? "1");
      const perPage = Number(
        new URL(url, "http://localhost").searchParams.get("per_page") ?? "100",
      );
      return new Response(
        JSON.stringify(comments.slice((page - 1) * perPage, page * perPage)),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    const singleIssueMatch = /\/issues\/(\d+)$/.exec(url);
    if (singleIssueMatch) {
      const issueNum = Number(singleIssueMatch[1]);
      const found = options.issues.find((i) => i.number === issueNum);
      if (!found) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify(found), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("/issues")) {
      return new Response(JSON.stringify(options.issues), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const emitEvent = (topic: string, payload: unknown) => {
    for (const handler of eventHandlers.get(topic) ?? []) {
      handler(payload);
    }
  };

  const defaultCwd = options.cwd ?? "/tmp/triage-demo";
  const repo = options.repo ?? "acme/demo";

  const kernel = createKernel();
  kernel.services.register("app", {
    forPlugin() {
      return {
        sessions: {
          async start(opts: Record<string, unknown>) {
            sessionSeq += 1;
            const id = `sess-triage-${sessionSeq}`;
            startedSessions.push({ id, ...opts });
            const snap: MockSessionRecord = {
              id,
              cwd: String(opts.cwd ?? defaultCwd),
              projectCwd: String(opts.cwd ?? defaultCwd),
              status: "running",
              metadata: (opts.metadata as Record<string, unknown> | undefined) ?? {},
            };
            liveSessions.set(id, snap);
            return { id, cwd: snap.cwd, projectCwd: snap.projectCwd };
          },
          get(id: string) {
            return liveSessions.get(id);
          },
          list() {
            return [...liveSessions.values()];
          },
          async updateMetadata(id: string, patch: Record<string, unknown>) {
            const existing = liveSessions.get(id);
            if (existing) {
              existing.metadata = { ...(existing.metadata ?? {}), ...patch };
              emitEvent("session.updated", { ...existing });
            }
          },
          async deliver(sessionId: string, text: string) {
            if (control.deliverError) throw control.deliverError;
            delivered.push({ sessionId, text });
            const snap = liveSessions.get(sessionId)!;
            snap.status = "running";
            snap.outcome = undefined;
            emitEvent("session.updated", { ...snap });
          },
          async getContextUsage() {
            return control.contextUsage;
          },
          async archive(id: string) {
            liveSessions.get(id)!.archived = true;
          },
          setModel() {},
          setPermissionMode() {},
          setWorktree() {},
          unarchive(id: string) {
            if (control.unarchiveError) throw control.unarchiveError;
            const snap = liveSessions.get(id)!;
            snap.archived = false;
            emitEvent("session.updated", { ...snap });
          },
        },
        workspaces: {
          async list() {
            return [{ id: "w1", name: "demo", path: defaultCwd }];
          },
          async getDefault() {
            return { id: "w1", name: "demo", path: defaultCwd };
          },
        },
        storage: {
          async get<T>(key: string) {
            return kv.get(key) as T | undefined;
          },
          async set(key: string, val: unknown) {
            kv.set(key, val);
          },
          async delete(key: string) {
            return kv.delete(key);
          },
          async list(prefix?: string) {
            return [...kv.keys()].filter((k) => !prefix || k.startsWith(prefix));
          },
        },
        secrets: {
          async get() {
            return undefined;
          },
          async set() {},
          async delete() {},
        },
        channels: {
          async send() {
            return { ok: true };
          },
          onInbound() {
            return () => {};
          },
        },
        events: {
          on(topic: string, handler: (payload: unknown) => void) {
            let set = eventHandlers.get(topic);
            if (!set) {
              set = new Set();
              eventHandlers.set(topic, set);
            }
            set.add(handler);
            return () => {
              set?.delete(handler);
            };
          },
        },
        views: {
          invalidate() {},
        },
        every() {
          return () => {};
        },
        notify() {},
      };
    },
  });

  const plugin = createGithubIssuesPlugin({ fetchImpl: mockFetch });
  kernel.register(plugin);
  kernel.setPluginConfig("github-issues", {
    repo,
    claimMode: "local",
    syncStatusLabels: true,
  });

  return {
    kernel,
    kv,
    liveSessions,
    startedSessions,
    fetchedUrls,
    fetchedSignals,
    labelMutationUrls,
    delivered,
    control,
    emitEvent,
    defaultCwd,
    repo,
    getCmd(id: string): CommandDefinition {
      const cmd = kernel.contributions
        .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
        .find((c) => c.id === id);
      if (!cmd) throw new Error(`Command not found: ${id}`);
      return cmd;
    },
    getSource(id: string): AutomationSourceContribution {
      const src = kernel.contributions
        .getAll<AutomationSourceContribution>(AUTOMATION_SOURCE_CONTRIBUTION_POINT)
        .find((s) => s.id === id);
      if (!src) throw new Error(`Source not found: ${id}`);
      return src;
    },
    getPage(): PluginPageContribution {
      const page = kernel.contributions
        .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
        .find((p) => p.id === GITHUB_ISSUES_PAGE_ID);
      if (!page) throw new Error("Issues page not found");
      return page;
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("github.issues.triage automation source", () => {
  it("filters by all-matching labels, excludeLabels, marker, live sessions, claims, closed state, and does NOT block on blockingLabels", async () => {
    const harness = createTriageTestHarness({
      issues: [
        {
          number: 10,
          title: "Feedback with blocking label should still match",
          body: "User feedback",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/10",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 1,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }, { name: "blocked" }],
        },
        {
          number: 11,
          title: "Already triaged with marker comment",
          body: "User feedback",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/11",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 1,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
        {
          number: 12,
          title: "Missing one required label",
          body: "Only one label",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/12",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 3,
          labels: [{ name: "来源:反馈" }],
        },
        {
          number: 13,
          title: "Excluded by excludeLabels",
          body: "Excluded",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/13",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 2,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }, { name: "跳过复核" }],
        },
        {
          number: 14,
          title: "Closed feedback issue",
          body: "Closed",
          state: "closed",
          html_url: "https://github.com/acme/demo/issues/14",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 0,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
        {
          number: 15,
          title: "Claimed feedback issue",
          body: "Claimed",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/15",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 0,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
        {
          number: 16,
          title: "Bound to live session",
          body: "Live session",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/16",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "bot" },
          comments: 0,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
      ],
      commentsByIssue: {
        10: [{ id: 1, body: "Normal user comment without marker", user: { login: "u1" } }],
        11: [
          {
            id: 2,
            body: `${DEFAULT_TRIAGE_MARKER}\n已完成复核`,
            user: { login: "mira-bot" },
          },
        ],
      },
    });

    await harness.kernel.reconcile();

    // Acquire a local claim on #15
    const acquireRes = (await harness.getCmd("github.claim.acquire").handler({
      number: 15,
      sessionId: "other-session",
      cwd: harness.defaultCwd,
    })) as { ok: boolean };
    expect(acquireRes.ok).toBe(true);

    // Pre-sync so we can bind #16 to a live session
    await harness.getCmd("github.sync").handler({ cwd: harness.defaultCwd });
    const stored = harness.kv.get("issues:acme/demo") as Array<Record<string, unknown>>;
    harness.kv.set(
      "issues:acme/demo",
      stored.map((i) => (i.number === 16 ? { ...i, sessionId: "live-16" } : i)),
    );
    harness.liveSessions.set("live-16", {
      id: "live-16",
      cwd: harness.defaultCwd,
      status: "running",
    });

    harness.fetchedUrls.length = 0;

    const triageSource = harness.getSource("github.issues.triage");
    const res = await triageSource.poll({
      config: { excludeLabels: ["跳过复核"] },
      cwd: harness.defaultCwd,
      signal: new AbortController().signal,
    });

    // Only #10 matches (blocking label "blocked" / "待确认" did NOT block it)
    expect(res.items.map((it) => it.key)).toEqual(["acme/demo#10"]);
    expect(res.items[0]?.data).toMatchObject({
      number: 10,
      marker: DEFAULT_TRIAGE_MARKER,
    });

    // Comments were fetched ONLY for label-matched candidates, NOT #12 or #13
    const commentFetches = harness.fetchedUrls.filter((u) => u.includes("/comments"));
    expect(commentFetches.some((u) => u.includes("/issues/10/comments"))).toBe(true);
    expect(commentFetches.some((u) => u.includes("/issues/11/comments"))).toBe(true);
    expect(commentFetches.some((u) => u.includes("/issues/12/comments"))).toBe(false);
    expect(commentFetches.some((u) => u.includes("/issues/13/comments"))).toBe(false);

    // Once #16's bound session is disposed, #16 becomes eligible
    harness.liveSessions.set("live-16", {
      id: "live-16",
      cwd: harness.defaultCwd,
      status: "disposed",
    });
    const resAfterDispose = await triageSource.poll({
      config: { excludeLabels: ["跳过复核"] },
      cwd: harness.defaultCwd,
      signal: new AbortController().signal,
    });
    expect(resAfterDispose.items.map((it) => it.key)).toEqual([
      "acme/demo#10",
      "acme/demo#16",
    ]);

    await harness.kernel.dispose();
  });

  it("default triage prompt instructs using ask for unresolved product choices and forbids reporting done when undecided", () => {
    const prompt = buildDefaultTriagePrompt(
      {
        number: 2738,
        title: "新客券未自动抵扣",
        url: "https://github.com/acme/demo/issues/2738",
      },
      DEFAULT_TRIAGE_MARKER,
    );
    expect(prompt).toContain("`ask`");
    expect(prompt).toContain("`needs_user`");
    expect(prompt).toContain("禁止报 `done`");
    expect(prompt).toContain(DEFAULT_TRIAGE_MARKER);
    expect(prompt).toContain("不要修改代码、不要创建分支或 PR、不要直接开工");
  });

  it("forwards AbortSignal to syncIssues and claimEngine.listClaims during poll", async () => {
    const harness = createTriageTestHarness({
      issues: [
        {
          number: 21,
          title: "Signal propagation test",
          body: "body",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/21",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "feedback-bot" },
          comments: 0,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
      ],
    });
    await harness.kernel.reconcile();

    const controller = new AbortController();
    const triageSource = harness.getSource("github.issues.triage");
    await triageSource.poll({
      config: {},
      cwd: harness.defaultCwd,
      signal: controller.signal,
    });

    const issuesFetch = harness.fetchedSignals.find((r) => r.url.includes("/issues?"));
    expect(issuesFetch?.signal).toBeDefined();
    expect(issuesFetch?.signal?.aborted).toBe(false);
    controller.abort();
    expect(issuesFetch?.signal?.aborted).toBe(true);

    const abortedController = new AbortController();
    abortedController.abort();
    await expect(
      triageSource.poll({
        config: {},
        cwd: harness.defaultCwd,
        signal: abortedController.signal,
      }),
    ).rejects.toThrow("Poll aborted");

    await harness.kernel.dispose();
  });
});

describe("github.triage command", () => {
  it("starts a triage-claimed, no-worktree triage session with mode=triage, model :effort, ask prompt, and restores issue on end without marking done", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-triage-test-"));
    tempDirs.push(tmpRepo);

    const harness = createTriageTestHarness({
      cwd: tmpRepo,
      issues: [
        {
          number: 42,
          title: "Checkout button unresponsive on mobile",
          body: "Steps to reproduce...",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/42",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "feedback-bot" },
          comments: 0,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
      ],
    });

    await harness.kernel.reconcile();
    await harness.getCmd("github.sync").handler({ cwd: tmpRepo });

    const triageCmd = harness.getCmd("github.triage");
    expect(triageCmd.domain).toBe("github");
    expect(triageCmd.action).toBe("triage");
    expect(triageCmd.positionalArgs).toEqual(["number"]);

    const res = (await triageCmd.handler({
      number: 42,
      cwd: tmpRepo,
      model: "anthropic/claude-sonnet-4-5:high",
      teamMode: true,
      rigor: "strict",
      shape: "boost",
      permission: "auto",
      prompt: "重点排查移动端触控事件。",
      askTimeoutSeconds: 90,
    })) as {
      ok: boolean;
      sessionId?: string;
      data?: { sessionId?: string; mode?: string };
    };

    expect(res.ok).toBe(true);
    expect(res.sessionId).toBe("sess-triage-1");
    expect(res.data).toMatchObject({
      sessionId: "sess-triage-1",
      mode: "triage",
    });

    // Verify session start parameters
    expect(harness.startedSessions).toHaveLength(1);
    const started = harness.startedSessions[0]!;
    expect(started.cwd).toBe(tmpRepo);
    expect(started.worktree).toBe(false);
    expect(started.model).toEqual({
      provider: "anthropic",
      id: "claude-sonnet-4-5",
    });
    expect(started.thinkingLevel).toBe("high");
    expect(started.teamMode).toBe(true);
    expect(started.rigor).toBe("strict");
    expect(started.shape).toBe("boost");
    expect(started.permissionMode).toBe("auto");

    // Verify metadata: mode="triage" and explicit unattended=false
    const meta = started.metadata as {
      mode?: string;
      unattended?: boolean;
      source?: { mode?: string; number?: number };
    };
    expect(meta.mode).toBe("triage");
    expect(meta.unattended).toBe(false);
    expect(meta.source?.mode).toBe("triage");
    expect(meta.source?.number).toBe(42);

    // Verify prompt includes default triage instructions, extra prompt, and timed ask instruction
    const prompt = String(started.prompt);
    expect(prompt).toContain(DEFAULT_TRIAGE_MARKER);
    expect(prompt).toContain("重点排查移动端触控事件。");
    expect(prompt).toContain("是否立即开工 #42？");
    expect(prompt).toContain("timeoutSeconds: 90");
    expect(prompt).toContain("不开工");
    expect(prompt).toContain(
      'mira github start 42 --from-triage "$MIRA_SESSION_ID" --model anthropic/claude-sonnet-4-5:high --team-mode true --rigor strict --shape boost',
    );

    // The triage lock is bound to the triage session with a 30-minute lease and does not mutate GitHub status labels
    const claimStatus = (await harness.getCmd("github.claim.status").handler({
      number: 42,
      cwd: tmpRepo,
    })) as { claim?: { sessionId?: string; kind?: string; expiresAt?: string } | null };
    expect(claimStatus.claim?.sessionId).toBe("sess-triage-1");
    expect(claimStatus.claim?.kind).toBe("triage");
    const leaseMs = Date.parse(claimStatus.claim!.expiresAt!) - Date.now();
    expect(leaseMs).toBeGreaterThan(29 * 60_000);
    expect(leaseMs).toBeLessThanOrEqual(30 * 60_000);
    expect(harness.labelMutationUrls).toHaveLength(0);

    // Already claimed for triage: a second triage skips and starts no new session
    const second = (await triageCmd.handler({ number: 42, cwd: tmpRepo })) as {
      ok: boolean;
      skipped?: boolean;
      skipReason?: string;
    };
    expect(second).toMatchObject({ ok: false, skipped: true, skipReason: "already_claimed" });
    expect(harness.startedSessions).toHaveLength(1);

    // Verify issue binding is triage mode and NOT in_progress
    const storedBeforeEnd = harness.kv.get("issues:acme/demo") as Array<{
      number: number;
      workStatus: string;
      sessionId?: string;
      sessionMode?: string;
    }>;
    const issue42Before = storedBeforeEnd.find((i) => i.number === 42)!;
    expect(issue42Before.workStatus).toBe("open");
    expect(issue42Before.sessionId).toBe("sess-triage-1");
    expect(issue42Before.sessionMode).toBe("triage");

    // Legacy github.issues ui.page is retired in favor of native Issues view
    expect(
      harness.kernel.contributions
        .getAll<PluginPageContribution>(UI_PAGE_CONTRIBUTION_POINT)
        .find((p) => p.id === GITHUB_ISSUES_PAGE_ID),
    ).toBeUndefined();

    // Simulate triage session pausing (running -> idle without outcome, e.g. waiting for subagents):
    // must NOT clear triage binding yet.
    const liveSnap = harness.liveSessions.get("sess-triage-1")!;
    liveSnap.status = "idle";
    harness.emitEvent("session.updated", { ...liveSnap });
    await new Promise((r) => setTimeout(r, 20));

    const storedWhileWaiting = harness.kv.get("issues:acme/demo") as Array<{
      number: number;
      workStatus: string;
      sessionId?: string;
      sessionMode?: string;
    }>;
    const issue42WhileWaiting = storedWhileWaiting.find((i) => i.number === 42)!;
    expect(issue42WhileWaiting.workStatus).toBe("open");
    expect(issue42WhileWaiting.sessionId).toBe("sess-triage-1");
    expect(issue42WhileWaiting.sessionMode).toBe("triage");

    // Idle with in-flight background work (waitingAgentNames / background outcome) must NOT clear binding either
    liveSnap.waitingAgentNames = ["qa"];
    liveSnap.outcome = { state: "background" };
    harness.emitEvent("session.updated", { ...liveSnap });
    await new Promise((r) => setTimeout(r, 20));

    const storedWithBg = harness.kv.get("issues:acme/demo") as Array<{
      number: number;
      sessionId?: string;
      sessionMode?: string;
    }>;
    const issue42WithBg = storedWithBg.find((i) => i.number === 42)!;
    expect(issue42WithBg.sessionId).toBe("sess-triage-1");
    expect(issue42WithBg.sessionMode).toBe("triage");

    // Simulate triage session finishing (idle with settled outcome, no background work)
    liveSnap.waitingAgentNames = [];
    liveSnap.outcome = { state: "done" };
    harness.emitEvent("session.updated", { ...liveSnap });

    // Allow async repo-lock restore to flush
    await new Promise((r) => setTimeout(r, 20));

    const storedAfterEnd = harness.kv.get("issues:acme/demo") as Array<{
      number: number;
      workStatus: string;
      sessionId?: string;
      sessionMode?: string;
      labels: string[];
    }>;
    const issue42After = storedAfterEnd.find((i) => i.number === 42)!;
    expect(issue42After.workStatus).toBe("open");
    expect(issue42After.sessionId).toBeUndefined();
    expect(issue42After.sessionMode).toBeUndefined();
    expect(issue42After.labels).toEqual(["来源:反馈", "待确认"]);
    expect(harness.labelMutationUrls).toHaveLength(0);

    // Triage end releases the triage lock
    const claimAfter = (await harness.getCmd("github.claim.status").handler({
      number: 42,
      cwd: tmpRepo,
    })) as { claim?: unknown };
    expect(claimAfter.claim).toBeNull();

    await harness.kernel.dispose();
  });

  it("github.start --from-triage 把复核锁原地 CAS 转成开工锁，中间无释放；会话不符时拒绝", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-triage-start-"));
    tempDirs.push(tmpRepo);
    const harness = createTriageTestHarness({
      cwd: tmpRepo,
      issues: [
        {
          number: 43,
          title: "Cart total mismatch",
          body: "...",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/43",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "maintainer" },
          author_association: "OWNER",
          comments: 0,
          labels: [{ name: "待确认" }],
        },
      ],
    });
    await harness.kernel.reconcile();
    await harness.getCmd("github.sync").handler({ cwd: tmpRepo });
    const triage = (await harness.getCmd("github.triage").handler({ number: 43, cwd: tmpRepo })) as {
      ok: boolean;
      sessionId?: string;
    };
    expect(triage.ok).toBe(true);
    const triageSessionId = triage.sessionId!;
    const status = async () =>
      ((await harness.getCmd("github.claim.status").handler({ number: 43, cwd: tmpRepo })) as {
        claim?: { sessionId?: string; kind?: string; since?: string; expiresAt?: string } | null;
      }).claim;
    const before = await status();
    expect(before?.kind).toBe("triage");

    const startCmd = harness.getCmd("github.start");
    // Session mismatch: no conversion; the lock stays a triage lock
    const mismatch = (await startCmd.handler({
      number: 43,
      cwd: tmpRepo,
      worktree: false,
      fromTriage: "sess-someone-else",
    })) as { ok: boolean };
    expect(mismatch.ok).toBe(false);
    expect(await status()).toMatchObject({ sessionId: triageSessionId, kind: "triage" });
    expect(harness.startedSessions).toHaveLength(1);

    // Record every local claim-table write to prove #43 stays locked throughout the conversion
    const snapshots: Array<Record<string, { kind?: string }>> = [];
    const realSet = harness.kv.set.bind(harness.kv);
    harness.kv.set = (key: string, value: unknown) => {
      if (key === "localClaims:acme/demo") {
        snapshots.push(structuredClone(value) as Record<string, { kind?: string }>);
      }
      return realSet(key, value);
    };
    const started = (await startCmd.handler({
      number: 43,
      cwd: tmpRepo,
      worktree: false,
      "from-triage": triageSessionId,
    })) as { ok: boolean; sessionId?: string };
    harness.kv.set = realSet;
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snap of snapshots) {
      expect(snap["43"]).toBeDefined();
    }
    const after = await status();
    expect(after?.kind).toBe("work");
    expect(after?.sessionId).toBe(started.sessionId);
    expect(after?.since).toBe(before?.since);

    await harness.kernel.dispose();
  });

  it("renders promptFile template variables, rejects path traversal, and respects askStart=false", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-triage-pf-"));
    tempDirs.push(tmpRepo);
    const promptDir = path.join(tmpRepo, ".mira", "prompts");
    fs.mkdirSync(promptDir, { recursive: true });
    fs.writeFileSync(
      path.join(promptDir, "triage.md"),
      "复核 #{{issue.number}}：{{issue.title}}\n链接：{{issue.url}}\n标记：{{marker}}",
      "utf8",
    );

    const harness = createTriageTestHarness({
      cwd: tmpRepo,
      issues: [
        {
          number: 77,
          title: "Search returns 500",
          body: "Details",
          state: "open",
          html_url: "https://github.com/acme/demo/issues/77",
          updated_at: "2026-12-08T01:00:00Z",
          user: { login: "u" },
          comments: 0,
          labels: [{ name: "来源:反馈" }, { name: "待确认" }],
        },
      ],
    });

    await harness.kernel.reconcile();
    await harness.getCmd("github.sync").handler({ cwd: tmpRepo });

    const triageCmd = harness.getCmd("github.triage");

    // Path traversal must be rejected
    const traversalRes = (await triageCmd.handler({
      number: 77,
      cwd: tmpRepo,
      promptFile: "../outside.md",
    })) as { ok: boolean; message: string };
    expect(traversalRes.ok).toBe(false);
    expect(traversalRes.message).toContain("outside the repository directory");

    // Absolute path must be rejected
    const absRes = (await triageCmd.handler({
      number: 77,
      cwd: tmpRepo,
      promptFile: "/etc/passwd",
    })) as { ok: boolean; message: string };
    expect(absRes.ok).toBe(false);
    expect(absRes.message).toContain("repo-relative path");

    // Valid repo-relative promptFile with askStart=false
    const okRes = (await triageCmd.handler({
      number: 77,
      cwd: tmpRepo,
      promptFile: ".mira/prompts/triage.md",
      askStart: false,
    })) as { ok: boolean; sessionId?: string };
    expect(okRes.ok).toBe(true);
    expect(okRes.sessionId).toBe("sess-triage-1");

    const prompt = String(harness.startedSessions[0]?.prompt ?? "");
    expect(prompt).toBe(
      `复核 #77：Search returns 500\n链接：https://github.com/acme/demo/issues/77\n标记：${DEFAULT_TRIAGE_MARKER}`,
    );
    expect(prompt).not.toContain("是否立即开工");

    // Simulate triage session being disposed directly (without outcome): must restore and not mark done
    const liveSnap = harness.liveSessions.get("sess-triage-1")!;
    liveSnap.status = "disposed";
    harness.emitEvent("session.updated", { ...liveSnap });
    await new Promise((r) => setTimeout(r, 20));

    const storedAfterDispose = harness.kv.get("issues:acme/demo") as Array<{
      number: number;
      workStatus: string;
      sessionId?: string;
      sessionMode?: string;
      labels: string[];
    }>;
    const issue77After = storedAfterDispose.find((i) => i.number === 77)!;
    expect(issue77After.workStatus).toBe("open");
    expect(issue77After.sessionId).toBeUndefined();
    expect(issue77After.sessionMode).toBeUndefined();
    expect(issue77After.labels).toEqual(["来源:反馈", "待确认"]);

    await harness.kernel.dispose();
  });

  it("default triage prompt instructs using ask for unresolved product choices and forbids reporting done when undecided", () => {
    const prompt = buildDefaultTriagePrompt(
      {
        number: 2738,
        title: "新客券未自动抵扣",
        url: "https://github.com/acme/demo/issues/2738",
      },
      DEFAULT_TRIAGE_MARKER,
    );
    expect(prompt).toContain("`ask`");
    expect(prompt).toContain("`needs_user`");
    expect(prompt).toContain("禁止报 `done`");
    expect(prompt).toContain(DEFAULT_TRIAGE_MARKER);
    expect(prompt).toContain("不要修改代码、不要创建分支或 PR、不要直接开工");
  });
});

const RETRIGGER_MARKER = "反馈回复：";
const REVIEWED_COMMENT = `${DEFAULT_TRIAGE_MARKER}\n已复核`;

function feedbackIssue(number: number, commentCount: number): Record<string, unknown> {
  return {
    number,
    title: `Feedback #${number}`,
    body: "User feedback",
    state: "open",
    html_url: `https://github.com/acme/demo/issues/${number}`,
    updated_at: "2026-12-08T01:00:00Z",
    user: { login: "feedback-bot" },
    comments: commentCount,
    labels: [{ name: "来源:反馈" }, { name: "待确认" }],
  };
}

function commentRecord(
  id: number,
  body: string,
  createdAt: string,
): Record<string, unknown> {
  return { id, body, created_at: createdAt, user: { login: "u1" } };
}

/** Generates comments in order with strictly increasing timestamps, for building cross-page fixtures. */
function orderedComments(
  entries: ReadonlyArray<{ readonly id: number; readonly body: string }>,
): Array<Record<string, unknown>> {
  const base = Date.UTC(2026, 11, 1, 0, 0, 0);
  return entries.map((entry, index) =>
    commentRecord(entry.id, entry.body, new Date(base + index * 60_000).toISOString()),
  );
}

function fillerComments(fromId: number, count: number): Array<{ id: number; body: string }> {
  return Array.from({ length: count }, (_, index) => ({
    id: fromId + index,
    body: `讨论 ${fromId + index}`,
  }));
}

describe("github.issues.triage retrigger", () => {
  it("仅在复核标记评论之后出现 retrigger 回复时再次触发，key 带最新回复编号且同回复稳定、新回复换 key", async () => {
    const comments22 = [
      commentRecord(300, REVIEWED_COMMENT, "2026-12-01T00:00:00Z"),
      commentRecord(
        301,
        `${RETRIGGER_MARKER}补充：只在 iPhone 出现`,
        "2026-12-02T00:00:00Z",
      ),
    ];
    const harness = createTriageTestHarness({
      issues: [
        feedbackIssue(21, 2),
        feedbackIssue(22, 2),
        feedbackIssue(23, 2),
        feedbackIssue(24, 1),
        feedbackIssue(25, 3),
      ],
      commentsByIssue: {
        // Reply precedes the triage comment: do not retrigger
        21: [
          commentRecord(201, `${RETRIGGER_MARKER}复核前发的回复`, "2026-12-01T00:00:00Z"),
          commentRecord(202, REVIEWED_COMMENT, "2026-12-02T00:00:00Z"),
        ],
        22: comments22,
        // Marker appears only in a quote: not counted as triaged; trigger as usual
        23: [
          commentRecord(231, `> ${DEFAULT_TRIAGE_MARKER}\n引用复核标记`, "2026-12-01T00:00:00Z"),
          commentRecord(232, "普通讨论", "2026-12-02T01:00:00Z"),
        ],
        // Never triaged: trigger as usual; key has no suffix
        24: [
          commentRecord(241, `${RETRIGGER_MARKER}首次反馈`, "2026-12-01T00:00:00Z"),
        ],
        // Multiple replies: use the latest, allowing leading whitespace in the body
        25: [
          commentRecord(250, REVIEWED_COMMENT, "2026-12-01T00:00:00Z"),
          commentRecord(251, `${RETRIGGER_MARKER}第一条回复`, "2026-12-02T00:00:00Z"),
          commentRecord(
            252,
            `  ${RETRIGGER_MARKER}第二条回复`,
            "2026-12-03T00:00:00Z",
          ),
        ],
      },
    });
    await harness.kernel.reconcile();

    const source = harness.getSource("github.issues.triage");
    const poll = () =>
      source.poll({
        config: { retriggerMarker: RETRIGGER_MARKER },
        cwd: harness.defaultCwd,
        signal: new AbortController().signal,
      });

    const first = await poll();
    expect(first.items.map((it) => it.key)).toEqual([
      "acme/demo#22@301",
      "acme/demo#23",
      "acme/demo#24",
      "acme/demo#25@252",
    ]);

    // Polling again for the same reply: key stays stable
    const second = await poll();
    expect(second.items.map((it) => it.key)).toEqual(first.items.map((it) => it.key));

    // New reply appears: key switches to the new reply ID
    comments22.push(
      commentRecord(340, `${RETRIGGER_MARKER}又补充了一点`, "2026-12-04T00:00:00Z"),
    );
    const third = await poll();
    expect(third.items.map((it) => it.key)).toContain("acme/demo#22@340");
    expect(third.items.map((it) => it.key)).not.toContain("acme/demo#22@301");

    // retriggerMarker not configured: behavior unchanged; #22/#25 with existing marker comments are skipped, and #23's quoted marker is still skipped by substring match
    const unconfigured = await source.poll({
      config: {},
      cwd: harness.defaultCwd,
      signal: new AbortController().signal,
    });
    expect(unconfigured.items.map((it) => it.key)).toEqual(["acme/demo#24"]);

    await harness.kernel.dispose();
  });

  it("再次触发仅放行空闲复核会话：运行中、等待回答、等待审批、开工会话仍阻挡", async () => {
    const numbers = [31, 32, 33, 34, 35, 36, 37, 38];
    const issues = numbers.map((n) => feedbackIssue(n, n === 36 ? 1 : 2));
    const commentsByIssue: Record<number, Array<Record<string, unknown>>> = {};
    for (const n of numbers) {
      commentsByIssue[n] = [
        commentRecord(n * 10, REVIEWED_COMMENT, "2026-12-01T00:00:00Z"),
      ];
      if (n !== 36) {
        commentsByIssue[n]!.push(
          commentRecord(n * 10 + 1, `${RETRIGGER_MARKER}请再复核`, "2026-12-02T00:00:00Z"),
        );
      }
    }
    const harness = createTriageTestHarness({ issues, commentsByIssue });
    await harness.kernel.reconcile();

    await harness.getCmd("github.sync").handler({ cwd: harness.defaultCwd });
    const stored = harness.kv.get("issues:acme/demo") as Array<Record<string, unknown>>;
    const bindings: Record<number, { sessionId: string; sessionMode: "triage" | "work" }> = {
      31: { sessionId: "s-idle", sessionMode: "triage" },
      32: { sessionId: "s-running", sessionMode: "triage" },
      33: { sessionId: "s-waiting-input", sessionMode: "triage" },
      34: { sessionId: "s-waiting-approval", sessionMode: "triage" },
      35: { sessionId: "s-work", sessionMode: "work" },
      36: { sessionId: "s-idle-no-reply", sessionMode: "triage" },
      37: { sessionId: "s-idle-background", sessionMode: "triage" },
      38: { sessionId: "s-idle-needs-user", sessionMode: "triage" },
    };
    harness.kv.set(
      "issues:acme/demo",
      stored.map((issue) =>
        bindings[issue.number as number]
          ? { ...issue, ...bindings[issue.number as number] }
          : issue,
      ),
    );
    const sessions: Record<string, MockSessionRecord> = {
      "s-idle": { id: "s-idle", cwd: harness.defaultCwd, status: "idle", activity: { state: "idle" }, outcome: { state: "done" } },
      "s-running": { id: "s-running", cwd: harness.defaultCwd, status: "running", activity: { state: "thinking" } },
      "s-waiting-input": { id: "s-waiting-input", cwd: harness.defaultCwd, status: "idle", activity: { state: "waiting_input" }, outcome: { state: "needs_user" } },
      "s-waiting-approval": { id: "s-waiting-approval", cwd: harness.defaultCwd, status: "idle", activity: { state: "waiting_approval" } },
      "s-work": { id: "s-work", cwd: harness.defaultCwd, status: "idle", activity: { state: "idle" }, outcome: { state: "done" } },
      "s-idle-no-reply": { id: "s-idle-no-reply", cwd: harness.defaultCwd, status: "idle", activity: { state: "idle" }, outcome: { state: "done" } },
      "s-idle-background": { id: "s-idle-background", cwd: harness.defaultCwd, status: "idle", activity: { state: "idle" }, outcome: { state: "background" } },
      "s-idle-needs-user": { id: "s-idle-needs-user", cwd: harness.defaultCwd, status: "idle", activity: { state: "idle" }, outcome: { state: "needs_user" } },
    };
    for (const [id, snap] of Object.entries(sessions)) {
      harness.liveSessions.set(id, snap);
    }

    const source = harness.getSource("github.issues.triage");
    const res = await source.poll({
      config: { retriggerMarker: RETRIGGER_MARKER },
      cwd: harness.defaultCwd,
      signal: new AbortController().signal,
    });
    expect(res.items.map((it) => it.key)).toEqual(["acme/demo#31@311"]);

    // Without retriggerMarker configured, bound sessions still block as before, and candidates without a marker trigger as usual
    const unconfigured = await source.poll({
      config: {},
      cwd: harness.defaultCwd,
      signal: new AbortController().signal,
    });
    expect(unconfigured.items).toEqual([]);

    await harness.kernel.dispose();
  });

  it("评论超过一页时取全评论判断复核标记与再次触发", async () => {
    const comments41 = orderedComments([
      ...fillerComments(4100, 100),
      { id: 4201, body: REVIEWED_COMMENT },
      { id: 4202, body: `${RETRIGGER_MARKER}第 101 条之后的回复` },
    ]);
    const comments42 = orderedComments([
      ...fillerComments(4300, 100),
      { id: 4401, body: REVIEWED_COMMENT },
    ]);
    // Triage marker lands at the end of page 1; reply lands at the start of page 2
    const comments43 = orderedComments([
      ...fillerComments(4500, 99),
      { id: 4601, body: REVIEWED_COMMENT },
      { id: 4602, body: `${RETRIGGER_MARKER}跨页后的回复` },
    ]);
    // Exactly two pages (200 comments), followed by an empty-page probe
    const comments44 = orderedComments([
      ...fillerComments(4700, 150),
      { id: 4801, body: REVIEWED_COMMENT },
      { id: 4802, body: `${RETRIGGER_MARKER}两页中的回复` },
      ...fillerComments(4900, 48),
    ]);

    const harness = createTriageTestHarness({
      issues: [
        feedbackIssue(41, comments41.length),
        feedbackIssue(42, comments42.length),
        feedbackIssue(43, comments43.length),
        feedbackIssue(44, comments44.length),
      ],
      commentsByIssue: {
        41: comments41,
        42: comments42,
        43: comments43,
        44: comments44,
      },
    });
    await harness.kernel.reconcile();

    const source = harness.getSource("github.issues.triage");
    const res = await source.poll({
      config: { retriggerMarker: RETRIGGER_MARKER },
      cwd: harness.defaultCwd,
      signal: new AbortController().signal,
    });
    expect(res.items.map((it) => it.key)).toEqual([
      "acme/demo#41@4202",
      "acme/demo#43@4602",
      "acme/demo#44@4802",
    ]);

    // #41's reply is on page 2, so page=2 must be requested to see it
    expect(
      harness.fetchedUrls.some((u) => u.includes("/issues/41/comments") && u.includes("page=2")),
    ).toBe(true);

    await harness.kernel.dispose();
  });
});

describe("github.triage continuing the original session", () => {
  async function setup() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mira-triage-continue-"));
    tempDirs.push(cwd);
    const harness = createTriageTestHarness({
      cwd,
      issues: [feedbackIssue(61, 2)],
      commentsByIssue: {
        61: [
          commentRecord(610, REVIEWED_COMMENT, "2026-12-01T00:00:00Z"),
          commentRecord(611, `${RETRIGGER_MARKER}more details`, "2026-12-02T00:00:00Z"),
        ],
      },
    });
    await harness.kernel.reconcile();
    await harness.getCmd("github.sync").handler({ cwd });
    const stored = harness.kv.get("issues:acme/demo") as Array<Record<string, unknown>>;
    stored[0]!.sessionIds = ["original"];
    const original: MockSessionRecord = {
      id: "original",
      cwd,
      status: "idle",
      activity: { state: "idle" },
      outcome: { state: "needs_user" },
      metadata: { mode: "triage" },
    };
    harness.liveSessions.set("original", original);
    return {
      harness,
      original,
      triage: async (replyCommentId = "611") =>
        (await harness.getCmd("github.triage").handler({ number: 61, cwd, replyCommentId })) as {
          ok: boolean;
          sessionId?: string;
          skipReason?: string;
          message: string;
        },
      claim: async () =>
        (
          (await harness.getCmd("github.claim.status").handler({ number: 61, cwd })) as {
            claim?: { sessionId?: string; kind?: string } | null;
          }
        ).claim,
      // The claim cleanup is fire-and-forget; proving that it does NOT run has no signal to await.
      settle: () => new Promise((resolve) => setTimeout(resolve, 30)),
    };
  }

  it("passes the reply ID from the source, empty for a first triage", async () => {
    const { harness } = await setup();
    const poll = async () =>
      (
        await harness.getSource("github.issues.triage").poll({
          config: { retriggerMarker: RETRIGGER_MARKER },
          cwd: harness.defaultCwd,
          signal: new AbortController().signal,
        })
      ).items[0]?.data;
    expect(await poll()).toMatchObject({ replyCommentId: "611" });
    await harness.kernel.dispose();
  });

  it("continues in the same session, holds the claim while it works and delivers a reply once", async () => {
    const { harness, original, triage, claim, settle } = await setup();
    expect(await triage()).toMatchObject({ ok: true, sessionId: "original" });
    expect(harness.delivered).toHaveLength(1);
    expect(harness.delivered[0]!.text).toContain("/issues/61#issuecomment-611");
    await settle();
    expect(await claim()).toMatchObject({ sessionId: "original", kind: "triage" });

    original.status = "idle";
    original.outcome = { state: "done" };
    harness.emitEvent("session.updated", { ...original });
    await vi.waitFor(async () => expect(await claim()).toBeNull());

    expect(await triage()).toMatchObject({ ok: true, sessionId: "original" });
    expect(harness.delivered).toHaveLength(1);
    expect(await triage("612")).toMatchObject({ ok: true, sessionId: "original" });
    expect(harness.delivered).toHaveLength(2);
    expect(harness.startedSessions).toHaveLength(0);
    await harness.kernel.dispose();
  });

  it.each([
    { status: "running" as const },
    { activity: { state: "waiting_input" } },
    { activity: { state: "waiting_approval" } },
    { waitingAgentNames: ["qa"] },
  ])("does not interrupt a busy session: %o", async (busy) => {
    const { harness, original, triage, claim } = await setup();
    Object.assign(original, busy);
    expect(await triage()).toMatchObject({ ok: false, skipReason: "overlap" });
    expect(harness.delivered).toHaveLength(0);
    expect(harness.startedSessions).toHaveLength(0);
    expect(await claim()).toBeNull();
    await harness.kernel.dispose();
  });

  it("restores an archived session before continuing", async () => {
    const { harness, original, triage, claim, settle } = await setup();
    original.archived = true;
    expect(await triage()).toMatchObject({ ok: true, sessionId: "original" });
    expect(original.archived).toBe(false);
    await settle();
    expect(await claim()).toMatchObject({ sessionId: "original" });
    await harness.kernel.dispose();
  });

  it.each(["missing", "unrestorable", "context"])(
    "starts a new session and records why: %s",
    async (kind) => {
      const { harness, original, triage, claim } = await setup();
      if (kind === "missing") harness.liveSessions.delete("original");
      if (kind === "unrestorable") {
        original.archived = true;
        harness.control.unarchiveError = new Error("gone");
      }
      if (kind === "context") {
        harness.control.contextUsage = { usedTokens: 80, windowTokens: 100 };
      }
      expect(await triage()).toMatchObject({ ok: true, sessionId: "sess-triage-1" });
      expect(harness.delivered).toHaveLength(0);
      expect(harness.liveSessions.get("sess-triage-1")?.metadata).toMatchObject({
        triageReplyId: "611",
        triageFallback: { reason: expect.any(String), previousSessionId: "original" },
      });
      expect(await claim()).toMatchObject({ sessionId: "sess-triage-1" });
      await harness.kernel.dispose();
    },
  );

  it("delivers nothing while another session holds the claim", async () => {
    const { harness, triage, claim } = await setup();
    // `force` passes the hold label that the feedback issue carries.
    await harness.getCmd("github.claim.acquire").handler({
      number: 61,
      cwd: harness.defaultCwd,
      session: "other",
      force: true,
    });
    expect(await claim()).toMatchObject({ sessionId: "other" });
    expect(await triage()).toMatchObject({ ok: false, skipReason: "already_claimed" });
    expect(harness.delivered).toHaveLength(0);
    expect(harness.startedSessions).toHaveLength(0);
    await harness.kernel.dispose();
  });

  it("releases the claim and allows a retry when delivery fails", async () => {
    const { harness, original, triage, claim } = await setup();
    original.archived = true;
    harness.control.deliverError = new Error("runtime unavailable");
    await expect(triage()).rejects.toThrow("runtime unavailable");
    expect(await claim()).toBeNull();
    expect(original.archived).toBe(true);
    expect(original.metadata?.triageReplyId).toBeUndefined();

    harness.control.deliverError = undefined;
    expect(await triage()).toMatchObject({ ok: true, sessionId: "original" });
    expect(harness.delivered).toHaveLength(1);
    await harness.kernel.dispose();
  });
});

describe("github.triage with bound idle triage session", () => {
  it("绑定空闲旧复核会话的 Issue 仍能正常开新复核会话", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-triage-idle-"));
    tempDirs.push(tmpRepo);
    const harness = createTriageTestHarness({
      cwd: tmpRepo,
      issues: [feedbackIssue(51, 0)],
    });
    await harness.kernel.reconcile();
    await harness.getCmd("github.sync").handler({ cwd: tmpRepo });

    const stored = harness.kv.get("issues:acme/demo") as Array<Record<string, unknown>>;
    harness.kv.set(
      "issues:acme/demo",
      stored.map((issue) =>
        issue.number === 51
          ? {
              ...issue,
              sessionId: "old-triage",
              sessionMode: "triage",
              sessionIds: ["old-triage"],
            }
          : issue,
      ),
    );
    harness.liveSessions.set("old-triage", {
      id: "old-triage",
      cwd: tmpRepo,
      status: "idle",
      activity: { state: "idle" },
      outcome: { state: "done" },
    });

    const res = (await harness.getCmd("github.triage").handler({
      number: 51,
      cwd: tmpRepo,
    })) as { ok: boolean; sessionId?: string };
    expect(res.ok).toBe(true);
    expect(res.sessionId).toBe("sess-triage-1");
    expect(harness.startedSessions).toHaveLength(1);

    await harness.kernel.dispose();
  });
});
