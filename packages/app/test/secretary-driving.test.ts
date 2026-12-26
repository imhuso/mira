import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, type Kernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  Decision,
  ModelRef,
  RuntimeSessionTool,
  SessionOptions,
} from "@mira/runtime-api";
import type {
  EventLog,
  EventQuery,
  KvStore,
  Store,
  StoredEvent,
} from "@mira/store-api";
import { SECRETARY_CONTRIBUTION_POINT } from "@mira/ui-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "../src/index.ts";
import { InMemorySecretaryStore } from "../src/secretary/memory-store-fallback.ts";
import type { AskManager } from "../src/tools/ask-tool.ts";

function createTestStore(): Store {
  const kvMap = new Map<string, unknown>();
  const list: StoredEvent[] = [];
  const kv: KvStore = {
    async get<T = unknown>(key: string) {
      return kvMap.get(key) as T | undefined;
    },
    async set(key, value) {
      kvMap.set(key, structuredClone(value));
    },
    async delete(key) {
      return kvMap.delete(key);
    },
    async list(prefix?: string) {
      return [...kvMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
    },
  };
  const events: EventLog = {
    async append(ev) {
      const stored = {
        seq: list.length + 1,
        id: ev.id ?? `ev_${list.length + 1}`,
        type: ev.type,
        timestamp: ev.timestamp ?? Date.now(),
        ...(ev.streamId ? { streamId: ev.streamId } : {}),
        payload: ev.payload,
      };
      list.push(stored);
      return stored;
    },
    async read<TPayload = unknown>(query?: EventQuery) {
      return list.filter(
        (e) =>
          (!query?.streamId || e.streamId === query.streamId) &&
          (!query?.type || e.type === query.type),
      ) as readonly StoredEvent<TPayload>[];
    },
    async deleteFromSeq() {
      return 0;
    },
  };
  return { kv, events, secretary: new InMemorySecretaryStore(), async close() {} };
}

/** A prompt starting with `APPROVAL` asks for approval; `userOnly` marks it user-only. */
function createMockRuntime() {
  const options: SessionOptions[] = [];
  const tools = new Map<string, readonly RuntimeSessionTool[]>();
  const turnModels: string[] = [];
  const decisions: Decision[] = [];
  let counter = 0;
  const runtime: AgentRuntime = {
    id: "mock-pi",
    supportedApis: () => [],
    capabilities: () => ({
      subagents: false,
      sessionResume: false,
      thinkingStream: true,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: true,
      listModels: false,
      modelSwitchInTurn: true,
      permissionModes: ["review", "default", "auto", "turbo"],
    }),
    listModels: async () => [],
    async resumeSession(_ref, opts) {
      return this.createSession({ cwd: "/", ...opts });
    },
    async createSession(opts) {
      const sessionId = `sess_${++counter}`;
      options.push(opts);
      tools.set(sessionId, opts.tools ?? []);
      let model: ModelRef | undefined = opts.model;
      let answer: (() => void) | undefined;
      return {
        ref: { runtimeId: "mock-pi", sessionId },
        async *prompt(input) {
          turnModels.push(`${model?.provider}/${model?.id}`);
          const text = input.text ?? "";
          if (text.startsWith("APPROVAL")) {
            const settled = new Promise<void>((resolve) => {
              answer = resolve;
            });
            yield {
              type: "approval.request",
              id: `appr_${sessionId}` as never,
              action: "bash",
              detail: text.includes("userOnly") ? { userOnly: true } : { command: "ls" },
            };
            await settled;
          }
          yield { type: "turn.end", reason: "done" };
        },
        async setModel(next: ModelRef) {
          model = next;
        },
        async respond(_id, decision) {
          decisions.push(decision);
          answer?.();
        },
        async abort() {
          answer?.();
        },
        async dispose() {},
      };
    },
  };
  return { runtime, tools, turnModels, decisions };
}

describe("secretary driving a managed project", () => {
  let home: string;
  let project: string;
  let prevHome: string | undefined;
  let router: CoreRpcRouter;
  let kernel: Kernel;
  let sessions: SessionService;
  let mock: ReturnType<typeof createMockRuntime>;
  let disablePlugin: () => unknown;
  let driverId: string;
  let secretaryId: string;
  let managedId: string;

  const run = async (name: string, args: Record<string, unknown>) => {
    const tool = mock.tools.get("sess_1")!.find((t) => t.name === name)!;
    const res = await tool.execute({ id: name, arguments: args }, { sessionId: secretaryId });
    return {
      isError: res.isError === true,
      text: res.content[0]?.type === "text" ? res.content[0].text : "",
    };
  };

  const ask = (userOnly = false, secretAnswers = false) => {
    const answered = vi.fn();
    const view = kernel.services.tryGet<AskManager>("asks")!.openDecision(
      {
        sessionId: managedId,
        title: "Which way?",
        fields: [
          {
            name: "way",
            label: "Way",
            type: "single",
            required: true,
            options: [{ value: "a", label: "A" }],
          },
        ],
        ...(userOnly ? { userOnly: true } : {}),
        ...(secretAnswers ? { secretAnswers: true } : {}),
      },
      answered,
    );
    return { askId: view.askId, answered };
  };

  const requestApproval = async (text: string) => {
    await router.dispatch("session.prompt", { sessionId: managedId, text });
    await vi.waitFor(() => expect(sessions.listPendingApprovals()).toHaveLength(1));
    return sessions.listPendingApprovals()[0]!.id;
  };

  const ledger = () => router.unattended.listLedger({ includeResolved: true });

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-drive-home-")));
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-drive-proj-")));
    prevHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = home;
    mock = createMockRuntime();
    kernel = createKernel();
    disablePlugin = kernel.contributions.add(
      SECRETARY_CONTRIBUTION_POINT,
      { id: "secretary" },
      "test-secretary",
    );
    kernel.contributions.add(RUNTIME_POINT, mock.runtime, "runtime-mock-pi");
    kernel.services.register("runtime", mock.runtime);
    kernel.services.register("store", createTestStore());
    const configStore = new MiraConfigStore(path.join(home, "config.yml"));
    configStore.update((cur) => ({
      ...cur,
      modelRoles: { ...cur.modelRoles, default: { model: "mock/swe-mock" } },
      inbox: { ...cur.inbox, mergeWindowMs: 0 },
    }));
    const models = new ModelService(kernel, { configStore });
    Object.assign(models, {
      assertModelAvailable: async () => {},
      recordRecentModel: () => {},
    });
    sessions = new SessionService(kernel);
    router = new CoreRpcRouter(kernel, sessions, models, undefined, { headless: true });
    await router.waitForHydration();
    await router.dispatch("workspace.add", { path: project, name: "proj" });
    await router.dispatch("secretary.set", { model: "test/base" });
    secretaryId = ((await router.dispatch("secretary.open", {})) as { sessionId: string })
      .sessionId;
    managedId = (
      (await router.dispatch("session.create", {
        cwd: project,
        model: { provider: "test", id: "base" },
      })) as { id: string }
    ).id;

    driverId = "secretary";
    vi.spyOn(router.autopilot, "status").mockImplementation(
      async () =>
        ({ cwd: project, enabled: true, driverEpoch: 3, driver: { id: driverId } }) as never,
    );
    vi.spyOn(router.autopilot, "getSessionDriverContext").mockImplementation((id) =>
      id === managedId ? ({ cwd: project, issueId: "#1" } as never) : undefined,
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await router.dispose();
    if (prevHome === undefined) delete process.env.MIRA_HOME;
    else process.env.MIRA_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  it("answers a question and records the secretary's decision", async () => {
    const { askId, answered } = ask();
    const res = await run("autopilot_answer", {
      askId,
      answers: { way: "a" },
      driverEpoch: 3,
      basis: "project precedent",
    });
    expect(res).toMatchObject({ isError: false });
    expect(answered).toHaveBeenCalledWith({ cancelled: false, answers: { way: "a" } });
    expect(await ledger()).toEqual([
      expect.objectContaining({
        kind: "decision",
        decider: expect.objectContaining({ kind: "secretary" }),
      }),
    ]);
  });

  it("decides an approval and records it", async () => {
    const requestId = await requestApproval("APPROVAL");
    const res = await run("autopilot_approve", {
      requestId,
      decision: "allow",
      driverEpoch: 3,
    });
    expect(res).toMatchObject({ isError: false });
    expect(mock.decisions).toHaveLength(1);
    expect(sessions.listPendingApprovals()).toHaveLength(0);
    expect(await ledger()).toEqual([
      expect.objectContaining({ decider: expect.objectContaining({ kind: "secretary" }) }),
    ]);

    const again = await run("autopilot_approve", {
      requestId,
      decision: "deny",
      driverEpoch: 3,
    });
    expect(again.isError).toBe(true);
    expect(mock.decisions).toHaveLength(1);
    expect(await ledger()).toHaveLength(1);
  });

  it("opens one new session for concurrent callers and can retry after a failure", async () => {
    const create = vi.spyOn(sessions, "createSession");
    create.mockRejectedValueOnce(new Error("boom"));
    const open = () => router.secretary.openSession({ createNew: true });
    const failed = await Promise.allSettled([open(), open()]);
    expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    const [a, b] = await Promise.all([open(), open()]);
    expect(a.sessionId).toBe(b.sessionId);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("moves undelivered autopilot notices to the next session once", async () => {
    const release = router.inbox.holdDelivery(secretaryId);
    const kinds = ["batch_completed", "autopilot_stopped", "ask_pending", "approval_pending"];
    for (const [seq, kind] of kinds.entries()) {
      await router.secretary.wake(kind, {
        title: `Autopilot: ${kind}`,
        sourceId: `autopilot:${seq}`,
      });
    }
    const next = await router.secretary.openSession({ createNew: true });
    await router.secretary.openSession();
    release();

    const moved = await router.inbox.list(next.sessionId, { includeDelivered: true });
    // Pending asks and approvals are replayed by autopilot itself once the old session is archived.
    expect(moved.map((i) => i.sourceId).sort()).toEqual(["autopilot:0", "autopilot:1"]);
    expect(await router.inbox.pendingCount(secretaryId)).toBe(0);
  });

  it("refuses a project it does not drive and a stale epoch", async () => {
    const { askId, answered } = ask();
    const args = { askId, answers: { way: "a" }, driverEpoch: 2 };
    expect((await run("autopilot_answer", args)).text).toContain("Stale driver epoch");
    driverId = "session";
    expect((await run("autopilot_answer", { ...args, driverEpoch: 3 })).text).toContain(
      "not the driver",
    );
    const sent = await run("autopilot_instruct", {
      sessionId: managedId,
      text: "go",
      driverEpoch: 3,
    });
    expect(sent.isError).toBe(true);
    expect(answered).not.toHaveBeenCalled();
    expect(await ledger()).toEqual([]);
  });

  it("never settles user-only questions or approvals, not even to deny", async () => {
    // Asks are opened after the approval turn: a new prompt cancels pending ones.
    const requestId = await requestApproval("APPROVAL userOnly");
    const userOnly = ask(true);
    const secret = ask(false, true);
    for (const { askId } of [userOnly, secret]) {
      const res = await run("autopilot_answer", { askId, answers: { way: "a" }, driverEpoch: 3 });
      expect(res.text).toContain("ASK_USER_ONLY");
    }
    for (const decision of ["allow", "deny"]) {
      const res = await run("autopilot_approve", { requestId, decision, driverEpoch: 3 });
      expect(res.text).toContain("APPROVAL_USER_ONLY");
    }
    expect(userOnly.answered).not.toHaveBeenCalled();
    expect(secret.answered).not.toHaveBeenCalled();
    expect(mock.decisions).toEqual([]);
    expect(await ledger()).toEqual([]);
  });

  it("records instructions, batch releases and completions", async () => {
    const prompt = vi
      .spyOn(router.autopilot, "promptSession")
      .mockResolvedValue({ issueId: "#1" } as never);
    const advance = vi.spyOn(router.autopilot, "advanceBatch").mockResolvedValue({} as never);
    const complete = vi
      .spyOn(router.autopilot, "completeSession")
      .mockResolvedValue({ issueId: "#1" } as never);
    await run("autopilot_instruct", { sessionId: managedId, text: "go", driverEpoch: 3 });
    await run("autopilot_release_batch", { projectId: "proj", driverEpoch: 3 });
    await run("autopilot_complete", { sessionId: managedId, driverEpoch: 3 });
    for (const spy of [prompt, advance, complete]) {
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ driverEpoch: 3, enforceDriverEpoch: true }),
      );
    }
    expect(await ledger()).toHaveLength(3);
  });

  it("does nothing once the plugin is disabled", async () => {
    const { askId, answered } = ask();
    const tool = mock.tools.get("sess_1")!.find((t) => t.name === "autopilot_answer")!;
    disablePlugin();
    const res = await tool.execute(
      { id: "x", arguments: { askId, answers: { way: "a" }, driverEpoch: 3 } },
      { sessionId: secretaryId },
    );
    expect(res.isError).toBe(true);
    expect(answered).not.toHaveBeenCalled();
  });

  it.each([
    ["test/driver", "test/driver"],
    ["", "test/base"],
  ])("runs autopilot turns with driverModel %j", async (driverModel, expected) => {
    await router.dispatch("secretary.set", { driverModel });
    const turn = async (sourceId: string) => {
      const count = mock.turnModels.length;
      await router.secretary.wake("event", { sourceId });
      await vi.waitFor(() => expect(mock.turnModels.length).toBeGreaterThan(count));
      await vi.waitFor(() =>
        expect(sessions.getSession(secretaryId)?.status).toBe("idle"),
      );
      return mock.turnModels.at(-1);
    };
    expect(await turn("autopilot:1")).toBe(expected);
    expect(await turn("secretary-schedule:1")).toBe("test/base");
  });
});
