import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FLOW_SERVICE, type FlowService } from "../../../packages/flow-api/src/index.ts";
import { createKernel } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  type CommandDefinition,
  type CommandMetadata,
} from "../../../packages/ui-api/src/index.ts";
import { createIssueBoardPlugin } from "../../issue-board/src/index.ts";
import { createIssueLocalPlugin, createIssueLocalProvider } from "../../issue-local/src/index.ts";
import { taskFlowPlugin } from "../../task-flow/src/index.ts";

const temps: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-flow-int-"));
  fs.mkdirSync(path.join(dir, ".git"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface PersistentStorage {
  readonly maps: Map<string, Map<string, unknown>>;
}

function createPersistentStorage(): PersistentStorage {
  return { maps: new Map() };
}

function metadataOf(cmd: CommandDefinition): CommandMetadata {
  return {
    id: cmd.id,
    domain: cmd.domain,
    action: cmd.action,
    description: cmd.description,
    kind: cmd.kind ?? "command",
    inputSchema: cmd.inputSchema,
    ...(cmd.automationAction !== undefined ? { automationAction: cmd.automationAction } : {}),
    ...(cmd.safeguardOverrides ? { safeguardOverrides: cmd.safeguardOverrides } : {}),
    ...(cmd.cwdFromShell !== undefined ? { cwdFromShell: cmd.cwdFromShell } : {}),
    ...(cmd.positionalArgs ? { positionalArgs: cmd.positionalArgs } : {}),
  };
}

async function bootStack(options: {
  readonly storage: PersistentStorage;
  readonly startedSessions: Array<{ id: string; metadata?: Record<string, unknown>; model?: unknown; prompt?: string }>;
  readonly now: () => Date;
  readonly notifications?: Array<{ title?: string; message: string }>;
}) {
  const kernel = createKernel();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const getCommand = (id: string): CommandDefinition => {
    const found = kernel.contributions
      .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
      .find((c) => c.id === id);
    if (!found) {
      throw new Error(`Command not found: ${id}`);
    }
    return found;
  };

  const makeScoped = (pluginId: string) => {
    let map = options.storage.maps.get(pluginId);
    if (!map) {
      map = new Map<string, unknown>();
      options.storage.maps.set(pluginId, map);
    }
    const pluginStore = map;
    return {
      headless: false,
      uiLanguage: () => "en" as const,
      storage: {
        async get<T>(key: string) {
          return pluginStore.get(key) as T | undefined;
        },
        async set<T>(key: string, value: T) {
          pluginStore.set(key, structuredClone(value));
        },
        async delete(key: string) {
          pluginStore.delete(key);
        },
        async list(prefix?: string) {
          const keys = [...pluginStore.keys()];
          return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
        },
      },
      commands: {
        list: () =>
          kernel.contributions
            .getAll<CommandDefinition>(COMMAND_CONTRIBUTION_POINT)
            .map(metadataOf),
        async dispatch<TResult = unknown>(id: string, input?: Record<string, unknown>) {
          return (await getCommand(id).handler(input ?? {})) as TResult;
        },
      },
      events: {
        emit(topic: string, payload: unknown) {
          for (const handler of listeners.get(topic) ?? []) {
            handler(payload);
          }
        },
        on(topic: string, handler: (payload: unknown) => void) {
          let set = listeners.get(topic);
          if (!set) {
            set = new Set();
            listeners.set(topic, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      },
      sessions: {
        list: () => [],
        get: () => undefined,
        async start(input: { metadata?: Record<string, unknown>; model?: unknown; prompt?: string }) {
          const id = `sess-${options.startedSessions.length + 1}`;
          options.startedSessions.push({ id, ...input });
          return { id };
        },
      },
      views: { invalidate: () => {} },
      notify(notice: { title?: string; message: string }) {
        options.notifications?.push(notice);
      },
      every(_jobId: string, _intervalMs: number, _fn: () => void | Promise<void>) {
        // Tests trigger engine checks explicitly so nothing depends on timers.
        return () => {};
      },
    };
  };

  kernel.services.register("app", { forPlugin: makeScoped });
  kernel.register(createIssueLocalPlugin({ now: options.now }));
  kernel.register(createIssueBoardPlugin({ now: options.now }));
  kernel.register(taskFlowPlugin);
  kernel.setPluginEnabled("task-flow", true);
  await kernel.reconcile();

  const flow = kernel.services.get<FlowService>(FLOW_SERVICE);
  const run = <T = unknown>(id: string, input: Record<string, unknown>) =>
    getCommand(id).handler(input) as Promise<T>;

  return { kernel, flow, run };
}

function makeClock(start = "2026-01-01T00:00:00.000Z"): () => Date {
  let ms = Date.parse(start);
  return () => {
    const d = new Date(ms);
    ms += 1_000;
    return d;
  };
}

describe("task-flow + issue-board + issue-local integration", () => {
  it("runs an A -> B -> C chain with exactly one start each while keeping options", async () => {
    const repo = createTempRepo();
    const storage = createPersistentStorage();
    const startedSessions: Array<{ id: string; metadata?: Record<string, unknown>; model?: unknown; prompt?: string }> = [];
    const clock = makeClock();
    const stack = await bootStack({ storage, startedSessions, now: clock });

    try {
      const a = await stack.run<{ id: string }>("issue.create", { cwd: repo, title: "A" });
      const b = await stack.run<{ id: string }>("issue.create", {
        cwd: repo,
        title: "B",
        blockedBy: [a.id],
      });
      const c = await stack.run<{ id: string }>("issue.create", {
        cwd: repo,
        title: "C",
        blockedBy: [b.id],
      });

      await stack.run("issue.startWhenReady", {
        cwd: repo,
        id: b.id,
        prompt: "Extra note for B",
      });
      await stack.run("issue.startWhenReady", {
        cwd: repo,
        id: c.id,
      });

      // Neither B nor C is started or claimed while waiting.
      expect(startedSessions).toHaveLength(0);
      expect(storage.maps.get("issue-board")?.size ?? 0).toBe(0);

      // Complete A -> only B starts once.
      await stack.run("issue.update", { cwd: repo, id: a.id, status: "done" });
      await stack.flow.check();
      await stack.flow.check();
      expect(startedSessions.map((s) => s.metadata?.issueId)).toEqual([b.id]);
      expect(startedSessions[0]?.prompt).toContain("Extra note for B");

      // Complete B -> C starts once.
      await stack.run("issue.update", { cwd: repo, id: b.id, status: "done" });
      await stack.flow.check();
      await stack.flow.check();
      expect(startedSessions.map((s) => s.metadata?.issueId)).toEqual([b.id, c.id]);
    } finally {
      await stack.kernel.dispose();
    }
  });

  it("waits for several dependencies before starting once", async () => {
    const repo = createTempRepo();
    const storage = createPersistentStorage();
    const startedSessions: Array<{ id: string; metadata?: Record<string, unknown> }> = [];
    const clock = makeClock();
    const stack = await bootStack({ storage, startedSessions, now: clock });

    try {
      const a = await stack.run<{ id: string }>("issue.create", { cwd: repo, title: "A" });
      const b = await stack.run<{ id: string }>("issue.create", { cwd: repo, title: "B" });
      const c = await stack.run<{ id: string }>("issue.create", {
        cwd: repo,
        title: "C",
        blockedBy: [a.id, b.id],
      });

      await stack.run("issue.startWhenReady", { cwd: repo, id: c.id });

      // Completing only A keeps C waiting.
      await stack.run("issue.update", { cwd: repo, id: a.id, status: "done" });
      await stack.flow.check();
      expect(startedSessions).toHaveLength(0);

      // Completing B starts C exactly once.
      await stack.run("issue.update", { cwd: repo, id: b.id, status: "done" });
      await stack.flow.check();
      await stack.flow.check();
      expect(startedSessions.map((s) => s.metadata?.issueId)).toEqual([c.id]);
    } finally {
      await stack.kernel.dispose();
    }
  });

  it("recovers completions that happened while Core was stopped and starts once", async () => {
    const repo = createTempRepo();
    const storage = createPersistentStorage();
    const startedSessions: Array<{ id: string; metadata?: Record<string, unknown> }> = [];
    const clock = makeClock();

    const firstBoot = await bootStack({ storage, startedSessions, now: clock });
    const a = await firstBoot.run<{ id: string; ref: { key: string } }>("issue.create", {
      cwd: repo,
      title: "A",
    });
    const b = await firstBoot.run<{ id: string }>("issue.create", {
      cwd: repo,
      title: "B",
      blockedBy: [a.id],
    });
    await firstBoot.run("issue.startWhenReady", { cwd: repo, id: b.id });
    expect(startedSessions).toHaveLength(0);
    await firstBoot.kernel.dispose();

    // Complete A directly on disk while Core is stopped.
    const offlineLocal = createIssueLocalProvider({ now: clock });
    await offlineLocal.update!({ cwd: repo }, a.ref.key, { status: "done" });

    // Restart Core using the same persistent storage.
    const secondBoot = await bootStack({ storage, startedSessions, now: clock });
    try {
      await secondBoot.flow.check();
      await secondBoot.flow.check();
      expect(startedSessions.map((s) => s.metadata?.issueId)).toEqual([b.id]);
    } finally {
      await secondBoot.kernel.dispose();
    }
  });

  it("starts a waiting rule on its first attempt after dependency closes with a warm cache", async () => {
    const repo = createTempRepo();
    const storage = createPersistentStorage();
    const startedSessions: Array<{ id: string; metadata?: Record<string, unknown> }> = [];
    const clock = makeClock();
    const stack = await bootStack({ storage, startedSessions, now: clock });

    try {
      const a = await stack.run<{ id: string; ref: { key: string } }>("issue.create", {
        cwd: repo,
        title: "A",
      });
      const b = await stack.run<{ id: string }>("issue.create", {
        cwd: repo,
        title: "B",
        blockedBy: [a.id],
      });

      const created = await stack.run<{ rule: { id: string } }>("issue.startWhenReady", {
        cwd: repo,
        id: b.id,
      });

      // Read while A is open so any cache is warm.
      await stack.flow.check();
      expect(startedSessions).toHaveLength(0);

      // Close A and check: B must start on its first attempt with no refused attempt in the log.
      await stack.run("issue.update", { cwd: repo, id: a.id, status: "done" });
      await stack.flow.check();

      expect(startedSessions.map((s) => s.metadata?.issueId)).toEqual([b.id]);
      const detail = await stack.flow.get(created.rule.id);
      const refused = (detail?.log ?? []).filter(
        (entry) => entry.kind === "run" && entry.outcome !== "ok",
      );
      expect(refused).toHaveLength(0);
    } finally {
      await stack.kernel.dispose();
    }
  });
});
