import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CoreRpcRouter, SessionService } from "@mira/app";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent, SessionOptions, SessionRef } from "@mira/runtime-api";
import { createSqliteStore } from "@mira/store-sqlite";
import type { UsageOverview } from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { formatHumanOutput } from "../src/cli-runner.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("usage.overview CLI output", () => {
  it("prints completeness date, unpriced tokens without free cost, and deleted thread marker", () => {
    const sample: UsageOverview = {
      range: "7d",
      fromDay: "2026-12-23",
      toDay: "2026-12-29",
      timezone: "Asia/Shanghai",
      completeSinceDay: "2026-12-29",
      earliestDataDay: "2026-12-23",
      backfill: {
        done: false,
        cursorSeq: 40,
        highWatermarkSeq: 100,
        progress: 0.4,
        processedEvents: 4,
      },
      totals: {
        inputTokens: 4_000,
        outputTokens: 1_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 5_000,
        knownCostUsd: 0,
        unpricedTokens: 5_000,
        unpricedEvents: 2,
        eventsCount: 2,
        backgroundEvents: 0,
      },
      days: [
        {
          day: "2026-12-29",
          inputTokens: 4_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 5_000,
          knownCostUsd: 0,
          unpricedTokens: 5_000,
          unpricedEvents: 2,
          eventsCount: 2,
          backgroundEvents: 0,
        },
      ],
      projects: [
        {
          projectCwd: "/repos/mira",
          sessionCount: 1,
          inputTokens: 4_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 5_000,
          knownCostUsd: 0,
          unpricedTokens: 5_000,
          unpricedEvents: 2,
          eventsCount: 2,
          backgroundEvents: 0,
        },
      ],
      models: [
        {
          modelSource: "agy",
          model: "gemini-pro",
          sessionCount: 1,
          inputTokens: 4_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 5_000,
          knownCostUsd: 0,
          unpricedTokens: 5_000,
          unpricedEvents: 2,
          eventsCount: 2,
          backgroundEvents: 0,
        },
      ],
      sessions: [
        {
          sessionId: "s-gone",
          title: "Removed task",
          projectCwd: "/repos/mira",
          deleted: true,
          inputTokens: 4_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 5_000,
          knownCostUsd: 0,
          unpricedTokens: 5_000,
          unpricedEvents: 2,
          eventsCount: 2,
          backgroundEvents: 0,
        },
      ],
      limit: 10,
      totalProjectCount: 1,
      totalModelCount: 1,
      totalSessionCount: 1,
    };

    const output = formatHumanOutput(sample);
    expect(output).toContain("Complete since: 2026-12-29 (includes retained history from 2026-12-23)");
    expect(output).toContain("History indexing: 40%");
    expect(output).toContain("5K unpriced");
    expect(output).not.toContain("$0.00");
    expect(output).toContain("Removed task [deleted]");
  });

  it("omits $0.00 in CLI output when stored usage only has cost: 0 with tokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-usage-zero-cli-"));
    tempDirs.push(dir);
    const store = createSqliteStore({ filename: path.join(dir, "state.sqlite") });
    try {
      const now = Date.now();
      await store.events.append({
        id: "u-zero-cli",
        type: "session.event",
        streamId: "s-zero-cli",
        timestamp: now,
        payload: {
          sessionId: "s-zero-cli",
          event: {
            type: "usage",
            tokens: { inputTokens: 1_500, outputTokens: 500 },
            cost: 0,
          },
          usageMeta: {
            projectCwd: "/repos/mira",
            provider: "custom",
            model: "unpriced-model",
            title: "Unpriced thread",
          },
        },
      });
      const overview = store.usage.getOverview({ range: "today", nowMs: now });
      const output = formatHumanOutput(overview);
      expect(overview.totals.unpricedTokens).toBe(2_000);
      expect(overview.totals.unpricedEvents).toBe(1);
      expect(output).toContain("2K unpriced");
      expect(output).not.toContain("$0.00");
    } finally {
      await store.close();
    }
  });

  it("counts root, background, subagent child, and automation usage exactly once with SqliteStore", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-usage-int-"));
    tempDirs.push(dir);
    const cwd = path.join(dir, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const dbPath = path.join(dir, "state.sqlite");

    const bgCallbacks = new Map<string, NonNullable<SessionOptions["onBackgroundUsage"]>>();
    let seq = 0;
    const runtime: AgentRuntime = {
      id: "fake",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: true,
        rewind: "none",
        steer: false,
        listModels: false,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      }),
      async createSession(opts) {
        const sid = `rt-${++seq}`;
        if (opts.onBackgroundUsage) {
          bgCallbacks.set(sid, opts.onBackgroundUsage);
        }
        const ref: SessionRef = { runtimeId: "fake", sessionId: sid, cwd: opts.cwd };
        return {
          ref,
          async *prompt(input): AsyncIterable<RuntimeEvent> {
            if (input.text === "child-turn") {
              yield {
                type: "usage",
                tokens: { inputTokens: 500, outputTokens: 100 },
                cost: 0.01,
              };
            } else {
              yield {
                type: "usage",
                tokens: { inputTokens: 1000, outputTokens: 200 },
                cost: 0.02,
              };
            }
            yield { type: "turn.end", reason: "done" };
          },
          async respond() {},
          async setModel() {},
          async setThinkingLevel() {},
          async abort() {},
          async dispose() {},
        };
      },
      async resumeSession(ref) {
        return runtime.createSession({ cwd: ref.cwd ?? cwd });
      },
      async listModels() {
        return [{ id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic" }];
      },
      supportedApis: () => [],
      async dispose() {},
    };

    const store = createSqliteStore({ filename: dbPath });
    const kernel = createKernel();
    kernel.services.register("store", store);
    kernel.services.register("runtime", runtime);
    const sessions = new SessionService(kernel);
    const router = new CoreRpcRouter(kernel, sessions, undefined, undefined, {
      headless: true,
      pluginsConfigPath: path.join(dir, "plugins.yml"),
    });

    try {
      const root = await sessions.createSession({
        cwd,
        model: { provider: "anthropic", id: "claude-sonnet-4" },
      });
      await sessions.updateSession(root.id, { title: "Lead task" });
      await sessions.prompt(root.id, { text: "root-turn" });

      // Trigger one background keep-alive usage event on root session.
      const bg = bgCallbacks.get(root.runtimeSessionId ?? "rt-1");
      expect(bg).toBeDefined();
      bg?.({ tokens: { inputTokens: 300, outputTokens: 50 }, cost: 0.005 });

      // Create a child subagent session and run a turn; AgentService also tracks it in `agents`.
      const child = await sessions.createSession({
        cwd,
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        metadata: {
          parentSessionId: root.id,
          agentId: "agent-child-1",
          agentName: "scout",
          role: "researcher",
          isSubagent: true,
        },
      });
      await sessions.updateSession(child.id, { title: "Child helper" });
      await store.agents.upsert({
        id: "agent-child-1",
        name: "scout",
        parentSessionId: root.id,
        childSessionId: child.id,
        role: "researcher",
        status: "running",
        assignment: "inspect",
        requestCount: 0,
        tokens: 0,
        cost: 0,
        linesAdded: 0,
        linesRemoved: 0,
        continuationCount: 0,
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        depth: 1,
      });
      await sessions.prompt(child.id, { text: "child-turn" });

      // Populate automation_token_days to confirm usage.overview never folds it in twice.
      const today = (await router.dispatch("usage.overview", { range: "today" }) as UsageOverview).toDay;
      await store.automations.addDailyTokens("auto-1", today, 9_999, {
        inputTokens: 9_999,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });

      const overview = (await router.dispatch("usage.overview", { range: "today" })) as UsageOverview;
      // root (1200) + background (350) + child (600) = 2150; NOT doubled by taskUsage, agents, or automation_token_days.
      expect(overview.totals.totalTokens).toBe(2150);
      expect(overview.totals.knownCostUsd).toBeCloseTo(0.035, 6);
      expect(overview.totals.eventsCount).toBe(3);
      expect(overview.totals.backgroundEvents).toBe(1);

      // Deleting the child session keeps totals intact and marks the child row deleted.
      await sessions.disposeSession(child.id);
      const afterDelete = (await router.dispatch("usage.overview", { range: "today" })) as UsageOverview;
      expect(afterDelete.totals.totalTokens).toBe(2150);
      const childRow = afterDelete.sessions.find((s) => s.sessionId === child.id);
      expect(childRow?.deleted).toBe(true);
      expect(childRow?.title).toBe("Child helper");
    } finally {
      await router.dispose();
      await sessions.disposeAll();
      await store.close();
    }
  });
});
