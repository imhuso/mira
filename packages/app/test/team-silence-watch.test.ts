import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { addQaRole } from "./qa-role.ts";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import type {
  EventAppendInput,
  EventQuery,
  InboxInsertInput,
  InboxRecord,
  Store,
  StoredEvent,
} from "@mira/store-api";
import {
  AgentService,
  DEFAULT_TEAM_PARITY_CONFIG,
  LayeredConfigService,
  RoleRegistry,
  SessionInboxService,
  SessionService,
  TeamModeService,
} from "../src/index.ts";
import { readTeamStoredEvents } from "../src/team-events.ts";

function initTempRepoWithChange(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@mira.local"]);
  git(["config", "user.name", "Mira Test"]);
  fs.mkdirSync(path.join(dir, "src", "auth"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "auth", "login.ts"), "export const v = 1;\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  // Uncommitted code change
  fs.writeFileSync(path.join(dir, "src", "auth", "login.ts"), "export const v = 2;\n", "utf8");
  return dir;
}

interface LeadGate {
  /** Runtime session id whose prompts block until `release()` (or abort). */
  blockSessionId?: string;
  release?: () => void;
  wait?: Promise<void>;
}

function makeRuntime(leadGate?: LeadGate): AgentRuntime {
  let seq = 0;
  const makeSession = (ref: SessionRef): RuntimeSession => {
    let aborted = false;
    return {
      ref,
      async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
        if (leadGate?.wait && leadGate.blockSessionId === ref.sessionId) {
          await leadGate.wait;
          if (aborted) {
            aborted = false;
            yield { type: "turn.end", reason: "aborted" };
            return;
          }
        }
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort(): Promise<void> {
        if (leadGate?.blockSessionId === ref.sessionId) {
          aborted = true;
          leadGate.release?.();
        }
      },
      async setModel(): Promise<void> {},
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  };
  return {
    id: "fake",
    capabilities: () => ({
      subagents: true,
      sessionResume: true,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: true,
      costTracking: true,
      rewind: "in-place",
      steer: true,
      listModels: true,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    async createSession(opts: SessionOptions): Promise<RuntimeSession> {
      seq += 1;
      return makeSession({
        runtimeId: "fake",
        sessionId: `rt_${seq}`,
        cwd: opts.cwd,
      });
    },
    async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };
}

function armLeadGate(gate: LeadGate, runtimeSessionId: string): void {
  gate.blockSessionId = runtimeSessionId;
  // Executor form: the backend tsconfig lib predates ES2024 `Promise.withResolvers`.
  gate.wait = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
}

async function setupLeadBusyHarness() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
  const repoDir = initTempRepoWithChange();
  const gate: LeadGate = {};
  const kernel = createKernel();
  kernel.services.register("runtime", makeRuntime(gate));
  const layered = new LayeredConfigService({
    homeDir,
    globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
  });
  layered.set("team.rigor.strict.paths", ["src/auth/**"], {
    scope: "project",
    cwd: repoDir,
  });
  kernel.services.register("config.layered", layered);
  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions);
  addQaRole(kernel);
  const roles = new RoleRegistry(kernel);
  kernel.services.register("teamMode", new TeamModeService(kernel));
  const agents = new AgentService(kernel, sessions, roles, inbox, {
    getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
  });
  const parent = await sessions.createSession({ cwd: repoDir, permissionMode: "auto" });
  armLeadGate(gate, parent.runtimeSessionId ?? "rt_1");
  const leadTurn = sessions.prompt(parent.id, { text: "lead is busy" });
  const cleanup = () => {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  };
  return { gate, sessions, inbox, agents, parent, leadTurn, cleanup };
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

describe("silence-watch when the lead is busy", () => {
  it("defers the check while the lead runs and wakes it exactly once after the lead turn ends", async () => {
    const h = await setupLeadBusyHarness();
    try {
      expect(h.sessions.getSession(h.parent.id)?.status).toBe("running");
      const spawned = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-登录" }],
      });
      const workerId = spawned.agents[0]!.id;
      expect(await waitFor(() => h.agents.findAgent(workerId)?.status === "idle")).toBe(true);

      const silenceItems = async () =>
        (await h.inbox.list(h.parent.id, { includeDelivered: true })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        );
      // Lead still running: the delivery-time check is deferred, not enqueued.
      const whileBusy = await h.agents.checkSilenceWatch(h.parent.id);
      expect(whileBusy.woken).toBe(false);
      expect(await silenceItems()).toHaveLength(0);

      // Lead turn ends → idle update runs the deferred check without another delivery.
      h.gate.release?.();
      await h.leadTurn;
      expect(await waitFor(async () => (await silenceItems()).length > 0)).toBe(true);

      // Further triggers (explicit + concurrent + sweep) never duplicate the same fingerprint.
      await Promise.all([
        h.agents.checkSilenceWatch(h.parent.id),
        h.agents.checkSilenceWatch(h.parent.id),
        h.agents.runMaintenanceSweep(),
      ]);
      expect(await silenceItems()).toHaveLength(1);
      await h.agents.dispose();
    } finally {
      h.cleanup();
    }
  });

  it("never wakes a lead the user stopped manually", async () => {
    const h = await setupLeadBusyHarness();
    try {
      const spawned = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-登录" }],
      });
      const workerId = spawned.agents[0]!.id;
      expect(await waitFor(() => h.agents.findAgent(workerId)?.status === "idle")).toBe(true);
      await h.agents.checkSilenceWatch(h.parent.id);

      await h.sessions.abort(h.parent.id);
      await h.leadTurn.catch(() => {});
      expect(await waitFor(() => h.sessions.getSession(h.parent.id)?.status !== "running")).toBe(
        true,
      );
      await h.agents.runMaintenanceSweep();
      const result = await h.agents.checkSilenceWatch(h.parent.id);
      expect(result.woken).toBe(false);
      const items = await h.inbox.list(h.parent.id, { includeDelivered: true });
      expect(items.filter((i) => i.sourceId.startsWith("silence:"))).toHaveLength(0);
      await h.agents.dispose();
    } finally {
      h.cleanup();
    }
  });
});

describe("silence-watch & verifier termination", () => {
  it("wakes lead once per (head/tree, missing) when all agents are idle and required verdicts are missing", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const repoDir = initTempRepoWithChange();
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
      });
      layered.set("team.rigor.strict.paths", ["src/auth/**"], {
        scope: "project",
        cwd: repoDir,
      });
      kernel.services.register("config.layered", layered);

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const teamMode = new TeamModeService(kernel);
      if (!kernel.services.has("teamMode")) {
        kernel.services.register("teamMode", teamMode);
      }
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });

      const parent = await sessions.createSession({ cwd: repoDir, permissionMode: "auto" });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-登录" }],
      });
      const workerId = spawned.agents[0]!.id;
      // Wait deterministically for the spawned agent to reach idle (no fixed sleep race under parallel load).
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const cur = agents.findAgent(workerId);
        if (cur && cur.status === "idle") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(agents.findAgent(workerId)?.status).toBe("idle");

      // Trigger silence watch explicitly (in case the background fire-and-forget call is still running)
      await agents.checkSilenceWatch(parent.id);
      const inboxDeadline = Date.now() + 2_000;
      let silenceNotices1: Awaited<ReturnType<typeof inbox.list>> = [];
      while (Date.now() < inboxDeadline) {
        const items1 = await inbox.list(parent.id, { includeDelivered: true });
        silenceNotices1 = items1.filter((i) => i.sourceId.startsWith("silence:"));
        if (silenceNotices1.length > 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(silenceNotices1).toHaveLength(1);
      expect(silenceNotices1[0]!.payload.notice).toMatchObject({
        code: "silenceWatch",
        agents: [],
      });
      expect(String(silenceNotices1[0]!.payload.message)).toContain("Silence watch reminder");
      expect(String(silenceNotices1[0]!.payload.message)).not.toMatch(/[\u4e00-\u9fff]/);

      // Second check on same state must be deduplicated
      const second = await agents.checkSilenceWatch(parent.id);
      expect(second.woken).toBe(false);
      const items2 = await inbox.list(parent.id, { includeDelivered: true });
      expect(items2.filter((i) => i.sourceId.startsWith("silence:"))).toHaveLength(1);

      await agents.dispose();
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("records structured termination on killed verifier, appends timeline event, and prompts lead to redispatch", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-term-home-"));
    const repoDir = initTempRepoWithChange();
    try {
      const kernel = createKernel();
      kernel.services.register("runtime", makeRuntime());
      const layered = new LayeredConfigService({
        homeDir,
        globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
      });
      kernel.services.register("config.layered", layered);

      const sessions = new SessionService(kernel);
      const inbox = new SessionInboxService(kernel, sessions);
      addQaRole(kernel);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, inbox, {
        getTeamConfig: () => ({ ...DEFAULT_TEAM_PARITY_CONFIG }),
      });

      const parent = await sessions.createSession({ cwd: repoDir, permissionMode: "auto" });
      const spawned = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ task: "verify auth", agent: "qa", name: "测试-鉴权" }],
      });
      const qaId = spawned.agents[0]!.id;

      const killed = await agents.kill(qaId, {
        by: "watch",
        trigger: "hardCap",
        value: 200,
      });
      expect(killed.termination).toBeDefined();
      expect(killed.termination?.by).toBe("watch");
      expect(killed.termination?.trigger).toBe("hardCap");
      expect(killed.termination?.value).toBe(200);

      const timeline = await readTeamStoredEvents(kernel, parent.id);
      expect(timeline.some((e) => e.summary.includes("hardCap=200"))).toBe(true);

      const inboxItems = await inbox.list(parent.id, { includeDelivered: true });
      const notice = inboxItems.find((i) => i.sourceId === `verifier-terminated:${qaId}`);
      expect(notice).toBeDefined();
      expect(String(notice!.payload.message)).toContain("dispatch a qualified verifier");
      expect(notice!.payload.notice).toMatchObject({
        code: "verifierTerminated",
        agents: [{ id: qaId, name: "测试-鉴权", role: "qa" }],
        params: { missingKind: "gate" },
      });

      await agents.dispose();
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface ControlledRuntimeHarness {
  readonly runtime: AgentRuntime;
  readonly prompts: Array<{ readonly runtimeSessionId: string; readonly text: string }>;
  /** Arm a gate for the next N newly created runtime sessions (FIFO). */
  blockNextSession(): { readonly entered: Promise<string>; readonly release: () => void };
  /** Arm a gate for a specific existing runtime session id. */
  blockSession(rtSessionId: string): { readonly entered: Promise<void>; readonly release: () => void };
}

function makeControlledRuntime(): ControlledRuntimeHarness {
  let seq = 0;
  const prompts: Array<{ readonly runtimeSessionId: string; readonly text: string }> = [];
  const nextSessionGates: Array<{
    readonly entered: Deferred<string>;
    readonly wait: Deferred<void>;
  }> = [];
  const sessionGates = new Map<
    string,
    { readonly entered: Deferred<void>; readonly wait: Deferred<void> }
  >();

  const makeSession = (ref: SessionRef): RuntimeSession => {
    let aborted = false;
    return {
      ref,
      async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
        prompts.push({ runtimeSessionId: ref.sessionId, text: input.text });
        const gate = sessionGates.get(ref.sessionId);
        if (gate) {
          sessionGates.delete(ref.sessionId);
          gate.entered.resolve();
          await gate.wait.promise;
          if (aborted) {
            aborted = false;
            yield { type: "turn.end", reason: "aborted" };
            return;
          }
        }
        yield { type: "text.delta", text: "ok" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort(): Promise<void> {
        aborted = true;
        const gate = sessionGates.get(ref.sessionId);
        if (gate) {
          gate.wait.resolve();
        }
      },
      async setModel(): Promise<void> {},
      async respond(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  };

  return {
    prompts,
    blockNextSession() {
      const entered = createDeferred<string>();
      const wait = createDeferred<void>();
      nextSessionGates.push({ entered, wait });
      return {
        entered: entered.promise,
        release: () => wait.resolve(),
      };
    },
    blockSession(rtSessionId: string) {
      const entered = createDeferred<void>();
      const wait = createDeferred<void>();
      sessionGates.set(rtSessionId, { entered, wait });
      return {
        entered: entered.promise,
        release: () => wait.resolve(),
      };
    },
    runtime: {
      id: "fake",
      capabilities: () => ({
        subagents: true,
        sessionResume: true,
        thinkingStream: true,
        approvalCallback: true,
        mcp: true,
        modelSwitching: true,
        modelProviders: true,
        costTracking: true,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: false,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async createSession(opts: SessionOptions): Promise<RuntimeSession> {
        seq += 1;
        const rtId = `rt_${seq}`;
        const pending = nextSessionGates.shift();
        if (pending) {
          const entered = createDeferred<void>();
          void entered.promise.then(() => pending.entered.resolve(rtId));
          sessionGates.set(rtId, { entered, wait: pending.wait });
        }
        return makeSession({
          runtimeId: "fake",
          sessionId: rtId,
          cwd: opts.cwd,
        });
      },
      async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
        return makeSession(ref);
      },
      async listModels() {
        return [];
      },
      supportedApis: () => [],
    },
  };
}

async function setupStaleSilenceHarness(options?: {
  readonly maxConcurrent?: number;
  readonly mergeWindowMs?: number;
  readonly steerWhileRunning?: boolean;
}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
  const repoDir = initTempRepoWithChange();
  const controlled = makeControlledRuntime();
  const kernel = createKernel();
  kernel.services.register("runtime", controlled.runtime);
  const kvMap = new Map<string, unknown>();
  const events: StoredEvent[] = [];
  const inboxRows: InboxRecord[] = [];
  let evSeq = 0;
  let inboxSeq = 0;
  const memStore: Store = {
    kv: {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        return kvMap.get(key) as T | undefined;
      },
      async set<T = unknown>(key: string, value: T): Promise<void> {
        kvMap.set(key, value);
      },
      async delete(key: string): Promise<boolean> {
        return kvMap.delete(key);
      },
      async list(prefix?: string): Promise<readonly string[]> {
        return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      },
    },
    events: {
      async append<T>(input: EventAppendInput<T>): Promise<StoredEvent<T>> {
        const rec: StoredEvent<T> = {
          seq: ++evSeq,
          id: input.id ?? `ev_${evSeq}`,
          type: input.type,
          timestamp: input.timestamp ?? Date.now(),
          ...(input.streamId ? { streamId: input.streamId } : {}),
          payload: input.payload,
        };
        events.push(rec);
        return rec;
      },
      async read<T>(query?: EventQuery): Promise<readonly StoredEvent<T>[]> {
        return events.filter((e) => {
          if (query?.streamId && e.streamId !== query.streamId) return false;
          if (query?.type && e.type !== query.type) return false;
          if (query?.afterSeq !== undefined && e.seq <= query.afterSeq) return false;
          return true;
        }) as StoredEvent<T>[];
      },
      async deleteFromSeq(streamId: string, fromSeqInclusive: number): Promise<number> {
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
    inbox: {
      async insert(item: InboxInsertInput): Promise<InboxRecord> {
        const rec: InboxRecord = {
          id: item.id ?? `inb_${++inboxSeq}`,
          sessionId: item.sessionId,
          kind: item.kind,
          sourceId: item.sourceId,
          payload: item.payload,
          createdAt: item.createdAt ?? Date.now(),
          attempt: 0,
        };
        inboxRows.push(rec);
        return rec;
      },
      async list(sessionId: string, opts?: { readonly includeDelivered?: boolean }) {
        return inboxRows.filter(
          (r) =>
            r.sessionId === sessionId &&
            (opts?.includeDelivered || r.deliveredAt === undefined),
        );
      },
      async listAllPending() {
        return inboxRows.filter((r) => r.deliveredAt === undefined);
      },
      async markDelivered(ids: readonly string[], deliveredAt = Date.now()) {
        const set = new Set(ids);
        let n = 0;
        for (let i = 0; i < inboxRows.length; i++) {
          const r = inboxRows[i]!;
          if (set.has(r.id) && r.deliveredAt === undefined) {
            inboxRows[i] = { ...r, deliveredAt };
            n++;
          }
        }
        return n;
      },
      async delete(ids: readonly string[]) {
        const set = new Set(ids);
        let removed = 0;
        for (let i = inboxRows.length - 1; i >= 0; i--) {
          if (set.has(inboxRows[i]!.id)) {
            inboxRows.splice(i, 1);
            removed++;
          }
        }
        return removed;
      },
      async incrementAttempt(ids: readonly string[]) {
        const set = new Set(ids);
        for (let i = 0; i < inboxRows.length; i++) {
          const r = inboxRows[i]!;
          if (set.has(r.id)) {
            inboxRows[i] = { ...r, attempt: r.attempt + 1 };
          }
        }
      },
      async clear(sessionId: string, opts?: { readonly includeDelivered?: boolean }) {
        let n = 0;
        for (let i = inboxRows.length - 1; i >= 0; i--) {
          const r = inboxRows[i]!;
          if (
            r.sessionId === sessionId &&
            (opts?.includeDelivered || r.deliveredAt === undefined)
          ) {
            inboxRows.splice(i, 1);
            n++;
          }
        }
        return n;
      },
    },
    async close() {},
  };
  kernel.services.register("store", memStore);
  const layered = new LayeredConfigService({
    homeDir,
    globalConfigPath: path.join(homeDir, ".mira", "config.yml"),
  });
  layered.set("team.rigor.strict.paths", ["src/auth/**"], {
    scope: "project",
    cwd: repoDir,
  });
  kernel.services.register("config.layered", layered);
  const sessions = new SessionService(kernel);
  const inbox = new SessionInboxService(kernel, sessions, {
    getConfig: () => ({
      mergeWindowMs: options?.mergeWindowMs ?? 50,
      maxItemChars: 8000,
      pauseAfterUserAbort: true,
      userPromptFirst: true,
      steerWhileRunning: options?.steerWhileRunning ?? false,
    }),
  });
  addQaRole(kernel);
  const roles = new RoleRegistry(kernel);
  const teamMode = new TeamModeService(kernel);
  kernel.services.register("teamMode", teamMode);
  const agents = new AgentService(kernel, sessions, roles, inbox, {
    getTeamConfig: () => ({
      ...DEFAULT_TEAM_PARITY_CONFIG,
      ...(options?.maxConcurrent !== undefined
        ? { maxConcurrent: options.maxConcurrent }
        : {}),
    }),
  });
  kernel.services.register("agents", agents, "core");

  const parent = await sessions.createSession({ cwd: repoDir, permissionMode: "auto" });
  const cleanup = async () => {
    await agents.dispose();
    inbox.dispose();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  };
  return {
    controlled,
    kernel,
    kvMap,
    sessions,
    inbox,
    teamMode,
    agents,
    parent,
    repoDir,
    cleanup,
  };
}

describe("silence-watch stale notice prevention", () => {
  it("does not enqueue or consume fingerprint when a teammate is dispatched while awaiting readiness, then wakes once after the teammate ends with missing verdicts", async () => {
    const h = await setupStaleSilenceHarness({ mergeWindowMs: 60_000 });
    try {
      // Seed one completed coder so the session has team descendants.
      const coder = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-登录" }],
      });
      const coderId = coder.agents[0]!.id;
      expect(await waitFor(() => h.agents.findAgent(coderId)?.status === "idle")).toBe(true);
      // Let any background silence watch triggered by coder completion settle, then clear inbox.
      await h.agents.checkSilenceWatch(h.parent.id);
      await h.inbox.clear(h.parent.id, { includeDelivered: true });
      // Commit a new change so headSha & treeHash produce a brand-new fingerprint.
      fs.writeFileSync(
        path.join(h.repoDir, "src", "auth", "login.ts"),
        "export const v = 3;\n",
        "utf8",
      );
      execFileSync("git", ["add", "."], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "v3"], { cwd: h.repoDir });
      fs.writeFileSync(
        path.join(h.repoDir, "src", "auth", "login.ts"),
        "export const v = 4;\n",
        "utf8",
      );

      // Gate checkSessionRigorReadiness deterministically.
      const origCheck = h.teamMode.checkSessionRigorReadiness.bind(h.teamMode);
      const readinessEntered = createDeferred<void>();
      const readinessRelease = createDeferred<void>();
      let gateOnce = true;
      h.teamMode.checkSessionRigorReadiness = async (sid, opts) => {
        const res = await origCheck(sid, opts);
        if (gateOnce) {
          gateOnce = false;
          readinessEntered.resolve();
          await readinessRelease.promise;
        }
        return res;
      };

      // Start silence watch; it will pause inside checkSessionRigorReadiness.
      const watchPromise = h.agents.checkSilenceWatch(h.parent.id);
      await readinessEntered.promise;

      // While readiness check is in-flight, dispatch a verifier that stays running.
      const qaGate = h.controlled.blockNextSession();
      const qaSpawn = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "verify login", agent: "qa", name: "测试-登录" }],
      });
      const qaId = qaSpawn.agents[0]!.id;
      await qaGate.entered;
      expect(h.agents.findAgent(qaId)?.status).toBe("running");

      // Release readiness check.
      readinessRelease.resolve();
      const watchResult = await watchPromise;
      expect(watchResult.woken).toBe(false);

      // No silence notice should be enqueued.
      const noticesWhileRunning = (
        await h.inbox.list(h.parent.id, { includeDelivered: true })
      ).filter((i) => i.sourceId.startsWith("silence:"));
      expect(noticesWhileRunning).toHaveLength(0);

      // Now let the QA teammate finish without submitting verdicts -> silence watch must wake ONCE.
      qaGate.release();
      expect(await waitFor(() => h.agents.findAgent(qaId)?.status === "idle")).toBe(true);
      expect(
        await waitFor(async () => {
          const items = await h.inbox.list(h.parent.id, { includeDelivered: true });
          return items.filter((i) => i.sourceId.startsWith("silence:")).length === 1;
        }),
      ).toBe(true);
      const finalNotices = (
        await h.inbox.list(h.parent.id, { includeDelivered: true })
      ).filter((i) => i.sourceId.startsWith("silence:"));
      expect(finalNotices).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it("withdraws a pending silence notice and releases its fingerprint (memory + kv) if a teammate is dispatched before delivery, then wakes once when the teammate ends", async () => {
    // Long merge window so enqueued silence notice stays pending until we explicitly call deliver().
    const h = await setupStaleSilenceHarness({ mergeWindowMs: 60_000 });
    try {
      const coder = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-登录" }],
      });
      const coderId = coder.agents[0]!.id;
      expect(await waitFor(() => h.agents.findAgent(coderId)?.status === "idle")).toBe(true);

      // Run silence watch while lead is idle -> enqueues silence:<fp> (pending due to 60s mergeWindowMs).
      const firstWatch = await h.agents.checkSilenceWatch(h.parent.id);
      // Clear the coder agent.result item so only the silence notice is pending.
      const pendingBefore = await h.inbox.list(h.parent.id, { includeDelivered: false });
      const silenceItem = pendingBefore.find((i) => i.sourceId.startsWith("silence:"));
      expect(silenceItem).toBeDefined();
      const fp = silenceItem!.sourceId.slice("silence:".length);
      expect(firstWatch.fingerprint ?? fp).toBe(fp);

      // Verify fingerprint was persisted to kv.
      const kvKey = `agent:silence_watch:${h.parent.id}`;
      const kvBefore = h.kvMap.get(kvKey) as string[] | undefined;
      expect(kvBefore).toContain(fp);

      // Mark non-silence items delivered (or clear only non-silence) — easier: clear & re-enqueue only if needed,
      // or check prompts specifically for silence notice. Let's inspect prompts to lead!
      const leadRtId = h.parent.runtimeSessionId ?? "rt_1";
      const promptsBefore = h.controlled.prompts.filter((p) => p.runtimeSessionId === leadRtId).length;

      // Dispatch a QA verifier BEFORE delivery happens.
      const qaGate = h.controlled.blockNextSession();
      const qaSpawn = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "verify login", agent: "qa", name: "测试-登录" }],
      });
      const qaId = qaSpawn.agents[0]!.id;
      await qaGate.entered;
      expect(h.agents.findAgent(qaId)?.status).toBe("running");

      // Now trigger inbox delivery while QA is active.
      // Clear any coder agent.result first? No, wait: coder agent.result was also pending.
      // Let's check whether the delivered text contains silence notice — better yet, let's test pure silence item here
      // and mixed batch in its own dedicated test!
      // Wait: to have ONLY the silence item pending, we can let coder's agent.result deliver first before triggering silence watch,
      // OR wait for coder delivery. Since mergeWindowMs is 60s, let's deliver coder result first, then touch login.ts!
      await h.inbox.deliver(h.parent.id);

      // The silence notice must NOT have been delivered to the lead!
      const newPrompts = h.controlled.prompts
        .filter((p) => p.runtimeSessionId === leadRtId)
        .slice(promptsBefore);
      expect(newPrompts.some((p) => p.text.includes("Silence watch"))).toBe(false);

      // The silence item must be withdrawn (no longer pending).
      const pendingAfter = await h.inbox.list(h.parent.id, { includeDelivered: false });
      expect(pendingAfter.filter((i) => i.sourceId.startsWith("silence:"))).toHaveLength(0);

      // Fingerprint must be released from persisted kv so a later gap can notify again.
      const kvAfter = (h.kvMap.get(kvKey) as string[] | undefined) ?? [];
      expect(kvAfter).not.toContain(fp);

      // Now let QA finish without submitting verdicts -> silence watch must re-enqueue & deliver ONCE.
      qaGate.release();
      expect(await waitFor(() => h.agents.findAgent(qaId)?.status === "idle")).toBe(true);
      expect(
        await waitFor(async () => {
          const items = await h.inbox.list(h.parent.id, { includeDelivered: false });
          return items.some((i) => i.sourceId === `silence:${fp}`);
        }),
      ).toBe(true);

      // Deliver and verify lead gets the silence notice exactly once.
      const deliverRes = await h.inbox.deliver(h.parent.id);
      expect(deliverRes.delivered).toBe(true);
      const silencePrompts = h.controlled.prompts.filter(
        (p) => p.runtimeSessionId === leadRtId && p.text.includes("Silence watch"),
      );
      expect(silencePrompts).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it("does not wake or deliver when the only descendant teammate is queued", async () => {
    const h = await setupStaleSilenceHarness({ maxConcurrent: 1, mergeWindowMs: 60_000 });
    try {
      // Hold the single global concurrency slot in another root session.
      const otherRoot = await h.sessions.createSession({ cwd: h.repoDir, permissionMode: "auto" });
      const blockerGate = h.controlled.blockNextSession();
      const blockerSpawn = await h.agents.spawn({
        parentSessionId: otherRoot.id,
        tasks: [{ task: "hold slot", agent: "task", name: "占位-任务" }],
      });
      await blockerGate.entered;
      expect(h.agents.findAgent(blockerSpawn.agents[0]!.id)?.status).toBe("running");

      // Spawn a teammate under our parent session -> it must stay `queued`.
      const queuedSpawn = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "queued qa", agent: "qa", name: "排队-测试" }],
      });
      const queuedId = queuedSpawn.agents[0]!.id;
      expect(h.agents.findAgent(queuedId)?.status).toBe("queued");

      // 1) Silence watch must not enqueue while teammate is queued.
      const res = await h.agents.checkSilenceWatch(h.parent.id);
      expect(res.woken).toBe(false);
      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: true })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        ),
      ).toHaveLength(0);

      // 2) Even if a silence notice was already pending in inbox, deliver() must withdraw it and not wake lead.
      await h.inbox.enqueue({
        sessionId: h.parent.id,
        kind: "system.notice",
        sourceId: "silence:queued-test-fp:gate,review",
        payload: { title: "沉默看护：严谨度结论未齐", message: "沉默看护提醒：测试" },
      });
      const deliverRes = await h.inbox.deliver(h.parent.id);
      expect(deliverRes.delivered).toBe(false);
      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: false })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        ),
      ).toHaveLength(0);

      blockerGate.release();
    } finally {
      await h.cleanup();
    }
  });

  it("withdraws a pending silence notice without waking the lead if verdicts become complete before delivery", async () => {
    const h = await setupStaleSilenceHarness({ mergeWindowMs: 60_000 });
    try {
      const coder = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "edit login", agent: "task", name: "编码-登录" }],
      });
      const coderId = coder.agents[0]!.id;
      expect(await waitFor(() => h.agents.findAgent(coderId)?.status === "idle")).toBe(true);

      // Clear coder's agent.result so inbox only holds the silence notice.
      await h.inbox.clear(h.parent.id, { includeDelivered: true });

      const firstWatch = await h.agents.checkSilenceWatch(h.parent.id);
      expect(firstWatch.woken).toBe(true);
      const pendingBefore = await h.inbox.list(h.parent.id, { includeDelivered: false });
      expect(pendingBefore.filter((i) => i.sourceId.startsWith("silence:"))).toHaveLength(1);

      // Simulate verdicts becoming complete before delivery.
      const origCheck = h.teamMode.checkSessionRigorReadiness.bind(h.teamMode);
      h.teamMode.checkSessionRigorReadiness = async (sid, opts) => ({
        ...(await origCheck(sid, opts)),
        ok: true,
        missing: [],
      });

      const leadRtId = h.parent.runtimeSessionId ?? "rt_1";
      const promptsBefore = h.controlled.prompts.filter((p) => p.runtimeSessionId === leadRtId).length;
      const deliverRes = await h.inbox.deliver(h.parent.id);
      expect(deliverRes.delivered).toBe(false);
      expect(
        h.controlled.prompts.filter((p) => p.runtimeSessionId === leadRtId).length,
      ).toBe(promptsBefore);
      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: false })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        ),
      ).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it("in a mixed batch, withdraws the stale silence notice while still delivering the other item", async () => {
    const h = await setupStaleSilenceHarness({ mergeWindowMs: 60_000 });
    try {
      // Spawn an active QA teammate so any silence notice is stale.
      const qaGate = h.controlled.blockNextSession();
      const qaSpawn = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "verify login", agent: "qa", name: "测试-登录" }],
      });
      const qaId = qaSpawn.agents[0]!.id;
      await qaGate.entered;
      expect(h.agents.findAgent(qaId)?.status).toBe("running");

      // Enqueue both a stale silence notice and a normal inbox item.
      await h.inbox.enqueue({
        sessionId: h.parent.id,
        kind: "system.notice",
        sourceId: "silence:mixed-batch-fp:gate",
        payload: { title: "沉默看护：严谨度结论未齐", message: "沉默看护提醒：过期提醒" },
      });
      await h.inbox.enqueue({
        sessionId: h.parent.id,
        kind: "system.notice",
        sourceId: "other-notice-1",
        payload: { title: "普通通知", message: "普通业务消息内容" },
      });

      const leadRtId = h.parent.runtimeSessionId ?? "rt_1";
      const deliverRes = await h.inbox.deliver(h.parent.id);
      expect(deliverRes.delivered).toBe(true);
      expect(deliverRes.count).toBe(1);

      const leadPrompts = h.controlled.prompts.filter((p) => p.runtimeSessionId === leadRtId);
      expect(leadPrompts).toHaveLength(1);
      expect(leadPrompts[0]!.text).toContain("普通业务消息内容");
      expect(leadPrompts[0]!.text).not.toContain("沉默看护提醒：过期提醒");

      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: false })),
      ).toHaveLength(0);

      qaGate.release();
    } finally {
      await h.cleanup();
    }
  });

  it("never steers a silence notice into a running turn and revalidates at turn end", async () => {
    const h = await setupStaleSilenceHarness({
      mergeWindowMs: 60_000,
      steerWhileRunning: true,
    });
    try {
      const leadRtId = h.parent.runtimeSessionId ?? "rt_1";
      const leadGate = h.controlled.blockSession(leadRtId);
      // Start a non-user (inbox) running turn on the lead so steerWhileRunning would normally steer.
      await h.inbox.enqueue({
        sessionId: h.parent.id,
        kind: "system.notice",
        sourceId: "seed-turn",
        payload: { title: "启动回合", message: "开始处理" },
      });
      const runningDeliver = h.inbox.deliver(h.parent.id);
      await leadGate.entered;
      expect(h.sessions.getSession(h.parent.id)?.status).toBe("running");

      // Enqueue a silence notice while the lead turn is running.
      await h.inbox.enqueue({
        sessionId: h.parent.id,
        kind: "system.notice",
        sourceId: "silence:steer-test-fp:gate",
        payload: { title: "沉默看护：严谨度结论未齐", message: "沉默看护提醒：不应插话" },
      });

      // Even with steerWhileRunning=true, deliver() must NOT steer the silence notice.
      const midTurnDeliver = await h.inbox.deliver(h.parent.id);
      expect(midTurnDeliver.delivered).toBe(false);
      expect(midTurnDeliver.reason).toBe("busy");
      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: false })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        ),
      ).toHaveLength(1);

      // Lead dispatches a QA verifier during this turn, then finishes the turn.
      const qaGate = h.controlled.blockNextSession();
      const qaSpawn = await h.agents.spawn({
        parentSessionId: h.parent.id,
        tasks: [{ task: "verify login", agent: "qa", name: "测试-登录" }],
      });
      await qaGate.entered;
      expect(h.agents.findAgent(qaSpawn.agents[0]!.id)?.status).toBe("running");

      leadGate.release();
      await runningDeliver;

      // At turn end, revalidation withdraws the stale silence notice without waking the lead.
      const postTurnDeliver = await h.inbox.deliver(h.parent.id);
      expect(postTurnDeliver.delivered).toBe(false);
      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: false })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        ),
      ).toHaveLength(0);
      expect(
        h.controlled.prompts.some(
          (p) => p.runtimeSessionId === leadRtId && p.text.includes("Silence watch"),
        ),
      ).toBe(false);

      qaGate.release();
    } finally {
      await h.cleanup();
    }
  });

  it("does not lose a pending silence notice if revalidation throws, and delivers it once revalidation succeeds", async () => {
    const h = await setupStaleSilenceHarness({ mergeWindowMs: 60_000 });
    try {
      await h.inbox.enqueue({
        sessionId: h.parent.id,
        kind: "system.notice",
        sourceId: "silence:throw-test-fp:gate",
        payload: { title: "沉默看护：严谨度结论未齐", message: "沉默看护提醒：重试保留" },
      });

      const origCheck = h.teamMode.checkSessionRigorReadiness.bind(h.teamMode);
      let failOnce = true;
      h.teamMode.checkSessionRigorReadiness = async (sid, opts) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient git failure");
        }
        return origCheck(sid, opts);
      };

      const firstAttempt = await h.inbox.deliver(h.parent.id);
      expect(firstAttempt.delivered).toBe(false);
      expect(firstAttempt.reason).toBe("error");
      // Item must remain pending (not withdrawn, not lost).
      expect(
        (await h.inbox.list(h.parent.id, { includeDelivered: false })).filter((i) =>
          i.sourceId.startsWith("silence:"),
        ),
      ).toHaveLength(1);

      // Next delivery succeeds and delivers the item.
      const secondAttempt = await h.inbox.deliver(h.parent.id);
      expect(secondAttempt.delivered).toBe(true);
      expect(secondAttempt.count).toBe(1);
    } finally {
      await h.cleanup();
    }
  });
});
