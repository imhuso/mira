import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ISSUE_PROVIDER_POINT, type IssueProvider } from "@mira/issue-api";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import type { EventAppendInput, EventQuery, Store, StoredEvent } from "@mira/store-api";
import {
  SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT,
  type SessionDeliveryPrChecker,
  type SessionDeliveryPrInfo,
  type SessionDeliveryStatus,
} from "@mira/ui-api";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  type AutomationService,
  CoreRpcRouter,
  GitService,
  MiraConfigStore,
  SESSION_EVENT_TOPIC,
  SessionService,
  type SessionRuntimeEventPayload,
  type SessionSummary,
  type TodoManager,
} from "../src/index.ts";
import type { CleanSessionsResult } from "../src/session-service.ts";

const tempDirs: string[] = [];
let templateRoot: string | undefined;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/**
 * Synthetic dirty snapshot captured synchronously at call time, so a pull-based
 * stub's immediate file writes cannot beat a real async `git status`.
 */
function dirtySnapshotAtCall(cwd: string): { topLevel: string; files: string[] } {
  const topLevel = git(cwd, ["rev-parse", "--show-toplevel"]);
  const raw = execFileSync(
    "git",
    ["-C", cwd, "status", "--porcelain", "--untracked-files=all"],
    { encoding: "utf8" },
  );
  return {
    topLevel,
    files: raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.slice(3)),
  };
}

function ensureTemplateRepo(): { readonly remoteDir: string; readonly repoDir: string } {
  if (!templateRoot) {
    templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-delivery-tpl-"));
    const remoteDir = path.join(templateRoot, "remote.git");
    const repoDir = path.join(templateRoot, "repo");
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    git(remoteDir, ["init", "--bare", "-b", "main"]);
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.email", "t@example.com"]);
    git(repoDir, ["config", "user.name", "T"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# r\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);
    git(repoDir, ["remote", "add", "origin", remoteDir]);
    git(repoDir, ["push", "-u", "origin", "main"]);
    git(repoDir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  }
  return {
    remoteDir: path.join(templateRoot, "remote.git"),
    repoDir: path.join(templateRoot, "repo"),
  };
}

function initRepo() {
  const tpl = ensureTemplateRepo();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mira-delivery-"));
  tempDirs.push(root);
  const remoteDir = path.join(root, "remote.git");
  const repoDir = path.join(root, "repo");
  const managedBase = path.join(root, "wt");
  fs.cpSync(tpl.remoteDir, remoteDir, { recursive: true });
  fs.cpSync(tpl.repoDir, repoDir, { recursive: true });
  fs.mkdirSync(managedBase, { recursive: true });
  const gitCfgPath = path.join(repoDir, ".git", "config");
  const gitCfg = fs.readFileSync(gitCfgPath, "utf8");
  fs.writeFileSync(gitCfgPath, gitCfg.replaceAll(tpl.remoteDir, remoteDir));
  return { repoDir, managedBase, configPath: path.join(root, "config.yml") };
}

/** Events yielded by the next stub prompt before `turn.end` (write tracking). */
type StubPromptStep = RuntimeEvent | (() => void | Promise<void>);
const nextPromptEvents: StubPromptStep[] = [];

function stubRuntime(): AgentRuntime {
  let seq = 0;
  return {
    id: "stub",
    capabilities() {
      return {
        subagents: false,
        sessionResume: false,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      };
    },
    async listModels() {
      return [{ provider: "stub", id: "m", name: "m", contextWindow: 1000 }];
    },
    supportedApis() {
      return [];
    },
    async resumeSession() {
      throw new Error("no");
    },
    async createSession() {
      const id = `rt-${++seq}`;
      return {
        ref: { runtimeId: "stub", sessionId: id },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          while (nextPromptEvents.length > 0) {
            const step = nextPromptEvents.shift()!;
            if (typeof step === "function") {
              await step();
              continue;
            }
            yield step;
          }
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async setModel() {},
        async respond() {},
        async dispose() {},
      };
    },
  };
}

type PrResult = SessionDeliveryPrInfo | null | undefined | Error;

/** Executor form: the package's TS lib target predates Promise.withResolvers. */
interface TestGate {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function makeGate(): TestGate {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Records the session's pre-command dirty snapshots so a scenario can run its
 * shell write after the snapshot settled (the shell-write attribution precondition).
 */
function recordDirtySnapshots(sessions: SessionService): Promise<unknown>[] {
  const service = sessions as unknown as {
    takeDirtyFileSnapshot(cwd: string): Promise<unknown>;
  };
  const original = service.takeDirtyFileSnapshot.bind(sessions);
  const taken: Promise<unknown>[] = [];
  service.takeDirtyFileSnapshot = (cwd) => {
    const snapshot = original(cwd);
    taken.push(snapshot);
    return snapshot;
  };
  return taken;
}

type TestMemoryStore = Store & {
  stripEventPayloadField(streamId: string, type: string, field: string): void;
};

function createMemoryStore(): TestMemoryStore {
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  let seq = 0;
  return {
    stripEventPayloadField(streamId: string, type: string, field: string) {
      for (const event of events) {
        if (event.streamId !== streamId || event.type !== type) continue;
        if (event.payload && typeof event.payload === "object" && field in event.payload) {
          Reflect.deleteProperty(event.payload, field);
        }
      }
    },
    kv: {
      async get<T>(key: string) {
        return kvMap.get(key) as T | undefined;
      },
      async set<T>(key: string, value: T) {
        kvMap.set(key, value);
      },
      async delete(key: string) {
        return kvMap.delete(key);
      },
      async list(prefix?: string) {
        return [...kvMap.keys()].filter((key) => !prefix || key.startsWith(prefix)).sort();
      },
    },
    events: {
      async append<T>(input: EventAppendInput<T>): Promise<StoredEvent<T>> {
        const rec: StoredEvent<T> = {
          seq: ++seq,
          id: input.id ?? `ev_${seq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(rec);
        return rec;
      },
      async read<T>(query?: EventQuery): Promise<readonly StoredEvent<T>[]> {
        return events.filter((event) => {
          if (query?.streamId && event.streamId !== query.streamId) return false;
          if (query?.type && event.type !== query.type) return false;
          if (query?.afterSeq !== undefined && event.seq <= query.afterSeq) return false;
          return true;
        }) as StoredEvent<T>[];
      },
      async deleteFromSeq(streamId: string, fromSeqInclusive: number) {
        let removed = 0;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.streamId === streamId && events[i]!.seq >= fromSeqInclusive) {
            events.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
    },
    async close() {},
  };
}

describe("autopilot language wiring", () => {
  it("follows the configured interface language in the production router", async () => {
    const env = setup();
    const { autopilot } = env.router as unknown as {
      autopilot: {
        t(): (key: "userWait.title") => string;
      };
    };
    env.setLanguage("en");
    expect(autopilot.t()("userWait.title")).toBe("Waiting for your action");
    env.setLanguage("zh-CN");
    expect(autopilot.t()("userWait.title")).toBe("有任务等你处理");
    await env.cleanup();
  });
});

function setup(
  prResult?: () => PrResult,
  options?: {
    readonly store?: boolean;
    /** Starts a new Core on the repo, config and store of an earlier one. */
    readonly restartOf?: ReturnType<typeof initRepo> & { readonly store: TestMemoryStore };
  },
) {
  const repo = options?.restartOf ?? initRepo();
  const kernel = createKernel();
  const configStore = new MiraConfigStore(repo.configPath);
  configStore.update((cur) => ({ ...cur, worktreeDir: repo.managedBase }));
  kernel.services.register("mira.config.store", configStore, "test");
  kernel.services.register("runtime", stubRuntime(), "test");
  const gitService = new GitService(configStore);
  kernel.services.register("git", gitService, "test");
  const store = options?.restartOf?.store ?? (options?.store ? createMemoryStore() : undefined);
  if (store) kernel.services.register("store", store, "test");
  if (prResult) {
    const checker: SessionDeliveryPrChecker = {
      id: "test.pr",
      async check() {
        const r = prResult();
        if (r instanceof Error) throw r;
        return r;
      },
    };
    kernel.contributions.add(SESSION_DELIVERY_PR_CHECKER_CONTRIBUTION_POINT, checker, "test");
  }
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, undefined, gitService);
  const newSession = async (branch: string, firstWrite?: RuntimeEvent) => {
    const wt = await gitService.worktreeCreate(repo.repoDir, branch);
    const s = await sessions.createSession({
      cwd: wt.path,
      model: { provider: "stub", id: "m" },
    });
    // Delivery facts only apply to sessions that wrote files. The
    // default write is a shell command, so the session owns every dirty file.
    nextPromptEvents.push(
      firstWrite ?? {
        type: "tool.start",
        id: "w0",
        name: "bash",
        input: { command: "echo x > x" },
      },
    );
    await sessions.prompt(s.id, { text: "write" });
    return { id: s.id, path: wt.path };
  };
  const commit = (cwd: string, file: string) => {
    fs.writeFileSync(path.join(cwd, file), "x\n");
    git(cwd, ["add", file]);
    git(cwd, ["commit", "-m", file]);
  };
  const delivery = (id: string) =>
    router.dispatch("session.delivery", { sessionId: id }) as Promise<SessionDeliveryStatus>;
  const waitForSession = (
    id: string,
    predicate: (summary: SessionSummary | undefined) => boolean,
  ): Promise<SessionSummary> => {
    const current = sessions.getSession(id);
    if (predicate(current)) return Promise.resolve(current!);
    return new Promise<SessionSummary>((resolve) => {
      let settled = false;
      const check = () => {
        if (settled) return;
        const next = sessions.getSession(id);
        if (predicate(next)) {
          settled = true;
          offUpdated();
          offDelivery();
          resolve(next!);
        }
      };
      const offUpdated = kernel.events.on("session.updated", check);
      const offDelivery = kernel.events.on("session.delivery.changed", check);
      check();
    });
  };
  const cleanup = async () => {
    await router.dispose();
    await sessions.disposeAll();
  };
  return {
    setLanguage: (language: "zh-CN" | "en") =>
      configStore.update((cur) => ({ ...cur, language })),
    ...repo,
    kernel,
    configStore,
    gitService,
    store,
    sessions,
    router,
    newSession,
    commit,
    delivery,
    waitForSession,
    cleanup,
  };
}

const openPr: SessionDeliveryPrInfo = { number: 7, state: "open" };
const mergedPr: SessionDeliveryPrInfo = { number: 7, state: "merged" };

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

afterAll(() => {
  if (templateRoot) {
    fs.rmSync(templateRoot, { recursive: true, force: true });
    templateRoot = undefined;
  }
});

describe("session delivery state", () => {
  it("walks uncommitted → unpushed → no PR → PR open → merged as facts change", async () => {
    let pr: PrResult = null;
    const h = setup(() => pr);
    try {
      const s = await h.newSession("feat/walk");
      fs.writeFileSync(path.join(s.path, "a.txt"), "x\n");
      expect((await h.delivery(s.id)).state).toBe("uncommitted");

      git(s.path, ["add", "a.txt"]);
      git(s.path, ["commit", "-m", "a"]);
      const unpushed = await h.delivery(s.id);
      expect(unpushed.state).toBe("unpushed");
      expect(unpushed.archivable).toBe(false);

      git(s.path, ["push", "-u", "origin", "feat/walk"]);
      expect((await h.delivery(s.id)).state).toBe("no_pr");

      pr = openPr;
      const open = await h.delivery(s.id);
      expect(open.state).toBe("pr_open");
      expect(open.archivable).toBe(false);

      pr = mergedPr;
      const merged = await h.delivery(s.id);
      expect(merged.state).toBe("delivered");
      expect(merged.archivable).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("allows archiving an open PR only when archiveOnPrOpen is on", async () => {
    const h = setup(() => openPr);
    try {
      const s = await h.newSession("feat/open");
      h.commit(s.path, "b.txt");
      git(s.path, ["push", "-u", "origin", "feat/open"]);
      expect((await h.delivery(s.id)).archivable).toBe(false);
      await h.router.dispatch("config.set", {
        key: "session.delivery.archiveOnPrOpen",
        value: true,
      });
      expect((await h.delivery(s.id)).archivable).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("fails closed when a PR checker errors", async () => {
    const h = setup(() => new Error("rate limited"));
    try {
      const s = await h.newSession("feat/err");
      h.commit(s.path, "c.txt");
      git(s.path, ["push", "-u", "origin", "feat/err"]);
      const d = await h.delivery(s.id);
      expect(d.state).toBe("unknown");
      expect(d.archivable).toBe(false);
      await expect(
        h.router.dispatch("session.archive", { sessionId: s.id }),
      ).rejects.toMatchObject({ code: "SESSION_UNDELIVERED" });
    } finally {
      await h.cleanup();
    }
  });

  it("attributes uncommitted files to the session that wrote them", async () => {
    const h = setup(() => null);
    try {
      const a = await h.newSession("feat/shared", {
        type: "file.changed",
        path: "d.txt",
      });
      const b = await h.sessions.createSession({
        cwd: a.path,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "tool.start",
        id: "t1",
        name: "write",
        input: { path: "out.txt", content: "hi\n" },
      });
      await h.sessions.prompt(b.id, { text: "write" });
      fs.writeFileSync(path.join(a.path, "d.txt"), "x\n");
      fs.writeFileSync(path.join(a.path, "out.txt"), "hi\n");
      const d = await h.delivery(a.id);
      expect(d.state).toBe("uncommitted");
      expect(d.archivable).toBe(false);
      expect(d.uncommittedFiles).toEqual(["d.txt"]);
      expect(d.foreignChanges).toEqual({ count: 1, files: ["out.txt"] });

      // Once a's own file is committed, b's leftover no longer blocks a.
      git(a.path, ["add", "d.txt"]);
      git(a.path, ["commit", "-m", "d"]);
      const after = await h.delivery(a.id);
      expect(after.state).toBe("unpushed");
      expect(after.uncommittedFiles).toBeUndefined();
      expect(after.foreignChanges?.files).toEqual(["out.txt"]);
    } finally {
      await h.cleanup();
    }
  });

  it("pure conversation stays archivable and only reports foreign changes", async () => {
    const h = setup(() => null);
    try {
      const wt = await h.newSession("feat/talk");
      const talk = await h.sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "m" },
      });
      await h.sessions.prompt(talk.id, { text: "hello" });
      fs.writeFileSync(path.join(wt.path, "x"), "x\n");
      const d = await h.delivery(talk.id);
      expect(d.state).toBe("none");
      expect(d.archivable).toBe(true);
      expect(d.foreignChanges).toEqual({ count: 1, files: ["x"] });
    } finally {
      await h.cleanup();
    }
  });

  it("shell writes without known paths own every dirty file", async () => {
    const h = setup(() => null);
    try {
      const s = await h.newSession("feat/shell");
      nextPromptEvents.push({
        type: "tool.start",
        id: "t1",
        name: "bash",
        input: { command: "echo hi > gen.txt" },
      });
      await h.sessions.prompt(s.id, { text: "write" });
      fs.writeFileSync(path.join(s.path, "gen.txt"), "hi\n");
      const d = await h.delivery(s.id);
      expect(d.state).toBe("uncommitted");
      expect(d.uncommittedFiles).toEqual(["gen.txt"]);
      expect(d.foreignChanges).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it("exempts read-only sessions and ignores read-only or archived sharers", async () => {
    const h = setup(() => null);
    try {
      const writer = await h.newSession("feat/ro");
      const reader = await h.sessions.createSession({
        cwd: writer.path,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "tool.start",
        id: "t1",
        name: "bash",
        input: {
          command:
            "git status && gh pr list --search \"merged:>=2026-12-08\" 2>&1 | head -40",
        },
      });
      await h.sessions.prompt(reader.id, { text: "look" });
      nextPromptEvents.push({ type: "file.changed", path: "f.txt" });
      await h.sessions.prompt(writer.id, { text: "write" });
      fs.writeFileSync(path.join(writer.path, "f.txt"), "x\n");

      const ro = await h.delivery(reader.id);
      expect(ro.state).toBe("none");
      expect(ro.archivable).toBe(true);

      // The read-only sharer does not make the writer's own changes unattributable.
      expect((await h.delivery(writer.id)).state).toBe("uncommitted");

      await h.router.dispatch("session.archive", { sessionId: reader.id });
      expect(h.sessions.getSession(reader.id)?.archived).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("still counts redirects run through bash -c as writes", async () => {
    const h = setup(() => null);
    try {
      const s = await h.newSession("feat/nested");
      nextPromptEvents.push({
        type: "tool.start",
        id: "t1",
        name: "bash",
        input: { command: "bash -c \"echo hi > out.txt\"" },
      });
      await h.sessions.prompt(s.id, { text: "write" });
      expect(h.sessions.getSession(s.id)?.wroteFiles).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("backfills wroteFiles for legacy sessions from event history", async () => {
    const { isWorkspaceWriteEvent } = await import("../src/session-service.ts");
    expect(isWorkspaceWriteEvent({ type: "file.changed", path: "a" })).toBe(true);
    expect(isWorkspaceWriteEvent({ type: "tool.start", id: "1", name: "edit", input: {} })).toBe(true);
    expect(
      isWorkspaceWriteEvent({ type: "tool.start", id: "1", name: "bash", input: { command: "git status" } }),
    ).toBe(false);
    expect(isWorkspaceWriteEvent({ type: "tool.start", id: "1", name: "read", input: {} })).toBe(false);
  });

  it("merged own branch is delivered despite another session's dirty files", async () => {
    const h = setup(() => mergedPr);
    try {
      const a = await h.newSession("feat/merged-shared");
      h.commit(a.path, "m.txt");
      git(a.path, ["push", "-u", "origin", "feat/merged-shared"]);
      const b = await h.sessions.createSession({
        cwd: a.path,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({ type: "file.changed", path: "other.txt" });
      await h.sessions.prompt(b.id, { text: "write" });
      fs.writeFileSync(path.join(a.path, "other.txt"), "x\n");
      const d = await h.delivery(a.id);
      expect(d.state).toBe("delivered");
      expect(d.archivable).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("clean dry-run groups sessions into archivable / needsWrapUp / undetermined", async () => {
    const h = setup(() => new Error("rate limited"));
    try {
      const done = await h.newSession("feat/g-done");
      const dirty = await h.newSession("feat/g-dirty");
      nextPromptEvents.push({ type: "file.changed", path: "g.txt" });
      await h.sessions.prompt(dirty.id, { text: "write" });
      fs.writeFileSync(path.join(dirty.path, "g.txt"), "x\n");
      const unknown = await h.newSession("feat/g-unknown");
      nextPromptEvents.push({ type: "file.changed", path: "h.txt" });
      await h.sessions.prompt(unknown.id, { text: "write" });
      h.commit(unknown.path, "h.txt");
      git(unknown.path, ["push", "-u", "origin", "feat/g-unknown"]);

      const dry = (await h.router.dispatch("session.clean", {
        dryRun: true,
      })) as CleanSessionsResult;
      expect(dry.groups).toEqual({
        archivable: [done.id],
        needsWrapUp: [dirty.id],
        undetermined: [unknown.id],
        superseded: [],
        orphanedPrs: [],
        pendingWork: [],
      });
    } finally {
      await h.cleanup();
    }
  });

  it("keeps sessions with open todos or a pending reminder out of clean", async () => {
    const h = setup(() => null, { store: true });
    try {
      const todo = await h.newSession("feat/p-todo");
      const reminded = await h.newSession("feat/p-reminder");
      const todos = h.kernel.services.get<TodoManager>("todos");
      const automations = h.kernel.services.get<AutomationService>("automations");
      const updates: SessionSummary[] = [];
      h.kernel.events.on<SessionSummary>("session.updated", (s) => {
        updates.push(s);
      });
      const lastUpdate = (id: string) => updates.filter((s) => s.id === id).at(-1);
      const clean = (params: Record<string, unknown>) =>
        h.router.dispatch("session.clean", params) as Promise<CleanSessionsResult>;

      const [item] = await todos.addItem(todo.id, "watch the release");
      const reminder = await automations.createReminder({
        sessionId: reminded.id,
        prompt: "check the release",
        at: new Date(Date.now() + 86_400_000).toISOString(),
      });
      expect(lastUpdate(todo.id)?.pendingWork).toEqual({ openTodos: 1, reminder: false });
      expect(lastUpdate(reminded.id)?.pendingWork).toEqual({ openTodos: 0, reminder: true });

      const dry = await clean({ dryRun: true });
      expect(dry.sessionIds).toEqual([]);
      expect([...dry.groups!.pendingWork].sort()).toEqual([todo.id, reminded.id].sort());
      expect(dry.skippedUndelivered).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: todo.id,
            reasons: ["1 unfinished todo item(s)"],
          }),
          expect.objectContaining({ sessionId: reminded.id, reasons: ["pending reminder"] }),
        ]),
      );
      expect((await clean({})).cleanedCount).toBe(0);
      expect((await clean({ mode: "dispose" })).cleanedCount).toBe(0);

      // The open todo count survives a Core restart.
      const kernel2 = createKernel();
      kernel2.services.register("store", h.store!, "test");
      const restarted = new SessionService(kernel2);
      await restarted.hydrateFromStore();
      expect(restarted.getSession(todo.id)?.pendingWork).toEqual({
        openTodos: 1,
        reminder: false,
      });
      await restarted.disposeAll();

      await todos.updateItem(todo.id, item!.id, { status: "done" });
      await automations.remove(reminder.id);
      expect(lastUpdate(todo.id)?.pendingWork).toBeUndefined();
      expect(lastUpdate(reminded.id)?.pendingWork).toBeUndefined();
      const after = await clean({ dryRun: true });
      expect([...after.groups!.archivable].sort()).toEqual([todo.id, reminded.id].sort());
    } finally {
      await h.cleanup();
    }
  });

  it("archive refuses undelivered work unless forced; clean skips it with reasons", async () => {
    const h = setup(() => null);
    try {
      const dirty = await h.newSession("feat/dirty");
      fs.writeFileSync(path.join(dirty.path, "e.txt"), "x\n");
      const clean = await h.newSession("feat/clean");

      await expect(
        h.router.dispatch("session.archive", { sessionId: dirty.id }),
      ).rejects.toMatchObject({ code: "SESSION_UNDELIVERED" });

      const dry = (await h.router.dispatch("session.clean", {
        dryRun: true,
      })) as CleanSessionsResult;
      expect(dry.sessionIds).toEqual([clean.id]);
      expect(dry.skippedUndelivered).toEqual([
        expect.objectContaining({ sessionId: dirty.id, state: "uncommitted" }),
      ]);

      const all = (await h.router.dispatch("session.clean", {
        dryRun: true,
        includeUndelivered: true,
      })) as CleanSessionsResult;
      expect([...all.sessionIds].sort()).toEqual([dirty.id, clean.id].sort());

      await h.router.dispatch("session.archive", { sessionId: dirty.id, force: true });
      expect(h.sessions.getSession(dirty.id)?.archived).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("treats legacy sessions without write tracking as read-only", async () => {
    const h = setup(() => null);
    try {
      const wt = await h.newSession("feat/legacy");
      const legacy = await h.sessions.createSession({
        cwd: wt.path,
        model: { provider: "stub", id: "m" },
      });
      fs.writeFileSync(path.join(wt.path, "l.txt"), "x\n");
      const d = await h.delivery(legacy.id);
      expect(d.state).toBe("none");
      expect(d.archivable).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("does not count finished subagents or archived sessions as sharers", async () => {
    const h = setup(() => null);
    try {
      const a = await h.newSession("feat/sharers");
      const other = await h.sessions.createSession({
        cwd: a.path,
        model: { provider: "stub", id: "m" },
      });
      const child = await h.sessions.createSession({
        cwd: a.path,
        model: { provider: "stub", id: "m" },
        metadata: { parentSessionId: other.id },
      });
      nextPromptEvents.push({ type: "file.changed", path: "c.txt" });
      await h.sessions.prompt(child.id, { text: "write" });
      const archivedWriter = await h.sessions.createSession({
        cwd: a.path,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({ type: "file.changed", path: "w.txt" });
      await h.sessions.prompt(archivedWriter.id, { text: "write" });
      await h.router.dispatch("session.archive", {
        sessionId: archivedWriter.id,
        force: true,
      });
      fs.writeFileSync(path.join(a.path, "s.txt"), "x\n");
      const d = await h.delivery(a.id);
      expect(d.state).toBe("uncommitted");
      expect(d.foreignChanges).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it("merged PR wins over a dirty checkout", async () => {
    const h = setup(() => mergedPr);
    try {
      const s = await h.newSession("feat/merged-dirty");
      h.commit(s.path, "md.txt");
      git(s.path, ["push", "-u", "origin", "feat/merged-dirty"]);
      fs.writeFileSync(path.join(s.path, "leftover.txt"), "x\n");
      const d = await h.delivery(s.id);
      expect(d.state).toBe("delivered");
      expect(d.archivable).toBe(true);
      expect(d.pr?.state).toBe("merged");
    } finally {
      await h.cleanup();
    }
  });

  it("groups superseded / orphaned PR sessions, honours the allowlist and undo", async () => {
    const h = setup(() => null);
    try {
      const pushed = async (branch: string) => {
        const s = await h.newSession(branch);
        h.commit(s.path, `${branch.replace("/", "-")}.txt`);
        git(s.path, ["push", "-u", "origin", branch]);
        return s;
      };
      const realNow = Date.now.bind(Date);
      let monotonicOffset = 0;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
        monotonicOffset += 1;
        return realNow() + monotonicOffset;
      });
      let older: { id: string; path: string };
      let newer: { id: string; path: string };
      let orphan: { id: string; path: string };
      try {
        older = await pushed("feat/old");
        newer = await pushed("feat/new");
        orphan = await pushed("feat/orphan");
      } finally {
        nowSpy.mockRestore();
      }
      await h.sessions.updateSession(older.id, { metadata: { issueNumbers: [75] } });
      await h.sessions.updateSession(newer.id, { metadata: { issueNumbers: [75] } });
      await h.sessions.updateSession(orphan.id, {
        metadata: { pullRequest: { url: "https://example.com/pr/9", state: "open" } },
      });

      const dry = (await h.router.dispatch("session.clean", {
        dryRun: true,
      })) as CleanSessionsResult;
      expect(dry.groups).toEqual({
        archivable: [],
        needsWrapUp: [newer.id],
        undetermined: [],
        superseded: [older.id],
        orphanedPrs: [orphan.id],
        pendingWork: [],
      });

      const scoped = (await h.router.dispatch("session.clean", {
        dryRun: true,
        sessionIds: [older.id],
      })) as CleanSessionsResult;
      expect(scoped.sessionIds).toEqual([older.id]);
      expect(scoped.groups?.superseded).toEqual([older.id]);
      expect(scoped.groups?.needsWrapUp).toEqual([]);

      const done = (await h.router.dispatch("session.clean", {
        sessionIds: [older.id, orphan.id, newer.id],
      })) as CleanSessionsResult;
      expect([...(done.archivedSessionIds ?? [])].sort()).toEqual(
        [older.id, orphan.id].sort(),
      );
      expect(done.archivedCounts).toEqual({
        archivable: 0,
        superseded: 1,
        orphanedPrs: 1,
      });
      expect(h.sessions.getSession(newer.id)?.archived).toBeFalsy();

      const undo = (await h.router.dispatch("session.unarchiveMany", {
        sessionIds: [older.id, orphan.id, "missing-session"],
      })) as { restoredCount: number; failedCount: number; failed: { sessionId: string }[] };
      expect(undo.restoredCount).toBe(2);
      expect(undo.failedCount).toBe(1);
      expect(undo.failed[0]?.sessionId).toBe("missing-session");
      expect(h.sessions.getSession(older.id)?.archived).toBeFalsy();
      expect(h.sessions.getSession(orphan.id)?.archived).toBeFalsy();
    } finally {
      await h.cleanup();
    }
  });

  it("does not match non-PR provider issue numbers to repository PRs during session.clean", async () => {
    const h = setup(() => null);
    try {
      const nonPrProvider: IssueProvider = {
        id: "tracker",
        label: "Tracker",
        capabilities: {
          create: false,
          edit: false,
          comment: false,
          dependencies: false,
          claim: "local",
          delivery: "git",
        },
        detect: async () => true,
        list: async () => [],
        get: async (_scope, key) => ({
          id: `tracker:${key}`,
          ref: { providerId: "tracker", key },
          title: "Tracker issue",
          body: "",
          status: "ready",
          labels: [],
          blockedBy: [],
          updatedAt: "2026-01-01T00:00:00Z",
          comments: [],
        }),
      };
      h.kernel.contributions.add(ISSUE_PROVIDER_POINT, nonPrProvider, "tracker-plugin");

      const prSession = await h.newSession("feat/pr-42");
      h.commit(prSession.path, "pr42.txt");
      git(prSession.path, ["push", "-u", "origin", "feat/pr-42"]);
      await h.sessions.updateSession(prSession.id, {
        metadata: {
          pullRequest: {
            url: "https://example.com/pr/42",
            state: "open",
            issueNumbers: [42],
          },
        },
      });
      const otherProviderSession = await h.newSession("feat/tracker-42");
      h.commit(otherProviderSession.path, "tracker42.txt");
      git(otherProviderSession.path, ["push", "-u", "origin", "feat/tracker-42"]);
      await h.sessions.updateSession(otherProviderSession.id, {
        metadata: {
          issueId: "tracker:acme/demo#42",
          issueProviderId: "tracker",
          issueKey: "acme/demo#42",
          issueNumbers: [42],
        },
      });

      const dry = (await h.router.dispatch("session.clean", {
        dryRun: true,
      })) as CleanSessionsResult;
      expect(dry.groups?.orphanedPrs).toContain(prSession.id);
      expect(dry.groups?.superseded).not.toContain(prSession.id);
    } finally {
      await h.cleanup();
    }
  });

  const reportOutcome = (h: ReturnType<typeof setup>, id: string, state: "done" | "can_close") =>
    h.sessions.setSessionOutcome(id, {
      state,
      summary: "finished",
      source: "reported",
      updatedAt: Date.now(),
    });

  /** A session with a pushed branch, automatic archiving on, and an open PR to flip. */
  async function setupAutoArchive(branch: string, options?: { readonly store?: boolean }) {
    let pr: PrResult = openPr;
    const h = setup(() => pr, options);
    const s = await h.newSession(branch);
    h.commit(s.path, "auto.txt");
    git(s.path, ["push", "-u", "origin", branch]);
    await h.router.dispatch("config.set", {
      key: "session.delivery.autoArchiveOnMerged",
      value: true,
    });
    expect((await h.delivery(s.id)).state).toBe("pr_open");
    return {
      ...h,
      s,
      merge: async () => {
        pr = mergedPr;
        expect((await h.delivery(s.id)).state).toBe("delivered");
      },
      archived: () => h.sessions.getSession(s.id)?.archived === true,
      untilArchived: () => h.waitForSession(s.id, (summary) => summary?.archived === true),
    };
  }

  /** Long enough for an archive that was wrongly started to finish. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  for (const first of ["merge", "outcome"] as const) {
    it(`auto-archives only with a merged PR and can_close (${first} first)`, async () => {
      const h = await setupAutoArchive(`feat/auto-${first}`);
      try {
        const steps = [() => h.merge(), async () => reportOutcome(h, h.s.id, "can_close")];
        if (first === "outcome") steps.reverse();
        await steps[0]!();
        await settle();
        expect(h.archived()).toBe(false);
        await steps[1]!();
        await h.untilArchived();
      } finally {
        await h.cleanup();
      }
    });
  }

  it("does not auto-archive a done, pinned or opted-out session", async () => {
    const h = await setupAutoArchive("feat/auto-no");
    try {
      await h.merge();
      reportOutcome(h, h.s.id, "done");
      await settle();
      expect(h.archived()).toBe(false);

      await h.sessions.updateSession(h.s.id, { pinned: true });
      reportOutcome(h, h.s.id, "can_close");
      await settle();
      expect(h.archived()).toBe(false);

      await h.sessions.updateSession(h.s.id, { pinned: false });
      await h.router.dispatch("config.unset", { key: "session.delivery.autoArchiveOnMerged" });
      reportOutcome(h, h.s.id, "can_close");
      await settle();
      expect(h.archived()).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  for (const blocker of ["agent", "job", "queue", "question", "approval"] as const) {
    it(`auto-archive waits for a pending ${blocker}`, async () => {
      const h = await setupAutoArchive(`feat/auto-${blocker}`);
      try {
        const internals = h.sessions as unknown as {
          sessions: Map<
            string,
            { queuedPrompts: unknown[]; pendingAsks: Set<string>; pendingApprovals: Set<string> }
          >;
          countActiveSubagents(id: string): number;
          countRunningBashJobs(id: string): number;
        };
        const managed = internals.sessions.get(h.s.id)!;
        let active = 1;
        if (blocker === "agent" || blocker === "job") {
          vi.spyOn(
            internals,
            blocker === "agent" ? "countActiveSubagents" : "countRunningBashJobs",
          ).mockImplementation(() => active);
        } else if (blocker === "queue") {
          managed.queuedPrompts.push({ id: "q", text: "next", createdAt: Date.now() });
        } else {
          (blocker === "question" ? managed.pendingAsks : managed.pendingApprovals).add("p");
        }
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        reportOutcome(h, h.s.id, "can_close");
        await h.merge();
        await vi.advanceTimersByTimeAsync(31_000);
        expect(h.archived()).toBe(false);

        active = 0;
        managed.queuedPrompts.length = 0;
        managed.pendingAsks.clear();
        managed.pendingApprovals.clear();
        await vi.advanceTimersByTimeAsync(31_000);
        vi.useRealTimers();
        await h.untilArchived();
      } finally {
        vi.useRealTimers();
        await h.cleanup();
      }
    });
  }

  type AutoArchiveInternals = {
    readonly autoArchiveTimers: Map<string, unknown>;
    countRunningBashJobs(id: string): number;
  };

  /** Restarts Core with the given signals persisted; a running job kept the session open. */
  async function setupAutoArchiveRestart(
    branch: string,
    signals: readonly ("merge" | "outcome")[],
    patch?: Record<string, unknown>,
  ) {
    const h = await setupAutoArchive(branch, { store: true });
    const before = h.sessions as unknown as AutoArchiveInternals;
    vi.spyOn(before, "countRunningBashJobs").mockReturnValue(1);
    if (signals.includes("merge")) await h.merge();
    if (signals.includes("outcome")) reportOutcome(h, h.s.id, "can_close");
    await h.cleanup();
    const store = h.store!;
    const key = (await store.kv.list("")).find((k) => k === `session:${h.s.id}`)!;
    if (patch) await store.kv.set(key, { ...(await store.kv.get<object>(key)), ...patch });

    const restarted = setup(
      () => (signals.includes("merge") ? mergedPr : openPr),
      { restartOf: { ...h, store } },
    );
    await restarted.sessions.hydrateFromStore();
    await restarted.router.waitForHydration();
    const summary = restarted.sessions.getSession(h.s.id);
    expect(summary).toBeDefined();
    expect(summary?.archived).not.toBe(true);
    expect(summary?.delivery?.pr?.state).toBe(signals.includes("merge") ? "merged" : "open");
    expect(summary?.outcome?.state).toBe(signals.includes("outcome") ? "can_close" : undefined);
    return {
      ...restarted,
      id: h.s.id,
      internals: restarted.sessions as unknown as AutoArchiveInternals,
      archived: () => restarted.sessions.getSession(h.s.id)?.archived === true,
    };
  }

  it("auto-archives a restored session once its blocker is gone", async () => {
    const h = await setupAutoArchiveRestart("feat/auto-restart", ["merge", "outcome"], {
      // Saved while an agent was running; that agent is gone after the restart.
      activity: { state: "waiting_agents", detail: "1", since: 1, lastEventAt: 1 },
    });
    try {
      let active = 1;
      vi.spyOn(h.internals, "countRunningBashJobs").mockImplementation(() => active);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      h.sessions.triggerAutoResume();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(h.archived()).toBe(false);

      active = 0;
      await vi.advanceTimersByTimeAsync(31_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(h.archived()).toBe(true), { timeout: 5_000 });
    } finally {
      vi.useRealTimers();
      await h.cleanup();
    }
  });

  for (const signal of ["merge", "outcome"] as const) {
    it(`does not auto-archive a restored session with only the ${signal} signal`, async () => {
      const h = await setupAutoArchiveRestart(`feat/auto-restart-${signal}`, [signal]);
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        h.sessions.triggerAutoResume();
        expect(h.internals.autoArchiveTimers.size).toBe(0);
        await vi.advanceTimersByTimeAsync(31_000);
        vi.useRealTimers();
        await settle();
        expect(h.archived()).toBe(false);
      } finally {
        vi.useRealTimers();
        await h.cleanup();
      }
    });
  }

  for (const pending of ["resume", "queue"] as const) {
    it(`does not auto-archive a restored session while its ${pending} is starting`, async () => {
      const h = await setupAutoArchiveRestart(
        `feat/auto-restart-${pending}`,
        ["merge", "outcome"],
        pending === "resume"
          ? { status: "running" }
          : { queuedPrompts: [{ id: "q", text: "next", createdAt: Date.now() }] },
      );
      const gate = makeGate();
      try {
        const internals = h.sessions as unknown as {
          ensureSessionModel(id: string): Promise<unknown>;
        };
        const start =
          pending === "resume"
            ? vi
                .spyOn(h.sessions, "continueSession")
                .mockImplementation(async (sessionId) => {
                  await gate.promise;
                  return { ok: true, sessionId, turn: Promise.resolve() };
                })
            : vi
                .spyOn(internals, "ensureSessionModel")
                .mockImplementation(() => gate.promise);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        expect(h.sessions.triggerAutoResume()).toEqual(pending === "resume" ? [h.id] : []);
        expect(start).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(62_000);
        vi.useRealTimers();
        await settle();
        expect(h.archived()).toBe(false);
      } finally {
        vi.useRealTimers();
        gate.resolve();
        await h.cleanup();
      }
    });
  }

  for (const end of ["dispose", "archive", "shutdown"] as const) {
    it(`${end} clears the timer of a session waiting for auto-archive`, async () => {
      const h = await setupAutoArchive(`feat/auto-timer-${end}`);
      try {
        const internals = h.sessions as unknown as AutoArchiveInternals;
        vi.spyOn(internals, "countRunningBashJobs").mockReturnValue(1);
        await h.merge();
        reportOutcome(h, h.s.id, "can_close");
        expect(internals.autoArchiveTimers.has(h.s.id)).toBe(true);

        if (end === "dispose") await h.sessions.disposeSession(h.s.id);
        else if (end === "archive") await h.sessions.archiveSession(h.s.id, { force: true });
        else await h.sessions.disposeAll();
        expect(internals.autoArchiveTimers.size).toBe(0);
      } finally {
        await h.cleanup();
      }
    });
  }

  it("checks again right before auto-archiving", async () => {
    const h = await setupAutoArchive("feat/auto-recheck");
    try {
      await h.merge();
      const inspect = h.sessions.inspectSessionDelivery.bind(h.sessions);
      let inspected = false;
      vi.spyOn(h.sessions, "inspectSessionDelivery").mockImplementation(async (...args) => {
        const delivery = await inspect(...args);
        // The user writes again while the delivery check is running.
        await h.sessions.prompt(h.s.id, { text: "one more thing" });
        inspected = true;
        return delivery;
      });
      reportOutcome(h, h.s.id, "can_close");
      await vi.waitFor(() => expect(inspected).toBe(true));
      await settle();
      expect(h.archived()).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it("automatic archive waits for running subagents, and a new user message cancels it", async () => {
    const h = setup(() => null);
    const settleMs = 31_000;
    try {
      const s = await h.newSession("feat/wait");
      const internals = h.sessions as unknown as {
        sessions: Map<string, unknown>;
        countActiveSubagents(id: string): number;
        refreshActivity(managed: unknown): void;
      };
      let active = 1;
      vi.spyOn(internals, "countActiveSubagents").mockImplementation((id) =>
        id === s.id ? active : 0,
      );
      const setActive = (n: number) => {
        active = n;
        internals.refreshActivity(internals.sessions.get(s.id));
      };
      const archived = () => h.sessions.getSession(s.id)?.archived === true;
      const requestArchive = () =>
        h.sessions.archiveSession(s.id, { force: true, whenSettled: true });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      setActive(1);
      await requestArchive();
      await vi.advanceTimersByTimeAsync(settleMs);
      expect(archived()).toBe(false);

      await h.sessions.prompt(s.id, { text: "one more thing" });
      setActive(0);
      await vi.advanceTimersByTimeAsync(settleMs);
      expect(archived()).toBe(false);

      setActive(1);
      await requestArchive();
      await vi.advanceTimersByTimeAsync(settleMs);
      expect(archived()).toBe(false);
      // Ends without an activity event, as when only a nested subagent was running.
      active = 0;
      await vi.advanceTimersByTimeAsync(settleMs);
      vi.useRealTimers();
      await h.waitForSession(s.id, (summary) => summary?.archived === true);
    } finally {
      vi.useRealTimers();
      await h.cleanup();
    }
  });

  it("per-session requirement overrides the project rule", async () => {
    const h = setup(() => null);
    try {
      const s = await h.newSession("feat/req");
      h.commit(s.path, "f.txt");
      git(s.path, ["push", "-u", "origin", "feat/req"]);
      expect((await h.delivery(s.id)).archivable).toBe(false);

      const pushed = (await h.router.dispatch("session.delivery.set", {
        sessionId: s.id,
        requires: "pushed",
      })) as SessionDeliveryStatus;
      expect(pushed.requires).toBe("pushed");
      expect(pushed.archivable).toBe(true);

      fs.writeFileSync(path.join(s.path, "g.txt"), "x\n");
      expect((await h.delivery(s.id)).archivable).toBe(false);

      const none = (await h.router.dispatch("session.delivery.set", {
        sessionId: s.id,
        requires: "none",
      })) as SessionDeliveryStatus;
      expect(none.archivable).toBe(true);

      const reset = (await h.router.dispatch("session.delivery.set", {
        sessionId: s.id,
        requires: "default",
      })) as SessionDeliveryStatus;
      expect(reset.requires).toBeUndefined();
      expect(reset.archivable).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it("keeps relative write events from a removed worktree off the fallback main checkout", async () => {
    const h = setup(() => null, { store: true });
    try {
      const created = await h.sessions.createSession({
        cwd: h.repoDir,
        worktree: true,
        worktreeBranch: "fix/replay-737",
        model: { provider: "stub", id: "m" },
      });
      const wtPath = created.worktree?.path;
      expect(wtPath).toBeTruthy();
      nextPromptEvents.push(
        { type: "file.changed", path: "same.txt" },
        {
          type: "tool.start",
          id: "w-opaque",
          name: "bash",
          input: { command: "echo x > opaque.txt" },
        },
      );
      await h.sessions.prompt(created.id, { text: "write in worktree" });

      const rows = await h.store!.events.read<SessionRuntimeEventPayload>({
        streamId: created.id,
        type: SESSION_EVENT_TOPIC,
      });
      const writePayloads = rows
        .map((row) => row.payload)
        .filter((payload) => {
          const event = payload.event;
          if (event.type === "file.changed") return true;
          return event.type === "tool.start" && event.name === "bash";
        });
      expect(writePayloads.length).toBeGreaterThanOrEqual(2);
      for (const payload of writePayloads) {
        expect(payload.cwd).toBe(wtPath);
      }

      git(h.repoDir, ["worktree", "remove", "--force", wtPath!]);
      await h.sessions.disposeAll();

      const kernel2 = createKernel();
      kernel2.services.register("mira.config.store", h.configStore, "test");
      kernel2.services.register("store", h.store!, "test");
      kernel2.services.register("runtime", stubRuntime(), "test");
      const gitService2 = new GitService(h.configStore);
      kernel2.services.register("git", gitService2, "test");
      const sessions2 = new SessionService(kernel2);
      await sessions2.hydrateFromStore();

      const restored = sessions2.getSession(created.id);
      expect(restored?.cwd).toBeTruthy();
      expect(restored?.worktree?.path).toBeUndefined();

      fs.writeFileSync(path.join(h.repoDir, "same.txt"), "main\n");
      fs.writeFileSync(path.join(h.repoDir, "opaque.txt"), "main\n");
      const delivery = await sessions2.inspectSessionDelivery(created.id);
      expect(delivery.state).toBe("none");
      expect(delivery.archivable).toBe(true);
      expect(delivery.uncommittedFiles).toBeUndefined();
      expect(delivery.foreignChanges).toEqual({
        count: 2,
        files: ["opaque.txt", "same.txt"],
      });
      await sessions2.disposeAll();
    } finally {
      await h.cleanup();
    }
  });

  it("degrades legacy relative write events without cwd after worktree removal", async () => {
    const h = setup(() => null, { store: true });
    try {
      const created = await h.sessions.createSession({
        cwd: h.repoDir,
        worktree: true,
        worktreeBranch: "fix/legacy-replay-737",
        model: { provider: "stub", id: "m" },
      });
      const wtPath = created.worktree?.path;
      expect(wtPath).toBeTruthy();
      nextPromptEvents.push(
        { type: "file.changed", path: "same.txt" },
        {
          type: "tool.start",
          id: "w-opaque",
          name: "bash",
          input: { command: "echo x > opaque.txt" },
        },
      );
      await h.sessions.prompt(created.id, { text: "write in worktree" });

      // Simulate events persisted before the store recorded the event-time cwd.
      h.store!.stripEventPayloadField(created.id, SESSION_EVENT_TOPIC, "cwd");

      git(h.repoDir, ["worktree", "remove", "--force", wtPath!]);
      await h.sessions.disposeAll();

      const kernel2 = createKernel();
      kernel2.services.register("mira.config.store", h.configStore, "test");
      kernel2.services.register("store", h.store!, "test");
      kernel2.services.register("runtime", stubRuntime(), "test");
      const gitService2 = new GitService(h.configStore);
      kernel2.services.register("git", gitService2, "test");
      const sessions2 = new SessionService(kernel2);
      await sessions2.hydrateFromStore();

      fs.writeFileSync(path.join(h.repoDir, "same.txt"), "main\n");
      fs.writeFileSync(path.join(h.repoDir, "opaque.txt"), "main\n");
      const delivery = await sessions2.inspectSessionDelivery(created.id);
      expect(delivery.state).toBe("none");
      expect(delivery.archivable).toBe(true);
      expect(delivery.uncommittedFiles).toBeUndefined();
      expect(delivery.foreignChanges).toEqual({
        count: 2,
        files: ["opaque.txt", "same.txt"],
      });
      await sessions2.disposeAll();
    } finally {
      await h.cleanup();
    }
  });

  it("keeps relative write events in a still-bound worktree attributed after reload", async () => {
    const h = setup(() => null, { store: true });
    try {
      const created = await h.sessions.createSession({
        cwd: h.repoDir,
        worktree: true,
        worktreeBranch: "fix/keep-replay-737",
        model: { provider: "stub", id: "m" },
      });
      const wtPath = created.worktree?.path!;
      nextPromptEvents.push({ type: "file.changed", path: "wt-own.txt" });
      await h.sessions.prompt(created.id, { text: "write in worktree" });
      await h.sessions.disposeAll();

      const kernel2 = createKernel();
      kernel2.services.register("mira.config.store", h.configStore, "test");
      kernel2.services.register("store", h.store!, "test");
      kernel2.services.register("runtime", stubRuntime(), "test");
      const gitService2 = new GitService(h.configStore);
      kernel2.services.register("git", gitService2, "test");
      const sessions2 = new SessionService(kernel2);
      await sessions2.hydrateFromStore();

      fs.writeFileSync(path.join(wtPath, "wt-own.txt"), "mine\n");
      const delivery = await sessions2.inspectSessionDelivery(created.id);
      expect(delivery.state).toBe("uncommitted");
      expect(delivery.archivable).toBe(false);
      expect(delivery.uncommittedFiles).toEqual(["wt-own.txt"]);
      await sessions2.disposeAll();
    } finally {
      await h.cleanup();
    }
  });

  it("does not let opaque shell writes in an isolated subagent worktree contaminate the shared main checkout", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      const childWt = (await h.router.dispatch("git.worktree.create", {
        cwd: h.repoDir,
        branch: "feat/child-opaque",
      })) as { path: string };
      const child = await h.sessions.createSession({
        cwd: childWt.path,
        metadata: { parentSessionId: root.id },
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "tool.start",
        id: "w-child",
        name: "bash",
        input: { command: "echo x > x" },
      });
      await h.sessions.prompt(child.id, { text: "work in child worktree" });

      // Someone else leaves a dirty file in the shared main checkout.
      fs.writeFileSync(path.join(h.repoDir, "foreign.txt"), "other task\n");

      const d = await h.delivery(root.id);
      expect(d.state).toBe("none");
      expect(d.archivable).toBe(true);
      expect(d.uncommittedFiles).toBeUndefined();
      expect(d.foreignChanges).toEqual({ count: 1, files: ["foreign.txt"] });
    } finally {
      await h.cleanup();
    }
  });

  it("keeps pre-existing foreign dirty files foreign when a shared checkout shell command changes nothing", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      // Another session or the user leaves a dirty file in the shared checkout.
      fs.writeFileSync(path.join(h.repoDir, "foreign.txt"), "other task\n");
      nextPromptEvents.push(
        {
          type: "tool.start",
          id: "t-unrelated",
          name: "bash",
          input: { command: "rm -f /tmp/mira-delivery-noop-723" },
        },
        { type: "tool.end", id: "t-unrelated", output: {} },
      );
      await h.sessions.prompt(root.id, { text: "unrelated shell command" });

      const foreign = await h.delivery(root.id);
      expect(foreign.shared).toBe(true);
      expect(foreign.state).toBe("none");
      expect(foreign.archivable).toBe(true);
      expect(foreign.uncommittedFiles).toBeUndefined();
      expect(foreign.foreignChanges).toEqual({ count: 1, files: ["foreign.txt"] });

      // A file this session explicitly wrote and left uncommitted still blocks.
      nextPromptEvents.push({
        type: "file.changed",
        path: "own.txt",
      });
      await h.sessions.prompt(root.id, { text: "edit main directly" });
      fs.writeFileSync(path.join(h.repoDir, "own.txt"), "mine\n");
      const explicitDirty = await h.delivery(root.id);
      expect(explicitDirty.state).toBe("uncommitted");
      expect(explicitDirty.archivable).toBe(false);
      expect(explicitDirty.uncommittedFiles).toEqual(["own.txt"]);
      expect(explicitDirty.foreignChanges).toEqual({ count: 1, files: ["foreign.txt"] });
      await expect(
        h.router.dispatch("session.archive", { sessionId: root.id }),
      ).rejects.toMatchObject({ code: "SESSION_UNDELIVERED" });
    } finally {
      await h.cleanup();
    }
  });

  it("keeps the event loop responsive and resolves tool.end that arrives before its pre-snapshot completes", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      fs.writeFileSync(path.join(h.repoDir, "foreign.txt"), "other task\n");
      let snapshotCalls = 0;
      const gates: TestGate[] = [];
      const callWaiters = new Map<number, () => void>();
      const waitForSnapshotCall = (n: number): Promise<void> => {
        if (snapshotCalls >= n) return Promise.resolve();
        const gate = makeGate();
        callWaiters.set(n, gate.resolve);
        return gate.promise;
      };
      h.gitService.dirtyFilesSnapshot = async (cwd) => {
        snapshotCalls += 1;
        const snapshot = dirtySnapshotAtCall(cwd);
        callWaiters.get(snapshotCalls)?.();
        callWaiters.delete(snapshotCalls);
        const gate = makeGate();
        gates.push(gate);
        await gate.promise;
        return snapshot;
      };
      let wrote = false;
      nextPromptEvents.push(
        {
          type: "tool.start",
          id: "t-async",
          name: "bash",
          input: { command: "echo mine > async.txt" },
        },
        () => {
          wrote = true;
          fs.writeFileSync(path.join(h.repoDir, "async.txt"), "mine\n");
        },
        { type: "tool.end", id: "t-async", output: {} },
      );
      const promptPromise = h.sessions.prompt(root.id, { text: "write via shell" });
      await waitForSnapshotCall(1);
      // The event loop keeps turning while the pre-snapshot is pending, and the
      // push-based runtime delivers the command's end without waiting for it.
      const tick = makeGate();
      setImmediate(tick.resolve);
      await tick.promise;
      expect(wrote).toBe(true);
      expect(snapshotCalls).toBe(1);
      gates[0]!.resolve();

      await waitForSnapshotCall(2);
      gates[1]!.resolve();
      await promptPromise;

      expect(snapshotCalls).toBe(2);
      const dirty = await h.delivery(root.id);
      expect(dirty.state).toBe("uncommitted");
      expect(dirty.uncommittedFiles).toEqual(["async.txt"]);
      expect(dirty.foreignChanges).toEqual({ count: 1, files: ["foreign.txt"] });
    } finally {
      await h.cleanup();
    }
  });

  it("attributes concurrent opaque shell writes in one turn without serializing their snapshots", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      fs.writeFileSync(path.join(h.repoDir, "foreign.txt"), "other task\n");
      let snapshotCalls = 0;
      h.gitService.dirtyFilesSnapshot = async (cwd) => {
        snapshotCalls += 1;
        // Capture at call time (before the command writes), then yield like real git.
        const snapshot = dirtySnapshotAtCall(cwd);
        await Promise.resolve();
        return snapshot;
      };
      nextPromptEvents.push(
        {
          type: "tool.start",
          id: "t-a",
          name: "bash",
          input: { command: "echo a > a.txt" },
        },
        {
          type: "tool.start",
          id: "t-b",
          name: "bash",
          input: { command: "echo b > b.txt" },
        },
        () => fs.writeFileSync(path.join(h.repoDir, "a.txt"), "a\n"),
        () => fs.writeFileSync(path.join(h.repoDir, "b.txt"), "b\n"),
        { type: "tool.end", id: "t-a", output: {} },
        { type: "tool.end", id: "t-b", output: {} },
      );
      await h.sessions.prompt(root.id, { text: "two concurrent shell writes" });

      expect(snapshotCalls).toBe(4);
      const dirty = await h.delivery(root.id);
      expect(dirty.state).toBe("uncommitted");
      expect([...(dirty.uncommittedFiles ?? [])].sort()).toEqual(["a.txt", "b.txt"]);
      expect(dirty.foreignChanges).toEqual({ count: 1, files: ["foreign.txt"] });
    } finally {
      await h.cleanup();
    }
  });

  it("attributes files written by opaque shell commands in a shared checkout to this session", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      const snapshots = recordDirtySnapshots(h.sessions);
      nextPromptEvents.push(
        {
          type: "tool.start",
          id: "t-echo",
          name: "bash",
          input: { command: "echo mine > echo.txt" },
        },
        async () => {
          await Promise.all(snapshots);
          fs.writeFileSync(path.join(h.repoDir, "echo.txt"), "mine\n");
        },
        { type: "tool.end", id: "t-echo", output: {} },
        {
          type: "tool.start",
          id: "t-sed",
          name: "bash",
          input: { command: "sed -i 's/r/R/' README.md" },
        },
        async () => {
          await Promise.all(snapshots);
          fs.writeFileSync(path.join(h.repoDir, "README.md"), "# R\n");
        },
        { type: "tool.end", id: "t-sed", output: {} },
      );
      await h.sessions.prompt(root.id, { text: "write files in main checkout" });

      const dirty = await h.delivery(root.id);
      expect(dirty.state).toBe("uncommitted");
      expect(dirty.archivable).toBe(false);
      expect([...(dirty.uncommittedFiles ?? [])].sort()).toEqual([
        "README.md",
        "echo.txt",
      ]);
      await expect(
        h.router.dispatch("session.archive", { sessionId: root.id }),
      ).rejects.toMatchObject({ code: "SESSION_UNDELIVERED" });
    } finally {
      await h.cleanup();
    }
  });

  it("attributes a pre-existing dirty file modified by an opaque shell command to this session", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      fs.writeFileSync(path.join(h.repoDir, "shared.txt"), "before\n");
      const snapshots = recordDirtySnapshots(h.sessions);
      nextPromptEvents.push(
        {
          type: "tool.start",
          id: "t-modify",
          name: "bash",
          input: { command: "echo after > shared.txt" },
        },
        async () => {
          await Promise.all(snapshots);
          fs.writeFileSync(
            path.join(h.repoDir, "shared.txt"),
            "after with more content\n",
          );
        },
        { type: "tool.end", id: "t-modify", output: {} },
      );
      await h.sessions.prompt(root.id, { text: "modify existing dirty file" });

      const dirty = await h.delivery(root.id);
      expect(dirty.state).toBe("uncommitted");
      expect(dirty.archivable).toBe(false);
      expect(dirty.uncommittedFiles).toEqual(["shared.txt"]);
      expect(dirty.foreignChanges).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  it("conservatively owns foreign dirty files for unresolved opaque writes and restores merged-PR delivery", async () => {
    const h = setup(() => null);
    try {
      const root = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      // Legacy/backfilled opaque write with no before/after snapshot (tool never ended).
      nextPromptEvents.push({
        type: "tool.start",
        id: "w-legacy",
        name: "bash",
        input: { command: "echo x > x" },
      });
      await h.sessions.prompt(root.id, { text: "cleanup" });

      fs.writeFileSync(path.join(h.repoDir, "other.txt"), "dirty\n");
      const before = await h.delivery(root.id);
      expect(before.state).toBe("uncommitted");
      expect(before.archivable).toBe(false);

      await h.sessions.updateSession(root.id, {
        metadata: {
          pullRequest: {
            number: 2723,
            url: "https://github.com/example/repo/pull/2723",
            title: "fix: completed order",
            state: "merged",
          },
        },
      });
      await h.waitForSession(
        root.id,
        (summary) =>
          summary?.delivery?.state === "delivered" &&
          summary.delivery.archivable === true,
      );
      const after = h.sessions.getSession(root.id)?.delivery;
      expect(after?.pr).toMatchObject({ number: 2723, state: "merged" });
      expect(after?.foreignChanges).toEqual({ count: 1, files: ["other.txt"] });

      // Explicit writes to a dirty file in the shared checkout still block even if PR merged.
      nextPromptEvents.push({
        type: "file.changed",
        path: "own.txt",
      });
      await h.sessions.prompt(root.id, { text: "edit main directly" });
      fs.writeFileSync(path.join(h.repoDir, "own.txt"), "mine\n");
      const explicitDirty = await h.delivery(root.id);
      expect(explicitDirty.state).toBe("uncommitted");
      expect(explicitDirty.archivable).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it("refreshes stale uncommitted sibling sessions when a shared checkout becomes clean", async () => {
    const h = setup(() => null);
    try {
      const a = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      const b = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({ type: "file.changed", path: "sibling.txt" });
      await h.sessions.prompt(a.id, { text: "write sibling.txt" });

      fs.writeFileSync(path.join(h.repoDir, "sibling.txt"), "from a\n");
      const aDirty = await h.delivery(a.id);
      expect(aDirty.state).toBe("uncommitted");
      expect(aDirty.archivable).toBe(false);

      // Sibling session cleans up / commits the shared checkout and refreshes delivery.
      git(h.repoDir, ["add", "sibling.txt"]);
      git(h.repoDir, ["commit", "-m", "sibling"]);
      git(h.repoDir, ["push", "origin", "main"]);
      await h.delivery(b.id);

      await h.waitForSession(
        a.id,
        (summary) =>
          summary?.delivery?.state === "none" &&
          summary.delivery.archivable === true,
      );
    } finally {
      await h.cleanup();
    }
  });

  it("tracks open and merged metadata feature PRs on clean default-branch root sessions and ignores git worktree admin calls", async () => {
    const h = setup(() => null);
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      const childWt = (await h.router.dispatch("git.worktree.create", {
        cwd: h.repoDir,
        branch: "fix/2719-release-key-ref",
      })) as { path: string };
      const child = await h.sessions.createSession({
        cwd: childWt.path,
        metadata: { parentSessionId: lead.id },
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "tool.start",
        id: "tc-child-fix",
        name: "bash",
        input: { command: "echo ok > fix.txt" },
      });
      await h.sessions.prompt(child.id, { text: "implement in child worktree" });

      git(h.repoDir, ["worktree", "remove", "--force", childWt.path]);
      nextPromptEvents.push({
        type: "tool.start",
        id: "tc-wt-prune",
        name: "bash",
        input: { command: "git worktree prune" },
      });
      await h.sessions.prompt(lead.id, { text: "prune worktrees" });

      // `--delivery pr` session opens PR #2739 while root cwd is on default branch:
      // must report `pr_open` (`archivable: false`), NOT `none`, even with foreign dirty files.
      await h.sessions.updateSession(lead.id, {
        metadata: {
          pullRequest: {
            number: 2739,
            url: "https://github.com/acme/demo/pull/2739",
            title: "fix: release key ref",
            state: "open",
            branch: "fix/2719-release-key-ref",
          },
        },
      });
      fs.writeFileSync(path.join(h.repoDir, "foreign-main.yaml"), "dirty\n");

      const dOpen = await h.delivery(lead.id);
      expect(dOpen.state).toBe("pr_open");
      expect(dOpen.archivable).toBe(false);
      expect(dOpen.pr).toMatchObject({ number: 2739, state: "open" });
      expect(dOpen.foreignChanges).toEqual({
        count: 1,
        files: ["foreign-main.yaml"],
      });

      // Clean foreign file and mark PR #2739 merged -> transitions to `delivered` (`archivable: true`)
      fs.unlinkSync(path.join(h.repoDir, "foreign-main.yaml"));
      await h.sessions.updateSession(lead.id, {
        metadata: {
          pullRequest: {
            number: 2739,
            url: "https://github.com/acme/demo/pull/2739",
            title: "fix: release key ref",
            state: "merged",
            branch: "fix/2719-release-key-ref",
          },
        },
      });
      const dMerged = await h.delivery(lead.id);
      expect(dMerged.state).toBe("delivered");
      expect(dMerged.archivable).toBe(true);
      expect(dMerged.pr).toMatchObject({ number: 2739, state: "merged" });

      // If shared main checkout is later switched to an unpushed foreign branch while
      // another root session's tracked PR is open on `fix/2727-og-image`, report `pr_open`
      // for `fix/2727-og-image` instead of blaming the session for the foreign unpushed branch.
      git(h.repoDir, ["checkout", "-b", "feat/foreign-unpushed"]);
      fs.writeFileSync(path.join(h.repoDir, "foreign-commit.txt"), "unpushed\n");
      git(h.repoDir, ["add", "foreign-commit.txt"]);
      git(h.repoDir, ["commit", "-m", "foreign unpushed commit"]);
      await h.sessions.updateSession(lead.id, {
        metadata: {
          pullRequest: {
            number: 2753,
            url: "https://github.com/acme/demo/pull/2753",
            title: "fix: og image 404",
            state: "open",
            branch: "fix/2727-og-image",
          },
        },
      });
      const dSharedForeignBranch = await h.delivery(lead.id);
      expect(dSharedForeignBranch.state).toBe("pr_open");
      expect(dSharedForeignBranch.pr).toMatchObject({ number: 2753, state: "open" });
    } finally {
      await h.cleanup();
    }
  });

  it("leaves legacy relative writes unresolved when the bound worktree.path no longer exists", async () => {
    const h = setup(() => null, { store: true });
    try {
      const created = await h.sessions.createSession({
        cwd: h.repoDir,
        worktree: true,
        worktreeBranch: "fix/vanished-root-745",
        model: { provider: "stub", id: "m" },
      });
      const wtPath = created.worktree?.path;
      expect(wtPath).toBeTruthy();
      nextPromptEvents.push({ type: "file.changed", path: "same.txt" });
      await h.sessions.prompt(created.id, { text: "write in worktree" });
      // Legacy event without cwd; the worktree vanishes while the session still holds
      // `worktree.path` (a subdirectory cwd keeps it bound).
      h.store!.stripEventPayloadField(created.id, SESSION_EVENT_TOPIC, "cwd");
      git(h.repoDir, ["worktree", "remove", "--force", wtPath!]);

      const act = await h.sessions.activitySince(created.id, 0);
      expect(act.writtenPaths).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  it("scopes opaque events in activitySince to the session checkout root", async () => {
    const h = setup(() => null, { store: true });
    try {
      const lead = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      const childWt = (await h.router.dispatch("git.worktree.create", {
        cwd: h.repoDir,
        branch: "feat/child-opaque-745",
      })) as { path: string };
      const child = await h.sessions.createSession({
        cwd: childWt.path,
        metadata: { parentSessionId: lead.id },
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "tool.start",
        id: "w-child",
        name: "bash",
        input: { command: "echo x > x" },
      });
      await h.sessions.prompt(child.id, { text: "opaque write in child worktree" });

      expect((await h.sessions.activitySince(lead.id, 0)).opaque).toBe(false);
      expect((await h.sessions.activitySince(child.id, 0)).opaque).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it("matches a PR pushed under another branch name by HEAD commit only", async () => {
    let pr: SessionDeliveryPrInfo | null = null;
    const h = setup(() => pr);
    try {
      const s = await h.newSession("mira/agent-task-995");
      h.commit(s.path, "f.txt");
      git(s.path, ["push", "origin", "HEAD:fix/real-name-995"]);
      const headSha = git(s.path, ["rev-parse", "HEAD"]).toString().trim();

      expect((await h.delivery(s.id)).state).toBe("unpushed");

      pr = { ...openPr, headSha };
      expect(await h.delivery(s.id)).toMatchObject({ state: "pr_open", archivable: false });

      pr = { ...mergedPr, headSha };
      expect(await h.delivery(s.id)).toMatchObject({ state: "delivered", archivable: true });

      // New work after the merge is not part of the PR.
      h.commit(s.path, "later.txt");
      pr = null;
      expect((await h.delivery(s.id)).state).toBe("unpushed");
    } finally {
      await h.cleanup();
    }
  });

  it("does not attribute a foreign non-default branch PR to a shared-checkout session that only wrote unrelated files", async () => {
    const h = setup(() => openPr);
    try {
      const s = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "file.changed",
        path: "temp/draft.md",
      });
      await h.sessions.prompt(s.id, { text: "write draft on default branch" });

      // Another workflow switches the shared main checkout to an unrelated feature branch with an open PR.
      git(h.repoDir, ["checkout", "-b", "feat/foreign-open-pr"]);
      h.commit(h.repoDir, "other.txt");
      git(h.repoDir, ["push", "-u", "origin", "feat/foreign-open-pr"]);
      fs.writeFileSync(path.join(h.repoDir, "foreign-untracked.txt"), "noise\n");

      const dForeign = await h.delivery(s.id);
      expect(dForeign.shared).toBe(true);
      expect(dForeign.state).toBe("none");
      expect(dForeign.archivable).toBe(true);
      expect(dForeign.pr).toBeUndefined();
      expect(dForeign.foreignChanges).toEqual({
        count: 1,
        files: ["foreign-untracked.txt"],
      });

      // When the session wrote a file that actually changed on this branch, attribute the branch PR.
      fs.unlinkSync(path.join(h.repoDir, "foreign-untracked.txt"));
      nextPromptEvents.push({
        type: "file.changed",
        path: "other.txt",
      });
      await h.sessions.prompt(s.id, { text: "edit branch file" });
      const dOwn = await h.delivery(s.id);
      expect(dOwn.state).toBe("pr_open");
      expect(dOwn.archivable).toBe(false);
      expect(dOwn.pr).toMatchObject({ number: openPr.number, state: "open" });
    } finally {
      await h.cleanup();
    }
  });

  it("still attributes a shared-checkout branch PR when metadata matches the branch or an unresolved opaque write exists", async () => {
    const h = setup(() => openPr);
    try {
      const tracked = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      nextPromptEvents.push({
        type: "file.changed",
        path: "temp/notes.md",
      });
      await h.sessions.prompt(tracked.id, { text: "write temp notes" });

      git(h.repoDir, ["checkout", "-b", "feat/tracked-shared-946"]);
      h.commit(h.repoDir, "feature.txt");
      git(h.repoDir, ["push", "-u", "origin", "feat/tracked-shared-946"]);

      await h.sessions.updateSession(tracked.id, {
        metadata: {
          pullRequest: {
            number: openPr.number,
            url: openPr.url,
            title: openPr.title,
            state: "open",
            branch: "feat/tracked-shared-946",
          },
        },
      });
      const dTracked = await h.delivery(tracked.id);
      expect(dTracked.state).toBe("pr_open");
      expect(dTracked.archivable).toBe(false);
      expect(dTracked.pr).toMatchObject({ number: openPr.number, state: "open" });

      const opaque = await h.sessions.createSession({
        cwd: h.repoDir,
        model: { provider: "stub", id: "m" },
      });
      // Unresolved opaque write (tool.start without tool.end / dirty snapshot).
      nextPromptEvents.push({
        type: "tool.start",
        id: "w-opaque-946",
        name: "bash",
        input: { command: "echo x > x" },
      });
      await h.sessions.prompt(opaque.id, { text: "unresolved opaque write" });

      const dOpaque = await h.delivery(opaque.id);
      expect(dOpaque.state).toBe("pr_open");
      expect(dOpaque.archivable).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it("CLI session.clean selects once, preserves skip stats, honours keepRecent, and aborts on beforeExecute throw", async () => {
    const h = setup(() => null);
    try {
      const doneOld = await h.newSession("feat/cli-done-old");
      const doneNew = await h.newSession("feat/cli-done-new");
      const pinned = await h.newSession("feat/cli-pinned");
      const busy = await h.newSession("feat/cli-busy");
      const dirty = await h.newSession("feat/cli-dirty");

      await h.sessions.updateSession(pinned.id, { pinned: true });
      nextPromptEvents.push({ type: "file.changed", path: "dirty.txt" });
      await h.sessions.prompt(dirty.id, { text: "write" });
      fs.writeFileSync(path.join(dirty.path, "dirty.txt"), "x\n");

      // Mark `busy` as actively running for cleanup guard.
      const internalSessions = (
        h.sessions as unknown as {
          sessions: Map<string, { status: string; lastActiveAt: number }>;
        }
      ).sessions;
      const busyInternal = internalSessions.get(busy.id)!;
      busyInternal.status = "running";
      // Make timestamps deterministic so keepRecent: 1 keeps doneNew over doneOld.
      internalSessions.get(doneOld.id)!.lastActiveAt = 1000;
      internalSessions.get(dirty.id)!.lastActiveAt = 2000;
      internalSessions.get(doneNew.id)!.lastActiveAt = 3000;

      // Rejected beforeExecute must throw before archiving anything.
      const boom = new Error("epoch superseded");
      await expect(
        h.sessions.cleanSessions(
          { sessionIds: [doneOld.id] },
          {
            beforeExecute: () => {
              throw boom;
            },
          },
        ),
      ).rejects.toThrow("epoch superseded");
      expect(h.sessions.getSession(doneOld.id)?.archived).not.toBe(true);

      // Spy on inspectSessionDelivery to verify selection runs once per candidate (never twice).
      const origInspect = h.sessions.inspectSessionDelivery.bind(h.sessions);
      const inspectedIds: string[] = [];
      h.sessions.inspectSessionDelivery = async (id: string, ...args: []) => {
        inspectedIds.push(id);
        return origInspect(id, ...args);
      };

      const cliCaller = { kind: "local" as const, surface: "cli" as const };
      const res = (await h.router.dispatch(
        "session.clean",
        { keepRecent: 1 },
        cliCaller,
      )) as CleanSessionsResult;

      // keepRecent: 1 keeps doneNew (3000), evaluates dirty (2000) and doneOld (1000).
      expect(res.sessionIds).toEqual([doneOld.id]);
      expect(res.cleanedCount).toBe(1);
      expect(res.skippedPinnedCount).toBe(1);
      expect(res.skippedActiveCount).toBe(1);
      expect(res.skippedUndeliveredCount).toBe(1);
      expect(res.skippedUndelivered.map((s) => s.sessionId)).toEqual([dirty.id]);
      expect(h.sessions.getSession(doneOld.id)?.archived).toBe(true);
      expect(h.sessions.getSession(doneNew.id)?.archived).not.toBe(true);
      // Exactly one live delivery check per candidate (no double-check from preview + exec).
      expect([...inspectedIds].sort()).toEqual([dirty.id, doneOld.id].sort());
    } finally {
      await h.cleanup();
    }
  });
});
