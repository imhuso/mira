import { describe, expect, it } from "vitest";
import { FLOW_SERVICE, type FlowRuleInput, type FlowRuleView, type FlowService } from "@mira/flow-api";
import {
  ISSUE_PROVIDER_POINT,
  type IssueDependenciesResult,
  type IssueDetail,
  type IssueProvider,
} from "@mira/issue-api";
import { createKernel, definePlugin } from "@mira/kernel";
import { COMMAND_CONTRIBUTION_POINT, type CommandDefinition } from "@mira/ui-api";
import { createIssueBoardPlugin } from "../src/index.ts";
import { findUnfinishedBlockers } from "../src/dependencies.ts";
import {
  createIssueCompletedHub,
  createIssueDependenciesDoneCondition,
  createIssueFlowCommands,
  issueCompletionOccurrenceKey,
} from "../src/flow.ts";
import { IssueProviderSource } from "../src/registry.ts";

function makeDetail(overrides: Partial<IssueDetail> & { id: string; key: string }): IssueDetail {
  const providerId = overrides.ref?.providerId ?? overrides.id.split(":")[0] ?? "local";
  return {
    title: `Issue ${overrides.key}`,
    status: "ready",
    labels: [],
    blockedBy: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
    body: "",
    comments: [],
    ref: { providerId, key: overrides.key },
    providerId,
    ...overrides,
  };
}

function makeFakeProvider(
  issues: Map<string, IssueDetail>,
  opts?: {
    sync?: (key?: string) => Promise<void>;
    dependencies?: (key: string, fresh?: boolean) => Promise<IssueDependenciesResult>;
    watch?: (onChange: () => void) => () => void;
  },
): IssueProvider {
  return {
    id: "fake",
    label: "Fake",
    capabilities: {
      create: false,
      edit: true,
      comment: false,
      dependencies: true,
      sync: true,
      claim: "none",
      delivery: "git",
    },
    async detect() {
      return true;
    },
    async sync(_scope, key) {
      await opts?.sync?.(key);
      return { ok: true };
    },
    async list(_scope, filter) {
      const items = [...issues.values()];
      return filter?.status ? items.filter((i) => i.status === filter.status) : items;
    },
    async get(_scope, key) {
      const found = issues.get(`fake:${key}`) ?? issues.get(key);
      if (!found) throw new Error(`missing ${key}`);
      return found;
    },
    ...(opts?.dependencies
      ? {
          async dependencies(_scope, key, options) {
            return opts.dependencies!(key, options?.fresh);
          },
        }
      : {}),
    ...(opts?.watch ? { watch: (_scope, cb) => opts.watch!(cb) } : {}),
  };
}

function createFakeApp() {
  const store = new Map<string, unknown>();
  const startCalls: unknown[] = [];
  const host = {
    forPlugin() {
      return {
        storage: {
          async get<T>(key: string) {
            return store.get(key) as T | undefined;
          },
          async set<T>(key: string, value: T) {
            store.set(key, value);
          },
          async delete(key: string) {
            store.delete(key);
          },
        },
        sessions: {
          list: () => [],
          get: () => undefined,
          async start(input: unknown) {
            startCalls.push(input);
            return { id: `sess-${startCalls.length}` };
          },
        },
        views: { invalidate: () => {} },
        notify: () => {},
      };
    },
  };
  return { host, startCalls };
}

function createMockFlowService(): FlowService & { created: FlowRuleInput[] } {
  const rules: FlowRuleView[] = [];
  const created: FlowRuleInput[] = [];
  return {
    created,
    async create(input) {
      created.push(input);
      const view: FlowRuleView = {
        ...input,
        id: `rule-${rules.length + 1}`,
        status: "waiting",
        createdAt: 1000,
        updatedAt: 1000,
      };
      rules.push(view);
      return view;
    },
    async list(filter) {
      return rules.filter((r) => {
        if (!filter?.includeFinished && (r.status === "done" || r.status === "cancelled" || r.status === "failed")) {
          return false;
        }
        if (filter?.tag && !(r.tags ?? []).includes(filter.tag)) return false;
        if (filter?.cwd && r.scope?.cwd !== filter.cwd) return false;
        return true;
      });
    },
    async get(id) {
      const rule = rules.find((r) => r.id === id);
      return rule ? { rule, log: [] } : undefined;
    },
    async cancel(id) {
      const idx = rules.findIndex((r) => r.id === id);
      if (idx < 0) throw new Error("missing rule");
      const next: FlowRuleView = { ...rules[idx]!, status: "cancelled", updatedAt: 2000 };
      rules[idx] = next;
      return next;
    },
    async run(id) {
      const rule = rules.find((r) => r.id === id);
      if (!rule) throw new Error("missing rule");
      return rule;
    },
    async check() {},
  };
}

describe("issue.completed trigger", () => {
  it("shares identical keys between live and scan, excludes not_planned, includes refs, and changes after reopen", async () => {
    const issues = new Map<string, IssueDetail>();
    let watchCb: (() => void) | undefined;
    let watchAttached = 0;
    let watchDetached = 0;

    const provider = makeFakeProvider(issues, {
      watch: (cb) => {
        watchAttached += 1;
        watchCb = cb;
        return () => {
          watchDetached += 1;
          watchCb = undefined;
        };
      },
    });
    const source = new IssueProviderSource(() => [provider]);
    const hub = createIssueCompletedHub(source);

    expect(watchAttached).toBe(0);
    const live: { key: string; refs?: readonly string[] }[] = [];
    const unsub = hub.trigger.subscribe!({
      scope: { cwd: "/repo" },
      params: {},
      emit: (occ) => live.push({ key: occ.key, refs: occ.refs }),
    });
    expect(watchAttached).toBe(1);

    // not_planned must never emit
    const dropped = makeDetail({
      id: "fake:9",
      key: "9",
      status: "done",
      closeReason: "not_planned",
      updatedAt: "2026-01-01T01:00:00.000Z",
    });
    issues.set(dropped.id, dropped);
    hub.notifyIssueCompleted(dropped, "/repo");
    expect(live).toEqual([]);

    // Completed issue emits with sessionId in refs
    const firstDone = makeDetail({
      id: "fake:1",
      key: "1",
      status: "done",
      closeReason: "completed",
      completedAt: "2026-01-01T02:00:00.000Z",
      completionKey: "seq:1",
      sessionId: "sess-123",
    });
    issues.set(firstDone.id, firstDone);
    hub.notifyIssueCompleted(firstDone, "/repo");
    const scanned1 = await hub.trigger.scan!({
      scope: { cwd: "/repo" },
      params: {},
      since: 0,
      signal: new AbortController().signal,
    });
    expect(live).toHaveLength(1);
    expect(scanned1).toHaveLength(1);
    expect(live[0]?.key).toBe(scanned1[0]?.key);
    expect(live[0]?.refs).toEqual(["fake:1", "sess-123"]);

    // Triggering watch callback does not duplicate the same key
    watchCb?.();
    await Promise.resolve();
    expect(live).toHaveLength(1);

    // Reopen + complete again yields a new key
    const secondDone = makeDetail({
      id: "fake:1",
      key: "1",
      status: "done",
      closeReason: "completed",
      completedAt: "2026-01-01T03:00:00.000Z",
      completionKey: "seq:2",
      sessionId: "sess-123",
    });
    expect(issueCompletionOccurrenceKey(secondDone)).not.toBe(
      issueCompletionOccurrenceKey(firstDone),
    );
    issues.set(secondDone.id, secondDone);
    hub.notifyIssueCompleted(secondDone, "/repo");
    expect(live).toHaveLength(2);
    expect(live[1]?.key).not.toBe(live[0]?.key);

    unsub();
    expect(watchDetached).toBe(1);
  });
});

describe("issue.dependenciesDone condition", () => {
  const signal = new AbortController().signal;
  const dummyOcc = { key: "k", at: 1, data: {} };

  it("evaluates met, waiting, unknown, not_planned, unmerged PR, reopen, already done, and refreshes cache", async () => {
    const syncCalls: string[] = [];
    const freshFlags: (boolean | undefined)[] = [];
    let depState: "open" | "completed" | "not_planned" | "unknown" = "open";
    let depLinkedPr: "open" | "merged" | "closed" | undefined;
    let targetStatus: IssueDetail["status"] = "ready";
    let depUnknown = false;

    const issues = new Map<string, IssueDetail>();
    issues.set("fake:2", makeDetail({ id: "fake:2", key: "2", blockedBy: ["fake:1"] }));
    issues.set("fake:1", makeDetail({ id: "fake:1", key: "1" }));

    const provider = makeFakeProvider(issues, {
      sync: async (key) => {
        syncCalls.push(key ?? "*");
      },
      dependencies: async (key, fresh) => {
        freshFlags.push(fresh);
        if (key !== "2") return { ok: true, dependencies: [] };
        if (depUnknown) {
          return { ok: false, unknown: true, dependencies: [], message: "offline" };
        }
        return {
          ok: depState !== "unknown",
          ...(depState === "unknown" ? { unknown: true } : {}),
          dependencies: [
            {
              id: "fake:1",
              key: "1",
              title: "Dep 1",
              state: depState,
              ...(depLinkedPr ? { linkedPrState: depLinkedPr } : {}),
            },
          ],
        };
      },
    });
    const source = new IssueProviderSource(() => [provider]);
    const condition = createIssueDependenciesDoneCondition(source);
    const evaluate = () =>
      condition.evaluate({
        scope: { cwd: "/repo" },
        params: { issue: "fake:2" },
        occurrence: dummyOcc,
        signal,
      });

    // open -> waiting
    expect((await evaluate()).status).toBe("waiting");
    expect(syncCalls).toContain("2");
    expect(freshFlags).toContain(true);

    // unknown empty -> waiting
    depUnknown = true;
    const unknownRes = await evaluate();
    expect(unknownRes.status).toBe("waiting");
    expect(unknownRes.waitingFor?.length).toBeGreaterThan(0);
    depUnknown = false;

    // unknown dep -> waiting
    depState = "unknown";
    expect((await evaluate()).status).toBe("waiting");

    // not_planned -> blocked
    depState = "not_planned";
    const npRes = await evaluate();
    expect(npRes.status).toBe("blocked");
    expect(npRes.reason).toContain("not planned");

    // open with closed unmerged PR -> blocked
    depState = "open";
    depLinkedPr = "closed";
    const prClosedRes = await evaluate();
    expect(prClosedRes.status).toBe("blocked");
    expect(prClosedRes.reason).toContain("without merging");
    depLinkedPr = undefined;

    // completed -> met
    depState = "completed";
    expect((await evaluate()).status).toBe("met");

    // reopened -> waiting again
    depState = "open";
    expect((await evaluate()).status).toBe("waiting");

    // target already done -> unmet
    targetStatus = "done";
    issues.set("fake:2", makeDetail({ id: "fake:2", key: "2", status: targetStatus, blockedBy: ["fake:1"] }));
    expect((await evaluate()).status).toBe("unmet");
  });

  it("detects dependency cycles of length 1, 2, and 3", async () => {
    const checkCycle = async (edges: Record<string, string[]>, start: string) => {
      const issues = new Map<string, IssueDetail>();
      for (const [id, deps] of Object.entries(edges)) {
        const key = id.split(":")[1]!;
        issues.set(id, makeDetail({ id, key, blockedBy: deps }));
      }
      const provider = makeFakeProvider(issues);
      const source = new IssueProviderSource(() => [provider]);
      const condition = createIssueDependenciesDoneCondition(source);
      return condition.evaluate({
        scope: { cwd: "/repo" },
        params: { issue: start },
        occurrence: dummyOcc,
        signal,
      });
    };

    const selfCycle = await checkCycle({ "fake:1": ["fake:1"] }, "fake:1");
    expect(selfCycle.status).toBe("blocked");
    expect(selfCycle.reason).toContain("Circular dependency");

    const twoCycle = await checkCycle(
      { "fake:1": ["fake:2"], "fake:2": ["fake:1"] },
      "fake:1",
    );
    expect(twoCycle.status).toBe("blocked");
    expect(twoCycle.reason).toContain("Circular dependency");

    const threeCycle = await checkCycle(
      { "fake:1": ["fake:2"], "fake:2": ["fake:3"], "fake:3": ["fake:1"] },
      "fake:1",
    );
    expect(threeCycle.status).toBe("blocked");
    expect(threeCycle.reason).toContain("Circular dependency");
  });
});

describe("issue.startWhenReady, issue.waiting, and dynamic flow service availability", () => {
  it("preserves all options, does not start/claim while waiting, and deduplicates active rules", async () => {
    const issues = new Map<string, IssueDetail>([
      ["fake:1", makeDetail({ id: "fake:1", key: "1", status: "ready" })],
      ["fake:2", makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:1"] })],
    ]);
    const provider = makeFakeProvider(issues);
    const source = new IssueProviderSource(() => [provider]);
    const flow = createMockFlowService();
    const [startWhenReady, waiting] = createIssueFlowCommands({
      source,
      getFlow: () => flow,
    });

    const first = (await startWhenReady!.handler({
      cwd: "/repo",
      id: "fake:2",
      model: "openai/gpt-5:high",
      thinkingLevel: "high",
      deliveryTarget: "pr",
      prompt: "Keep this instruction",
      teamMode: true,
      worktree: true,
      permissionMode: "auto",
      promptMode: "full",
      paths: ["plugins/issue-board"],
      branch: "issue-2",
    })) as { ok: boolean; existing: boolean; rule: FlowRuleView };

    expect(first.ok).toBe(true);
    expect(first.existing).toBe(false);
    expect(flow.created).toHaveLength(1);
    expect(flow.created[0]?.do[0]).toEqual({
      command: "issue.start",
      args: {
        cwd: "/repo",
        ids: ["fake:2"],
        mode: "single",
        provider: "fake",
        model: "openai/gpt-5:high",
        thinkingLevel: "high",
        deliveryTarget: "pr",
        prompt: "Keep this instruction",
        teamMode: true,
        worktree: true,
        permissionMode: "auto",
        promptMode: "full",
        paths: ["plugins/issue-board"],
        branch: "issue-2",
      },
    });
    expect(flow.created[0]?.tags).toEqual(["issue:fake:2"]);
    expect(flow.created[0]?.checkNow).toBe(true);

    // Repeated call returns existing active rule
    const second = (await startWhenReady!.handler({
      cwd: "/repo",
      id: "fake:2",
    })) as { ok: boolean; existing: boolean; rule: FlowRuleView };
    expect(second.existing).toBe(true);
    expect(second.rule.id).toBe(first.rule.id);
    expect(flow.created).toHaveLength(1);

    const waitingRes = (await waiting!.handler({
      cwd: "/repo",
      id: "fake:2",
    })) as { enabled: boolean; rules: readonly FlowRuleView[] };
    expect(waitingRes.enabled).toBe(true);
    expect(waitingRes.rules).toHaveLength(1);
  });

  it("registers commands only while the flow service is active (both orders + runtime disable)", async () => {
    const commandIds = (kernel: ReturnType<typeof createKernel>) =>
      kernel.contributions.getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT).map((c) => c.id);

    // Order 1: issue-board before flow plugin
    const { host, startCalls } = createFakeApp();
    const kernel = createKernel();
    kernel.services.register("app", host);
    const fakeFlowPlugin = definePlugin({
      id: "fake-flow",
      api: "^1",
      builtin: true,
      provides: [FLOW_SERVICE],
      apply(ctx) {
        ctx.provide(FLOW_SERVICE, createMockFlowService());
      },
    });
    const fakeProviderPlugin = definePlugin({
      id: "fake-provider",
      api: "^1",
      builtin: true,
      apply(ctx) {
        ctx.contribute(
          ISSUE_PROVIDER_POINT,
          makeFakeProvider(
            new Map([["fake:2", makeDetail({ id: "fake:2", key: "2", blockedBy: ["fake:1"] })]]),
          ),
        );
      },
    });

    kernel.register(createIssueBoardPlugin());
    kernel.register(fakeProviderPlugin);
    kernel.register(fakeFlowPlugin);
    kernel.setPluginEnabled("fake-flow", false);
    await kernel.reconcile();

    // Absent without flow service
    expect(commandIds(kernel)).not.toContain("issue.startWhenReady");
    expect(commandIds(kernel)).not.toContain("issue.waiting");

    // issue.start declares safeguardOverrides
    const startCmd = kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === "issue.start");
    expect(startCmd?.safeguardOverrides).toEqual([
      "ignoreBlocked",
      "ignoreParent",
      "takeover",
      "forceClaim",
      "allowOverlap",
      "fromTriage",
    ]);

    // Enable flow after issue-board -> commands appear
    kernel.setPluginEnabled("fake-flow", true);
    await kernel.reconcile();
    expect(commandIds(kernel)).toContain("issue.startWhenReady");
    expect(commandIds(kernel)).toContain("issue.waiting");
    expect(startCalls).toHaveLength(0);

    // Disable flow at runtime -> commands disappear
    kernel.setPluginEnabled("fake-flow", false);
    await kernel.reconcile();
    expect(commandIds(kernel)).not.toContain("issue.startWhenReady");
    expect(commandIds(kernel)).not.toContain("issue.waiting");
  });

  it("handles flow plugin activating before issue-board", async () => {
    const { host } = createFakeApp();
    const kernel = createKernel();
    kernel.services.register("app", host);
    kernel.register(
      definePlugin({
        id: "fake-flow",
        api: "^1",
        builtin: true,
        provides: [FLOW_SERVICE],
        apply(ctx) {
          ctx.provide(FLOW_SERVICE, createMockFlowService());
        },
      }),
    );
    kernel.register(createIssueBoardPlugin());
    await kernel.reconcile();

    const ids = kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .map((c) => c.id);
    expect(ids).toContain("issue.startWhenReady");
    expect(ids).toContain("issue.waiting");
  });

  it("returns ok:false, skipped:true, skipReason when issue.start skips a single blocked issue", async () => {
    const { host, startCalls } = createFakeApp();
    const kernel = createKernel();
    kernel.services.register("app", host);
    const issues = new Map<string, IssueDetail>([
      ["fake:1", makeDetail({ id: "fake:1", key: "1", status: "ready" })],
      ["fake:2", makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:1"] })],
    ]);
    kernel.register(
      definePlugin({
        id: "fake-provider",
        api: "^1",
        builtin: true,
        apply(ctx) {
          ctx.contribute(ISSUE_PROVIDER_POINT, makeFakeProvider(issues));
        },
      }),
    );
    kernel.register(createIssueBoardPlugin());
    await kernel.reconcile();

    const startCmd = kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === "issue.start");
    const res = (await startCmd!.handler({
      cwd: "/repo",
      ids: ["fake:2"],
      mode: "single",
    })) as { ok: boolean; skipped?: boolean; skipReason?: string };

    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe("blocked_by_dependencies");
    expect(startCalls).toHaveLength(0);
  });

  it("throws from issue.completed scan when provider sync fails instead of returning cached results", async () => {
    const issues = new Map<string, IssueDetail>([
      [
        "fake:1",
        makeDetail({
          id: "fake:1",
          key: "1",
          status: "done",
          closeReason: "completed",
          completedAt: "2026-01-01T02:00:00.000Z",
          completionKey: "seq:1",
        }),
      ],
    ]);
    const failingProvider: IssueProvider = {
      ...makeFakeProvider(issues),
      async sync() {
        return { ok: false, message: "rate limited" };
      },
    };
    const source = new IssueProviderSource(() => [failingProvider]);
    const hub = createIssueCompletedHub(source);

    await expect(
      hub.trigger.scan!({
        scope: { cwd: "/repo" },
        params: {},
        since: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("rate limited");

    await expect(
      hub.trigger.scan!({
        scope: { cwd: "/repo" },
        params: { issue: "fake:1" },
        since: 0,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("rate limited");
  });

  it("returns localized zh/en user-facing sentences without raw errors", async () => {
    const issues = new Map<string, IssueDetail>([
      ["fake:2", makeDetail({ id: "fake:2", key: "2", blockedBy: ["fake:1"] })],
    ]);
    const provider = makeFakeProvider(issues, {
      dependencies: async () => ({
        ok: false,
        unknown: true,
        dependencies: [],
        message: "HTTP 502 raw gateway error",
      }),
    });
    const source = new IssueProviderSource(() => [provider]);
    const zhCond = createIssueDependenciesDoneCondition(source, () => "zh");
    const enCond = createIssueDependenciesDoneCondition(source, () => "en");

    const zhRes = await zhCond.evaluate({
      scope: { cwd: "/repo" },
      params: { issue: "fake:2" },
      occurrence: { key: "k", at: 1, data: {} },
      signal: new AbortController().signal,
    });
    expect(zhRes.status).toBe("waiting");
    expect(zhRes.reason).toBe("暂时无法核实依赖状态。");
    expect(zhRes.reason).not.toContain("502");

    const enRes = await enCond.evaluate({
      scope: { cwd: "/repo" },
      params: { issue: "fake:2" },
      occurrence: { key: "k", at: 1, data: {} },
      signal: new AbortController().signal,
    });
    expect(enRes.status).toBe("waiting");
    expect(enRes.reason).toBe("Could not verify dependencies right now.");
    expect(enRes.reason).not.toContain("502");
  });

  it("returns failed rules in issue.waiting, hides stale failed rules behind newer rules, and cancels failed rules on retry", async () => {
    const issues = new Map<string, IssueDetail>([
      ["fake:2", makeDetail({ id: "fake:2", key: "2", blockedBy: ["fake:1"] })],
      ["fake:3", makeDetail({ id: "fake:3", key: "3", blockedBy: ["fake:1"] })],
    ]);
    const provider = makeFakeProvider(issues);
    const source = new IssueProviderSource(() => [provider]);

    const rules: FlowRuleView[] = [
      {
        id: "old-failed",
        on: "issue.completed",
        do: [{ command: "issue.start", args: { cwd: "/repo", ids: ["fake:2"] } }],
        tags: ["issue:fake:2"],
        scope: { cwd: "/repo" },
        status: "failed",
        reason: "Action failed",
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: "stale-failed",
        on: "issue.completed",
        do: [{ command: "issue.start", args: { cwd: "/repo", ids: ["fake:3"] } }],
        tags: ["issue:fake:3"],
        scope: { cwd: "/repo" },
        status: "failed",
        reason: "Earlier failure",
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: "newer-done",
        on: "issue.completed",
        do: [{ command: "issue.start", args: { cwd: "/repo", ids: ["fake:3"] } }],
        tags: ["issue:fake:3"],
        scope: { cwd: "/repo" },
        status: "done",
        createdAt: 2000,
        updatedAt: 2000,
      },
    ];
    const cancelled: string[] = [];
    const flow: FlowService = {
      async create(input) {
        const view: FlowRuleView = {
          ...input,
          id: `created-${rules.length + 1}`,
          status: "waiting",
          createdAt: 3000,
          updatedAt: 3000,
        };
        rules.push(view);
        return view;
      },
      async list(filter) {
        return rules.filter((r) => {
          if (
            !filter?.includeFinished &&
            (r.status === "done" || r.status === "cancelled" || r.status === "failed")
          ) {
            return false;
          }
          if (filter?.tag && !(r.tags ?? []).includes(filter.tag)) return false;
          if (filter?.cwd && r.scope?.cwd !== filter.cwd) return false;
          return true;
        });
      },
      async get(id) {
        const rule = rules.find((r) => r.id === id);
        return rule ? { rule, log: [] } : undefined;
      },
      async cancel(id) {
        cancelled.push(id);
        const idx = rules.findIndex((r) => r.id === id);
        if (idx < 0) throw new Error("missing rule");
        const next: FlowRuleView = { ...rules[idx]!, status: "cancelled", updatedAt: 4000 };
        rules[idx] = next;
        return next;
      },
      async run(id) {
        const rule = rules.find((r) => r.id === id);
        if (!rule) throw new Error("missing rule");
        return rule;
      },
      async check() {},
    };

    const [startWhenReady, waiting] = createIssueFlowCommands({
      source,
      getFlow: () => flow,
    });

    // fake:2 surfaces its failed rule; fake:3 hides its older failed rule because a newer done rule exists.
    const singleFailed = (await waiting!.handler({ cwd: "/repo", id: "fake:2" })) as {
      enabled: boolean;
      rules: readonly FlowRuleView[];
    };
    expect(singleFailed.rules.map((r) => r.id)).toEqual(["old-failed"]);

    const superseded = (await waiting!.handler({ cwd: "/repo", id: "fake:3" })) as {
      enabled: boolean;
      rules: readonly FlowRuleView[];
    };
    expect(superseded.rules).toEqual([]);

    const allVisible = (await waiting!.handler({ cwd: "/repo" })) as {
      enabled: boolean;
      rules: readonly FlowRuleView[];
    };
    expect(allVisible.rules.map((r) => r.id)).toEqual(["old-failed"]);

    // Retrying startWhenReady creates a new rule and cancels the failed one.
    const retried = (await startWhenReady!.handler({ cwd: "/repo", id: "fake:2" })) as {
      ok: boolean;
      existing: boolean;
      rule: FlowRuleView;
    };
    expect(retried.ok).toBe(true);
    expect(retried.existing).toBe(false);
    expect(cancelled).toEqual(["old-failed"]);

    const afterRetry = (await waiting!.handler({ cwd: "/repo", id: "fake:2" })) as {
      enabled: boolean;
      rules: readonly FlowRuleView[];
    };
    expect(afterRetry.rules.map((r) => r.id)).toEqual([retried.rule.id]);
    expect(afterRetry.rules[0]?.status).toBe("waiting");
  });

  it("does not block findUnfinishedBlockers on not_planned closed dependencies", async () => {
    const dep = makeDetail({
      id: "fake:1",
      key: "1",
      status: "done",
      closeReason: "not_planned",
    });
    const target = makeDetail({ id: "fake:2", key: "2", blockedBy: ["fake:1"] });
    const provider = makeFakeProvider(
      new Map([
        ["fake:1", dep],
        ["fake:2", target],
      ]),
    );
    const source = new IssueProviderSource(() => [provider]);
    const blockers = await findUnfinishedBlockers(source, { cwd: "/repo" }, provider, target);
    expect(blockers).toEqual([]);
  });

  it("skips cycle walk when met, avoids walking completed deps, and does not use fresh lookups during walk", async () => {
    const freshCalls: Array<{ key: string; fresh?: boolean }> = [];
    const issues = new Map<string, IssueDetail>([
      ["fake:1", makeDetail({ id: "fake:1", key: "1", status: "done", blockedBy: ["fake:2"] })],
      ["fake:2", makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:1"] })],
    ]);
    const provider = makeFakeProvider(issues, {
      dependencies: async (key, fresh) => {
        freshCalls.push({ key, fresh });
        if (key === "2") {
          return {
            ok: true,
            dependencies: [{ id: "fake:1", key: "1", state: "completed" }],
          };
        }
        return {
          ok: true,
          dependencies: [{ id: "fake:2", key: "2", state: "open" }],
        };
      },
    });
    const source = new IssueProviderSource(() => [provider]);
    const cond = createIssueDependenciesDoneCondition(source, () => "en");

    const res = await cond.evaluate({
      scope: { cwd: "/repo" },
      params: { issue: "fake:2" },
      occurrence: { key: "k", at: 1, data: {} },
      signal: new AbortController().signal,
    });
    expect(res.status).toBe("met");
    expect(freshCalls).toEqual([{ key: "2", fresh: true }]);
  });

  it("gives waiting when target sync fails and refreshes fallback dependencies", async () => {
    const depSynced: string[] = [];
    let failTarget = true;
    let failDep = false;
    const issues = new Map<string, IssueDetail>([
      ["fake:1", makeDetail({ id: "fake:1", key: "1", status: "done" })],
      ["fake:2", makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:1"] })],
    ]);
    const provider = makeFakeProvider(issues, {
      sync: async (key) => {
        if (key === "2" && failTarget) {
          throw new Error("network down");
        }
        if (key === "1") {
          depSynced.push(key);
          if (failDep) {
            throw new Error("dep sync failed");
          }
        }
      },
    });
    const source = new IssueProviderSource(() => [provider]);
    const cond = createIssueDependenciesDoneCondition(source, () => "en");

    const targetFailRes = await cond.evaluate({
      scope: { cwd: "/repo" },
      params: { issue: "fake:2" },
      occurrence: { key: "k", at: 1, data: {} },
      signal: new AbortController().signal,
    });
    expect(targetFailRes.status).toBe("waiting");

    failTarget = false;
    failDep = true;
    const depFailRes = await cond.evaluate({
      scope: { cwd: "/repo" },
      params: { issue: "fake:2" },
      occurrence: { key: "k", at: 1, data: {} },
      signal: new AbortController().signal,
    });
    expect(depSynced).toContain("1");
    expect(depFailRes.status).toBe("waiting");
  });

  it("refuses already-done issue in startWhenReady and serializes concurrent calls", async () => {
    const issues = new Map<string, IssueDetail>([
      ["fake:1", makeDetail({ id: "fake:1", key: "1", status: "done" })],
      ["fake:2", makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:3"] })],
      ["fake:3", makeDetail({ id: "fake:3", key: "3", status: "ready" })],
    ]);
    const provider = makeFakeProvider(issues);
    const source = new IssueProviderSource(() => [provider]);
    const flow = createMockFlowService();
    const origCreate = flow.create.bind(flow);
    flow.create = async (input) => {
      await new Promise((r) => setTimeout(r, 15));
      return origCreate(input);
    };
    const [startWhenReady] = createIssueFlowCommands({
      source,
      getFlow: () => flow,
      getLanguage: () => "en",
    });

    const doneRes = (await startWhenReady!.handler({ cwd: "/repo", id: "fake:1" })) as {
      ok: boolean;
      message: string;
    };
    expect(doneRes.ok).toBe(false);
    expect(doneRes.message).toBe("This issue is already completed.");
    expect(flow.created).toHaveLength(0);

    const [r1, r2] = (await Promise.all([
      startWhenReady!.handler({ cwd: "/repo", id: "fake:2" }),
      startWhenReady!.handler({ cwd: "/repo", id: "fake:2" }),
    ])) as Array<{ ok: boolean; existing: boolean; rule: FlowRuleView }>;
    expect(flow.created).toHaveLength(1);
    expect(r1!.rule.id).toBe(r2!.rule.id);
    expect([r1!.existing, r2!.existing].sort()).toEqual([false, true]);
  });

  it("returns unmet with final:true when target is done, in_progress, or review", async () => {
    for (const status of ["done", "in_progress", "review"] as const) {
      const issues = new Map<string, IssueDetail>([
        ["fake:2", makeDetail({ id: "fake:2", key: "2", status, blockedBy: ["fake:1"] })],
      ]);
      const provider = makeFakeProvider(issues);
      const source = new IssueProviderSource(() => [provider]);
      const zhCond = createIssueDependenciesDoneCondition(source, () => "zh");
      const enCond = createIssueDependenciesDoneCondition(source, () => "en");

      const zhRes = await zhCond.evaluate({
        scope: { cwd: "/repo" },
        params: { issue: "fake:2" },
        occurrence: { key: "k", at: 1, data: {} },
        signal: new AbortController().signal,
      });
      expect(zhRes.status).toBe("unmet");
      expect(zhRes.final).toBe(true);
      expect(zhRes.reason).toBe(
        status === "done" ? "该需求已完成。" : "该需求已开工。",
      );

      const enRes = await enCond.evaluate({
        scope: { cwd: "/repo" },
        params: { issue: "fake:2" },
        occurrence: { key: "k", at: 1, data: {} },
        signal: new AbortController().signal,
      });
      expect(enRes.status).toBe("unmet");
      expect(enRes.final).toBe(true);
      expect(enRes.reason).toBe(
        status === "done"
          ? "This issue is already completed."
          : "Work on this issue has already started.",
      );
    }
  });

  it("findUnfinishedBlockers always requests fresh:true from provider.dependencies", async () => {
    const seenFresh: Array<boolean | undefined> = [];
    const target = makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:1"] });
    const provider: IssueProvider = {
      ...makeFakeProvider(new Map([["fake:2", target]])),
      dependencies: async (_scope, _key, options) => {
        seenFresh.push(options?.fresh);
        return { ok: true, dependencies: [] };
      },
    };
    const source = new IssueProviderSource(() => [provider]);
    const blockers = await findUnfinishedBlockers(
      source,
      { cwd: "/repo" },
      provider,
      target,
    );
    expect(blockers).toEqual([]);
    expect(seenFresh).toEqual([true]);
  });

  it("findUnfinishedBlockers falls back to last known state when live returns unknown, while condition keeps waiting", async () => {
    for (const lastKnown of ["completed", "open"] as const) {
      const target = makeDetail({ id: "fake:2", key: "2", status: "ready", blockedBy: ["fake:1"] });
      const provider: IssueProvider = {
        ...makeFakeProvider(new Map([["fake:2", target]])),
        dependencies: async (_scope, _key, options) => {
          if (options?.fresh) {
            return {
              ok: false,
              unknown: true,
              dependencies: [{ id: "fake:1", key: "1", title: "Dep 1", state: "unknown" }],
              message: "GitHub unreachable",
            };
          }
          return {
            ok: true,
            dependencies: [{ id: "fake:1", key: "1", title: "Dep 1", state: lastKnown }],
          };
        },
      };
      const source = new IssueProviderSource(() => [provider]);

      const blockers = await findUnfinishedBlockers(source, { cwd: "/repo" }, provider, target);
      if (lastKnown === "completed") {
        expect(blockers).toEqual([]);
      } else {
        expect(blockers).toEqual([{ id: "1", title: "Dep 1" }]);
      }

      const condition = createIssueDependenciesDoneCondition(source, () => "en");
      const evalRes = await condition.evaluate({
        scope: { cwd: "/repo" },
        params: { issue: "fake:2" },
        occurrence: { key: "k", at: 1, data: {} },
        signal: new AbortController().signal,
      });
      expect(evalRes.status).toBe("waiting");
    }
  });

  it("bounds emittedKeys per subscriber by evicting the oldest entries", () => {
    const hub = createIssueCompletedHub(new IssueProviderSource(() => []));
    const emitted: string[] = [];
    const unsub = hub.trigger.subscribe!({
      scope: { cwd: "/repo" },
      params: {},
      emit: (occ) => emitted.push(occ.key),
    });

    for (let i = 1; i <= 505; i += 1) {
      hub.notifyIssueCompleted({
        id: `local:${i}`,
        ref: { providerId: "local", key: `${i}` },
        title: `Issue ${i}`,
        status: "done",
        labels: [],
        blockedBy: [],
        updatedAt: `2026-01-01T00:00:00.${String(i).padStart(3, "0")}Z`,
      }, "/repo");
    }

    expect(emitted).toHaveLength(505);
    // Re-emitting the first (evicted) issue emits it again because it was evicted from the 500-entry set.
    hub.notifyIssueCompleted({
      id: "local:1",
      ref: { providerId: "local", key: "1" },
      title: "Issue 1",
      status: "done",
      labels: [],
      blockedBy: [],
      updatedAt: "2026-01-01T00:00:00.001Z",
    }, "/repo");
    expect(emitted).toHaveLength(506);

    // Re-emitting the most recent issue is still deduplicated.
    hub.notifyIssueCompleted({
      id: "local:505",
      ref: { providerId: "local", key: "505" },
      title: "Issue 505",
      status: "done",
      labels: [],
      blockedBy: [],
      updatedAt: "2026-01-01T00:00:00.505Z",
    }, "/repo");
    expect(emitted).toHaveLength(506);
    unsub();
  });

  it("localizes issue.startWhenReady rule name and messages for zh and en", async () => {
    const issues = new Map<string, IssueDetail>([
      ["fake:42", makeDetail({ id: "fake:42", key: "42", title: "Ship feature" })],
    ]);
    const source = new IssueProviderSource(() => [makeFakeProvider(issues)]);

    const runWithLang = async (lang: "zh" | "en") => {
      const flow = createMockFlowService();
      const cmds = createIssueFlowCommands({
        source,
        getFlow: () => flow,
        getLanguage: () => lang,
      });
      const startWhenReady = cmds.find((c) => c.id === "issue.startWhenReady")!;
      const created = (await startWhenReady.handler({ cwd: "/repo", id: "fake:42" })) as {
        message: string;
        rule: FlowRuleView;
      };
      const duplicate = (await startWhenReady.handler({ cwd: "/repo", id: "fake:42" })) as {
        message: string;
      };
      return {
        ruleName: created.rule.name,
        scheduledMessage: created.message,
        existingMessage: duplicate.message,
      };
    };

    const zh = await runWithLang("zh");
    expect(zh.ruleName).toBe("开始处理 #42 Ship feature");
    expect(zh.scheduledMessage).toBe("已安排 #42 在依赖完成后自动开工");
    expect(zh.existingMessage).toBe("需求 #42 已有生效中的等待规则");

    const en = await runWithLang("en");
    expect(en.ruleName).toBe("Start #42 Ship feature");
    expect(en.scheduledMessage).toBe("Scheduled #42 to start when its dependencies are done");
    expect(en.existingMessage).toBe("Issue #42 already has an active waiting rule");
  });
});
