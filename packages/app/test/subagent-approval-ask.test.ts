import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  PermissionMode,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import {
  AgentService,
  AskManager,
  DEFAULT_TEAM_PARITY_CONFIG,
  executeWriteTool,
  RoleRegistry,
  SESSION_ASK_REQUEST_TOPIC,
  SESSION_EVENT_TOPIC,
  SessionInboxService,
  SessionService,
  type PendingAskView,
  type SessionRuntimeEventPayload,
} from "../src/index.ts";

function makeApprovalTestRuntime(command = "rm -rf /tmp/demo") {
  let seq = 0;
  const decisions = new Map<string, { req: ApprovalRequestId; decision: Decision }>();
  const permissionModes = new Map<string, PermissionMode>();
  const pendingApprovalResolvers = new Map<string, () => void>();
  let emitApprovalForChild = false;

  const capabilities: RuntimeCapabilities = {
    subagents: true,
    sessionResume: true,
    thinkingStream: true,
    approvalCallback: true,
    mcp: true,
    modelSwitching: true,
    modelProviders: true,
    costTracking: false,
    rewind: "in-place",
    steer: true,
    listModels: true,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
  };

  const makeSession = (ref: SessionRef, initialMode?: PermissionMode): RuntimeSession => {
    if (initialMode) permissionModes.set(ref.sessionId, initialMode);
    return {
      ref,
      async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
        if (emitApprovalForChild && ref.sessionId !== "rt_1") {
          const reqId = `apr_${ref.sessionId}`;
          yield {
            type: "approval.request",
            id: reqId,
            action: "bash",
            detail: { command },
          };
          await new Promise<void>((resolve) => {
            pendingApprovalResolvers.set(reqId, resolve);
          });
        }
        yield { type: "text.delta", text: "done" };
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {},
      async setModel() {},
      async setPermissionMode(mode: PermissionMode) {
        permissionModes.set(ref.sessionId, mode);
      },
      async respond(req: ApprovalRequestId, decision: Decision) {
        decisions.set(ref.sessionId, { req, decision });
        pendingApprovalResolvers.get(req)?.();
        pendingApprovalResolvers.delete(req);
      },
      async dispose() {},
    };
  };

  const runtime: AgentRuntime = {
    id: "fake",
    capabilities: () => capabilities,
    async createSession(opts: SessionOptions) {
      return makeSession(
        { runtimeId: "fake", sessionId: `rt_${++seq}`, cwd: opts.cwd },
        opts.permissionMode,
      );
    },
    async resumeSession(ref: SessionRef) {
      return makeSession(ref);
    },
    async listModels() {
      return [];
    },
    supportedApis: () => [],
  };

  return {
    runtime,
    decisions,
    permissionModes,
    setEmitApprovalForChild(v: boolean) {
      emitApprovalForChild = v;
    },
  };
}

describe("T7 Subagent Approval & Ask Routing + Permission Ceiling", () => {
  it("routes subagent ask to parent inbox by default and unblocks when lead replies via write agent://", async () => {
    const kernel = createKernel();
    const rt = makeApprovalTestRuntime();
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const inbox = new SessionInboxService(kernel, sessions, {
      getConfig: () => ({
        userPromptFirst: true,
        steerWhileRunning: true,
        mergeWindowMs: 5000, // keep in inbox so we can inspect it
        maxItemChars: 6000,
        pauseAfterUserAbort: true,
      }),
    });
    const agents = new AgentService(kernel, sessions, roles, inbox, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });
    const asks = new AskManager(kernel);

    kernel.services.register("inbox", inbox);
    kernel.services.register("agents", agents);
    kernel.services.register("asks", asks);

    const parent = await sessions.createSession({ cwd: "/tmp" });
    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [{ agent: "scout", name: "asker-1", task: "Check requirement" }],
    });
    const agent = spawned[0]!;
    const childSessionId = agent.childSessionId!;

    // Subagent calls `ask` (default -> routes to lead via parent inbox)
    const askPromise = asks.execute(
      {
        title: "Clarify scope",
        description: "Should we include legacy endpoints?",
      },
      { metadata: { sessionId: childSessionId } },
    );

    await new Promise((r) => setTimeout(r, 30));

    // Parent inbox should contain an `agent.message` from asker-1
    const pendingInbox = await inbox.list(parent.id);
    const qMsg = pendingInbox.find(
      (item) => item.kind === "agent.message" && item.sourceId === agent.id,
    );
    expect(qMsg).toBeDefined();
    expect(String(qMsg?.payload.body)).toContain("Should we include legacy endpoints?");

    // Lead replies via `write agent://<id>`
    const writeRes = await executeWriteTool(
      { path: `agent://${agent.id}`, content: "No, only v2 endpoints." },
      { metadata: { sessionId: parent.id } },
      kernel,
    );
    expect(writeRes.isError).toBeUndefined();

    // `ask` resolves with the lead's answer
    const askResult = await askPromise;
    expect(askResult.isError).toBeUndefined();
    const parsed = JSON.parse((askResult.content[0] as { text: string }).text) as {
      answeredBy: string;
      answer: string;
    };
    expect(parsed.answeredBy).toBe("lead");
    expect(parsed.answer).toBe("No, only v2 endpoints.");

    // Direct user ask when `askUser: true` routes PendingAskView to parent session
    const userAsks: PendingAskView[] = [];
    kernel.events.on(SESSION_ASK_REQUEST_TOPIC, (raw) => {
      userAsks.push(raw as PendingAskView);
    });
    const directAskPromise = asks.execute(
      { title: "Human confirm", askUser: true },
      { metadata: { sessionId: childSessionId } },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(userAsks.length).toBe(1);
    expect(userAsks[0]!.sessionId).toBe(parent.id);
    expect(userAsks[0]!.sourceAgentName).toBe("asker-1");
    asks.answer(parent.id, userAsks[0]!.askId, { answers: { ok: true } });
    await directAskPromise;

    agents.dispose();
    inbox.dispose();
  });

  it("forwards subagent approvals to parent stream, tags dangerous ops, resolves back to child, and lowers child permissions when parent lowers", async () => {
    const kernel = createKernel();
    const rt = makeApprovalTestRuntime("rm -rf /opt/demo"); // outside-workspace delete = hard gate
    rt.setEmitApprovalForChild(true);
    kernel.services.register("runtime", rt.runtime);

    const sessions = new SessionService(kernel);
    const roles = new RoleRegistry(kernel);
    const agents = new AgentService(kernel, sessions, roles, undefined, {
      idleSweepIntervalMs: 0,
      getTeamConfig: () => ({
        ...DEFAULT_TEAM_PARITY_CONFIG,
        yieldReminderMax: 0,
      }),
    });

    const forwardedEvents: SessionRuntimeEventPayload[] = [];
    kernel.events.on(SESSION_EVENT_TOPIC, (raw) => {
      const p = raw as SessionRuntimeEventPayload;
      if (p.event.type === "approval.request") {
        forwardedEvents.push(p);
      }
    });

    const parent = await sessions.createSession({
      cwd: "/tmp",
      permissionMode: "auto",
    });

    const { agents: spawned } = await agents.spawn({
      parentSessionId: parent.id,
      tasks: [
        {
          agent: "task",
          name: "ops-worker",
          task: "Run cleanup",
          permissionMode: "turbo", // should be clamped to parent's "auto"
        },
      ],
    });
    const agent = spawned[0]!;
    const childId = agent.childSessionId!;
    expect(sessions.getSession(childId)?.permissionMode).toBe("auto");

    await new Promise((r) => setTimeout(r, 40));

    // Agent enters waiting_approval and parent stream receives tagged approval.request
    expect(agents.findAgent(agent.id)?.status).toBe("waiting_approval");
    const parentApproval = forwardedEvents.find((e) => e.sessionId === parent.id);
    expect(parentApproval).toBeDefined();
    if (parentApproval?.event.type === "approval.request") {
      const detail = parentApproval.event.detail as Record<string, unknown>;
      expect(detail.sourceAgentName).toBe("ops-worker");
      expect(detail.dangerous).toBe(true);
      expect(detail.forceUserApproval).toBe(true);

      // Lowering parent permission to "review" synchronously lowers active child permission!
      await sessions.setPermissionMode(parent.id, "review");
      await new Promise((r) => setTimeout(r, 20));
      expect(sessions.getSession(childId)?.permissionMode).toBe("review");

      // Responding on parent forwards decision to child and transitions child back to running -> idle
      await sessions.respond(parent.id, parentApproval.event.id, { kind: "allow" });
      await new Promise((r) => setTimeout(r, 40));
      expect(rt.decisions.get(childId)?.decision.kind).toBe("allow");
      expect(agents.findAgent(agent.id)?.status).toBe("idle");
    }

    agents.dispose();
  });

  it("upgrades active child permission to turbo when parent switches to turbo and auto-allows pending non-dangerous approvals (but never dangerous ones)", async () => {
    // 1. Non-dangerous pending approval auto-resolves when parent switches to turbo
    {
      const kernel = createKernel();
      const rt = makeApprovalTestRuntime("ls -la /tmp");
      rt.setEmitApprovalForChild(true);
      kernel.services.register("runtime", rt.runtime);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, undefined, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          yieldReminderMax: 0,
        }),
      });

      const parent = await sessions.createSession({
        cwd: "/tmp",
        permissionMode: "auto",
      });
      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ agent: "task", name: "qa-safe", task: "Inspect files" }],
      });
      const agent = spawned[0]!;
      const childId = agent.childSessionId!;
      expect(sessions.getSession(childId)?.permissionMode).toBe("auto");

      await new Promise((r) => setTimeout(r, 40));
      expect(agents.findAgent(agent.id)?.status).toBe("waiting_approval");

      await sessions.setPermissionMode(parent.id, "turbo");
      await new Promise((r) => setTimeout(r, 60));

      expect(sessions.getSession(childId)?.permissionMode).toBe("turbo");
      expect(rt.decisions.get(childId)?.decision.kind).toBe("allow");
      expect(agents.findAgent(agent.id)?.status).toBe("idle");

      agents.dispose();
    }

    // 2. Dangerous pending approval stays waiting even when parent switches to turbo
    {
      const kernel = createKernel();
      const rt = makeApprovalTestRuntime("rm -rf /opt/demo");
      rt.setEmitApprovalForChild(true);
      kernel.services.register("runtime", rt.runtime);

      const sessions = new SessionService(kernel);
      const roles = new RoleRegistry(kernel);
      const agents = new AgentService(kernel, sessions, roles, undefined, {
        idleSweepIntervalMs: 0,
        getTeamConfig: () => ({
          ...DEFAULT_TEAM_PARITY_CONFIG,
          yieldReminderMax: 0,
        }),
      });

      const parent = await sessions.createSession({
        cwd: "/tmp",
        permissionMode: "auto",
      });
      const { agents: spawned } = await agents.spawn({
        parentSessionId: parent.id,
        tasks: [{ agent: "task", name: "ops-danger", task: "Cleanup" }],
      });
      const agent = spawned[0]!;
      const childId = agent.childSessionId!;

      await new Promise((r) => setTimeout(r, 40));
      expect(agents.findAgent(agent.id)?.status).toBe("waiting_approval");

      await sessions.setPermissionMode(parent.id, "turbo");
      await new Promise((r) => setTimeout(r, 60));

      expect(sessions.getSession(childId)?.permissionMode).toBe("turbo");
      expect(rt.decisions.get(childId)).toBeUndefined();
      expect(agents.findAgent(agent.id)?.status).toBe("waiting_approval");

      agents.dispose();
    }
  });
});
